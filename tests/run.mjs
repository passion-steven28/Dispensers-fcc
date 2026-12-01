import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';

if (existsSync('.env.test')) loadEnvFile('.env.test');
const files = readdirSync(new URL('.', import.meta.url))
  .filter(file => file.endsWith('.test.ts'))
  .map(file => fileURLToPath(new URL('../dist/tests/' + file.replace(/\.ts$/, '.js'), import.meta.url)));
const result = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], {
  stdio: 'inherit', windowsHide: true,
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
