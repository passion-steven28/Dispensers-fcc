import { writeSync } from 'node:fs';
import { pollOnce } from '../../src/serial/poller.js';
import { SerialBus } from '../../src/serial/port.js';
import { openLedger } from '../../src/storage/database.js';
import { SalesStore } from '../../src/storage/sales-store.js';
import { config, TestPort, saleData } from './serial.js';

const [path, point] = process.argv.slice(2);
const db = openLedger(path, config.ptsId);
function barrier() {
  writeSync(1, 'barrier\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  return 0;
}
if (point === 'uncommitted') {
  db.function('hold_capture', barrier);
  db.exec('CREATE TEMP TRIGGER hold AFTER INSERT ON transactions BEGIN SELECT hold_capture(); END');
}
const port = new TestPort((request, p) => {
  if (request.command === 'STATUS') p.reply('01', 'STATUS', '03');
  else if (request.command === 'GET_TXN') p.reply('01', 'TXN', saleData);
  else throw new Error('ACK reached the writer before interruption');
});
const bus = new SerialBus({ serialPort: 'fixture', serialBaud: 19200 }, { createPort: () => port });
await pollOnce('01', {
  exchange(address, command, data, signal) {
    if (command === 'ACK_TXN' && point === 'committed') barrier();
    return bus.exchange(address, command, data, signal);
  },
}, new SalesStore(db), config, new AbortController().signal);
throw new Error('Child passed the requested crash boundary');
