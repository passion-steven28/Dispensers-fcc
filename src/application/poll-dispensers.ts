import { setTimeout as delay } from 'node:timers/promises';
import type { Config, PumpMapping } from '../config.js';
import type { FccLogger } from '../logging.js';
import { captureFrame } from './capture-transaction.js';
import type { TransactionStore } from './transaction-store.js';
import type { SerialExchange } from '../infrastructure/serial/port.js';
import { statusNames } from '../infrastructure/serial/protocol.js';

type PollConfig = Pick<Config, 'ptsId' | 'mappings'>;
type Status = keyof typeof statusNames;
export const offlineAfterMisses = 3;

// Driver, database and malformed receipt errors can contain input from outside the FCC.
function pollFailureReason(error: string): string {
  if (/^\d{2} (STATUS|GET_TXN|ACK_TXN) deadline exceeded/.test(error)) {
    if (error.includes('request was not written')) return 'The FCC timed out before it could send the request';
    if (error.includes('serial write/drain did not finish')) return 'The serial driver did not finish sending the request in time';
    if (error.includes('literal line ending')) return 'The simulator sent a typed line ending. Set the last two bytes to 0D 0A';
    if (error.includes('checksum mismatch')) return 'Serial reply checksum mismatch';
    if (error.includes('no matching reply')) return 'Bytes arrived, but none matched the request';
    if (error.includes('no bytes received')) return 'No bytes arrived before the timeout';
    return 'Serial reply timed out';
  }
  if (/access denied|permission denied|cannot lock|resource busy/i.test(error)) return 'Serial port is busy or inaccessible';
  if (/serial port|reconnect|file not found|cannot find/i.test(error)) return 'Serial port unavailable';
  if (/^Dispenser \d{2} returned error code \d{2} for (STATUS|GET_TXN|ACK_TXN)$/.test(error)) return error;
  if (error.startsWith('Conflicting source facts')) return 'Conflicting facts for the stored transaction';
  return 'Poll could not complete; see local diagnostics';
}

export interface NozzleSnapshot {
  address: string;
  status: Status | null;
  lastSuccessfulPollAt: number | null;
  missedStatusPolls: number;
  lastError: string | null;
}

export class PollState {
  private readonly nozzles = new Map<string, NozzleSnapshot>();

  constructor(mappings: readonly PumpMapping[], readonly logger?: FccLogger,
    private readonly statusChanged?: (nozzles: NozzleSnapshot[]) => void) {
    for (const { address } of mappings) {
      this.nozzles.set(address, { address, status: null, lastSuccessfulPollAt: null, missedStatusPolls: 0, lastError: null });
    }
  }

  recordStatus(address: string, status: Status) {
    const nozzle = this.nozzles.get(address)!;
    const changed = status !== nozzle.status || nozzle.missedStatusPolls >= offlineAfterMisses;
    if (status !== nozzle.status) {
      this.logger?.info({ event: 'pump_status', address, status, previousStatus: nozzle.status, state: statusNames[status] },
        'Dispenser ' + address + ' is ' + statusNames[status]);
    }
    nozzle.status = status;
    nozzle.lastSuccessfulPollAt = Date.now();
    nozzle.missedStatusPolls = 0;
    if (changed) this.statusChanged?.(this.snapshot());
  }

  recordMissedStatus(address: string) {
    const nozzle = this.nozzles.get(address)!;
    nozzle.missedStatusPolls++;
    if (nozzle.missedStatusPolls === offlineAfterMisses) this.statusChanged?.(this.snapshot());
  }

  recordError(address: string, error: string | null) {
    const nozzle = this.nozzles.get(address)!;
    if (error !== null && nozzle.lastError === null) {
      const reason = pollFailureReason(error);
      this.logger?.warn({ event: 'poll_failed', address, reason }, `Pump ${address} poll failed | ${reason}`);
    } else if (error === null && nozzle.lastError !== null) {
      this.logger?.info({ event: 'poll_recovered', address }, `Pump ${address} is responding again`);
    }
    nozzle.lastError = error;
  }

  snapshot(): NozzleSnapshot[] { return Array.from(this.nozzles.values(), nozzle => ({ ...nozzle })); }
}

export async function pollOnce(
  address: string, bus: SerialExchange, store: TransactionStore, config: PollConfig, signal: AbortSignal, state?: PollState,
): Promise<void> {
  let status: Status;
  try {
    const { data } = await bus.exchange(address, 'STATUS', '', signal);
    if (data !== '01' && data !== '02' && data !== '03') throw new Error('Unknown dispenser status');
    status = data;
  } catch (error) {
    if (!signal.aborted) state?.recordMissedStatus(address);
    throw error;
  }
  state?.recordStatus(address, status);
  if (status === '03') {
    const frame = await bus.exchange(address, 'GET_TXN', '', signal);
    const { transactionId, ackToken } = await captureFrame(store, frame, config, state?.logger);
    await bus.exchange(address, 'ACK_TXN', 'TXN_ID=' + ackToken, signal);
    await store.confirmRelease(transactionId);
    state?.logger?.info({ event: 'transaction_acknowledged', address, transactionId }, 'Dispenser confirmed transaction acknowledgment');
  } else {
    await store.observeRelease(address);
  }
}

interface PollOptions {
  state?: PollState;
  intervalMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export async function runPoller(
  bus: SerialExchange, store: TransactionStore, config: PollConfig, signal: AbortSignal, options: PollOptions = {},
): Promise<void> {
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
  const intervalMs = options.intervalMs ?? 2000;
  let index = 0;
  while (!signal.aborted) {
    const started = now();
    const { address } = config.mappings[index];
    index = (index + 1) % config.mappings.length;
    try {
      await pollOnce(address, bus, store, config, signal, options.state);
      options.state?.recordError(address, null);
    } catch (error) {
      if (signal.aborted) break;
      const reason = error instanceof Error && error.name === 'QueryFailedError'
        ? 'Transaction database operation failed'
        : error instanceof Error ? error.message : 'Serial poll failed';
      options.state?.recordError(address, reason);
    }
    const remainder = Math.ceil(intervalMs - (now() - started));
    if (remainder > 0 && !signal.aborted) {
      try { await sleep(remainder, signal); }
      catch (error) { if (!signal.aborted) throw error; }
    }
  }
}
