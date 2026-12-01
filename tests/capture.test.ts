import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../src/config.js';
import { captureFrame } from '../src/sales/capture.js';
import { buildEnvelope } from '../src/sales/pts-payload.js';
import { parseSale } from '../src/sales/sale.js';
import { FrameDecoder, type Frame } from '../src/serial/protocol.js';
import { openLedger } from '../src/storage/database.js';
import { SalesStore } from '../src/storage/sales-store.js';

const data = 'TXN_ID=1050;DATE=250215;TIME=113045;VOL=12.64;PRICE=321;AMT=4058;TOT_VOL=1538970.98;';
const raw = ':01|TXN|' + data + '|5E\r\n';
const [fixture] = new FrameDecoder().push(Buffer.from(raw));
const mapping = { address: '01', pump: 1, nozzle: 1, fuelGradeId: 1, fuelGradeName: 'CNG' };

function record(changed: string, address = '01'): Frame {
  const body = address + '|TXN|' + changed;
  const checksum = [...Buffer.from(body)].reduce((xor, byte) => xor ^ byte, 0);
  return new FrameDecoder().push(Buffer.from(':' + body + '|' + checksum.toString(16).toUpperCase().padStart(2, '0') + '\r\n'))[0];
}

test('PDF sale maps to exactly one jsonPTS packet with the dispenser-reported amount', () => {
  const sale = parseSale(fixture);
  assert.deepEqual(sale, {
    address: '01', originalId: '1050', normalizedId: '1050', dateTime: '2025-02-15T11:30:45',
    volume: '12.64', price: '321', amount: '4058', totalVolume: '1538970.98', rawFrame: raw,
  });
  assert.deepEqual(JSON.parse(buildEnvelope(sale, mapping, 'FCC001', 1, 1050)), {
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
  const sale = parseSale(frame);
  assert.equal(sale.originalId, '0001050');
  assert.equal(sale.normalizedId, '1050');
  assert.equal(sale.volume, '00012.6400');
  assert.equal(sale.rawFrame, frame.raw);
  assert.equal(sale.dateTime, '2000-02-29T11:30:45');
  assert.equal(JSON.parse(buildEnvelope(sale, mapping, 'FCC001', 2, 1050)).Packets[0].Data.Volume, 12.64);
  const largeId = '9'.repeat(30);
  assert.equal(parseSale(record(data.replace('1050', largeId))).normalizedId, largeId);
});

test('the serialized envelope fits the receiver at exactly 256 KiB', () => {
  const sale = parseSale(fixture);
  const build = (fuelGradeName: string) => buildEnvelope(sale, { ...mapping, fuelGradeName }, 'FCC001', 1, 1050);
  const bytesLeft = 256 * 1024 - Buffer.byteLength(build('⛽"'));
  const label = '⛽"' + 'x'.repeat(bytesLeft);
  assert.equal(Buffer.byteLength(build(label)), 256 * 1024);
  assert.throws(() => build(label + 'x'), /256 KiB/);
});

test('rejects calendar, clock, field and decimal errors before capture', () => {
  for (const invalid of [
    '250229', '240230', '250431', '251300', '250001', '250200', '50215',
  ]) assert.throws(() => parseSale(record(data.replace('250215', invalid))), /DATE/);
  for (const invalid of ['240000', '116045', '113060', '13045']) {
    assert.throws(() => parseSale(record(data.replace('113045', invalid))), /TIME/);
  }
  for (const keyValue of data.split(';').filter(Boolean)) {
    assert.throws(() => parseSale(record(data.replace(keyValue + ';', ''))));
    assert.throws(() => parseSale(record(data + keyValue + ';')));
  }
  for (const value of ['9007199254740993', '0.10000000000000001', '1e4', '-1', '.5', '1.', '1 2', '', '1'.repeat(350)]) {
    assert.throws(() => parseSale(record(data.replace('12.64', value))), /VOL/);
  }
  for (const invalid of ['+1050', '10.50', '']) assert.throws(() => parseSale(record(data.replace('ID=1050', 'ID=' + invalid))));
  assert.throws(() => parseSale({ ...fixture, command: 'STATUS' }));
});

test('admits exact JSON decimals even when JSON uses exponential notation', () => {
  for (const decimal of ['0.00000010', '1000000000000000000000', '00.0000']) {
    const sale = parseSale(record(data.replace('12.64', decimal)));
    assert.equal(sale.volume, decimal);
    assert.equal(JSON.parse(buildEnvelope(sale, mapping, 'FCC001', 1, 1050)).Packets[0].Data.Volume, Number(decimal));
  }
});

const captureConfig = { mappings: [mapping, { ...mapping, address: '02', pump: 2 }], ptsId: 'FCC001' };

function ledgerPath(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'fcc-ledger-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'fcc.sqlite');
}

test('built module migrates outside the source directory and checks identity before the first sale', t => {
  const path = ledgerPath(t);
  const moduleUrl = new URL('../src/storage/database.js', import.meta.url).href;
  const result = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { openLedger } from ${JSON.stringify(moduleUrl)};
    const db = openLedger(process.argv[1], 'FCC001');
    console.log(JSON.stringify(['user_version','journal_mode','synchronous'].map(name => db.prepare('PRAGMA ' + name).get()[name])));
    db.close();
  `, path], { cwd: tmpdir(), encoding: 'utf8' });
  assert.deepEqual(JSON.parse(result), [3, 'wal', 2]);
  assert.throws(() => openLedger(path, 'B001'), /identity/i);
  const db = openLedger(path, 'FCC001');
  db.exec('PRAGMA user_version = 4');
  db.close();
  assert.throws(() => openLedger(path), /version/i);
});

for (const version of [1, 2]) {
  test('migrates from schema v' + version + ' and resumes a pending upload with its original data', t => {
    const path = ledgerPath(t);
    const sale = parseSale(fixture);
    const body = buildEnvelope(sale, mapping, captureConfig.ptsId, 17, 1050) + '\n';
    let original;
    {
      using db = new DatabaseSync(path);
      db.exec(readFileSync(new URL('../src/storage/migrations/001-create-sales.sql', import.meta.url), 'utf8'));
      db.prepare('INSERT INTO ledger_identity (singleton, pts_id) VALUES (1, ?)').run(captureConfig.ptsId);
      db.prepare(`
        INSERT INTO sales (id, pts_id, address, source_id_raw, source_id_normalized, raw_frame, end_local,
          volume, price, amount, total_volume, pump, nozzle, fuel_grade_id, fuel_grade_name, pts_transaction,
          packet_id, body, captured_at, release_state, released_at, attempt_count, next_attempt_at, last_error)
        VALUES (17, ?, '01', '1050', '1050', ?, ?, ?, ?, ?, ?, 1, 1, 1, 'CNG', 1050,
          17, ?, 1, 'confirmed', 2, 2, 1000, 'offline')
      `).run(captureConfig.ptsId, sale.rawFrame, sale.dateTime, sale.volume, sale.price, sale.amount, sale.totalVolume, body);
      if (version === 2) {
        db.exec(readFileSync(new URL('../src/storage/migrations/002-rename-tables.sql', import.meta.url), 'utf8'));
      }
      db.exec('PRAGMA user_version = ' + version);
      original = db.prepare(version === 1 ? 'SELECT * FROM sales' : 'SELECT * FROM "transaction"').get();
    }

    using db = openLedger(path, captureConfig.ptsId);
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 3);
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all();
    assert.deepEqual(tables.map(row => row.name), ['pts_controller', 'transactions']);
    assert.equal(db.prepare('SELECT pts_id FROM pts_controller').get()?.pts_id, captureConfig.ptsId);
    assert.deepEqual(db.prepare('SELECT * FROM transactions').get(), original);
    assert.equal(db.prepare('PRAGMA foreign_key_list(transactions)').get()?.table, 'pts_controller');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    const indexes = db.prepare('PRAGMA index_list(transactions)').all();
    assert.deepEqual(indexes.filter(row => row.partial === 1).map(row => row.name).sort(), [
      'sales_pending_by_pump', 'sales_pending_release',
    ]);
    const store = new SalesStore(db);
    assert.deepEqual(store.capture(sale, mapping, captureConfig.ptsId), { saleId: 17, isReplay: true });
    assert.equal(store.beginDelivery(999), undefined);
    assert.deepEqual(store.beginDelivery(1000), { id: 17, pump: 1, body, attempt: 3 });
  });
}

test('replays normalized facts across restart and keeps the original envelope, mapping and source bytes', t => {
  const path = ledgerPath(t);
  let db = openLedger(path);
  const sale = record(data.replace('ID=1050', 'ID=001050').replace('12.64', '012.640'));
  assert.deepEqual(captureFrame(new SalesStore(db), sale, captureConfig), { saleId: 1, ackToken: '001050' });
  const original = db.prepare('SELECT * FROM transactions').get()!;
  assert.equal(original.source_id_raw, '001050');
  assert.equal(original.volume, '012.640');
  assert.equal(original.raw_frame, sale.raw);
  assert.equal(original.release_state, 'pending');
  assert.equal(original.delivery_state, 'pending');
  assert.equal(original.body, buildEnvelope(parseSale(sale), mapping, captureConfig.ptsId, 1, 1050));
  db.close();
  db = openLedger(path, captureConfig.ptsId);
  try {
    const store = new SalesStore(db);
    const changedMapping = { ...mapping, fuelGradeName: 'New grade', fuelGradeId: 9 };
    assert.deepEqual(store.capture(parseSale(fixture), changedMapping, captureConfig.ptsId), { saleId: 1, isReplay: true });
    assert.throws(() => captureFrame(store, record(data.replace('4058', '4059')), captureConfig), /conflict/i);
    assert.deepEqual(db.prepare('SELECT * FROM transactions').all(), [original]);
    assert.deepEqual(captureFrame(store, record(data, '02'), captureConfig), { saleId: 2, ackToken: '1050' });
    assert.deepEqual(db.prepare('SELECT pts_transaction FROM transactions ORDER BY id').all().map(r => r.pts_transaction), [1050, 1050]);
    assert.throws(() => store.capture(parseSale(fixture), mapping, 'ABC'), /identity/i);
  } finally { db.close(); }
});

test('allocates receiver keys for oversized IDs and collisions, and wraps packet IDs', t => {
  using db = openLedger(ledgerPath(t));
  const store = new SalesStore(db);
  const longId = '000900719925474099339987';
  const large = record(data.replace('1050', longId));
  const captured = captureFrame(store, large, captureConfig);
  assert.equal(captured.ackToken, longId);
  assert.equal(db.prepare('SELECT pts_transaction FROM transactions').get()!.pts_transaction, 1);
  assert.deepEqual(store.capture(parseSale(large), mapping, captureConfig.ptsId), { saleId: 1, isReplay: true });
  db.exec('UPDATE transactions SET id = 65535');
  const collision = record(data.replace('ID=1050', 'ID=001'));
  assert.deepEqual(captureFrame(store, collision, captureConfig), { saleId: 65536, ackToken: '001' });
  const next = db.prepare('SELECT * FROM transactions WHERE id = 65536').get()!;
  assert.equal(next.pts_transaction, 2);
  assert.equal(next.packet_id, 1);
  assert.equal(next.release_state, 'pending');
  assert.equal(db.prepare('SELECT release_state FROM transactions WHERE id = 65535').get()!.release_state, 'observed');
  assert.equal(captureFrame(store, collision, captureConfig).saleId, 65536);
  store.confirmRelease(65536);
  store.observeRelease(captureConfig.ptsId, '01');
  const released = db.prepare('SELECT * FROM transactions WHERE id = 65536').get()!;
  assert.equal(released.release_state, 'confirmed');
  assert.equal(typeof released.released_at, 'number');
  assert.equal(released.delivery_state, 'pending');
});

for (const fault of ['write', 'commit', 'full']) {
  test('file-backed ' + fault + ' failure rolls back capture and lets the same writer retry', t => {
    const path = ledgerPath(t);
    using db = openLedger(path, captureConfig.ptsId);
    const store = new SalesStore(db);
    captureFrame(store, fixture, captureConfig);
    const second = record(data.replace('ID=1050', 'ID=1051'));
    const original = db.prepare('SELECT * FROM transactions').get();
    let expected: RegExp;
    if (fault === 'write') {
      db.exec("CREATE TEMP TRIGGER inject AFTER INSERT ON transactions BEGIN SELECT RAISE(ABORT, 'test write failure'); END");
      expected = /test write failure/;
    } else if (fault === 'commit') {
      db.exec(`CREATE TABLE parent (id INTEGER PRIMARY KEY);
        CREATE TABLE child (id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TEMP TRIGGER inject AFTER INSERT ON transactions BEGIN INSERT INTO child VALUES (1); END`);
      expected = /FOREIGN KEY/;
    } else {
      db.exec('CREATE TABLE pressure (data BLOB)');
      const pageCount = db.prepare('PRAGMA page_count').get()!.page_count;
      db.exec('PRAGMA max_page_count = ' + pageCount);
      db.exec('CREATE TEMP TRIGGER inject AFTER INSERT ON transactions BEGIN INSERT INTO pressure VALUES (zeroblob(1048576)); END');
      expected = /database or disk is full/i;
    }
    assert.throws(() => captureFrame(store, second, captureConfig), expected);
    assert.equal(db.isTransaction, false);
    using observer = new DatabaseSync(path, { readOnly: true });
    assert.deepEqual(observer.prepare('SELECT * FROM transactions').all(), [original]);
    db.exec('DROP TRIGGER inject');
    const result = captureFrame(store, second, captureConfig);
    assert.equal(result.saleId, 2);
    store.observeRelease(captureConfig.ptsId, '01');
    assert.deepEqual(observer.prepare('SELECT release_state FROM transactions ORDER BY id').all().map(r => r.release_state), ['observed', 'observed']);
  });
}

test('refuses a sale when all receiver numbers for this pump and second are occupied', t => {
  using db = openLedger(ledgerPath(t), captureConfig.ptsId);
  // Seed just the occupied keys, keeping this disposable ledger small.
  db.exec(`WITH RECURSIVE numbers(n) AS (
      VALUES(1) UNION ALL SELECT n + 1 FROM numbers WHERE n < 65535
    )
    INSERT INTO transactions (id, pts_id, address, source_id_raw, source_id_normalized, raw_frame, end_local,
      volume, price, amount, total_volume, pump, nozzle, fuel_grade_id, fuel_grade_name, pts_transaction,
      packet_id, body, captured_at, release_state)
    SELECT n, 'FCC001', '01', CAST(n AS TEXT), CAST(n AS TEXT), '', '2025-02-15T11:30:45',
      '1', '1', '1', '1', 1, 1, 1, 'CNG', n, n, '{}', 1, 'confirmed' FROM numbers`);
  const store = new SalesStore(db);
  const fresh = data.replace('ID=1050', 'ID=100000');
  assert.throws(() => captureFrame(store, record(fresh), captureConfig), /exhausted/i);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transactions').get()!.n, 65535);
  assert.equal(captureFrame(store, record(fresh.replace('113045', '113046')), captureConfig).saleId, 65536);
});

test('validates and normalizes the station configuration at startup', t => {
  const directory = mkdtempSync(join(tmpdir(), 'fcc-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const stationPath = join(directory, 'station.json');
  const mappings = [mapping, { ...mapping, address: '02', pump: 2 }, { ...mapping, address: '03', pump: 3 }];
  const env = {
    STATION_CONFIG: stationPath, SERIAL_PORT: 'COM10', PTS_ID: 'fcc001', PTS_BASE_URL: 'https://pts.example.test',
    SQLITE_PATH: join(directory, 'fcc.sqlite'),
  };
  writeFileSync(stationPath, JSON.stringify({ mappings }));
  const config = loadConfig(env);
  assert.deepEqual(config.mappings, mappings);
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
    mappings.slice(1), [...mappings, mapping], [mapping, mapping, mappings[2]],
    [{ ...mapping, pump: 2 }, ...mappings.slice(1)], [{ ...mapping, address: '00' }, ...mappings.slice(1)],
    [{ ...mapping, address: '1' }, ...mappings.slice(1)], [{ ...mapping, pump: 101 }, ...mappings.slice(1)],
    [{ ...mapping, nozzle: 7 }, ...mappings.slice(1)], [{ ...mapping, fuelGradeName: '' }, ...mappings.slice(1)],
    [{ ...mapping, fuelGradeId: 0 }, ...mappings.slice(1)],
  ]) {
    writeFileSync(stationPath, JSON.stringify({ mappings: invalid }));
    assert.throws(() => loadConfig(env));
  }
});
