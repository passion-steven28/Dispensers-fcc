import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import test from 'node:test';
import type {
  DashboardOverview, DashboardTransactionPage,
} from '../src/application/dashboard.js';
import { startService } from '../src/server.js';
import { TransactionStore } from '../src/infrastructure/postgres/transaction-store.js';
import { SerialBus } from '../src/infrastructure/serial/port.js';
import { parseTransaction } from '../src/infrastructure/serial/parse-transaction.js';
import { FrameDecoder } from '../src/infrastructure/serial/protocol.js';
import { config, TestPort, transactionData, wire } from './fixtures/serial.js';
import { testDatabase } from './fixtures/postgres.js';

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

function close(server: Server) {
  return new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

test('dashboard serves its UI, queries station data, and retries a failed queue head with its saved bytes', { timeout: 15000 }, async t => {
  const { databaseUrl, dataSource } = await testDatabase(t);
  const store = new TransactionStore(dataSource);
  const [day] = await dataSource.query<{ date: string }[]>(
    "SELECT to_char(now() AT TIME ZONE 'Africa/Dar_es_Salaam', 'YYMMDD') AS date",
  );
  const frozen = new Map<number, string>();
  for (let index = 1; index <= 10; index++) {
    const mapping = config.mappings[index <= 2 ? 0 : index % 3];
    const receipt = transactionData.replace('0001050', String(1000 + index).padStart(7, '0'))
      .replace('250215', day.date).replace('4058', String(index * 200));
    const [frame] = new FrameDecoder().push(wire(mapping.address, 'TXN', receipt));
    const result = await store.capture(parseTransaction(frame), mapping, config.ptsId);
    await store.confirmRelease(result.transactionId);
    if (index <= 2) {
      await store.retryDelivery(result.transactionId, Date.now() + 3_600_000, 'PTS HTTP 503');
    } else await store.markDelivered(result.transactionId, Date.now());
    const [row] = await dataSource.query<{ body: string }[]>(
      'SELECT body FROM transaction_uploads WHERE transaction_id = $1', [result.transactionId],
    );
    frozen.set(result.transactionId, row.body);
  }

  const received: string[] = [];
  const receiver = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const { Id, Type } = JSON.parse(body).Packets[0];
    if (Type === 'UploadPumpTransaction') received.push(body);
    res.end(JSON.stringify({ Protocol: 'jsonPTS', Packets: [{ Id, Type, Message: 'OK' }] }));
  });
  const receiverPort = await listen(receiver);
  t.after(() => close(receiver));
  const reserve = createServer();
  const httpPort = await listen(reserve);
  await close(reserve);
  const port = new TestPort((frame, serial) => {
    if (frame.command === 'STATUS') serial.reply(frame.address, 'STATUS', frame.address === '02' ? '02' : '01');
  });
  const device = { serialPort: 'test-dashboard', serialBaud: 19200 };
  const fcc = await startService({
    ...config, ...device, stationTimezone: 'Africa/Dar_es_Salaam', databaseUrl, httpPort,
    httpHost: '127.0.0.1', ptsBaseUrl: 'http://127.0.0.1:' + receiverPort,
  }, { createBus: () => new SerialBus(device, { createPort: () => port }) });
  t.after(() => fcc.stop());
  const base = 'http://127.0.0.1:' + httpPort;
  const request = (path: string, init?: RequestInit) => fetch(base + path, init);
  const api = (path: string, init?: RequestInit) => request('/api/dashboard/' + path, init);
  const readPage = async (query: string): Promise<DashboardTransactionPage> => {
    const response = await api('transactions?' + query);
    assert.equal(response.status, 200);
    return response.json();
  };

  const document = await request('/dashboard/');
  assert.equal(document.status, 200);
  assert.match(await document.text(), /Station overview/);
  const overview: DashboardOverview = await (await api('overview')).json();
  assert.equal(overview.stationId, config.ptsId);
  assert.equal(overview.dispensers.length, 3);
  assert.equal(overview.summary.transactionsToday, 10);
  assert.equal(Number(overview.summary.volumeToday), 126.4);
  assert.equal(overview.summary.pendingUploads, 2);
  assert.equal(overview.summary.failedUploads, 2);
  await t.waitFor(async () => {
    const live: DashboardOverview = await (await api('overview')).json();
    assert.equal(live.serialConnected, true);
    assert.deepEqual(live.dispensers.map(pump => pump.status), ['ready', 'fueling', 'ready']);
    assert.ok(live.dispensers.every(pump => pump.lastPollAt !== null));
  }, { timeout: 6500 });

  const first = await readPage('sort=amount-low&size=8');
  const second = await readPage('sort=amount-low&size=8&page=2');
  assert.deepEqual(first.items.map(row => row.id), ['1', '2', '3', '4', '5', '6', '7', '8']);
  assert.deepEqual(second.items.map(row => row.id), ['9', '10']);
  assert.equal(second.total, 10);
  assert.equal((await readPage('page=999')).page, 2);
  const failed = await readPage('pump=1&upload=failed&release=confirmed&sort=oldest');
  assert.deepEqual(failed.items.map(row => [row.id, row.canRetry]), [['1', true], ['2', false]]);
  assert.equal((await readPage('search=0001002')).items[0].id, '2');
  assert.equal((await api('transactions?size=999')).status, 400);

  const post: RequestInit = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' };
  assert.equal((await api('transactions/1/retry', {
    ...post, headers: { ...post.headers, Origin: 'https://other.test' },
  })).status, 403);
  assert.equal((await api('transactions/2/retry', post)).status, 409);
  assert.equal((await api('transactions/1/retry', post)).status, 202);
  await t.waitFor(() => assert.deepEqual(received, [frozen.get(1)]), { timeout: 3000 });
  await t.waitFor(async () => {
    assert.deepEqual((await readPage('upload=failed')).items.map(row => [row.id, row.canRetry]), [['2', true]]);
  }, { timeout: 3000 });
});
