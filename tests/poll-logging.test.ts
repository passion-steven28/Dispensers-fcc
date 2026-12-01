import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pino } from 'pino';
import { pollOnce, PollState } from '../src/serial/poller.js';
import { SerialBus } from '../src/serial/port.js';
import { openLedger } from '../src/storage/database.js';
import { SalesStore } from '../src/storage/sales-store.js';
import { config, saleData, TestPort, wire } from './fixtures/serial.js';

function recordEvents() {
  const events: Record<string, unknown>[] = [];
  const logger = pino({ level: 'debug' }, { write: line => { events.push(JSON.parse(line)); } });
  return { logger, events };
}

test('serial status and poll faults log once per transition without exposing external error text', () => {
  const { logger, events } = recordEvents();
  const state = new PollState(config.mappings, logger);
  state.recordStatus('01', '01');
  state.recordStatus('01', '01');
  state.recordError('01', '01 STATUS deadline exceeded');
  state.recordError('01', '01 STATUS deadline exceeded');
  state.recordError('02', 'unexpected driver error with private contents');
  state.recordStatus('01', '02');
  state.recordError('01', null);
  state.recordError('01', null);

  assert.deepEqual(events.map(({ event, address }) => [event, address]), [
    ['pump_status', '01'], ['poll_failed', '01'], ['poll_failed', '02'], ['pump_status', '01'], ['poll_recovered', '01'],
  ]);
  assert.equal(events[1].reason, 'Serial reply timed out');
  assert.equal(events[3].state, 'fueling');
  assert.doesNotMatch(JSON.stringify(events), /private contents/);
});

test('each lost serial connection logs once even when driver errors and close events overlap', async t => {
  for (const failure of ['error', 'end', 'close', 'write', 'drain', 'open', 'normal stop']) {
    await t.test(failure, async () => {
      const { logger, events } = recordEvents();
      const port = new TestPort(({ address }, device) => device.reply(address, 'STATUS', '01'));
      const bus = new SerialBus({ serialPort: 'fixture', serialBaud: 9600 }, { createPort: () => port, logger });
      const poll = () => bus.exchange('01', 'STATUS', '', new AbortController().signal);
      const error = new Error('private driver detail');
      try {
        if (failure === 'open') {
          port.open = cb => cb(error);
          await assert.rejects(poll(), error);
        } else {
          await poll();
          if (failure === 'error') port.emit('error', error);
          if (failure === 'end') port.emit('end');
          if (failure === 'close') port.close(() => {});
          if (failure === 'write' || failure === 'drain') {
            if (failure === 'write') port.write = (_bytes, cb) => cb(error);
            else port.drain = cb => cb(error);
            await assert.rejects(poll(), error);
          }
        }
      } finally {
        await bus.close();
      }
      // A native close can arrive after the handle has already been retired or released.
      port.emit('close');
      const warnings = events.filter(row => row.event === 'serial_disconnected');
      assert.equal(warnings.length, failure === 'open' || failure === 'normal stop' ? 0 : 1);
      assert.doesNotMatch(JSON.stringify(events), /private driver detail/);
    });
  }
});

test('debug traces distinguish the FCC request, echoed bytes, another pump and the matching reply', async t => {
  const { logger, events } = recordEvents();
  const reply = wire('01', 'STATUS', '01');
  const port = new TestPort((request, device) => {
    device.emit('data', Buffer.concat([Buffer.from(request.raw), wire('02', 'STATUS', '02'), reply.subarray(0, 7)]));
    device.emit('data', reply.subarray(7));
  });
  const bus = new SerialBus({ serialPort: 'fixture', serialBaud: 9600 }, { createPort: () => port, logger });
  t.after(() => bus.close());
  await bus.exchange('01', 'STATUS', '', new AbortController().signal);

  const exchange = events.filter(row => ['serial_request', 'serial_ignored', 'serial_reply'].includes(String(row.event)));
  assert.deepEqual(exchange.map(row => [row.event, row.direction]), [
    ['serial_request', 'TX'], ['serial_ignored', 'RX'], ['serial_ignored', 'RX'], ['serial_reply', 'RX'],
  ]);
  const [sent, echo, other, received] = exchange;
  assert.equal(sent.wire, ':01|STATUS||15\\r\\n');
  assert.equal(received.wire, ':01|STATUS|01|14\\r\\n');
  assert.match(String(sent.msg), /FCC.*pump 01.*fixture/);
  assert.match(String(received.msg), /pump 01.*FCC.*fixture.*idle/i);
  for (const row of [sent, received]) {
    assert.ok(String(row.msg).includes(String(row.wire)));
    assert.doesNotMatch(String(row.msg), /[\r\n]/);
    assert.equal(row.port, 'fixture');
  }
  assert.match(String(echo.msg), /echo/i);
  assert.match(String(other.msg), /02/);
  const beforeLateReply = events.length;
  port.reply('01', 'STATUS', '01');
  port.reply('01', 'STATUS', '02');
  const late = events.slice(beforeLateReply);
  assert.equal(late.length, 1);
  assert.equal(late[0].event, 'serial_ignored');
  assert.match(String(late[0].msg), /no request pending/i);
  assert.equal(late[0].address, undefined);
});

test('a timeout distinguishes silence from a partial frame and foreign data, and resets for the next request', async t => {
  const { logger, events } = recordEvents();
  const samples = [
    Buffer.from(':01|STATUS|'),
    Buffer.from('<ServiceRequest Password="private-xml-value"/>'),
    Buffer.from(':01|STATUS|01|00\r\n'.repeat(100)),
    Buffer.alloc(0),
  ];
  let next = 0;
  const port = new TestPort((_request, device) => {
    const bytes = samples[next++];
    if (bytes.length) device.emit('data', bytes);
  });
  const bus = new SerialBus({ serialPort: 'fixture', serialBaud: 9600 }, {
    createPort: () => port, logger, timeoutMs: 100, quietMs: 0,
  });
  t.after(() => bus.close());
  for (const sample of samples) {
    await assert.rejects(bus.exchange('01', 'STATUS', '', new AbortController().signal), /deadline/);
    const timeouts = events.filter(row => row.event === 'serial_timeout');
    assert.equal(timeouts.length, next);
    const timeout = timeouts.at(-1)!;
    assert.equal(timeout.receivedBytes, sample.length);
    assert.match(String(timeout.msg), sample.length ? /no matching reply/i : /no bytes received/i);
  }
  assert.equal(events.filter(row => row.event === 'serial_reply').length, 0);
  const ignored = events.filter(row => row.event === 'serial_ignored');
  assert.match(JSON.stringify(events), /checksum/i);
  assert.ok(ignored.length < 100, 'A burst of bad frames should produce a bounded number of log entries');
  assert.doesNotMatch(JSON.stringify(events), /private-xml-value/);
});

test('diagnoses the literal Docklight terminator, then a bad checksum, before accepting a corrected idle reply', async t => {
  const { logger, events } = recordEvents();
  let response = Buffer.from(':02|STATUS|01|6B\\r\\n', 'ascii');
  const port = new TestPort((_request, device) => {
    // Serial reads can split even between the two characters of a typed escape.
    device.emit('data', response.subarray(0, 17));
    device.emit('data', response.subarray(17));
  });
  const bus = new SerialBus({ serialPort: 'fixture', serialBaud: 9600 }, {
    createPort: () => port, logger, timeoutMs: 100, quietMs: 0,
  });
  t.after(() => bus.close());
  const poll = () => bus.exchange('02', 'STATUS', '', new AbortController().signal);

  await assert.rejects(poll(), /deadline/);
  const literal = events.find(row => row.event === 'serial_ignored');
  assert.equal(literal?.bytes, 20);
  assert.match(String(literal?.msg), /:02\|STATUS\|01\|6B/);
  assert.match(String(literal?.msg), /5C 72 5C 6E/i);
  assert.match(String(literal?.msg), /0D 0A/i);
  assert.match(String(literal?.reason), /checksum mismatch.*received 6B.*expected 17/i);
  assert.doesNotMatch(String(literal?.msg), /[\r\n]/);
  assert.equal(events.some(row => row.event === 'serial_reply'), false);

  events.length = 0;
  response = Buffer.from(':02|STATUS|01|6B\r\n', 'ascii');
  await assert.rejects(poll(), /deadline/);
  const checksum = events.find(row => row.event === 'serial_ignored');
  assert.equal(checksum?.bytes, 18);
  assert.match(String(checksum?.msg), /checksum/i);
  assert.match(String(checksum?.msg), /\b6B\b/i);
  assert.match(String(checksum?.msg), /\b17\b/);
  assert.equal(events.some(row => row.event === 'serial_reply'), false);

  response = Buffer.from(':02|STATUS|01|17\r\n', 'ascii');
  assert.equal((await poll()).data, '01');
  const replies = events.filter(row => row.event === 'serial_reply');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].wire, ':02|STATUS|01|17\\r\\n');
  assert.match(String(replies[0].msg), /idle/);
});

test('pump 03 simulator mode requires a valid STATUS before GET_TXN and a valid TXN before ACK', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'fcc-literal-ending-'));
  const db = openLedger(join(directory, 'ledger.sqlite'), config.ptsId);
  const store = new SalesStore(db);
  const { logger, events } = recordEvents();
  let status = ':03|STATUS|03|6B\\r\\n';
  let transaction = ':03|TXN|' + saleData + '|CHK\\r\\n';
  const port = new TestPort(({ address, command }, device) => {
    if (command === 'STATUS') device.emit('data', Buffer.from(status));
    if (command === 'GET_TXN') device.emit('data', Buffer.from(transaction));
    if (command === 'ACK_TXN') device.reply(address, 'ACK_OK', '');
  });
  const bus = new SerialBus({ serialPort: 'fixture', serialBaud: 9600, serialAcceptLiteralCrlf: true }, {
    createPort: () => port, logger, timeoutMs: 100, quietMs: 0,
  });
  t.after(async () => {
    await bus.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const poll = () => pollOnce('03', bus, store, config, new AbortController().signal);
  const requests = () => port.writes.map(frame => frame.command);

  await assert.rejects(poll(), /checksum mismatch.*received 6B.*expected 14/i);
  assert.deepEqual(requests(), ['STATUS']);
  const invalid = events.find(row => row.event === 'serial_ignored');
  assert.doesNotMatch(String(invalid?.reason), /send CR LF bytes/i);

  port.writes.length = 0;
  status = ':03|STATUS|03|14\\r\\n';
  await assert.rejects(poll(), /deadline/);
  assert.deepEqual(requests(), ['STATUS', 'GET_TXN']);
  assert.equal(port.writes[1].raw, ':03|GET_TXN||48\r\n');
  const ready = events.find(row => row.event === 'serial_reply' && row.reply === 'STATUS');
  assert.equal(ready?.bytes, 20);
  assert.equal(ready?.wire, ':03|STATUS|03|14\\\\r\\\\n');
  assert.equal(db.prepare('SELECT count(*) AS n FROM transactions').get()?.n, 0);

  port.writes.length = 0;
  transaction = wire('03', 'TXN', saleData).toString('ascii').replace(/\r\n$/, '\\r\\n');
  await poll();
  assert.deepEqual(requests(), ['STATUS', 'GET_TXN', 'ACK_TXN']);
  assert.equal(db.prepare('SELECT release_state FROM transactions').get()?.release_state, 'confirmed');
});

test('logs one committed capture across replays, the successful release and safe sale fields on the wire', async () => {
  const { logger, events } = recordEvents();
  const directory = mkdtempSync(join(tmpdir(), 'fcc-poll-log-'));
  const db = openLedger(join(directory, 'ledger.sqlite'), config.ptsId);
  const store = new SalesStore(db);
  const state = new PollState(config.mappings, logger);
  const signal = new AbortController().signal;
  let acceptAck = false;
  const port = new TestPort(({ address, command }, device) => {
    if (command === 'STATUS') device.reply(address, 'STATUS', '03');
    if (command === 'GET_TXN') device.reply(address, 'TXN', saleData + 'EXTRA=private-receipt-field;');
    if (command === 'ACK_TXN') {
      if (acceptAck) device.reply(address, 'ACK_OK', '');
      else device.reply(address, 'ERROR', 'CODE=01;DESC=private-device-error');
    }
  });
  const bus = new SerialBus({ serialPort: 'fixture', serialBaud: 9600 }, { createPort: () => port, logger });
  try {
    db.exec("CREATE TRIGGER fail_capture BEFORE INSERT ON transactions BEGIN SELECT RAISE(ABORT, 'failed commit'); END");
    await assert.rejects(pollOnce('01', bus, store, config, signal, state), /failed commit/);
    assert.ok(!events.some(row => row.event === 'sale_captured' || row.event === 'sale_acknowledged'));
    db.exec('DROP TRIGGER fail_capture');
    await assert.rejects(pollOnce('01', bus, store, config, signal, state), /error code 01/);
    assert.ok(!events.some(row => row.event === 'sale_acknowledged'));

    acceptAck = true;
    await pollOnce('01', bus, store, config, signal, state);
    const captures = events.filter(row => row.event === 'sale_captured');
    assert.equal(captures.length, 1);
    assert.equal(captures[0].sourceId, '0001050');
    assert.deepEqual(events.filter(row => row.event === 'sale_acknowledged').map(row => row.saleId), [captures[0].saleId]);
    const lastExchanges = events.filter(row => row.event === 'serial_request' || row.event === 'serial_reply').slice(-6);
    assert.deepEqual(lastExchanges.map(row => row.reply ?? row.command), ['STATUS', 'STATUS', 'GET_TXN', 'TXN', 'ACK_TXN', 'ACK_OK']);
    assert.ok(lastExchanges.every(row => row.level === 20));
    const [, , , transaction, ack] = lastExchanges;
    assert.match(String(transaction.wire), /VOL=12\.64;/);
    assert.match(String(ack.wire), /\|ACK_TXN\|TXN_ID=0001050\|/);
    const error = events.find(row => row.event === 'serial_reply' && row.reply === 'ERROR');
    assert.match(String(error?.wire), /CODE=01/);
    assert.doesNotMatch(JSON.stringify(events), /private-receipt-field|private-device-error/);
  } finally {
    await bus.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
