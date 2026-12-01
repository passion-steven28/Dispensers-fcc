import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { expectedData, receiverControl, until, type Receipt } from './com10-bench.js';

interface TransactionDetail {
  transactionId: number; controllerId: string; pumpId: number; nozzleId: number; ptsTransaction: number;
  originalEndTime: string; volume: number; price: number; amount: number;
  sourceConflict: boolean; matchStatus: string; customerRequestId: string | null;
  receipt: { mode: string }; print: { status: string };
}
interface History { total: number; transactions: TransactionDetail[] }

export function stationSettings() {
  const keys = ['URL', 'ID', 'CONTROL'].map(key => 'FCC_TEST_PTS_' + key).concat('FCC_TEST_POS_API_KEY');
  if (!keys.some(key => process.env[key] !== undefined)) return;
  const [url, id, control, apiKey] = keys.map(key => {
    const value = process.env[key];
    assert.ok(value, 'Set the complete isolated station configuration, including ' + key);
    return value;
  });
  const target = new URL(url);
  assert.ok(target.protocol === 'http:' && target.hostname === '127.0.0.1' && target.port && target.origin === url,
    'Supply the isolated loopback receiver origin');
  assert.ok(/^[a-f0-9]{1,24}$/i.test(id));
  assert.ok(isAbsolute(control) && control.toLowerCase().endsWith('.ps1') && existsSync(control));
  return { url, id: id.toUpperCase(), control, apiKey };
}

export class Station {
  requestId?: string;
  matchedTransactionIds: number[] = [];
  constructor(readonly settings: NonNullable<ReturnType<typeof stationSettings>>) {}

  private async query<T>(route: string, init: RequestInit = {}): Promise<T> {
    const resp = await fetch(this.settings.url + route, {
      ...init, redirect: 'error', signal: AbortSignal.timeout(3000),
      headers: { Authorization: 'Bearer ' + this.settings.apiKey, ...init.headers },
    });
    assert.ok(resp.ok, 'Isolated POS ' + route.split('?')[0] + ' HTTP ' + resp.status);
    return resp.json() as Promise<T>;
  }

  history() { return this.query<History>('/api/v1/pos/transactions?controllerId=' + this.settings.id); }
  private detail(id: number) { return this.query<TransactionDetail>('/api/v1/pos/transactions/' + id); }

  async preflight() {
    const setup = await this.query<{ timezone: string; controllers: { controllerId: string; pumps: unknown[] }[] }>('/api/v1/pos/bootstrap');
    assert.equal(setup.timezone, 'Africa/Dar_es_Salaam');
    assert.deepEqual(setup.controllers.find(x => x.controllerId === this.settings.id)?.pumps, [1, 2, 3].map(pumpId =>
      ({ pumpId, nozzles: [{ nozzleId: 1, fuelGradeId: 1, fuelGradeName: 'CNG' }] })));
    const history = await this.history();
    assert.equal(history.total, 0, 'Test controller must have empty transaction history');
    assert.equal(history.transactions.length, 0);
    const requests = await this.query<{ total: number }>('/api/v1/customer-requests?controllerId=' + this.settings.id);
    assert.equal(requests.total, 0, 'Test controller must have empty customer request history');
  }

  async power(action: 'Online' | 'Offline') {
    await receiverControl(this.settings.control, action);
    if (action === 'Offline') await this.assertOffline();
    else await this.history();
  }

  async ensureOnline() {
    try { await this.history(); }
    catch {
      await this.assertOffline();
      await this.power('Online');
    }
  }

  async assertOffline() {
    // A live server returning 401, 5xx, or a timeout does not establish an outage.
    await assert.rejects(fetch(this.settings.url, { signal: AbortSignal.timeout(1500) }),
      (err: Error & { cause?: NodeJS.ErrnoException }) => err.cause?.code === 'ECONNREFUSED');
  }

  async seed() {
    const created = await this.query<{ requestId: string; status: string }>('/api/v1/customer-requests', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ controllerId: this.settings.id, pumpId: 1, nozzleId: 1, customer: { name: 'COM10 acceptance' } }),
    });
    assert.equal(created.status, 'waiting');
    assert.match(created.requestId, /^[a-f0-9-]{36}$/i);
    this.requestId = created.requestId;
    return created.requestId;
  }

  async observeMatch() {
    const id = await until('POS matching before the next pump 1 transaction', async () => {
      const history = await this.history();
      assert.equal(history.total, 4);
      const matches = history.transactions.filter(t => t.pumpId === 1 && t.ptsTransaction === 1051);
      assert.equal(matches.length, 1);
      const transaction = await this.detail(matches[0].transactionId);
      assert.equal(transaction.matchStatus, 'matched');
      assert.equal(transaction.customerRequestId, this.requestId);
      assert.equal(transaction.sourceConflict, false);
      return transaction.transactionId;
    }, 3500);
    this.matchedTransactionIds.push(id);
    assert.equal(id, this.matchedTransactionIds[0], 'POS business ID changed on replay');
  }

  async verify(receipts: Receipt[]) {
    const { transactions, total } = await this.history();
    assert.equal(total, receipts.length);
    assert.equal(new Set(transactions.map(t => t.transactionId)).size, total);
    const verified = [];
    for (const r of receipts) {
      const data = expectedData(r);
      const found = transactions.filter(t => t.pumpId === data.Pump && t.ptsTransaction === data.Transaction);
      assert.equal(found.length, 1);
      const s = await this.detail(found[0].transactionId);
      assert.deepEqual([s.controllerId, s.pumpId, s.nozzleId, s.ptsTransaction, s.originalEndTime, s.volume, s.price, s.amount, s.sourceConflict],
        [this.settings.id, data.Pump, 1, data.Transaction, data.DateTime, data.Volume, data.Price, data.Amount, false]);
      assert.equal(s.receipt.mode, 'simulated');
      assert.equal(s.matchStatus, data.Transaction === 1051 ? 'matched' : 'walk_in');
      assert.equal(s.customerRequestId, data.Transaction === 1051 ? this.requestId : null);
      verified.push({ transactionId: s.transactionId, controllerId: s.controllerId, pumpId: s.pumpId, nozzleId: s.nozzleId,
        ptsTransaction: s.ptsTransaction, originalEndTime: s.originalEndTime, volume: s.volume, price: s.price,
        amount: s.amount, sourceConflict: s.sourceConflict, matchStatus: s.matchStatus, customerRequestId: s.customerRequestId,
        receiptMode: s.receipt.mode, printStatus: s.print.status });
    }
    return verified;
  }
}
