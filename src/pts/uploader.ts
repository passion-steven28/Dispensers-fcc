import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type { DeliveryAttempt, SalesStore } from '../storage/sales-store.js';
import type { DeliveryResult, PtsClient } from './client.js';

export interface UploadClock {
  now(): number;
  random(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export const systemClock: UploadClock = {
  now: Date.now,
  random: Math.random,
  sleep: (ms, signal) => delay(ms, undefined, { signal }),
};

export interface UploadEvent {
  saleId: number | null;
  pump: number | null;
  status: DeliveryResult['status'] | 'storage-error';
  at: number;
  error: string | null;
  attempt?: number;
  nextAttemptAt?: number;
}

type Observe = (result: UploadEvent) => void;
const active = new WeakSet<DatabaseSync>();

function retryDelay(attempt: number, clock: UploadClock): number {
  const ceiling = Math.min(60_000, 2000 * 2 ** Math.min(attempt - 1, 5));
  return Math.round(ceiling / 2 * (1 + clock.random()));
}

export async function uploadNext(
  store: SalesStore, client: PtsClient, clock: UploadClock, signal: AbortSignal, observe?: Observe,
): Promise<boolean> {
  if (signal.aborted || active.has(store.db)) return false;
  active.add(store.db);
  let sale: DeliveryAttempt | undefined;
  try {
    sale = store.beginDelivery(clock.now());
    if (!sale) return false;
    let result: DeliveryResult;
    try { result = await client(sale.body, signal); }
    catch { result = { status: 'retryable', reason: 'PTS connection failed' }; }
    const at = clock.now();
    let nextAttemptAt: number | undefined;
    if (result.status === 'delivered') {
      store.markDelivered(sale.id, at);
    } else {
      if (signal.aborted) return true;
      const wait = result.status === 'rejected' ? 300_000 : retryDelay(sale.attempt, clock);
      nextAttemptAt = at + wait;
      store.retryDelivery(sale.id, nextAttemptAt, result.reason);
    }
    observe?.({ saleId: sale.id, pump: sale.pump, status: result.status, at, attempt: sale.attempt, nextAttemptAt,
      error: result.status === 'delivered' ? null : result.reason });
    return true;
  } catch (error) {
    observe?.({ saleId: sale?.id ?? null, pump: sale?.pump ?? null, status: 'storage-error',
      at: clock.now(), error: 'Could not update the delivery ledger' });
    throw error;
  } finally { active.delete(store.db); }
}

export async function runUploader(
  store: SalesStore, client: PtsClient, clock: UploadClock, signal: AbortSignal, observe?: Observe,
): Promise<void> {
  while (!signal.aborted) {
    try {
      if (await uploadNext(store, client, clock, signal, observe)) continue;
    } catch {
      // A failed local commit leaves the same bytes pending. Pause before rereading the ledger.
    }
    if (!signal.aborted) {
      try { await clock.sleep(500, signal); }
      catch (error) { if (!signal.aborted) throw error; }
    }
  }
}
