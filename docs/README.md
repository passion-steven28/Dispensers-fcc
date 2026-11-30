# Dispenser FCC documentation

The Dispenser FCC is a TypeScript service for a station with three CNG dispensers on one RS-485 bus. The FCC polls each address, saves completed sales to a local SQLite ledger, and releases a dispenser after its sale is committed. It sends those stored sales and current pump states to `pts-system`, the separate receiver and POS service.

## Where to start

| What you need to do | Start here |
| --- | --- |
| Understand how the repository fits together or find the code for a feature | [Codebase study guide](codebase.md) |
| Follow a serial frame, read a `jsonPTS` packet, or trace a sale into the POS | [Dispenser protocol and PTS integration](pts-integration.md) |
| Set up the FCC, run the simulator, deploy to Linux, or move the ledger | [Setup and operations](operations.md) |
| Diagnose a silent pump, a held sale, a delivery backlog, or a missing receipt | [Troubleshooting runbook](troubleshooting.md) |
| Follow the existing physical two-PC setup on Windows | [Station procedure](../steps.md) |
| Review evidence from the earlier three-dispenser acceptance run | [COM10 and isolated POS evidence](verification/2026-11-25-com10.md) |

## The two data paths

```mermaid
flowchart LR
    Pumps[Three CNG dispensers] <-->|RS-485 ASCII requests and replies| Poll[Serial poller]
    Poll -->|Completed sale| Ledger[(SQLite ledger)]
    Ledger -->|Stored jsonPTS sale| Uploader[Sale uploader]
    Uploader -->|UploadPumpTransaction| PTS[pts-system receiver]
    Poll -->|Current pump states| Live[Live status publisher]
    Live -->|UploadStatus| PTS
    PTS -->|Accepted sales| POS[POS processing and receipts]
    PTS -->|Live state| Dashboard[Pump dashboard]
    Poll --> Diagnostics[Local diagnostics]
    Ledger --> Diagnostics
    Uploader --> Diagnostics
    Live --> Diagnostics
```

1. **The dispenser has a completed sale.** Its `STATUS` reply is `03`. The FCC requests the receipt with `GET_TXN` and validates the returned `TXN`.
2. **The FCC has a durable copy.** SQLite commits the source facts and the exact JSON the FCC will send. Only then does the poller issue `ACK_TXN` with the original dispenser ID. A valid `ACK_OK` confirms release. A later state or transaction can also show that the old sale has cleared.
3. **PTS has accepted delivery.** The uploader reads the stored JSON. A matching HTTP acknowledgment marks the row delivered. Receiver matching, review, and receipt handling have their own states.
4. **The dashboard receives current state independently.** Live snapshots are refreshed every five seconds once the whole roster is known. Sales survive an FCC restart in SQLite. Live status is rebuilt from subsequent polls.

Start at `startService` to see where the workers are wired, then trace `pollOnce` for capture and release. The two PTS workers use the same HTTP client with different packet types and routes. [Service entry point](../src/server.ts) · [Serial poller](../src/serial/poller.ts) · [Sale storage](../src/storage/sales-store.ts) · [PTS client](../src/pts/client.ts)

## Terms used in the guides

| Term | Meaning here |
| --- | --- |
| FCC | Forecourt controller implemented by this repository. It connects the dispensers to the station receiver. |
| Dispenser address | The two-digit identifier on the serial bus, such as `01`. Station JSON maps it to a POS pump, nozzle, and fuel grade. |
| PTS / `pts-system` | The downstream service receiving the FCC's HTTP packets. A separate checkout contains the receiver, operator pages, POS logic, and receipt processing. |
| `PtsId` / `PTS_ID` | The station controller identity used in uploads and bound to its local ledger. |
| Source `TXN_ID` | The dispenser's own transaction number, scoped to its serial address. The original digits go back in `ACK_TXN`. |
| `saleId` | The FCC's local SQLite row ID. Use it to correlate capture, release, and delivery events. |
| `Id`, `Transaction`, and the POS transaction ID | `Id` identifies a `jsonPTS` packet. `Data.Transaction` is the receiver-facing sale number. The POS assigns its own record ID. See the [identifier reference](pts-integration.md#3-keep-the-identifiers-straight). |
| Totalizer | The cumulative volume reported by that dispenser when the sale ends. The station records CNG volume and totalizer in kg, unit price in TSh/kg, and amount in TSh. |

For a first study session, trace one idle poll and one completed sale in the [codebase guide](codebase.md), then run the automated tests or an [isolated simulator session](operations.md). Use the protocol PDF for the serial contract, the current source and tests for implemented behavior, and the dated acceptance record for the setup and results observed during that run. [Bundled protocol PDF](../FORECOURT%20AUTOMATION%20PROTOCOL.pdf) · [Tests](../tests)
