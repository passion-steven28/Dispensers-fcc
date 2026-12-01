import type { Config } from '../config.js';
import type { FccLogger } from '../logging.js';
import type { Frame } from '../infrastructure/serial/protocol.js';
import type { TransactionStore } from './transaction-store.js';
import { parseTransaction } from '../infrastructure/serial/parse-transaction.js';

export async function captureFrame(store: TransactionStore, frame: Frame, config: Pick<Config, 'mappings' | 'ptsId'>, logger?: FccLogger) {
  const transaction = parseTransaction(frame);
  const mapping = config.mappings.find(item => item.address === transaction.address);
  if (!mapping) throw new Error('Unconfigured dispenser address ' + transaction.address);
  const { transactionId, isReplay } = await store.capture(transaction, mapping, config.ptsId);
  if (!isReplay) {
    logger?.info({
      event: 'transaction_captured', transactionId, address: transaction.address, pump: mapping.pump, nozzle: mapping.nozzle,
      sourceId: transaction.originalId.length <= 64 ? transaction.originalId : transaction.originalId.slice(0, 61) + '...',
      kilograms: Number(transaction.volume), amountTsh: Number(transaction.amount), endedAt: transaction.dateTime,
    }, 'Completed transaction saved to PostgreSQL');
  }
  return { transactionId, ackToken: transaction.originalId };
}
