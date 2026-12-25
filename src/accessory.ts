import { Characteristic, CharacteristicValue, PlatformAccessory, Service, WithUUID } from 'homebridge';
import { OctopusEnergyLivePlatform } from './platform';
import { OctopusApiClient } from './octopusApi';
import { buildMatterCumulativeEnergyMeasurement, livePowerForSide, wattsToMatterMilliwatts } from './energy';
import { lifetimeEnergy, LIVE_POWER_MAX_AGE, telemetryDiagnostic } from './telemetry';
import { verifyMeasurement } from './matterMeter';

export type MeterSide = 'import' | 'export';

export interface MeterConfig {
  name: string;
  mpan: string;
  meterSerial: string;
  side: MeterSide;
}

interface MeterReading {
  watts: number;
  totalKWh: number;
  readAt?: Date;
  isLifetimeTotal: boolean;
  source: 'live' | 'interval';
}

export class OctopusMeterAccessory {
  private evePower: ReturnType<Service['getCharacteristic']> | null = null;
  private eveTotal: ReturnType<Service['getCharacteristic']> | null = null;
  private lastWatts = 0;
  private lastTotalKWh = 0;
  private timer?: NodeJS.Timeout;
  private refreshInProgress = false;
  private matterUpdateFailed = false;
  private liveFailures = 0;
  private livePower?: { watts: number; expires: number };
  private expiryTimer?: NodeJS.Timeout;
  private stopped = false;
  private dailyTotalFailed = false;
  private refreshFailed = false;

  constructor(
    private readonly platform: OctopusEnergyLivePlatform,
    private readonly accessory: PlatformAccessory,
    private readonly meter: MeterConfig,
    private readonly client: OctopusApiClient,
    private readonly pollSeconds: number,
    private readonly homeMiniDeviceId?: string,
    private readonly matterUuid?: string,
  ) {
    const { Service, Characteristic } = this.platform;

    const info = this.accessory.getService(Service.AccessoryInformation);
    info?.setCharacteristic(Characteristic.Manufacturer, 'Octopus Energy');
    info?.setCharacteristic(Characteristic.Model, `${meter.side.toUpperCase()} meter`);
    info?.setCharacteristic(Characteristic.SerialNumber, meter.meterSerial);

    const outlet = this.accessory.getService(Service.Outlet)
      || this.accessory.addService(Service.Outlet);
    outlet.setCharacteristic(Characteristic.Name, meter.name);
    outlet.updateCharacteristic(Characteristic.On, true);
    outlet.updateCharacteristic(Characteristic.OutletInUse, true);
    outlet.getCharacteristic(Characteristic.On).onSet(async () => {
      // This accessory is read-only; keep it "on" for classic HomeKit presence.
      outlet.updateCharacteristic(Characteristic.On, true);
    });
    this.removeLegacyOutletCharacteristic(outlet, this.platform.Eve.Power);
    this.removeLegacyOutletCharacteristic(outlet, this.platform.Eve.TotalConsumption);
    const meterService = this.accessory.services.find(
      (service) => service.UUID === this.platform.Eve.EnergyMeterServiceUUID,
    )
      || this.accessory.addService(this.platform.Eve.createEnergyMeterService(`${meter.name} Energy`));
    this.evePower = meterService.getCharacteristic(this.platform.Eve.Power);
    this.eveTotal = meterService.getCharacteristic(this.platform.Eve.TotalConsumption);

    this.lastWatts = typeof this.accessory.context.lastWatts === 'number' ? this.accessory.context.lastWatts : 0;
    this.lastTotalKWh = typeof this.accessory.context.totalKWh === 'number' ? this.accessory.context.totalKWh : 0;
    this.updateCachedCharacteristics();
  }

  public startPolling(): void {
    if (this.timer) {
      return;
    }

    this.stopped = false;
    void this.refreshNow();
    this.timer = setInterval(() => void this.refreshNow(), this.pollSeconds * 1000);
  }

  public stopPolling(): void {
    this.stopped = true;
    clearTimeout(this.expiryTimer);
    this.livePower = undefined;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private removeLegacyOutletCharacteristic(
    outlet: Service,
    charType: WithUUID<new () => Characteristic>,
  ): void {
    if (outlet.testCharacteristic(charType.UUID)) {
      const characteristic = outlet.getCharacteristic(charType.UUID);
      if (characteristic) {
        outlet.removeCharacteristic(characteristic);
      }
    }
  }

  private async refreshNow(): Promise<void> {
    if (this.refreshInProgress) {
      this.platform.log.debug(`Skipping overlapping refresh for ${this.meter.name}.`);
      return;
    }
    this.refreshInProgress = true;
    try {
      const reading = await this.fetchReading();
      if (this.stopped) return;
      if (reading.source === 'live') this.rememberPower(reading);
      if (this.refreshFailed && !this.homeMiniDeviceId) this.platform.log.info(`${this.meter.name} readings recovered.`);
      this.refreshFailed = false;
      this.lastWatts = reading.watts;
      this.lastTotalKWh = reading.totalKWh;
      this.accessory.context.lastWatts = reading.watts;
      this.accessory.context.totalKWh = reading.totalKWh;
      this.accessory.context.readingSource = reading.source;
      this.accessory.context.lastReadAt = reading.readAt?.toISOString();
      this.platform.reportReading?.(this.meter.side, true, this.pollSeconds,
        reading.source === 'live' ? 'home-mini' : 'rest', reading.readAt);
      this.updateCachedCharacteristics();
      try {
        await this.updateMatter(reading);
        if (this.matterUpdateFailed) {
          this.platform.log.info(`${this.meter.name} Matter updates recovered.`);
        }
        this.matterUpdateFailed = false;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!this.matterUpdateFailed) {
          this.platform.log.warn(`${this.meter.name} Matter update failed; HAP data will continue: ${message}`);
        } else {
          this.platform.log.debug(`${this.meter.name} Matter update still unavailable: ${message}`);
        }
        this.matterUpdateFailed = true;
      }
      const source = reading.source === 'live' ? 'Home Mini live telemetry' : 'delayed half-hourly REST data (not live power)';
      this.platform.log.debug(
        `${this.meter.name} updated from ${source}: ${reading.watts.toFixed(2)} W, ${reading.totalKWh.toFixed(3)} kWh`,
      );
    } catch (error) {
      if (this.stopped) return;
      if (this.recentWatts() === undefined) await this.clearMatterPower();
      this.platform.reportReading?.(this.meter.side, false, this.pollSeconds);
      this.platform.log[this.refreshFailed || this.liveFailures ? 'debug' : 'warn'](
        `Refresh failed for ${this.meter.name}: ${error instanceof Error ? error.message : String(error)}`,
      );
      this.refreshFailed = true;
    } finally {
      this.refreshInProgress = false;
    }
  }

  private async fetchReading(): Promise<MeterReading> {
    if (this.homeMiniDeviceId) {
      try {
        const telemetry = await this.client.fetchLiveTelemetry(this.homeMiniDeviceId);
        if (this.liveFailures >= 2) this.platform.log.info(`Live telemetry recovered for ${this.meter.name}.`);
        this.liveFailures = 0;
        const watts = livePowerForSide(this.meter.side, telemetry.demandWatts);
        const totalWh = this.meter.side === 'import' ? telemetry.importedWh : telemetry.exportedWh;

        if (totalWh !== undefined) {
          return {
            watts,
            totalKWh: Math.max(0, totalWh / 1000),
            readAt: telemetry.readAt ? new Date(telemetry.readAt) : undefined,
            isLifetimeTotal: true,
            source: 'live',
          };
        }

        // Some meters expose live demand but not the matching cumulative
        // register. Keep the live watts and obtain energy from REST.
        // A delayed daily register must not suppress valid live watts.
        const interval = await this.client.fetchIntervalReading(this.meter.mpan, this.meter.meterSerial)
          .catch(() => {
            if (!this.dailyTotalFailed) {
              this.platform.log.warn(`${this.meter.name} daily total unavailable; keeping live watts and the previous total.`);
            }
            this.dailyTotalFailed = true;
            return undefined;
          });
        if (interval && this.dailyTotalFailed) {
          this.dailyTotalFailed = false;
          this.platform.log.info(`${this.meter.name} daily total recovered.`);
        }
        return {
          watts,
          totalKWh: interval?.totalKWh ?? this.lastTotalKWh,
          readAt: telemetry.readAt ? new Date(telemetry.readAt) : interval?.periodEnd,
          isLifetimeTotal: false,
          source: 'live',
        };
      } catch (error) {
        this.liveFailures++;
        this.platform.log[this.liveFailures === 2 ? 'warn' : 'debug'](
          `Live telemetry failed for ${this.meter.name} (${this.liveFailures} consecutive): ${telemetryDiagnostic(error)}; trying interval data.`,
        );
      }
    }

    const interval = await this.client.fetchIntervalReading(this.meter.mpan, this.meter.meterSerial);
    return {
      watts: interval.watts,
      totalKWh: interval.totalKWh,
      readAt: interval.periodEnd,
      isLifetimeTotal: false,
      source: 'interval',
    };
  }

  private recentWatts(): number | undefined {
    return this.livePower && Date.now() < this.livePower.expires ? this.livePower.watts : undefined;
  }

  private rememberPower(reading: MeterReading): void {
    // Never extend the sample's lifetime on a repeated reading or a REST poll.
    clearTimeout(this.expiryTimer);
    const now = Date.now();
    const expires = Math.min(now, reading.readAt?.getTime() ?? 0) + LIVE_POWER_MAX_AGE;
    this.livePower = undefined;
    if (!(expires > now)) return;
    this.livePower = { watts: reading.watts, expires };
    this.expiryTimer = setTimeout(() => {
      this.livePower = undefined;
      this.updateCachedCharacteristics();
      void this.clearMatterPower();
    }, expires - now);
    this.expiryTimer.unref?.();
  }

  private async clearMatterPower(): Promise<void> {
    const matter = this.platform.api.matter;
    if (!matter || !this.matterUuid) return;
    try {
      await matter.updateAccessoryState(this.matterUuid, matter.clusterNames.ElectricalPowerMeasurement, { activePower: null });
    } catch {
      this.platform.log.warn(`Could not clear expired Matter power for ${this.meter.name}.`);
    }
  }

  private updateCachedCharacteristics(): void {
    const watts = this.recentWatts() ?? (this.accessory.context.readingSource === 'live' ? undefined : this.lastWatts);
    this.evePower?.updateValue(watts === undefined ? new Error('Live power unavailable') : Math.max(0, watts));
    this.eveTotal?.updateValue(Math.max(0, this.lastTotalKWh) as CharacteristicValue);
  }

  private async updateMatter(reading: MeterReading): Promise<void> {
    const matter = this.platform.api.matter;
    if (!matter || !this.matterUuid) {
      return;
    }

    const watts = this.recentWatts();
    const activePower = watts === undefined ? null : wattsToMatterMilliwatts(watts);
    const power = matter.clusterNames.ElectricalPowerMeasurement;
    await matter.updateAccessoryState(this.matterUuid, power, { activePower });

    const previous = this.accessory.context.matterLifetimeKWh as number | undefined;
    const total = lifetimeEnergy(previous, reading.totalKWh, reading.isLifetimeTotal);
    if (total === undefined || !reading.isLifetimeTotal) {
      await verifyMeasurement(matter, this.matterUuid, power, 'activePower', activePower);
      return;
    }
    const energy = buildMatterCumulativeEnergyMeasurement(
      total,
      reading.readAt,
      reading.isLifetimeTotal,
    );
    const attribute = this.meter.side === 'import' ? 'cumulativeEnergyImported' : 'cumulativeEnergyExported';
    await matter.updateAccessoryState(
      this.matterUuid,
      matter.clusterNames.ElectricalEnergyMeasurement,
      { [attribute]: energy },
    );
    this.accessory.context.matterLifetimeKWh = total;
    this.platform.api.updatePlatformAccessories([this.accessory]);
    await verifyMeasurement(matter, this.matterUuid, power, 'activePower', activePower);
    await verifyMeasurement(matter, this.matterUuid, matter.clusterNames.ElectricalEnergyMeasurement, attribute, energy.energy);
  }
}
