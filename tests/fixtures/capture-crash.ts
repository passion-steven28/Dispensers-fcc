import { writeSync } from 'node:fs';
import { pollOnce } from '../../src/application/poll-dispensers.js';
import { SerialBus } from '../../src/infrastructure/serial/port.js';
import type { EntityManager } from 'typeorm';
import { openDatabase } from '../../src/infrastructure/postgres/data-source.js';
import { TransactionStore } from '../../src/infrastructure/postgres/transaction-store.js';
import { config, TestPort, transactionData } from './serial.js';

const [point] = process.argv.slice(2);
const db = await openDatabase(process.env.DATABASE_URL ?? '');
function barrier() {
  writeSync(1, 'barrier\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  return 0;
}
if (point === 'uncommitted') {
  const start = db.transaction.bind(db);
  db.transaction = (<T>(work: (manager: EntityManager) => Promise<T>) => start(async manager => {
    const result = await work(manager);
    barrier();
    return result;
  })) as typeof db.transaction;
}
const port = new TestPort((request, p) => {
  if (request.command === 'STATUS') p.reply('01', 'STATUS', '03');
  else if (request.command === 'GET_TXN') p.reply('01', 'TXN', transactionData);
  else throw new Error('ACK reached the writer before interruption');
});
const bus = new SerialBus({ serialPort: 'fixture', serialBaud: 19200 }, { createPort: () => port });
await pollOnce('01', {
  exchange(address, command, data, signal) {
    if (command === 'ACK_TXN' && point === 'committed') barrier();
    return bus.exchange(address, command, data, signal);
  },
}, new TransactionStore(db), config, new AbortController().signal);
throw new Error('Child passed the requested crash boundary');
