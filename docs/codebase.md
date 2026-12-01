# Codebase guide

Dispenser FCC is a TypeScript service for a CNG station with three dispensers on one RS-485 bus. It polls each dispenser, saves completed sales in a local SQLite ledger, and uploads them to `pts-system`. The service also sends live pump status to `pts-system` and exposes two local HTTP routes for operators. A successful SQLite commit is the point at which the FCC can acknowledge a sale to the dispenser. Upload to `pts-system` can finish later. [Service entry point](../src/server.ts) · [Poller](../src/serial/poller.ts) · [Ledger](../src/storage/sales-store.ts)

Read this guide alongside [PTS and dispenser integration](pts-integration.md) for wire formats and payloads, [Operations](operations.md) for setup and deployment, and [Troubleshooting](troubleshooting.md) for incident procedures.

## System boundaries

```mermaid
flowchart LR
    subgraph FCC["Dispenser FCC process"]
        Serial["SerialBus"] <--> Poller["Poller"]
        Poller -->|"Valid STATUS and missed polls"| State["PollState"]
        Poller -->|"Completed TXN"| Capture["Parse, map and capture sale"]
        Capture -->|"Commit receipt and frozen JSON"| Ledger[("SQLite ledger")]
        Ledger -->|"Eligible pending sale"| Upload["Sale uploader"]
        Upload -->|"Store delivery result"| Ledger
        State -->|"Roster changes"| Live["Live status publisher"]
        State --> HTTP["Express diagnostics"]
        Ledger --> HTTP
        Live --> HTTP
        Upload --> HTTP
    end
    Dispensers["Three CNG dispensers"] <-->|"Addressed ASCII frames over RS-485"| Serial
    Operator["Station operator"] -->|"GET health or diagnostics"| HTTP
    Upload -->|"UploadPumpTransaction"| PTS["pts-system receiver and POS"]
    Live -->|"UploadStatus"| PTS
```

| Boundary | What travels across it | Source |
| --- | --- | --- |
| Dispenser to FCC | Per-address status and completed receipt. The FCC sends addressed requests and acknowledges a committed receipt. | [Protocol](../src/serial/protocol.ts) · [Poller](../src/serial/poller.ts) |
| FCC process to disk | Original sale facts and frame, mapping, serialized upload body, release state and delivery state. | [Migration](../src/storage/migrations/001-create-sales.sql) · [SalesStore](../src/storage/sales-store.ts) |
| FCC to `pts-system` | `POST` requests with one `jsonPTS` packet for a sale or the full live roster. | [PTS client](../src/pts/client.ts) · [Sale payload](../src/sales/pts-payload.ts) · [Live publisher](../src/pts/live-status.ts) |
| Operator to FCC | Read-only HTTP liveness and diagnostics. The FCC has no HTTP endpoint to authorize a pump, set a price, take a payment or print a receipt. | [Express app](../src/http/app.ts) |

The station bench uses a separate `pts-system/api` checkout for the receiver and POS behavior. Its fixture imports that checkout's Express app, MySQL database layer and simulated fiscal adapter. Look there when tracing transaction processing, customer matching, fiscal receipts, or the operator pages linked by the bench. [Bench receiver](../tests/station-bench/receiver.mjs) · [POS audit](../tests/station-bench/audit.mjs) · [Manual session](../tests/station-bench/manual.mjs)

## Where to start reading

1. **Read the station map and composition root.** The example maps RS-485 addresses `01`, `02` and `03` to PTS pumps 1, 2 and 3, each on nozzle 1 with grade CNG. `loadConfig` reads the environment and station file and `startService` wires the real dependencies. [Station map](../config/station.json) · [Configuration](../src/config.ts) · [Service entry point](../src/server.ts)
2. **Trace a single poll.** Start in `pollOnce` and follow `SerialBus.exchange`. Read `replyFor` to see which received frame can resolve an exchange, then read `encodeRequest` and `FrameDecoder` to see how the frame becomes bytes and back. [Poller](../src/serial/poller.ts) · [Serial port](../src/serial/port.ts) · [Codec](../src/serial/protocol.ts)
3. **Follow a sale to disk.** When `STATUS` returns `03`, follow `captureFrame`, `parseSale`, `SalesStore.capture` and `buildEnvelope`. Read the migration alongside `capture` to understand which row fields and uniqueness rules protect a replay. [Capture](../src/sales/capture.ts) · [Sale parser](../src/sales/sale.ts) · [SalesStore](../src/storage/sales-store.ts) · [Payload builder](../src/sales/pts-payload.ts) · [SQL schema](../src/storage/migrations/001-create-sales.sql)
4. **Trace the two outbound paths.** `runUploader` reads frozen sales from SQLite. `LiveStatusPublisher.run` uses snapshots from `PollState`. Both create clients through `createPtsClient` and share the HTTP acknowledgment checks in `postPacket`. [Sale uploader](../src/pts/uploader.ts) · [Live status](../src/pts/live-status.ts) · [PTS client](../src/pts/client.ts)
5. **Read a test as an executable example.** Start with the `sale-flow` test named `idle and fueling only poll, completion makes a committed sale visible at the ACK write`. It exercises the three status branches and checks that another SQLite connection can see the committed row at the moment the FCC writes `ACK_TXN`. [Sale flow tests](../tests/sale-flow.test.ts)

## How the service starts and stops

The production command in `package.json` starts `dist/src/server.js`. `npm run build` compiles the TypeScript under `src/` and `tests/` and copies the SQL migration to its compiled location. The program uses ESM. A TypeScript import such as `./config.js` points to the file produced from `config.ts`, so source searches should target the `.ts` file. `npm run dev` runs TypeScript watch mode. [npm scripts](../package.json) · [TypeScript configuration](../tsconfig.json)

```mermaid
flowchart TD
    Main["main initializes logging"] --> Config["Load and validate station settings"]
    Config --> Ledger["Open SQLite, migrate and bind PTS identity"]
    Ledger --> Compose["Create store, status state, serial bus and PTS client"]
    Compose --> Listen["Bind local Express HTTP listener"]
    Listen --> Poll["Poll configured serial addresses"]
    Listen --> Live["Publish live roster"]
    Listen --> Sales["Upload pending sales"]
    Poll --> Stop["Signal, unexpected worker exit or listener failure"]
    Live --> Stop
    Sales --> Stop
    Stop --> Abort["Abort and wait for workers"]
    Abort --> Close["Close serial, HTTP and SQLite"]
```

- `main` sets up logging and reads configuration. `startService` validates the supplied settings again, opens the ledger, assembles the workers and waits for the HTTP listener to bind. At this point the serial object exists, but it opens its native handle on the first exchange. A bad configuration or occupied diagnostics port prevents serial polling. [Startup implementation](../src/server.ts) · [Serial transport](../src/serial/port.ts) · [Startup tests](../tests/sale-flow.test.ts)
- `runPoller`, `LiveStatusPublisher.run` and `runUploader` share an `AbortSignal` and run independently. A missed poll is handled per serial turn. An unavailable receiver records a failed upload attempt or schedules another sale attempt. A worker that stops unexpectedly brings the service down through `finished`. [Worker setup](../src/server.ts) · [Poll loop](../src/serial/poller.ts) · [Sale worker](../src/pts/uploader.ts) · [Status worker](../src/pts/live-status.ts)
- SIGTERM and SIGINT call the same stop path. It aborts and waits for workers before closing the serial bus, the HTTP server and SQLite. The process closes the logging stream after service shutdown. Tests can inject a `SerialBus` and logger through `startService` without going through `main`. [Service lifecycle](../src/server.ts)

## Follow a poll and a sale

```mermaid
sequenceDiagram
    participant P as Poller
    participant D as Dispenser
    participant S as SQLite sales store
    participant U as Sale uploader
    participant R as pts-system
    P->>D: STATUS
    D-->>P: 03 (sale ready)
    P->>D: GET_TXN
    D-->>P: TXN with original TXN_ID
    P->>S: Validate, map and commit the receipt and body
    S-->>P: Committed sale or verified replay
    par Dispenser release
        P->>D: ACK_TXN with original TXN_ID digits
        D-->>P: ACK_OK
        P->>S: Mark release confirmed
    and Independent PTS delivery
        U->>S: Claim the due pump head and read its stored body
        U->>R: POST transaction packet
        alt Matching HTTP 200 acknowledgment
            R-->>U: Message OK for the request packet
            U->>S: Mark delivery complete
        else Failed request or invalid acknowledgment
            U->>S: Keep the body pending and schedule retry
        end
    end
```

### Serial exchange and poll cadence

`runPoller` iterates `config.mappings` in file order. It aims for two seconds between the start of consecutive turns across the bus. Each turn completes before the next one starts. A turn that takes longer than two seconds advances to the next address without sending catch-up polls. A `STATUS` of `01` or `02` stops the serial turn after `STATUS`. A `03` adds `GET_TXN` and, after successful capture, `ACK_TXN`. [Poll scheduling and branch logic](../src/serial/poller.ts) · [Cadence test](../tests/sale-flow.test.ts)

`exchange` allows one request in flight. It opens a port configured for 8 data bits, even parity, 1 stop bit and no flow control. It starts listening before writing and requires both a matching reply and completion of the driver's `drain`. By default the 1 s exchange deadline covers opening, waiting for quiet, writing, draining and receiving. Malformed and unrelated frames are ignored. After a timeout, stale bytes extend a 100 ms quiet window when applicable. Disconnects back off between 1 and 30 seconds, and a replacement connection must establish a fresh `STATUS` before the poller continues a sale exchange. [Serial port](../src/serial/port.ts) · [Transport tests](../tests/protocol.test.ts)

### Capture and replay

`parseSale` validates the source ID, date, time and four decimal measurements. It makes two forms of the source ID. The original string is used for the dispenser acknowledgment and the normalized digit string is used for the local uniqueness key. Date and time become a local wall-clock value without a UTC suffix. The amount and totalizer come from the dispenser. Parsed measurements remain strings in SQLite, while `buildEnvelope` requires values that can round-trip through JSON as numbers without decimal loss. [Sale parser](../src/sales/sale.ts) · [Payload builder](../src/sales/pts-payload.ts)

`SalesStore.capture` uses `BEGIN IMMEDIATE` to check identity, find a matching existing sale or insert the new sale with its exact POST body. A repeat with the same facts reuses the existing row and preserves its original payload and mapping. A repeated source ID with different facts, a bad receipt or a failed commit stops that turn before the FCC sends `ACK_TXN`. This leaves the receipt available on the dispenser for another poll or reconciliation. [Capture transaction](../src/storage/sales-store.ts) · [Database helper](../src/storage/database.ts) · [Capture tests](../tests/capture.test.ts)

Each sale has four identifiers that are used for different lookups.

| Identifier | Meaning |
| --- | --- |
| `transactions.id` and diagnostic `saleId` | Monotonic local capture number. Search the FCC ledger and sale events with this number. |
| `source_id_raw` and `source_id_normalized` | Dispenser ID as received and its normalized form. Source uniqueness uses `pts_id`, `address` and the normalized ID, so different addresses may report the same counter. |
| `pts_transaction` | Number sent as `Data.Transaction`. The store prefers the source number when it fits `1–65535` and is free for that PTS controller, pump and end time. Otherwise it allocates a free number in that range. |
| `packet_id` | `Packets[0].Id` in the frozen sale envelope. It cycles through `1–65535` and correlates the request and acknowledgment. The POS can show its own business transaction ID. |

For a fixture with dispenser ID `0001050`, the ACK uses `TXN_ID=0001050`, the uniqueness lookup uses `1050`, and PTS `Data.Transaction` can be `1050` if available. The local sale ID and packet ID depend on the ledger sequence. [Allocation](../src/storage/sales-store.ts) · [Uniqueness constraints](../src/storage/migrations/001-create-sales.sql) · [Padded-ID test fixture](../tests/fixtures/serial.ts) · [POS audit](../tests/station-bench/audit.mjs)

### Dispenser release and PTS delivery

Release and delivery have distinct ledger fields. Verify both when following a reported sale.

| State field | Values and transitions |
| --- | --- |
| `release_state` | Starts `pending`. Becomes `confirmed` on a valid `ACK_OK`. Becomes `observed` if a later non-`03` status or a newer sale at that address proves the dispenser moved on while an older capture still showed `pending`. |
| `delivery_state` | Starts `pending`. Becomes `delivered` only when the client receives a valid PTS acknowledgment and the FCC records it. Failure retains the same body and updates the due time and error. |

A lost `ACK_OK` can be resolved by polling again. If the dispenser still holds the sale, capture recognizes the replay and the FCC tries the ACK again. If the dispenser has moved on, a fresh status or newer transaction can settle the release as `observed`. If the PTS response is lost after the receiver processes a sale, the uploader sends the same stored body again. Receiver deduplication determines whether those attempts become one POS sale. [Release implementation](../src/storage/sales-store.ts) · [Lost ACK tests](../tests/sale-flow.test.ts) · [Byte-identical upload replay tests](../tests/uploader.test.ts) · [Recorded end-to-end evidence](verification/2026-11-25-com10.md)

`beginDelivery` selects the oldest pending row for each mapped pump from its frozen sale data. A later sale on that pump waits behind this head, even if the head is in backoff. Eligible heads rotate by pump so another pump can make progress. `uploadNext` marks a delivered row or records another attempt. Transient failures use exponential jitter up to 60 seconds. Rejected sales stay pending and retry after five minutes. `runUploader` waits 500 ms when no row is due or a local write fails. [Queue SQL](../src/storage/sales-store.ts) · [Retry loop](../src/pts/uploader.ts) · [Queue tests](../tests/uploader.test.ts)

## Follow a live status update

`PollState` is indexed by RS-485 address. It stores the last valid status and its timestamp, counts consecutive `STATUS` misses and records the error from the latest failed turn. If `STATUS` succeeds and `GET_TXN`, capture or `ACK_TXN` fails, the last status is still current and `lastError` can be populated. Three missed `STATUS` polls classify the address offline for the PTS roster. A valid `STATUS` resets the counter and can trigger a recovery snapshot even if the returned status code equals the previous one. [PollState and pollOnce](../src/serial/poller.ts)

`LiveStatusPublisher.update` waits until all three addresses can be classified, then groups mapped pump IDs into idle, filling, end-of-transaction and offline entries. The filling and completion groups also carry mapped nozzle IDs. The publisher sends transitions in sequence and refreshes the latest roster on a five-second heartbeat. Failed delivery clears queued transitions and lets the next heartbeat send the current snapshot. These snapshots and the latest status upload outcome are kept in memory. The SQLite queue remains dedicated to completed sales. [Live status publisher](../src/pts/live-status.ts) · [Live status tests](../tests/live-status.test.ts)

## HTTP routes and diagnostics

| Direction | Method and path | Behavior |
| --- | --- | --- |
| Into FCC | `GET /health` | HTTP 200 with `{"status":"ok"}` while the server answers. Use diagnostics to check the serial link or delivery queue. |
| Into FCC | `GET /diagnostics` | HTTP 200 with a local snapshot. Exceptions while reading the snapshot produce 503 with `{"error":"Diagnostics unavailable"}`. Both routes set `Cache-Control: no-store`. |
| From FCC to `pts-system` | `POST /api/v1/transactions` | One `UploadPumpTransaction` packet using the exact body stored at capture. |
| From FCC to `pts-system` | `POST /api/v1/pump_status` | One `UploadStatus` packet with the full classified roster. |

The local routes have no authentication middleware and bind to loopback by default. The outbound client appends the path to `PTS_BASE_URL` after stripping trailing slashes, preserving a configured URL prefix. It sends `Content-Type: application/json` and no `Authorization` header. It uses a five-second deadline and checks for HTTP 200 and one `jsonPTS` packet with the requested type, matching packet ID and `Message: "OK"`. [Express routes](../src/http/app.ts) · [Configuration defaults](../src/config.ts) · [PTS client](../src/pts/client.ts) · [HTTP client assertions](../tests/uploader.test.ts)

| Field | Source and interpretation |
| --- | --- |
| `serialConnected` | `SerialBus.connected` reflects whether the current native handle is open. Check per-address poll ages to verify replies. |
| `nozzles` | `PollState.snapshot` returns each address, last valid `status`, `lastSuccessfulPollAt`, `missedStatusPolls` and `lastError`. An offline nozzle can retain its last valid status. |
| `lastCapture` | Latest committed row by local sale ID with pump, address, original source ID and capture time. Survives restarts. |
| `pendingCount`, `oldestPendingAgeMs`, `pendingErrors` | Current persisted sale backlog, age of its oldest capture or `null`, and recorded errors keyed by local sale ID and pump. |
| `lastUpload` | Last sale upload event in this process. Includes outcome, time and affected sale and pump when known. Retry events can carry the next attempt time. |
| `lastStatusUpload` | Last live status delivery result in this process. Its time and error help distinguish a publisher issue from fresh local serial status. |

Numeric diagnostics timestamps are Unix epoch milliseconds. `nozzles.lastError` records local poll error text. Console `poll_failed` messages use a summarized reason, PTS upload errors are bounded to specific reason strings, and `wirePreview` redacts unrecognized payload content. Keep diagnostics and raw receipt evidence within the station's operational access boundary. [Diagnostics assembly](../src/server.ts) · [Database diagnostics](../src/storage/sales-store.ts) · [Poll logging](../src/serial/poller.ts) · [Wire previews](../src/serial/wire-log.ts)

## Source map

| File | Responsibility and useful entry points |
| --- | --- |
| [`src/server.ts`](../src/server.ts) | `main`, `startService`, worker lifecycle, diagnostics composition and sale upload operational events. |
| [`src/config.ts`](../src/config.ts) | `Config`, `PumpMapping`, `loadConfig` and `validateConfig`. Validates environment settings, receiver URL, timezone and exactly three unique addresses and pumps. |
| [`src/logging.ts`](../src/logging.ts) and [`src/types/pino-roll.d.ts`](../src/types/pino-roll.d.ts) | `createFccLogging` configures Pino console, rotation and redaction. The declaration describes the `pino-roll` API used by TypeScript. |
| [`src/http/app.ts`](../src/http/app.ts) | `createApp` with a supplied `readDiagnostics` callback. Owns the local HTTP routes. |
| [`src/serial/protocol.ts`](../src/serial/protocol.ts) | `encodeRequest`, incremental `FrameDecoder`, and status labels. Owns bytes, format and checksum validation. |
| [`src/serial/port.ts`](../src/serial/port.ts) | `SerialBus.exchange`, reply matching, timeouts, driver handle ownership and reconnects. `createPort` substitutes a transport in tests. |
| [`src/serial/poller.ts`](../src/serial/poller.ts) | `runPoller`, `pollOnce` and `PollState`. Owns address rotation, sale workflow and live observations. |
| [`src/serial/wire-log.ts`](../src/serial/wire-log.ts) | `wirePreview` builds short, printable debug previews of known frames and masks other data. |
| [`src/sales/sale.ts`](../src/sales/sale.ts) | `SourceSale`, `parseSale` and `ptsNumber`. Owns source-field validation and numeric fidelity. |
| [`src/sales/capture.ts`](../src/sales/capture.ts) | `captureFrame` picks the configured mapping, delegates to the store, logs new captures and returns the original ACK token. |
| [`src/sales/pts-payload.ts`](../src/sales/pts-payload.ts) | `buildEnvelope` converts a normalized sale to the frozen single-packet JSON and enforces the 256 KiB envelope ceiling. |
| [`src/storage/database.ts`](../src/storage/database.ts) | `openLedger`, `immediateTransaction` and `bindLedgerIdentity` establish WAL and `synchronous=FULL`, migrate, and bind a single PTS controller identity. |
| [`src/storage/migrations/001-create-sales.sql`](../src/storage/migrations/001-create-sales.sql) | Schema version 1 tables, constraints and indexes for sale identifiers, pending deliveries and dispenser release lookups. |
| [`src/storage/migrations/002-rename-tables.sql`](../src/storage/migrations/002-rename-tables.sql) | Schema version 2 renames the tables to `pts_controller` and `"transaction"`. |
| [`src/storage/migrations/003-rename-transactions.sql`](../src/storage/migrations/003-rename-transactions.sql) | Schema version 3 renames `"transaction"` to `transactions`. |
| [`src/storage/sales-store.ts`](../src/storage/sales-store.ts) | `SalesStore` implements capture and replay, transaction-number allocation, release observations, delivery queue and ledger diagnostics. |
| [`src/pts/client.ts`](../src/pts/client.ts) | `createPtsClient`, `postSale` and internal `postPacket`. Owns URL construction, HTTP timeout, reply validation and response classification. |
| [`src/pts/uploader.ts`](../src/pts/uploader.ts) | `uploadNext`, `runUploader`, `UploadEvent`, and injectable retry clock. Owns delivery attempts, retry timing and result events. |
| [`src/pts/live-status.ts`](../src/pts/live-status.ts) | `LiveStatusPublisher`. Owns roster grouping, transition queue, heartbeat, retry behavior and timezone formatting for snapshots. |

### Configuration, deployment and bench files

| Location | How to use it when reading |
| --- | --- |
| [`.env.example`](../.env.example), [`config/station.json`](../config/station.json), [`deploy/dispensers-fcc.service`](../deploy/dispensers-fcc.service) | Trace values from local launch or the Linux service unit into `loadConfig`. Use the operations guide to reconcile the baud-rate examples before configuring a station. |
| [`DispenserBus.ps1`](../DispenserBus.ps1) | Windows virtual dispensers with persistent JSON state. Read `Invoke-LocalControl` for simulated lift and finish, and `Get-Reply` for virtual wire commands. The simulator implements `SET_PRICE`; the production FCC request encoder allows `STATUS`, `GET_TXN` and `ACK_TXN`. |
| [`Test-DispenserBus.ps1`](../Test-DispenserBus.ps1) and [`Dispenser-Bus-FCC.ptp`](../Dispenser-Bus-FCC.ptp) | PowerShell verifies the all-virtual topology before testing the simulator. The Docklight project provides manual bus exchanges. [`Dispenser-01-RS485.ptp`](../Dispenser-01-RS485.ptp) and [`Dispenser-3Pump-Idle.ptp`](../Dispenser-3Pump-Idle.ptp) are other Docklight bench profiles. |
| [`tests/fixtures/`](../tests/fixtures/) | `serial.ts` supplies a serial `TestPort` and canned `TXN` replies. `capture-crash.ts` pauses a child process at capture boundaries. The COM10 fixtures probe the virtual bus, run compiled FCC acceptance, relay HTTP attempts and check receiver results. |
| [`tests/station-bench/`](../tests/station-bench/) | `run.mjs` orchestrates an isolated receiver and disposable loopback MySQL. `control.ps1` starts or stops it, `receiver.mjs` wires the sibling app, `audit.mjs` compares stored results, and `manual.mjs` keeps an isolated bench available for a manual sale. |
| [Forecourt Automation Protocol](../FORECOURT%20AUTOMATION%20PROTOCOL.pdf) | Dispenser-side protocol reference. Read the codec tests alongside the PDF examples to see which checksum rule the running FCC applies. |
| [Original design](superpowers/specs/2026-11-25-sales-only-fcc-design.md) and [implementation plan](superpowers/plans/2026-11-25-sales-only-fcc.md) | Historical rationale and exploratory reading. Use current `src/` and tests to confirm behavior that evolved, such as live status and upload headers. |
| [COM10 verification](verification/2026-11-25-com10.md) and [station walkthrough](../steps.md) | Historical bench evidence and hands-on walkthrough for reproducing a station scenario with the relevant topology and versions. |

Start searches in `src` and `tests`. The build copies code to `dist`, and `.superpowers` contains snapshots and review artifacts with earlier copies of `src`. Local configuration, logs and SQLite files are station data. [Build configuration](../tsconfig.json) · [Ignored files](../.gitignore)

```powershell
rg --files src tests config deploy
rg -n 'startService|runPoller|runUploader|LiveStatusPublisher' src tests
rg -n 'captureFrame|confirmRelease|observeRelease|beginDelivery|markDelivered' src tests
```

## Tests to read and run

The default `npm test` rebuilds the project and runs the compiled `*.test.js` files with Node's test runner. The typical tests use fake serial transports, temporary SQLite files and loopback HTTP servers. The COM10 acceptance case is opt-in and uses the virtual Windows test bus. Use the [bench instructions](../README.md#compiled-fcc-acceptance-on-com10) for prerequisites and the [isolated POS variant](../README.md#isolated-pos-variant) for a run against the sibling receiver. [npm test command](../package.json) · [COM10 opt-in](../tests/sale-flow.test.ts)

| Suite | What it proves |
| --- | --- |
| [Protocol](../tests/protocol.test.ts) | Checksum, frame boundaries, literal terminators, reply matching, stale bytes, timeouts and native handle recovery. |
| [Capture](../tests/capture.test.ts) | Source validation, decimal fidelity, exact payload mapping, envelope size, schema and identity, replay conflicts and rollback. |
| [Sale flow](../tests/sale-flow.test.ts) | Commit-before-ACK, failed capture, lost ACK, crash recovery, polling cadence, service startup and receiver outage recovery. |
| [Uploader](../tests/uploader.test.ts) | Outbound HTTP method and headers, response validation, deadlines, byte-identical retries, pump fairness, backoff and shutdown. |
| [Live status](../tests/live-status.test.ts) | Complete roster, offline threshold and recovery, short transitions, heartbeat and behavior after a failed status upload. |
| [Poll logging](../tests/poll-logging.test.ts) and [logging](../tests/logging.test.ts) | Useful event transitions, serial trace distinctions, rotation, credential redaction and console fallback. |

For one reading exercise, run the commit-before-ACK test and open it beside `pollOnce` and `SalesStore.capture`. The test's injected response function is the point where a real dispenser would answer. Its second SQLite connection verifies the ordering across the two independent boundaries.

```powershell
npm.cmd run build
node --test '--test-name-pattern=idle and fueling only poll' dist/tests/sale-flow.test.js
```

To trace an incident from an operator report, open `/diagnostics`, identify the first boundary that stopped advancing, and follow the corresponding source and test in the tables above. For example, a recent `03` plus a stale `lastCapture` places investigation in `GET_TXN`, sale parsing or SQLite. A recent `lastCapture` plus increasing `oldestPendingAgeMs` points to the delivery queue and its recorded errors. [Troubleshooting runbook](troubleshooting.md)
