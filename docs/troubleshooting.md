# Troubleshooting the FCC and PTS

Start on the FCC host. In an incident involving a completed transaction, record the address, original dispenser `TXN_ID`, and completion time from the dispenser or receipt. Use the FCC's local `transactionId` to connect its logs and database row. If you also have a POS record ID, record it separately. [Project terminology](README.md#terms-used-in-the-guides)

## First checks

Use the station's configured host and port if they differ from the defaults. These requests read the FCC's local state.

```powershell
$fcc = 'http://127.0.0.1:7080'
Invoke-RestMethod "$fcc/health"
$diagnostics = Invoke-RestMethod "$fcc/diagnostics"
$now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$diagnostics.nozzles | Select-Object address,status,missedStatusPolls,
    @{Name='pollAgeMs';Expression={
        if ($null -ne $_.lastSuccessfulPollAt) { $now - $_.lastSuccessfulPollAt }
    }},lastError | Format-Table -Wrap
$diagnostics | Select-Object serialConnected,pendingCount,oldestPendingAgeMs,
    lastCapture,lastUpload,lastStatusUpload,pendingErrors | ConvertTo-Json -Depth 6
```

```sh
curl --fail --show-error http://127.0.0.1:7080/health
curl --fail --show-error http://127.0.0.1:7080/diagnostics
```

`/health` returning 200 confirms that the FCC HTTP listener is serving. To confirm communication, sample `/diagnostics` twice several seconds apart and check that each `lastSuccessfulPollAt` advances. `serialConnected` means the native port handle is open. An open port can still have three silent dispensers. A pump's last valid `status` stays in diagnostics when polls fail, so check its age and `missedStatusPolls` together. A recent `03` and a non-null `lastError` can mean `STATUS` succeeded and a later capture or acknowledgment step failed. [HTTP routes](../src/http/diagnostics.ts) · [Poll diagnostics](../src/application/poll-dispensers.ts) · [database diagnostics](../src/infrastructure/postgres/transaction-store.ts)

```mermaid
flowchart TD
    Start[Check FCC health and diagnostics] --> Listener{Health returns 200?}
    Listener -->|No| Service[Check process startup and HTTP bind]
    Listener -->|Yes| Fresh{Affected address has fresh polls?}
    Fresh -->|No| Bus[Check adapter and STATUS replies]
    Fresh -->|Yes| Symptom{What is missing?}
    Symptom -->|Pump dashboard update| Status[Check live status delivery and receiver roster]
    Symptom -->|Dispenser remains completed| Capture[Trace GET_TXN, database commit, and ACK_TXN]
    Symptom -->|Transaction missing in POS| Delivery[Check the matching database row and delivery]
    Symptom -->|Transaction visible but receipt missing| Receipt[Check PTS processing and receipt job]
```

An existing database row can still upload while the serial bus is offline. If the incident concerns an already captured transaction, check its delivery state even while the hardware owner is working on serial communication. [Independent FCC workers](../src/server.ts)

## FCC fails to start or diagnostics fails

| Symptom | Check and recovery |
| --- | --- |
| `fcc_failed` with `stage=configuration` | Use its `reason` to find the invalid setting. Check the working directory and station JSON path, then validate the three unique addresses and pumps, hexadecimal `PTS_ID`, receiver URL, timezone, and port values. `npm start` can load a working-directory `.env`. The compiled entry point called directly reads its process environment. |
| `fcc_failed` with `stage=startup` | Check the PostgreSQL host, credentials, database access, and whether `npm run db:migrate` completed. Confirm the diagnostics port is free. |
| `/health` works but `/diagnostics` returns 503 | The diagnostics callback failed. Preserve logs and the database. Check the PostgreSQL connection and query permissions. |
| `Cannot find module` or a missing migration after moving the build | Build on the deployment OS and CPU with supported Node.js 24.x. `npm run build` compiles both the source and tests and copies the SQL migrations. Keep the compiled directory layout and matching native dependencies together. |
| `logging_unavailable` | Check `LOG_DIRECTORY` and the service user's access. Console output remains available if the file destination fails. |

A startup failure may only log a stage and error code. On Windows, inspect the FCC's console and the local listener with `Get-NetTCPConnection -LocalPort 7080 -State Listen`. On Linux, use `systemctl status dispensers-fcc.service` and `journalctl -u dispensers-fcc.service -n 80 --no-pager`. If another process owns the port, identify it before changing the installation. Verify recovery by checking `/health`, `/diagnostics`, and fresh polls for all configured addresses. [Configuration validation](../src/config.ts) · [Startup and shutdown](../src/server.ts) · [Build scripts](../package.json) · [Logging](../src/logging.ts)

## Serial port opens but pumps stay silent or offline

1. **Identify the scope.** If all addresses are affected, check the shared adapter, serial port owner, bus settings, and whether the simulator or dispensers are running. If two addresses work, start with the failing address, its mapping, and that dispenser's connection. Compare the configured address with the address sent on the wire.
2. **Confirm the station's serial profile.** The FCC always uses 8 data bits, even parity, one stop bit, and no flow control. The local COM10 bench runs at 19200 baud. The documented physical two-PC setup runs at 9600. The shipped `.env.example` explicitly sets 19600, so set it to the rate used on the actual bus. For the virtual bench, Docklight can observe on COM9, the FCC owns COM10, and the simulator owns COM11–COM13. Leave Docklight in observation mode while the FCC polls.
3. **Compare TX and RX.** Enable `LOG_LEVEL=debug` at the next FCC start and follow `serial_request`, `serial_reply`, `serial_ignored`, and `serial_timeout`. Use the table below to distinguish silence from an invalid reply.
4. **Confirm recovery per address.** After repairing the connection, wait for `lastSuccessfulPollAt` to advance, `missedStatusPolls` to return to zero, and `lastError` to clear after a complete poll. Reconnection backs off from one second up to 30 seconds. A valid exchange resets the backoff. A replacement connection must get a fresh `STATUS` before continuing a transaction.

[Serial transport](../src/infrastructure/serial/port.ts) · [Station mapping](../config/station.json) · [Windows station procedure](../steps.md#watch-the-fcc-logs) · [Bench and service setup](operations.md)

| Debug evidence | What to check |
| --- | --- |
| `request was not written` or `serial write/drain did not finish` | Check for another port owner, a missing or inaccessible device, or a driver/adapter problem. On Linux, verify both read and write access as the service user. The same one-second exchange deadline includes opening, writing, draining, and waiting for a reply. |
| `no bytes received` | Check whether the other endpoint received the FCC request and was configured to answer at that address. Inspect adapter selection, the installed bus connection, and both parties' serial settings. |
| `echo of FCC request` or `frame addressed to pump …` | Compare the echoed TX and actual RX, confirm the target address, and check that only one FCC is sending requests on this bus. |
| `no matching reply`, `data outside a dispenser frame`, or `unexpected reply` | Check the frame start, address, command, data, and delimiters. Binary or XML in the trace suggests the configured endpoint speaks a different protocol. See the expected byte sequence below. |
| `literal line ending` | Use true CR LF (`0D 0A`). For a bench simulator that sends printable `5C 72 5C 6E`, the FCC has an opt-in `SERIAL_ACCEPT_LITERAL_CRLF=true` mode for incoming frames. Restart after changing it. |
| `Frame checksum mismatch` or `Missing checksum` | Use two uppercase hex digits from XOR over the bytes between the initial colon and the last pipe. The PDF's `CHK` text is a template placeholder. Its printed fueling checksum `6B` for address `01` differs from the written rule, which gives `17`. |
| `Dispenser … returned error code … for …` | Check which command failed. The bundled simulator uses `01` for no pending transaction, `02` for invalid command, `03` for checksum error, and `04` for internal error. Confirm a real dispenser's codes with its protocol and firmware. |

An address `01` idle exchange is `:01|STATUS||15` → `:01|STATUS|01|14`, with `0D 0A` appended to both frames. The first `01` is the address and the second `01` is the idle code. The FCC reports a pump offline after three consecutive missed or invalid `STATUS` replies. A valid `STATUS` resets the misses, even if a subsequent transaction operation fails. [Wire decoder](../src/infrastructure/serial/protocol.ts) · [Wire log previews](../src/infrastructure/serial/wire-log.ts) · [Simulator error replies](../DispenserBus.ps1) · [Protocol PDF, page 4](../FORECOURT%20AUTOMATION%20PROTOCOL.pdf#page=4)

## A transaction is held at the dispenser

Trace one address in `LOG_LEVEL=debug`. Depending on timing, the uploader can send a committed transaction while the dispenser's acknowledgment is still in progress. Use the wire trace and the database row to locate the failed step.

| Last evidence | Next check |
| --- | --- |
| `STATUS` stays `02` | Confirm the operator completed the transaction on the dispenser. The FCC asks for a transaction when `STATUS` reports `03`. |
| `STATUS=03`, with `GET_TXN` timing out or returning `ERROR` | Compare the request address, checksum, and response type. Confirm that the dispenser still holds its completed receipt. For `NO_TXN`, compare the recent status, receipt history, and any other controller activity. |
| `TXN` arrives, but its transaction is absent from the database | Check `nozzles[].lastError`. Verify that the receipt contains one each of `TXN_ID`, `DATE`, `TIME`, `VOL`, `PRICE`, `AMT`, and `TOT_VOL`. Dates are `YYMMDD`, times are `HHMMSS`, IDs contain only digits, and numeric fields use nonnegative decimal text that round-trips through JSON. Check the station mapping, PostgreSQL access, and the 256 KiB upload limit. The FCC holds the transaction if validation or commit fails. |
| The database row exists and `ACK_TXN` times out | Compare the ACK token with the original `TXN_ID`, including leading zeroes. On a later `03`, the FCC may read and validate the same transaction again and acknowledge it using the existing database row. If a later poll sees `01` or `02`, or a newer transaction is committed for that address, the old release can be recorded as `observed`. An empty `ACK_OK` records it as `confirmed`. |
| `Conflicting source facts for existing transaction …` | Compare the held receipt and original database facts for that address and normalized source ID. Check for counter reset, device replacement, date/time differences, or changed measurements. Keep the receipt, logs, and a verified database backup for reconciliation with the station operator. |

Keep the captured row and its saved payload during recovery. If a counter was reset or a dispenser replaced, follow the [database and counter procedure](operations.md) before putting that address back into service. Confirm recovery with the specific database row's release state and a fresh dispenser status. An upload failure has its own recovery path and does not prevent the FCC from releasing a transaction it has committed. [Transaction parser](../src/infrastructure/serial/parse-transaction.ts) · [Capture](../src/application/capture-transaction.ts) · [Poll and ACK sequence](../src/application/poll-dispensers.ts) · [Release tracking](../src/infrastructure/postgres/transaction-store.ts)

## A released transaction is missing from PTS

1. Find the **matching row** by `transactionId`, or by address and source `TXN_ID`. `lastCapture` and `lastUpload` each describe the latest event of their own kind and may refer to different transactions. `pendingErrors` identifies older failed rows that still exist after restart.
2. If the row is pending, check `attempt_count`, `next_attempt_at`, and `last_error` in the database. Compare the PostgreSQL retry timestamp with the epoch milliseconds shown by diagnostics. Look for the oldest pending row on the same mapped pump, which must deliver before newer rows on that pump. Other pumps can continue when their oldest rows are due.
3. Correct the delivery problem using the table below. The FCC retries the exact stored JSON, including its original completion time and pump mapping. A config change to the mapping applies to new captures. A restart preserves the queued payload and recorded due time.
4. Verify that the matching row becomes `delivered`, then locate the corresponding transaction in the receiver. Match the controller, pump, nozzle, completion time, and amounts. The `Transaction` column in the receiver's operator page displays the POS record ID.

[Queue selection and state](../src/infrastructure/postgres/transaction-store.ts) · [Retry logic](../src/application/upload-transactions.ts) · [HTTP client](../src/infrastructure/pts/client.ts) · [PTS identifiers and acknowledgment](pts-integration.md)

| FCC evidence | Check and recovery |
| --- | --- |
| `PTS connection failed` | Check the receiver is started, its configured hostname and port are reachable from the FCC host, and the HTTPS certificate is trusted there. A port check only verifies TCP. Use receiver or proxy logs to check the HTTP request path. |
| `PTS request timed out`, `PTS HTTP 408/425/429`, or `PTS HTTP 5xx` | Check receiver health, downstream database access, proxy limits, and load. The whole exchange including the response body has a five-second deadline. Transient delivery retries use jitter with a 60-second delay ceiling. |
| `PTS HTTP 3xx` or `PTS HTTP 404` | Verify `PTS_BASE_URL` reaches the intended origin or installation prefix. The client appends `/api/v1/transactions` or `/api/v1/pump_status` and does not follow redirects. Check proxy routes and trailing-slash rules. |
| `PTS HTTP 400`, `401`, `403`, `413`, or `415` | Trace the request on the receiver or proxy. Check expected route, controller identity, `application/json`, allowed access, and body limit. Current FCC uploads supply no Authorization header. A POS API bearer key belongs to a different endpoint. The FCC records these HTTP results as `rejected` and retries in the next five-minute sweep. |
| `Invalid PTS acknowledgment` | Inspect the receiver response. The FCC expects HTTP 200 and one `jsonPTS` packet with the requested `Type`, matching `Id`, and `Message: "OK"`. A generic 200 page or a different packet does not mark delivery. The client only reads response bodies up to 16 KiB. |
| `lastUpload.status=storage-error` or `upload_storage_error` | The FCC could not update its own database. A receiver may already have accepted the transaction. Restore PostgreSQL access and confirm both ends using the same identity. The FCC can replay the exact saved bytes after a lost response or a failed local delivery update. |

For a connectivity check on Windows, use `Test-NetConnection` with the receiver host and port. To exercise uploads, use a disposable local receiver or the isolated station bench. A manual transaction POST to a live receiver can record a charge and queue a receipt. [Isolated tests](operations.md) · [Delivery tests](../tests/uploader.test.ts)

## Pump status is missing, stale, or briefly shows completion

- **FCC polls are stale.** Start with the serial runbook. Live snapshots wait until all three addresses are classified, including any address classified offline after three misses.
- **FCC polls are fresh and `lastStatusUpload` failed.** Inspect its `reason` and the receiver's `/api/v1/pump_status` path. The publisher sends current state on its next heartbeat after a failed send. There is no persistent retry database for status snapshots.
- **FCC reports status delivered but the browser disagrees.** Confirm the receiver and controller identity the browser is viewing. In the sibling receiver, inspect `/api/v1/live/pumps` to compare its controller roster with `/ops/pumps`. The receiver keeps live snapshots in memory and expires them after `PTS_STATUS_TTL_MS`, which defaults to 30 seconds in the inspected checkout. If the GET roster is correct and the page is stale, refresh the page and check the `/api/v1/live/events` stream and any proxy buffering. These endpoints belong to the receiver, while `/diagnostics` belongs to the FCC.
- **Completion appeared only briefly or with empty running totals.** `03` can be followed by a quick return to idle after the serial acknowledgment. The FCC groups status as pump/nozzle IDs and does not send live meter totals. The completed transaction has the final kg and TSh. Check `lastCapture` and the POS transaction rather than waiting for the completion card to stay visible.

If status and transactions fail together, check the shared destination and network. If only status fails, inspect its route and response independently of the transaction queue. [Live publisher](../src/application/publish-pump-status.ts) · [Live status tests](../tests/live-status.test.ts) · [Receiver monitoring controller in the optional sibling checkout](../../pts-system/api/src/controllers/monitoring.controller.ts) · [Receiver TTL configuration](../../pts-system/api/src/config/env.ts)

## PTS delivered the upload but the POS or printer still needs attention

1. Open `/ops/transactions` on the configured `pts-system` receiver. Clear restrictive date, pump, or status filters and compare the original dispenser completion time with the POS display. Check the dispenser clock and station timezone for a time mismatch. The FCC preserves the dispenser's local completion time on retry. A delayed upload can appear under an earlier time or date.
2. If a raw upload exists but no matching POS transaction appears, check receiver persistence logs for `pts_upload_received`, `pts_transaction_persisted`, and `receipt_print_skipped`. Match controller, pump, receiver-facing transaction number, and original completion time. An acknowledgment for a raw upload does not establish that the receiver could create a usable business transaction for that packet.
3. If the record exists and needs review, inspect its match and review status using the station's POS workflow. Compare the controller, physical pump/nozzle assignment, and completion time with the intended customer request. Preserve the history if PTS flags a source conflict or if a response was lost after the receiver saved the transaction. First reconcile the existing record before considering any repeat action.
4. If the transaction exists and paper is missing, inspect its receipt and print states. Check `receipt_print_started`, `receipt_print_failed`, or `receipt_print_sent` in the PTS logs. Verify printer power, paper, and USB visibility. From the sibling `pts-system` root, `bun run --cwd api printer:usb:list` lists devices. The isolated bench intentionally disables printing. Resolve the existing receipt or use the station's **Reprint** action when the POS exposes it. Completing a second dispensing creates a second transaction.

The FCC's `transaction_delivered` event establishes HTTP delivery. The receiver can subsequently hold a transaction for review, queue a receipt, or record an uncertain printer delivery. Compare POS status with physical paper, especially after an uncertain send. [PTS handoff](pts-integration.md) · [Station receipt procedure](../steps.md#7-find-the-transaction-and-check-the-paper-receipt) · [Receiver upload route](../../pts-system/api/src/controllers/uploads.controller.ts) · [Receiver transaction processor](../../pts-system/api/src/services/transaction-processing.service.ts) · [Receiver receipt queue](../../pts-system/api/src/services/receipt-queue.service.ts)

## Inspect PostgreSQL without changing it

Use a read-only connection to the database configured by `DATABASE_URL`. See the [operations queries](operations.md#inspect-the-postgresql-database) to inspect captures and the head of each pump queue.

## Reproduce and hand off

- **To reproduce framing, poll ordering, or a transaction fault**, build and run the relevant compiled test file. Run HTTP integration tests in an environment that allows loopback. `connect EACCES 127.0.0.1` in a sandbox can explain a cluster of local HTTP test failures. The COM10 case is opt-in and needs the prepared virtual bus. [Test map](codebase.md) · [Bench setup](operations.md)
- **To observe live logs**, follow `journalctl -u dispensers-fcc.service -f` on Linux. In PowerShell, tail the newest `logs/fcc.*.log` and reopen the latest file after rotation. Adjust the folder for the configured `LOG_DIRECTORY`. Debug logging limits wire previews and omits unrecognized content. Keep evidence private because diagnostics and logs still include station transaction details. [Windows log commands](../steps.md#watch-the-fcc-logs) · [Logging implementation](../src/logging.ts)
- **For a handoff**, include the incident window and timezone, active serial profile, affected address/pump/nozzle, two diagnostics snapshots, `transactionId` and source ID, relevant TX/RX evidence, row states, and any PTS request ID or POS record ID. Bring in the station hardware owner for persistent silent or malformed replies. Bring in the FCC owner for capture, database, or replay issues. Bring in the PTS operator for receiver, customer match, or receipt issues.
