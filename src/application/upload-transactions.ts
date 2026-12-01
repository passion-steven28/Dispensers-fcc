import { once, type EventEmitter } from 'node:events';
import { schedule } from 'node-cron';
import type { DeliveryAttempt, TransactionStore } from './transaction-store.js';
import type { DeliveryResult, PtsClient } from '../infrastructure/pts/client.js';

export interface UploadClock {
  now(): number;
}

export const systemClock: UploadClock = {
  now: Date.now,
};

export interface UploadEvent {
  transactionId: number | null;
  pump: number | null;
  status: DeliveryResult['status'] | 'storage-error';
  at: number;
  error: string | null;
  attempt?: number;
  nextAttemptAt?: number;
}

type Observe = (result: UploadEvent) => void;
const active = new WeakSet<TransactionStore>();
const RETRY_INTERVAL_MS = 5 * 60_000;

export async function uploadNext(
  store: TransactionStore, client: PtsClient, clock: UploadClock, signal: AbortSignal, observe?: Observe,
  retryThrough?: number | null,
): Promise<boolean> {
  if (signal.aborted || active.has(store)) return false;
  active.add(store);
  let transaction: DeliveryAttempt | undefined;
  try {
    transaction = await store.beginDelivery(clock.now(), retryThrough);
    if (!transaction || signal.aborted) return false;
    let result: DeliveryResult;
    try { result = await client(transaction.body, signal); }
    catch { result = { status: 'retryable', reason: 'PTS connection failed' }; }
    const at = clock.now();
    let nextAttemptAt: number | undefined;
    if (result.status === 'delivered') {
      await store.markDelivered(transaction.id, at);
    } else {
      if (signal.aborted) return true;
      nextAttemptAt = at + RETRY_INTERVAL_MS - (at % RETRY_INTERVAL_MS);
      await store.retryDelivery(transaction.id, nextAttemptAt, result.reason);
    }
    observe?.({ transactionId: transaction.id, pump: transaction.pump, status: result.status, at, attempt: transaction.attempt, nextAttemptAt,
      error: result.status === 'delivered' ? null : result.reason });
    return true;
  } catch (error) {
    observe?.({ transactionId: transaction?.id ?? null, pump: transaction?.pump ?? null, status: 'storage-error',
      at: clock.now(), error: 'Could not update the transaction upload' });
    throw error;
  } finally { active.delete(store); }
}

export async function runUploader(
  store: TransactionStore, client: PtsClient, clock: UploadClock, signal: AbortSignal, observe?: Observe,
  retryRequests?: EventEmitter,
): Promise<void> {
  if (signal.aborted) return;
  let inFlight: Promise<void> | undefined;
  let retryThrough: number | null = null;

  async function drainDueUploads() {
    try {
      while (!signal.aborted) {
        const cutoff = retryThrough;
        if (await uploadNext(store, client, clock, signal, observe, cutoff)) continue;
        if (cutoff === retryThrough) return;
      }
    } catch {
      // A failed database update leaves the same payload pending.
    } finally {
      retryThrough = null;
    }
  }

  function runIfIdle() {
    if (signal.aborted || inFlight) return;
    inFlight = drainDueUploads().finally(() => { inFlight = undefined; });
  }

  const stopped = once(signal, 'abort');
  const newUploads = schedule('* * * * * *', runIfIdle);
  function runDueRetries() {
    retryThrough = clock.now();
    runIfIdle();
  }
  const retries = schedule('*/5 * * * *', runDueRetries, { name: 'retry-transaction-uploads', timezone: 'UTC' });
  retryRequests?.on('retry', runDueRetries);
  runIfIdle();
  await stopped;
  retryRequests?.off('retry', runDueRetries);
  await Promise.all([newUploads.destroy(), retries.destroy()]);
  await inFlight;
}
