import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DataSource } from 'typeorm';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { getTasks } from 'node-cron';
import { pino } from 'pino';
import { startService } from '../src/server.js';
import type { Config } from '../src/config.js';
import { systemClock } from '../src/application/upload-transactions.js';
import { pollOnce, PollState, runPoller } from '../src/application/poll-dispensers.js';
import { SerialBus } from '../src/infrastructure/serial/port.js';
import { openDatabase } from '../src/infrastructure/postgres/data-source.js';
import { testDatabase, readTransactions, rejectUploadWrites } from './fixtures/postgres.js';
import { TransactionStore } from '../src/infrastructure/postgres/transaction-store.js';
import { config, TestPort, transactionData } from './fixtures/serial.js';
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

async function serviceConfig(databaseUrl: string, receiverPort: number): Promise<Config> {
  const reserve = createServer();
  const httpPort = await listen(reserve);
  await closeServer(reserve);
  return {
    ...config, ...device, stationTimezone: 'Africa/Dar_es_Salaam', databaseUrl, httpPort, httpHost: '127.0.0.1',
    ptsBaseUrl: 'http://127.0.0.1:' + receiverPort,
  };
}

function completedNozzle(receipt = transactionData) {
  let pending = true;
  return new TestPort(({ address, command }, port) => {
    if (command === 'STATUS') port.reply(address, command, address === '01' && pending ? '03' : address === '02' ? '02' : '01');
    if (command === 'GET_TXN') port.reply(address, 'TXN', receipt);
    if (command === 'ACK_TXN') { pending = false; port.reply(address, 'ACK_OK', ''); }
  });
}

async function readRoute(config: Config, route: string) {
  const response = await fetch('http://127.0.0.1:' + config.httpPort + route, { signal: AbortSignal.timeout(1500) });
  assert.equal(response.status, 200);
  return response.json();
}

const device = { serialPort: 'fixture', serialBaud: 19200 };
async function setup(t: TestContext, respond: TestPort['respond'], database?: DataSource) {
  const db = database ?? (await testDatabase(t)).dataSource;
  const store = new TransactionStore(db);
  const port = new TestPort(respond);
  const bus = new SerialBus(device, { createPort: () => port, timeoutMs: 160, quietMs: 10 });
  t.after(() => bus.close());
  return { db, store, reader: db, port, bus };
}

const signal = new AbortController().signal;
test('service publishes the full live pump roster on transitions and heartbeat independently of transactions', { timeout: 38000 }, async t => {
  const fixtureDb = await testDatabase(t);
  const { databaseUrl, dataSource: db } = fixtureDb;
  const statuses: { path?: string; auth?: string; body: string }[] = [];
  const transactions: string[] = [];
  let holdTransaction: (() => void) | undefined;
  const receiver = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const { Id, Type } = JSON.parse(body).Packets[0];
    const acknowledge = () => res.end(JSON.stringify({ Protocol: 'jsonPTS', Packets: [{ Id, Type, Message: 'OK' }] }));
    if (req.url === '/api/v1/transactions') {
      transactions.push(body);
      holdTransaction = acknowledge;
    } else {
      statuses.push({ path: req.url, auth: req.headers.authorization, body });
      acknowledge();
    }
  });
  const settings = await serviceConfig(databaseUrl, await listen(receiver));
  settings.mappings = settings.mappings.map((m, i) => i === 0 ? { ...m, pump: 7, nozzle: 2 } : m);
  let pumpStatus = '01';
  const port = new TestPort(({ address, command }, peer) => {
    if (command === 'STATUS') peer.reply(address, command, address === '01' ? pumpStatus : '01');
    if (command === 'GET_TXN') peer.reply(address, 'TXN', transactionData);
    if (command === 'ACK_TXN') { pumpStatus = '01'; peer.reply(address, 'ACK_OK', ''); }
  });
  const service = await startService(settings, { createBus: () => new SerialBus(settings, { createPort: () => port }) });
  const packet = (index: number) => JSON.parse(statuses[index].body).Packets[0];
  try {
    await t.waitFor(() => assert.ok(statuses.length > 0, 'missing initial UploadStatus'), { timeout: 6500 });
    assert.deepEqual(packet(0).Data.Pumps.IdleStatus.Ids, [7, 2, 3]);
    pumpStatus = '02';
    await t.waitFor(() => assert.ok(statuses.some((_, i) => packet(i).Data.Pumps.FillingStatus?.Ids.includes(7))), { timeout: 6500 });
    const filling = statuses.findIndex((_, i) => packet(i).Data.Pumps.FillingStatus?.Ids.includes(7));
    assert.deepEqual(packet(filling).Data.Pumps.FillingStatus, { Ids: [7], Nozzles: [2] });
    assert.deepEqual(packet(filling).Data.Pumps.IdleStatus.Ids, [2, 3]);
    assert.equal(transactions.length, 0);
    pumpStatus = '03';
    await t.waitFor(() => assert.ok(statuses.some((_, i) => packet(i).Data.Pumps.EndOfTransactionStatus?.Ids.includes(7))), { timeout: 6500 });
    const ended = statuses.findIndex((_, i) => packet(i).Data.Pumps.EndOfTransactionStatus?.Ids.includes(7));
    await t.waitFor(() => assert.ok(statuses.some((_, i) => i > ended && packet(i).Data.Pumps.IdleStatus?.Ids.length === 3)), { timeout: 6500 });
    await t.waitFor(() => assert.equal(transactions.length, 1), { timeout: 2500 });
    holdTransaction!();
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
  }
});

test('FCC captures offline, acknowledges the dispenser, and uploads the saved transaction after restart', { timeout: 20000 }, async t => {
  const fixtureDb = await testDatabase(t);
  const { databaseUrl, dataSource: db } = fixtureDb;
  const transactionPosts: string[] = [];
  const receiver = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const { Id, Type } = JSON.parse(body).Packets[0];
    if (Type === 'UploadPumpTransaction') transactionPosts.push(body);
    res.end(JSON.stringify({ Protocol: 'jsonPTS', Packets: [{ Id, Type, Message: 'OK' }] }));
  });
  const receiverPort = await listen(receiver);
  await closeServer(receiver);
  const settings = await serviceConfig(databaseUrl, receiverPort);
  const privateReceiptNote = 'private receipt note';
  const port = completedNozzle(transactionData + 'NOTE=' + privateReceiptNote + ';');
  const lines: string[] = [];
  const logger = pino({ level: 'debug' }, { write: line => { lines.push(line); } });
  const options = {
    logger, createBus: () => new SerialBus(settings, { createPort: () => port, logger }),
  };
  let service = await startService(settings, options);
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
      assert.equal(d.lastCapture.transactionId, 1);
      assert.ok(d.lastCapture.capturedAt > 0);
      assert.equal(d.pendingCount, 1);
      assert.ok(typeof d.oldestPendingAgeMs === 'number' && d.oldestPendingAgeMs >= 0);
      assert.equal(d.lastUpload.status, 'retryable');
      assert.equal(d.lastUpload.error, 'PTS connection failed');
    }, { timeout: 6000 });
    assert.deepEqual(await readRoute(settings, '/health'), { status: 'ok' });
    const [pending] = await readTransactions(db);
    assert.equal(pending.release_state, 'confirmed');
    assert.equal(pending.delivery_state, 'pending');
    assert.equal(pending.idempotency_key, '01:1050');
    assert.ok(pending.next_attempt_at);
    await service.stop();
    service = await startService(settings, options);
    await listen(receiver, receiverPort);
    const retryAt = pending.next_attempt_at.getTime();
    t.mock.method(systemClock, 'now', () => retryAt);
    const retryJob = Array.from(getTasks().values()).find(task => task.name === 'retry-transaction-uploads');
    assert.ok(retryJob);
    await retryJob.execute();
    await t.waitFor(async () => {
      const d = await readRoute(settings, '/diagnostics');
      assert.equal(d.pendingCount, 0);
      assert.equal(d.oldestPendingAgeMs, null);
      assert.equal(d.lastUpload.status, 'delivered');
      assert.equal(d.lastUpload.error, null);
      assert.deepEqual(d.pendingErrors, []);
    }, { timeout: 6500 });
    assert.deepEqual(transactionPosts, [pending.body]);
    assert.equal((await readTransactions(db)).length, 1);
    const records = lines.map(line => JSON.parse(line));
    const retry = records.find(record => record.event === 'upload_retry');
    assert.equal(retry.transactionId, 1);
    assert.equal(retry.reason, 'PTS connection failed');
    assert.ok(retry.nextAttemptAt > retry.time);
    const delivered = records.filter(record => record.event === 'transaction_delivered');
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].transactionId, retry.transactionId);
    assert.ok(delivered[0].attempt > retry.attempt);
    assert.equal(lines.join('').includes(privateReceiptNote), false, 'Private receipt note appeared in the log');
  } finally {
    await service.stop();
    await closeServer(receiver);
  }
  assert.equal(port.isOpen, false);
});

test('service stops an in-flight upload, reconnects to PostgreSQL and identifies the rejected transaction', { timeout: 10000 }, async t => {
  const fixtureDb = await testDatabase(t);
  const { databaseUrl, dataSource: db } = fixtureDb;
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
  const settings = await serviceConfig(databaseUrl, await listen(receiver));
  const port = completedNozzle();
  const options = { createBus: () => new SerialBus(settings, { createPort: () => port }) };
  let service = await startService(settings, options);
  try {
    await t.waitFor(() => assert.equal(requests.length, 1));
    await Promise.all([service.stop(), service.stop()]);
    assert.equal(port.isOpen, false);
    {
      const [row] = await readTransactions(db);
      assert.equal(row.delivery_state, 'pending');
      assert.equal(row.body, requests[0]);
      assert.equal(row.next_attempt_at, null);
    }
    service = await startService(settings, options);
    await t.waitFor(async () => {
      const d = await readRoute(settings, '/diagnostics');
      assert.equal(d.lastUpload.status, 'rejected');
      assert.equal(d.lastUpload.transactionId, 1);
      assert.equal(d.lastUpload.pump, 1);
      assert.equal(d.lastUpload.error, 'PTS HTTP 401 UNAUTHORIZED');
      assert.deepEqual(d.pendingErrors, [{ transactionId: 1, pump: 1, error: 'PTS HTTP 401 UNAUTHORIZED' }]);
    });
    assert.deepEqual(requests, [requests[0], requests[0]]);
  } finally {
    await service.stop();
    await closeServer(receiver);
  }
});

test('invalid config and a busy diagnostics port both prevent serial polling', async t => {
  const fixtureDb = await testDatabase(t);
  const { databaseUrl, dataSource: db } = fixtureDb;
  const busy = createServer();
  const busyPort = await listen(busy);
  const settings = await serviceConfig(databaseUrl, busyPort);
  const port = completedNozzle();
  const options = { createBus: () => new SerialBus(settings, { createPort: () => port }) };
  try {
    await assert.rejects(startService({ ...settings, mappings: [] }, options), /mapping/i);
    assert.equal((await readTransactions(db)).length, 0);
    await assert.rejects(startService({ ...settings, httpPort: busyPort }, options), /EADDRINUSE/);
    assert.equal(port.isOpen, false);
    assert.deepEqual(port.writes, []);
    assert.equal((await readTransactions(db)).length, 0);
  } finally {
    await closeServer(busy);
  }
});

test('compiled FCC starts from an external working directory with PostgreSQL', { timeout: 10000 }, async t => {
  const fixtureDb = await testDatabase(t);
  const { databaseUrl, dataSource: db } = fixtureDb;
  const dir = mkdtempSync(join(tmpdir(), 'fcc-external-start-'));
  const settings = await serviceConfig(databaseUrl, 1);
  const stationFile = join(dir, 'station.json');
  writeFileSync(stationFile, JSON.stringify({ mappings: settings.mappings }));
  const entry = fileURLToPath(new URL('../src/server.js', import.meta.url));
  const child = spawn(process.execPath, [entry], {
    cwd: dir, windowsHide: true, stdio: 'ignore', env: {
      ...process.env, STATION_CONFIG: stationFile, SERIAL_PORT: join(dir, 'absent-device'), SERIAL_BAUD: '19200',
      PTS_ID: settings.ptsId, PTS_BASE_URL: settings.ptsBaseUrl,
      STATION_TIMEZONE: settings.stationTimezone, DATABASE_URL: databaseUrl,
      HTTP_HOST: settings.httpHost, HTTP_PORT: String(settings.httpPort),
    },
  });
  const exited = once(child, 'exit');
  try {
    await t.waitFor(async () => assert.deepEqual(await readRoute(settings, '/health'), { status: 'ok' }), { timeout: 4000 });
    const diagnostics = await readRoute(settings, '/diagnostics');
    assert.equal(diagnostics.serialConnected, false);
    assert.equal(diagnostics.pendingCount, 0);
    assert.equal((await readTransactions(db)).length, 0);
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

test('idle and fueling only poll, both committed rows are visible on another connection at ACK', async t => {
  const { databaseUrl, dataSource: db } = await testDatabase(t);
  const { store, port, bus } = await setup(t, ({ address, command }, p) => {
    if (command === 'STATUS') p.reply(address, 'STATUS', address);
    if (command === 'GET_TXN') p.reply(address, 'TXN', transactionData);
    if (command === 'ACK_TXN') p.reply(address, 'ACK_OK', '');
  }, db);
  const reader = await openDatabase(databaseUrl);
  t.after(() => reader.destroy());
  let frozen: string | undefined;
  for (const { address } of config.mappings) await pollOnce(address, {
    async exchange(pumpAddress, command, data, signal) {
      if (command === 'ACK_TXN') {
        const [pending] = await readTransactions(reader);
        assert.equal(pending.delivery_state, 'pending');
        assert.equal(pending.release_state, 'pending');
        assert.equal(pending.idempotency_key, '03:1050');
        frozen = pending.body;
        assert.equal(JSON.parse(frozen).Packets[0].Data.Pump, 3);
        assert.equal(data, 'TXN_ID=0001050');
      }
      return bus.exchange(pumpAddress, command, data, signal);
    },
  }, store, config, signal);
  assert.deepEqual(port.writes.map(frame => [frame.address, frame.command]), [
    ['01','STATUS'], ['02','STATUS'], ['03','STATUS'], ['03','GET_TXN'], ['03','ACK_TXN'],
  ]);
  const [captured] = await readTransactions(reader);
  assert.equal(captured.body, frozen);
  assert.equal(captured.release_state, 'confirmed');
});

test('an oversized envelope holds the dispenser on both capture and replay', async t => {
  const { db, reader, store, port, bus } = await setup(t, ({ address, command }, p) => {
    if (command === 'STATUS') p.reply(address, 'STATUS', '03');
    if (command === 'GET_TXN') p.reply(address, 'TXN', transactionData);
    if (command === 'ACK_TXN') p.reply(address, 'ACK_OK', '');
  });
  const first = { ...config.mappings[0], fuelGradeName: 'é'.repeat(128 * 1024) };
  await assert.rejects(pollOnce('01', bus, store, { ...config, mappings: [first] }, signal), /256 KiB/);
  assert.equal((await readTransactions(reader)).length, 0);

  // Recreate a stored oversized body and unconfirmed release.
  await pollOnce('01', bus, store, config, signal);
  const original = String((await readTransactions(reader))[0].body);
  const oversized = original.replace('"CNG"', JSON.stringify(first.fuelGradeName));
  assert.ok(Buffer.byteLength(oversized) > 256 * 1024);
  await db.query('UPDATE transaction_uploads SET body = $1', [oversized]);
  await db.query("UPDATE transactions SET release_state = 'pending', released_at = NULL");
  await assert.rejects(pollOnce('01', bus, store, config, signal), /256 KiB/);
  assert.deepEqual(port.writes.map(f => f.command), ['STATUS', 'GET_TXN', 'STATUS', 'GET_TXN', 'ACK_TXN', 'STATUS', 'GET_TXN']);
  assert.equal((await readTransactions(reader)).find(row => row.release_state === 'pending')?.body, oversized);
});

for (const failure of ['silent', 'invalid', 'commit']) {
  test(failure + ' failure leaves the record on the dispenser and gives the next nozzle a turn', async t => {
    const ctl = new AbortController();
    const state = new PollState(config.mappings);
    const { db, store, reader, bus, port } = await setup(t, ({ address, command }, p) => {
      if (address === '02') { p.reply(address, 'STATUS', '02'); return; }
      if (address === '03') { ctl.abort(); return; }
      if (failure === 'silent') return;
      p.reply(address, command === 'STATUS' ? 'STATUS' : 'TXN', command === 'STATUS' ? '03' : failure === 'invalid' ? 'TXN_ID=1;' : transactionData);
    });
    if (failure === 'commit') await rejectUploadWrites(db, 'INSERT', true);
    await runPoller(bus, store, config, ctl.signal, { state, intervalMs: 1 });
    assert.equal(port.writes.some(f => f.command === 'ACK_TXN'), false);
    assert.equal((await readTransactions(reader)).length, 0);
    const [first, second] = state.snapshot();
    assert.match(first.lastError ?? '', /deadline|Missing|Transaction database operation failed/i);
    assert.equal(first.status, failure === 'silent' ? null : '03');
    assert.equal(second.status, '02');
    assert.equal(typeof second.lastSuccessfulPollAt, 'number');
  });
}

for (const outcome of ['identical', 'idle', 'fueling', 'newer']) {
  test('lost ACK_OK followed by ' + outcome + ' uses a fresh dispenser observation', async t => {
    let pass = 1;
    const { store, reader, bus, port } = await setup(t, ({ address, command }, p) => {
      if (command === 'STATUS') p.reply(address, 'STATUS', pass === 2 && outcome === 'idle' ? '01' : pass === 2 && outcome === 'fueling' ? '02' : '03');
      if (command === 'GET_TXN') p.reply(address, 'TXN', pass === 2 && outcome === 'newer' ? transactionData.replace('0001050', '0001051') : transactionData);
      if (command === 'ACK_TXN' && pass === 2) p.reply(address, 'ACK_OK', '');
    });
    await assert.rejects(pollOnce('01', bus, store, config, signal), /deadline/i);
    const first = (await readTransactions(reader))[0];
    assert.equal(first.release_state, 'pending');
    pass++;
    await pollOnce('01', bus, store, config, signal);
    const acks = port.writes.filter(f => f.command === 'ACK_TXN').map(f => f.data);
    assert.deepEqual(acks, ['TXN_ID=0001050', ...(outcome === 'identical' ? ['TXN_ID=0001050'] : outcome === 'newer' ? ['TXN_ID=0001051'] : [])]);
    const rows = await readTransactions(reader);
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
  const { store, bus } = await setup(t, ({ address }, p) => {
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
  const { store, reader } = await setup(t, () => {});
  const first = new TestPort(({ address, command }, p) => {
    if (command === 'ACK_TXN') { p.isOpen = false; p.emit('close'); }
    else p.reply(address, command === 'STATUS' ? 'STATUS' : 'TXN', command === 'STATUS' ? '03' : transactionData);
  });
  const replacement = new TestPort(({ address, command }, p) => {
    if (command === 'STATUS') p.reply(address, 'STATUS', '03');
    if (command === 'GET_TXN') p.reply(address, 'TXN', transactionData);
    if (command === 'ACK_TXN') p.reply(address, 'ACK_OK', '');
  });
  const ports = [first, replacement];
  const bus = new SerialBus(device, { createPort: () => ports.shift()! });
  t.after(() => bus.close());
  await assert.rejects(pollOnce('01', bus, store, config, signal), /disconnected/);
  const before = (await readTransactions(reader)).find(row => row.release_state === 'pending');
  assert.ok(before);
  assert.equal(bus.connected, false);
  now = 1001;
  await pollOnce('01', bus, store, config, signal);
  assert.equal(bus.connected, true);
  assert.deepEqual(replacement.writes.map(f => f.command), ['STATUS', 'GET_TXN', 'ACK_TXN']);
  const rows = await readTransactions(reader);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].body, before.body);
  assert.equal(rows[0].release_state, 'confirmed');
  assert.equal(rows[0].delivery_state, 'pending');
});

for (const point of ['uncommitted', 'committed']) {
  test('process killed at ' + point + ' capture recovers to one immutable transaction and an idle nozzle', async t => {
    const { databaseUrl, dataSource: db } = await testDatabase(t);
    const fixture = fileURLToPath(new URL('./fixtures/capture-crash.js', import.meta.url));
    const child = spawn(process.execPath, [fixture, point], {
      env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: ['ignore','pipe','pipe'], windowsHide: true,
    });
    const exited = once(child, 'exit');
    let diagnostic = '';
    child.stderr.on('data', b => { diagnostic += b; });
    try {
      const [message] = await Promise.race([
        once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) }),
        exited.then(() => { throw new Error('Child exited before barrier: ' + diagnostic); }),
      ]);
      assert.equal(String(message), 'barrier\n');
      assert.equal((await readTransactions(db)).length, point === 'committed' ? 1 : 0);
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
    let pending = true;
    const { store, reader, bus, port } = await setup(t, ({ address, command, data }, p) => {
      if (command === 'STATUS') p.reply(address, 'STATUS', pending ? '03' : '01');
      if (command === 'GET_TXN') p.reply(address, 'TXN', transactionData);
      if (command === 'ACK_TXN') {
        assert.equal(data, 'TXN_ID=0001050');
        pending = false;
        p.reply(address, 'ACK_OK', '');
      }
    }, db);
    const before = (await readTransactions(reader))[0];
    await pollOnce('01', bus, store, config, signal);
    await pollOnce('01', bus, store, config, signal);
    assert.deepEqual(port.writes.map(f => f.command), ['STATUS', 'GET_TXN', 'ACK_TXN', 'STATUS']);
    const rows = await readTransactions(reader);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].release_state, 'confirmed');
    assert.equal(rows[0].delivery_state, 'pending');
    assert.equal(JSON.parse(String(rows[0].body)).Packets[0].Data.Transaction, 1050);
    if (before) assert.equal(rows[0].body, before.body);
    assert.equal(pending, false);
  });
}
