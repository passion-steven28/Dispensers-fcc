# PostgreSQL Transaction Storage and Uploads Implementation Plan

> **For agentic workers** — Use `superpowers:executing-plans` to implement the tasks in order. Use `superpowers:subagent-driven-development` if the user chooses that execution method. Track progress with the checkboxes.

**Goal** — Move the working FCC to PostgreSQL through TypeORM and use transaction terminology throughout the project.

**Architecture** — The serial poller commits a dispenser transaction and its frozen upload payload together before acknowledging the dispenser. The existing uploader checks for new transactions at startup and every second, and a separate five-minute job triggers retries. Both jobs share one uploader.

**Tech stack** — Node.js 24, TypeScript, Express, TypeORM, PostgreSQL through TypeORM’s `pg` driver, and `node-cron`.

**Spec** — [Scope and design](#scope-and-design) records the decisions from the scope discussion.

**Layout** — The approved layered layout puts workflows in `src/application`, shared transaction rules in `src/domain`, and adapters in `src/infrastructure/{postgres,pts,serial}`. Incoming Express endpoints are in `src/http/diagnostics.ts`.

## Global Constraints

- Keep the runtime on Node.js `>=24.12.0 <25`.
- Keep the current FCC running while preparing and testing the replacement against an isolated PostgreSQL database and a simulated or dedicated serial bus. Switch the station only after acceptance.
- Run one active FCC and one configured PTS controller identity per station database.
- Provision a fresh PostgreSQL database via `DATABASE_URL`. Existing SQLite data is demo data and requires no import.
- Read `PTS_ID` from the environment, validate and uppercase it as today, and put it in outgoing `jsonPTS` payloads. Remove `pts_controller` and its identity binding. Store the identity in the frozen upload body with no separate `pts_id` column.
- Use one unique `idempotency_key` column on `transactions`. Build it as `address:normalizedId`, such as `01:1050` for dispenser `01` reporting `0001050`.
- Preserve the RS-485 wire protocol, `UploadStatus`, and the `pts-system` HTTP contract. POS workflows such as customer matching and fiscal receipts belong to `pts-system`.
- Rename project-owned files, folders, symbols, log events, diagnostic fields, fixture fields, and editable docs to use `transaction` and `transactions`. Update consumers of the renamed diagnostics and logs with the FCC release.
- Apply versioned TypeORM migrations before starting the service. Use `synchronize: false` and `migrationsRun: false` for normal startup. A missing or unreachable database stops startup before serial polling. [TypeORM migration setup](https://typeorm.io/docs/migrations/setup/)

## Scope and Design

| Table | Columns and constraints |
| --- | --- |
| `transactions` | `id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY`, `idempotency_key text NOT NULL UNIQUE`, `address text NOT NULL`, `raw_frame text NOT NULL`, `end_local timestamp(0) without time zone NOT NULL`, `volume`, `price`, `amount`, and `total_volume` as non-null `numeric`, `captured_at timestamptz NOT NULL`, `release_state text NOT NULL DEFAULT 'pending'` checked against `pending`, `confirmed`, and `observed`, and nullable `released_at timestamptz`. Index pending release rows by `address`. |
| `transaction_uploads` | `transaction_id bigint PRIMARY KEY REFERENCES transactions(id)`, `pump integer NOT NULL`, `end_local timestamp(0) without time zone NOT NULL`, `pts_transaction integer NOT NULL`, and `packet_id integer NOT NULL`, with both PTS numbers constrained to 1–65,535. Add `body text NOT NULL`, `delivery_state text NOT NULL DEFAULT 'pending'` checked against `pending` and `delivered`, `attempt_count integer NOT NULL DEFAULT 0`, nullable `next_attempt_at timestamptz`, `last_error text`, and `delivered_at timestamptz`. Add `UNIQUE (pump, end_local, pts_transaction)` and a partial index on `(pump, transaction_id)` for pending uploads. |

The upload row keeps the pump and local end time used in the receiver’s uniqueness key. The exact `jsonPTS` body holds the captured mapping, including nozzle and fuel grade. Keep the dispenser’s original transaction digits in `raw_frame` and use the digits from the current serial reply for each `ACK_TXN`. TypeORM records schema versions in its `typeorm_migrations` metadata table. [TypeORM migration setup](https://typeorm.io/docs/migrations/setup/)

A failed upload is due at the next UTC five-minute boundary. The retry job uses `*/5 * * * *` with timezone `UTC`. It checks every pump’s oldest pending upload, sends due rows in capture order per pump, and can continue on another pump when one pump is blocked. A lost reply leads to a retry with the same body. Only a matching PTS acknowledgment marks the upload delivered.

## Review Focus

- Padded IDs from one dispenser match, while the same ID from another dispenser creates a distinct transaction.
- A rejected write or commit rolls back both rows. If the commit result is unknown, withhold the ACK and resolve the next dispenser read using the idempotency key.
- Two concurrent captures cannot allocate the same receiver transaction number or create duplicate source rows.
- Losing the PTS reply or restarting the FCC preserves byte-for-byte retry payloads and per-pump ordering.
- A local dispenser time and measurement fractions round-trip through PostgreSQL independently of the Node.js host timezone.

## File Map

| Location | Responsibility |
| --- | --- |
| `src/infrastructure/postgres/{data-source,migrate}.ts`, `entities/`, `migrations/` | TypeORM configuration, entity schemas, explicit migration command, and initial schema |
| `src/domain/transaction.ts`, `src/application/{capture-transaction,poll-dispensers,transaction-store}.ts`, `src/infrastructure/{serial,postgres}/` | Source parsing, atomic capture, idempotency, and dispenser release |
| `src/application/upload-transactions.ts`, `src/infrastructure/pts/`, `src/http/diagnostics.ts`, `src/server.ts`, `src/config.ts` | Delivery worker, outbound HTTP, inbound diagnostics, configuration, and lifecycle |
| `tests/fixtures/postgres.ts`, `tests/capture.test.ts`, `tests/transaction-flow.test.ts`, existing worker tests | Disposable PostgreSQL fixtures and regression coverage |
| `.env.example`, `deploy/dispensers-fcc.service`, `README.md`, `docs/`, COM10 and station-bench fixtures | Deployment, test bench setup, and operator procedures |

## Task 1 — Verify the current behavior and rename transaction terminology

| Current | Target |
| --- | --- |
| `src/sales/` and `src/sales/sale.ts` | Capture moves to `src/application/`, transaction rules to `src/domain/transaction.ts`, and protocol handling to `src/infrastructure/`. |
| `src/storage/sales-store.ts`, `SalesStore` | `src/infrastructure/postgres/transaction-store.ts`, `TransactionStore` |
| `tests/sale-flow.test.ts` | `tests/transaction-flow.test.ts` |
| `SourceSale`, `parseSale`, `postSale`, `saleData` | `SourceTransaction`, `parseTransaction`, `postTransaction`, `transactionData` |
| `saleId`, `sale_captured`, `sale_acknowledged`, `sale_delivered` | `transactionId`, `transaction_captured`, `transaction_acknowledged`, `transaction_delivered` |
| `Sale` in simulator receipt fixtures and `sale ready` display text | `Transaction` and `transaction ready` |

- [ ] Run `npm test` against the current working-tree build and record the baseline. Include serial capture, acknowledgment, upload recovery, live status, and the five-minute retry schedule. The previous baseline recorded a station configuration validation failure and an initial live pump roster timeout. Record what reproduces.
- [ ] Apply the rename map while the development build still uses SQLite. Update imports, project-owned fixture keys across the PowerShell and TypeScript bench, rendered text, and active docs. Rename the two older plan and spec filenames to `transactions-only` and update their links. Keep the old SQLite migration contents intact until their removal during the PostgreSQL port so the current SQLite build can still start.
- [ ] Verify the rename with `npm test`. Assert the diagnostic and log ID is `transactionId`, the simulator receipt uses `Transaction`, and the serial wire frames and `jsonPTS` payload fixtures are byte-identical to the baseline. Record the diagnostic, log, and bench consumers that switch fields with the release.

## Task 2 — Create the TypeORM schema and test fixture

**Interfaces** — Export `createDataSource(databaseUrl: string): DataSource` and `openDatabase(databaseUrl: string): Promise<DataSource>` from `src/infrastructure/postgres/data-source.ts`. Register `TransactionEntity`, `TransactionUploadEntity`, and `CreateTransactions1796083200000` explicitly. Export `openTestDatabase(connectionString: string)` and `testDatabase(t: TestContext)` from `tests/fixtures/postgres.ts`.

- [ ] Add schema coverage in `tests/capture.test.ts`. Verify the fixture creates exactly the two business tables and the TypeORM metadata table. Run migrations twice and assert there is one recorded migration and one copy of each table. Verify PostgreSQL rejects a duplicate `idempotency_key`, a duplicate `(pump, end_local, pts_transaction)`, an orphan upload, and a packet ID of `65536`. Opening a schema without migration history through `openDatabase` must reject.
- [ ] Run `npm run build` and the new schema test. Expect the test to fail until the module and schema exist.
- [ ] Add exact production dependencies `typeorm`, `pg`, and `reflect-metadata`. Use typed `EntitySchema` definitions and a TypeORM migration with transactional DDL for the constraints and indexes in the schema above. [TypeORM installation](https://typeorm.io/docs/getting-started/) · [Entity schemas](https://typeorm.io/docs/entity/separating-entity-definition/)
- [ ] Implement the `DataSource` factory with the PostgreSQL driver, migration table name `typeorm_migrations`, disabled implicit schema updates, a five-second connection and statement timeout, and safe database error logging. `openDatabase` initializes TypeORM, runs read-only queries to verify the expected migration and access to both tables, and destroys the data source if verification fails. Add `npm run db:migrate` using compiled `src/infrastructure/postgres/migrate.ts`. The command validates `DATABASE_URL`, calls `runMigrations({ transaction: 'all' })`, and destroys the data source on exit. [TypeORM DataSource API](https://typeorm.io/docs/data-source/data-source-api/)
- [ ] Build the fixture around `TEST_DATABASE_URL` for a disposable PostgreSQL database. Create a random schema, configure TypeORM’s schema and PostgreSQL search path for every connection, run the same migration as deployment, and drop only the fixture schema on cleanup. Carry the schema through the fixture URL so child processes use the same schema. Register cleanup with `t.after` in the test-runner wrapper.
- [ ] Run `npm run build`, then `node --test dist/tests/capture.test.js` with `TEST_DATABASE_URL` set. Expect the constraint and startup checks to pass.

## Task 3 — Port the FCC runtime to TypeORM and PostgreSQL

**Interfaces** — `Config.databaseUrl: string` replaces `Config.sqlitePath`. Give `TransactionStore` a TypeORM `DataSource`. Its methods become `capture(transaction: SourceTransaction, mapping: PumpMapping, ptsId: string): Promise<{ transactionId: number; isReplay: boolean }>`, `confirmRelease(transactionId: number): Promise<void>`, `observeRelease(address: string): Promise<void>`, `beginDelivery(now: number, retryThrough?: number | null): Promise<DeliveryAttempt | undefined>`, `markDelivered(id: number, now: number): Promise<void>`, `retryDelivery(id: number, due: number, reason: string): Promise<void>`, and `diagnostics(now: number): Promise<TransactionDiagnostics>`. Use the diagnostic field names from Task 1. Change `captureFrame` to return `Promise<{ transactionId: number; ackToken: string }>` and `createApp` to accept `readDiagnostics: () => object | Promise<object>`.

- [ ] Port `tests/{capture,uploader,poll-logging,transaction-flow}.test.ts` and `tests/fixtures/capture-crash.ts` to the Task 2 fixture. Replace SQLite upgrade cases with schema and restart coverage. Verify that the new runtime starts with a migrated `DATABASE_URL` and fails before polling when the database or migration is missing.
- [ ] Pin the atomic-capture behavior in `tests/capture.test.ts` and `tests/transaction-flow.test.ts`. Assert that `0001050` and `1050` at `01` share a row with key `01:1050`, while `02:1050` creates a second row. A same-key mismatch in amount or end time must reject before ACK. Inject an upload insert failure and a deferred commit failure, and assert both tables have zero rows and the serial fake sees no `ACK_TXN`. At a successful ACK write, read both rows through another connection.
- [ ] Port `TransactionStore.capture` to `dataSource.transaction(async manager => ...)`. Use only that manager inside capture and obtain repositories from it. Set `SET LOCAL synchronous_commit = on` before writes and use a transaction-scoped advisory lock to serialize allocation. Compare replay facts before allocating IDs. Insert a new source row and get its ID, preserve the packet wrap rule and PTS transaction allocator, freeze the body with `buildEnvelope`, and insert the upload row. Update prior release state in the same commit. A replay returns the existing ID and verifies the saved payload size while delivery is pending. [TypeORM transactions](https://typeorm.io/docs/transactions/) · [PostgreSQL advisory locks](https://www.postgresql.org/docs/current/functions-admin.html#FUNCTIONS-ADVISORY-LOCKS) · [Commit durability](https://www.postgresql.org/docs/current/runtime-config-wal.html#GUC-SYNCHRONOUS-COMMIT)
- [ ] Verify capture against two concurrent TypeORM connections. Assert that calls with the same key return the same `transactionId` and create one upload. For different source transactions competing for the same PTS number on one pump and local second, assert two distinct receiver numbers. Verify a fresh serial read reuses a saved key after a commit whose result was lost to the FCC. Convert returned `bigint` row IDs to numbers with a safe-integer check.
- [ ] Test replay with a Node process running under `TZ=UTC` against a capture made under `TZ=Africa/Dar_es_Salaam`. Assert the original local end time and a decimal quantity such as `12.6400` compare equal on replay and the stored upload body stays byte-identical. Read measurements as decimal text and format `end_local` as `YYYY-MM-DDTHH:mm:ss` before comparing in Node.js. [node-postgres type handling](https://node-postgres.com/features/types)
- [ ] Port delivery to `transaction_uploads`. Use TypeORM repositories for simple updates and a parameterized PostgreSQL statement through TypeORM to select the oldest pending row per pump, rotate eligible pumps, and increment the selected row’s attempt count. Treat a null deadline as immediately due. A row with `last_error` requires a sweep cutoff and a deadline at or before it. Keep the single in-flight worker, finish database work before HTTP, and use epoch milliseconds in diagnostics and logs.
- [ ] Port startup and serial handling. Share validation of `postgres:` and `postgresql:` URLs with the migration command and omit credentials from errors. Open the data source before serial polling. Await capture before sending `ACK_TXN` with the original ID from the current reply. Await release updates and diagnostics. Read `lastCapture.sourceId` from the raw frame and `lastCapture.pump` from the linked upload. Return HTTP 503 when diagnostics queries fail. Stop both cron tasks and wait for in-flight work before destroying the data source. Remove the SQLite storage module, old migrations, `openLedger`, `bindLedgerIdentity`, and the build step that copies SQLite SQL.
- [ ] Run the worker tests with a fake clock across a five-minute boundary. Assert two failed pump heads wait for the sweep, a new transaction on a third pump uploads between sweeps, and retries send the exact saved body. Check failures during the sweep move to the following boundary. Restart the FCC on the same fixture schema and verify pending uploads survive and abandoned first attempts remain recoverable.
- [ ] Run `npm test` against the isolated PostgreSQL database and compare to Task 1. Resolve any newly introduced regression before advancing. Record the previously observed failures separately.

## Task 4 — Prepare and verify the station cutover

**Interfaces** — Runtime startup reads `DATABASE_URL`, `PTS_ID`, and `PTS_BASE_URL` from its environment. COM10 and station-bench runs use a separate fixture schema on `TEST_DATABASE_URL`. Acceptance evidence contains one transaction-and-upload snapshot in `transactions.snapshot.json`, ordered by local transaction ID.

- [ ] Replace `SQLITE_PATH` with `DATABASE_URL` in `.env.example` and the systemd instructions. Remove the service unit’s SQLite path and state-directory settings once confirmed unused. Require PostgreSQL with `fsync` enabled and document `npm run build`, `npm run db:migrate`, then `npm start` for the replacement deployment.
- [ ] Update `tests/fixtures/com10-acceptance.ts` and `tests/station-bench/{manual,audit,run}.mjs` to use a PostgreSQL fixture. Preserve one schema across child-process restarts. Save joined transaction and upload rows before cleanup and compare the original payloads and release states against the receiver evidence. Keep the receiver’s own database setup for `pts-system`.
- [ ] Update `README.md`, `steps.md`, and `docs/{README,codebase,operations,pts-integration,troubleshooting}.md`. Include the new settings, TypeORM migrations, two-table queries, retry timing, backup and restore, and the coordination needed for renamed diagnostic and log fields. Keep original recordings and external protocol references as evidence.
- [ ] Rehearse startup on a fresh database with the dedicated bench. Verify a completed transaction and duplicate read, a receiver outage and recovery, and a restart with a pending upload. Compare both rows at ACK time, original JSON received by `pts-system`, final queue depth, and the live pump roster. Record whether the COM10 hardware acceptance ran.
- [ ] Document the station cutover. Keep the current release, configuration, and SQLite demo file available. Prepare and verify the replacement database before stopping the current FCC. Stop the old instance before opening the station bus on the replacement. If the replacement has committed station transactions, reconcile its PostgreSQL rows, dispenser state, and receiver acknowledgments before restarting the previous release.
- [ ] Run `git diff --check` and scan project-owned paths, runtime source, tests, fixture scripts, deployment, and active documentation for old transaction terminology and SQL storage symbols. Review matches in rename tables, historic evidence, and verbatim external contracts in context. Verify the active build and tooling use the target names, then record the cutover and rollback drill results.

## Verification in this checkout

- The final `npm test` run against disposable PostgreSQL 18 passed 93 tests with zero failures. It skipped the opt-in COM10 acceptance test. The host exposed no COM ports.
- The end-to-end test verified that the FCC releases the dispenser during a receiver outage, keeps the pending upload across restart, and delivers the original JSON when the five-minute job runs. Separate crash tests verified database visibility before and after commit.
- The fresh TypeORM migration command ran twice from an external working directory. The first run applied the migration and the second reported zero new migrations.
- The baseline exposed stale test expectations about accepted station mapping counts and the time needed for three serial polls. The updated tests use the existing validation and poll cadence.
