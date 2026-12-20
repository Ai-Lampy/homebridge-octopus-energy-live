import { Characteristic, CharacteristicValue, PlatformAccessory, Service, WithUUID } from 'homebridge';
import { OctopusEnergyLivePlatform } from './platform';
import { OctopusApiClient } from './octopusApi';
import { buildMatterCumulativeEnergyMeasurement, livePowerForSide, wattsToMatterMilliwatts } from './energy';
import { lifetimeEnergy } from './telemetry';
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
  private liveFailed = false;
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

    void this.refreshNow();
    this.timer = setInterval(() => void this.refreshNow(), this.pollSeconds * 1000);
  }

  public stopPolling(): void {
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
      if (this.refreshFailed) this.platform.log.info(`${this.meter.name} readings recovered.`);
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
      if (this.platform.api.matter && this.matterUuid) {
        // Keep data acquisition status separate from Matter publication status.
        try {
          await this.platform.api.matter.updateAccessoryState(
            this.matterUuid,
            this.platform.api.matter.clusterNames.ElectricalPowerMeasurement,
            { activePower: null },
          );
        } catch {
          this.platform.log.debug('Could not mark unavailable Matter power.');
        }
      }
      this.platform.reportReading?.(this.meter.side, false, this.pollSeconds);
      this.platform.log[this.refreshFailed ? 'debug' : 'warn'](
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
        if (this.liveFailed) this.platform.log.info(`Live telemetry recovered for ${this.meter.name}.`);
        this.liveFailed = false;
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
        this.platform.log[this.liveFailed ? 'debug' : 'warn'](
          `Live telemetry failed for ${this.meter.name}; using interval data: ${error instanceof Error ? error.message : String(error)}`,
        );
        this.liveFailed = true;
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

  private updateCachedCharacteristics(): void {
    this.evePower?.updateValue(Math.max(0, this.lastWatts) as CharacteristicValue);
    this.eveTotal?.updateValue(Math.max(0, this.lastTotalKWh) as CharacteristicValue);
  }

  private async updateMatter(reading: MeterReading): Promise<void> {
    const matter = this.platform.api.matter;
    if (!matter || !this.matterUuid) {
      return;
    }

    const activePower = reading.source === 'live' ? wattsToMatterMilliwatts(reading.watts) : null;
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
