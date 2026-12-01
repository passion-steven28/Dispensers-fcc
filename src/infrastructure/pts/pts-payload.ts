import type { PumpMapping } from '../../config.js';
import { ptsNumber, type SourceTransaction } from '../../domain/transaction.js';

export const MAX_ENVELOPE_BYTES = 256 * 1024;

export function checkEnvelopeSize(bytes: number): void {
  if (bytes > MAX_ENVELOPE_BYTES) throw new Error('PTS upload exceeds the 256 KiB receiver limit');
}

export function buildEnvelope(transaction: SourceTransaction, mapping: PumpMapping, ptsId: string, packetId: number, ptsTransaction: number): string {
  if (mapping.address !== transaction.address) throw new Error('Transaction address differs from station mapping');
  for (const number of [packetId, ptsTransaction]) {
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
        Transaction: ptsTransaction,
        DateTime: transaction.dateTime,
        FuelGradeId: mapping.fuelGradeId,
        FuelGradeName: mapping.fuelGradeName,
        Volume: ptsNumber(transaction.volume, 'VOL'),
        Price: ptsNumber(transaction.price, 'PRICE'),
        Amount: ptsNumber(transaction.amount, 'AMT'),
        TotalVolume: ptsNumber(transaction.totalVolume, 'TOT_VOL'),
      },
    }],
  });
  checkEnvelopeSize(Buffer.byteLength(body));
  return body;
}
