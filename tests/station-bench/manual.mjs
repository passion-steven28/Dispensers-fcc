import { once } from 'node:events';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { openTestDatabase } from '../../dist/tests/fixtures/postgres.js';

const quotePowerShell = value => "'" + value.replaceAll("'", "''") + "'";

export async function holdManualStation({ dir, project, server, origin, settings, signal }) {
  const fixtureDb = await openTestDatabase(process.env.TEST_DATABASE_URL ?? '');
  const preload = join(dir, 'fcc-env.cjs');
  const env = {
    SERIAL_PORT: 'COM10', SERIAL_BAUD: '19200',
    STATION_CONFIG: join(project, 'config/station.json'), STATION_TIMEZONE: 'Africa/Dar_es_Salaam',
    PTS_BASE_URL: origin, PTS_ID: settings.controllerId,
    DATABASE_URL: fixtureDb.databaseUrl, HTTP_HOST: '127.0.0.1', HTTP_PORT: '7080',
  };
  // Node preloads these values in the FCC process even if the second terminal has station settings.
  try {
    writeFileSync(preload, 'Object.assign(process.env, ' + JSON.stringify(env, null, 2) + ');\n', { flag: 'wx', mode: 0o600 });
    console.log('\nStart the FCC on COM10 in a second PowerShell window by pasting this command:');
    console.log('& ' + quotePowerShell(process.execPath) + ' --require ' + quotePowerShell(preload) + ' ' + quotePowerShell(server));
    console.log('\nFCC diagnostics: http://127.0.0.1:7080/diagnostics');
    console.log('Station transactions: ' + origin + '/ops/transactions');
    console.log('Live pump status: ' + origin + '/ops/pumps');
    console.log('FCC PostgreSQL test schema: ' + fixtureDb.schema);
    console.log('\nKeep this window open during the transaction. When finished, stop the FCC with Ctrl+C in its window, then press Enter here.');
    const input = createInterface({ input: process.stdin, terminal: false, signal });
    input.once('line', () => input.close());
    await once(input, 'close');
  } finally {
    try { rmSync(preload, { force: true }); }
    finally { await fixtureDb.close(); }
  }
}
