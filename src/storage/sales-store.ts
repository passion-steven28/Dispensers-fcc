import type { DatabaseSync } from 'node:sqlite';
import type { PumpMapping } from '../config.js';
import { buildEnvelope, checkEnvelopeSize } from '../sales/pts-payload.js';
import { ptsNumber, type SourceSale } from '../sales/sale.js';
import { bindLedgerIdentity, immediateTransaction } from './database.js';

const MAX_PTS_NUMBER = 65535;

export interface DeliveryAttempt {
  id: number;
  pump: number;
  body: string;
  attempt: number;
}

export class SalesStore {
  private lastAttemptedPump = 0;

  constructor(readonly db: DatabaseSync) {}

  diagnostics(now: number) {
    const lastCapture = this.db.prepare(`
      SELECT id AS saleId, pump, address, source_id_raw AS sourceId, captured_at AS capturedAt
      FROM transactions ORDER BY id DESC LIMIT 1
    `).get() ?? null;
    const queue = this.db.prepare(`
      SELECT COUNT(*) AS pendingCount, MIN(captured_at) AS oldestAt FROM transactions WHERE delivery_state = 'pending'
    `).get()!;
    const pendingErrors = this.db.prepare(`
      SELECT id AS saleId, pump, last_error AS error FROM transactions
      WHERE delivery_state = 'pending' AND last_error IS NOT NULL ORDER BY pump, id
    `).all();
    return {
      lastCapture, pendingCount: Number(queue.pendingCount),
      oldestPendingAgeMs: queue.oldestAt === null ? null : Math.max(0, now - Number(queue.oldestAt)),
      pendingErrors,
    };
  }

  capture(sale: SourceSale, mapping: PumpMapping, ptsId: string): { saleId: number; isReplay: boolean } {
    if (sale.address !== mapping.address) throw new Error('Sale address differs from station mapping');
    return immediateTransaction(this.db, () => {
      bindLedgerIdentity(this.db, ptsId);
      const existing = this.db.prepare(`
        SELECT id, end_local, volume, price, amount, total_volume, delivery_state, octet_length(body) AS body_bytes
        FROM transactions
        WHERE pts_id = ? AND address = ? AND source_id_normalized = ?
      `).get(ptsId, sale.address, sale.normalizedId);
      if (existing) {
        // ptsNumber checks exact decimal round-tripping before returning a number.
        if (existing.end_local !== sale.dateTime ||
            ptsNumber(String(existing.volume), 'VOL') !== ptsNumber(sale.volume, 'VOL') ||
            ptsNumber(String(existing.price), 'PRICE') !== ptsNumber(sale.price, 'PRICE') ||
            ptsNumber(String(existing.amount), 'AMT') !== ptsNumber(sale.amount, 'AMT') ||
            ptsNumber(String(existing.total_volume), 'TOT_VOL') !== ptsNumber(sale.totalVolume, 'TOT_VOL')) {
          throw new Error('Conflicting source facts for existing sale ' + existing.id);
        }
        if (existing.delivery_state === 'pending') checkEnvelopeSize(Number(existing.body_bytes));
        return { saleId: Number(existing.id), isReplay: true };
      }

      const lastId = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM transactions').get()!;
      const saleId = Number(lastId.id) + 1;
      if (!Number.isSafeInteger(saleId)) throw new Error('Ledger capture ID range exhausted');
      const packetId = 1 + ((saleId - 1) % MAX_PTS_NUMBER);
      const transaction = this.allocateTransaction(ptsId, mapping.pump, sale.dateTime, sale.normalizedId);
      const body = buildEnvelope(sale, mapping, ptsId, packetId, transaction);
      const now = Date.now();
      this.retirePending(ptsId, sale.address, now);
      this.db.prepare(`
        INSERT INTO transactions (
          id, pts_id, address, source_id_raw, source_id_normalized, raw_frame, end_local,
          volume, price, amount, total_volume, pump, nozzle, fuel_grade_id, fuel_grade_name,
          pts_transaction, packet_id, body, captured_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(saleId, ptsId, sale.address, sale.originalId, sale.normalizedId, sale.rawFrame, sale.dateTime,
        sale.volume, sale.price, sale.amount, sale.totalVolume, mapping.pump, mapping.nozzle,
        mapping.fuelGradeId, mapping.fuelGradeName, transaction, packetId, body, now);
      return { saleId, isReplay: false };
    });
  }

  private allocateTransaction(ptsId: string, pump: number, end: string, sourceId: string): number {
    if (sourceId.length <= 5) {
      const preferred = Number(sourceId);
      if (preferred >= 1 && preferred <= MAX_PTS_NUMBER && !this.db.prepare(`
        SELECT 1 FROM transactions WHERE pts_id = ? AND pump = ? AND pts_transaction = ? AND end_local = ?
      `).get(ptsId, pump, preferred, end)) return preferred;
    }
    const occupied = this.db.prepare(`
      SELECT pts_transaction FROM transactions WHERE pts_id = ? AND pump = ? AND end_local = ? ORDER BY pts_transaction
    `).iterate(ptsId, pump, end);
    let candidate = 1;
    for (const row of occupied) {
      if (row.pts_transaction !== candidate) break;
      candidate++;
    }
    if (candidate > MAX_PTS_NUMBER) throw new Error('PTS transaction range exhausted for this pump and end time');
    return candidate;
  }

  confirmRelease(saleId: number): void {
    this.db.prepare(`
      UPDATE transactions SET release_state = 'confirmed', released_at = ? WHERE id = ? AND release_state = 'pending'
    `).run(Date.now(), saleId);
  }

  observeRelease(ptsId: string, address: string): void {
    this.retirePending(ptsId, address, Date.now());
  }

  private retirePending(ptsId: string, address: string, now: number): void {
    this.db.prepare(`
      UPDATE transactions SET release_state = 'observed', released_at = ?
      WHERE pts_id = ? AND address = ? AND release_state = 'pending'
    `).run(now, ptsId, address);
  }

  beginDelivery(now: number): DeliveryAttempt | undefined {
    // A deferred head still holds all later sales for its frozen PTS pump.
    const row = this.db.prepare(`
      WITH heads AS (SELECT MIN(id) AS id FROM transactions WHERE delivery_state = 'pending' GROUP BY pump)
      UPDATE transactions SET attempt_count = attempt_count + 1 WHERE id = (
        SELECT queued.id FROM transactions AS queued JOIN heads USING (id) WHERE next_attempt_at <= ?
        ORDER BY pump <= ?, pump LIMIT 1
      )
      RETURNING id, pump, body, attempt_count
    `).get(now, this.lastAttemptedPump);
    if (!row) return undefined;
    this.lastAttemptedPump = Number(row.pump);
    return { id: Number(row.id), pump: this.lastAttemptedPump, body: String(row.body), attempt: Number(row.attempt_count) };
  }

  markDelivered(id: number, now: number): void {
    const result = this.db.prepare(`
      UPDATE transactions SET delivery_state = 'delivered', delivered_at = ?, next_attempt_at = 0, last_error = NULL
      WHERE id = ? AND delivery_state = 'pending'
    `).run(now, id);
    if (result.changes !== 1) throw new Error('Pending delivery missing from ledger');
  }

  retryDelivery(id: number, due: number, reason: string): void {
    const result = this.db.prepare(`
      UPDATE transactions SET next_attempt_at = ?, last_error = ? WHERE id = ? AND delivery_state = 'pending'
    `).run(due, reason, id);
    if (result.changes !== 1) throw new Error('Pending delivery missing from ledger');
  }
}
