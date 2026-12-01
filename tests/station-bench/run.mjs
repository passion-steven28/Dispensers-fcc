import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { auditStation } from './audit.mjs';
import { holdManualStation } from './manual.mjs';

assert.equal(process.platform, 'win32', 'The station acceptance uses the Windows COM10 bench');
const project = resolve(import.meta.dirname, '../..');
const { values: { manual }, positionals } = parseArgs({ options: { manual: { type: 'boolean' } }, allowPositionals: true });
assert.ok(positionals.length <= 1, 'Usage: node tests/station-bench/run.mjs [--manual] [path-to-api]');
const api = resolve(positionals[0] ?? join(project, '../pts-system/api'));
assert.ok(existsSync(join(api, 'src/app.ts')) && existsSync(join(api, 'node_modules/mysql2')), 'Supply an installed pts-system/api directory');
const tests = join(project, 'dist/tests/transaction-flow.test.js');
const server = join(project, 'dist/src/server.js');
assert.ok(existsSync(manual ? server : tests), 'Run npm ci and npm run build in the FCC first');
execFileSync('bun.exe', ['--version'], { windowsHide: true });
const context = execFileSync('docker', ['context', 'show'], { encoding: 'utf8', windowsHide: true }).trim();
const daemon = process.env.DOCKER_HOST || execFileSync('docker', ['context', 'inspect', context, '--format', '{{.Endpoints.docker.Host}}'],
  { encoding: 'utf8', windowsHide: true }).trim();
assert.match(daemon, /^npipe:\/\/\/\/\.\/pipe\/[a-z\d_-]+$/i, 'Use a local Windows Docker engine');
const docker = (args, env = process.env) => execFileSync('docker', ['--host', daemon, ...args], {
  encoding: 'utf8', env, windowsHide: true, timeout: 60_000,
}).trim();
const image = 'mysql:8.4.13';
docker(['image', 'inspect', '--format', '{{.Id}}', image]);
const token = randomBytes(6).toString('hex');
const name = 'fcc-pts-bench-' + token;
const dir = join(tmpdir(), name);
mkdirSync(dir);
console.log('Isolated station bench: ' + dir);
const privateValues = { dbPassword: randomBytes(24).toString('hex'), posKey: randomBytes(24).toString('hex') };
const settings = { name, api, database: name.replaceAll('-', '_') + '_test', user: 'bench_' + token,
  controllerId: randomBytes(12).toString('hex').toUpperCase() };
const script = join(import.meta.dirname, 'control.ps1');
const env = { ...process.env, FCC_BENCH_DIRECTORY: dir, FCC_BENCH_PRIVATE: JSON.stringify(privateValues) };
function control(action) {
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Action', action],
    { cwd: dir, env, stdio: 'inherit', windowsHide: true, timeout: 60_000 });
}
let id;
let receiverStarted = false;
const stop = new AbortController();
const interrupt = () => stop.abort();
if (manual) process.on('SIGINT', interrupt);
try {
  id = docker(['run', '-d', '--rm', '--pull', 'never', '--name', name, '--label', 'fcc.acceptance=' + token,
    '--publish', '127.0.0.1::3306', '--tmpfs', '/var/lib/mysql:rw,size=768m',
    '--env', 'MYSQL_USER', '--env', 'MYSQL_PASSWORD', '--env', 'MYSQL_DATABASE', '--env', 'MYSQL_ROOT_PASSWORD', image],
  { ...process.env, MYSQL_USER: settings.user, MYSQL_PASSWORD: privateValues.dbPassword, MYSQL_DATABASE: settings.database,
    MYSQL_ROOT_PASSWORD: randomBytes(24).toString('hex') });
  assert.match(id, /^[a-f\d]{64}$/);
  const binding = /^127\.0\.0\.1:(\d+)$/.exec(docker(['port', id, '3306/tcp']));
  assert.ok(binding, 'Expected a single loopback Docker publication');
  settings.port = Number(binding[1]);
  writeFileSync(join(dir, 'station.json'), JSON.stringify(settings, null, 2));
  const deadline = Date.now() + 90_000;
  while (spawnSync('docker', ['--host', daemon, 'exec', id, 'mysqladmin', 'ping', '--protocol=tcp', '-h127.0.0.1', '--silent'],
    { windowsHide: true, stdio: 'ignore', timeout: 4000 }).status !== 0) {
    assert.ok(Date.now() < deadline, 'Isolated MySQL startup timed out');
    await delay(500, undefined, { signal: stop.signal });
  }
  control('Online');
  receiverStarted = true;
  const { origin } = JSON.parse(readFileSync(join(dir, 'ready.json'), 'utf8'));
  if (manual) {
    await holdManualStation({ dir, project, server, origin, settings, signal: stop.signal });
  } else {
    const result = spawnSync(process.execPath, ['--test', '--test-name-pattern=COM10 acceptance', tests], {
      cwd: project, stdio: 'inherit', windowsHide: true, env: { ...env,
        FCC_TEST_EVIDENCE_PARENT: dir, FCC_TEST_SERIAL_PORT: 'COM10', FCC_TEST_PTS_CONTROL: script,
        FCC_TEST_PTS_URL: origin, FCC_TEST_PTS_ID: settings.controllerId, FCC_TEST_POS_API_KEY: privateValues.posKey },
    });
    assert.equal(result.status, 0, 'COM10 acceptance failed; see the retained evidence');
    const evidence = readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory() && d.name.startsWith('fcc-com10-station-'));
    assert.equal(evidence.length, 1);
    await auditStation(settings, privateValues, origin, dir, join(dir, evidence[0].name));
  }
} catch (error) {
  if (!stop.signal.aborted || error.name !== 'AbortError') throw error;
} finally {
  try {
    if (receiverStarted) control('Offline');
  } finally {
    if (id) {
      assert.match(id, /^[a-f\d]{64}$/);
      const identity = docker(['inspect', '--format', '{{.Name}} {{index .Config.Labels "fcc.acceptance"}}', id]);
      assert.equal(identity, '/' + basename(dir) + ' ' + token, 'Unexpected container identity at teardown');
      docker(['stop', id]);
      console.log('Stopped the test receiver and removed its temporary MySQL container.');
    }
  }
  if (manual) process.off('SIGINT', interrupt);
}
