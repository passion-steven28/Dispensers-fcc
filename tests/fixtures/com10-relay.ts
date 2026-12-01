import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { close, listen, save } from './com10-bench.js';
import type { Station } from './com10-station.js';

interface Attempt {
  method: string; path: string; type: string; pump: number; transaction: number; packetId: number;
  body: string; sha256: string; outcome: string; at: string;
}

export class Relay {
  readonly attempts: Attempt[] = [];
  readonly transactions = new Map<string, string>();
  readonly statusRosters: Record<string, { Ids: number[] }>[] = [];
  private server = createServer((req, res) => {
    void this.handle(req, res).catch(err => {
      this.error = err;
      res.destroy();
    }).finally(() => save(this.dir, 'http-attempts', this.attempts));
  });
  error?: unknown;
  port = 0;
  constructor(private dir: string, private ptsId: string, private station?: Station) {}
  async online() { this.port = await listen(this.server, this.port); }
  offline() { return close(this.server); }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const body = bytes.toString('utf8');
    assert.ok(Buffer.from(body).equals(bytes));
    assert.equal(req.method, 'POST');
    assert.ok(req.headers.authorization === undefined, 'FCC uploads must omit the Authorization header');
    const env = JSON.parse(body);
    assert.equal(env.Protocol, 'jsonPTS');
    assert.equal(env.PtsId, this.ptsId);
    assert.equal(env.Packets.length, 1);
    const { Id, Type, Data } = env.Packets[0];
    if (req.url === '/api/v1/pump_status') {
      assert.equal(Type, 'UploadStatus');
      const groups = Object.values(Data.Pumps) as { Ids: number[] }[];
      assert.deepEqual(groups.flatMap(group => group.Ids).sort(), [1, 2, 3]);
      const reply = await this.acknowledgment(req.url, body, Id, Type);
      this.statusRosters.push(Data.Pumps);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(reply);
      return;
    }
    assert.equal(req.url, '/api/v1/transactions');
    assert.equal(Type, 'UploadPumpTransaction');
    const attempt = { method: req.method, path: req.url, type: Type, pump: Data.Pump, transaction: Data.Transaction,
      packetId: Id, body, sha256: createHash('sha256').update(bytes).digest('hex'), outcome: 'received', at: new Date().toISOString() };
    this.attempts.push(attempt);
    save(this.dir, 'http-attempts', this.attempts);
    const key = JSON.stringify([env.PtsId, Data.Pump, Data.Transaction, Data.DateTime]);
    const previous = this.transactions.get(key);
    if (previous !== undefined) assert.equal(body, previous, 'Lost-response retry changed the original bytes');
    if (Data.Transaction === 1052) {
      assert.deepEqual(this.attempts.filter(a => a.transaction === 1051).map(a => a.outcome), ['committed-reply-dropped', 'acknowledged']);
      if (this.station) assert.equal(this.station.matchedTransactionIds.length, 2);
    }
    const reply = await this.acknowledgment(req.url, body, Id, Type);
    if (this.station && Data.Transaction === 1051) await this.station.observeMatch();
    this.transactions.set(key, body);
    if (Data.Transaction === 1051 && !previous) {
      attempt.outcome = 'committed-reply-dropped';
      res.destroy();
    } else {
      attempt.outcome = 'acknowledged';
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(reply);
    }
  }

  private async acknowledgment(path: string, body: string, Id: number, Type: string) {
    if (!this.station) return JSON.stringify({ Protocol: 'jsonPTS', Packets: [{ Id, Type, Message: 'OK' }] });
    const upstream = await fetch(this.station.settings.url + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      redirect: 'error', signal: AbortSignal.timeout(4000),
    });
    assert.equal(upstream.status, 200);
    const reply = await upstream.text();
    const ack = JSON.parse(reply);
    assert.equal(ack.Protocol, 'jsonPTS');
    assert.deepEqual([ack.Packets[0].Id, ack.Packets[0].Type, ack.Packets[0].Message], [Id, Type, 'OK']);
    return reply;
  }
}
