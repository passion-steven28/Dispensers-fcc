# FCC setup and operations

Run one FCC Node.js process per dispenser bus. It needs a serial adapter or an isolated virtual bus, a writable local SQLite directory, and the matching PTS receiver and controller identity. Use the default automated suite to study the service with temporary ledgers, simulated serial I/O and loopback HTTP. Use the COM10 bench when you need to observe a complete sale in a POS UI. [Service entry point](../src/server.ts) · [Service integration tests](../tests/sale-flow.test.ts) · [COM10 bench](#windows-serial-and-pos-benches)

## Install and verify the build

Use Node.js **24.12.0 or later in the 24.x series**. Install dependencies on the target OS and CPU architecture so the native `serialport` binding matches the host. From the repository root in PowerShell, run the following commands. On Linux, use `npm` in place of `npm.cmd`. [Package scripts and runtime requirements](../package.json)

```powershell
node --version
npm.cmd ci
npm.cmd test
```

`npm test` builds the project and runs the compiled `dist/tests/*.test.js` files with Node’s test runner. Leave `FCC_TEST_SERIAL_PORT` unset for this run. The COM10 acceptance case is opt-in and requires Windows and `FCC_TEST_SERIAL_PORT=COM10`. To run one test file after a build, use `node --test dist/tests/sale-flow.test.js`. [Package scripts](../package.json) · [COM10 test selection](../tests/sale-flow.test.ts)

`npm run build` compiles TypeScript to `dist/` and copies the SQL migrations to `dist/src/storage/migrations/`, where the compiled database module loads them relative to its own location. Run a full build after changing a migration. `npm run dev` runs the TypeScript compiler in watch mode. Run the compiled service in its own terminal when you want to exercise a change. [TypeScript configuration](../tsconfig.json) · [Build and watch commands](../package.json) · [Migration loading](../src/storage/database.ts)

## Configure and start the FCC

For a foreground run, copy `.env.example` to `.env` if you are setting up a new checkout. Set the values for the bus and receiver you intend to use. Confirm that the directory containing `SQLITE_PATH` exists and that the process can write there. `npm start` loads an optional `.env` in the working directory. Direct invocation with `node /absolute/path/to/dist/src/server.js` uses the process environment. Relative station, ledger and log paths resolve from the working directory. [Environment example](../.env.example) · [Startup script](../package.json) · [Configuration loader](../src/config.ts) · [Logging setup](../src/logging.ts)

| Variable | Requirement or default |
| --- | --- |
| `STATION_CONFIG` | Required path to JSON with exactly three `mappings`. Start from `config/station.json`. |
| `SERIAL_PORT` | Required device path such as a Windows `COM` port or a stable Linux `/dev/serial/by-id/…` path. |
| `SERIAL_BAUD` | Defaults to `19200` when omitted. Set it explicitly to the baud rate of the intended bus. |
| `SERIAL_ACCEPT_LITERAL_CRLF` | Defaults to `false`. Set to `true` only for a simulator that sends the four literal characters `\r\n` in place of CR and LF bytes. Other values fail configuration validation. |
| `STATION_TIMEZONE` | Defaults to `Africa/Dar_es_Salaam`. This setting formats timestamps in live status. The sale upload preserves the date and time reported by the dispenser. Align the dispenser clocks with the receiver’s station timezone. |
| `PTS_ID` | Required dedicated controller ID with 1–24 hexadecimal digits. The FCC normalizes it to uppercase and binds it to the ledger on startup. |
| `PTS_BASE_URL` | Required HTTP(S) receiver URL, optionally with a shared path prefix. Use the station’s HTTPS URL for a deployed receiver. The client appends the upload route. Credentials, query strings and fragments fail validation. |
| `SQLITE_PATH` | Defaults to `./fcc.sqlite`. Use a persistent filesystem path. |
| `HTTP_HOST` | Defaults to `127.0.0.1`. Keep it on loopback for station-local diagnostics. |
| `HTTP_PORT` | Defaults to `7080`. Choose an unused port for a second isolated process. |
| `LOG_LEVEL` | `debug`, `info`, `warn`, `error` or `silent`. An omitted or unrecognized value falls back to `info`. |
| `LOG_FORMAT` | `json` for machine-readable console output. The default is pretty console output. |
| `LOG_TO_FILE` | Defaults to enabled. Use `false` for console-only output. |
| `LOG_DIRECTORY` | Defaults to `logs` under the working directory. |

Configuration fields and defaults are defined in the loader. The PTS client sends JSON using the configured receiver URL and controller envelope. [Configuration validation](../src/config.ts) · [Station mapping example](../config/station.json) · [PTS HTTP client](../src/pts/client.ts) · [Sale payload](../src/sales/pts-payload.ts) · [Live status timestamp](../src/pts/live-status.ts) · [Logging configuration](../src/logging.ts)

Each mapping joins a two-digit serial `address` from `01` through `99` to its receiver `pump`, `nozzle`, `fuelGradeId` and `fuelGradeName`. Addresses and pumps must be unique. Pumps range from 1 to 100, nozzles from 1 to 6, and the grade ID is a positive safe integer. The grade name is required and can occupy at most 255 KiB when encoded as a JSON string. The sample maps addresses `01`–`03` to pumps 1–3, each with nozzle 1 and grade CNG. Provision the same pump and nozzle numbers in PTS before testing a customer-matched sale. [Mapping validation](../src/config.ts) · [Example station](../config/station.json) · [POS bench setup and matching assertions](../tests/fixtures/com10-station.ts)

### Match the serial profile to the bus

The FCC opens the port with **8 data bits, even parity, 1 stop bit and flow control off**. In particular, `.env.example` currently supplies `19600` explicitly, so copying it as-is overrides the runtime’s `19200` default. Set the baud rate for the intended bus before starting. [Serial port options](../src/serial/port.ts) · [Environment example](../.env.example) · [Baud default](../src/config.ts)

| Setup | Port and baud |
| --- | --- |
| Windows SerialLoom bench used by acceptance | FCC on COM10 at **19200**, simulated dispensers on COM11–COM13, and optional Docklight observation on COM9. [Virtual bench instructions](../README.md#manual-windows-test-bench) |
| Existing two-PC setup | `steps.md` describes a physical FCC adapter on COM14 at **9600** and a matching simulator adapter on the second PC. The repository’s `DispenserBus.ps1` simulator is for an all-virtual SerialLoom bus and permits **19200** or **115200**. [Two-PC procedure](../steps.md) · [Simulator parameters](../DispenserBus.ps1) |
| Installed dispenser bus | Use the adapter path and baud confirmed for all three installed addresses. Commission the RS-485 adapter’s transmit/receive turnaround and unplug/replug recovery at the station. [Linux installation runbook](../README.md#install-on-linux-with-systemd) |

After configuring the intended bus and receiver, run `npm.cmd start` in PowerShell or `npm start` on Linux. From a second terminal on the same host, read the local endpoints. The examples assume the default diagnostics bind address and port. These GET requests observe the running service. [Startup script](../package.json) · [HTTP routes](../src/http/app.ts)

```powershell
Invoke-RestMethod http://127.0.0.1:7080/health
$diag = Invoke-RestMethod http://127.0.0.1:7080/diagnostics
$diag.nozzles | Format-Table address,status,lastSuccessfulPollAt,missedStatusPolls,lastError
$diag | Select-Object lastCapture,pendingCount,oldestPendingAgeMs,pendingErrors,lastUpload,lastStatusUpload |
    ConvertTo-Json -Depth 5
```

## Verify a running station

`GET /health` reports `200` and `{"status":"ok"}` when Express can answer. For station readiness, check recent successful polls for all three addresses and a recent `lastStatusUpload` with `status: "delivered"`. An idle station with a new ledger can have `lastCapture: null` and `lastUpload: null`. `GET /diagnostics` returns `503` with `{"error":"Diagnostics unavailable"}` if it cannot read the diagnostic snapshot. Both routes set `Cache-Control: no-store`. [Diagnostic routes](../src/http/app.ts) · [Diagnostic snapshot composition](../src/server.ts)

| Field | How to interpret it |
| --- | --- |
| `serialConnected` | Whether the FCC currently has an open serial handle. |
| `nozzles[]` | One entry per configured serial address. `status` and `lastSuccessfulPollAt` hold the last valid reply and its FCC timestamp, initially `null`. `missedStatusPolls` counts consecutive unsuccessful `STATUS` polls. Three misses classify a pump as offline for PTS live status. The stored `status` can still show an earlier reply. `lastError` covers the most recent failed turn, which can include transaction read, capture or acknowledgment after a valid `STATUS`. |
| `lastCapture` | Newest committed local sale. `saleId` is the local row ID and `sourceId` is the dispenser’s original ID, including leading zeros. |
| `pendingCount` and `oldestPendingAgeMs` | Count of committed sales awaiting PTS delivery and age of the oldest pending capture. Age is `null` for an empty queue. Compare age and count over time to distinguish a brief retry from a growing backlog. |
| `pendingErrors` | Persisted failure reasons by local sale ID and pump for pending rows with a recorded error. Available after an FCC restart. |
| `lastUpload` | Latest completed sale upload outcome in this process, or `null` before one is recorded. Includes `saleId`, `pump`, `status`, `at` and `error`, with `attempt` and `nextAttemptAt` when applicable. Status is `delivered`, `retryable`, `rejected` or `storage-error`. |
| `lastStatusUpload` | In-memory result of the most recent PTS live status attempt, with `at`, `status` and `reason` on failure. Starts at `null`. The publisher waits for all three pumps to have either a valid state or an offline classification. |

Diagnostics timestamps use Unix epoch milliseconds. `end_local` in SQLite is the separate, station-local end time from the dispenser. On PowerShell, convert an epoch timestamp with `[DateTimeOffset]::FromUnixTimeMilliseconds($diag.lastCapture.capturedAt)` when a capture exists. Keep diagnostic output local and review it before sharing. [Poll state](../src/serial/poller.ts) · [Ledger diagnostics](../src/storage/sales-store.ts) · [Uploader events](../src/pts/uploader.ts) · [Live status diagnostics](../src/pts/live-status.ts)

Verify receipt delivery against a sale already approved for processing. Compare its dispenser ID, address and local `saleId`, then match the receiver’s pump, nozzle and reported end time, quantity, price and amount. During an approved restart, compare the ledger-backed `lastCapture` and pending rows before and after and wait for fresh replies from all three addresses. The in-memory poll and upload results repopulate as the workers run. [COM10 reconciliation evidence](verification/2026-11-25-com10.md) · [Restart integration tests](../tests/sale-flow.test.ts)

### Read the logs

The default console output is human-readable. Rotating files contain JSON lines under `logs/fcc.<date>.<number>.log`. The file destination rotates daily or around 10 MiB and is configured with a retention count of 14. When file logging fails it emits `logging_unavailable` through the console destination. Temporarily enable `LOG_LEVEL=debug` to follow request, reply, ignored frame and timeout events. These logs show bounded wire previews with recognized fields. [Logging destinations](../src/logging.ts) · [Wire preview rules](../src/serial/wire-log.ts) · [Serial logging](../src/serial/port.ts)

Use `fcc_started` to identify the startup profile and `serial_opened` to confirm the adapter opened. `pump_status`, `poll_failed` and `poll_recovered` show transitions. For one sale, correlate `sale_captured`, `sale_acknowledged` and `sale_delivered` by `saleId` to see local commit, dispenser release and receiver acknowledgment. The delivery worker runs independently, so the release and delivery events can appear in either order. `upload_retry` gives the reason and next attempted time. [Startup and upload events](../src/server.ts) · [Capture logging](../src/sales/capture.ts) · [Poll and release events](../src/serial/poller.ts)

On Linux with the supplied unit, use `journalctl -u dispensers-fcc.service -f` to follow current output. On PowerShell with default file logging, follow the newest file with the commands below. When the file rotates, rerun the selection to follow the new file. [Unit logging settings](../deploy/dispensers-fcc.service) · [Windows log walkthrough](../steps.md#watch-the-fcc-logs)

```powershell
$latest = Get-ChildItem -LiteralPath logs -Filter 'fcc.*.log' -File |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($latest) { Get-Content -LiteralPath $latest.FullName -Tail 30 -Wait }
```

## Deploy on Linux with systemd

The supplied unit runs `/usr/bin/node /opt/dispensers-fcc/dist/src/server.js` as the dedicated `dispensers-fcc` user and group. It reads the station map from `/etc/dispensers-fcc/station.json` and environment assignments from `/etc/dispensers-fcc/fcc.env`. The unit sets the ledger to `/var/lib/dispensers-fcc/fcc.sqlite`, the file log directory to `/var/log/dispensers-fcc`, and console format to JSON. `StateDirectory` and `LogsDirectory` provision the writable directories for the service account. [Service unit](../deploy/dispensers-fcc.service) · [systemd execution settings](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)

1. Install and build the release under the deployment account on the target host. Confirm `/usr/bin/node --version` meets the package requirement and ensure the service account can read the compiled files, migration and package dependencies. If Node is installed elsewhere, adjust `ExecStart` to its absolute path. [Runtime requirement and build](../package.json) · [Unit entry point](../deploy/dispensers-fcc.service)
2. Set up the service account, private configuration and adapter access. Use the resolved adapter’s actual group and verify that the service account can read and write the device. Set `SERIAL_PORT`, `SERIAL_BAUD`, `STATION_TIMEZONE`, `PTS_ID` and `PTS_BASE_URL` in the environment file for the installed station. Keep one active FCC on that station bus with the original ledger and identity. [Service account, permissions and install commands](../README.md#install-on-linux-with-systemd)
3. Install the unit, run `systemd-analyze verify` on it, reload systemd and enable the service during the station’s deployment window. Confirm the process, diagnostics and logs with the commands below. Validate recent polls on all three addresses and a recent live status acknowledgment from PTS. [Installation commands](../README.md#install-on-linux-with-systemd) · [Station readiness checks](#verify-a-running-station)

```sh
systemctl status dispensers-fcc.service
journalctl -u dispensers-fcc.service -n 50 --no-pager
curl --fail http://127.0.0.1:7080/health
curl --fail http://127.0.0.1:7080/diagnostics
```

The service signals its workers to stop on `SIGTERM` or `SIGINT`, waits for them, closes the serial handle and HTTP listener, then closes SQLite. The unit restarts failed processes after 3 seconds and gives a stop operation up to 15 seconds. If rolling back during a deployment, stop the service before switching the application files, preserve the current ledger and configuration, confirm the prior build accepts its schema version, then verify the same ledger and fresh polls after starting. A database restore has its own reconciliation procedure. [Service lifecycle](../src/server.ts) · [Restart and stop settings](../deploy/dispensers-fcc.service) · [systemd service settings](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html)

To roll back a schema version 3 database, stop the FCC and take a verified backup. Set `ledger` to the station's configured database path and run the command for the schema the older build expects before starting it. [Backup procedure](../README.md#back-up-restore-and-reconcile-counters)

For a build that requires schema version 2, run the following.

```sh
sqlite3 -bail "$ledger" <<'SQL'
PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;
ALTER TABLE transactions RENAME TO "transaction";
PRAGMA user_version = 2;
COMMIT;
SQL
```

For a build that requires schema version 1, run the following.

```sh
sqlite3 -bail "$ledger" <<'SQL'
PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;
ALTER TABLE transactions RENAME TO sales;
ALTER TABLE pts_controller RENAME TO ledger_identity;
PRAGMA user_version = 1;
COMMIT;
SQL
```

## Protect and inspect the ledger

SQLite stores each sale’s dispenser frame and measurement text, mapping at capture, allocated PTS identifiers, exact outgoing JSON and the two independent states of dispenser release and PTS delivery. Startup requires foreign keys, WAL mode and `synchronous=FULL`. Startup upgrades new databases and databases at version 1 or 2 to schema version 3, which stores the PTS controller ID in `pts_controller` and sales in `transactions`. A different identity or unsupported schema fails startup. Keep the ledger on local persistent station storage with a writable parent directory for its WAL and shared-memory files. [Ledger initialization](../src/storage/database.ts) · [Original SQL schema](../src/storage/migrations/001-create-sales.sql) · [Current table rename](../src/storage/migrations/003-rename-transactions.sql) · [SQLite WAL requirements](https://sqlite.org/wal.html)

For basic incident triage, open the ledger read-only through the SQLite CLI. The first query shows capture, release and delivery state for recent sales. The second shows the oldest pending row per pump. A head waiting for its next retry holds later sales of that pump while eligible heads on other pumps can proceed. Keep the database and raw upload evidence private. [Delivery selection and state updates](../src/storage/sales-store.ts) · [SQLite CLI](https://sqlite.org/cli.html)

```sh
ledger=/var/lib/dispensers-fcc/fcc.sqlite
sqlite3 -readonly -header -column "$ledger" <<'SQL'
SELECT id AS sale_id, address, source_id_raw, pump, end_local,
       release_state, delivery_state, attempt_count
FROM transactions ORDER BY id DESC LIMIT 10;

SELECT s.id AS sale_id, s.pump, s.next_attempt_at, s.last_error
FROM transactions AS s
JOIN (
  SELECT MIN(id) AS id FROM transactions WHERE delivery_state = 'pending' GROUP BY pump
) AS heads ON s.id = heads.id
ORDER BY s.pump;
SQL
```

Use the SQLite CLI’s `.backup` command to capture committed data from the running ledger, including pages still in the WAL. Store the snapshot on separate persistent storage together with the station mapping and identification. Verify each snapshot with `PRAGMA integrity_check` and record its pending count. The existing operator procedure includes copyable commands and an isolated restore drill that compares exact stored upload bytes. [Backup, restore and counter reconciliation commands](../README.md#back-up-restore-and-reconcile-counters) · [SQLite backup snapshots](https://sqlite.org/backup.html) · [WAL as part of the database state](https://sqlite.org/wal.html)

For production recovery, stop the original FCC, preserve the latest database and its WAL files together, and compare any captures since the snapshot with receipts and receiver history before starting the replacement. Keep the original identity and use a single active instance. For a dispenser replacement on an existing address, preserve the last acknowledged source ID, local `saleId`, totalizer and receipt. Check the replacement counter against the occupied range. IDs that normalize to the same source digits reuse the existing row only when the reported sale facts also match. A conflicting sale remains held by the dispenser for reconciliation. [Recovery and replacement procedure](../README.md#back-up-restore-and-reconcile-counters) · [Replay checks in the ledger](../src/storage/sales-store.ts) · [Capture before release](../src/serial/poller.ts)

## Windows serial and POS benches

Choose the lowest test layer that exercises the behavior you need. For application or protocol changes, start with the automated suite. For virtual ports, restart recovery and POS correlation, move through the bench layers below. The two-PC walkthrough in `steps.md` targets a real POS and warns that finishing a simulated sale records it and requests a paper receipt. Use the isolated station bench for practice. [Automated test entry point](../package.json) · [Two-PC POS walkthrough](../steps.md) · [Isolated bench runner](../tests/station-bench/run.mjs)

| Layer | What to run and what it exercises |
| --- | --- |
| Automated tests | `npm.cmd test` covers framing, serial deadlines and reconnects, capture and restart, retries, live status and logging with fixtures, temporary databases and loopback receivers. [Test sources](../tests/) |
| PowerShell simulator and bus | `Test-DispenserBus.ps1` owns COM10–COM13 on the all-virtual bus during its run. It uses a temporary simulator state and keeps receipts. It exercises serial commands and simulator behavior without the Node FCC process. [Simulator acceptance procedure](../README.md#start-stop-and-repeat-the-tests) · [PowerShell test](../Test-DispenserBus.ps1) |
| Compiled FCC on COM10 | The opt-in `COM10 acceptance` test runs the compiled FCC against the virtual dispensers. With no external test receiver settings, it runs a temporary local HTTP receiver and verifies capture, release, outage, restart and replay. Stop any other COM10 owner and follow the documented preparation. [Compiled FCC acceptance](../README.md#compiled-fcc-acceptance-on-com10) · [Acceptance harness](../tests/fixtures/com10-acceptance.ts) |
| Isolated POS acceptance | `node tests/station-bench/run.mjs` adds an installed `pts-system/api` checkout, Bun and local Docker Desktop with the `mysql:8.4.13` image. It provisions a fresh controller and disposable loopback database, starts the receiver with simulated fiscal receipts and printing disabled, then audits the receipts, SQLite, raw MySQL uploads and POS records. An alternate API checkout path is accepted as a positional argument. [Station bench setup](../README.md#isolated-pos-variant) · [Runner](../tests/station-bench/run.mjs) · [Independent audit](../tests/station-bench/audit.mjs) |
| Manual isolated POS | `node tests/station-bench/run.mjs --manual` prints a foreground FCC command, the isolated POS URLs and the temporary ledger path. Run the normal virtual simulator to lift and finish a test sale. Observe `/ops/pumps`, `/ops/transactions` and the FCC diagnostics, then stop the FCC before closing the bench window. [Manual exercise](../README.md#simulate-one-sale-yourself-on-com10) · [Temporary configuration](../tests/station-bench/manual.mjs) |

The regular PowerShell simulator keeps nozzle state, prices, pending sales, counters and totalizers under `%LOCALAPPDATA%\DispenserFcc\VirtualBus`. The acceptance harness uses a separate temporary state directory. Keep its `ledger.snapshot.sqlite`, `receipts.json`, `http-attempts.json` and `observations.json` together for reconciliation. The isolated POS bench additionally records `station-audit.json`. The historical COM10 verification documents five business sales from six transaction POSTs, including an identical resend after a lost reply. The Linux verification used a pseudo-terminal and identified service-manager boot and installed RS-485 turnaround as station commissioning checks. [Simulator state files](../DispenserBus.ps1) · [COM10 evidence and Linux verification](verification/2026-11-25-com10.md)
