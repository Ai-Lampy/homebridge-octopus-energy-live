import { ukDayStart } from './octopusUrls';

export type GasConsumptionUnit = 'kWh' | 'm³';

export interface GasTelemetrySample {
  readAt?: string;
  consumption?: string | number;
  consumptionDelta?: string | number;
  demand?: string | number;
}

export interface ParsedGasTelemetry {
  intervalKWh: number;
  todayKWh: number;
  cumulativeKWh: number;
  demandWatts: number;
  periodEnd: Date;
}

export const DEFAULT_GAS_POLL_MINUTES = 5;
export const MINIMUM_GAS_POLL_MINUTES = 5;
export const MAXIMUM_GAS_POLL_MINUTES = 30;
export const GAS_TELEMETRY_POLL_MINUTES = 30;

export function dailyGasLabel(kWh: number): string {
  const label = `Gas Today ${kWh.toFixed(2)} kWh`;
  // Matter nodeLabel is limited to 32 UTF-8 bytes. These labels are ASCII.
  return Number.isFinite(kWh) && kWh >= 0 && label.length <= 32 ? label : 'Gas Today unavailable';
}

export function nextGasMidnight(now: Date): Date {
  // Local days can be 23 or 25 hours. Noon tomorrow always belongs to the next UK day.
  return ukDayStart(new Date(ukDayStart(now).getTime() + 36 * 3_600_000));
}

export function rollGasDay(context: {
  gasDayStart?: string;
  lastGasReadAt?: string;
  lastGasTotalConsumption?: number;
}, now = new Date()): boolean {
  const today = ukDayStart(now).toISOString();
  const previous = context.gasDayStart ?? (context.lastGasReadAt && Number.isFinite(Date.parse(context.lastGasReadAt))
    ? ukDayStart(new Date(context.lastGasReadAt)).toISOString() : undefined);
  context.gasDayStart = today;
  if (previous === today) return false;
  context.lastGasTotalConsumption = 0;
  return true;
}

export function gasPollIntervalMs(minutes: number | undefined, useLiveTelemetry = false): number {
  if (useLiveTelemetry) {
    return GAS_TELEMETRY_POLL_MINUTES * 60_000;
  }
  const requested = Number.isFinite(minutes) ? Number(minutes) : DEFAULT_GAS_POLL_MINUTES;
  return Math.min(MAXIMUM_GAS_POLL_MINUTES, Math.max(MINIMUM_GAS_POLL_MINUTES, requested)) * 60_000;
}
export const GAS_VOLUME_CORRECTION_FACTOR = 1.02264;
export const DEFAULT_GAS_CALORIFIC_VALUE = 39.2;

export function gasConsumptionToKWh(
  consumption: number,
  unit: GasConsumptionUnit,
  calorificValue = DEFAULT_GAS_CALORIFIC_VALUE,
): number {
  const safeConsumption = Number.isFinite(consumption) ? Math.max(0, consumption) : 0;
  if (unit === 'kWh') {
    return safeConsumption;
  }

  // UK gas meters measure volume. Energy suppliers convert it using:
  // volume × correction factor × calorific value ÷ 3.6.
  return safeConsumption * GAS_VOLUME_CORRECTION_FACTOR * calorificValue / 3.6;
}

export function normaliseGasConsumptionUnit(unit: string | undefined): GasConsumptionUnit {
  const normalised = unit?.trim().toLowerCase().replace(/\s/g, '');
  if (normalised === 'kwh') {
    return 'kWh';
  }
  if (normalised === 'm3' || normalised === 'm³' || normalised === 'cubicmetres' || normalised === 'cubicmeters') {
    return 'm³';
  }
  throw new Error(`Octopus returned an unknown gas consumption unit${unit ? `: ${unit}` : ''}`);
}

export function parseGasTelemetry(samples: GasTelemetrySample[], now = new Date()): ParsedGasTelemetry {
  const start = ukDayStart(now).getTime();
  const readings = samples
    .filter(sample => sample && typeof sample.readAt === 'string')
    .map((sample) => ({
      sample,
      readAt: sample.readAt ? new Date(sample.readAt) : undefined,
      consumptionWh: finiteNumber(sample.consumption),
    }))
    .filter(({ readAt, consumptionWh }) => readAt && readAt.getTime() >= start
      && readAt.getTime() <= now.getTime() + 60_000 && consumptionWh !== undefined && consumptionWh >= 0)
    .sort((left, right) => left.readAt!.getTime() - right.readAt!.getTime());

  if (readings.length < 2) {
    throw new Error('Not enough Home Mini gas telemetry returned to calculate today\'s usage');
  }

  const first = readings[0];
  const latest = readings[readings.length - 1];
  const previous = readings[readings.length - 2];
  // Allow one missed half-hour update plus delivery time.
  if (now.getTime() - latest.readAt!.getTime() > 75 * 60_000) {
    throw new Error('Home Mini gas telemetry is older than 75 minutes');
  }
  if (first.readAt!.getTime() === latest.readAt!.getTime()
    || readings.some((row, i) => i > 0 && row.consumptionWh! < readings[i - 1].consumptionWh!)) {
    throw new Error('Invalid Home Mini gas register sequence');
  }
  const reportedDelta = finiteNumber(latest.sample.consumptionDelta);
  const intervalWh = Math.max(
    0,
    reportedDelta ?? latest.consumptionWh! - previous.consumptionWh!,
  );
  // The first sample returned for a UK day can itself be the first usage event
  // rather than a midnight baseline. Include its delta so that usage from that
  // sample is not lost when the cumulative register remains unchanged later.
  const firstReportedDelta = Math.max(0, finiteNumber(first.sample.consumptionDelta) ?? 0);
  const todayWh = Math.max(0, latest.consumptionWh! - first.consumptionWh!) + firstReportedDelta;
  const reportedDemandWatts = Math.max(0, finiteNumber(latest.sample.demand) ?? 0);

  return {
    intervalKWh: roundKWh(intervalWh / 1000),
    todayKWh: roundKWh(todayWh / 1000),
    cumulativeKWh: roundKWh(Math.max(0, latest.consumptionWh!) / 1000),
    demandWatts: reportedDemandWatts,
    periodEnd: latest.readAt!,
  };
}

function finiteNumber(value: string | number | undefined): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return undefined;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function roundKWh(value: number): number {
  return Math.round(value * 1000) / 1000;
}
