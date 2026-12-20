/** Read-only virtual meters must reject switch commands, not undo them inside
 * the handler: Homebridge applies the requested state after a handler returns. */
export function readOnlyMeterHandlers(status?: { InvalidAction?: new (message?: string) => unknown }) {
  const rejectSwitch = async (): Promise<never> => {
    const message = 'This is a read-only energy meter, not a controllable outlet.';
    const ErrorType = status?.InvalidAction ?? Error;
    throw new ErrorType(message);
  };
  return {
    on: async () => undefined,
    off: rejectSwitch,
    toggle: rejectSwitch,
  };
}

interface MeasurementReader {
  getAccessoryState?(uuid: string, cluster: string): Promise<Record<string, unknown> | undefined>;
}

// Only verify Homebridge's local endpoint. This cannot confirm controller delivery.
export async function verifyMeasurement(
  matter: MeasurementReader, uuid: string, cluster: string, field: string, expected: number | null,
): Promise<boolean> {
  if (typeof matter.getAccessoryState !== 'function') return false;
  const state = await matter.getAccessoryState(uuid, cluster);
  const attribute = state?.[field];
  const value = field === 'activePower' ? attribute : (attribute as { energy?: unknown } | undefined)?.energy;
  if (value !== expected && !(typeof value === 'bigint' && Number(value) === expected)) {
    throw new Error(`Matter readback mismatch for ${field}: expected ${expected}, received ${String(value)}`);
  }
  return true;
}

interface StartupMeter {
  UUID: string;
  context?: { powerDisplayProxy?: boolean };
  clusters?: Record<string, Record<string, unknown>>;
}

interface StateWriter {
  clusterNames: { OnOff: string; ElectricalPowerMeasurement: string };
  updateAccessoryState(uuid: string, cluster: string, state: Record<string, unknown>): Promise<void>;
}

/** Reassert ephemeral state after registration has restored the cached endpoint.
 * Never overwrite lifetime energy or the intentionally opt-in daily gas proxy. */
export async function resetMeterStartupState(
  matter: StateWriter,
  accessories: StartupMeter[],
  onFailure: (uuid: string, cluster: string) => void,
): Promise<void> {
  for (const accessory of accessories) {
    const updates: Array<[string, Record<string, unknown>]> = [];
    if (accessory.clusters?.electricalPowerMeasurement && accessory.context?.powerDisplayProxy !== true) {
      updates.push([matter.clusterNames.ElectricalPowerMeasurement, { activePower: null }]);
    }
    updates.push([matter.clusterNames.OnOff, { onOff: true }]);
    for (const [cluster, state] of updates) {
      try {
        await matter.updateAccessoryState(accessory.UUID, cluster, state);
      } catch {
        onFailure(accessory.UUID, cluster);
      }
    }
  }
}
