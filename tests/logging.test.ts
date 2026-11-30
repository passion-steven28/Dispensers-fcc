import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createFccLogging } from '../src/logging.js';

test('pretty console and rotating JSON file share levels, timestamps and credential redaction', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'fcc-logging-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => lines.push(line));
  const output = await createFccLogging({ LOG_DIRECTORY: dir, LOG_LEVEL: 'info', NO_COLOR: '1' });
  try {
    output.logger.debug({ event: 'serial_request' }, 'Poll sent');
    output.logger.info({ event: 'fcc_started', port: 'COM14', ptsPassword: 'secret-value' }, 'FCC started');
  } finally { await output.close(); }

  assert.equal(lines.length, 1);
  assert.match(lines[0], /INFO.*FCC started/);
  assert.match(lines[0], /COM14/);
  assert.doesNotMatch(lines[0], /secret-value/);
  const files = await readdir(dir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^fcc\.\d{4}-\d{2}-\d{2}\.\d+\.log$/);
  const record = JSON.parse(await readFile(join(dir, files[0]), 'utf8'));
  assert.equal(record.event, 'fcc_started');
  assert.equal(record.severity, 'info');
  assert.equal(record.level, 30);
  assert.equal(record.time, new Date(record.time).toISOString());
  assert.equal(record.ptsPassword, undefined);
});

test('a broken log directory leaves JSON console output available', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'fcc-no-log-dir-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const regularFile = join(dir, 'regular-file');
  await writeFile(regularFile, '');
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => lines.push(line));
  const output = await createFccLogging({ LOG_DIRECTORY: regularFile, LOG_FORMAT: 'json' });
  try { output.logger.info({ event: 'fcc_started' }, 'FCC started'); }
  finally { await output.close(); }

  const records = lines.map(line => JSON.parse(line));
  assert.equal(records.filter(record => record.event === 'logging_unavailable').length, 1);
  assert.ok(records.some(record => record.event === 'fcc_started'));
});

test('serial trace fits on one console line and retains its fields in JSON logs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'fcc-wire-log-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => lines.push(line));
  const fields = { event: 'serial_request', port: 'COM14', address: '01', command: 'STATUS', bytes: 16 };
  const message = 'TX  FCC -> pump 01 on COM14 | STATUS | :01|STATUS||15\\r\\n';
  const pretty = await createFccLogging({ LOG_DIRECTORY: dir, LOG_LEVEL: 'debug', NO_COLOR: '1' });
  try { pretty.logger.debug(fields, message); }
  finally { await pretty.close(); }
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^DEBUG \[[\d:.]+\]: /);
  assert.ok(lines[0].endsWith(message));
  assert.doesNotMatch(lines[0], /[\r\n]|serial_request/);

  const json = await createFccLogging({ LOG_FORMAT: 'json', LOG_LEVEL: 'debug', LOG_TO_FILE: 'false' });
  try { json.logger.debug(fields, message); }
  finally { await json.close(); }
  const [file] = await readdir(dir);
  for (const line of [lines[1], await readFile(join(dir, file), 'utf8')]) {
    const record = JSON.parse(line);
    assert.equal(record.message, message);
    for (const [key, value] of Object.entries(fields)) assert.equal(record[key], value);
  }
});
