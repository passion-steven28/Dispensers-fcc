# Sales-only forecourt controller

**Design for review · 25 November 2026**

The mini server collects completed CNG sales from three dispensers on one RS-485 bus. Each dispenser can take its next sale as soon as the FCC has safely stored the previous one on local disk. The existing `pts-system` receives completed transactions through its PTS-2 upload endpoint and owns customer matching, receipts and subsequent processing.

## Scope and approach

**Selected for v1:** one Node.js/TypeScript service with Express, one serial polling loop, one SQLite database and one independent HTTP delivery loop. Its only outbound PTS packet type is `UploadPumpTransaction`. Polling `STATUS` stays on the serial bus because it tells the FCC when a sale is ready. The FCC reads the reported selling price from each transaction.

The earlier approach also uploaded station configuration and live pump snapshots. Those uploads would support station setup and a live display but are deferred by the sales-only decision. Direct controller queries through `/jsonPTS` and price changes through `SET_PRICE` are also outside v1. A station can ingest completed sales from this FCC without configuration uploads. POS workflows that require selectable pumps or pre-entered customer requests need the corresponding controller/pump/nozzle mapping already configured in `pts-system`.

## Capture and release the dispenser

| Step | FCC behavior |
| --- | --- |
| Poll | Use one configurable port at 19200 baud, 8 data bits, even parity, 1 stop bit, flow control off. Poll addresses `01`, `02`, `03` in rotation with one outstanding request. Default spacing is 500 ms between scheduled nozzle polls. |
| Detect | `01` means idle and `02` means fueling. On `03`, immediately send `GET_TXN` to that address. Give the other nozzles their turn after a bounded exchange, including on timeout. |
| Validate | Assemble complete ASCII frames ending in CRLF across arbitrary serial reads. Match address and expected reply type. Check the two uppercase hexadecimal XOR digits over the bytes after the colon and before the final pipe. Use the written checksum rule on PDF page 4. Validate the transaction identity, calendar date, time and numeric fields before capture. |
| Commit | In one SQLite transaction insert the source sale, its fixed PTS identity, its exact outbound JSON and its pending delivery state. A successful durable commit is the release condition, whether the network is up or down. |
| Release | Send `ACK_TXN` with the dispenser's original transaction ID. A matching `ACK_OK` confirms release. An HTTP request, retry or timeout never holds the serial bus. |

After a restart or lost serial acknowledgment, poll first. If a nozzle still reports `03`, reread its record. An identical sale already committed can be acknowledged again. If it now holds a different sale, capture that sale on its own merits. If the nozzle is idle or fueling, retire any outstanding local acknowledgment for its previous sale as release observed. Never send a stale acknowledgment solely because it remains in SQLite.

An incomplete frame, checksum mismatch, invalid record, conflicting repeat or failed commit leaves the dispenser's record unacknowledged and produces a local diagnostic. A serial disconnect closes the failed handle, reconnects with bounded backoff and resumes polling all addresses. Other responsive nozzles continue to get turns when one fails. Loss of disk durability must stop releases even while PTS is reachable.

## PTS-2 sale contract

Use HTTP Basic authentication and `Content-Type: application/json` on **`POST /api/v1/transactions`**. Send one packet per request. Provision a stable hexadecimal `PtsId` of 1–24 characters for this FCC. A configured station timezone, initially `Africa/Dar_es_Salaam`, must agree with the receiver. `DateTime` carries the dispenser's local clock reading, with no offset. Capture and delivery timestamps have separate UTC columns.

In the PDF example for address `01`, the dispenser reports 12.64 kg at 321 TSh/kg and a sale amount of 4,058 TSh. The FCC sends the reported amount even when rounding the product locally would give a different result.

```json
{
  "Protocol": "jsonPTS",
  "PtsId": "FCC001",
  "Packets": [{
    "Id": 1,
    "Type": "UploadPumpTransaction",
    "Data": {
      "Pump": 1, "Nozzle": 1, "Transaction": 1050,
      "DateTime": "2025-02-15T11:30:45",
      "FuelGradeId": 1, "FuelGradeName": "CNG",
      "Volume": 12.64, "Price": 321, "Amount": 4058, "TotalVolume": 1538970.98
    }
  }]
}
```

| Source | Mapping decision |
| --- | --- |
| Station mapping | Default addresses `01/02/03` to pumps `1/2/3`, each with nozzle `1`. Configure pump, nozzle and fuel grade to match the installation. Validate three distinct addresses and pump IDs at startup. The receiver's transaction identity uses controller, pump, transaction number and end time. |
| `TXN_ID` | Retain the original digit string for the dispenser ACK. Use its numeric value for PTS `Transaction` when in the supported range 1–65535 and free for that pump and end time. For other values or a collision, choose a free number in that range for the same pump/time, persist it in the capture commit and reuse it on every retry. Keep large source IDs as text. |
| `DATE`, `TIME` | Parse `YYMMDD` and `HHmmss` to `20YY-MM-DDTHH:mm:ss`. Delayed sales keep that exact timestamp. Invalid device dates require attention at the dispenser. |
| `VOL`, `TOT_VOL` | The dispenser measures CNG by mass. Map the sale quantity and cumulative quantity in kg directly to the numeric PTS fields `Volume` and `TotalVolume`. |
| `PRICE`, `AMT` | Map the reported unit price in Tanzanian shillings per kilogram (TSh/kg) to `Price` and the reported sale amount in Tanzanian shillings (TSh, currency code `TZS`) to `Amount`. Preserve all four source decimals in SQLite and validate that the JSON numbers preserve their values. |
| Other PTS-2 fields | Omit unavailable telemetry, including `DateTimeStart`, live flow rate, cumulative amount and tags. The source supplies a completion time only. `PtsId`, fuel grade and pump mapping are installation settings, not observations from the dispenser. |

**Existing POS display limitation.** For a 12.64 kg sale, the FCC sends `"Volume": 12.64`. The Flutter sale detail displays `12.64 L` because its unit label is hardcoded. The number on that screen represents kilograms for these CNG pumps. Correcting the label belongs to a separate POS change. [Flutter sale detail](../../../../pts-system/app/lib/ui/features/transactions/transaction_views.dart)

Assign packet `Id` from the local capture sequence, cycling through 1–65535. It identifies a packet within an HTTP request. The business sale number is `Data.Transaction`. Accept delivery only on HTTP 200 and a `jsonPTS` response with the single matching packet `Id`, `Type: "UploadPumpTransaction"` and `Message: "OK"`. Validate the outbound domain fields before capture because the receiver can acknowledge a raw upload that did not become a usable sale. The receiver fingerprints controller, type and normalized packet data, and uses a separate transaction identity. Replaying the frozen envelope covers the case where the receiver committed the sale but its response disappeared.

## SQLite and delivery

Use a single `sales` table as both the local ledger and the pending-upload queue. Store the controller identity, source address/ID, original timestamp and measurements, raw sale frame, frozen PTS envelope, capture time, dispenser release state, delivery state, attempts, next attempt, last error and delivered time. Index pending work by pump and capture order. Enforce a unique local key on controller, source address and normalized source transaction ID, following the PDF's per-nozzle uniqueness rule. Compare the decoded original fields on reread. If the same source ID reappears with different sale facts, retain the original and flag the conflict without releasing the disputed sale. Manage a physical dispenser replacement or counter reset explicitly before reusing its identity. A second unique constraint protects the receiver's controller/pump/PTS transaction/end-time key.

Use a local persistent filesystem, SQLite WAL, `synchronous=FULL`, versioned migrations and short transactions. Keep delivered records across restarts. The uploader selects the oldest undelivered sale for each pump and serves pumps fairly. Use one in-flight upload, a finite HTTP timeout, and persisted backoff with jitter for timeouts, 429s, server failures or an ambiguous acknowledgment. A persistent payload rejection or authentication failure keeps the sale and surfaces the error, with slow or configuration-triggered retries. An older rejected sale holds later uploads for that pump. Collection on the bus continues. On restart an unconfirmed delivery is eligible for replay. Customer matching for delayed uploads follows the existing station behavior.

## Application layout and operation

| Boundary | Responsibility |
| --- | --- |
| `src/server.ts`, `src/config.ts` | Validate configuration once, open storage, start workers and the HTTP server, handle shutdown. |
| `src/serial/` | Serial adapter, frame parsing and encoding, sequential poll/capture/ACK loop. |
| `src/sales/` | Validate sale facts, map them to the receiver contract and decide whether a reread is identical. |
| `src/storage/` | SQLite schema and queries for capture, release, pending deliveries and diagnostics. |
| `src/pts/` | Authenticated transaction client, reply validation, retry scheduling. |
| `src/http/` | Read-only Express diagnostics. Route handlers read worker/storage state and never issue dispenser commands. |

Use `SERIAL_PORT` for the Linux RS-485 device or Windows `COM10`. Prefer a stable Linux device path where the adapter provides one. Make baud rate, station mapping, controller ID, PTS base URL and upload credentials, SQLite path and diagnostics listener configurable. Use the receiver's HTTPS endpoint in production where available. Keep credentials outside source control and logs. Run one instance under a dedicated Linux service account with serial-device and database-directory access. Express listens on loopback by default. A process liveness route and a diagnostics route expose serial connectivity, last successful poll per address, last capture, queue depth/age and last upload result. PTS unavailability is a delivery condition rather than a reason to restart the process. On shutdown stop scheduling work, bound outstanding operations and close the port and database. Let Linux restart the service. The same application runs against the existing Windows virtual bus.

The proposed Linux baseline is a two-wire adapter with automatic transmit/receive direction. Confirm the installed adapter model and direction mode before deployment. A host-controlled adapter needs its documented Linux RS-485 direction setting in the serial adapter layer. Verify turnaround on the real adapter by alternating addressed requests and replies at 8E1; the COM10 test exercises the protocol only.

## Acceptance

1. On the COM10 bench, complete simultaneous sales from the three virtual dispensers. Verify each pump/nozzle and original date/time. Compare `Volume` and `TotalVolume` to the source kg, `Price` to source TSh/kg and `Amount` to the exact TSh charged. Include a fixture where the reported amount differs from a locally rounded calculation. Only completed-sale packets reach a test PTS receiver.
2. Disconnect the receiver, complete and ACK a sale, then make another sale on that same nozzle during the outage. Restart the FCC and restore connectivity. Both sales appear once, in order, with original timestamps.
3. Crash immediately before commit, after commit before `ACK_TXN`, and after the recipient commits before local delivery confirmation. Verify recovery, one local row per sale and one business transaction per sale at the receiver.
4. Exercise a read split across buffers, two frames in one read, wrong addresses, checksum failures, missing fields, a disconnected adapter, a silent nozzle, a rejected HTTP upload and a full disk. Confirm serial fairness, retained pending data and observable diagnostics.
5. Verify the same source ID on two dispensers, an oversized source ID, and a changed replay of one source ID. Confirm stable PTS numbering and that conflicting data cannot silently replace a sale.
6. Use an isolated `pts-system` deployment to check the transaction in station history after replay, including a delayed sale. Exercise existing customer matching with an already configured test slot. The live-status screen and configuration bootstrap receive no updates from this FCC in v1.

Commissioning requires the station's upload URL and credentials, a dedicated FCC identity that has no prior sales at that station, and the correct pump/nozzle/grade mappings. Keep that identity and the SQLite ledger together across mini-server replacements. Configuration changes apply to future captures. For a replacement dispenser using the same source address, verify its next counter is beyond the occupied source IDs before enabling collection. A cutover requiring reuse of a previous PTS-2 identity needs separate reconciliation of its historical keys. Back up the database with a SQLite-consistent backup because, after a dispenser has been released, the FCC can hold the only copy of a sale that still awaits delivery.

For a consistently rejected upload, record the receiver's sanitized reason and the local sale ID. The operator can repair credentials, routing or receiver availability and retry the stored envelope. A disputed sale requiring different business data stays visible for manual reconciliation with station records. V1 exposes neither an automatic skip nor an API to rewrite an already captured sale.

The design fixes the wire contracts and recovery rules. Package versions, library choices within the boundaries above, migration tooling and concrete backoff constants can be settled during implementation against the mini server's Linux architecture and the Windows bench.

**Contract references:** [dispenser protocol, pages 3–8](../../../FORECOURT%20AUTOMATION%20PROTOCOL.pdf), [local bench guide](../../../README.md), [PTS upload handler](../../../../pts-system/api/src/controllers/uploads.controller.ts), [receiver transaction key](../../../../pts-system/api/src/repositories/transaction.repository.ts), [PTS-2 payload fixture](../../../../pts-system/api/examples/pts-upload.json), and [receiver retry tests](../../../../pts-system/api/tests/uploads-app.test.ts).
