import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openTestDatabase, readTransactions } from './postgres.js';
import { addresses, availablePort, bench, expectedData, jsonFile, root, save, startFcc,
  startSimulator, stopChild, stopSimulator, until, type Receipt } from './com10-bench.js';
import { Relay } from './com10-relay.js';
import { Station, stationSettings } from './com10-station.js';

interface Nozzle { Address: string; Status: string; LastAcknowledgedId: string | null }
interface Diagnostics {
  serialConnected: boolean; pendingCount: number;
  nozzles: { address: string; status: string; lastSuccessfulPollAt: number }[];
}

export async function com10Acceptance() {
  const settings = stationSettings();
  const station = settings && new Station(settings);
  const ptsId = settings?.id ?? randomBytes(12).toString('hex').toUpperCase();
  const directory = mkdtempSync(join(process.env.FCC_TEST_EVIDENCE_PARENT || tmpdir(), 'fcc-com10-' + (station ? 'station-' : 'loopback-')));
  console.log('COM10 evidence: ' + directory);
  const receipts: Receipt[] = [];
  const events: object[] = [];
  const record = (step: string, detail: object = {}) => {
    events.push({ at: new Date().toISOString(), step, ...detail });
    save(directory, 'observations', events);
  };
  const relay = new Relay(directory, ptsId, station);
  const httpPort = await availablePort();
  let fcc: ReturnType<typeof startFcc> | undefined;
  let simulator: ReturnType<typeof startSimulator> | undefined;
  let stationOffline = false;
  let acquired = false;
  const fixtureDb = await openTestDatabase(process.env.TEST_DATABASE_URL ?? '');

  const diagnostics = async (): Promise<Diagnostics> => {
    const response = await fetch('http://127.0.0.1:' + httpPort + '/diagnostics', { signal: AbortSignal.timeout(1500) });
    assert.equal(response.status, 200);
    return response.json();
  };
  async function polls(status: string, required = addresses) {
    const d = await until('FCC STATUS ' + status + ' for ' + required.join('/'), async () => {
      const d = await diagnostics();
      assert.equal(d.serialConnected, true);
      for (const address of required) {
        const n = d.nozzles.find(n => n.address === address);
        assert.ok(n && n.lastSuccessfulPollAt > 0 && n.status === status);
      }
      return d;
    });
    record('FCC polls', { nozzles: d.nozzles });
  }
  const rows = () => readTransactions(fixtureDb.dataSource);
  async function finish(address: string, kg: string, id: string, amount: number, total: number) {
    const receipt: Receipt = await bench(directory, 'Finish', '-Address', address, '-Volume', kg);
    receipts.push(receipt);
    save(directory, 'receipts', receipts);
    const data = expectedData(receipt);
    assert.deepEqual([receipt.Address, receipt.Transaction.TXN_ID, data.Volume, data.Price, data.Amount, data.TotalVolume],
      [address, id, Number(kg), 321, amount, total]);
  }
  async function released(address: string, id: string) {
    const n = await until('simulator ACK ' + address + '/' + id, async () => {
      const nozzles: Nozzle[] = jsonFile(join(directory, 'state.json')).Nozzles;
      const n = nozzles.find(n => n.Address === address);
      assert.ok(n && n.Status === '01' && n.LastAcknowledgedId === id);
      assert.equal((await rows()).find(r => r.address === address && r.source_id === id)?.release_state, 'confirmed');
      return n;
    });
    record('dispenser released', { address: n.Address, status: n.Status, acknowledgedId: n.LastAcknowledgedId });
  }
  async function delivered(count: number) {
    await until(count + ' delivered transactions', async () => {
      if (relay.error) throw relay.error;
      assert.equal(relay.transactions.size, count);
      assert.equal((await rows()).filter(r => r.delivery_state === 'delivered').length, count);
      assert.equal((await diagnostics()).pendingCount, 0);
    // Recovery and the lost-response retry can each wait for a five-minute sweep.
    }, 630_000);
  }
  async function pendingFacts(count: number) {
    const pending = (await rows()).filter(r => r.delivery_state === 'pending');
    assert.equal(pending.length, count);
    return pending.map(r => ({ id: r.id, sourceId: r.source_id, endLocal: r.end_local, body: r.body }));
  }
  try {
    record('ports free', await bench(directory, 'Probe'));
    acquired = true;
    if (station) {
      await station.preflight();
      record('isolated POS preflight', { historyCount: 0, requestCount: 0 });
    }
    await relay.online();
    assert.notEqual(relay.port, httpPort);
    const env = { ...process.env, STATION_CONFIG: join(root, 'config/station.json'), SERIAL_PORT: 'COM10',
      SERIAL_BAUD: '19200', STATION_TIMEZONE: 'Africa/Dar_es_Salaam', PTS_ID: ptsId,
      PTS_BASE_URL: 'http://127.0.0.1:' + relay.port, DATABASE_URL: fixtureDb.databaseUrl, HTTP_HOST: '127.0.0.1', HTTP_PORT: String(httpPort) };
    simulator = startSimulator(directory);
    const ready = await until('simulator COM11–13', () => {
      const r = jsonFile(join(directory, 'ready.json'));
      assert.equal(r.ProcessId, simulator?.pid);
      assert.equal(r.StateDirectory, directory);
      assert.deepEqual(r.Ports, ['COM11', 'COM12', 'COM13']);
      assert.equal(r.BaudRate, 19200);
      assert.ok(r.InstanceId);
      return r;
    });
    record('simulator owns dispenser ports', ready);
    fcc = startFcc(directory, env);
    await polls('01');
    await until('idle status at receiver', () => assert.deepEqual(relay.statusRosters.at(-1)?.IdleStatus?.Ids, [1, 2, 3]));
    assert.equal(relay.attempts.length, 0);
    for (const address of addresses) await bench(directory, 'Lift', '-Address', address);
    await polls('02');
    await until('filling status at receiver', () => assert.deepEqual(relay.statusRosters.at(-1)?.FillingStatus?.Ids, [1, 2, 3]));
    assert.equal(relay.attempts.length, 0);
    record('idle and fueling status delivered', { fccPid: fcc.pid, port: 'COM10', transactionPosts: 0 });
    await finish('01', '12.64', '1050', 4057, 12.64);
    await finish('02', '2.50', '1050', 803, 2.50);
    await finish('03', '3.75', '1050', 1204, 3.75);
    for (const address of addresses) await released(address, '1050');
    await delivered(3);
    await until('completion reported for every pump', () => {
      for (const pump of [1, 2, 3]) assert.ok(relay.statusRosters.some(s => s.EndOfTransactionStatus?.Ids.includes(pump)));
    });
    if (station) assert.equal((await station.history()).total, 3);
    await relay.offline();
    if (station) { stationOffline = true; await station.power('Offline'); }
    record('receiver offline');
    let count = 0;
    for (const [id, kg, amount, total] of [['1051', '1.00', 321, 13.64], ['1052', '2.00', 642, 15.64]] as const) {
      if (station) await station.assertOffline();
      await bench(directory, 'Lift', '-Address', '01');
      await polls('02', ['01']);
      await finish('01', kg, id, amount, total);
      await released('01', id);
      if (station) await station.assertOffline();
      record('offline release', { id, pending: await pendingFacts(++count), relayPosts: relay.attempts.length });
    }
    assert.equal(relay.attempts.length, 3);
    const pending = await pendingFacts(2);
    const oldPid = fcc.pid;
    await stopChild(fcc);
    fcc = startFcc(directory, env);
    assert.notEqual(fcc.pid, oldPid);
    await polls('01');
    assert.deepEqual(await pendingFacts(2), pending);
    assert.equal((await diagnostics()).pendingCount, 2);
    record('FCC restarted with two pending transactions', { oldPid, newPid: fcc.pid, schema: fixtureDb.schema, pending });
    if (station) {
      await station.power('Online');
      stationOffline = false;
      record('POS waiting request, relay still offline', { requestId: await station.seed() });
    }
    await relay.online();
    await delivered(5);
    assert.equal(relay.attempts.length, 6);
    assert.deepEqual(relay.attempts.slice(3).map(a => a.transaction), [1051, 1051, 1052]);
    const final = await rows();
    assert.equal(final.length, 5);
    for (const r of receipts) {
      const s = r.Transaction;
      const data = expectedData(r);
      const row = final.find(row => row.address === r.Address && row.source_id === s.TXN_ID);
      assert.ok(row);
      assert.deepEqual([JSON.parse(row.body).PtsId, row.end_local, row.pump, Number(row.volume), Number(row.price), Number(row.amount), Number(row.total_volume),
        row.release_state, row.delivery_state], [ptsId, data.DateTime, data.Pump, Number(s.VOL), Number(s.PRICE), Number(s.AMT), Number(s.TOT_VOL),
        'confirmed', 'delivered']);
      assert.deepEqual(JSON.parse(String(row.body)).Packets[0].Data, data);
      const attempts = relay.attempts.filter(a => a.transaction === data.Transaction && a.pump === data.Pump);
      assert.equal(attempts.length, data.Transaction === 1051 ? 2 : 1);
      assert.ok(attempts.every(a => a.body === row.body && a.packetId === row.packet_id));
    }
    const business = station ? await station.verify(receipts) : Array.from(relay.transactions.values(), body => JSON.parse(body));
    save(directory, 'receiver-transactions', business);
    record('five verified transactions', { posts: 6, businessCount: business.length, pendingCount: (await diagnostics()).pendingCount,
      matchedTransactionIds: station?.matchedTransactionIds });
  } finally {
    const stopped = await Promise.allSettled([
      relay.offline(), stopChild(fcc), simulator && stopSimulator(simulator, directory),
      stationOffline && station && station.ensureOnline(),
    ]);
    const errors = stopped.filter(r => r.status === 'rejected').map(r => r.reason);
    if (acquired) {
      try { record('ports released', await bench(directory, 'Probe')); }
      catch (err) { errors.push(err); }
    }
    try { save(directory, 'transactions.snapshot', await rows()); }
    catch (error) { errors.push(error); }
    try { await fixtureDb.close(); }
    catch (error) { errors.push(error); }
    console.log('Retained transactions and receipts: ' + directory);
    if (errors.length) throw new AggregateError(errors, 'COM10 cleanup failed');
  }
}
