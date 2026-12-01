import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { LiveStatusPublisher } from '../src/application/publish-pump-status.js';
import { createPtsClient, type DeliveryResult } from '../src/infrastructure/pts/client.js';
import { PollState } from '../src/application/poll-dispensers.js';
import { config } from './fixtures/serial.js';
import { Relay } from './fixtures/com10-relay.js';

const settings = { ...config, stationTimezone: 'Africa/Dar_es_Salaam' };
const delivered = { status: 'delivered' } as const;

test('station bench accepts a live snapshot without adding it to the transaction audit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fcc-status-relay-'));
  const relay = new Relay(dir, config.ptsId);
  try {
    await relay.online();
    const send = createPtsClient({ ptsBaseUrl: 'http://127.0.0.1:' + relay.port }, 'UploadStatus');
    const body = { Protocol: 'jsonPTS', PtsId: config.ptsId, Packets: [{ Id: 1, Type: 'UploadStatus',
      Data: { Pumps: { IdleStatus: { Ids: [1, 2, 3] } } } }] };
    assert.deepEqual(await send(JSON.stringify(body), new AbortController().signal), delivered);
    assert.equal(relay.error, undefined);
    assert.equal(relay.attempts.length, 0);
    assert.equal(relay.transactions.size, 0);
  } finally {
    await relay.offline();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('waits for the roster, debounces silence per address, and publishes recovery to the same state', async t => {
  const live = new LiveStatusPublisher(settings);
  const state = new PollState(config.mappings, undefined, rows => live.update(rows));
  const stop = new AbortController();
  const bodies: string[] = [];
  const running = live.run(async body => { bodies.push(body); return delivered; }, stop.signal);
  t.after(async () => { stop.abort(); await running; });
  state.recordStatus('01', '01');
  state.recordStatus('02', '03');
  state.recordMissedStatus('03');
  state.recordMissedStatus('03');
  await setImmediate();
  assert.equal(bodies.length, 0);
  state.recordMissedStatus('03');
  await setImmediate();
  const pumps = (i: number) => JSON.parse(bodies[i]).Packets[0].Data.Pumps;
  assert.deepEqual(pumps(0), { IdleStatus: { Ids: [1] }, EndOfTransactionStatus: { Ids: [2], Nozzles: [1] }, OfflineStatus: { Ids: [3] } });
  for (let i = 0; i < 3; i++) {
    state.recordStatus('02', '03');
    state.recordError('02', 'GET_TXN failed');
  }
  state.recordMissedStatus('01');
  state.recordMissedStatus('01');
  await setImmediate();
  assert.equal(bodies.length, 1);
  state.recordMissedStatus('01');
  state.recordStatus('03', '02');
  state.recordStatus('01', '01');
  await setImmediate();
  assert.deepEqual(pumps(1).OfflineStatus, { Ids: [1, 3] });
  assert.deepEqual(pumps(2).FillingStatus, { Ids: [3], Nozzles: [1] });
  assert.deepEqual(pumps(3).IdleStatus, { Ids: [1] });
  assert.equal(pumps(3).OfflineStatus, undefined);
});

test('serializes brief transitions, drops failed history, and sends the current state on the next heartbeat', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const live = new LiveStatusPublisher(settings);
  const state = new PollState(config.mappings, undefined, rows => live.update(rows));
  const stop = new AbortController();
  const bodies: string[] = [];
  let finish!: (result: DeliveryResult) => void;
  const running = live.run(async body => {
    bodies.push(body);
    return new Promise<DeliveryResult>(resolve => { finish = resolve; });
  }, stop.signal);
  t.after(async () => { stop.abort(); finish?.(delivered); await running; });
  for (const m of config.mappings) state.recordStatus(m.address, '01');
  await setImmediate();
  state.recordStatus('01', '02');
  state.recordStatus('01', '03');
  state.recordStatus('01', '01');
  assert.equal(bodies.length, 1);
  for (const group of ['FillingStatus', 'EndOfTransactionStatus', 'IdleStatus']) {
    finish(delivered);
    await setImmediate();
    assert.ok(JSON.parse(bodies.at(-1)!).Packets[0].Data.Pumps[group].Ids.includes(1));
  }
  state.recordStatus('02', '02');
  finish({ status: 'retryable', reason: 'PTS connection failed' });
  await setImmediate();
  state.recordStatus('02', '03');
  state.recordStatus('02', '01');
  const before = bodies.length;
  t.mock.timers.tick(5000);
  await setImmediate();
  assert.equal(bodies.length, before + 1);
  assert.deepEqual(JSON.parse(bodies.at(-1)!).Packets[0].Data.Pumps, { IdleStatus: { Ids: [1, 2, 3] } });
  finish(delivered);
  await setImmediate();
  assert.equal(bodies.length, before + 1);
  assert.equal(live.lastUpload?.status, 'delivered');
});

test('slow successful uploads discard expired entries while preserving a recent completion before idle', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const live = new LiveStatusPublisher(settings);
  const state = new PollState(config.mappings, undefined, rows => live.update(rows));
  const stop = new AbortController();
  const bodies: string[] = [];
  let acknowledge!: () => void;
  const running = live.run(async body => {
    bodies.push(body);
    await new Promise<void>(resolve => { acknowledge = resolve; });
    return delivered;
  }, stop.signal);
  t.after(async () => { stop.abort(); acknowledge?.(); await running; });
  for (const m of config.mappings) state.recordStatus(m.address, '01');
  await setImmediate();
  now = 500;
  state.recordStatus('01', '02');
  now = 1000;
  state.recordStatus('02', '02');
  now = 4000;
  acknowledge();
  await setImmediate();
  now = 6000;
  state.recordStatus('01', '03');
  now = 7500;
  state.recordStatus('01', '01');
  now = 8000;
  acknowledge();
  await setImmediate();
  const pumps = () => JSON.parse(bodies.at(-1)!).Packets[0].Data.Pumps;
  assert.deepEqual(pumps().EndOfTransactionStatus?.Ids, [1]);
  acknowledge();
  await setImmediate();
  assert.deepEqual(pumps().IdleStatus.Ids, [1, 3]);
});
