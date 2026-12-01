import { createDataSource, validateDatabaseUrl } from './data-source.js';

async function migrate() {
  const dataSource = createDataSource(validateDatabaseUrl(process.env.DATABASE_URL));
  try {
    await dataSource.initialize();
    const applied = await dataSource.runMigrations({ transaction: 'all' });
    console.log('Applied PostgreSQL migrations: ' + applied.length);
  } finally {
    if (dataSource.isInitialized) await dataSource.destroy();
  }
}

migrate().catch(error => {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  console.error('PostgreSQL migration failed' + (code ? ' (' + code + ')' : ''));
  process.exitCode = 1;
});
