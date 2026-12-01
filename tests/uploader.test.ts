import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPtsClient } from '../src/pts/client.js';
import { runUploader, systemClock, uploadNext } from '../src/pts/uploader.js';
import { parseSale } from '../src/sales/sale.js';
import { FrameDecoder } from '../src/serial/protocol.js';
import { openLedger } from '../src/storage/database.js';
import { SalesStore } from '../src/storage/sales-store.js';
import { config, saleData, wire } from './fixtures/serial.js';

const signal = new AbortController().signal;
function clock() {
  let time = Date.now();
  return { ...systemClock, now: () => time, advanceTo: (due: number) => { time = due; }, random: () => 0 };
}

function ledgerPath(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'fcc-delivery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'fcc.sqlite');
}

function capture(store: SalesStore, pump: number, source: number, address = config.mappings[pump - 1].address, fuelGradeName = 'CNG') {
  const [frame] = new FrameDecoder().push(wire(address, 'TXN', saleData.replace('0001050', String(source))));
  const mapping = { ...config.mappings[pump - 1], address, fuelGradeName };
  return store.capture(parseSale(frame), mapping, config.ptsId).saleId;
}

function row(store: SalesStore, id = 1) {
  return store.db.prepare('SELECT * FROM transactions WHERE id = ?').get(id)!;
}

function packet(body: Buffer) {
  return JSON.parse(body.toString()).Packets[0] as { Id: number; Type: string; Data: { Pump: number; Transaction: number; DateTime: string } };
}

function ack(body: Buffer) {
  const { Id, Type } = packet(body);
  return { Protocol: 'jsonPTS', Packets: [{ Id, Type, Message: 'OK' }] };
}

type Reply = (res: ServerResponse, body: Buffer) => void;
async function receiver(t: TestContext, reply: Reply, prefix = '') {
  const requests: { path?: string; method?: string; authorization?: string; contentType?: string; body: Buffer }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    requests.push({ path: req.url, method: req.method, authorization: req.headers.authorization,
      contentType: req.headers['content-type'], body });
    reply(res, body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const settings = { ptsBaseUrl: 'http://127.0.0.1:' + address.port + prefix };
  return { requests, settings, client: createPtsClient(settings) };
}

for (const prefix of ['', '/installation']) {
  test('posts frozen bytes without an Authorization header to the transaction route under ' + (prefix || '/'), async t => {
    using db = openLedger(ledgerPath(t));
    const store = new SalesStore(db);
    capture(store, 1, 1050);
    // Legal whitespace distinguishes stored bytes from a newly serialized envelope.
    db.exec("UPDATE transactions SET body = body || char(10)");
    const original = Buffer.from(String(row(store).body));
    const http = await receiver(t, (res, body) => res.end(JSON.stringify(ack(body))), prefix);
    assert.equal(await uploadNext(store, http.client, clock(), signal), true);
    assert.equal(await uploadNext(store, http.client, clock(), signal), false);
    assert.deepEqual(http.requests, [{
      path: prefix + '/api/v1/transactions', method: 'POST', authorization: undefined,
      contentType: 'application/json', body: original,
    }]);
    assert.equal(row(store).delivery_state, 'delivered');
    assert.equal(row(store).attempt_count, 1);
  });
}

const badResponses: Record<string, Reply> = {
  'wrong id': (res, body) => { const reply = ack(body); ++reply.Packets[0].Id; res.end(JSON.stringify(reply)); },
  'wrong type': (res, body) => { const reply = ack(body); reply.Packets[0].Type = 'UploadStatus'; res.end(JSON.stringify(reply)); },
  'wrong message': (res, body) => { const reply = ack(body); reply.Packets[0].Message = 'ok'; res.end(JSON.stringify(reply)); },
  'wrong protocol': (res, body) => { const reply = ack(body); reply.Protocol = 'pts'; res.end(JSON.stringify(reply)); },
  'empty packets': res => res.end('{"Protocol":"jsonPTS","Packets":[]}'),
  'extra packet': (res, body) => { const reply = ack(body); reply.Packets.push(reply.Packets[0]); res.end(JSON.stringify(reply)); },
  'malformed body': res => res.end('{private upstream error'),
  'wrong HTTP success status': (res, body) => { res.statusCode = 201; res.end(JSON.stringify(ack(body))); },
  'redirect': res => { res.writeHead(307, { location: '/other' }); res.end(); },
};

test('requires HTTP 200 and exactly one matching explicit acknowledgment, never follows a redirect', async t => {
  let respond: Reply;
  const http = await receiver(t, (res, body) => respond(res, body));
  for (const [label, fn] of Object.entries(badResponses)) {
    using db = openLedger(ledgerPath(t));
    const store = new SalesStore(db);
    capture(store, 1, 1050);
    respond = fn;
    await uploadNext(store, http.client, clock(), signal);
    assert.equal(row(store).delivery_state, 'pending', label);
    assert.ok(Number(row(store).next_attempt_at) > 0, label);
    assert.doesNotMatch(String(row(store).last_error), /private upstream/);
  }
  assert.equal(http.requests.length, Object.keys(badResponses).length);
  assert.ok(http.requests.every(r => r.path === '/api/v1/transactions'));
});

test('the five-second deadline also bounds a response that stalls after its headers', { timeout: 10000 }, async t => {
  using db = openLedger(ledgerPath(t));
  const store = new SalesStore(db);
  capture(store, 1, 1050);
  const http = await receiver(t, res => { res.writeHead(200); res.write('{'); });
  await uploadNext(store, http.client, clock(), signal);
  assert.equal(row(store).delivery_state, 'pending');
  assert.match(String(row(store).last_error), /timeout|timed out/i);
});

test('non-200 replies retain the HTTP classification and only a recognized receiver error code', async t => {
  using db = openLedger(ledgerPath(t));
  const store = new SalesStore(db);
  capture(store, 1, 1050);
  const sale = String(row(store).body);
  let respond: Reply;
  const http = await receiver(t, (res, body) => respond(res, body));
  const privateDetail = 'private upstream details';
  const errorBody = (code: string) => JSON.stringify({ error: { code, message: privateDetail } });
  for (const [status, code, classification] of [
    [400, 'INVALID_REQUEST', 'rejected'], [413, 'INVALID_REQUEST', 'rejected'],
    [401, 'UNAUTHORIZED', 'rejected'], [415, 'UNSUPPORTED_MEDIA_TYPE', 'rejected'],
    [500, 'INTERNAL_ERROR', 'retryable'],
  ] as const) {
    respond = res => res.writeHead(status).end(errorBody(code));
    assert.deepEqual(await http.client(sale, signal), { status: classification, reason: 'PTS HTTP ' + status + ' ' + code });
  }

  const fallback: Reply[] = [
    res => res.end(errorBody(privateDetail)),
    res => res.end(errorBody('UNAUTHORIZED\r\n' + privateDetail)),
    res => res.end('{'),
    res => res.end('{"error":{"code":["INVALID_REQUEST"]}}'),
    res => res.end(Buffer.concat([Buffer.from('{"error":{"code":"UNAUTHORIZED","message":"'), Buffer.from([255]), Buffer.from('"}}')])),
    res => { res.write(errorBody('UNAUTHORIZED')); res.end(' '.repeat(16384)); },
    res => { res.write('{', () => res.destroy()); },
  ];
  for (const reply of fallback) {
    respond = (res, body) => { res.writeHead(401); reply(res, body); };
    assert.deepEqual(await http.client(sale, signal), { status: 'rejected', reason: 'PTS HTTP 401' });
  }
});

test('a stalled error body falls back to the known HTTP rejection at the request deadline', { timeout: 10000 }, async t => {
  using db = openLedger(ledgerPath(t));
  const store = new SalesStore(db);
  capture(store, 1, 1050);
  const http = await receiver(t, res => { res.writeHead(401); res.write('{'); });
  assert.deepEqual(await http.client(String(row(store).body), signal), { status: 'rejected', reason: 'PTS HTTP 401' });
});

for (const interruption of ['lost response', 'killed after OK', 'local write failure']) {
  test('replays identical bytes to one receiver business row after ' + interruption, async t => {
    const path = ledgerPath(t);
    using business = new DatabaseSync(join(dirname(path), 'receiver.sqlite'));
    business.exec('CREATE TABLE receipts (controller TEXT, pump INTEGER, txn INTEGER, end_local TEXT, UNIQUE(controller,pump,txn,end_local))');
    let count = 0;
    const http = await receiver(t, (res, body) => {
      const { Data } = packet(body);
      business.prepare('INSERT OR IGNORE INTO receipts VALUES (?, ?, ?, ?)').run(JSON.parse(body.toString()).PtsId, Data.Pump, Data.Transaction, Data.DateTime);
      if (++count === 1 && interruption === 'lost response') res.destroy();
      else res.end(JSON.stringify(ack(body)));
    });
    const time = clock();
    {
      using firstDb = openLedger(path);
      const store = new SalesStore(firstDb);
      capture(store, 1, 1050);
      if (interruption === 'lost response') {
        await uploadNext(store, http.client, time, signal);
      } else if (interruption === 'local write failure') {
        firstDb.exec("CREATE TEMP TRIGGER refuse BEFORE UPDATE OF delivery_state ON transactions BEGIN SELECT RAISE(ABORT, 'injected local update failure'); END");
        await assert.rejects(uploadNext(store, http.client, time, signal), /injected local update failure/);
      } else {
        const child = spawn(process.execPath, ['--input-type=module', '-e', `
          import { openLedger } from '../src/storage/database.js';
          import { SalesStore } from '../src/storage/sales-store.js';
          import { createPtsClient } from '../src/pts/client.js';
          import { uploadNext, systemClock } from '../src/pts/uploader.js';
          process.on('message', async ({ path, settings }) => {
            const store = new SalesStore(openLedger(path));
            const client = createPtsClient(settings);
            await uploadNext(store, async (body, signal) => {
              const result = await client(body, signal);
              process.send(result.status);
              await new Promise(() => {});
            }, systemClock, new AbortController().signal);
          });
        `], { cwd: dirname(fileURLToPath(import.meta.url)), stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
        const exited = once(child, 'exit');
        try {
          const barrier = once(child, 'message', { signal: AbortSignal.timeout(5000) });
          child.send({ path, settings: http.settings });
          const [status] = await Promise.race([barrier, exited]);
          assert.equal(status, 'delivered');
        } finally { child.kill('SIGKILL'); await exited; }
      }
      assert.equal(row(store).delivery_state, 'pending');
      assert.equal(row(store).attempt_count, 1);
      time.advanceTo(Math.max(time.now(), Number(row(store).next_attempt_at)));
    }
    using restarted = openLedger(path);
    const store = new SalesStore(restarted);
    assert.equal(await uploadNext(store, http.client, time, signal), true);
    assert.equal(await uploadNext(store, http.client, time, signal), false);
    assert.equal(row(store).delivery_state, 'delivered');
    assert.equal(row(store).attempt_count, 2);
    assert.equal(business.prepare('SELECT count(*) AS n FROM receipts').get()!.n, 1);
    assert.equal(http.requests.length, 2);
    assert.deepEqual(http.requests[0].body, http.requests[1].body);
  });
}

for (const status of [400, 401, 429, 503]) {
  test('HTTP ' + status + ' persists its retry and holds the pump head across restart', async t => {
    const path = ledgerPath(t);
    const time = clock();
    let rejectHead = true;
    const http = await receiver(t, (res, body) => {
      if (packet(body).Data.Pump === 1 && rejectHead) { res.statusCode = status; res.end('private upstream error'); }
      else res.end(JSON.stringify(ack(body)));
    });
    let due: number;
    {
      using db = openLedger(path);
      const store = new SalesStore(db);
      capture(store, 1, 1050);
      // A newly mapped source can share the old pending sale's frozen PTS pump.
      capture(store, 1, 2500, '03', 'Changed grade');
      capture(store, 2, 1050);
      await uploadNext(store, http.client, time, signal);
      due = Number(row(store).next_attempt_at);
      assert.equal(due - time.now(), status === 400 || status === 401 ? 300000 : 1000);
      assert.match(String(row(store).last_error), new RegExp(String(status)));
      assert.doesNotMatch(String(row(store).last_error), /private/);
    }
    using db = openLedger(path);
    const store = new SalesStore(db);
    await uploadNext(store, http.client, time, signal);
    assert.equal(row(store, 3).delivery_state, 'delivered');
    assert.equal(row(store, 2).attempt_count, 0);
    time.advanceTo(due - 1);
    assert.equal(await uploadNext(store, http.client, time, signal), false);
    time.advanceTo(due);
    rejectHead = false;
    assert.equal(await uploadNext(store, http.client, time, signal), true);
    assert.equal(await uploadNext(store, http.client, time, signal), true);
    assert.deepEqual(http.requests.map(r => packet(r.body).Id), [1, 3, 1, 2]);
  });
}

test('rotates three eligible pumps with an older backlog and a new sale during delivery', { timeout: 3000 }, async t => {
  using db = openLedger(ledgerPath(t));
  const store = new SalesStore(db);
  for (const pump of [1, 2, 3]) for (const source of [1, 2, 3]) capture(store, pump, source);
  const controller = new AbortController();
  const seen: number[] = [];
  let inFlight = 0;
  await runUploader(store, async (body, signal) => {
    assert.equal(++inFlight, 1);
    assert.equal(db.isTransaction, false);
    if (!seen.length) {
      capture(store, 1, 4);
      assert.equal(await uploadNext(store, () => { throw new Error('overlapping client'); }, clock(), signal), false);
    }
    const { Data } = packet(Buffer.from(body));
    seen.push(Data.Pump);
    if (seen.length === 10) controller.abort();
    --inFlight;
    return { status: 'delivered' };
  }, clock(), controller.signal);
  assert.deepEqual(seen, [1, 2, 3, 1, 2, 3, 1, 2, 3, 1]);
});

test('transient retries use exponential jitter and retain a 60-second ceiling', async t => {
  using db = openLedger(ledgerPath(t));
  const store = new SalesStore(db);
  capture(store, 1, 1050);
  const time = clock();
  time.random = () => 0.5;
  for (const expected of [1500, 3000, 6000, 12000, 24000, 45000, 45000]) {
    await uploadNext(store, async () => ({ status: 'retryable', reason: 'PTS HTTP 503' }), time, signal);
    const due = Number(row(store).next_attempt_at);
    assert.equal(due - time.now(), expected);
    time.advanceTo(due);
  }
  time.random = () => 0.999999;
  await uploadNext(store, async () => ({ status: 'retryable', reason: 'PTS HTTP 503' }), time, signal);
  assert.equal(Number(row(store).next_attempt_at) - time.now(), 60000);
});

test('shutdown during a POST leaves its original bytes eligible for immediate restart', { timeout: 3000 }, async t => {
  using db = openLedger(ledgerPath(t));
  const store = new SalesStore(db);
  capture(store, 1, 1050);
  const http = await receiver(t, () => {});
  const controller = new AbortController();
  const running = runUploader(store, http.client, clock(), AbortSignal.any([controller.signal, t.signal]));
  try {
    await t.waitFor(() => assert.equal(http.requests.length, 1), { timeout: 2000 });
  } finally {
    controller.abort();
    await running;
  }
  assert.equal(row(store).delivery_state, 'pending');
  assert.equal(row(store).next_attempt_at, 0);
  assert.deepEqual(http.requests[0].body, Buffer.from(String(row(store).body)));
});

test('idle queue sleep wakes immediately on shutdown', { timeout: 2000 }, async t => {
  using db = openLedger(ledgerPath(t));
  const controller = new AbortController();
  let notify!: (ms: number) => void;
  const asleep = new Promise<number>(resolve => { notify = resolve; });
  const time = clock();
  time.sleep = (ms, signal) => { notify(ms); return systemClock.sleep(ms, signal); };
  const pending = runUploader(new SalesStore(db), () => { throw new Error('unexpected client call'); }, time, controller.signal);
  assert.equal(await asleep, 500);
  controller.abort();
  await pending;
});
