export const OCTOPUS_API_BASE = 'https://api.oegb-kraken.energy/v1';

export const TELEMETRY_LIMIT = 110;
export const LIVE_POWER_MAX_AGE = 5 * 60_000;

// Keep provider payloads, identifiers and credentials out of the log.
export function telemetryDiagnostic(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/budget exhausted/i.test(message)) return 'local telemetry request budget exhausted';
  if (/HTTP 429|rate.?limit|too many requests/i.test(message)) return 'Octopus rate limit';
  if (/cooldown/i.test(message)) return 'Octopus API cooldown';
  if (/not enough Home Mini|No live smart meter/i.test(message)) return 'missing telemetry samples';
  if (/older than|timestamp/i.test(message)) return 'stale or invalid telemetry timestamp';
  if (/timed out/i.test(message)) return 'Octopus API timeout';
  const status = message.match(/HTTP \d{3}\b/)?.[0];
  return status ? `Octopus API error (${status})` : 'Octopus API or response error';
}

export function electricityPollSeconds(requested: number | undefined, live: boolean, gasLive: boolean): number {
  // Reserve retry headroom in the rolling hour, including the initial poll.
  const minimum = live && !gasLive ? Math.ceil(3600 / (TELEMETRY_LIMIT - 5)) : 60;
  return Number.isFinite(requested) ? Math.max(minimum, Number(requested)) : live ? minimum : 300;
}

export function normaliseDeviceId(value: string): string {
  const compact = value.trim().replace(/[-:]/g, '');
  if (!/^[0-9a-f]{16}$/i.test(compact)) {
    throw new Error('Invalid smart-meter EUI64 device ID. Clear the manual override to use account discovery; do not enter an MPAN or printed serial number.');
  }
  return compact.toUpperCase().match(/.{2}/g)!.join('-');
}

export function isFreshTelemetry(readAt: string | undefined, now = Date.now()): boolean {
  const time = readAt ? Date.parse(readAt) : Number.NaN;
  return Number.isFinite(time) && time <= now + 60_000 && now - time < LIVE_POWER_MAX_AGE;
}

// Daily aggregates must never replace a lifetime register. Keep the previous
// register through fallback and ignore backwards/reset readings until reviewed.
export function lifetimeEnergy(previous: number | undefined, next: number, isLifetime: boolean): number | undefined {
  if (!isLifetime || !Number.isFinite(next) || next < 0) {
    return previous;
  }
  return Math.max(previous ?? 0, next);
}
