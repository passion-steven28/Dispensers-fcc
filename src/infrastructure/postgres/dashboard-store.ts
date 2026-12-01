import type { DataSource } from 'typeorm';
import type {
  DashboardSummary, DashboardTransaction, DashboardTransactionPage, TransactionFilters,
} from '../../application/dashboard.js';

const orderBy: Record<TransactionFilters['sort'], string> = {
  newest: 't.end_local DESC, t.id DESC',
  oldest: 't.end_local ASC, t.id ASC',
  'amount-high': 't.amount DESC, t.id DESC',
  'amount-low': 't.amount ASC, t.id ASC',
};

const uploadIsHead = `NOT EXISTS (
  SELECT 1 FROM transaction_uploads older
  WHERE older.pump = u.pump AND older.delivery_state = 'pending' AND older.transaction_id < u.transaction_id
)`;

export class DashboardStore {
  constructor(private readonly db: DataSource) {}

  async summary(timezone: string): Promise<DashboardSummary> {
    const [row] = await this.db.query<DashboardSummary[]>(`
      WITH station_day AS (SELECT date_trunc('day', CURRENT_TIMESTAMP AT TIME ZONE $1) AS starts)
      SELECT today.count AS "transactionsToday", today.volume AS "volumeToday", today.amount AS "amountToday",
             queue.pending AS "pendingUploads", queue.failed AS "failedUploads", queue.retry AS "nextRetryAt"
      FROM (
        SELECT COUNT(*)::int AS count, COALESCE(SUM(volume), 0)::text AS volume, COALESCE(SUM(amount), 0)::text AS amount
        FROM transactions, station_day
        WHERE end_local >= starts AND end_local < starts + interval '1 day'
      ) today CROSS JOIN (
        SELECT COUNT(*)::int AS pending, COUNT(last_error)::int AS failed,
               MIN(next_attempt_at) FILTER (WHERE last_error IS NOT NULL) AS retry
        FROM transaction_uploads WHERE delivery_state = 'pending'
      ) queue
    `, [timezone]);
    return row;
  }

  async transactions(filters: TransactionFilters): Promise<DashboardTransactionPage> {
    const from = `
      FROM transactions t JOIN transaction_uploads u ON u.transaction_id = t.id
      WHERE ($1 = '' OR position(lower($1) in lower(t.idempotency_key)) > 0
                           OR position($1 in t.id::text) > 0
                           OR position($1 in u.pts_transaction::text) > 0
                           OR position($1 in COALESCE(substring(split_part(t.raw_frame, '|', 3) from '(?:^|;)TXN_ID=([0-9]+)(?:;|$)'), '')) > 0)
        AND ($2::integer IS NULL OR u.pump = $2)
        AND ($3 = 'all' OR $3 = 'delivered' AND u.delivery_state = 'delivered'
          OR u.delivery_state = 'pending' AND (($3 = 'failed' AND u.last_error IS NOT NULL)
                                           OR ($3 = 'pending' AND u.last_error IS NULL)))
        AND ($4 = 'all' OR t.release_state = $4)
    `;
    const params = [filters.search, filters.pump, filters.upload, filters.release];
    const [{ total }] = await this.db.query<{ total: number }[]>(`SELECT COUNT(*)::int AS total ${from}`, params);
    const page = Math.min(filters.page, Math.max(1, Math.ceil(total / filters.size)));
    const items = await this.db.query<DashboardTransaction[]>(`
      SELECT t.id::text AS id,
        COALESCE(substring(split_part(t.raw_frame, '|', 3) from '(?:^|;)TXN_ID=([0-9]+)(?:;|$)'),
                 split_part(t.idempotency_key, ':', 2)) AS "sourceId",
        u.pump, t.address, to_char(t.end_local, 'YYYY-MM-DD"T"HH24:MI:SS') AS "endedAt",
        t.volume::text, t.price::text, t.amount::text, t.total_volume::text AS "totalVolume",
        t.release_state AS release,
        CASE WHEN u.delivery_state = 'pending' AND u.last_error IS NOT NULL THEN 'failed' ELSE u.delivery_state END AS upload,
        u.attempt_count AS attempts, u.next_attempt_at AS "nextRetryAt", u.delivered_at AS "deliveredAt",
        u.last_error AS "lastError",
        (u.delivery_state = 'pending' AND u.last_error IS NOT NULL
          AND (u.next_attempt_at IS NULL OR u.next_attempt_at > now()) AND ${uploadIsHead}) AS "canRetry"
      ${from}
      ORDER BY ${orderBy[filters.sort]} LIMIT $5 OFFSET $6
    `, [...params, filters.size, (page - 1) * filters.size]);
    return { items, total, page, size: filters.size };
  }

  async requestRetry(id: string, now: Date): Promise<boolean> {
    const updated = await this.db.query<{ transaction_id: string }[]>(`
      WITH requested AS (
        UPDATE transaction_uploads u SET next_attempt_at = $2
        WHERE u.transaction_id = $1 AND u.delivery_state = 'pending' AND u.last_error IS NOT NULL
          AND (u.next_attempt_at IS NULL OR u.next_attempt_at > $2)
          AND ${uploadIsHead}
        RETURNING u.transaction_id
      ) SELECT * FROM requested
    `, [id, now]);
    return updated.length === 1;
  }
}
