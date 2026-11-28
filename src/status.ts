import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export type MeterRole = 'import' | 'export' | 'gas';
export type ReadingSource = 'home-mini' | 'rest';
interface Identity {
  name?: string;
  accountNumber?: string;
  import?: { mpan?: string; meterSerial?: string };
  gas?: { mprn?: string; meterSerial?: string };
  export?: { mpan?: string; meterSerial?: string };
}
export interface ReadingStatus {
  lastAttempt: string;
  lastSuccess?: string;
  readingTime?: string;
  source?: ReadingSource;
  ok: boolean;
  pollSeconds: number;
}
export function statusFile(config: Identity): string {
  const identity = [config.accountNumber, config.import?.mpan, config.import?.meterSerial,
    config.gas?.mprn, config.gas?.meterSerial, config.export?.mpan, config.export?.meterSerial,
    config.name]; // Homebridge removes _bridge before passing config to a child plugin.
  return `octopus-status-${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}.json`;
}

/** Contains no credentials, meter identifiers, readings or provider error bodies. */
export class ReadingStatusStore {
  private readonly entries: Partial<Record<MeterRole, ReadingStatus>> = {};
  private pending: Promise<void> = Promise.resolve();
  constructor(private readonly storagePath: string, private readonly config: Identity) {}

  report(role: MeterRole, ok: boolean, pollSeconds: number, source?: ReadingSource, readingTime?: Date): void {
    const now = new Date().toISOString();
    this.entries[role] = {
      ...this.entries[role], lastAttempt: now, ok, pollSeconds,
      ...(ok ? { lastSuccess: now, source, readingTime: readingTime?.toISOString() } : {}),
    };
    const snapshot = JSON.stringify({ version: 1, meters: this.entries });
    const target = path.join(this.storagePath, statusFile(this.config));
    this.pending = this.pending.then(async () => {
      const temporary = `${target}.${process.pid}.tmp`;
      await fs.writeFile(temporary, snapshot, { mode: 0o600 });
      await fs.rename(temporary, target);
    }).catch(() => { /* Diagnostics must never interrupt meter polling. */ });
  }

  async flush(): Promise<void> { await this.pending; }
}
