import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export const root = fileURLToPath(new URL('../../../', import.meta.url));
const script = join(root, 'tests/fixtures/Com10-Bench.ps1');
const ps = 'powershell.exe';
const flags = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'];
export const addresses = ['01', '02', '03'];

export function save(dir: string, name: string, data: unknown) {
  writeFileSync(join(dir, name + '.json'), JSON.stringify(data, null, 2));
}

export function jsonFile(path: string) {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
}

export async function until<T>(description: string, check: () => T | Promise<T>, timeout = 20_000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    try { return await check(); }
    catch (error) {
      if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + description, { cause: error });
    }
    await delay(125);
  }
}

export async function listen(server: Server, port = 0) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return addr.port;
}

export async function close(server: Server) {
  if (!server.listening) return;
  const closed = new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  server.closeAllConnections();
  await closed;
}

export async function availablePort() {
  const server = createServer();
  const port = await listen(server);
  await close(server);
  return port;
}

export async function bench(directory: string, action: string, ...args: string[]) {
  const result = await promisify(execFile)(ps, [...flags, script, '-StateDirectory', directory, '-Action', action, ...args],
    { windowsHide: true, timeout: 20_000 });
  return result.stdout.trim() ? JSON.parse(result.stdout) : undefined;
}

export async function receiverControl(scriptPath: string, action: 'Online' | 'Offline') {
  // A relaunched server may inherit a pipe from PowerShell and keep execFile's
  // captured output open for the server's lifetime. Only the script exit matters.
  await new Promise<void>((resolve, reject) => {
    const proc = spawn(ps, [...flags, scriptPath, '-Action', action], { windowsHide: true, stdio: 'ignore', timeout: 60_000 });
    const fail = () => reject(new Error('Isolated receiver control failed for ' + action));
    proc.once('error', fail);
    proc.once('exit', code => code === 0 ? resolve() : fail());
  });
}

function child(executable: string, args: string[], log: string, env?: NodeJS.ProcessEnv) {
  const fd = openSync(log, 'a');
  try {
    const proc = spawn(executable, args, { windowsHide: true, cwd: root, env, stdio: ['ignore', fd, fd] });
    // A launch failure also sets exitCode. Keep its summary in the process-specific log.
    proc.on('error', error => writeFileSync(log, String(error.message) + '\n', { flag: 'a' }));
    return proc;
  } finally { closeSync(fd); }
}

export function startSimulator(directory: string) {
  return child(ps, [...flags, script, '-StateDirectory', directory, '-Action', 'Start'], join(directory, 'simulator.log'));
}

export function startFcc(directory: string, env: NodeJS.ProcessEnv) {
  return child(process.execPath, [join(root, 'dist/src/server.js')], join(directory, 'fcc.log'), env);
}

export async function stopChild(proc?: ChildProcess) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  proc.kill();
  await until('child process exit', () => assert.ok(proc.exitCode !== null || proc.signalCode !== null), 7000);
}

export async function stopSimulator(proc: ChildProcess, dir: string) {
  try {
    if (proc.exitCode === null && existsSync(join(dir, 'ready.json'))) {
      assert.equal(jsonFile(join(dir, 'ready.json')).ProcessId, proc.pid);
      await bench(dir, 'Stop');
      await until('simulator stop', () => assert.equal(proc.exitCode, 0), 6000);
    }
  } finally { await stopChild(proc); }
}

export interface Receipt {
  Address: string;
  Transaction: { TXN_ID: string; DATE: string; TIME: string; VOL: string; PRICE: string; AMT: string; TOT_VOL: string };
}

export function expectedData({ Address, Transaction: s }: Receipt) {
  return {
    Pump: Number(Address), Nozzle: 1, Transaction: Number(s.TXN_ID),
    DateTime: s.DATE.replace(/^(..)(..)(..)$/, '20$1-$2-$3') + 'T' + s.TIME.replace(/^(..)(..)(..)$/, '$1:$2:$3'),
    FuelGradeId: 1, FuelGradeName: 'CNG', Volume: Number(s.VOL), Price: Number(s.PRICE),
    Amount: Number(s.AMT), TotalVolume: Number(s.TOT_VOL),
  };
}
