import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { TransactionEntity } from './entities/transaction.js';
import { TransactionUploadEntity } from './entities/transaction-upload.js';
import { CreateTransactions1796083200000 } from './migrations/1796083200000-create-transactions.js';

export function validateDatabaseUrl(value: string | undefined, setting = 'DATABASE_URL'): string {
  if (!value?.trim() || value.includes('\0')) throw new Error(setting + ' is required');
  try {
    const url = new URL(value);
    const schema = url.searchParams.get('fcc_schema');
    if ((url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') ||
        !url.hostname || url.pathname.length < 2 || (schema !== null && !/^[a-z_][a-z0-9_]{0,62}$/.test(schema))) {
      throw new Error('invalid database URL');
    }
    return value;
  } catch {
    throw new Error(setting + ' must be a PostgreSQL connection URL with a database name');
  }
}

export function createDataSource(databaseUrl: string): DataSource {
  const url = new URL(validateDatabaseUrl(databaseUrl));
  const schema = url.searchParams.get('fcc_schema') ?? undefined;
  url.searchParams.delete('fcc_schema');
  if (schema) {
    const options = url.searchParams.get('options');
    url.searchParams.set('options', [options, '-c search_path=' + schema].filter(Boolean).join(' '));
  }
  return new DataSource({
    type: 'postgres', url: url.href, schema,
    synchronize: false, migrationsRun: false, migrationsTableName: 'typeorm_migrations',
    entities: [TransactionEntity, TransactionUploadEntity],
    migrations: [CreateTransactions1796083200000],
    connectTimeoutMS: 5000,
    extra: { statement_timeout: 5000, query_timeout: 5500 },
    logging: false,
    poolErrorHandler: () => {},
  });
}

export async function openDatabase(databaseUrl: string): Promise<DataSource> {
  const dataSource = createDataSource(databaseUrl);
  try {
    await dataSource.initialize();
    const [settings] = await dataSource.query<{ fsync: string }[]>('SHOW fsync');
    if (settings?.fsync !== 'on') {
      throw Object.assign(new Error('PostgreSQL fsync must be enabled before starting the FCC'),
        { code: 'FCC_POSTGRES_FSYNC_DISABLED' });
    }
    const migrations = await dataSource.query(
      'SELECT 1 FROM typeorm_migrations WHERE name = $1', [CreateTransactions1796083200000.name],
    );
    if (migrations.length !== 1) throw new Error('Run npm run db:migrate before starting the FCC');
    await dataSource.query('SELECT t.id FROM transactions t JOIN transaction_uploads u ON u.transaction_id = t.id LIMIT 0');
    return dataSource;
  } catch (error) {
    if (dataSource.isInitialized) await dataSource.destroy();
    throw error;
  }
}
