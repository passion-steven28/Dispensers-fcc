// Run under Bun so the sibling API loads its own TypeScript sources and dependencies.
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const config = JSON.parse(readFileSync('station.json', 'utf8'));
assert.equal(config.name, basename(process.cwd()));
assert.match(config.name, /^fcc-pts-bench-[a-f\d]{12}$/);
assert.equal(config.database, config.name.replaceAll('-', '_') + '_test');
const secret = JSON.parse(process.env.FCC_BENCH_PRIVATE);
const load = file => import(pathToFileURL(join(config.api, file)).href);
const [{ createApp }, { Database }, { simulatedFiscalAdapter }, { fakePtsClient }] = await Promise.all([
  load('src/app.ts'), load('src/repositories/mysql-database.ts'),
  load('src/integrations/fiscal/fiscal-adapter.ts'), load('tests/helpers/pts-fixtures.ts'),
]);
const db = await Database.open({ host: '127.0.0.1', port: config.port, database: config.database,
  username: config.user, password: secret.dbPassword });
const log = entry => {
  if (entry.event === 'pts_upload_received' && entry.packetType === 'UploadPumpTransaction' && entry.controllerId === config.controllerId) {
    appendFileSync('received.jsonl', JSON.stringify({ at: entry.timestamp, packetId: entry.packetId }) + '\n');
  }
};
const app = await createApp(fakePtsClient({}), log, { database: db, posApiKey: secret.posKey, ptsTimezone: 'Africa/Dar_es_Salaam',
  fiscalAdapter: simulatedFiscalAdapter(), receiptPrinter: undefined });
const previous = existsSync('ready.json') && JSON.parse(readFileSync('ready.json', 'utf8'));
const server = createServer(app);
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(previous ? new URL(previous.origin).port : 0, '127.0.0.1', resolve);
});
const origin = 'http://127.0.0.1:' + server.address().port;
if (!previous) {
  const pumps = [1, 2, 3];
  const packet = { Id: 1, Type: 'UploadConfiguration', ConfigurationId: 'FCC00101', Configuration: [
    { Type: 'PumpsConfiguration', Data: { Pumps: pumps.map(Id => ({ Id, Port: 1, Address: Id })) } },
    { Type: 'PumpNozzlesConfiguration', Data: { PumpNozzles: pumps.map(PumpId => ({ PumpId, FuelGradeIds: [1] })) } },
    { Type: 'FuelGradesConfiguration', Data: { FuelGrades: [{ Id: 1, Name: 'CNG' }] } },
  ] };
  const response = await fetch(origin + '/api/v1/pump_conf', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ Protocol: 'jsonPTS', PtsId: config.controllerId, Packets: [packet] }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).Packets[0].Message, 'OK');
}
writeFileSync('ready.tmp', JSON.stringify({ pid: process.pid, origin, controllerId: config.controllerId }));
renameSync('ready.tmp', 'ready.json');
const watcher = setInterval(async () => {
  if (!existsSync('STOP') || readFileSync('STOP', 'utf8') !== config.controllerId) return;
  clearInterval(watcher);
  server.close();
  server.closeAllConnections();
  await app.locals.transactionRuntime.close();
  await db.close();
  process.exit(0);
}, 100);
