import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DataSource } from 'typeorm';
import { loadConfig } from '../src/config.js';
import { captureFrame } from '../src/application/capture-transaction.js';
import { buildEnvelope } from '../src/infrastructure/pts/pts-payload.js';
import { parseTransaction } from '../src/infrastructure/serial/parse-transaction.js';
import { FrameDecoder, type Frame } from '../src/infrastructure/serial/protocol.js';
import { openDatabase } from '../src/infrastructure/postgres/data-source.js';
import { testDatabase, readTransactions, rejectUploadWrites, resumeUploadWrites } from './fixtures/postgres.js';
import { TransactionStore } from '../src/infrastructure/postgres/transaction-store.js';

const data = 'TXN_ID=1050;DATE=250215;TIME=113045;VOL=12.64;PRICE=321;AMT=4058;TOT_VOL=1538970.98;';
const raw = ':01|TXN|' + data + '|5E\r\n';
const [fixture] = new FrameDecoder().push(Buffer.from(raw));
const mapping = { address: '01', pump: 1, nozzle: 1, fuelGradeId: 1, fuelGradeName: 'CNG' };

function record(changed: string, address = '01'): Frame {
  const body = address + '|TXN|' + changed;
  const checksum = [...Buffer.from(body)].reduce((xor, byte) => xor ^ byte, 0);
  return new FrameDecoder().push(Buffer.from(':' + body + '|' + checksum.toString(16).toUpperCase().padStart(2, '0') + '\r\n'))[0];
}

test('PDF transaction maps to exactly one jsonPTS packet with the dispenser-reported amount', () => {
  const transaction = parseTransaction(fixture);
  assert.deepEqual(transaction, {
    address: '01', originalId: '1050', normalizedId: '1050', dateTime: '2025-02-15T11:30:45',
    volume: '12.64', price: '321', amount: '4058', totalVolume: '1538970.98', rawFrame: raw,
  });
  assert.deepEqual(JSON.parse(buildEnvelope(transaction, mapping, 'FCC001', 1, 1050)), {
    Protocol: 'jsonPTS', PtsId: 'FCC001', Packets: [{
      Id: 1, Type: 'UploadPumpTransaction', Data: {
        Pump: 1, Nozzle: 1, Transaction: 1050, DateTime: '2025-02-15T11:30:45', FuelGradeId: 1,
        FuelGradeName: 'CNG', Volume: 12.64, Price: 321, Amount: 4058, TotalVolume: 1538970.98,
      },
    }],
  });
});

test('preserves source digits for acknowledgment and measurement text for storage', () => {
  const frame = record(data.replace('ID=1050', 'ID=0001050').replace('12.64', '00012.6400').replace('250215', '000229'));
  const transaction = parseTransaction(frame);
  assert.equal(transaction.originalId, '0001050');
  assert.equal(transaction.normalizedId, '1050');
  assert.equal(transaction.volume, '00012.6400');
  assert.equal(transaction.rawFrame, frame.raw);
  assert.equal(transaction.dateTime, '2000-02-29T11:30:45');
  assert.equal(JSON.parse(buildEnvelope(transaction, mapping, 'FCC001', 2, 1050)).Packets[0].Data.Volume, 12.64);
  const largeId = '9'.repeat(30);
  assert.equal(parseTransaction(record(data.replace('1050', largeId))).normalizedId, largeId);
});

test('the serialized envelope fits the receiver at exactly 256 KiB', () => {
  const transaction = parseTransaction(fixture);
  const build = (fuelGradeName: string) => buildEnvelope(transaction, { ...mapping, fuelGradeName }, 'FCC001', 1, 1050);
  const bytesLeft = 256 * 1024 - Buffer.byteLength(build('⛽"'));
  const label = '⛽"' + 'x'.repeat(bytesLeft);
  assert.equal(Buffer.byteLength(build(label)), 256 * 1024);
  assert.throws(() => build(label + 'x'), /256 KiB/);
});

test('rejects calendar, clock, field and decimal errors before capture', () => {
  for (const invalid of [
    '250229', '240230', '250431', '251300', '250001', '250200', '50215',
  ]) assert.throws(() => parseTransaction(record(data.replace('250215', invalid))), /DATE/);
  for (const invalid of ['240000', '116045', '113060', '13045']) {
    assert.throws(() => parseTransaction(record(data.replace('113045', invalid))), /TIME/);
  }
  for (const keyValue of data.split(';').filter(Boolean)) {
    assert.throws(() => parseTransaction(record(data.replace(keyValue + ';', ''))));
    assert.throws(() => parseTransaction(record(data + keyValue + ';')));
  }
  for (const value of ['9007199254740993', '0.10000000000000001', '1e4', '-1', '.5', '1.', '1 2', '', '1'.repeat(350)]) {
    assert.throws(() => parseTransaction(record(data.replace('12.64', value))), /VOL/);
  }
  for (const invalid of ['+1050', '10.50', '']) assert.throws(() => parseTransaction(record(data.replace('ID=1050', 'ID=' + invalid))));
  assert.throws(() => parseTransaction({ ...fixture, command: 'STATUS' }));
});

test('admits exact JSON decimals even when JSON uses exponential notation', () => {
  for (const decimal of ['0.00000010', '1000000000000000000000', '00.0000']) {
    const transaction = parseTransaction(record(data.replace('12.64', decimal)));
    assert.equal(transaction.volume, decimal);
    assert.equal(JSON.parse(buildEnvelope(transaction, mapping, 'FCC001', 1, 1050)).Packets[0].Data.Volume, Number(decimal));
  }
});

const captureConfig = { mappings: [mapping, { ...mapping, address: '02', pump: 2 }], ptsId: 'FCC001' };

test('TypeORM migrates a fresh schema once and enforces the transaction and upload constraints', async t => {
  const { dataSource: db, databaseUrl, schema } = await testDatabase(t);
  assert.deepEqual(await db.runMigrations(), []);
  const tables = await db.query('SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename', [schema]);
  assert.deepEqual(tables.map((row: { tablename: string }) => row.tablename),
    ['transaction_uploads', 'transactions', 'typeorm_migrations']);
  assert.equal((await db.query('SELECT name FROM typeorm_migrations')).length, 1);
  const opened = await openDatabase(databaseUrl);
  await opened.destroy();
  const store = new TransactionStore(db);
  await store.capture(parseTransaction(fixture), mapping, 'FCC001');
  await assert.rejects(db.query(`
    INSERT INTO transactions (idempotency_key,address,raw_frame,end_local,volume,price,amount,total_volume,captured_at)
    SELECT idempotency_key,address,raw_frame,end_local,volume,price,amount,total_volume,captured_at FROM transactions
  `), /duplicate key/);
  await assert.rejects(db.query(`
    INSERT INTO transaction_uploads (transaction_id,pump,end_local,pts_transaction,packet_id,body)
    SELECT 999,pump,end_local,100,packet_id,body FROM transaction_uploads
  `), /foreign key/);
  await assert.rejects(db.query('UPDATE transaction_uploads SET packet_id=65536'), /check constraint/);
  const other = await store.capture(parseTransaction(record(data.replace('1050', '1051'))), mapping, 'FCC001');
  await assert.rejects(db.query('UPDATE transaction_uploads SET pts_transaction=1050 WHERE transaction_id=$1',
    [other.transactionId]), /duplicate key/);
  await db.query('DROP TABLE typeorm_migrations');
  await assert.rejects(openDatabase(databaseUrl), /typeorm_migrations/);
});

test('startup refuses a PostgreSQL server with fsync disabled', async t => {
  const { databaseUrl } = await testDatabase(t);
  const query = DataSource.prototype.query;
  t.mock.method(DataSource.prototype, 'query', async function (this: DataSource, sql: string, parameters?: unknown[]) {
    if (sql === 'SHOW fsync') return [{ fsync: 'off' }];
    return query.call(this, sql, parameters);
  });
  await assert.rejects(async () => {
    const db = await openDatabase(databaseUrl);
    await db.destroy();
  }, /fsync/);
});

test('the compiled migration command runs twice from an external working directory', async t => {
  const { dataSource: db, databaseUrl } = await testDatabase(t);
  const directory = mkdtempSync(join(tmpdir(), 'fcc-migration-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  await db.undoLastMigration();
  const entry = new URL('../src/infrastructure/postgres/migrate.js', import.meta.url);
  const run = () => execFileSync(process.execPath, [fileURLToPath(entry)], {
    cwd: directory, env: { ...process.env, DATABASE_URL: databaseUrl }, encoding: 'utf8', timeout: 10000,
  });
  assert.match(run(), /Applied PostgreSQL migrations: 1/);
  assert.match(run(), /Applied PostgreSQL migrations: 0/);
  assert.equal((await db.query('SELECT name FROM typeorm_migrations')).length, 1);
});

test('concurrent padded reads deduplicate and preserve exact outgoing bytes across reconnect', async t => {
  const fixtureDb = await testDatabase(t);
  const { dataSource: db, databaseUrl } = fixtureDb;
  const writer = new TransactionStore(db);
  const peerDb = await openDatabase(databaseUrl);
  let firstId: number;
  try {
    const [first, second] = await Promise.all([
      captureFrame(writer, record(data.replace('1050', '001050').replace('12.64', '12.6400')), captureConfig),
      captureFrame(new TransactionStore(peerDb), fixture, captureConfig),
    ]);
    assert.equal(first.ackToken, '001050');
    assert.equal(second.ackToken, '1050');
    assert.equal(first.transactionId, second.transactionId);
    firstId = first.transactionId;
    assert.equal((await readTransactions(db)).length, 1);
  } finally { await peerDb.destroy(); }
  const [original] = await readTransactions(db);
  const reopened = await fixtureDb.reopen();
  const store = new TransactionStore(reopened);
  const changed = { ...captureConfig, mappings: [{ ...mapping, pump: 8, fuelGradeName: 'Changed grade' }] };
  assert.deepEqual(await captureFrame(store, fixture, changed), { transactionId: firstId, ackToken: '1050' });
  await assert.rejects(captureFrame(store, record(data.replace('4058', '4059')), captureConfig), /conflicting/i);
  assert.deepEqual(await readTransactions(reopened), [original]);
  assert.equal(original.idempotency_key, '01:1050');
  assert.equal(original.end_local, '2025-02-15T11:30:45');
  assert.equal(Number(original.volume), 12.64);
  assert.equal(JSON.parse(original.body).PtsId, 'FCC001');
  await captureFrame(store, record(data, '02'), captureConfig);
  assert.deepEqual((await readTransactions(reopened)).map(row => row.idempotency_key), ['01:1050', '02:1050']);
});

test('replaying in another Node timezone preserves dispenser wall time and decimal bytes', async t => {
  const { dataSource: db, databaseUrl } = await testDatabase(t);
  const dataSourceModule = new URL('../src/infrastructure/postgres/data-source.js', import.meta.url);
  const storeModule = new URL('../src/infrastructure/postgres/transaction-store.js', import.meta.url);
  const transaction = parseTransaction(record(data.replace('12.64', '12.6400')));
  const captureIn = (timezone: string) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { openDatabase } from ${JSON.stringify(dataSourceModule.href)};
    import { TransactionStore } from ${JSON.stringify(storeModule.href)};
    const db = await openDatabase(process.env.DATABASE_URL);
    try {
      const result = await new TransactionStore(db).capture(
        ${JSON.stringify(transaction)}, ${JSON.stringify(mapping)}, 'FCC001',
      );
      console.log(JSON.stringify(result));
    } finally { await db.destroy(); }
  `], { env: { ...process.env, DATABASE_URL: databaseUrl, TZ: timezone }, encoding: 'utf8', timeout: 10000 }));
  assert.deepEqual(captureIn('Africa/Dar_es_Salaam'), { transactionId: 1, isReplay: false });
  const [original] = await readTransactions(db);
  assert.deepEqual(captureIn('UTC'), { transactionId: 1, isReplay: true });
  const [replay] = await readTransactions(db);
  assert.equal(replay.body, original.body);
  assert.equal(replay.volume, '12.6400');
  assert.equal(replay.end_local, '2025-02-15T11:30:45');
  assert.equal(JSON.parse(replay.body).Packets[0].Data.DateTime, replay.end_local);
});

test('allocates receiver numbers for collisions and wraps packet IDs', async t => {
  const { dataSource: db } = await testDatabase(t);
  const store = new TransactionStore(db);
  await store.capture(parseTransaction(record(data.replace('1050', '9999999999999'))), mapping, 'FCC001');
  await db.query("SELECT setval(pg_get_serial_sequence('transactions', 'id'), 65535)");
  const simultaneous = [
    store.capture(parseTransaction(record(data.replace('1050', '1'))), mapping, 'FCC001'),
    store.capture(parseTransaction(record(data.replace('1050', '65536'), '02')), { ...mapping, address: '02' }, 'FCC001'),
  ];
  await Promise.all(simultaneous);
  const rows = await readTransactions(db);
  assert.deepEqual(rows.map(row => row.pts_transaction).sort(), [1, 2, 3]);
  assert.equal(rows[1].packet_id, 1);
  assert.equal(rows[0].release_state, 'observed');
  await store.confirmRelease(Number(rows[1].id));
  assert.equal((await readTransactions(db))[1].release_state, 'confirmed');
});

for (const deferred of [false, true]) {
  test((deferred ? 'commit' : 'upload write') + ' failure rolls back both rows and release state', async t => {
    const { dataSource: db } = await testDatabase(t);
    const store = new TransactionStore(db);
    await captureFrame(store, fixture, captureConfig);
    const original = await readTransactions(db);
    await rejectUploadWrites(db, 'INSERT', deferred);
    const next = record(data.replace('1050', '1051'));
    await assert.rejects(captureFrame(store, next, captureConfig), /injected upload write failure/);
    assert.deepEqual(await readTransactions(db), original);
    assert.equal((await db.query('SELECT 1 FROM transaction_uploads')).length, 1);
    await resumeUploadWrites(db);
    await captureFrame(store, next, captureConfig);
    assert.deepEqual((await readTransactions(db)).map(row => row.release_state), ['observed', 'pending']);
  });
}

test('refuses capture when every receiver number for a pump and second is occupied', async t => {
  const { dataSource: db } = await testDatabase(t);
  await db.query(`
    WITH seeded AS (
      INSERT INTO transactions (idempotency_key,address,raw_frame,end_local,volume,price,amount,total_volume,captured_at)
      SELECT '01:' || n, '01', '', '2025-02-15T11:30:45', 1,1,1,1,now() FROM generate_series(1,65535) n
      RETURNING id,end_local
    )
    INSERT INTO transaction_uploads (transaction_id,pump,end_local,pts_transaction,packet_id,body,delivery_state)
    SELECT id,1,end_local,id::int,1,'{}','delivered' FROM seeded
  `);
  const newTransaction = record(data.replace('1050', '65536'));
  await assert.rejects(captureFrame(new TransactionStore(db), newTransaction, captureConfig), /exhausted/i);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM transactions'))[0].count, 65535);
});

test('validates and normalizes the station configuration at startup', t => {
  const directory = mkdtempSync(join(tmpdir(), 'fcc-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const stationPath = join(directory, 'station.json');
  const mappings = [mapping, { ...mapping, address: '02', pump: 2 }, { ...mapping, address: '03', pump: 3 }];
  const env = {
    STATION_CONFIG: stationPath, SERIAL_PORT: 'COM10', PTS_ID: 'fcc001', PTS_BASE_URL: 'https://pts.example.test',
    DATABASE_URL: 'postgresql://user:password@127.0.0.1/fcc',
  };
  writeFileSync(stationPath, JSON.stringify({ mappings }));
  const config = loadConfig(env);
  assert.deepEqual(config.mappings, mappings);
  assert.equal(config.databaseUrl, env.DATABASE_URL);
  assert.throws(() => loadConfig({ ...env, DATABASE_URL: 'file:///tmp/fcc' }), /DATABASE_URL/);
  assert.equal(config.ptsId, 'FCC001');
  assert.equal(config.stationTimezone, 'Africa/Dar_es_Salaam');
  assert.equal(config.httpHost, '127.0.0.1');
  assert.equal(config.httpPort, 7080);
  assert.equal(config.serialPort, 'COM10');
  assert.equal(config.serialBaud, 19200);
  assert.equal(config.serialAcceptLiteralCrlf, false);
  assert.equal(loadConfig({ ...env, SERIAL_ACCEPT_LITERAL_CRLF: 'false' }).serialAcceptLiteralCrlf, false);
  assert.equal(loadConfig({ ...env, SERIAL_ACCEPT_LITERAL_CRLF: 'true' }).serialAcceptLiteralCrlf, true);
  assert.throws(() => loadConfig({ ...env, SERIAL_ACCEPT_LITERAL_CRLF: 'yes' }), /SERIAL_ACCEPT_LITERAL_CRLF/);
  for (const fuelGradeName of ['é'.repeat(128 * 1024), '"'.repeat(128 * 1024)]) {
    writeFileSync(stationPath, JSON.stringify({ mappings: [{ ...mapping, fuelGradeName }, ...mappings.slice(1)] }));
    assert.throws(() => loadConfig(env), /fuelGradeName/);
  }
  writeFileSync(stationPath, JSON.stringify({ mappings }));
  for (const invalid of ['', 'A'.repeat(25), 'controller-01', ' 01']) {
    assert.throws(() => loadConfig({ ...env, PTS_ID: invalid }), /PTS_ID/);
  }
  assert.equal(loadConfig({ ...env, SERIAL_BAUD: '4294967295' }).serialBaud, 0xffffffff);
  for (const settings of [{ SERIAL_BAUD: '4294967296' }, { SERIAL_BAUD: '-1' }, { HTTP_PORT: '65536' }, { STATION_TIMEZONE: 'Unknown/City' },
    { PTS_BASE_URL: 'file:///tmp/pts' }, { PTS_BASE_URL: 'https://embedded:auth@example.test' }]) {
    assert.throws(() => loadConfig({ ...env, ...settings }));
  }
  for (const invalid of [
    mappings.slice(2), [...mappings, mapping], [mapping, mapping, mappings[2]],
    [{ ...mapping, pump: 2 }, ...mappings.slice(1)], [{ ...mapping, address: '00' }, ...mappings.slice(1)],
    [{ ...mapping, address: '1' }, ...mappings.slice(1)], [{ ...mapping, pump: 101 }, ...mappings.slice(1)],
    [{ ...mapping, nozzle: 7 }, ...mappings.slice(1)], [{ ...mapping, fuelGradeName: '' }, ...mappings.slice(1)],
    [{ ...mapping, fuelGradeId: 0 }, ...mappings.slice(1)],
  ]) {
    writeFileSync(stationPath, JSON.stringify({ mappings: invalid }));
    assert.throws(() => loadConfig(env));
  }
});
