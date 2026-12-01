import type { PumpMapping } from '../config.js';
import type { SourceTransaction } from '../domain/transaction.js';

export interface DeliveryAttempt {
  id: number;
  pump: number;
  body: string;
  attempt: number;
}

export interface TransactionDiagnostics {
  lastCapture: { transactionId: number; pump: number; address: string; sourceId: string; capturedAt: number } | null;
  pendingCount: number;
  oldestPendingAgeMs: number | null;
  pendingErrors: { transactionId: number; pump: number; error: string }[];
}

export interface TransactionStore {
  diagnostics(now: number): Promise<TransactionDiagnostics>;
  capture(transaction: SourceTransaction, mapping: PumpMapping, ptsId: string): Promise<{ transactionId: number; isReplay: boolean }>;
  confirmRelease(transactionId: number): Promise<void>;
  observeRelease(address: string): Promise<void>;
  beginDelivery(now: number, retryThrough?: number | null): Promise<DeliveryAttempt | undefined>;
  markDelivered(transactionId: number, now: number): Promise<void>;
  retryDelivery(transactionId: number, due: number, reason: string): Promise<void>;
}
