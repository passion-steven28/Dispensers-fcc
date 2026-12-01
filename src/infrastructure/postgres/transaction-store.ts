import type { DataSource, EntityManager } from 'typeorm';
import type { DeliveryAttempt, TransactionDiagnostics, TransactionStore as Store } from '../../application/transaction-store.js';
import type { PumpMapping } from '../../config.js';
import { ptsNumber, type SourceTransaction } from '../../domain/transaction.js';
import { buildEnvelope, checkEnvelopeSize } from '../pts/pts-payload.js';
import { TransactionEntity } from './entities/transaction.js';
import { TransactionUploadEntity } from './entities/transaction-upload.js';

const MAX_PTS_NUMBER = 65535;

function transactionId(value: string): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('Transaction ID range exhausted');
  return id;
}

export class TransactionStore implements Store {
  private lastAttemptedPump = 0;

  constructor(readonly db: DataSource) {}

  async diagnostics(now: number): Promise<TransactionDiagnostics> {
    const [lastCapture, queue, pendingErrors] = await Promise.all([
      this.db.query<{ id: string; pump: number; address: string; source_id: string; captured_at: Date }[]>(`
        SELECT t.id, u.pump, t.address, t.captured_at,
               substring(split_part(t.raw_frame, '|', 3) from '(?:^|;)TXN_ID=([0-9]+)(?:;|$)') AS source_id
        FROM transactions t JOIN transaction_uploads u ON u.transaction_id = t.id
        ORDER BY t.id DESC LIMIT 1
      `),
      this.db.query<{ pending_count: string; oldest_at: Date | null }[]>(`
        SELECT COUNT(*) AS pending_count, MIN(t.captured_at) AS oldest_at
        FROM transaction_uploads u JOIN transactions t ON t.id = u.transaction_id
        WHERE u.delivery_state = 'pending'
      `),
      this.db.query<{ transaction_id: string; pump: number; last_error: string }[]>(`
        SELECT transaction_id, pump, last_error FROM transaction_uploads
        WHERE delivery_state = 'pending' AND last_error IS NOT NULL ORDER BY pump, transaction_id
      `),
    ]);
    const capture = lastCapture[0];
    return {
      lastCapture: capture && {
        transactionId: transactionId(capture.id), pump: capture.pump, address: capture.address,
        sourceId: capture.source_id, capturedAt: capture.captured_at.getTime(),
      } || null,
      pendingCount: Number(queue[0].pending_count),
      oldestPendingAgeMs: queue[0].oldest_at === null ? null : Math.max(0, now - queue[0].oldest_at.getTime()),
      pendingErrors: pendingErrors.map(row => ({
        transactionId: transactionId(row.transaction_id), pump: row.pump, error: row.last_error,
      })),
    };
  }

  async capture(transaction: SourceTransaction, mapping: PumpMapping, ptsId: string): Promise<{ transactionId: number; isReplay: boolean }> {
    if (transaction.address !== mapping.address) throw new Error('Transaction address differs from station mapping');
    return this.db.transaction(async manager => {
      await manager.query('SET LOCAL synchronous_commit = on');
      // Capture allocates PTS numbers across all transactions from this station.
      await manager.query("SELECT pg_advisory_xact_lock(746010, hashtext(current_schema()))");
      const key = transaction.address + ':' + transaction.normalizedId;
      const [existing] = await manager.query<{
        id: string; end_local: string; volume: string; price: string; amount: string; total_volume: string;
        delivery_state: string; body_bytes: number;
      }[]>(`
        SELECT t.id, to_char(t.end_local, 'YYYY-MM-DD"T"HH24:MI:SS') AS end_local,
               t.volume::text, t.price::text, t.amount::text, t.total_volume::text,
               u.delivery_state, octet_length(u.body) AS body_bytes
        FROM transactions t LEFT JOIN transaction_uploads u ON u.transaction_id = t.id
        WHERE t.idempotency_key = $1
      `, [key]);
      if (existing) {
        if (existing.end_local !== transaction.dateTime ||
            ptsNumber(existing.volume, 'VOL') !== ptsNumber(transaction.volume, 'VOL') ||
            ptsNumber(existing.price, 'PRICE') !== ptsNumber(transaction.price, 'PRICE') ||
            ptsNumber(existing.amount, 'AMT') !== ptsNumber(transaction.amount, 'AMT') ||
            ptsNumber(existing.total_volume, 'TOT_VOL') !== ptsNumber(transaction.totalVolume, 'TOT_VOL')) {
          throw new Error('Conflicting source facts for existing transaction ' + existing.id);
        }
        if (existing.delivery_state === null) throw new Error('Transaction upload missing');
        if (existing.delivery_state === 'pending') checkEnvelopeSize(existing.body_bytes);
        return { transactionId: transactionId(existing.id), isReplay: true };
      }

      const now = new Date();
      await this.retirePending(manager, transaction.address, now);
      const [inserted] = await manager.query<{ id: string }[]>(`
        INSERT INTO transactions (idempotency_key, address, raw_frame, end_local, volume, price, amount, total_volume, captured_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id
      `, [key, transaction.address, transaction.rawFrame, transaction.dateTime, transaction.volume,
        transaction.price, transaction.amount, transaction.totalVolume, now]);
      const id = transactionId(inserted.id);
      const packetId = 1 + ((id - 1) % MAX_PTS_NUMBER);
      const ptsTransaction = await this.allocateTransaction(manager, mapping.pump, transaction.dateTime, transaction.normalizedId);
      const body = buildEnvelope(transaction, mapping, ptsId, packetId, ptsTransaction);
      await manager.query(`
        INSERT INTO transaction_uploads (transaction_id, pump, end_local, pts_transaction, packet_id, body)
        VALUES ($1, $2, $3, $4, $5, $6)
      `, [id, mapping.pump, transaction.dateTime, ptsTransaction, packetId, body]);
      return { transactionId: id, isReplay: false };
    });
  }

  private async allocateTransaction(manager: EntityManager, pump: number, end: string, sourceId: string): Promise<number> {
    const preferred = sourceId.length <= 5 ? Number(sourceId) : 0;
    if (preferred >= 1 && preferred <= MAX_PTS_NUMBER) {
      const occupied = await manager.query('SELECT 1 FROM transaction_uploads WHERE pump = $1 AND end_local = $2 AND pts_transaction = $3',
        [pump, end, preferred]);
      if (!occupied.length) return preferred;
    }
    const occupied = await manager.query<{ pts_transaction: number }[]>(`
      SELECT pts_transaction FROM transaction_uploads WHERE pump = $1 AND end_local = $2 ORDER BY pts_transaction
    `, [pump, end]);
    let candidate = 1;
    for (const row of occupied) {
      if (row.pts_transaction !== candidate) break;
      candidate++;
    }
    if (candidate > MAX_PTS_NUMBER) throw new Error('PTS transaction range exhausted for this pump and end time');
    return candidate;
  }

  async confirmRelease(id: number): Promise<void> {
    await this.db.getRepository(TransactionEntity).update({ id: String(id), releaseState: 'pending' },
      { releaseState: 'confirmed', releasedAt: new Date() });
  }

  async observeRelease(address: string): Promise<void> {
    await this.retirePending(this.db.manager, address, new Date());
  }

  private async retirePending(manager: EntityManager, address: string, now: Date): Promise<void> {
    await manager.getRepository(TransactionEntity).update({ address, releaseState: 'pending' },
      { releaseState: 'observed', releasedAt: now });
  }

  async beginDelivery(now: number, retryThrough: number | null = now): Promise<DeliveryAttempt | undefined> {
    const [row] = await this.db.query<{ transaction_id: string; pump: number; body: string; attempt_count: number }[]>(`
      WITH heads AS (SELECT MIN(transaction_id) AS transaction_id FROM transaction_uploads
        WHERE delivery_state = 'pending' GROUP BY pump),
      attempted AS (
        UPDATE transaction_uploads SET attempt_count = attempt_count + 1 WHERE transaction_id = (
          SELECT q.transaction_id FROM transaction_uploads q JOIN heads USING (transaction_id)
          WHERE (next_attempt_at IS NULL OR next_attempt_at <= $1)
            AND (last_error IS NULL OR next_attempt_at <= $2)
          ORDER BY pump <= $3, pump LIMIT 1
        ) AND delivery_state = 'pending'
        RETURNING transaction_id, pump, body, attempt_count
      ) SELECT * FROM attempted
    `, [new Date(now), retryThrough === null ? null : new Date(retryThrough), this.lastAttemptedPump]);
    if (!row) return undefined;
    this.lastAttemptedPump = row.pump;
    return { id: transactionId(row.transaction_id), pump: row.pump, body: row.body, attempt: row.attempt_count };
  }

  async markDelivered(id: number, now: number): Promise<void> {
    const result = await this.db.getRepository(TransactionUploadEntity).update({ transactionId: String(id), deliveryState: 'pending' },
      { deliveryState: 'delivered', deliveredAt: new Date(now), nextAttemptAt: null, lastError: null });
    if (result.affected !== 1) throw new Error('Pending transaction upload missing');
  }

  async retryDelivery(id: number, due: number, reason: string): Promise<void> {
    const result = await this.db.getRepository(TransactionUploadEntity).update({ transactionId: String(id), deliveryState: 'pending' },
      { nextAttemptAt: new Date(due), lastError: reason });
    if (result.affected !== 1) throw new Error('Pending transaction upload missing');
  }
}
