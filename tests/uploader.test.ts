import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPtsClient } from '../src/infrastructure/pts/client.js';
import { runUploader, uploadNext } from '../src/application/upload-transactions.js';
import { parseTransaction } from '../src/infrastructure/serial/parse-transaction.js';
import { FrameDecoder } from '../src/infrastructure/serial/protocol.js';
import { TransactionStore } from '../src/infrastructure/postgres/transaction-store.js';
import { testDatabase, rejectUploadWrites, resumeUploadWrites, type TransactionRow } from './fixtures/postgres.js';
import { config, transactionData, wire } from './fixtures/serial.js';

const signal = new AbortController().signal;
function clock() {
  let time = Date.now();
  return { now: () => time, advanceTo: (due: number) => { time = due; } };
}

async function capture(store: TransactionStore, pump: number, source: number, address = config.mappings[pump - 1].address, fuelGradeName = 'CNG') {
  const [frame] = new FrameDecoder().push(wire(address, 'TXN', transactionData.replace('0001050', String(source))));
  const mapping = { ...config.mappings[pump - 1], address, fuelGradeName };
  return (await store.capture(parseTransaction(frame), mapping, config.ptsId)).transactionId;
}

async function row(store: TransactionStore, id = 1): Promise<TransactionRow> {
  const [result] = await store.db.query('SELECT * FROM transaction_uploads WHERE transaction_id = $1', [id]);
  assert.ok(result);
  return result;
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
    const { dataSource: db } = await testDatabase(t);
    const store = new TransactionStore(db);
    await capture(store, 1, 1050);
    // Legal whitespace distinguishes stored bytes from a newly serialized envelope.
    await db.query('UPDATE transaction_uploads SET body = body || chr(10)');
    const original = Buffer.from(String((await row(store)).body));
    const http = await receiver(t, (res, body) => res.end(JSON.stringify(ack(body))), prefix);
    assert.equal(await uploadNext(store, http.client, clock(), signal), true);
    assert.equal(await uploadNext(store, http.client, clock(), signal), false);
    assert.deepEqual(http.requests, [{
      path: prefix + '/api/v1/transactions', method: 'POST', authorization: undefined,
      contentType: 'application/json', body: original,
    }]);
    assert.equal((await row(store)).delivery_state, 'delivered');
    assert.equal((await row(store)).attempt_count, 1);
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
    const { dataSource: db } = await testDatabase(t);
    const store = new TransactionStore(db);
    await capture(store, 1, 1050);
    respond = fn;
    await uploadNext(store, http.client, clock(), signal);
    assert.equal((await row(store)).delivery_state, 'pending', label);
    assert.ok(Number((await row(store)).next_attempt_at) > 0, label);
    assert.doesNotMatch(String((await row(store)).last_error), /private upstream/);
  }
  assert.equal(http.requests.length, Object.keys(badResponses).length);
  assert.ok(http.requests.every(r => r.path === '/api/v1/transactions'));
});

test('the five-second deadline also bounds a response that stalls after its headers', { timeout: 10000 }, async t => {
  const { dataSource: db } = await testDatabase(t);
  const store = new TransactionStore(db);
  await capture(store, 1, 1050);
  const http = await receiver(t, res => { res.writeHead(200); res.write('{'); });
  await uploadNext(store, http.client, clock(), signal);
  assert.equal((await row(store)).delivery_state, 'pending');
  assert.match(String((await row(store)).last_error), /timeout|timed out/i);
});

test('non-200 replies retain the HTTP classification and only a recognized receiver error code', async t => {
  const { dataSource: db } = await testDatabase(t);
  const store = new TransactionStore(db);
  await capture(store, 1, 1050);
  const transaction = String((await row(store)).body);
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
    assert.deepEqual(await http.client(transaction, signal), { status: classification, reason: 'PTS HTTP ' + status + ' ' + code });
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
    assert.deepEqual(await http.client(transaction, signal), { status: 'rejected', reason: 'PTS HTTP 401' });
  }
});

test('a stalled error body falls back to the known HTTP rejection at the request deadline', { timeout: 10000 }, async t => {
  const { dataSource: db } = await testDatabase(t);
  const store = new TransactionStore(db);
  await capture(store, 1, 1050);
  const http = await receiver(t, res => { res.writeHead(401); res.write('{'); });
  assert.deepEqual(await http.client(String((await row(store)).body), signal), { status: 'rejected', reason: 'PTS HTTP 401' });
});

for (const interruption of ['lost response', 'killed after OK', 'local write failure']) {
  test('replays identical bytes to one receiver business row after ' + interruption, async t => {
    const fixtureDb = await testDatabase(t);
    const business = new Set<string>();
    let count = 0;
    const http = await receiver(t, (res, body) => {
      const { Data } = packet(body);
      business.add(JSON.stringify([JSON.parse(body.toString()).PtsId, Data.Pump, Data.Transaction, Data.DateTime]));
      if (++count === 1 && interruption === 'lost response') res.destroy();
      else res.end(JSON.stringify(ack(body)));
    });
    const time = clock();
    {
      const firstDb = fixtureDb.dataSource;
      const store = new TransactionStore(firstDb);
      await capture(store, 1, 1050);
      if (interruption === 'lost response') {
        await uploadNext(store, http.client, time, signal);
      } else if (interruption === 'local write failure') {
        await rejectUploadWrites(firstDb, 'UPDATE');
        await assert.rejects(uploadNext(store, http.client, time, signal), /injected upload write failure/);
        await resumeUploadWrites(firstDb);
      } else {
        const child = spawn(process.execPath, ['--input-type=module', '-e', `
          import { openDatabase } from '../src/infrastructure/postgres/data-source.js';
          import { TransactionStore } from '../src/infrastructure/postgres/transaction-store.js';
          import { createPtsClient } from '../src/infrastructure/pts/client.js';
          import { uploadNext, systemClock } from '../src/application/upload-transactions.js';
          process.on('message', async ({ databaseUrl, settings }) => {
            const store = new TransactionStore(await openDatabase(databaseUrl));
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
          child.send({ databaseUrl: fixtureDb.databaseUrl, settings: http.settings });
          const [status] = await Promise.race([barrier, exited]);
          assert.equal(status, 'delivered');
        } finally { child.kill('SIGKILL'); await exited; }
      }
      assert.equal((await row(store)).delivery_state, 'pending');
      assert.equal((await row(store)).attempt_count, 1);
      time.advanceTo(Math.max(time.now(), Number((await row(store)).next_attempt_at)));
    }
    const restarted = await fixtureDb.reopen();
    const store = new TransactionStore(restarted);
    assert.equal(await uploadNext(store, http.client, time, signal), true);
    assert.equal(await uploadNext(store, http.client, time, signal), false);
    assert.equal((await row(store)).delivery_state, 'delivered');
    assert.equal((await row(store)).attempt_count, 2);
    assert.equal(business.size, 1);
    assert.equal(http.requests.length, 2);
    assert.deepEqual(http.requests[0].body, http.requests[1].body);
  });
}

for (const status of [400, 401, 429, 503]) {
  test('HTTP ' + status + ' persists its retry and holds the pump head across restart', async t => {
    const fixtureDb = await testDatabase(t);
    const time = clock();
    let rejectHead = true;
    const http = await receiver(t, (res, body) => {
      if (packet(body).Data.Pump === 1 && rejectHead) { res.statusCode = status; res.end('private upstream error'); }
      else res.end(JSON.stringify(ack(body)));
    });
    let due: number;
    {
      const db = fixtureDb.dataSource;
      const store = new TransactionStore(db);
      await capture(store, 1, 1050);
      // A newly mapped source can share the old pending transaction's frozen PTS pump.
      await capture(store, 1, 2500, '03', 'Changed grade');
      await capture(store, 2, 1050);
      await uploadNext(store, http.client, time, signal);
      due = Number((await row(store)).next_attempt_at);
      assert.ok(due > time.now() && due - time.now() <= 300_000);
      assert.equal(due % 300_000, 0);
      assert.match(String((await row(store)).last_error), new RegExp(String(status)));
      assert.doesNotMatch(String((await row(store)).last_error), /private/);
    }
    const db = await fixtureDb.reopen();
    const store = new TransactionStore(db);
    await uploadNext(store, http.client, time, signal);
    assert.equal((await row(store, 3)).delivery_state, 'delivered');
    assert.equal((await row(store, 2)).attempt_count, 0);
    time.advanceTo(due - 1);
    assert.equal(await uploadNext(store, http.client, time, signal), false);
    time.advanceTo(due);
    rejectHead = false;
    assert.equal(await uploadNext(store, http.client, time, signal), true);
    assert.equal(await uploadNext(store, http.client, time, signal), true);
    assert.deepEqual(http.requests.map(r => packet(r.body).Id), [1, 3, 1, 2]);
  });
}

test('rotates three eligible pumps with an older backlog and a new transaction during delivery', { timeout: 3000 }, async t => {
  const { dataSource: db } = await testDatabase(t);
  const store = new TransactionStore(db);
  for (const pump of [1, 2, 3]) for (const source of [1, 2, 3]) await capture(store, pump, source);
  const controller = new AbortController();
  const seen: number[] = [];
  let inFlight = 0;
  await runUploader(store, async (body, signal) => {
    assert.equal(++inFlight, 1);
    if (!seen.length) {
      await capture(store, 1, 4);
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

test('a failure during a retry sweep is scheduled for the next sweep', async t => {
  const { dataSource: db } = await testDatabase(t);
  const store = new TransactionStore(db);
  await capture(store, 1, 1050);
  const time = clock();
  const sweepAt = Date.parse('2026-12-01T09:00:00Z');
  time.advanceTo(sweepAt);
  await uploadNext(store, async () => ({ status: 'retryable', reason: 'PTS HTTP 503' }), time, signal);
  assert.equal(Number((await row(store)).next_attempt_at), Date.parse('2026-12-01T09:05:00Z'));
  assert.equal(await uploadNext(store, async () => ({ status: 'delivered' }), time, signal), false);
});

test('shutdown during a POST leaves its original bytes eligible for immediate restart', { timeout: 3000 }, async t => {
  const { dataSource: db } = await testDatabase(t);
  const store = new TransactionStore(db);
  await capture(store, 1, 1050);
  const http = await receiver(t, () => {});
  const controller = new AbortController();
  const running = runUploader(store, http.client, clock(), AbortSignal.any([controller.signal, t.signal]));
  try {
    await t.waitFor(() => assert.equal(http.requests.length, 1), { timeout: 2000 });
  } finally {
    controller.abort();
    await running;
  }
  assert.equal((await row(store)).delivery_state, 'pending');
  assert.equal((await row(store)).next_attempt_at, null);
  assert.deepEqual(http.requests[0].body, Buffer.from(String((await row(store)).body)));
});

test('the five-minute cron retries all due pump heads while new transactions upload between sweeps', { timeout: 5000 }, async t => {
  const { dataSource: db } = await testDatabase(t);
  const store = new TransactionStore(db);
  const first = await capture(store, 1, 1050);
  const second = await capture(store, 2, 1050);
  const sweepAt = Date.parse('2026-12-01T09:05:00Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: sweepAt - 2000 });
  const controller = new AbortController();
  const events = new EventEmitter();
  const payloads: string[] = [];
  let completed = 0;
  const initial = once(events, '2', { signal: t.signal });
  const running = runUploader(store, async body => {
    payloads.push(body);
    return payloads.length <= 2 ? { status: 'retryable', reason: 'PTS HTTP 503' } : { status: 'delivered' };
  }, { now: () => Date.now() }, controller.signal, () => events.emit(String(++completed)));
  try {
    await initial;
    assert.equal(Number((await row(store, first)).next_attempt_at), sweepAt);
    assert.equal(Number((await row(store, second)).next_attempt_at), sweepAt);
    const fresh = await capture(store, 3, 1050);
    const freshSent = once(events, '3', { signal: t.signal });
    t.mock.timers.tick(1000);
    await freshSent;
    assert.equal((await row(store, fresh)).delivery_state, 'delivered');
    assert.equal((await row(store, first)).attempt_count, 1);
    assert.equal((await row(store, second)).attempt_count, 1);
    const retried = once(events, '5', { signal: t.signal });
    t.mock.timers.tick(1000);
    await retried;
    assert.equal((await row(store, first)).delivery_state, 'delivered');
    assert.equal((await row(store, second)).delivery_state, 'delivered');
    assert.deepEqual(payloads, await Promise.all([first, second, fresh, first, second].map(async id => (await row(store, id)).body)));
  } finally {
    controller.abort();
    await running;
    t.mock.timers.reset();
  }
});
