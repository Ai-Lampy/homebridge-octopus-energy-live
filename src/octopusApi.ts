import fetch, { RequestInit } from 'node-fetch';
import { Logger } from 'homebridge';
import {
  buildLatestConsumptionUrl,
  buildLatestGasConsumptionUrl,
  buildTodayConsumptionUrl,
  buildTodayGasConsumptionUrl,
  ukDayStart,
} from './octopusUrls';
import {
  GasConsumptionUnit,
  GasTelemetrySample,
  normaliseGasConsumptionUnit,
  parseGasTelemetry,
} from './gas';

import { isFreshTelemetry, normaliseDeviceId, OCTOPUS_API_BASE, TELEMETRY_LIMIT } from './telemetry';

const GRAPHQL_URL = `${OCTOPUS_API_BASE}/graphql/`;
const OCTOPUS_REQUEST_TIMEOUT_MS = 20_000;

function retryDelay(header: string | null, fallback: number): number {
  const value = header?.trim();
  if (!value) return fallback;
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) && delay > 0 ? delay : fallback;
}

interface ConsumptionRecord {
  consumption?: number;
  interval_start?: string;
  interval_end?: string;
  period_start?: string;
  period_end?: string;
}

interface ConsumptionResponse {
  results?: ConsumptionRecord[];
  next?: string | null;
}

function interval(record: ConsumptionRecord, now: Date) {
  const start = Date.parse(record?.interval_start ?? record?.period_start ?? '');
  const end = Date.parse(record?.interval_end ?? record?.period_end ?? '');
  const value = record?.consumption;
  if (end - start !== 1_800_000 || end > now.getTime() + 60_000
    || typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error('Invalid half-hour consumption interval');
  }
  return { start, end, value };
}

/** Delayed data is normal. Gaps within the published range are not zero usage. */
export function dailyConsumption(response: ConsumptionResponse, latest: ConsumptionRecord, now: Date) {
  const last = interval(latest, now);
  const midnight = ukDayStart(now).getTime();
  if (!Array.isArray(response.results) || response.next) throw new Error('Incomplete daily consumption response');
  let cursor = midnight;
  let total = 0;
  for (const record of response.results) {
    const row = interval(record, now);
    if (row.start !== cursor) throw new Error('Gap or duplicate in daily consumption intervals');
    total += row.value;
    cursor = row.end;
  }
  if (cursor !== Math.max(midnight, last.end) || !Number.isFinite(total)
    || (cursor > midnight && response.results[response.results.length - 1].consumption !== last.value)) {
    throw new Error('Latest interval and daily consumption disagree; waiting for next poll');
  }
  return { total, periodEnd: new Date(last.end), value: last.value };
}

interface GraphQLResponse<T> {
  data?: T;
  errors?: Array<{ message?: string }>;
}

interface TokenResponse {
  obtainKrakenToken?: {
    token?: string;
  };
}

interface TelemetryResponse {
  smartMeterTelemetry?: Array<GasTelemetrySample & { export?: string | number }>;
}

interface AccountMetersResponse {
  account?: {
    electricityAgreements?: Array<{
      meterPoint?: {
        mpan?: string;
        meters?: Array<{
          serialNumber?: string;
          smartImportElectricityMeter?: { deviceId?: string };
        }>;
      };
    }>;
  };
}

interface AccountGasMetersResponse {
  account?: {
    gasAgreements?: Array<{
      meterPoint?: {
        mprn?: string;
        meters?: Array<{
          serialNumber?: string;
          consumptionUnits?: string;
          smartGasMeter?: { deviceId?: string };
        }>;
      };
    }>;
  };
}

export interface LiveTelemetry {
  readAt?: string;
  demandWatts: number;
  importedWh?: number;
  exportedWh?: number;
}

export interface IntervalReading {
  watts: number;
  totalKWh: number;
  periodStart: Date;
  periodEnd: Date;
}

export interface GasIntervalReading {
  intervalConsumption: number;
  totalConsumption: number;
  periodStart: Date;
  periodEnd: Date;
  valuesAreKWh?: boolean;
  cumulativeKWh?: number;
  demandWatts?: number;
}

export interface GasMeterDetails {
  unit: GasConsumptionUnit;
  deviceId?: string;
}

export class OctopusApiClient {
  private token?: string;
  private tokenPromise?: Promise<string>;
  private tokenExpiresAt = 0;
  private telemetryBlockedUntil = 0;
  private readonly cooldowns = new Map<string, number>();
  private readonly telemetryRequests: number[] = [];
  private readonly telemetryCache = new Map<string, { fetchedAt: number; promise: Promise<LiveTelemetry> }>();
  private readonly intervalCache = new Map<string, { fetchedAt: number; promise: Promise<IntervalReading> }>();
  private readonly gasIntervalCache = new Map<string, { fetchedAt: number; promise: Promise<GasIntervalReading> }>();

  constructor(
    private readonly apiKey: string,
    private readonly log: Logger,
  ) {}

  public async discoverElectricityDeviceId(accountNumber: string, mpan: string, meterSerial: string): Promise<string> {
    const query = `
      query AccountMeterDevices($accountNumber: String!) {
        account(accountNumber: $accountNumber) {
          electricityAgreements(active: true) {
            meterPoint {
              mpan
              meters(includeInactive: false) {
                serialNumber
                smartImportElectricityMeter { deviceId }
              }
            }
          }
        }
      }
    `;
    const payload = await this.fetchGraphQL<AccountMetersResponse>(query, { accountNumber: accountNumber.trim() });
    if (payload.errors?.length) {
      throw new Error(payload.errors.map((error) => error.message ?? 'GraphQL error').join('; '));
    }

    const wantedMpan = mpan.replace(/\s/g, '');
    const wantedSerial = meterSerial.replace(/\s/g, '').toUpperCase();
    for (const agreement of payload.data?.account?.electricityAgreements ?? []) {
      const meterPoint = agreement.meterPoint;
      if (meterPoint?.mpan?.replace(/\s/g, '') !== wantedMpan) {
        continue;
      }
      for (const meter of meterPoint.meters ?? []) {
        if (meter.serialNumber?.replace(/\s/g, '').toUpperCase() !== wantedSerial) {
          continue;
        }
        const deviceId = meter.smartImportElectricityMeter?.deviceId;
        if (deviceId) {
          return deviceId;
        }
      }
    }
    throw new Error('No smart electricity device ID matched the configured MPAN and meter serial');
  }

  public async discoverGasMeterDetails(
    accountNumber: string,
    mprn: string,
    meterSerial: string,
  ): Promise<GasMeterDetails> {
    const query = `
      query AccountGasMeters($accountNumber: String!) {
        account(accountNumber: $accountNumber) {
          gasAgreements(active: true) {
            meterPoint {
              mprn
              meters(includeInactive: false) {
                serialNumber
                consumptionUnits
                smartGasMeter { deviceId }
              }
            }
          }
        }
      }
    `;
    const payload = await this.fetchGraphQL<AccountGasMetersResponse>(query, { accountNumber: accountNumber.trim() });
    if (payload.errors?.length) {
      throw new Error(payload.errors.map((error) => error.message ?? 'GraphQL error').join('; '));
    }

    const wantedMprn = mprn.replace(/\s/g, '');
    const wantedSerial = meterSerial.replace(/\s/g, '').toUpperCase();
    for (const agreement of payload.data?.account?.gasAgreements ?? []) {
      const meterPoint = agreement.meterPoint;
      if (meterPoint?.mprn?.replace(/\s/g, '') !== wantedMprn) {
        continue;
      }
      for (const meter of meterPoint.meters ?? []) {
        if (meter.serialNumber?.replace(/\s/g, '').toUpperCase() !== wantedSerial) {
          continue;
        }
        return {
          unit: normaliseGasConsumptionUnit(meter.consumptionUnits),
          deviceId: meter.smartGasMeter?.deviceId,
        };
      }
    }
    throw new Error('No active gas meter matched the configured MPRN and meter serial');
  }

  public async discoverGasConsumptionUnit(
    accountNumber: string,
    mprn: string,
    meterSerial: string,
  ): Promise<GasConsumptionUnit> {
    return (await this.discoverGasMeterDetails(accountNumber, mprn, meterSerial)).unit;
  }

  public async fetchLiveTelemetry(deviceId: string): Promise<LiveTelemetry> {
    // Import and export accessories poll together. Coalesce their requests so a
    // Home Mini only consumes one Octopus API call per polling interval.
    deviceId = normaliseDeviceId(deviceId);
    const cacheKey = deviceId;
    const cached = this.telemetryCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < 5000) {
      return cached.promise;
    }

    const request = this.fetchLiveTelemetryUncached(deviceId);
    this.telemetryCache.set(cacheKey, { fetchedAt: Date.now(), promise: request });
    const clearRequest = () => {
      setTimeout(() => {
        if (this.telemetryCache.get(cacheKey)?.promise === request) {
          this.telemetryCache.delete(cacheKey);
        }
      }, 5000);
    };
    void request.then(clearRequest, clearRequest);
    return request;
  }

  public async fetchGasLiveReading(deviceId: string): Promise<GasIntervalReading> {
    deviceId = normaliseDeviceId(deviceId);
    const now = new Date();
    const query = `
      query SmartGasMeterTelemetry(
        $deviceId: String!,
        $start: DateTime!,
        $end: DateTime!,
        $grouping: TelemetryGrouping!
      ) {
        smartMeterTelemetry(deviceId: $deviceId, start: $start, end: $end, grouping: $grouping) {
          readAt
          consumption
          consumptionDelta
          demand
        }
      }
    `;
    const variables = {
      deviceId: deviceId.trim(),
      start: ukDayStart(now).toISOString(),
      end: now.toISOString(),
      grouping: 'FIVE_MINUTES',
    };
    let payload = await this.fetchGraphQL<TelemetryResponse>(query, variables);
    if (payload.errors?.length && this.isAuthenticationError(payload.errors)) {
      this.token = undefined;
      payload = await this.fetchGraphQL<TelemetryResponse>(query, variables);
    }
    if (payload.errors?.length) {
      throw new Error(payload.errors.map((error) => error.message ?? 'GraphQL error').join('; '));
    }

    const parsed = parseGasTelemetry(payload.data?.smartMeterTelemetry ?? [], now);
    return {
      intervalConsumption: parsed.intervalKWh,
      totalConsumption: parsed.todayKWh,
      periodStart: ukDayStart(now),
      periodEnd: parsed.periodEnd,
      valuesAreKWh: true,
      cumulativeKWh: parsed.cumulativeKWh,
      demandWatts: parsed.demandWatts,
    };
  }

  public async fetchIntervalReading(mpan: string, meterSerial: string): Promise<IntervalReading> {
    const cacheKey = `${mpan.trim()}-${meterSerial.trim()}`;
    const cached = this.intervalCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < 5 * 60_000 && cached.fetchedAt >= ukDayStart(new Date()).getTime()) {
      return cached.promise;
    }

    const promise = this.fetchIntervalReadingUncached(mpan, meterSerial);
    this.intervalCache.set(cacheKey, { fetchedAt: Date.now(), promise });
    void promise.catch(() => {
      if (this.intervalCache.get(cacheKey)?.promise === promise) {
        this.intervalCache.delete(cacheKey);
      }
    });
    return promise;
  }

  public async fetchGasIntervalReading(mprn: string, meterSerial: string): Promise<GasIntervalReading> {
    const cacheKey = `${mprn.trim()}-${meterSerial.trim()}`;
    const cached = this.gasIntervalCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < 4 * 60_000 && cached.fetchedAt >= ukDayStart(new Date()).getTime()) {
      return cached.promise;
    }

    const promise = this.fetchGasIntervalReadingUncached(mprn, meterSerial);
    this.gasIntervalCache.set(cacheKey, { fetchedAt: Date.now(), promise });
    void promise.catch(() => {
      if (this.gasIntervalCache.get(cacheKey)?.promise === promise) {
        this.gasIntervalCache.delete(cacheKey);
      }
    });
    return promise;
  }

  private async fetchIntervalReadingUncached(mpan: string, meterSerial: string): Promise<IntervalReading> {
    const now = new Date();
    const totalStart = ukDayStart(now);
    const [latestResponse, todayResponse] = await Promise.all([
      this.fetchRest(buildLatestConsumptionUrl(mpan, meterSerial)),
      this.fetchRest(buildTodayConsumptionUrl(mpan, meterSerial, { now })),
    ]);

    const latest = latestResponse.results?.[0];
    if (!latest || typeof latest.consumption !== 'number') {
      throw new Error('No consumption records returned');
    }

    const { total: totalKWh, periodEnd, value } = dailyConsumption(todayResponse, latest, now);
    const watts = value * 2000;

    return {
      watts: Math.round(watts * 100) / 100,
      totalKWh: Math.max(0, Math.round(totalKWh * 1000) / 1000),
      periodStart: totalStart,
      periodEnd,
    };
  }

  private async fetchGasIntervalReadingUncached(mprn: string, meterSerial: string): Promise<GasIntervalReading> {
    const now = new Date();
    const totalStart = ukDayStart(now);
    const [latestResponse, todayResponse] = await Promise.all([
      this.fetchRest(buildLatestGasConsumptionUrl(mprn, meterSerial)),
      this.fetchRest(buildTodayGasConsumptionUrl(mprn, meterSerial, { now })),
    ]);

    const latest = latestResponse.results?.[0];
    if (!latest || typeof latest.consumption !== 'number') {
      throw new Error('No gas consumption records returned');
    }

    const { total: totalConsumption, periodEnd } = dailyConsumption(todayResponse, latest, now);

    return {
      intervalConsumption: Math.max(0, Math.round(latest.consumption * 1000) / 1000),
      totalConsumption: Math.max(0, Math.round(totalConsumption * 1000) / 1000),
      periodStart: totalStart,
      periodEnd,
    };
  }

  private async fetchLiveTelemetryUncached(deviceId: string): Promise<LiveTelemetry> {
    const query = `
      query SmartMeterTelemetry($deviceId: String!) {
        smartMeterTelemetry(deviceId: $deviceId) {
          readAt
          consumption
          export
          demand
        }
      }
    `;

    let payload = await this.fetchGraphQL<TelemetryResponse>(query, { deviceId: deviceId.trim() });
    if (payload.errors?.length && this.isAuthenticationError(payload.errors)) {
      this.token = undefined;
      payload = await this.fetchGraphQL<TelemetryResponse>(query, { deviceId: deviceId.trim() });
    }

    if (payload.errors?.length) {
      throw new Error(payload.errors.map((error) => error.message ?? 'GraphQL error').join('; '));
    }

    const reading = payload.data?.smartMeterTelemetry?.[0];
    if (!reading) {
      throw new Error('No live smart meter telemetry returned');
    }

    const demandWatts = this.parseNumber(reading.demand, 'demand');
    if (!isFreshTelemetry(reading.readAt)) {
      throw new Error('Live electricity telemetry is missing a valid timestamp or is older than five minutes');
    }
    return {
      readAt: reading.readAt,
      demandWatts,
      importedWh: this.parseOptionalNumber(reading.consumption),
      exportedWh: this.parseOptionalNumber(reading.export),
    };
  }

  private async fetchGraphQL<T>(query: string, variables: Record<string, unknown>): Promise<GraphQLResponse<T>> {
    const telemetry = query.includes('smartMeterTelemetry(');
    if ((this.cooldowns.get('GraphQL') ?? 0) > Date.now()) {
      throw new Error(Date.now() < this.telemetryBlockedUntil
        ? 'Octopus GraphQL rate-limit cooldown active' : 'Octopus GraphQL cooldown active');
    }
    if (telemetry) {
      const now = Date.now();
      while (this.telemetryRequests.length && this.telemetryRequests[0] <= now - 3_600_000) {
        this.telemetryRequests.shift();
      }
      if (now < this.telemetryBlockedUntil) throw new Error('Telemetry rate-limit cooldown active');
      if (this.telemetryRequests.length >= TELEMETRY_LIMIT) throw new Error('Telemetry request budget exhausted');
    }
    const token = await this.getToken();
    if (telemetry) {
      // A shared authentication request can resume multiple meters at once.
      if (this.telemetryRequests.length >= TELEMETRY_LIMIT) throw new Error('Telemetry request budget exhausted');
      this.telemetryRequests.push(Date.now());
    }
    const response = await this.fetchWithTimeout(GRAPHQL_URL, {
      method: 'POST',
      headers: {
        Authorization: token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query, variables }),
    });

    if (telemetry && response.status === 429) {
      this.telemetryBlockedUntil = Date.now() + (response.delay ?? 60 * 60_000);
    }
    if (!response.ok) {
      throw new Error(`Octopus GraphQL HTTP ${response.status}`);
    }
    const payload = response.data as GraphQLResponse<T>;
    if (telemetry && payload.errors?.some((error) => /too many requests|rate.?limit/i.test(error.message ?? ''))) {
      this.telemetryBlockedUntil = Date.now() + 60 * 60_000;
    }
    return payload;
  }

  private async getToken(): Promise<string> {
    if (this.token && Date.now() < this.tokenExpiresAt - 60_000) {
      return this.token;
    }

    if (this.tokenPromise) {
      return this.tokenPromise;
    }

    const request = this.obtainToken();
    this.tokenPromise = request;
    try {
      return await request;
    } finally {
      if (this.tokenPromise === request) {
        this.tokenPromise = undefined;
      }
    }
  }

  private async obtainToken(): Promise<string> {
    const response = await this.fetchWithTimeout(GRAPHQL_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: `
          mutation ObtainKrakenToken($input: ObtainJSONWebTokenInput!) {
            obtainKrakenToken(input: $input) { token }
          }
        `,
        variables: { input: { APIKey: this.apiKey } },
      }),
    });
    if (!response.ok) {
      throw new Error(`Octopus authentication HTTP ${response.status}`);
    }

    const payload = response.data as GraphQLResponse<TokenResponse>;
    if (payload.errors?.length) {
      throw new Error(payload.errors.map((error) => error.message ?? 'Authentication error').join('; '));
    }

    const token = payload.data?.obtainKrakenToken?.token;
    if (!token) {
      throw new Error('Octopus authentication did not return a token');
    }

    this.token = token;
    this.tokenExpiresAt = this.readJwtExpiry(token) ?? Date.now() + 55 * 60_000;
    return token;
  }

  private async fetchRest(url: string): Promise<ConsumptionResponse> {
    this.log.debug('Requesting Octopus half-hourly consumption data.');
    const response = await this.fetchWithTimeout(url, {
      headers: {
        Authorization: `Basic ${Buffer.from(`${this.apiKey}:`).toString('base64')}`,
      },
    });
    if (!response.ok) {
      throw new Error(`Octopus REST HTTP ${response.status}`);
    }
    return response.data as ConsumptionResponse;
  }

  private async fetchWithTimeout(url: string, init: RequestInit, timeoutMs = OCTOPUS_REQUEST_TIMEOUT_MS) {
    // Keep REST usable when GraphQL is throttled. Never retry in a tight loop.
    const channel = url === GRAPHQL_URL ? 'GraphQL' : 'REST';
    if ((this.cooldowns.get(channel) ?? 0) > Date.now()) {
      throw new Error(`Octopus ${channel} cooldown active`);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        ...init, signal: controller.signal, size: 2 * 1024 * 1024, redirect: 'error',
      });
      if (!response.ok) {
        let delay: number | undefined;
        if (response.status === 429 || response.status >= 500) {
          const fallback = response.status === 429 && channel === 'GraphQL' ? 3_600_000 : 60_000;
          delay = retryDelay(response.headers.get('retry-after'), fallback);
          this.cooldowns.set(channel, Math.max(this.cooldowns.get(channel) ?? 0, Date.now() + delay));
        }
        controller.abort();
        return { ok: false, status: response.status, data: undefined, delay };
      }
      const data = await response.json();
      return { ok: true, status: response.status, data };
    } catch (error) {
      if (controller.signal.aborted) {
        const timeoutError = new Error(
          `Octopus API request timed out after ${timeoutMs / 1000} seconds`,
        ) as Error & { cause?: unknown };
        timeoutError.cause = error;
        throw timeoutError;
      }
      // A size-limit failure can leave a streaming response open.
      controller.abort();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private parseNumber(value: string | number | undefined, field: string): number {
    if (value == null || String(value).trim() === '') {
      throw new Error(`Live telemetry ${field} is missing or invalid`);
    }
    const parsed = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Live telemetry ${field} is missing or invalid`);
    }
    return parsed;
  }

  private parseOptionalNumber(value: string | number | undefined): number | undefined {
    if (value == null || String(value).trim() === '') {
      return undefined;
    }
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  private isAuthenticationError(errors: Array<{ message?: string }>): boolean {
    return errors.some((error) => /auth|token|expired|permission/i.test(error.message ?? ''));
  }

  private readJwtExpiry(token: string): number | undefined {
    try {
      const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as { exp?: number };
      return typeof payload.exp === 'number' ? payload.exp * 1000 : undefined;
    } catch {
      return undefined;
    }
  }
}
