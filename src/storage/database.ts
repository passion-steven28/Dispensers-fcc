import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export function immediateTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    // Some SQLite errors, including SQLITE_FULL, can roll back the transaction themselves.
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

/** Called inside a write transaction so two identities cannot claim the same empty ledger. */
export function bindLedgerIdentity(db: DatabaseSync, ptsId: string): void {
  const row = db.prepare('SELECT pts_id FROM ledger_identity WHERE singleton = 1').get();
  if (!row) {
    db.prepare('INSERT INTO ledger_identity (singleton, pts_id) VALUES (1, ?)').run(ptsId);
  } else if (row.pts_id !== ptsId) {
    throw new Error('Ledger controller identity differs from configured PTS_ID');
  }
}

export function openLedger(path: string, ptsId?: string): DatabaseSync {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    const mode = db.prepare('PRAGMA journal_mode = WAL').get();
    db.exec('PRAGMA synchronous = FULL');
    if (mode?.journal_mode !== 'wal' || db.prepare('PRAGMA synchronous').get()?.synchronous !== 2) {
      throw new Error('Ledger requires SQLite WAL and synchronous=FULL');
    }
    immediateTransaction(db, () => {
      const version = db.prepare('PRAGMA user_version').get()?.user_version;
      if (version === 0) {
        const migration = new URL('./migrations/001-create-sales.sql', import.meta.url);
        db.exec(readFileSync(migration, 'utf8'));
        db.exec('PRAGMA user_version = 1');
      } else if (version !== 1) {
        throw new Error('Unsupported ledger schema version ' + version);
      }
      if (ptsId !== undefined) bindLedgerIdentity(db, ptsId);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
