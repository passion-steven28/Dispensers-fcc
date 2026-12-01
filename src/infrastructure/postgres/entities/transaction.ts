import { EntitySchema } from 'typeorm';

interface TransactionRecord {
  id: string;
  idempotencyKey: string;
  address: string;
  rawFrame: string;
  endLocal: Date;
  volume: string;
  price: string;
  amount: string;
  totalVolume: string;
  capturedAt: Date;
  releaseState: 'pending' | 'confirmed' | 'observed';
  releasedAt: Date | null;
}

export const TransactionEntity = new EntitySchema<TransactionRecord>({
  name: 'Transaction',
  tableName: 'transactions',
  columns: {
    id: { type: 'bigint', primary: true },
    idempotencyKey: { name: 'idempotency_key', type: 'text', unique: true },
    address: { type: 'text' },
    rawFrame: { name: 'raw_frame', type: 'text' },
    endLocal: { name: 'end_local', type: 'timestamp without time zone', precision: 0 },
    volume: { type: 'numeric' },
    price: { type: 'numeric' },
    amount: { type: 'numeric' },
    totalVolume: { name: 'total_volume', type: 'numeric' },
    capturedAt: { name: 'captured_at', type: 'timestamptz' },
    releaseState: { name: 'release_state', type: 'text', default: 'pending' },
    releasedAt: { name: 'released_at', type: 'timestamptz', nullable: true },
  },
});
