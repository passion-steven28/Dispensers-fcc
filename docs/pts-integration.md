# From dispenser to PTS and POS

The forecourt controller (FCC) polls three mapped CNG dispensers on one RS-485 bus. It sends two kinds of `jsonPTS` updates to the separate `pts-system` receiver. A completed transaction is stored durably on the station before the FCC acknowledges it to the dispenser. Live status is a short-lived snapshot for the pump monitor. The receiver records accepted transactions and runs downstream point-of-transaction (POS) work such as customer matching and receipt processing. [FCC startup and worker wiring](../src/server.ts) · [Isolated station verification](verification/2026-11-25-com10.md)

Technotrade's PTS-2 forecourt controller uses `jsonPTS` and can push transactions and equipment status to a remote server. This project implements the two upload paths listed below against `pts-system`. The serial bus uses the separate, ASCII-based protocol in the project PDF. [Technotrade PTS-2 overview](https://www.technotrade.ua/pts2-forecourt-controller.html) · [Forecourt Automation Protocol, pages 3–8](../FORECOURT%20AUTOMATION%20PROTOCOL.pdf)

```mermaid
flowchart LR
    D["Three dispenser addresses"] <-->|"Addressed ASCII over RS-485"| F["FCC poller"]
    F -->|"Completed transaction"| L[("PostgreSQL database")]
    L -->|"Saved request bytes"| U["Transaction uploader"]
    F -->|"Status changes"| S["Live status publisher"]
    U -->|"UploadPumpTransaction"| R["pts-system receiver"]
    S -->|"UploadStatus"| R
    R -->|"Transaction and customer records"| M[("Receiver MySQL")]
    R -->|"Pump snapshots"| O["Pump monitor"]
    M --> P["POS and receipt processing"]
```

| Boundary | Contract | Where to read it |
| --- | --- | --- |
| Dispenser ↔ FCC | `STATUS`, `GET_TXN`, `ACK_TXN` | [Frame codec](../src/infrastructure/serial/protocol.ts) · [Serial exchange](../src/infrastructure/serial/port.ts) |
| FCC → receiver | `POST /api/v1/transactions` with `UploadPumpTransaction` | [Transaction envelope](../src/infrastructure/pts/pts-payload.ts) · [HTTP client](../src/infrastructure/pts/client.ts) |
| FCC → receiver | `POST /api/v1/pump_status` with `UploadStatus` | [Snapshot publisher](../src/application/publish-pump-status.ts) · [HTTP client](../src/infrastructure/pts/client.ts) |
| Operator → FCC | `GET /health`, `GET /diagnostics` | [Local routes](../src/http/diagnostics.ts) · [Diagnostics composition](../src/server.ts) |
| Operator → receiver | `/ops/pumps`, `/ops/transactions`, POS list and detail | [Manual practice flow](../README.md#simulate-one-transaction-yourself-on-com10) · [Isolated station audit](../tests/station-bench/audit.mjs) |

## What must match between systems

| Setting | Use |
| --- | --- |
| `SERIAL_PORT`, `SERIAL_BAUD` | Select the station adapter and match the device configuration. The default baud rate is `19200`. The FCC opens the port with eight data bits, even parity, one stop bit and no flow control (8E1). |
| `STATION_CONFIG` | Maps each two-digit bus address to a PTS pump, nozzle and fuel grade. This FCC version expects three mappings with unique addresses and unique pumps. The sample maps addresses `01`–`03` to pumps 1–3, all on nozzle 1 with grade CNG. |
| `PTS_ID` | Stable station/controller identity, 1–24 hexadecimal digits. The FCC uppercases it and includes it in outgoing payloads. Use the same identity in the receiver's station setup and POS filters. |
| `PTS_BASE_URL` | Receiver base URL. The FCC appends the route, so set the base without `/api/v1/transactions` or `/api/v1/pump_status`. The FCC sends `Content-Type: application/json`. Its upload client uses the ID in the JSON envelope. The receiver's POS API uses a separate bearer key. |
| `STATION_TIMEZONE` | Sets the local timestamp for live snapshots. Set the receiver's `PTS_TIMEZONE` to the station timezone and verify device clocks. Completed transactions retain the dispenser's original local completion time. |
| `DATABASE_URL` | Required PostgreSQL connection URL. Preserve this database across FCC restarts. |

[FCC configuration validation](../src/config.ts) · [Sample station mapping](../config/station.json) · [TypeORM data source](../src/infrastructure/postgres/data-source.ts) · [Receiver audit fixture](../tests/station-bench/audit.mjs)

The receiver can return `GetConfiguration: true` in a status acknowledgment. The FCC accepts the acknowledgment. Station configuration is provisioned separately. The isolated bench registers matching pumps, nozzles and grades through `POST /api/v1/pump_conf`. Use the receiver's own setup process for a real station. [FCC packet routing](../src/infrastructure/pts/client.ts) · [Bench configuration request](../tests/station-bench/receiver.mjs)

## Follow a completed transaction

```mermaid
sequenceDiagram
    participant D as Dispenser
    participant F as FCC poller
    participant L as FCC PostgreSQL
    participant U as Transaction uploader
    participant P as PTS receiver
    F->>D: STATUS
    D-->>F: 03 transaction ready
    F->>D: GET_TXN
    D-->>F: TXN with original ID and measured facts
    F->>L: Validate, assign identifiers, commit raw frame and JSON
    alt Capture or commit fails
        L-->>F: Error
        Note over D,F: Transaction stays held for the next poll or reconciliation
    else Capture commits or matches an existing transaction
        L-->>F: Committed local transaction ID
        par Dispenser release
            F->>D: ACK_TXN with original TXN_ID
            D-->>F: ACK_OK
            F->>L: Record confirmed release
        and Receiver delivery
            U->>L: Select an eligible pump's oldest pending transaction
            U->>P: POST exact stored JSON
            alt Matching jsonPTS acknowledgment
                P-->>U: HTTP 200 and matching packet OK
                U->>L: Mark delivered
            else Outage or unusable acknowledgment
                U->>L: Retain payload and save retry time
            end
        end
    end
```

### 1. Read the dispenser state and transaction

`runPoller()` calls `pollOnce()` over the configured addresses in order. The normal cadence is one address turn every two seconds, roughly six seconds between status reads of the same address on a healthy three-address bus. A turn can contain multiple exchanges. Slow turns extend the cycle. `SerialBus.exchange()` allows one exchange at a time and applies a one-second deadline to each exchange. It matches a meaningful reply from the requested address and waits for the driver to drain the write. [Poller](../src/application/poll-dispensers.ts) · [Serial exchange](../src/infrastructure/serial/port.ts)

- `01` means idle and `02` means fueling. Both update status and let the FCC record any previously unconfirmed release as observed.
- `03` means a transaction awaits acknowledgment. The FCC requests `GET_TXN`, captures the returned `TXN` and sends `ACK_TXN` only after the local capture succeeds.
- The FCC sends the original decimal ID, including leading zeros, in `TXN_ID=<digits>`. It expects `ACK_OK` with an empty data field.

The frame shape is `:AA|COMMAND|DATA|XX<CR><LF>`. `XX` is the uppercase two-digit XOR of the bytes between the colon and the final separator. `DATA` is empty for an FCC `STATUS` or `GET_TXN` request. For the `STATUS` reply reporting fueling, the implemented XOR gives `:01|STATUS|02|17` before CRLF. Page 5 of the PDF prints `6B` for that example. `SERIAL_ACCEPT_LITERAL_CRLF=true` is a bench compatibility setting for a simulator that sends typed `\r\n` as four bytes. The FCC always sends actual CR LF bytes `0D 0A`. The PDF also describes `SET_PRICE`. The FCC's request encoder supports the three commands in the diagram. [Frame codec](../src/infrastructure/serial/protocol.ts) · [Protocol tests](../tests/protocol.test.ts) · [Protocol notes and discrepancies](../README.md#protocol-choices)

These six lines show a complete exchange for address `01`, using the PDF receipt facts with calculated checksums. `TX` and `RX` are labels. Replace the visible `<CR><LF>` markers with bytes `0D 0A` in a bench frame. A real dispenser sends its own amounts, timestamps, and transaction ID.

```text
TX  :01|STATUS||15<CR><LF>
RX  :01|STATUS|03|16<CR><LF>
TX  :01|GET_TXN||4A<CR><LF>
RX  :01|TXN|TXN_ID=1050;DATE=250215;TIME=113045;VOL=12.64;PRICE=321;AMT=4058;TOT_VOL=1538970.98;|5E<CR><LF>
TX  :01|ACK_TXN|TXN_ID=1050|7C<CR><LF>
RX  :01|ACK_OK||13<CR><LF>
```

The decoder keeps partial frames between reads, can deliver multiple frames from one chunk, and uses a new `:` to recover from an incomplete frame. The bound is 4,096 bytes per frame. It checks printable ASCII, address, field separators, uppercase checksum, and the line ending. `SerialBus` then checks that the address and response match the outstanding request. It ignores an echo, a frame for another address, and an unexpected response. An addressed `ERROR` with a valid code rejects that exchange. [Decoder and checksum](../src/infrastructure/serial/protocol.ts) · [Reply matching](../src/infrastructure/serial/port.ts) · [Protocol PDF, page 6](../FORECOURT%20AUTOMATION%20PROTOCOL.pdf#page=6)

### 2. Preserve what was measured

`parseTransaction()` reads `TXN_ID`, `DATE`, `TIME`, `VOL`, `PRICE`, `AMT` and `TOT_VOL`. It validates source measurements before encoding them as JSON numbers. It builds `DateTime` from `YYMMDD` and `HHMMSS` as `YYYY-MM-DDTHH:mm:ss`, using years 2000 through 2099. The FCC keeps the decimal text and raw frame in PostgreSQL. It uses the amount reported in `AMT` directly. The PDF capture fixture reports 4058 for 12.64 kg at 321 TSh/kg. The normal simulator calculates and reports 4057 for the same input. Both travel through the FCC as reported. [Transaction parser](../src/infrastructure/serial/parse-transaction.ts) · [PDF receipt fixture](../tests/capture.test.ts) · [Simulator rounding](../README.md#protocol-choices)

Example queued body using the PDF fixture, formatted for reading. `Volume` and `TotalVolume` are kg in this installation, `Price` is TSh/kg and `Amount` is TSh. [Transaction envelope](../src/infrastructure/pts/pts-payload.ts) · [Fixture assertions](../tests/capture.test.ts)

```json
{
  "Protocol": "jsonPTS",
  "PtsId": "FCC001",
  "Packets": [
    {
      "Id": 1,
      "Type": "UploadPumpTransaction",
      "Data": {
        "Pump": 1,
        "Nozzle": 1,
        "Transaction": 1050,
        "DateTime": "2025-02-15T11:30:45",
        "FuelGradeId": 1,
        "FuelGradeName": "CNG",
        "Volume": 12.64,
        "Price": 321,
        "Amount": 4058,
        "TotalVolume": 1538970.98
      }
    }
  ]
}
```

### 3. Keep the identifiers straight

| Identifier | Meaning and lifetime |
| --- | --- |
| Original `TXN_ID` | Exact dispenser digits carried in the raw frame and sent back on `ACK_TXN`. |
| Normalized source ID | Same digits with leading zeros removed. The FCC combines it with the address into `idempotency_key`, such as `01:1050`. An identical replay reuses the existing row. Changed completion time, quantity, price, amount or totalizer for the same source key raises a conflict and withholds the acknowledgment. |
| Local `transactions.id` | FCC capture ID used by `lastCapture.transactionId`, `lastUpload.transactionId` and the log events. It is assigned inside the write transaction. |
| `Packets[0].Id` | Correlates the HTTP acknowledgment. The store derives a transaction's packet ID from the local ID and wraps at 65,535. Live status uses its own in-memory sequence. |
| `Data.Transaction` | PTS transaction number. The FCC prefers the normalized source ID when it fits 1–65,535 and is free for this controller, pump and completion second. Otherwise, it assigns the first free number in that range for that scope. |
| POS `transactionId` | Receiver-assigned business record ID presented in POS history. Match it back to the transaction using the receiver controller, pump, PTS transaction and original end time. Nozzle and measurements help corroborate the match. |

[Capture and identifier allocation](../src/infrastructure/postgres/transaction-store.ts) · [database constraints](../src/infrastructure/postgres/migrations/1796083200000-create-transactions.ts) · [POS evidence audit](../tests/station-bench/audit.mjs)

One PostgreSQL commit stores the raw frame in `transactions` and freezes the mapped fields and exact payload in `transaction_uploads` before the FCC attempts `ACK_TXN`. The request body limit is 256 KiB. A disconnect after commit leaves the captured row available. On a later `03`, the FCC can read the transaction again and acknowledge the matching row. A later `01` or `02` indicates release was observed. The source row tracks release and the upload row tracks delivery. [Capture boundary](../src/application/capture-transaction.ts) · [Storage and release updates](../src/infrastructure/postgres/transaction-store.ts) · [Disconnect recovery test](../tests/transaction-flow.test.ts)

### 4. Deliver with a validated acknowledgment

The HTTP client requires status `200`, valid UTF-8 JSON and a `jsonPTS` envelope containing exactly one packet with the same numeric `Id`, the same `Type` and `Message: "OK"`. The deadline is five seconds for the request and response, including reading the response body. Replies over 16 KiB cannot supply a valid acknowledgment. Redirects are returned to the uploader as unsuccessful HTTP outcomes. [HTTP client](../src/infrastructure/pts/client.ts) · [Delivery tests](../tests/uploader.test.ts)

```json
{
  "Protocol": "jsonPTS",
  "Packets": [{ "Id": 1, "Type": "UploadPumpTransaction", "Message": "OK" }]
}
```

| Outcome | FCC transaction delivery behavior |
| --- | --- |
| Matching acknowledgment | Sets `delivery_state` to `delivered` and clears the last error. |
| Connection failure, timeout, invalid acknowledgment, redirects, HTTP `408`, `425`, `429` or `5xx` | Leaves the row pending for the next five-minute retry sweep. |
| Other HTTP `4xx` | Records a `rejected` outcome and keeps the row pending for the next five-minute retry sweep. |
| `Invalid stored PTS packet` | Records a `rejected` outcome before sending HTTP. The client requires a `jsonPTS` envelope containing one packet of the expected type with a valid numeric `Id`. |
| Local database update fails after sending | Reports `storage-error`. The row can still be pending even if the receiver accepted it. Verify local storage and use the existing delivery queue to replay the saved bytes. |

The uploader runs one request at a time and rotates among eligible pumps. For each pump, the oldest pending transaction must become eligible before later transactions on that pump can proceed. A deferred transaction on pump 1 can hold pump 1's later transactions while pumps 2 and 3 continue. If a reply is lost after receiver persistence, the next attempt reuses the exact body, packet number and original end time. [Per-pump queue selection](../src/infrastructure/postgres/transaction-store.ts) · [Retry worker](../src/application/upload-transactions.ts) · [Lost-reply verification](verification/2026-11-25-com10.md)

## Follow live pump status

```mermaid
flowchart TD
    P["Poll each configured address"] --> A{"Address classified?"}
    A -->|"STATUS 01, 02 or 03"| L["Update live group and clear miss count"]
    A -->|"Third consecutive failed STATUS"| O["Classify as Offline"]
    A -->|"Unknown during startup"| W["Wait for a complete roster"]
    L --> R["Build full roster"]
    O --> R
    W --> P
    R --> S["Send on changes and five-second heartbeat"]
    S -->|"Matching acknowledgment"| M["Receiver pump monitor"]
    S -->|"Failed delivery"| H["Drop pending transitions and send latest on heartbeat"]
    H --> S
```

`PollState` calls the publisher when a pump changes state, crosses three consecutive failed `STATUS` reads, or recovers after reaching that threshold. A failure reading `GET_TXN` or waiting for `ACK_OK` after a valid `STATUS` can leave an error in diagnostics while the pump still reports transaction ready. A valid `STATUS` resets the miss count immediately. At startup each pump needs a valid status or three failed status reads before the first roster is ready. [Poll state](../src/application/poll-dispensers.ts) · [Roster and recovery tests](../tests/live-status.test.ts)

`LiveStatusPublisher` sends all mapped pumps grouped into `IdleStatus`, `FillingStatus`, `EndOfTransactionStatus` and `OfflineStatus`. It omits empty groups. Each group has `Ids`, and the filling and end-of-transaction groups include a parallel `Nozzles` array. Its `Data.DateTime` represents publish time in the station timezone. It holds recent transitions in memory, discards expired queued transitions when newer ones are waiting, and refreshes the current snapshot every five seconds when the queue is empty. After a failed send it clears queued transitions, tracks the latest roster and resumes sending on the next heartbeat. [Live publisher](../src/application/publish-pump-status.ts) · [Transition and heartbeat tests](../tests/live-status.test.ts)

```json
{
  "Protocol": "jsonPTS",
  "PtsId": "FCC001",
  "Packets": [
    {
      "Id": 8,
      "Type": "UploadStatus",
      "Data": {
        "DateTime": "2025-02-15T11:30:45",
        "Pumps": {
          "IdleStatus": { "Ids": [1] },
          "FillingStatus": { "Ids": [2], "Nozzles": [1] },
          "OfflineStatus": { "Ids": [3] }
        }
      }
    }
  ]
}
```

The snapshot carries state and nozzle assignments. Completed-transaction quantities and amounts come from the transaction upload. Live publishing runs separately from the transaction queue. Inspect `lastStatusUpload` and `lastUpload` independently when the dashboard and POS show different symptoms. [Worker wiring and diagnostics](../src/server.ts) · [Full-roster service test](../tests/transaction-flow.test.ts)

## What happens inside the receiver

The following flow describes the sibling `pts-system` checkout used for reference. The links in this section require that checkout next to `Dispensers-fcc`. The FCC can be studied and unit-tested on its own, and its isolated bench exercises the receiver contract end to end. [Receiver code guide](../../pts-system/docs/architecture.md) · [Isolated FCC station bench](../README.md#isolated-pos-variant)

```mermaid
flowchart TD
    V["Validate route, JSON and packet type"] --> K{"Packet type"}
    K -->|"UploadStatus"| S["Record current pump snapshot in memory"]
    S --> H["Acknowledge and publish dashboard event"]
    K -->|"UploadPumpTransaction"| U["Deduplicate upload and save business record in MySQL"]
    U --> A["Return matching jsonPTS OK"]
    U --> T["Process persisted transaction"]
    T --> M{"Customer and receipt data"}
    M -->|"Ambiguous or invalid"| R["Hold for review"]
    M -->|"Matched or walk-in"| F["Freeze receipt and queue downstream work"]
    F --> O["Print when configured and run simulated verification"]
```

1. `registerUploadEndpoint()` validates that the envelope matches the route and enforces the JSON body limit. Status packets update an in-memory controller snapshot. The receiver exposes the latest roster at `GET /api/v1/live/pumps` and expires stale snapshots after `PTS_STATUS_TTL_MS`, which defaults to 30 seconds in the sibling checkout. [Upload controller](../../pts-system/api/src/controllers/uploads.controller.ts) · [Live monitoring controller](../../pts-system/api/src/controllers/monitoring.controller.ts) · [Receiver settings](../../pts-system/api/src/config/env.ts)
2. For a completed transaction, `persist()` hashes canonical JSON of the controller ID, packet type and data. Identical replays can share one raw upload record. `TransactionService.receive()` identifies the business transaction by controller, pump, transaction number and original local end time. An exact retry preserves the existing record. Changed source facts for a frozen record can mark it with `sourceConflict`. [Upload persistence](../../pts-system/api/src/services/station-runtime.service.ts) · [Transaction receive logic](../../pts-system/api/src/services/transaction.service.ts)
3. The receiver can acknowledge a stored upload before customer matching and receipt processing finish. It can also store a raw upload whose data cannot form a business record. For a business record, the matcher considers eligible requests for the controller, pump and nozzle. One eligible request can be matched, zero can produce a walk-in, and ambiguous or invalid data can require review. Follow the processor for competing transactions, frozen receipt data and print work. In the sibling checkout, printed receipts are eligible for simulated verification. [Receiver upload handler](../../pts-system/api/src/controllers/uploads.controller.ts) · [Matching rules](../../pts-system/api/src/services/transaction-matching.ts) · [Transaction processor](../../pts-system/api/src/services/transaction-processing.service.ts) · [Verification eligibility](../../pts-system/api/src/repositories/transaction-processing.repository.ts)

The station verification recorded six accepted POSTs for five completed transactions. The test relay dropped one response after acceptance, forcing a byte-identical retry. The receiver retained five raw transaction uploads and five POS transactions, and the FCC queue drained after recovery. This test used simulated fiscal processing and disabled receipt printing. [COM10 evidence](verification/2026-11-25-com10.md) · [Audit assertions](../tests/station-bench/audit.mjs)

### Read the receiver code in order

These references are to the optional sibling checkout. Follow one transaction through the first four rows, or start at live monitoring to trace the dashboard without a transaction.

| Question | Where to start in `pts-system` |
| --- | --- |
| Where are the receiver and operator routes registered? | Start with `createApp`, then find `registerUploadEndpoint` and the `/ops` routes. [App](../../pts-system/api/src/app.ts) · [Upload controller](../../pts-system/api/src/controllers/uploads.controller.ts) · [Operator routes](../../pts-system/api/src/routes/ops.routes.ts) |
| Where are retries deduplicated and business transactions built? | Follow the persistence function in the station runtime, then `TransactionService.receive` and the upload repository. [Station runtime](../../pts-system/api/src/services/station-runtime.service.ts) · [Transaction service](../../pts-system/api/src/services/transaction.service.ts) · [Upload repository](../../pts-system/api/src/repositories/uploads.repository.ts) |
| Where do POS matching and review happen? | Read the matching rules with the transaction processor and the POS controller that exposes the decisions. [Matcher](../../pts-system/api/src/services/transaction-matching.ts) · [Processor](../../pts-system/api/src/services/transaction-processing.service.ts) · [POS controller](../../pts-system/api/src/controllers/transactions.controller.ts) |
| Where do print attempts and verification happen? | Start with the receipt queue service and follow the transaction processor's verification path. [Receipt queue](../../pts-system/api/src/services/receipt-queue.service.ts) · [Processor](../../pts-system/api/src/services/transaction-processing.service.ts) |
| Where does the live view get its state? | Read `registerLiveUploads` and `recordUpload` for the roster, expiry, and event stream. [Monitoring controller](../../pts-system/api/src/controllers/monitoring.controller.ts) |

## Troubleshoot the integration

Start from local diagnostics. `GET /health` answers while the FCC HTTP listener is running. Use `GET /diagnostics` to locate the last successful step. Its `*At` timestamps are epoch milliseconds. Record the bus address, local transaction ID, mapped pump and completion time so the station and receiver teams can follow the same event. [Diagnostics routes](../src/http/diagnostics.ts) · [Diagnostics field reference](codebase.md#http-routes-and-diagnostics) · [Full troubleshooting runbook](troubleshooting.md)

```powershell
$diagnostics = Invoke-RestMethod http://127.0.0.1:7080/diagnostics
$diagnostics.nozzles | Format-Table address, status, missedStatusPolls, lastSuccessfulPollAt, lastError
$diagnostics.lastCapture
$diagnostics.lastStatusUpload
$diagnostics.lastUpload
$diagnostics.pendingErrors
```

| Symptom | Where to look and what to verify |
| --- | --- |
| A dispenser stays at transaction ready (`03`) | Check that address in the `transaction_captured` and `transaction_acknowledged` events. `lastCapture` shows the latest transaction across all pumps. If capture is absent, inspect the `GET_TXN` exchange, payload fields, source ID conflict, and PostgreSQL connectivity or permissions. If capture exists, inspect the `ACK_TXN` exchange for the exact original ID and an empty `ACK_OK`. Verify the next `STATUS` before reconciling release. [Poller](../src/application/poll-dispensers.ts) · [Capture](../src/application/capture-transaction.ts) |
| Local polling is healthy and transactions stay pending across pumps | Check the receiver's listener, reachability, TLS and actual route path. `PTS connection failed` covers request transport errors, and `PTS request timed out` covers a slow response or response body. Use the receiver logs with the station identity and attempt time. Track `pendingCount` as replies recover. [HTTP client](../src/infrastructure/pts/client.ts) · [Recovery test](../tests/transaction-flow.test.ts) |
| One pump backs up while other transactions arrive | Find that pump's oldest pending row and its `next_attempt_at`. `lastUpload` may show activity on another pump, while `pendingErrors` includes saved failures for this pump. For a rejected head, correct the receiver or its routing and observe the next attempt. The original mapping and payload remain in the row. [Queue selection](../src/infrastructure/postgres/transaction-store.ts) · [Retry worker](../src/application/upload-transactions.ts) |
| Receiver returns `401`, `403`, `404`, `413` or `415` | Verify the receiver upload URL, expected access policy, request length and `Content-Type`. For example, the FCC sends JSON directly to the upload route using the envelope identity. Confirm a reverse proxy routes to the intended receiver and does not send the request to a protected POS route. For a `413`, compare the recorded byte length with both the proxy and receiver limits. [FCC POST contract](../src/infrastructure/pts/client.ts) · [Receiver upload middleware](../../pts-system/api/src/controllers/uploads.controller.ts) |
| Receiver reports HTTP 200 and the transaction remains pending | Check for a proxy-generated page or a JSON envelope with the wrong protocol, packet count, type, numeric ID or `Message`. An invalid acknowledgment keeps the row pending. Look up the business transaction at the receiver before changing anything, since a lost or invalid response can follow a receiver commit. [Acknowledgment checks](../src/infrastructure/pts/client.ts) · [Lost-response evidence](verification/2026-11-25-com10.md) |
| FCC shows `delivered`, but the transaction is missing in POS | Match the controller, pump, PTS transaction, original end time and nozzle. Inspect the receiver's `pts_upload_received` and `pts_transaction_persisted` events, review status and active POS filters. Check customer matching, printing and verification in PTS when the transaction row exists. [Receiver audit](../tests/station-bench/audit.mjs) · [Receiver processing](../../pts-system/api/src/services/transaction-processing.service.ts) |
| Pump monitor is blank or stale | If `lastStatusUpload` is null, check whether all three addresses have been classified since startup. For a failed attempt, check `/api/v1/pump_status` routing and the reply. If the FCC reports delivery, compare controller IDs and `receivedAt` in the receiver's live roster. Check status expiry and the matching station configuration. [Publisher](../src/application/publish-pump-status.ts) · [Receiver monitoring](../../pts-system/api/src/controllers/monitoring.controller.ts) |

Use the [read-only PostgreSQL queries](operations.md#inspect-the-postgresql-database) to see the source transaction and its place in the upload queue.

## Study the paths without a live station

1. Trace a sample frame into a parsed transaction, a PTS envelope and a stored body. [Capture tests](../tests/capture.test.ts)
2. Follow commit and dispenser release in order, then read the cases for reconnect recovery and receiver outages. [Service tests](../tests/transaction-flow.test.ts)
3. Read the HTTP client beside the tests for acknowledgment validation, per-pump scheduling and restart behavior. [HTTP client](../src/infrastructure/pts/client.ts) · [Uploader tests](../tests/uploader.test.ts)
4. Follow startup, offline detection, transition ordering and heartbeat recovery in the status publisher and its tests. [Live publisher](../src/application/publish-pump-status.ts) · [Status tests](../tests/live-status.test.ts)
5. Compare a receipt, the database, receiver storage and POS history using test identities. [Manual COM10 walkthrough](../README.md#simulate-one-transaction-yourself-on-com10) · [Isolated POS acceptance bench](../README.md#isolated-pos-variant)
