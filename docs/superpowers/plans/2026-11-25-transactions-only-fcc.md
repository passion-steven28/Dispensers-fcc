# Sales-only FCC implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Collect completed CNG sales from three dispensers, release each dispenser after a durable local save, and deliver every sale once in the existing POS, including across outages and restarts.

**Architecture:** One Node.js process runs a sequential serial poller, an independent HTTP uploader, and a read-only Express diagnostics API. One SQLite row holds both the original sale and the exact request to deliver. HTTP delivery is at least once. Reusing the same transaction identity and payload lets the existing receiver record one business sale.

**Tech stack:** TypeScript, npm, Node 24 LTS, Express 5, SerialPort 13, built-in `node:sqlite`, `fetch` and `node:test`. Use a patched 24.x runtime on the target. The Windows bench has 24.12.0, where the SQLite module emits an experimental warning. Lock the tested dependency versions in `package-lock.json`. [Node SQLite API](https://nodejs.org/download/release/v24.12.0/docs/api/sqlite.html) · [SerialPort stream API](https://serialport.io/docs/api-stream/)

**Spec:** [Approved sales-only FCC design](../specs/2026-11-25-transactions-only-fcc-design.md). Use it alongside the [dispenser protocol, pp. 3–8](../../../FORECOURT%20AUTOMATION%20PROTOCOL.pdf), [bench guide](../../../README.md) and [existing PTS receiver](../../../../pts-system/api/src/controllers/uploads.controller.ts).

Implementation and virtual-bench acceptance completed on 25 November 2026. The physical station adapter check below is open. See the [COM10 and Linux verification record](../../verification/2026-11-25-com10.md).

## Global constraints

- Three addresses, initially `01/02/03` → pumps `1/2/3`, each with nozzle `1`. One shared port at 19200, 8E1, flow control off. Space scheduled polls 500 ms apart by default. Allow one pending serial exchange.
- The FCC sends `STATUS`, `GET_TXN` and `ACK_TXN`. Its only PTS upload is `UploadPumpTransaction` at `POST /api/v1/transactions`. Live status stays local. Price reads come from the completed sale. Customer matching, history and receipts belong to the existing POS.
- Persist source facts, business identity, exact JSON and pending state in one durable SQLite transaction **before** writing `ACK_TXN`. A network outage must allow the next sale on the same dispenser.
- Preserve original dispenser-local end time and measurements. Quantities are kg, unit price is TSh/kg and amount is TSh. The current Flutter detail screen labels the quantity `L`; numeric comparisons for these pumps use kg.
- Support a configurable Windows or Linux serial device. Production uses one service instance, its own local ledger and a stable, dedicated PTS identity. Keep credentials out of source, test evidence and diagnostics.

## Review focus

| Condition | Expected result | Test owner |
| --- | --- | --- |
| Echoed request, split CRLF or reply from a previous nozzle | Only a valid reply for the active exchange can advance the sale | Tasks 1 and 4 |
| Long or zero-padded source ID, or two sales competing for a PTS number | Preserve the original ACK token and allocate one stable PTS number per sale | Tasks 2 and 3 |
| Power interruption on either side of the capture commit | Restart produces one local sale and releases only a reread, durably captured sale | Tasks 3 and 4 |
| Receiver saves the POST and the response disappears | Replay the same bytes and verify one business sale in POS history | Tasks 5 and 7 |
| Oldest sale on one pump is rejected while another pump keeps selling | Keep the rejected row, preserve that pump's order, and deliver the other pump's sales | Task 5 |

## Files and responsibilities

Paths below are relative to `Dispensers-fcc/`. Keep the existing simulator, Docklight profiles, media and design in place.

```text
src/
  server.ts                          start, supervise and stop the three runtime components
  config.ts                          load and validate environment and station mapping
  serial/port.ts                     own the port, match replies and enforce deadlines
  serial/protocol.ts                 frame assembly, XOR, request encoding and reply parsing
  serial/poller.ts                   rotate addresses and perform capture/release
  sales/sale.ts                      parse source identity, date/time and decimal facts
  sales/pts-payload.ts               map one sale to the existing PTS contract
  sales/capture.ts                   validate a TXN and obtain its durable capture result
  storage/database.ts                open SQLite, migrate and verify durability settings
  storage/sales-store.ts             capture, deduplication, release, delivery and queue queries
  storage/migrations/001-create-sales.sql
  pts/client.ts                      Basic-auth POST and matching PTS acknowledgment
  pts/uploader.ts                    per-pump ordering, retries and fair scheduling
  http/app.ts                        GET /health and GET /diagnostics
config/station.example.json          three address/pump/nozzle/grade mappings
tests/
  protocol.test.ts                   byte stream, checksum and exchange tests
  capture.test.ts                    source mapping, real SQLite, identity and rollback
  uploader.test.ts                   HTTP contract, ordering and interrupted delivery
  sale-flow.test.ts                  service, recovery and opt-in Windows COM10 acceptance
deploy/dispensers-fcc.service        Linux service definition
.env.example                         runtime settings without secrets
.gitignore                           local config, credentials, ledgers and generated output
package.json, package-lock.json      runtime, dev dependencies and commands
tsconfig.json                        strict NodeNext build
README.md                            retain bench instructions and add FCC runbooks
```

Each task ends at an independently verifiable checkpoint. If executing in a Git checkout, commit the listed files at each green checkpoint. The current workspace has no Git repository.

## Task 1 — Decode and encode the dispenser wire protocol

**Files:** Create `package.json`, `package-lock.json`, `tsconfig.json`, `.gitignore`, `src/serial/protocol.ts` and `tests/protocol.test.ts`.

**Interfaces:** Export `encodeRequest(address, command, data = ''): Buffer` restricted to the three FCC commands, and `FrameDecoder.push(chunk: Buffer): Frame[]`. A valid `Frame` carries `address`, `command`, `data` and the original ASCII `raw` including CRLF. Expose a diagnostic for a discarded invalid frame.

- [x] Set up npm, strict TypeScript NodeNext, ESM with relative `.js` imports, `rootDir: "."`, `outDir: "dist"`, and a `build` script invoking `tsc`. The `test` script builds then runs `node --test "dist/tests/*.test.js"`. Use the same commands on Windows and Linux.
- [x] Write `decodes fueling across a split CRLF`. Feeding `:01|STATUS|02|17\r` then `\n` yields zero frames then one frame with data `02`. A combined pair of valid frames yields two in order. The page 5 value `6B`, a non-ASCII byte and an oversized unterminated frame yield no valid frames. A subsequent good frame still parses.
- [x] Run `npm test`; confirm the missing codec makes the new test fail. Implement the byte-level ASCII/XOR rule from page 4, bound retained frame data to 4096 bytes and resynchronize at the next complete valid frame. Include the pipe before an empty data field in the XOR. Encode ACK data exactly as `TXN_ID=<original digits>`.
- [x] Run `npm test`; expect the protocol tests to pass, including byte-for-byte request fixtures independently computed from the PDF. Checkpoint: **encode and decode dispenser frames**.

## Task 2 — Validate configuration and map a completed sale

**Files:** Create `src/config.ts`, `src/sales/sale.ts`, `src/sales/pts-payload.ts`, `config/station.example.json`, `.env.example` and `tests/capture.test.ts`.

**Interfaces:** `loadConfig(env): Config` reads `STATION_CONFIG` and validates settings before opening any resources. `parseSale(frame: Frame): SourceSale` retains the address, original ID digits, normalized ID, local end time, four decimal strings and raw frame. `buildEnvelope(sale, mapping, ptsId, packetId, transaction): string` serializes one complete request.

- [x] Pin the PDF fixture. For `TXN_ID=1050;DATE=250215;TIME=113045;VOL=12.64;PRICE=321;AMT=4058;TOT_VOL=1538970.98;`, assert `DateTime === "2025-02-15T11:30:45"`, and numeric `Volume=12.64, Price=321, Amount=4058, TotalVolume=1538970.98`. Deep-compare the full object with the spec example, including its exact field set.
- [x] Add cases for leap day, invalid calendar/clock values, missing and duplicated required fields, an unsafe decimal round trip, and source ID `0001050`. Assert preservation of the source strings, normalization of its key to `1050`, and retention of `0001050` for the ACK. Duplicate mappings or invalid PtsId must fail configuration.
- [x] Run `npm test` and observe the new assertions fail. Implement semicolon-delimited field parsing, strict unsigned decimal and digit validation, calendar validation for 2000–2099, and equality of normalized source and serialized JSON numeric values. Use decimal text for source IDs and measurements. Never compute the charged amount from the other fields.
- [x] Configure `SERIAL_PORT`, `SERIAL_BAUD`, `STATION_CONFIG`, `STATION_TIMEZONE`, `PTS_ID`, `PTS_BASE_URL`, `PTS_USERNAME`, `PTS_PASSWORD`, `SQLITE_PATH`, `HTTP_HOST` and `HTTP_PORT`. Example defaults include `Africa/Dar_es_Salaam`, `127.0.0.1:7080`, and grade `1/CNG`. Require exactly three distinct two-digit addresses 01–99 and three distinct pumps 1–100, nozzle 1–6, a configured grade, and a 1–24 character hexadecimal controller ID normalized to uppercase. Show `COM10`, a stable Linux device path and a production HTTPS receiver URL in the example.
- [x] Run `npm test`; expect all fixture values and startup rejection cases to pass. Checkpoint: **map source sales and validate station configuration**.

## Task 3 — Commit the sale and its upload atomically

**Files:** Create `src/storage/database.ts`, `src/storage/migrations/001-create-sales.sql`, `src/storage/sales-store.ts`, `src/sales/capture.ts`. Extend `tests/capture.test.ts` and the build in `package.json`.

**Interfaces:** `openLedger(path): DatabaseSync`; `SalesStore.capture(sale, mapping, ptsId): {saleId, isReplay}` returns only after commit, and throws on conflict or persistence failure. `captureFrame(store, frame, config): {saleId, ackToken}` combines Task 2 validation with this transaction. `confirmRelease(saleId)` records a matched ACK. `observeRelease(ptsId, address)` retires outstanding releases on an observed idle/fueling nozzle.

- [x] Write file-backed tests: opening twice applies migration 001 once; a repeated record survives close/reopen as one row with identical envelope bytes; source ID 1050 on pumps 1 and 2 creates two rows. Repeating one ID with a changed amount throws and preserves the original. Changing the active grade mapping before reread still returns the frozen capture.
- [x] Test an out-of-range source ID above JS safe integer range, a receiver-key collision on the same pump/end time, and packet ID wrap after 65535. Assert the original digits for the ACK, a unique business number in 1–65535, and the same assigned number on replay. Simulate write/commit failure and `SQLITE_FULL` on a disposable ledger and assert zero partial rows. Never fill the host disk.
- [x] Run `npm test` and confirm these tests fail. Create one `sales` table with integer capture ID, controller/source address, raw and normalized source ID, raw frame, sale-local end time, four source decimal strings, pump/nozzle/grade, PTS transaction, packet ID and frozen body. Include capture UTC, release state/time, delivery state/time, attempt count, next due time and last sanitized error. Index pump and capture order for undelivered rows.
- [x] Enforce unique `(pts_id,address,source_id_normalized)` and `(pts_id,pump,pts_transaction,end_local)`. Under `BEGIN IMMEDIATE`, compare decoded source facts on replay. For a new sale, reserve the next capture ID, derive `packetId = 1 + ((saleId - 1) % 65535)`, prefer the representable original business number, otherwise take the smallest free 1–65535 for that pump/time. Exhaustion rolls back. Insert the completed row and pending state before commit. A new, distinct committed record can retire an older outstanding release on that address.
- [x] Enable and read back `journal_mode=WAL` and `synchronous=FULL` on the writer connection. Run versioned migrations transactionally; refuse an unknown newer schema or an unexpected controller identity in an existing ledger. Resolve migration SQL relative to the compiled module and copy it to `dist/src/storage/migrations/` during the build using Node filesystem APIs.
- [x] Run `npm test` and open a fresh file from a working directory outside the source tree using the built module. Expect migration version 1, WAL/FULL, stable IDs after reopening and no uncommitted sale. Checkpoint: **persist a replayable sale before release**. [SQLite durability settings](https://www.sqlite.org/pragma.html#pragma_synchronous)

## Task 4 — Poll three addresses and release only captured sales

**Files:** Create `src/serial/port.ts`, `src/serial/poller.ts` and `tests/sale-flow.test.ts`. Extend `tests/protocol.test.ts`; add the runtime `serialport` dependency and lockfile entry.

**Interfaces:** `SerialBus.exchange(address, command, data, signal): Promise<Frame>` resolves the expected valid reply or rejects on device error, disconnect or deadline. `pollOnce(address, bus, store, config, signal): Promise<void>` runs one bounded turn. `runPoller(bus, store, config, signal): Promise<void>` rotates the configured addresses and publishes local snapshots.

- [x] Write a fake-transport test recording every write. With statuses `01,02,03`, expect respectively poll only, poll only, and `STATUS → GET_TXN → ACK_TXN`. At the instant of the ACK write, an independent SQLite connection must already see the pending row and frozen payload. Invalid TXN and failed commit must produce zero ACK writes. Assert the next nozzle still receives its poll.
- [x] Exercise a silent nozzle, a split frame, a wrong address, an echoed empty STATUS, a stale reply after a deadline, and a disconnect/reconnect. For lost `ACK_OK`, test both possible outcomes on the next poll: identical pending record → repeat its original ACK; idle/fueling → observe release. Also present a newer record and assert that only its ID is acknowledged.
- [x] Run `npm test` to see the new scenarios fail. Implement 8E1, no flow control, one exchange at a time, reply matching armed **before** writing, write/drain handling and one total exchange deadline (initially 1 s). Match address, verb and reply shape, including empty `ACK_OK`. Ignore bus echoes. On deadline discard partial input and quarantine late bytes through a bounded quiet interval before the next exchange. Give each nozzle a turn even when another times out. Reopen a lost port with bounded 1–30 s backoff.
- [x] Implement the poller using `captureFrame`. Mark release only after a matching response or a fresh observation. Use one turn scheduler with no overlapping ticks or catch-up bursts. Test the 500 ms spacing with a controlled clock. Publish the most recent status, last successful poll time and last error per address. HTTP work stays off this path.
- [x] In `sale-flow.test.ts`, interrupt a **test child process** inside an uncommitted capture and again after commit before the first ACK write. Use a SQLite test hook/fixture and an injected transport barrier, with the parent terminating the test child at each barrier. Reopen the same ledger against the same pending record and run the real recovery path. Expect one sale, one immutable payload and eventual idle in each case. Keep crash controls in the tests.
- [x] Run `npm test`; require all recovery cases and fairness checks to pass. Checkpoint: **poll and safely release three dispensers**.

## Task 5 — Deliver pending sales to the PTS receiver

**Files:** Create `src/pts/client.ts`, `src/pts/uploader.ts` and `tests/uploader.test.ts`. Extend `src/storage/sales-store.ts`.

**Interfaces:** `postSale(body, config, signal): Promise<DeliveryResult>` returns success, retryable failure or persistent rejection with a sanitized reason. A configured client binds `config` to this function. `uploadNext(store, client, clock, signal): Promise<boolean>` attempts at most one eligible pump head. `runUploader(store, client, clock, signal): Promise<void>` allows one request in flight and persists the result.

- [x] Start a loopback HTTP receiver in the test. Record path, method, auth presence and body bytes. Assert Basic credentials match the test account, content type is JSON and the only POST is `/api/v1/transactions`. Return HTTP 200 with one `jsonPTS` packet matching the request's `Id`, `Type` and `Message: "OK"`. Test wrong ID/type, wrong packet count, malformed body and timeout; each leaves the sale pending.
- [x] Have the receiver commit a business key and close the socket without replying. Restart the uploader with the same ledger. Assert identical request bytes twice, a single receiver business row, and a single local delivered row. Cover a process stopping after receipt of OK but before recording local delivery. Verify a 401/400 for pump 1 holds its second sale while pump 2 delivers, and that 429/5xx retries survive a restart.
- [x] Run `npm test` and observe the new cases fail. Implement authenticated POST of the **stored string**, a 5 s deadline and explicit acknowledgment validation. Disable automatic redirects. Use short SQLite updates for attempt and completion state, with the HTTP await outside every transaction. A failed local delivery update leaves the immutable sale eligible for replay.
- [x] Query the oldest undelivered row per pump **before** filtering by due time. Rotate across eligible pump heads. Persist transient backoff with jitter (start 1 s, cap 60 s); persist a 5 min retry for bad credentials or permanent payload rejection. Keep failed rows visible with a bounded, sanitized diagnostic. On restart resume from persisted due times.
- [x] Run `npm test`; require the lost-response, byte comparison, order, fairness and restart assertions to pass. Checkpoint: **retry frozen uploads without duplicate POS sales**.

## Task 6 — Run the service and expose local diagnostics

**Files:** Create `src/server.ts`, `src/http/app.ts`, `deploy/dispensers-fcc.service`. Extend `tests/sale-flow.test.ts`, `package.json`, `package-lock.json` and `README.md`.

**Interfaces:** `createApp(readDiagnostics): Express` serves `GET /health` and `GET /diagnostics`. `startService(config)` owns the ledger, workers and listener and returns an awaitable `stop()`. Set `npm start` to run the compiled `dist/src/server.js` with optional local `.env` loading.

- [x] Test the running service with a fake port, real temporary SQLite and a loopback receiver. While the receiver is offline, `/health` stays 200 and `/diagnostics` shows per-address status and poll time, connectivity, last capture, pending count/oldest age, and the last upload result/error. For a rejected sale, include its local ID and pump. After recovery assert queue depth falls to zero. Check that neither response contains credentials or an Authorization header.
- [x] Run `npm test` and confirm the service test fails. Implement config → ledger/migrations → listener → workers; unwind partially started resources on failure. On shutdown stop scheduling, abort or finish bounded exchanges/uploads, await workers, then close port, listener and database. An interrupted delivery can resume on restart. Test shutdown during a delayed upload and that polling never starts with invalid config.
- [x] Add the Linux unit and runbook: dedicated service user, adapter group for the actual device, `StateDirectory=dispensers-fcc`, `SQLITE_PATH=/var/lib/dispensers-fcc/fcc.sqlite`, an absolute station config path, external credentials file, absolute Node entry point and `Restart=on-failure`. Build/install with `npm ci` and `npm run build` on the target architecture. Document capture-ID/counter reconciliation for a replacement dispenser and retaining the DB with the station identity.
- [x] Document and exercise a SQLite-consistent backup using the SQLite CLI `.backup` into a fresh file. Open the backup separately with `PRAGMA integrity_check` and verify an undelivered sale's body and source ID survive restore. A backup drill uses an isolated receiver and only one active FCC for that identity.
- [x] Run `npm ci`, `npm test` and the compiled service smoke test with a temporary ledger. On the Linux test host verify the systemd unit, service user's port access and restart with the same database. Checkpoint: **operate and diagnose one FCC service**.

## Task 7 — Prove the full flow on COM10 and in the existing POS

**Files:** Extend `tests/sale-flow.test.ts` with a Windows-only test named `COM10 acceptance`, and add these commands and expected results to `README.md`. Reuse the two existing PowerShell scripts and Docklight profile.

- [x] Implement the opt-in test behind `FCC_TEST_SERIAL_PORT=COM10`. It launches the **compiled FCC as a child process**, the actual PowerShell simulator with a fresh state directory, and a loopback HTTP receiver. Create a fresh SQLite file and test PtsId per run. Keep the ledger, source receipts, sanitized HTTP attempts and results together under a unique temp path printed at completion. The normal test suite uses in-process fakes and needs no COM port.
- [x] Prepare SerialLoom's **Forecourt - 3 dispensers** all-virtual bus. The FCC owns COM10, addresses `01/02/03` use COM11/12/13, and optional Docklight on COM9 runs `Dispenser-Bus-FCC.ptp` in monitor-only use. If the normal simulator is running, request `.\DispenserBus.ps1 -Action Stop` and wait for its ready file to disappear. Close any other COM10 poller. The existing `.\Test-DispenserBus.ps1` is an optional, separate preflight that must exit before the FCC starts.
- [x] Run from the FCC project in PowerShell:

  ```powershell
  npm.cmd ci
  npm.cmd run build
  $env:FCC_TEST_SERIAL_PORT = 'COM10'
  try {
      node --test --test-name-pattern="COM10 acceptance" dist/tests/sale-flow.test.js
      if ($LASTEXITCODE -ne 0) { throw 'COM10 acceptance failed' }
  } finally {
      Remove-Item Env:FCC_TEST_SERIAL_PORT -ErrorAction SilentlyContinue
  }
  ```

  The harness checks the virtual topology as in `Test-DispenserBus.ps1`. Start the simulator with `-Action Start -Ports COM11,COM12,COM13 -StateDirectory $bench` inside PowerShell. Wait for that instance's `ready.json`, then for three successful FCC polls. Fail the opt-in run if its ports are unavailable. Bound waits on observed state; retain evidence on timeout.

- [x] **Three online sales.** Lift all three nozzles before finishing any. Wait until the FCC sees fueling on all three, then finish with 12.64, 2.50 and 3.75 kg respectively. Drive local simulator controls from PowerShell as shown below. Capture each returned `Pending` object immediately; the FCC may ACK before another status query. The checkout's fresh simulator starts at ID 1050, price 321 and totalizer 0 on each nozzle.

  ```powershell
  foreach ($address in '01','02','03') {
      .\DispenserBus.ps1 -Action Lift -Address $address -StateDirectory $bench | Out-Null
  }
  # After all three local FCC readings show fueling:
  $kg = @{ '01' = 12.64; '02' = 2.50; '03' = 3.75 }
  $expected = foreach ($address in '01','02','03') {
      $result = .\DispenserBus.ps1 -Action Finish -Address $address -Volume $kg[$address] -StateDirectory $bench
      [pscustomobject]@{ Address = $address; Sale = $result.Pending }
  }
  ```

  Require three distinct ledger rows, three delivered PTS sales and three idle dispensers with `LastAcknowledgedId=1050`. Compare pump/nozzle, original DATE/TIME and all four measurements against the receipts. Expect 4057, 803 and 1204 TSh. The separate PDF fixture expects 4058 TSh for its first sale. Confirm that idle/fueling polls caused zero HTTP uploads.

- [x] **Two offline sales and a restart.** Take the loopback receiver offline at the same URL. Sell 1.00 kg on pump 1, observe idle and a pending ledger row, then sell 2.00 kg on pump 1 during the same outage. Expect ACKs for 1051 and 1052, cumulative totals 13.64 and 15.64 kg, and two pending rows. Restart only the FCC using the same ledger and configuration. Verify both rows and their original timestamps survive.
- [x] **Lost response on recovery.** Bring the receiver back on its original port. For 1051 commit once and drop the first response; for its retry return a valid ACK. Keep receiver business records across its outage. Assert byte equality on the two requests, delivery of 1051 before 1052, five local sales and five distinct receiver sales overall, and a final queue depth of zero. Assert every POST has the agreed path and packet type. In cleanup stop only test-owned processes, wait for release of COM10–13 and restore the normal simulator if it was running before preparation.
- [x] **Existing POS acceptance.** Repeat the COM10 test with an isolated `pts-system`, matching timezone, simulated receipts and printing disabled. To select this variant, set `FCC_TEST_PTS_URL`, `FCC_TEST_PTS_ID`, `FCC_TEST_PTS_USERNAME` and `FCC_TEST_PTS_PASSWORD` for the same test command. Use a preconfigured test identity with empty sale history for this run. During the outage, create one waiting request for pump 1/nozzle 1 in the existing POS. On recovery the loopback harness forwards the original POST and exact body using the test account, observes the receiver commit 1051, and drops its first successful reply. Verify customer matching on 1051 before allowing 1052 through the relay. The default harness uses its own receiver.
- [x] With the separate POS bearer credential, inspect `GET /api/v1/pos/transactions?controllerId=<test-id>` and `GET /api/v1/pos/transactions/<transactionId>`. Require one business record per expected sale, the same POS transaction ID across the lost-response retry, `sourceConflict=false`, correct `originalEndTime`, kg, price and amount, and the expected customer request on 1051. Inspect the isolated receiver's `pts_uploads` rows for this controller: expect five transaction uploads in storage despite six POSTs reaching the receiver, and compare `data_json.TotalVolume` with the source receipts. Verify the delayed sale in station history. [POS transaction routes](../../../../pts-system/api/src/controllers/transactions.controller.ts) · [receiver uniqueness key](../../../../pts-system/api/src/repositories/transaction.repository.ts)
- [ ] **Linux hardware sign-off.** Run the same compiled service on the mini server with the configured adapter path and three test dispensers or a hardware bench. Verify two-wire turnaround at 8E1 with the installed direction mode, all three address/reply pairs, reconnect after unplug/replug, and durable capture of a test sale. Use automatic direction for the baseline; verify the model's documented driver setting if it needs host-controlled direction. Record the adapter model, device path and observed results separately from COM10 evidence. Checkpoint: **verify three dispensers, offline capture and duplicate-free POS recovery**.

The delivery evidence consists of a passing automated suite, the COM10 receipt/ledger/request comparison, a corresponding isolated POS history check, and a Linux adapter result. Record each result against the environment where it was actually observed.
