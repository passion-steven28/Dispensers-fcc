import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { pino } from 'pino';
import { startService } from '../src/server.js';
import type { Config } from '../src/config.js';
import { pollOnce, PollState, runPoller } from '../src/serial/poller.js';
import { SerialBus } from '../src/serial/port.js';
import { openLedger } from '../src/storage/database.js';
import { SalesStore } from '../src/storage/sales-store.js';
import { config, TestPort, saleData } from './fixtures/serial.js';
import { com10Acceptance } from './fixtures/com10-acceptance.js';

test('COM10 acceptance', {
  skip: process.platform !== 'win32' || process.env.FCC_TEST_SERIAL_PORT !== 'COM10',
}, com10Acceptance);

async function listen(server: Server, port = 0): Promise<number> {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

async function closeServer(server: Server) {
  if (!server.listening) return;
  const stopped = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  server.closeAllConnections();
  await stopped;
}

async function serviceConfig(sqlitePath: string, receiverPort: number): Promise<Config> {
  const reserve = createServer();
  const httpPort = await listen(reserve);
  await closeServer(reserve);
  return {
    ...config, ...device, stationTimezone: 'Africa/Dar_es_Salaam', sqlitePath, httpPort, httpHost: '127.0.0.1',
    ptsBaseUrl: 'http://127.0.0.1:' + receiverPort,
  };
}

function completedNozzle(transactionData = saleData) {
  let pending = true;
  return new TestPort(({ address, command }, port) => {
    if (command === 'STATUS') port.reply(address, command, address === '01' && pending ? '03' : address === '02' ? '02' : '01');
    if (command === 'GET_TXN') port.reply(address, 'TXN', transactionData);
    if (command === 'ACK_TXN') { pending = false; port.reply(address, 'ACK_OK', ''); }
  });
}

async function readRoute(config: Config, route: string) {
  const response = await fetch('http://127.0.0.1:' + config.httpPort + route, { signal: AbortSignal.timeout(1500) });
  assert.equal(response.status, 200);
  return response.json();
}

function pathForTest() {
  const directory = mkdtempSync(join(tmpdir(), 'fcc-flow-'));
  return join(directory, 'ledger.sqlite');
}

const device = { serialPort: 'fixture', serialBaud: 19200 };
function setup(t: TestContext, respond: TestPort['respond'], path = pathForTest()) {
  const db = openLedger(path, config.ptsId);
  const store = new SalesStore(db);
  const reader = new DatabaseSync(path, { readOnly: true });
  const port = new TestPort(respond);
  const bus = new SerialBus(device, { createPort: () => port, timeoutMs: 120, quietMs: 10 });
  t.after(async () => {
    await bus.close();
    reader.close();
    db.close();
    rmSync(dirname(path), { recursive: true, force: true });
  });
  return { db, store, reader, port, bus };
}

const signal = new AbortController().signal;
test('service publishes the full live pump roster on transitions and heartbeat independently of sales', { timeout: 22000 }, async t => {
  const path = pathForTest();
  const statuses: { path?: string; auth?: string; body: string }[] = [];
  const sales: string[] = [];
  let holdSale: (() => void) | undefined;
  const receiver = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const { Id, Type } = JSON.parse(body).Packets[0];
    const acknowledge = () => res.end(JSON.stringify({ Protocol: 'jsonPTS', Packets: [{ Id, Type, Message: 'OK' }] }));
    if (req.url === '/api/v1/transactions') {
      sales.push(body);
      holdSale = acknowledge;
    } else {
      statuses.push({ path: req.url, auth: req.headers.authorization, body });
      acknowledge();
    }
  });
  const settings = await serviceConfig(path, await listen(receiver));
  settings.mappings = settings.mappings.map((m, i) => i === 0 ? { ...m, pump: 7, nozzle: 2 } : m);
  let pumpStatus = '01';
  const port = new TestPort(({ address, command }, peer) => {
    if (command === 'STATUS') peer.reply(address, command, address === '01' ? pumpStatus : '01');
    if (command === 'GET_TXN') peer.reply(address, 'TXN', saleData);
    if (command === 'ACK_TXN') { pumpStatus = '01'; peer.reply(address, 'ACK_OK', ''); }
  });
  const service = await startService(settings, { createBus: () => new SerialBus(settings, { createPort: () => port }) });
  const packet = (index: number) => JSON.parse(statuses[index].body).Packets[0];
  try {
    await t.waitFor(() => assert.ok(statuses.length > 0, 'missing initial UploadStatus'), { timeout: 3500 });
    assert.deepEqual(packet(0).Data.Pumps.IdleStatus.Ids, [7, 2, 3]);
    pumpStatus = '02';
    await t.waitFor(() => assert.ok(statuses.some((_, i) => packet(i).Data.Pumps.FillingStatus?.Ids.includes(7))), { timeout: 3500 });
    const filling = statuses.findIndex((_, i) => packet(i).Data.Pumps.FillingStatus?.Ids.includes(7));
    assert.deepEqual(packet(filling).Data.Pumps.FillingStatus, { Ids: [7], Nozzles: [2] });
    assert.deepEqual(packet(filling).Data.Pumps.IdleStatus.Ids, [2, 3]);
    assert.equal(sales.length, 0);
    pumpStatus = '03';
    await t.waitFor(() => assert.ok(statuses.some((_, i) => packet(i).Data.Pumps.EndOfTransactionStatus?.Ids.includes(7))), { timeout: 3500 });
    const ended = statuses.findIndex((_, i) => packet(i).Data.Pumps.EndOfTransactionStatus?.Ids.includes(7));
    await t.waitFor(() => assert.ok(statuses.some((_, i) => i > ended && packet(i).Data.Pumps.IdleStatus?.Ids.length === 3)), { timeout: 3500 });
    assert.equal(sales.length, 1);
    holdSale!();
    const before = statuses.length;
    await t.waitFor(() => assert.ok(statuses.length > before, 'missing idle heartbeat'), { timeout: 6500 });
    assert.deepEqual(packet(statuses.length - 1).Data.Pumps.IdleStatus.Ids, [7, 2, 3]);
    for (const upload of statuses) {
      assert.equal(upload.path, '/api/v1/pump_status');
      assert.equal(upload.auth, undefined);
      const body = JSON.parse(upload.body);
      assert.equal(body.Protocol, 'jsonPTS');
      assert.equal(body.PtsId, settings.ptsId);
      assert.equal(body.Packets.length, 1);
      assert.equal(body.Packets[0].Type, 'UploadStatus');
      assert.ok(Number.isInteger(body.Packets[0].Id) && body.Packets[0].Id > 0 && body.Packets[0].Id <= 65535);
    }
  } finally {
    await service.stop();
    await closeServer(receiver);
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test('running service reports local polls and queued captures while offline and drains on recovery', { timeout: 15000 }, async t => {
  const path = pathForTest();
  const receiver = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { Id, Type } = JSON.parse(Buffer.concat(chunks).toString()).Packets[0];
    res.end(JSON.stringify({ Protocol: 'jsonPTS', Packets: [{ Id, Type, Message: 'OK' }] }));
  });
  const receiverPort = await listen(receiver);
  await closeServer(receiver);
  const settings = await serviceConfig(path, receiverPort);
  const privateReceiptNote = 'private receipt note';
  const port = completedNozzle(saleData + 'NOTE=' + privateReceiptNote + ';');
  const lines: string[] = [];
  const logger = pino({ level: 'debug' }, { write: line => { lines.push(line); } });
  const service = await startService(settings, {
    logger, createBus: () => new SerialBus(settings, { createPort: () => port, logger }),
  });
  try {
    await t.waitFor(async () => {
      const d = await readRoute(settings, '/diagnostics');
      assert.equal(d.serialConnected, true);
      assert.deepEqual(d.nozzles.map((n: { address: string }) => n.address), ['01', '02', '03']);
      assert.equal(d.nozzles[1].status, '02');
      assert.equal(d.nozzles[2].status, '01');
      assert.ok(d.nozzles.every((n: { lastSuccessfulPollAt: number }) => n.lastSuccessfulPollAt > 0));
      assert.equal(d.lastCapture.address, '01');
      assert.equal(d.lastCapture.sourceId, '0001050');
      assert.equal(d.lastCapture.pump, 1);
      assert.equal(d.lastCapture.saleId, 1);
      assert.ok(d.lastCapture.capturedAt > 0);
      assert.equal(d.pendingCount, 1);
      assert.ok(typeof d.oldestPendingAgeMs === 'number' && d.oldestPendingAgeMs >= 0);
      assert.equal(d.lastUpload.status, 'retryable');
      assert.equal(d.lastUpload.error, 'PTS connection failed');
    }, { timeout: 6000 });
    assert.deepEqual(await readRoute(settings, '/health'), { status: 'ok' });
    await listen(receiver, receiverPort);
    await t.waitFor(async () => {
      const d = await readRoute(settings, '/diagnostics');
      assert.equal(d.pendingCount, 0);
      assert.equal(d.oldestPendingAgeMs, null);
      assert.equal(d.lastUpload.status, 'delivered');
      assert.equal(d.lastUpload.error, null);
      assert.deepEqual(d.pendingErrors, []);
    }, { timeout: 6500 });
    const records = lines.map(line => JSON.parse(line));
    const retry = records.find(record => record.event === 'upload_retry');
    assert.equal(retry.saleId, 1);
    assert.equal(retry.reason, 'PTS connection failed');
    assert.ok(retry.nextAttemptAt > retry.time);
    const delivered = records.filter(record => record.event === 'sale_delivered');
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].saleId, retry.saleId);
    assert.ok(delivered[0].attempt > retry.attempt);
    assert.equal(lines.join('').includes(privateReceiptNote), false, 'Private receipt note appeared in the log');
  } finally {
    await service.stop();
    await closeServer(receiver);
    rmSync(dirname(path), { recursive: true, force: true });
  }
  assert.equal(port.isOpen, false);
});

test('service stops an in-flight upload, reopens its ledger and identifies the rejected sale', { timeout: 10000 }, async t => {
  const path = pathForTest();
  const requests: string[] = [];
  const receiver = createServer(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    if (req.url === '/api/v1/pump_status') {
      const { Id, Type } = JSON.parse(Buffer.concat(bytes).toString()).Packets[0];
      res.end(JSON.stringify({ Protocol: 'jsonPTS', Packets: [{ Id, Type, Message: 'OK' }] }));
      return;
    }
    requests.push(Buffer.concat(bytes).toString());
    if (requests.length > 1) res.writeHead(401).end(JSON.stringify({
      error: { code: 'UNAUTHORIZED', message: 'private upstream details' },
    }));
  });
  const settings = await serviceConfig(path, await listen(receiver));
  const port = completedNozzle();
  const options = { createBus: () => new SerialBus(settings, { createPort: () => port }) };
  let service = await startService(settings, options);
  try {
    await t.waitFor(() => assert.equal(requests.length, 1));
    await Promise.all([service.stop(), service.stop()]);
    assert.equal(port.isOpen, false);
    {
      using db = new DatabaseSync(path, { readOnly: true });
      const row = db.prepare('SELECT body, delivery_state, next_attempt_at FROM transactions').get()!;
      assert.equal(row.delivery_state, 'pending');
      assert.equal(row.body, requests[0]);
      assert.equal(row.next_attempt_at, 0);
    }
    service = await startService(settings, options);
    await t.waitFor(async () => {
      const d = await readRoute(settings, '/diagnostics');
      assert.equal(d.lastUpload.status, 'rejected');
      assert.equal(d.lastUpload.saleId, 1);
      assert.equal(d.lastUpload.pump, 1);
      assert.equal(d.lastUpload.error, 'PTS HTTP 401 UNAUTHORIZED');
      assert.deepEqual(d.pendingErrors, [{ saleId: 1, pump: 1, error: 'PTS HTTP 401 UNAUTHORIZED' }]);
    });
    assert.deepEqual(requests, [requests[0], requests[0]]);
  } finally {
    await service.stop();
    await closeServer(receiver);
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test('invalid config and a busy diagnostics port both prevent serial polling', async () => {
  const path = pathForTest();
  const busy = createServer();
  const busyPort = await listen(busy);
  const settings = await serviceConfig(path, busyPort);
  const port = completedNozzle();
  const options = { createBus: () => new SerialBus(settings, { createPort: () => port }) };
  try {
    await assert.rejects(startService({ ...settings, mappings: [] }, options), /mapping/i);
    assert.equal(existsSync(path), false);
    await assert.rejects(startService({ ...settings, httpPort: busyPort }, options), /EADDRINUSE/);
    assert.equal(port.isOpen, false);
    assert.deepEqual(port.writes, []);
    assert.equal(existsSync(path), true);
  } finally {
    await closeServer(busy);
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test('compiled FCC starts from an external working directory with a temporary ledger', { timeout: 10000 }, async t => {
  const path = pathForTest();
  const dir = dirname(path);
  const settings = await serviceConfig(path, 1);
  const stationFile = join(dir, 'station.json');
  writeFileSync(stationFile, JSON.stringify({ mappings: settings.mappings }));
  const entry = fileURLToPath(new URL('../src/server.js', import.meta.url));
  const child = spawn(process.execPath, [entry], {
    cwd: dir, windowsHide: true, stdio: 'ignore', env: {
      ...process.env, STATION_CONFIG: stationFile, SERIAL_PORT: join(dir, 'absent-device'), SERIAL_BAUD: '19200',
      PTS_ID: settings.ptsId, PTS_BASE_URL: settings.ptsBaseUrl,
      STATION_TIMEZONE: settings.stationTimezone, SQLITE_PATH: path,
      HTTP_HOST: settings.httpHost, HTTP_PORT: String(settings.httpPort),
    },
  });
  const exited = once(child, 'exit');
  try {
    await t.waitFor(async () => assert.deepEqual(await readRoute(settings, '/health'), { status: 'ok' }), { timeout: 4000 });
    const diagnostics = await readRoute(settings, '/diagnostics');
    assert.equal(diagnostics.serialConnected, false);
    assert.equal(diagnostics.pendingCount, 0);
    using db = new DatabaseSync(path, { readOnly: true });
    assert.equal(db.prepare('SELECT pts_id FROM pts_controller').get()?.pts_id, settings.ptsId);
  } finally {
    child.kill('SIGTERM');
    try {
      await t.waitFor(() => assert.ok(child.exitCode !== null || child.signalCode !== null), { timeout: 2000 });
      if (process.platform !== 'win32') assert.equal(child.exitCode, 0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('idle and fueling only poll, completion makes a committed sale visible at the ACK write', async t => {
  let frozen: string | undefined;
  const { reader, store, port, bus } = setup(t, (request, p) => {
    const { address, command } = request;
    if (command === 'STATUS') p.reply(address, 'STATUS', address);
    if (command === 'GET_TXN') p.reply(address, 'TXN', saleData);
    if (command === 'ACK_TXN') {
      const pending = reader.prepare('SELECT body, delivery_state, release_state FROM transactions').get()!;
      assert.equal(pending.delivery_state, 'pending');
      assert.equal(pending.release_state, 'pending');
      frozen = String(pending.body);
      assert.equal(JSON.parse(frozen).Packets[0].Data.Pump, 3);
      assert.equal(request.data, 'TXN_ID=0001050');
      p.reply(address, 'ACK_OK', '');
    }
  });
  for (const { address } of config.mappings) await pollOnce(address, bus, store, config, signal);
  assert.deepEqual(port.writes.map(f => [f.address, f.command]), [
    ['01','STATUS'], ['02','STATUS'], ['03','STATUS'], ['03','GET_TXN'], ['03','ACK_TXN'],
  ]);
  assert.equal(reader.prepare('SELECT body FROM transactions').get()?.body, frozen);
  assert.equal(reader.prepare('SELECT release_state FROM transactions').get()?.release_state, 'confirmed');
});

test('an oversized envelope holds the dispenser on both capture and replay', async t => {
  const { db, reader, store, port, bus } = setup(t, ({ address, command }, p) => {
    if (command === 'STATUS') p.reply(address, 'STATUS', '03');
    if (command === 'GET_TXN') p.reply(address, 'TXN', saleData);
    if (command === 'ACK_TXN') p.reply(address, 'ACK_OK', '');
  });
  const first = { ...config.mappings[0], fuelGradeName: 'é'.repeat(128 * 1024) };
  await assert.rejects(pollOnce('01', bus, store, { ...config, mappings: [first] }, signal), /256 KiB/);
  assert.equal(reader.prepare('SELECT COUNT(*) AS n FROM transactions').get()?.n, 0);

  // Recreate a pre-upgrade ledger with a frozen oversized body and unconfirmed release.
  await pollOnce('01', bus, store, config, signal);
  const original = String(reader.prepare('SELECT body FROM transactions').get()!.body);
  const oversized = original.replace('"CNG"', JSON.stringify(first.fuelGradeName));
  assert.ok(Buffer.byteLength(oversized) > 256 * 1024);
  db.prepare("UPDATE transactions SET body = ?, release_state = 'pending', released_at = NULL").run(oversized);
  await assert.rejects(pollOnce('01', bus, store, config, signal), /256 KiB/);
  assert.deepEqual(port.writes.map(f => f.command), ['STATUS', 'GET_TXN', 'STATUS', 'GET_TXN', 'ACK_TXN', 'STATUS', 'GET_TXN']);
  assert.equal(reader.prepare("SELECT body FROM transactions WHERE release_state = 'pending'").get()?.body, oversized);
});

for (const failure of ['silent', 'invalid', 'commit']) {
  test(failure + ' failure leaves the record on the dispenser and gives the next nozzle a turn', async t => {
    const ctl = new AbortController();
    const state = new PollState(config.mappings);
    const { db, store, reader, bus, port } = setup(t, ({ address, command }, p) => {
      if (address === '02') { p.reply(address, 'STATUS', '02'); return; }
      if (address === '03') { ctl.abort(); return; }
      if (failure === 'silent') return;
      p.reply(address, command === 'STATUS' ? 'STATUS' : 'TXN', command === 'STATUS' ? '03' : failure === 'invalid' ? 'TXN_ID=1;' : saleData);
    });
    if (failure === 'commit') db.exec(`
      CREATE TABLE test_fk (id INTEGER REFERENCES transactions(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TEMP TRIGGER fail AFTER INSERT ON transactions BEGIN INSERT INTO test_fk VALUES (-1); END;
    `);
    await runPoller(bus, store, config, ctl.signal, { state, intervalMs: 1 });
    assert.equal(port.writes.some(f => f.command === 'ACK_TXN'), false);
    assert.equal(reader.prepare('SELECT count(*) AS n FROM transactions').get()?.n, 0);
    const [first, second] = state.snapshot();
    assert.match(first.lastError ?? '', /deadline|Missing|FOREIGN KEY/i);
    assert.equal(first.status, failure === 'silent' ? null : '03');
    assert.equal(second.status, '02');
    assert.equal(typeof second.lastSuccessfulPollAt, 'number');
  });
}

for (const outcome of ['identical', 'idle', 'fueling', 'newer']) {
  test('lost ACK_OK followed by ' + outcome + ' uses a fresh dispenser observation', async t => {
    let pass = 1;
    const { store, reader, bus, port } = setup(t, ({ address, command }, p) => {
      if (command === 'STATUS') p.reply(address, 'STATUS', pass === 2 && outcome === 'idle' ? '01' : pass === 2 && outcome === 'fueling' ? '02' : '03');
      if (command === 'GET_TXN') p.reply(address, 'TXN', pass === 2 && outcome === 'newer' ? saleData.replace('0001050', '0001051') : saleData);
      if (command === 'ACK_TXN' && pass === 2) p.reply(address, 'ACK_OK', '');
    });
    await assert.rejects(pollOnce('01', bus, store, config, signal), /deadline/i);
    const first = reader.prepare('SELECT body, release_state FROM transactions').get()!;
    assert.equal(first.release_state, 'pending');
    pass++;
    await pollOnce('01', bus, store, config, signal);
    const acks = port.writes.filter(f => f.command === 'ACK_TXN').map(f => f.data);
    assert.deepEqual(acks, ['TXN_ID=0001050', ...(outcome === 'identical' ? ['TXN_ID=0001050'] : outcome === 'newer' ? ['TXN_ID=0001051'] : [])]);
    const rows = reader.prepare('SELECT body, release_state FROM transactions ORDER BY id').all();
    assert.equal(rows.length, outcome === 'newer' ? 2 : 1);
    assert.equal(rows[0].body, first.body);
    assert.equal(rows[0].release_state, outcome === 'identical' ? 'confirmed' : 'observed');
    if (outcome === 'newer') assert.equal(rows[1].release_state, 'confirmed');
  });
}

test('scheduled turns start two seconds apart and a long turn never creates a catch-up burst', async t => {
  const ctl = new AbortController();
  let now = 0;
  const starts: number[] = [];
  const { store, bus } = setup(t, ({ address }, p) => {
    starts.push(now);
    if (starts.length === 5) { ctl.abort(); return; }
    now += starts.length === 2 ? 2700 : 23;
    p.reply(address, 'STATUS', '01');
  });
  await runPoller(bus, store, config, ctl.signal, { now: () => now, sleep: async ms => { now += ms; } });
  assert.deepEqual(starts, [0, 2000, 4700, 6700, 8700]);
});

test('disconnection at ACK retains the frozen payload and resumes from STATUS on a replacement handle', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const { store, reader } = setup(t, () => {});
  const first = new TestPort(({ address, command }, p) => {
    if (command === 'ACK_TXN') { p.isOpen = false; p.emit('close'); }
    else p.reply(address, command === 'STATUS' ? 'STATUS' : 'TXN', command === 'STATUS' ? '03' : saleData);
  });
  const replacement = new TestPort(({ address, command }, p) => {
    if (command === 'STATUS') p.reply(address, 'STATUS', '03');
    if (command === 'GET_TXN') p.reply(address, 'TXN', saleData);
    if (command === 'ACK_TXN') p.reply(address, 'ACK_OK', '');
  });
  const ports = [first, replacement];
  const bus = new SerialBus(device, { createPort: () => ports.shift()! });
  t.after(() => bus.close());
  await assert.rejects(pollOnce('01', bus, store, config, signal), /disconnected/);
  const before = reader.prepare('SELECT body FROM transactions WHERE release_state = ?').get('pending');
  assert.ok(before);
  assert.equal(bus.connected, false);
  now = 1001;
  await pollOnce('01', bus, store, config, signal);
  assert.equal(bus.connected, true);
  assert.deepEqual(replacement.writes.map(f => f.command), ['STATUS', 'GET_TXN', 'ACK_TXN']);
  const rows = reader.prepare('SELECT body, release_state, delivery_state FROM transactions').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].body, before.body);
  assert.equal(rows[0].release_state, 'confirmed');
  assert.equal(rows[0].delivery_state, 'pending');
});

for (const point of ['uncommitted', 'committed']) {
  test('process killed at ' + point + ' capture recovers to one immutable sale and an idle nozzle', async t => {
    const path = pathForTest();
    const fixture = fileURLToPath(new URL('./fixtures/capture-crash.js', import.meta.url));
    const child = spawn(process.execPath, [fixture, path, point], { stdio: ['ignore','pipe','pipe'], windowsHide: true });
    const exited = once(child, 'exit');
    let diagnostic = '';
    child.stderr.on('data', b => { diagnostic += b; });
    try {
      const [message] = await Promise.race([
        once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) }),
        exited.then(() => { throw new Error('Child exited before barrier: ' + diagnostic); }),
      ]);
      assert.equal(String(message), 'barrier\n');
      const outside = new DatabaseSync(path, { readOnly: true });
      try { assert.equal(outside.prepare('SELECT count(*) AS n FROM transactions').get()?.n, point === 'committed' ? 1 : 0); }
      finally { outside.close(); }
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
    let pending = true;
    const { store, reader, bus, port } = setup(t, ({ address, command, data }, p) => {
      if (command === 'STATUS') p.reply(address, 'STATUS', pending ? '03' : '01');
      if (command === 'GET_TXN') p.reply(address, 'TXN', saleData);
      if (command === 'ACK_TXN') {
        assert.equal(data, 'TXN_ID=0001050');
        pending = false;
        p.reply(address, 'ACK_OK', '');
      }
    }, path);
    const before = reader.prepare('SELECT body FROM transactions').get();
    await pollOnce('01', bus, store, config, signal);
    await pollOnce('01', bus, store, config, signal);
    assert.deepEqual(port.writes.map(f => f.command), ['STATUS', 'GET_TXN', 'ACK_TXN', 'STATUS']);
    const rows = reader.prepare('SELECT body, release_state, delivery_state FROM transactions').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].release_state, 'confirmed');
    assert.equal(rows[0].delivery_state, 'pending');
    assert.equal(JSON.parse(String(rows[0].body)).Packets[0].Data.Transaction, 1050);
    if (before) assert.equal(rows[0].body, before.body);
    assert.equal(pending, false);
  });
}
