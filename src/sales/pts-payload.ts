import type { PumpMapping } from '../config.js';
import { ptsNumber, type SourceSale } from './sale.js';

export const MAX_ENVELOPE_BYTES = 256 * 1024;

export function checkEnvelopeSize(bytes: number): void {
  if (bytes > MAX_ENVELOPE_BYTES) throw new Error('PTS upload exceeds the 256 KiB receiver limit');
}

export function buildEnvelope(sale: SourceSale, mapping: PumpMapping, ptsId: string, packetId: number, transaction: number): string {
  if (mapping.address !== sale.address) throw new Error('Sale address differs from station mapping');
  for (const number of [packetId, transaction]) {
    if (!Number.isInteger(number) || number < 1 || number > 65535) throw new Error('Invalid PTS packet or transaction number');
  }
  const body = JSON.stringify({
    Protocol: 'jsonPTS',
    PtsId: ptsId,
    Packets: [{
      Id: packetId,
      Type: 'UploadPumpTransaction',
      Data: {
        Pump: mapping.pump,
        Nozzle: mapping.nozzle,
        Transaction: transaction,
        DateTime: sale.dateTime,
        FuelGradeId: mapping.fuelGradeId,
        FuelGradeName: mapping.fuelGradeName,
        Volume: ptsNumber(sale.volume, 'VOL'),
        Price: ptsNumber(sale.price, 'PRICE'),
        Amount: ptsNumber(sale.amount, 'AMT'),
        TotalVolume: ptsNumber(sale.totalVolume, 'TOT_VOL'),
      },
    }],
  });
  checkEnvelopeSize(Buffer.byteLength(body));
  return body;
}
