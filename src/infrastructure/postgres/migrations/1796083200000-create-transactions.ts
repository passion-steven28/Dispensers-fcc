import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateTransactions1796083200000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE transactions (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        idempotency_key text NOT NULL UNIQUE,
        address text NOT NULL,
        raw_frame text NOT NULL,
        end_local timestamp(0) without time zone NOT NULL,
        volume numeric NOT NULL,
        price numeric NOT NULL,
        amount numeric NOT NULL,
        total_volume numeric NOT NULL,
        captured_at timestamptz NOT NULL,
        release_state text NOT NULL DEFAULT 'pending' CHECK (release_state IN ('pending', 'confirmed', 'observed')),
        released_at timestamptz
      );
      CREATE INDEX transactions_pending_release ON transactions (address) WHERE release_state = 'pending';

      CREATE TABLE transaction_uploads (
        transaction_id bigint PRIMARY KEY REFERENCES transactions(id),
        pump integer NOT NULL,
        end_local timestamp(0) without time zone NOT NULL,
        pts_transaction integer NOT NULL CHECK (pts_transaction BETWEEN 1 AND 65535),
        packet_id integer NOT NULL CHECK (packet_id BETWEEN 1 AND 65535),
        body text NOT NULL,
        delivery_state text NOT NULL DEFAULT 'pending' CHECK (delivery_state IN ('pending', 'delivered')),
        attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
        next_attempt_at timestamptz,
        last_error text,
        delivered_at timestamptz,
        UNIQUE (pump, end_local, pts_transaction)
      );
      CREATE INDEX transaction_uploads_pending_by_pump ON transaction_uploads (pump, transaction_id)
        WHERE delivery_state = 'pending';
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE transaction_uploads');
    await queryRunner.query('DROP TABLE transactions');
  }
}
