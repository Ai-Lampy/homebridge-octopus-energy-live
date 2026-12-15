import { Characteristic, CharacteristicValue, PlatformAccessory, Service, WithUUID } from 'homebridge';
import { OctopusEnergyLivePlatform } from './platform';
import { OctopusApiClient } from './octopusApi';
import {
  advanceCumulativeEnergy,
  buildMatterCumulativeEnergyMeasurement,
  buildMatterDailyEnergyMeasurement,
  wattsToMatterMilliwatts,
} from './energy';
import { GasConsumptionUnit, dailyGasLabel, gasConsumptionToKWh, gasPollIntervalMs, nextGasMidnight, rollGasDay } from './gas';
import { ukDayStart } from './octopusUrls';

export interface GasMeterConfig {
  name: string;
  mprn: string;
  meterSerial: string;
  unit: GasConsumptionUnit;
  pollMinutes?: number;
  exposeDailyUsageToMatter?: boolean;
  exposeDailyUsageAccessory?: boolean;
  dynamicDailyName?: boolean;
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
  private refreshInProgress = false;
  private matterUpdateFailed = false;
  private lastDailyLabel?: string;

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
      if (this.dailyMatterUuid || this.meter.exposeDailyUsageToMatter) await this.updateMatter();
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
      if (isNewInterval || this.meter.exposeDailyUsageToMatter || this.meter.exposeDailyUsageAccessory) {
        try {
          await this.updateMatter();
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
      }
      this.platform.api.updatePlatformAccessories([this.accessory]);
      this.platform.log.info(
        `${this.meter.name} updated from ${reading.valuesAreKWh ? 'Home Mini gas telemetry' : 'half-hourly REST data'}: ${
          intervalKWh.toFixed(3)
        } kWh latest interval, ${todayKWh.toFixed(3)} kWh today, ${
          this.matterCumulativeKWh.toFixed(3)
        } kWh tracked cumulatively`,
      );
      if (this.dailyMatterUuid && !this.meter.dynamicDailyName && !this.matterUpdateFailed) {
        this.platform.log.info(`Gas Used Today published to Matter: ${todayKWh.toFixed(3)} kWh.`);
      }
    } catch (error) {
      this.platform.reportReading?.('gas', false, gasPollIntervalMs(this.meter.pollMinutes, this.meter.useLiveTelemetry) / 1000);
      this.platform.log.warn(
        `Refresh failed for ${this.meter.name}: ${error instanceof Error ? error.message : String(error)}`,
      );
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
      if (this.liveTelemetryFailed) {
        this.platform.log.info(`${this.meter.name} Home Mini gas telemetry recovered.`);
      }
      this.liveTelemetryFailed = false;
      return reading;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!this.liveTelemetryFailed) {
        this.platform.log.warn(`${this.meter.name} Home Mini gas telemetry failed; using REST fallback: ${message}`);
      } else {
        this.platform.log.debug(`${this.meter.name} Home Mini gas telemetry still unavailable: ${message}`);
      }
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

  private async updateMatter(): Promise<void> {
    const matter = this.platform.api.matter;
    if (!matter || (!this.matterUuid && !this.dailyMatterUuid)) {
      return;
    }

    const energyState: Record<string, unknown> = {
      cumulativeEnergyImported: buildMatterCumulativeEnergyMeasurement(
        this.matterCumulativeKWh,
        undefined,
        false,
      ),
    };
    if (this.meter.exposeDailyUsageToMatter) {
      energyState.periodicEnergyImported = buildMatterDailyEnergyMeasurement(
        this.lastValuesAreKWh
          ? this.lastTotalConsumption
          : gasConsumptionToKWh(this.lastTotalConsumption, this.meter.unit),
      );
    }

    if (this.matterUuid && this.meter.useLiveTelemetry) {
      await matter.updateAccessoryState(
        this.matterUuid,
        matter.clusterNames.ElectricalPowerMeasurement,
        { activePower: null },
      );
    }

    if (this.matterUuid) {
      await matter.updateAccessoryState(
        this.matterUuid,
        matter.clusterNames.ElectricalEnergyMeasurement,
        energyState,
      );
    }

    if (this.dailyMatterUuid) {
      const todayKWh = this.lastValuesAreKWh
        ? this.lastTotalConsumption
        : gasConsumptionToKWh(this.lastTotalConsumption, this.meter.unit);
      if (this.meter.dynamicDailyName) {
        const nodeLabel = dailyGasLabel(todayKWh);
        if (nodeLabel !== this.lastDailyLabel) {
          await matter.updateAccessoryState(
            this.dailyMatterUuid,
            matter.clusterNames.BridgedDeviceBasicInformation ?? 'bridgedDeviceBasicInformation',
            { nodeLabel },
          );
          this.lastDailyLabel = nodeLabel;
          this.platform.log.info(`Gas Used Today Matter name submitted: ${nodeLabel}`);
        }
        return;
      }
      await matter.updateAccessoryState(
        this.dailyMatterUuid,
        matter.clusterNames.ElectricalPowerMeasurement,
        { activePower: wattsToMatterMilliwatts(todayKWh * 1000) },
      );
      await matter.updateAccessoryState(
        this.dailyMatterUuid,
        matter.clusterNames.ElectricalEnergyMeasurement,
        {
          cumulativeEnergyImported: buildMatterCumulativeEnergyMeasurement(
            this.matterCumulativeKWh,
            undefined,
            false,
          ),
          periodicEnergyImported: buildMatterDailyEnergyMeasurement(
            todayKWh,
          ),
        },
      );
    }
  }
}
