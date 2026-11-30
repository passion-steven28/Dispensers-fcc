import type { Config } from '../config.js';
import type { FccLogger } from '../logging.js';
import type { Frame } from '../serial/protocol.js';
import type { SalesStore } from '../storage/sales-store.js';
import { parseSale } from './sale.js';

export function captureFrame(store: SalesStore, frame: Frame, config: Pick<Config, 'mappings' | 'ptsId'>, logger?: FccLogger) {
  const sale = parseSale(frame);
  const mapping = config.mappings.find(item => item.address === sale.address);
  if (!mapping) throw new Error('Unconfigured dispenser address ' + sale.address);
  const { saleId, isReplay } = store.capture(sale, mapping, config.ptsId);
  if (!isReplay) {
    logger?.info({
      event: 'sale_captured', saleId, address: sale.address, pump: mapping.pump, nozzle: mapping.nozzle,
      sourceId: sale.originalId.length <= 64 ? sale.originalId : sale.originalId.slice(0, 61) + '...',
      kilograms: Number(sale.volume), amountTsh: Number(sale.amount), endedAt: sale.dateTime,
    }, 'Completed sale saved to SQLite');
  }
  return { saleId, ackToken: sale.originalId };
}
