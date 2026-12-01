import { randomBytes } from 'node:crypto';
import type { TestContext } from 'node:test';
import type { DataSource } from 'typeorm';
import { createDataSource, validateDatabaseUrl } from '../../src/infrastructure/postgres/data-source.js';

export async function openTestDatabase(connectionString: string) {
  const schema = 'fcc_test_' + randomBytes(8).toString('hex');
  const url = new URL(validateDatabaseUrl(connectionString, 'TEST_DATABASE_URL'));
  url.searchParams.delete('fcc_schema');
  const admin = await createDataSource(url.href).initialize();
  url.searchParams.set('fcc_schema', schema);
  let dataSource = createDataSource(url.href);

  async function close() {
    try {
      if (dataSource.isInitialized) await dataSource.destroy();
      await admin.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    } finally {
      await admin.destroy();
    }
  }

  try {
    await admin.query('CREATE SCHEMA "' + schema + '"');
    await dataSource.initialize();
    await dataSource.runMigrations({ transaction: 'all' });
  } catch (error) {
    await close();
    throw error;
  }
  return {
    databaseUrl: url.href, schema, dataSource, close,
    async reopen() {
      if (dataSource.isInitialized) await dataSource.destroy();
      dataSource = await createDataSource(url.href).initialize();
      return dataSource;
    },
  };
}

export async function testDatabase(t: TestContext) {
  const db = await openTestDatabase(validateDatabaseUrl(process.env.TEST_DATABASE_URL, 'TEST_DATABASE_URL'));
  t.after(db.close);
  return db;
}

export interface TransactionRow {
  id: string;
  address: string;
  idempotency_key: string;
  source_id: string;
  end_local: string;
  volume: string;
  price: string;
  amount: string;
  total_volume: string;
  body: string;
  pump: number;
  pts_transaction: number;
  packet_id: number;
  release_state: string;
  delivery_state: string;
  attempt_count: number;
  next_attempt_at: Date | null;
  last_error: string | null;
}

export async function readTransactions(db: DataSource): Promise<TransactionRow[]> {
  return db.query(`
    SELECT t.*, u.body, u.pump, u.pts_transaction, u.packet_id, u.delivery_state,
      u.attempt_count, u.next_attempt_at, u.last_error,
      to_char(t.end_local, 'YYYY-MM-DD"T"HH24:MI:SS') AS end_local,
      substring(split_part(t.raw_frame, '|', 3) from '(?:^|;)TXN_ID=([0-9]+)(?:;|$)') AS source_id
    FROM transactions t LEFT JOIN transaction_uploads u ON u.transaction_id = t.id ORDER BY t.id
  `);
}

export async function rejectUploadWrites(db: DataSource, event: 'INSERT' | 'UPDATE', deferred = false) {
  await db.query(`
    CREATE FUNCTION test_reject_upload() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'injected upload write failure';
    END;
    $$;
    CREATE ${deferred ? 'CONSTRAINT ' : ''}TRIGGER test_reject_upload
      AFTER ${event === 'UPDATE' ? 'UPDATE OF delivery_state' : event} ON transaction_uploads
      ${deferred ? 'DEFERRABLE INITIALLY DEFERRED' : ''}
      FOR EACH ROW EXECUTE FUNCTION test_reject_upload();
  `);
}

export async function resumeUploadWrites(db: DataSource) {
  await db.query('DROP TRIGGER test_reject_upload ON transaction_uploads; DROP FUNCTION test_reject_upload()');
}
