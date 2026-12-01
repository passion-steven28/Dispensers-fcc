# Dispenser FCC

This service reports the live state of three CNG dispensers on a shared RS-485 port and collects their completed sales. Once SQLite commits a sale locally, the FCC releases that dispenser and retries the sale upload independently.

For a local run, install Node.js 24.12 or later in the 24.x line. From the project directory run `npm ci` and `npm run build`, copy `.env.example` to `.env` if you are setting up a new environment, and fill in the station settings. Set `SERIAL_BAUD=19200` for the local COM10 bench, then run `npm start`. Check `http://127.0.0.1:7080/diagnostics` for a recent poll from each address.

The [project documentation](docs/README.md) explains the system from dispenser to POS with diagrams, examples, and links to the implementation.

- [Codebase study guide](docs/codebase.md)
- [Dispenser protocol and PTS integration](docs/pts-integration.md)
- [Setup and operations](docs/operations.md)
- [Troubleshooting runbook](docs/troubleshooting.md)

## Existing station procedures

- [Station configuration and startup](#run-the-fcc)
- [Live pump status in pts-system](#live-pump-status-in-pts-system)
- [Local diagnostics](#local-diagnostics)
- [Watch the FCC logs on Windows](steps.md#watch-the-fcc-logs)
- [Linux service installation](#install-on-linux-with-systemd)
- [Backup, restore and dispenser replacement](#back-up-restore-and-reconcile-counters)
- [Simulate one sale yourself on COM10](#simulate-one-sale-yourself-on-com10)
- [Manual Windows test bench](#manual-windows-test-bench)
- [Compiled FCC acceptance on COM10](#compiled-fcc-acceptance-on-com10)

## Simulate one sale yourself on COM10

Use three PowerShell windows. The first runs an isolated copy of the existing `pts-system` with printing disabled. The second runs the FCC. The third lets you lift and finish a sale on the normal Windows simulator at your own pace.

1. **Start the test receiver.** In the first PowerShell window, run these commands.

   ```powershell
   Set-Location 'D:\DEV\TS\BACK-END\express\Dispensers-fcc'
   npm.cmd run build
   node tests/station-bench/run.mjs --manual
   ```

   Keep this window open. It prints a start command for the FCC and a browser URL ending in `/ops/transactions`. Open that URL. Each session has its own database and port. The [isolated station prerequisites](#isolated-pos-variant) apply.

2. **Start the FCC.** In the second window, paste the FCC start command printed in step 1. Leave it running. It polls COM10 at 19200 baud, 8E1. The normal simulator should own COM11–COM13 on the SerialLoom bus **Forecourt - 3 dispensers**. If you are starting the simulator after a reboot, use the [simulator start command](#start-stop-and-repeat-the-tests) in a separate window. Docklight on COM9 can observe the traffic.

3. **Lift pump 1.** In the third window, inspect the three addresses, then lift the idle nozzle on pump 1.

   ```powershell
   Set-Location 'D:\DEV\TS\BACK-END\express\Dispensers-fcc'
   $diag = 'http://127.0.0.1:7080/diagnostics'
   (Invoke-RestMethod $diag).nozzles | Format-Table address,status,lastError
   .\DispenserBus.ps1 -Action Lift -Address '01' | Select-Object Address,Status,LiftPrice
   ```

   A fresh poll shows `01` for idle. Lift returns `02` for fueling. Open the printed URL ending in `/ops/pumps` to see pump 1 change to **Filling**. The Transactions page stays empty until you finish.

4. **Finish 12.64 kg and read the receipt.**

   ```powershell
   $sale = (.\DispenserBus.ps1 -Action Finish -Address '01' -Volume 12.64).Pending
   $sale | Format-List TXN_ID,DATE,TIME,VOL,PRICE,AMT,TOT_VOL
   ```

   The FCC sees completion (`03`), reads the transaction, commits it to SQLite and acknowledges it. The nozzle returns to `01` automatically. At the simulator's default price of 321 TSh/kg, the receipt shows 4,057 TSh.

5. **See the sale in the POS.** Refresh the Transactions page from step 1. Match the pump, nozzle, **Ended** time, **Volume**, **Price** and **Amount** against the receipt. The page's **Transaction** column is the POS record ID. To check delivery from the FCC, run:

   ```powershell
   Invoke-RestMethod $diag | Select-Object pendingCount,lastCapture,lastUpload | ConvertTo-Json -Depth 4
   ```

   For this sale, `lastCapture.sourceId` matches `TXN_ID`, `lastUpload.status` is `delivered`, and `pendingCount` is zero. After you inspect the sale, stop the FCC with **Ctrl+C** in window 2, then press **Enter** in window 1. This removes the disposable POS database. The normal simulator retains the sale counter and totalizer.

## Manual Windows test bench

Three independent virtual dispensers share the SerialLoom bus **Forecourt - 3 dispensers**. Docklight provides manual FCC controls and displays bus traffic. The PowerShell simulator owns the three dispenser ports and remembers each nozzle's state.

| Application | Port | Purpose |
| --- | --- | --- |
| Docklight with `Dispenser-Bus-FCC.ptp` | COM9 | Send FCC commands manually, or watch another FCC poll |
| Your FCC application | COM10 | Poll addresses `01`, `02`, and `03` sequentially |
| Simulated dispensers | COM11, COM12, COM13 | Nozzles `01`, `02`, and `03`, respectively |

Use **19200 baud, 8 data bits, even parity, 1 stop bit, flow control off**. When your FCC polls on COM10, leave the Docklight send buttons alone. Both requests and replies from the other ports appear as RX in Docklight. The old two-port bridge is stopped and the new bus starts when SerialLoom opens.

### Run a sale in Docklight

Open PowerShell in this project folder. The following example uses nozzle `01`. Use the corresponding address and Docklight buttons for `02` or `03`.

| Step | Action | Expected result |
| --- | --- | --- |
| 1 | Click **01 STATUS**, then **01 SET_PRICE 321** in Docklight. | `STATUS` returns `01` (idle). The price update returns `OK`. |
| 2 | Run `.\DispenserBus.ps1 -Action Lift -Address '01'`. Click **01 STATUS**. | `02` (fueling). The other nozzles keep their own states. |
| 3 | Run `.\DispenserBus.ps1 -Action Finish -Address '01' -Volume 12.64`. Click **01 STATUS**. | `03` (transaction complete). |
| 4 | Click **01 GET_TXN**. Validate and store the returned `TXN` record. Try **GET_TXN** again before acknowledging. | Both reads return the same ID, date, time, volume, price, amount and cumulative volume. |
| 5 | Click **01 ACK_TXN enter ID** in the ASCII view and enter the digits from `TXN_ID`. Click **Send**, then **01 STATUS**. | `ACK_OK`, followed by `01` (idle). Another **GET_TXN** returns `CODE=01;DESC=NO_TXN`. |

In your FCC, iterate the three addresses in order. The PDF recommends 500 ms per nozzle. When a nozzle reports `03`, read its sale immediately, verify the checksum and persist the sale before sending `ACK_TXN`. Use dispenser address and transaction ID together to recognize repeats, and store the transaction timestamp. Each dispenser starts its own ID sequence at `1050`.

### Start, stop and repeat the tests

The bench is already configured on this PC. To start it again after a reboot, open SerialLoom, confirm the five-endpoint bus is running, and run the following in PowerShell. Keep that PowerShell session open. Open `Dispenser-Bus-FCC.ptp` in Docklight and click **Start Communication**.

```powershell
.\DispenserBus.ps1 -Action Start -Ports COM11,COM12,COM13
```

Use another PowerShell session to inspect all nozzles or to stop the simulator. Pending sales, prices, transaction IDs and totalizers persist in `%LOCALAPPDATA%\DispenserFcc\VirtualBus`.

```powershell
.\DispenserBus.ps1 -Action Status | Format-Table Address, Status, Price, TotalVolume, NextId
.\DispenserBus.ps1 -Action Stop
```

To run the automated acceptance test, stop the normal simulator and pause any other FCC polling on COM10. Run the test below, then restart the normal simulator with the start command above. Docklight can monitor the entire test on COM9.

```powershell
.\Test-DispenserBus.ps1
```

The test creates its own temporary state and prints the receipt directory. It runs overlapping sales on all three addresses, restarts with three sales awaiting acknowledgment, validates and stores the recovered receipts, checks duplicate acknowledgments and error frames, and makes a second sale on nozzle `01` to check its next ID and totalizer.

### Compiled FCC acceptance on COM10

Use Windows PowerShell, Node.js 24.12 or later in the 24.x line and the running all-virtual **Forecourt - 3 dispensers** SerialLoom bus above. Close other COM10 polling clients. Docklight can monitor COM9 with `Dispenser-Bus-FCC.ptp`. Finish any separate `Test-DispenserBus.ps1` preflight first. If the regular simulator is running, stop it with `.\DispenserBus.ps1 -Action Stop` and wait for `%LOCALAPPDATA%\DispenserFcc\VirtualBus\ready.json` to disappear. Restart that instance after the test with `.\DispenserBus.ps1 -Action Start -Ports COM11,COM12,COM13`.

```powershell
npm.cmd ci
if ($LASTEXITCODE -ne 0) { throw 'Install failed' }
npm.cmd run build
if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
$env:FCC_TEST_SERIAL_PORT = 'COM10'
try {
    node --test '--test-name-pattern=COM10 acceptance' dist/tests/sale-flow.test.js
    if ($LASTEXITCODE -ne 0) { throw 'COM10 acceptance failed' }
} finally {
    Remove-Item Env:FCC_TEST_SERIAL_PORT -ErrorAction SilentlyContinue
}
```

With the `FCC_TEST_PTS_*` and `FCC_TEST_POS_API_KEY` settings unset, this runs a local HTTP receiver. The compiled FCC and the PowerShell simulator use a fresh ledger, controller identity and dispenser state. The harness checks the virtual devices and port availability, waits for all three idle and fueling polls, then finishes three sales at 321 TSh/kg. The 12.64, 2.50 and 3.75 kg receipts should show 4057, 803 and 1204 TSh. Two more sales on pump 1 while the receiver is offline should release IDs 1051 and 1052 for 321 and 642 TSh, with totalizers of 13.64 and 15.64 kg. Both survive the FCC restart. Recovery should produce six received POSTs and five sales with the final queue empty, including one byte-identical retry after the receiver commits 1051 and drops the reply.

The test prints its unique `%TEMP%\fcc-com10-*` directory. It retains the live ledger `fcc.sqlite` with its WAL files, a standalone `ledger.snapshot.sqlite`, the simulator's `receipts.json`, `http-attempts.json` containing exact bodies and hashes, `receiver-sales.json`, and timestamped `observations.json` showing the outage, restart and releases. The normal `npm test` run skips COM10 unless explicitly selected. [Verified COM10 and isolated POS results, 25 November 2026](docs/verification/2026-11-25-com10.md)

#### Isolated POS variant

With the same COM10 bench prepared and the FCC built, run the following from the FCC directory. Install Bun and Docker Desktop with its local Linux engine, and install the dependencies in the sibling `pts-system/api` checkout using its lockfile first. The runner uses that checkout's real Express app, MySQL migrations, transaction processor and POS endpoints.

```powershell
docker pull mysql:8.4.13  # Once per Docker engine
node tests/station-bench/run.mjs
if ($LASTEXITCODE -ne 0) { throw 'Isolated station acceptance failed' }
```

For another checkout location, pass the API directory as the sole argument, for example `node tests/station-bench/run.mjs ..\station-checkout\api`. Each execution generates new credentials and a fresh controller ID, starts a uniquely named disposable MySQL container on a random loopback port, and launches the receiver with simulated fiscal receipts and printing disabled. It verifies the five raw MySQL uploads against simulator receipts and the FCC ledger, independently counts the six POSTs at the receiver, and queries the five POS sale details. It writes `station-audit.json` beside `ledger.snapshot.sqlite` inside the printed bench directory, then stops its receiver and removes its temporary database. The evidence survives teardown. Restore the regular simulator as described above.

To target a separately managed isolated receiver, configure simulated fiscal receipts, printing disabled, timezone `Africa/Dar_es_Salaam`, and a fresh test controller with pumps 1–3, one CNG nozzle each, and empty transaction and customer request history. Set these variables privately in the PowerShell session before running the COM10 test command.

| Variable | Value |
| --- | --- |
| `FCC_TEST_PTS_URL` | The isolated receiver origin, `http://127.0.0.1:<port>` |
| `FCC_TEST_PTS_ID` | Preconfigured hexadecimal test controller ID |
| `FCC_TEST_POS_API_KEY` | Separate POS bearer key for listing sales and creating the test request |
| `FCC_TEST_PTS_CONTROL` | Absolute path to a PowerShell script that controls this isolated receiver |

The control script accepts `-Action Offline` and `-Action Online`. Offline must stop the dedicated receiver process and return after its HTTP port refuses connections. Online must relaunch that receiver against the same database on the same port and return after the POS API is ready. Use explicit fixture identity checks in this script and start background children with `-WindowStyle Hidden`. Preserve receiver logs across restarts for the POST count. Each command must exit successfully within 60 seconds. The test leaves the isolated receiver running for the final storage audit.

The harness checks the receiver is unreachable during both sales. After restarting the FCC with both rows pending, it restarts the receiver while the forwarding relay stays offline and creates one waiting POS request for pump 1/nozzle 1. It forwards the stored bytes, observes the customer match on 1051 before dropping the reply, and checks the same POS transaction ID on replay before forwarding 1052. It compares all five receipts with the controller's POS history and transaction detail, including original end time, units, price, amount and conflict flag.

For a separately managed receiver's storage audit, query the isolated database with the verified controller ID and compare the five stored rows' `data_json` values, including `TotalVolume`, to `receipts.json`. The corresponding receiver logs should show six accepted transaction POSTs. A rerun needs a fresh empty identity.

```sql
SELECT id, packet_id, data_json
FROM pts_uploads
WHERE pts_id = ? AND type = 'UploadPumpTransaction'
ORDER BY id;
```

### Protocol choices

- Pages 3–7 define four custom ASCII commands, `STATUS`, `SET_PRICE`, `GET_TXN`, and `ACK_TXN`. Nozzle lift and finish are local operator actions. The simulator only transmits in response to an addressed FCC request.
- Each frame ends in CRLF. The checksum is the uppercase two-digit XOR of the ASCII bytes after the colon and before the final pipe. Following page 4 gives `:01|STATUS|02|17` for fueling. Page 5 prints `6B` for that example.
- Volume has two decimal places. The simulator locks the unit price when the nozzle is lifted, uses local time at completion, and rounds the sale amount to the nearest whole unit, with halves rounded up. The PDF leaves rounding and units unspecified. At price `321`, volume `12.64` gives `4057.44` and this simulator reports `4057`. The printed example on page 6 reports `4058`.
- A completed sale stays available until its matching acknowledgment. A wrong ID leaves it pending. Repeating the last successful acknowledgment returns `ACK_OK` without clearing a newer sale. The FCC can recover after a restart by polling each address for `03`.

See the [Forecourt Automation Protocol](./FORECOURT%20AUTOMATION%20PROTOCOL.pdf), particularly pages 3–8, for framing, transaction fields and recovery.

## Run the FCC

Use Node.js 24.12 or later in the 24.x line. Install and build on the target OS and CPU architecture so the native serial binding matches the host.

```sh
npm ci
npm run build
npm test
```

For a local run, copy `.env.example` to `.env` and set the station values before running `npm start` (Windows PowerShell can use `npm.cmd start`). The start command loads an optional `.env` in the working directory. Direct invocation with `node /absolute/path/to/dist/src/server.js` reads the process environment. Relative configuration and ledger paths resolve from the working directory. Use absolute paths for a service.

Set `STATION_CONFIG` to a station JSON with the three address, pump, nozzle and grade mappings. Start from `config/station.json`. Set `PTS_ID` to the station's dedicated hexadecimal controller ID and `PTS_BASE_URL` to its HTTPS receiver address. Transaction and live-status uploads use no credentials. Set `STATION_TIMEZONE` to the receiver's timezone and check the dispenser clocks. The initial timezone is `Africa/Dar_es_Salaam`. Configure matching pumps and nozzles in the POS for customer matching.

Each `fuelGradeName` can occupy up to 255 KiB as a UTF-8 JSON string, including its quotes and escapes. Startup checks this limit to reserve space for the rest of the sale. Capture checks the full 256 KiB upload limit before committing or acknowledging a new sale. If a dispenser still holds a sale whose frozen upload from an older installation exceeds the limit, the FCC keeps it on the dispenser for reconciliation.

Run one FCC per bus and keep its local persistent SQLite ledger with its PTS identity. The FCC commits each sale and its exact outbound JSON before releasing the dispenser. PTS uploads continue independently while polling rotates through the three addresses. The reported sale quantity and totalizer are in kg, price in TSh/kg and amount in TSh. The current Flutter detail screen displays the kg value with an `L` label.

### Live pump status in pts-system

Open `/ops/pumps` on the receiver configured in `PTS_BASE_URL`. Each FCC snapshot contains all three mapped pumps. The screen shows **Idle** for `01`, **Filling** for `02`, and **complet** for `03`. Completion lasts until the next idle reply. Final kg and TSh appear in the completed sale.

The FCC sends an `UploadStatus` packet to `POST /api/v1/pump_status` when a state changes and refreshes the snapshot every five seconds. Three consecutive unanswered or invalid STATUS polls mark that pump **Offline**. A valid reply restores it immediately. At startup, the FCC waits until it can classify every pump. After a receiver outage, the FCC sends the current roster on its next heartbeat. Completed sales have their own persistent delivery queue.

### Local diagnostics

```sh
curl --fail http://127.0.0.1:7080/health
curl --fail http://127.0.0.1:7080/diagnostics
```

`GET /health` returns HTTP 200 and `{"status":"ok"}` while the process serves requests, including during a receiver or serial outage. `GET /diagnostics` reads local state. Keep the default loopback `HTTP_HOST` on the station. `HTTP_PORT` defaults to 7080. Timestamps in these responses are Unix epoch milliseconds.

The FCC uses Pino for console output and saves JSON lines to `logs/fcc.<date>.<number>.log` by default. Files rotate daily or at 10 MiB. Set `LOG_DIRECTORY` to choose a folder, `LOG_TO_FILE=false` for console only, or `LOG_FORMAT=json` for machine-readable console output. The default `LOG_LEVEL=info` reports pump state changes, communication failures, and sale delivery. Use `LOG_LEVEL=debug` to see individual serial exchanges. With the provided systemd unit, follow live output using `journalctl -u dispensers-fcc -f`. The unit stores rotating files under `/var/log/dispensers-fcc`.

| Diagnostics field | Meaning |
| --- | --- |
| `serialConnected`, `nozzles` | Local port open state and, for each address, its last valid STATUS, `lastSuccessfulPollAt` and `lastError`. A never-polled address has null status and time. Inspect poll age and errors to identify a silent nozzle on an open port. |
| `lastCapture` | Latest committed `saleId`, pump, address, original `sourceId` and `capturedAt`. Null on an empty ledger. |
| `lastStatusUpload` | Most recent live snapshot delivery attempt, with its timestamp, status and any failure reason. Null until an attempt finishes. |
| `pendingCount`, `oldestPendingAgeMs` | Undelivered sales and elapsed time since the oldest pending capture. Age is null when the queue is empty. |
| `lastUpload` | This process's latest sale upload outcome (`delivered`, `retryable`, `rejected` or `storage-error`), timestamp `at`, local `saleId`, pump and sanitized `error`. Null until a result is available. |
| `pendingErrors` | Persisted `saleId`, pump and error for each pending sale with a recorded delivery failure, including after restart. |

For an HTTP error, diagnostics record the status and any recognized PTS upload code, such as `PTS HTTP 401 UNAUTHORIZED`. A missing, unreadable or unrecognized error code leaves just the status. Receiver error messages stay out of diagnostics and the ledger.

For a rejected upload, use its local sale ID and pump to reconcile with the receiver. Repair the account, mapping for future captures, or receiver as appropriate. A rejected pump head retains its original bytes and retries after five minutes. A corrected receiver can then accept the sale, followed by the remaining sales on that pump. For conflicting source facts, inspect the original receipt and the dispenser counter before returning that dispenser to use.

### Install on Linux with systemd

Place the application in `/opt/dispensers-fcc` and run `npm ci` and `npm run build` there under the deployment account. The service account needs read access to the compiled application, migrations and runtime dependencies. The unit expects the supported Node executable at `/usr/bin/node`. If the station uses a different installation, set the absolute executable path in `ExecStart`. Keep the application directory owned by the deployment account.

Run the following once using the station adapter's actual path. A typical USB serial adapter belongs to `dialout` or `uucp`. Check the resolved device owner, group and mode. If the OS restricts it to a privileged group, assign the adapter a dedicated group with a device-specific udev rule. Use the group with read/write access to this adapter.

```sh
sudo useradd --system --user-group --home-dir /var/lib/dispensers-fcc --no-create-home --shell /usr/sbin/nologin dispensers-fcc
device=/dev/serial/by-id/REPLACE_WITH_STATION_ADAPTER
stat -Lc '%n %U:%G %a' "$device"
sudo usermod -aG "$(stat -Lc %G "$device")" dispensers-fcc
sudo -u dispensers-fcc test -r "$device"
sudo -u dispensers-fcc test -w "$device"
sudo install -d -m 0750 -o root -g dispensers-fcc /etc/dispensers-fcc
sudo install -m 0640 -o root -g dispensers-fcc config/station.json /etc/dispensers-fcc/station.json
sudoedit /etc/dispensers-fcc/station.json
sudo install -m 0600 -o root -g root /dev/null /etc/dispensers-fcc/fcc.env
sudoedit /etc/dispensers-fcc/fcc.env
```

In the root-only `fcc.env`, set `SERIAL_PORT` to the verified device path, `SERIAL_BAUD=19200`, `STATION_TIMEZONE`, `PTS_ID` and `PTS_BASE_URL`. Use one assignment per line. The unit sets `STATION_CONFIG=/etc/dispensers-fcc/station.json` and `SQLITE_PATH=/var/lib/dispensers-fcc/fcc.sqlite`. Systemd creates the persistent directory through `StateDirectory=dispensers-fcc` and reads the environment file when starting the process.

```sh
sudo install -m 0644 deploy/dispensers-fcc.service /etc/systemd/system/dispensers-fcc.service
sudo systemd-analyze verify /etc/systemd/system/dispensers-fcc.service
sudo systemctl daemon-reload
sudo systemctl enable --now dispensers-fcc.service
systemctl status dispensers-fcc.service
curl --fail http://127.0.0.1:7080/diagnostics
```

Confirm fresh replies from all three addresses, restart with `sudo systemctl restart dispensers-fcc.service` and compare the last capture and pending queue with the same ledger. The unit uses `Restart=on-failure`. A normal stop sends SIGTERM, aborts active work and waits for resources to close. Verify the actual two-wire adapter's transmit/receive turnaround and unplug/replug behavior during commissioning. The baseline assumes automatic direction. A host-controlled adapter needs its model's documented driver configuration. [systemd execution settings](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)

### Back up, restore and reconcile counters

Use the SQLite CLI and a private backup destination on separate persistent storage. The online `.backup` command includes committed WAL data. A copy of the main file alone may omit acknowledged sales. Run these commands with read access to the live ledger and write access to the backup directory. Each invocation creates a fresh destination. Check and retain the backup with the station identity and mapping. [SQLite CLI backup commands](https://sqlite.org/cli.html)

```sh
set -eu
umask 077
ledger=/var/lib/dispensers-fcc/fcc.sqlite
backup_root=/mnt/station-backups/dispensers-fcc
mkdir -p "$backup_root"
snapshot=$(mktemp -d "$backup_root/fcc-XXXXXXXX")
backup="$snapshot/fcc.sqlite"
sqlite3 -readonly "$ledger" ".timeout 5000" ".backup '$backup'"
test "$(sqlite3 -readonly "$backup" 'PRAGMA integrity_check')" = ok
sqlite3 -readonly "$backup" "SELECT pts_id FROM pts_controller; SELECT count(*) AS pending FROM transactions WHERE delivery_state = 'pending';"
```

For a restore drill, use an isolated test identity, an isolated receiver and a test bus. Take the receiver offline, finish a sale, wait for its dispenser to return to idle and record the local `saleId` from diagnostics. Take the backup above while this sale is pending. Stop the source FCC and keep it stopped through replay. With `ledger`, `snapshot` and `backup` still set to the drill's paths, run the following with the observed ID.

```sh
sale_id=1 # Replace with the observed local capture ID
proof="SELECT id,pts_id,pump,address,hex(source_id_raw),hex(body) FROM transactions WHERE id=$sale_id AND delivery_state='pending';"
sqlite3 -readonly "$ledger" "$proof" > "$snapshot/source-proof"
test -s "$snapshot/source-proof"
restore_dir=$(mktemp -d "$snapshot/restore-XXXXXXXX")
restored="$restore_dir/fcc.sqlite"
sqlite3 -readonly "$backup" ".backup '$restored'"
test "$(sqlite3 -readonly "$restored" 'PRAGMA integrity_check')" = ok
sqlite3 -readonly "$restored" "$proof" > "$restore_dir/restored-proof"
cmp "$snapshot/source-proof" "$restore_dir/restored-proof"
```

Start one FCC against the restored database using the same test identity, the isolated receiver URL and a writable restore directory. Bring the receiver online, verify one matching business sale and check the queue drains. During production recovery, stop the original instance, preserve the latest database and WAL files together, and reconcile captures since the backup with receipts and receiver history before enabling the replacement. Transfer the verified database and configuration to the replacement host with correct service ownership. Keep a single active writer and transmitter for the station identity.

For a dispenser replacement or counter reset, record the old address, last acknowledged original dispenser ID, local capture ID, totalizer and last receipt. The FCC's local `transactions.id` and the dispenser's per-address counter are separate sequences. Inspect the occupied source range using numeric-text order so large counters remain exact.

```sql
SELECT id, address, source_id_raw, end_local, total_volume
FROM transactions WHERE address = '01'
ORDER BY length(source_id_normalized) DESC, source_id_normalized DESC LIMIT 1;
```

Before resuming polling, reconcile any held sale on the old unit and verify the replacement's next source ID is beyond the occupied range for that address. If its counter cannot be advanced, plan a new source-address mapping and reconcile the receiver's pump/time/transaction identities with the station first. Preserve past captures and their frozen identities. The FCC holds a reused ID with changed facts on the dispenser for operator reconciliation.
#   D i s p e n s e r s - f c c  
 