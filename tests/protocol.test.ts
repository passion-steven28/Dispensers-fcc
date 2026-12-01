import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { encodeRequest, FrameDecoder, type RequestCommand } from '../src/infrastructure/serial/protocol.js';
import { SerialBus } from '../src/infrastructure/serial/port.js';
import { config, TestPort, wire, type Callback } from './fixtures/serial.js';

const fueling = ':01|STATUS|02|17\r\n';
const completed = ':02|STATUS|03|15\r\n';

test('decodes fueling across a split CRLF', () => {
  const decoder = new FrameDecoder();
  assert.deepEqual(decoder.push(Buffer.from(fueling.slice(0, -1))), []);
  assert.deepEqual(decoder.push(Buffer.from('\n')), [
    { address: '01', command: 'STATUS', data: '02', raw: fueling },
  ]);
});

test('preserves order and exact wire bytes across combined frames', () => {
  assert.deepEqual(new FrameDecoder().push(Buffer.from(fueling + completed)), [
    { address: '01', command: 'STATUS', data: '02', raw: fueling },
    { address: '02', command: 'STATUS', data: '03', raw: completed },
  ]);
});

test('simulator mode accepts split literal endings alongside CRLF and preserves literal text inside data', () => {
  const data = 'AF\\r\\n';
  const transaction = wire('03', 'TXN', data).toString('ascii').replace(/\r\n$/, '\\r\\n');
  const strict = new FrameDecoder();
  assert.deepEqual(strict.push(Buffer.from(transaction)), []);
  assert.deepEqual(strict.push(Buffer.from(fueling)).map(frame => frame.raw), [fueling]);

  for (const remaining of [1, 2, 3]) {
    const decoder = new FrameDecoder(undefined, undefined, true);
    const beforeSplit = fueling + transaction.slice(0, -remaining);
    assert.deepEqual(decoder.push(Buffer.from(beforeSplit)).map(frame => frame.raw), [fueling]);
    const frames = decoder.push(Buffer.from(transaction.slice(-remaining) + completed));
    assert.deepEqual(frames.map(frame => frame.raw), [transaction, completed]);
    assert.equal(frames[0].data, data);
  }
});

test('discards checksum, non-ASCII, malformed and oversized frames and resynchronizes', () => {
  const invalidByte = Buffer.from(fueling);
  invalidByte[1] |= 0x80; // ASCII decoding in Node would silently mask the high bit.
  const discarded: string[] = [];
  const decoder = new FrameDecoder((reason: string) => discarded.push(reason));
  const badFrames = [
    Buffer.from(':01|STATUS|02|6B\r\n'),
    invalidByte,
    Buffer.from(':01|GET_TXN||4a\r\n'),
    Buffer.from(fueling.replace('\r\n', '\n')),
    Buffer.from(':01|TXN|' + 'A'.repeat(32_768)),
  ];
  for (const bad of badFrames) {
    assert.deepEqual(decoder.push(bad), []);
    assert.deepEqual(decoder.push(Buffer.from(fueling)).map(frame => frame.raw), [fueling]);
  }
  assert.equal(discarded.length, badFrames.length);
});

test('a new start delimiter permits recovery from an incomplete frame', () => {
  const decoder = new FrameDecoder();
  assert.deepEqual(decoder.push(Buffer.from(':01|STA' + completed)).map(frame => frame.raw), [completed]);
});

test('encodes all FCC commands with the page 4 XOR and original acknowledgment digits', () => {
  assert.deepEqual(encodeRequest('01', 'STATUS'), Buffer.from(':01|STATUS||15\r\n'));
  assert.deepEqual(encodeRequest('02', 'GET_TXN'), Buffer.from(':02|GET_TXN||49\r\n'));
  assert.deepEqual(encodeRequest('01', 'ACK_TXN', 'TXN_ID=1050'), Buffer.from(':01|ACK_TXN|TXN_ID=1050|7C\r\n'));
  assert.deepEqual(encodeRequest('03', 'ACK_TXN', 'TXN_ID=0001050'), Buffer.from(':03|ACK_TXN|TXN_ID=0001050|4E\r\n'));
});

test('rejects malformed or unsupported requests at the wire boundary', () => {
  for (const address of ['00', '1', '100', '01\n']) {
    assert.throws(() => encodeRequest(address, 'STATUS'));
  }
  for (const data of ['', '1050', 'TXN_ID=+1', 'TXN_ID=1\n', 'TXN_ID=１２']) {
    assert.throws(() => encodeRequest('01', 'ACK_TXN', data));
  }
  assert.throws(() => encodeRequest('01', 'GET_TXN', '00'));
  assert.throws(() => encodeRequest('01', 'SET_PRICE' as RequestCommand));
});

const device = { serialPort: 'fixture', serialBaud: 19200 };

test('uses the configured final-pipe checksum throughout a dispenser exchange', async t => {
  const transaction = 'TXN_ID=1050;DATE=250215;TIME=113045;VOL=12.64;PRICE=321;AMT=4058;TOT_VOL=1538970.98;';
  const exchanges = [
    { address: '11', command: 'STATUS', data: '', request: ':11|STATUS||68\r\n',
      response: ':11|STATUS|01|15\r\n:11|STATUS|03|6B\r\n', replyData: '03' },
    { address: '11', command: 'GET_TXN', data: '', request: ':11|GET_TXN||37\r\n',
      response: ':11|TXN|' + transaction + '|23\\r\\n', replyData: transaction },
    { address: '11', command: 'ACK_TXN', data: 'TXN_ID=1050', request: ':11|ACK_TXN|TXN_ID=1050|01\r\n',
      response: ':11|ACK_OK||6E\r\n', replyData: '' },
    { address: '01', command: 'STATUS', data: '', request: ':01|STATUS||15\r\n',
      response: fueling, replyData: '02' },
  ] as const;
  const port = new TestPort(() => {});
  let index = 0;
  port.write = (bytes, callback) => {
    const { request, response } = exchanges[index++];
    assert.deepEqual(bytes, Buffer.from(request));
    port.emit('data', Buffer.from(response));
    callback();
  };
  const configuredDevice = {
    ...device, serialAcceptLiteralCrlf: true,
    mappings: [...config.mappings, { ...config.mappings[0], address: '11', pump: 11, checksumIncludesFinalPipe: true }],
  };
  const bus = new SerialBus(configuredDevice, { createPort: () => port });
  t.after(() => bus.close());
  const signal = new AbortController().signal;
  for (const { address, command, data, replyData } of exchanges) {
    assert.equal((await bus.exchange(address, command, data, signal)).data, replyData);
  }
});

test('matches before write, skips echoes and unrelated frames, and waits for the hardware drain', async t => {
  let start!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  let drained!: Callback;
  const port = new TestPort((request, p) => {
    const reply = wire('01', 'STATUS', '03');
    p.emit('data', Buffer.concat([Buffer.from(request.raw), wire('02', 'STATUS', '02'), wire('01', 'ACK_OK', ''), reply.subarray(0, 4)]));
    p.emit('data', reply.subarray(4));
  });
  port.drain = cb => { drained = cb; start(); };
  const bus = new SerialBus(device, { createPort: () => port });
  t.after(() => bus.close());
  const signal = new AbortController().signal;
  let settled = false;
  const exchange = bus.exchange('01', 'STATUS', '', signal).then(frame => { settled = true; return frame; });
  await started;
  await assert.rejects(bus.exchange('02', 'STATUS', '', signal), /in progress/);
  assert.equal(settled, false);
  drained();
  assert.equal((await exchange).data, '03');
});

test('discards stale bytes and partial frames after a deadline before matching the next reply', async t => {
  let count = 0;
  let secondWriteAt = 0;
  const port = new TestPort((request, p) => {
    if (++count === 1) p.emit('data', Buffer.from(':01|STATUS|'));
    else {
      secondWriteAt = performance.now();
      p.reply('01', 'STATUS', '02');
    }
  });
  const quietMs = 80;
  const bus = new SerialBus(device, { createPort: () => port, timeoutMs: 250, quietMs });
  t.after(() => bus.close());
  const signal = new AbortController().signal;
  await assert.rejects(bus.exchange('01', 'STATUS', '', signal), /deadline/i);
  const next = bus.exchange('01', 'STATUS', '', signal);
  await nextTurn();
  // The repeated address and verb would otherwise match this obsolete idle reply.
  const staleAt = performance.now();
  port.emit('data', Buffer.concat([Buffer.from('01|14\r\n'), wire('01', 'STATUS', '01')]));
  assert.equal(count, 1);
  assert.equal((await next).data, '02');
  assert.ok(secondWriteAt >= staleAt + quietMs);
});

test('requires an empty ACK_OK and fails on an addressed device ERROR', async t => {
  const port = new TestPort((request, p) => {
    p.reply('01', 'ACK_OK', 'junk');
    p.reply('02', 'ERROR', 'CODE=01;DESC=NO_TXN');
    p.reply('01', 'ERROR', 'CODE=01;DESC=NO_TXN');
  });
  const bus = new SerialBus(device, { createPort: () => port });
  t.after(() => bus.close());
  await assert.rejects(bus.exchange('01', 'ACK_TXN', 'TXN_ID=3', new AbortController().signal), /error code 01 for ACK_TXN/);
});

test('one total deadline also bounds the driver drain and retires the stalled writer', async t => {
  const port = new TestPort((_request, p) => p.reply('01', 'STATUS', '01'));
  let lateDrain: Callback | undefined;
  port.drain = cb => { lateDrain = cb; };
  const bus = new SerialBus(device, { createPort: () => port, timeoutMs: 60 });
  t.after(() => bus.close());
  const signal = new AbortController().signal;
  await assert.rejects(bus.exchange('01', 'STATUS', '', signal), /deadline/i);
  assert.equal(bus.connected, false);
  lateDrain!();
  await assert.rejects(bus.exchange('02', 'STATUS', '', signal), /reconnect/);
});

test('failed opens back off from one second to thirty seconds, then a fresh handle works', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  let opens = 0;
  let available = false;
  const bus = new SerialBus(device, { createPort: () => {
    opens++;
    const port = new TestPort((_request, p) => p.reply('01', 'STATUS', '02'));
    if (!available) port.open = cb => cb(new Error('offline'));
    return port;
  } });
  t.after(() => bus.close());
  const signal = new AbortController().signal;
  for (const wait of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) {
    const before = opens;
    await assert.rejects(bus.exchange('01', 'STATUS', '', signal), /offline/);
    now += wait - 1;
    await assert.rejects(bus.exchange('01', 'STATUS', '', signal), /reconnect/);
    assert.equal(opens, before + 1);
    now++;
  }
  available = true;
  assert.equal((await bus.exchange('01', 'STATUS', '', signal)).data, '02');
  assert.equal(bus.connected, true);
});

test('shutdown waits for a late native open and closes the eventual handle without writing', async () => {
  const port = new TestPort(() => assert.fail('Shutdown allowed a write'));
  let opened!: Callback;
  port.open = cb => { opened = cb; };
  const bus = new SerialBus(device, { createPort: () => port });
  const exchange = bus.exchange('01', 'STATUS', '', new AbortController().signal);
  let stopped = false;
  const closing = bus.close().then(() => { stopped = true; });
  await assert.rejects(exchange, /closed/);
  await nextTurn();
  assert.equal(stopped, false);
  port.isOpen = true;
  opened();
  await closing;
  assert.equal(port.isOpen, false);
  assert.equal(port.writes.length, 0);
});

test('a disconnect between commands requires a fresh status read on the replacement connection', async t => {
  let now = 2000;
  t.mock.method(performance, 'now', () => now);
  const ports: TestPort[] = [];
  const bus = new SerialBus(device, { createPort: () => {
    const port = new TestPort(({ address, command }, p) => p.reply(address, command === 'STATUS' ? 'STATUS' : 'ACK_OK', command === 'STATUS' ? '03' : ''));
    ports.push(port);
    return port;
  } });
  t.after(() => bus.close());
  const signal = new AbortController().signal;
  await bus.exchange('01', 'STATUS', '', signal);
  ports[0].isOpen = false;
  ports[0].emit('close');
  now += 2000;
  await assert.rejects(bus.exchange('01', 'ACK_TXN', 'TXN_ID=3', signal), /STATUS/);
  await bus.exchange('01', 'STATUS', '', signal);
  assert.deepEqual(ports[1].writes.map(f => f.command), ['STATUS']);
});

for (const phase of ['open', 'reply', 'write', 'drain']) {
  test('an overdue ' + phase + ' callback cannot win a race with the deadline timer', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    let drains = 0;
    const port = new TestPort((_request, p) => {
      if (phase === 'reply') return;
      p.reply('01', 'STATUS', '01');
      if (phase === 'write') now = 64;
    });
    port.open = cb => {
      if (phase === 'open') now = 64;
      port.isOpen = true;
      cb();
    };
    port.drain = cb => {
      drains++;
      if (phase === 'drain') now = 64;
      cb();
      if (phase === 'reply') {
        now = 64;
        port.reply('01', 'STATUS', '01');
      }
    };
    const bus = new SerialBus(device, { createPort: () => port, timeoutMs: 15 });
    t.after(() => bus.close());
    await assert.rejects(bus.exchange('01', 'STATUS', '', new AbortController().signal), /deadline/);
    assert.equal(port.writes.length, phase === 'open' ? 0 : 1);
    assert.equal(drains, phase === 'write' || phase === 'open' ? 0 : 1);
  });
}

test('reconnection waits for native close after a stalled drain, and shutdown reports an unclosed handle', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const first = new TestPort((request, port) => port.reply(request.address, 'STATUS', '01'));
  let finishDrain!: Callback;
  let finishClose!: Callback;
  first.drain = cb => { finishDrain = cb; };
  first.close = cb => { finishClose = cb; };
  const second = new TestPort((request, port) => port.reply(request.address, 'STATUS', '02'));
  const ports = [first, second];
  const bus = new SerialBus(device, { createPort: () => ports.shift()!, timeoutMs: 40 });
  t.after(() => bus.close());
  const signal = new AbortController().signal;
  await assert.rejects(bus.exchange('01', 'STATUS', '', signal), /deadline/);
  now += 1100;
  await assert.rejects(bus.exchange('02', 'STATUS', '', signal), /reconnect|clos/i);
  finishDrain();
  await assert.rejects(bus.exchange('03', 'STATUS', '', signal), /reconnect|clos/i);
  assert.equal(ports.length, 1);
  assert.equal(first.isOpen, true);
  assert.equal(second.writes.length, 0);
  first.isOpen = false;
  finishClose();
  assert.equal((await bus.exchange('02', 'STATUS', '', signal)).data, '02');
  let finalClose!: Callback;
  second.close = cb => { finalClose = cb; };
  await assert.rejects(bus.close(), /close deadline/);
  second.isOpen = false;
  finalClose();
  await bus.close();
});

test('quiet time ending after the next exchange deadline prevents a new transmission', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const port = new TestPort(() => {});
  const bus = new SerialBus(device, { createPort: () => port, timeoutMs: 100, quietMs: 15 });
  t.after(() => bus.close());
  const signal = new AbortController().signal;
  await assert.rejects(bus.exchange('01', 'STATUS', '', signal), /deadline/);
  const next = bus.exchange('02', 'STATUS', '', signal);
  await nextTurn();
  now = 125;
  await assert.rejects(next, /deadline/);
  assert.equal(port.writes.length, 1);
});

test('a timed-out native open must finish and close before a replacement can open', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const first = new TestPort(() => assert.fail('Retired port wrote'));
  let opened!: Callback;
  let closed!: Callback;
  first.open = cb => { opened = cb; };
  first.close = cb => { closed = cb; };
  const replacement = new TestPort(({ address }, p) => p.reply(address, 'STATUS', '01'));
  const ports = [first, replacement];
  const bus = new SerialBus(device, { createPort: () => ports.shift()!, timeoutMs: 30 });
  t.after(() => bus.close());
  const signal = new AbortController().signal;
  await assert.rejects(bus.exchange('01', 'STATUS', '', signal), /deadline/);
  now += 1200;
  await assert.rejects(bus.exchange('02', 'STATUS', '', signal), /reconnect/);
  first.isOpen = true;
  opened();
  await assert.rejects(bus.exchange('03', 'STATUS', '', signal), /reconnect/);
  assert.equal(ports.length, 1);
  first.isOpen = false;
  closed();
  assert.equal((await bus.exchange('01', 'STATUS', '', signal)).data, '01');
});
