import { EntitySchema } from 'typeorm';

interface TransactionUploadRecord {
  transactionId: string;
  pump: number;
  endLocal: Date;
  ptsTransaction: number;
  packetId: number;
  body: string;
  deliveryState: 'pending' | 'delivered';
  attemptCount: number;
  nextAttemptAt: Date | null;
  lastError: string | null;
  deliveredAt: Date | null;
}

export const TransactionUploadEntity = new EntitySchema<TransactionUploadRecord>({
  name: 'TransactionUpload',
  tableName: 'transaction_uploads',
  columns: {
    transactionId: { name: 'transaction_id', type: 'bigint', primary: true },
    pump: { type: 'integer' },
    endLocal: { name: 'end_local', type: 'timestamp without time zone', precision: 0 },
    ptsTransaction: { name: 'pts_transaction', type: 'integer' },
    packetId: { name: 'packet_id', type: 'integer' },
    body: { type: 'text' },
    deliveryState: { name: 'delivery_state', type: 'text', default: 'pending' },
    attemptCount: { name: 'attempt_count', type: 'integer', default: 0 },
    nextAttemptAt: { name: 'next_attempt_at', type: 'timestamptz', nullable: true },
    lastError: { name: 'last_error', type: 'text', nullable: true },
    deliveredAt: { name: 'delivered_at', type: 'timestamptz', nullable: true },
  },
  foreignKeys: [{ target: 'Transaction', columnNames: ['transactionId'], referencedColumnNames: ['id'] }],
  uniques: [{ columns: ['pump', 'endLocal', 'ptsTransaction'] }],
});
