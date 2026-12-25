import { Characteristic, CharacteristicValue, PlatformAccessory, Service, WithUUID } from 'homebridge';
import { OctopusEnergyLivePlatform } from './platform';
import { OctopusApiClient } from './octopusApi';
import {
  advanceCumulativeEnergy,
  buildMatterCumulativeEnergyMeasurement,
  buildMatterDailyEnergyMeasurement,
  wattsToMatterMilliwatts,
} from './energy';
import { GasConsumptionUnit, gasConsumptionToKWh, gasPollIntervalMs, InsufficientGasSamples, nextGasMidnight, rollGasDay } from './gas';
import { telemetryDiagnostic } from './telemetry';
import { ukDayStart } from './octopusUrls';
import { verifyMeasurement } from './matterMeter';

export interface GasMeterConfig {
  name: string;
  mprn: string;
  meterSerial: string;
  unit: GasConsumptionUnit;
  pollMinutes?: number;
  exposeDailyUsageToMatter?: boolean;
  exposeDailyUsageAccessory?: boolean;
  useLiveTelemetry?: boolean;
  homeMiniDeviceId?: string;
}

export class OctopusGasMeterAccessory {
  private readonly intervalConsumption: ReturnType<Service['getCharacteristic']> | null;
  private readonly totalConsumption: ReturnType<Service['getCharacteristic']> | null;
  private lastIntervalConsumption = 0;
  private lastTotalConsumption = 0;
  private lastValuesAreKWh = false;
  private matterCumulativeKWh = 0;
  private lastMatterIntervalEnd?: string;
  private timer?: NodeJS.Timeout;
  private midnightTimer?: NodeJS.Timeout;
  private liveTelemetryFailed = false;
  private waitingForGasSamples = false;
  private refreshInProgress = false;
  private failedOutlets?: Set<string>;
  private dailyVerification?: string;
  private lastSummary?: string;
  private lastRefreshError?: string;

  constructor(
    private readonly platform: OctopusEnergyLivePlatform,
    private readonly accessory: PlatformAccessory,
    private readonly meter: GasMeterConfig,
    private readonly client: OctopusApiClient,
    private readonly matterUuid?: string,
    private readonly dailyMatterUuid?: string,
    private dailyResetPending = false,
  ) {
    const { Service, Characteristic } = this.platform;
    const info = this.accessory.getService(Service.AccessoryInformation);
    info?.setCharacteristic(Characteristic.Manufacturer, 'Octopus Energy');
    info?.setCharacteristic(Characteristic.Model, 'Gas smart meter');
    info?.setCharacteristic(Characteristic.SerialNumber, meter.meterSerial);

    const outlet = this.accessory.getService(Service.Outlet) || this.accessory.addService(Service.Outlet);
    outlet.setCharacteristic(Characteristic.Name, meter.name);
    outlet.updateCharacteristic(Characteristic.On, true);
    outlet.updateCharacteristic(Characteristic.OutletInUse, true);
    outlet.getCharacteristic(Characteristic.On).onSet(async () => {
      outlet.updateCharacteristic(Characteristic.On, true);
    });
    this.removeLegacyOutletCharacteristic(outlet, this.platform.Eve.GasConsumption);
    this.removeLegacyOutletCharacteristic(outlet, this.platform.Eve.TotalGasConsumption);
    const gasService = this.accessory.services.find(
      (service) => service.UUID === this.platform.Eve.GasMeterServiceUUID,
    )
      || this.accessory.addService(this.platform.Eve.createGasMeterService(`${meter.name} Usage`));
    this.intervalConsumption = gasService.getCharacteristic(this.platform.Eve.GasConsumption);
    this.totalConsumption = gasService.getCharacteristic(this.platform.Eve.TotalGasConsumption);
    this.intervalConsumption?.setProps({ unit: 'kWh' });
    this.totalConsumption?.setProps({ unit: 'kWh' });

    this.lastIntervalConsumption = typeof accessory.context.lastGasIntervalConsumption === 'number'
      ? accessory.context.lastGasIntervalConsumption
      : 0;
    this.lastTotalConsumption = typeof accessory.context.lastGasTotalConsumption === 'number'
      ? accessory.context.lastGasTotalConsumption
      : 0;
    this.lastValuesAreKWh = accessory.context.lastGasValuesAreKWh === true;
    this.matterCumulativeKWh = typeof accessory.context.matterGasCumulativeKWh === 'number'
      ? accessory.context.matterGasCumulativeKWh
      : gasConsumptionToKWh(this.lastTotalConsumption, this.meter.unit);
    this.lastMatterIntervalEnd = typeof accessory.context.lastMatterGasIntervalEnd === 'string'
      ? accessory.context.lastMatterGasIntervalEnd
      : accessory.context.lastGasReadAt;
    this.updateCachedCharacteristics();
  }

  public startPolling(): void {
    if (this.timer) {
      return;
    }
    this.platform.log.info(
      `${this.meter.name} polling started; ${
        this.meter.useLiveTelemetry ? 'Home Mini daily usage refreshes every 30 minutes' : 'checking REST interval data'
      }.`,
    );
    this.scheduleMidnight();
    void this.refreshNow();
    this.timer = setInterval(
      () => void this.refreshNow(),
      gasPollIntervalMs(this.meter.pollMinutes, this.meter.useLiveTelemetry),
    );
  }

  public stopPolling(): void {
    clearTimeout(this.midnightTimer);
    this.midnightTimer = undefined;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private scheduleMidnight(): void {
    const now = new Date();
    this.midnightTimer = setTimeout(() => {
      this.scheduleMidnight();
      // An in-flight refresh performs the same check before returning.
      if (!this.refreshInProgress) {
        this.refreshInProgress = true;
        void this.resetDailyUsage().finally(() => { this.refreshInProgress = false; });
      }
    }, nextGasMidnight(now).getTime() - now.getTime());
  }

  private async resetDailyUsage(): Promise<void> {
    try {
      if (!rollGasDay(this.accessory.context) && !this.dailyResetPending) return;
      this.dailyResetPending = true;
      this.lastTotalConsumption = 0;
      this.updateCachedCharacteristics();
      this.platform.api.updatePlatformAccessories([this.accessory]);
      if (this.dailyMatterUuid || this.meter.exposeDailyUsageToMatter) {
        if (!await this.updateMatter()) return;
      }
      this.dailyResetPending = false;
    } catch {
      this.platform.log.warn('Daily gas reset could not be published; the next reading will retry.');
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
      await this.resetDailyUsage();
      const reading = await this.fetchReading();
      if (reading.periodStart.getTime() !== ukDayStart(new Date()).getTime()) {
        throw new Error('Discarded a gas response from the previous UK day');
      }
      if (!reading.valuesAreKWh && this.lastValuesAreKWh && this.lastTotalConsumption > 0
        && this.lastMatterIntervalEnd && reading.periodEnd.getTime() <= Date.parse(this.lastMatterIntervalEnd)) {
        throw new Error('Delayed REST gas data is older than the last Home Mini reading; retaining today’s total');
      }
      const previousIntervalEnd = this.lastMatterIntervalEnd;
      this.dailyResetPending = false;
      this.lastIntervalConsumption = reading.intervalConsumption;
      this.lastTotalConsumption = reading.totalConsumption;
      this.lastValuesAreKWh = reading.valuesAreKWh === true;
      const intervalKWh = reading.valuesAreKWh
        ? reading.intervalConsumption
        : gasConsumptionToKWh(reading.intervalConsumption, this.meter.unit);
      const todayKWh = reading.valuesAreKWh
        ? reading.totalConsumption
        : gasConsumptionToKWh(reading.totalConsumption, this.meter.unit);
      const cumulative = reading.cumulativeKWh === undefined
        ? advanceCumulativeEnergy(
          this.matterCumulativeKWh,
          this.lastMatterIntervalEnd,
          intervalKWh,
          reading.periodEnd,
          todayKWh,
        )
        : {
          totalKWh: reading.cumulativeKWh,
          lastIntervalEnd: reading.periodEnd.toISOString(),
        };
      this.matterCumulativeKWh = cumulative.totalKWh;
      this.lastMatterIntervalEnd = cumulative.lastIntervalEnd;
      this.accessory.context.lastGasIntervalConsumption = reading.intervalConsumption;
      this.accessory.context.lastGasTotalConsumption = reading.totalConsumption;
      this.accessory.context.lastGasValuesAreKWh = this.lastValuesAreKWh;
      this.accessory.context.lastGasCumulativeKWh = reading.cumulativeKWh;
      this.accessory.context.lastGasReadAt = reading.periodEnd.toISOString();
      this.platform.reportReading?.('gas', true, gasPollIntervalMs(this.meter.pollMinutes, this.meter.useLiveTelemetry) / 1000,
        reading.valuesAreKWh ? 'home-mini' : 'rest', reading.periodEnd);
      this.accessory.context.matterGasCumulativeKWh = this.matterCumulativeKWh;
      this.accessory.context.lastMatterGasIntervalEnd = this.lastMatterIntervalEnd;
      this.updateCachedCharacteristics();
      const isNewInterval = !previousIntervalEnd
        || reading.periodEnd.getTime() > new Date(previousIntervalEnd).getTime();
      if (isNewInterval || this.failedOutlets?.size || this.meter.exposeDailyUsageToMatter || this.meter.exposeDailyUsageAccessory) {
        await this.updateMatter();
      }
      this.platform.api.updatePlatformAccessories([this.accessory]);
      const source = reading.valuesAreKWh ? 'Home Mini gas telemetry' : 'half-hourly REST data';
      const summary = `${this.meter.name} updated from ${source}: ${intervalKWh.toFixed(3)} kWh latest interval, `
        + `${todayKWh.toFixed(3)} kWh today, ${this.matterCumulativeKWh.toFixed(3)} kWh tracked cumulatively`;
      this.platform.log[this.lastSummary === summary && !this.lastRefreshError ? 'debug' : 'info'](summary);
      this.lastSummary = summary;
      this.lastRefreshError = undefined;
    } catch (error) {
      this.platform.reportReading?.('gas', false, gasPollIntervalMs(this.meter.pollMinutes, this.meter.useLiveTelemetry) / 1000);
      const message = `Refresh failed for ${this.meter.name}: ${error instanceof Error ? error.message : String(error)}`;
      this.platform.log[this.lastRefreshError === message ? 'debug' : 'warn']?.(message);
      this.lastRefreshError = message;
    } finally {
      await this.resetDailyUsage();
      this.refreshInProgress = false;
    }
  }

  private async fetchReading() {
    if (!this.meter.useLiveTelemetry || !this.meter.homeMiniDeviceId) {
      return this.client.fetchGasIntervalReading(this.meter.mprn, this.meter.meterSerial);
    }
    try {
      const reading = await this.client.fetchGasLiveReading(this.meter.homeMiniDeviceId);
      this.waitingForGasSamples = false;
      if (this.liveTelemetryFailed) {
        this.platform.log.info(`${this.meter.name} Home Mini gas telemetry recovered.`);
      }
      this.liveTelemetryFailed = false;
      return reading;
    } catch (error) {
      const now = new Date();
      const waiting = error instanceof InsufficientGasSamples &&
        now.getTime() - ukDayStart(now).getTime() < 90 * 60_000;
      const message = telemetryDiagnostic(error);
      if (waiting) {
        this.platform.log[this.waitingForGasSamples ? 'debug' : 'info'](
          `${this.meter.name} waiting for two Home Mini samples since UK midnight; using REST fallback.`,
        );
      } else if (!this.liveTelemetryFailed || this.waitingForGasSamples) {
        this.platform.log.warn(`${this.meter.name} Home Mini gas telemetry failed; using REST fallback: ${message}`);
      } else {
        this.platform.log.debug(`${this.meter.name} Home Mini gas telemetry still unavailable: ${message}`);
      }
      this.waitingForGasSamples = waiting;
      this.liveTelemetryFailed = true;
      return this.client.fetchGasIntervalReading(this.meter.mprn, this.meter.meterSerial);
    }
  }

  private updateCachedCharacteristics(): void {
    this.intervalConsumption?.updateValue(
      (this.lastValuesAreKWh
        ? this.lastIntervalConsumption
        : gasConsumptionToKWh(this.lastIntervalConsumption, this.meter.unit)) as CharacteristicValue,
    );
    this.totalConsumption?.updateValue(
      (this.lastValuesAreKWh
        ? this.lastTotalConsumption
        : gasConsumptionToKWh(this.lastTotalConsumption, this.meter.unit)) as CharacteristicValue,
    );
  }

  private async updateMatter(): Promise<boolean> {
    const matter = this.platform.api.matter;
    if (!matter || (!this.matterUuid && !this.dailyMatterUuid)) {
      return true;
    }

    const cumulativeEnergyImported = buildMatterCumulativeEnergyMeasurement(this.matterCumulativeKWh, undefined, false);
    const energyState: Record<string, unknown> = { cumulativeEnergyImported };
    if (this.meter.exposeDailyUsageToMatter) {
      energyState.periodicEnergyImported = buildMatterDailyEnergyMeasurement(
        this.lastValuesAreKWh
          ? this.lastTotalConsumption
          : gasConsumptionToKWh(this.lastTotalConsumption, this.meter.unit),
      );
    }

    const failures = this.failedOutlets ??= new Set<string>();
    const publish = async (id: string, name: string, write: () => Promise<void>) => {
      try {
        await write();
        if (failures.delete(id)) this.platform.log.info(`${name} Matter updates recovered.`);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.platform.log[failures.has(id) ? 'debug' : 'warn'](
          `${name} Matter update failed; HAP data will continue: ${reason}`,
        );
        failures.add(id);
      }
    };
    const power = matter.clusterNames.ElectricalPowerMeasurement;
    const energy = matter.clusterNames.ElectricalEnergyMeasurement;
    const main = this.matterUuid;
    const daily = this.dailyMatterUuid;
    await Promise.all([
      main && publish(main, this.meter.name, async () => {
        if (this.meter.useLiveTelemetry) await matter.updateAccessoryState(main, power, { activePower: null });
        await matter.updateAccessoryState(main, energy, energyState);
        await verifyMeasurement(matter, main, energy, 'cumulativeEnergyImported', cumulativeEnergyImported.energy);
      }),
      daily && publish(daily, 'Gas Used Today', async () => {
        const today = this.lastValuesAreKWh
          ? this.lastTotalConsumption : gasConsumptionToKWh(this.lastTotalConsumption, this.meter.unit);
        const activePower = wattsToMatterMilliwatts(today * 1000);
        const periodicEnergyImported = buildMatterDailyEnergyMeasurement(today);
        await matter.updateAccessoryState(daily, power, { activePower });
        await matter.updateAccessoryState(daily, energy, { ...energyState, periodicEnergyImported });
        const verified = await verifyMeasurement(matter, daily, power, 'activePower', activePower)
          && await verifyMeasurement(matter, daily, energy, 'periodicEnergyImported', periodicEnergyImported.energy);
        const message = `Gas Used Today: ${today.toFixed(3)} kWh; ${verified ? 'Matter verified' : 'submitted, readback unavailable'}.`;
        this.platform.log[this.dailyVerification === message ? 'debug' : 'info']?.(message);
        this.dailyVerification = message;
      }),
    ]);
    return failures.size === 0;
  }
}
