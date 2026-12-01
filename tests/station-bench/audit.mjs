import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const json = path => JSON.parse(readFileSync(path, 'utf8'));

export async function auditStation(settings, secret, origin, dir, evidence) {
  const { createConnection } = createRequire(join(settings.api, 'package.json'))('mysql2/promise');
  const db = await createConnection({ host: '127.0.0.1', port: settings.port, user: settings.user,
    password: secret.dbPassword, database: settings.database });
  let uploads;
  try {
    const [rows] = await db.execute("SELECT id,packet_id,data_json FROM pts_uploads WHERE pts_id=? AND type='UploadPumpTransaction' ORDER BY id",
      [settings.controllerId]);
    uploads = rows.map(({ id, packet_id, data_json }) =>
      ({ id, packetId: packet_id, data: typeof data_json === 'string' ? JSON.parse(data_json) : data_json }));
  } finally { await db.end(); }
  const receivedPosts = readFileSync(join(dir, 'received.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const pos = async path => {
    const resp = await fetch(origin + '/api/v1/pos/transactions' + path, {
      headers: { Authorization: 'Bearer ' + secret.posKey }, redirect: 'error', signal: AbortSignal.timeout(3000),
    });
    assert.equal(resp.status, 200);
    return resp.json();
  };
  const list = await pos('?controllerId=' + settings.controllerId);
  const transactions = await Promise.all(list.transactions.map(async row => {
    const { transactionId, controllerId, pumpId, nozzleId, ptsTransaction, originalEndTime, volume, price, amount,
      sourceConflict, matchStatus, customerRequestId, receipt, print } = await pos('/' + row.transactionId);
    return { transactionId, controllerId, pumpId, nozzleId, ptsTransaction, originalEndTime, volume, price, amount,
      sourceConflict, matchStatus, customerRequestId, receiptMode: receipt.mode, printStatus: print.status };
  }));
  const audit = { controller: settings.controllerId, auditedAt: new Date().toISOString(), postCount: receivedPosts.length,
    uploadCount: uploads.length, businessCount: list.total, receivedPosts, uploads, transactions };
  const output = join(evidence, 'station-audit.json');
  writeFileSync(output, JSON.stringify(audit, null, 2));
  assert.deepEqual([audit.postCount, audit.uploadCount, audit.businessCount], [6, 5, 5]);
  assert.equal(new Set(transactions.map(row => row.transactionId)).size, 5);
  const attempts = json(join(evidence, 'http-attempts.json'));
  assert.deepEqual(receivedPosts.map(p => p.packetId), attempts.map(a => a.packetId));
  const receipts = json(join(evidence, 'receipts.json'));
  const ledger = new DatabaseSync(join(evidence, 'ledger.snapshot.sqlite'), { readOnly: true });
  try {
    assert.equal(ledger.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    const local = ledger.prepare('SELECT * FROM transactions ORDER BY id').all();
    assert.equal(local.length, receipts.length);
    assert.equal(local.length, 5);
    for (const row of local) {
      const s = receipts.find(r => r.Address === row.address && r.Sale.TXN_ID === row.source_id_raw).Sale;
      const end = s.DATE.replace(/^(..)(..)(..)$/, '20$1-$2-$3') + 'T' + s.TIME.replace(/^(..)(..)(..)$/, '$1:$2:$3');
      const data = { Pump: Number(row.address), Nozzle: 1, Transaction: Number(s.TXN_ID), DateTime: end,
        FuelGradeId: 1, FuelGradeName: 'CNG', Volume: Number(s.VOL), Price: Number(s.PRICE),
        Amount: Number(s.AMT), TotalVolume: Number(s.TOT_VOL) };
      assert.equal(row.pts_id, settings.controllerId);
      assert.deepEqual([row.release_state, row.delivery_state], ['confirmed', 'delivered']);
      assert.deepEqual(JSON.parse(row.body).Packets[0].Data, data);
      const raw = uploads.find(u => u.packetId === row.packet_id);
      assert.ok(raw, 'Missing raw upload for packet ' + row.packet_id);
      for (const [key, value] of Object.entries(data)) assert.equal(raw.data[key], value, 'Stored upload ' + raw.id + ' ' + key);
      const business = transactions.find(t => t.pumpId === data.Pump && t.ptsTransaction === data.Transaction);
      assert.ok(business);
      assert.deepEqual([business.controllerId, business.nozzleId, business.originalEndTime, business.volume,
        business.price, business.amount, business.sourceConflict, business.receiptMode],
      [settings.controllerId, 1, end, data.Volume, data.Price, data.Amount, false, 'simulated']);
      assert.equal(business.matchStatus, data.Transaction === 1051 ? 'matched' : 'walk_in');
    }
  } finally { ledger.close(); }
  console.log('Verified six receiver POSTs, five raw MySQL uploads and five POS sales: ' + output);
}
