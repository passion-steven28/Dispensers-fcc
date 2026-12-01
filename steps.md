# Start the FCC and send one transaction to your real pts-system

**Current two-PC setup:** the FCC opens this PC's physical `COM14` at **9600 baud, 8 data bits, even parity, 1 stop bit**. Start the receiver using step 2 and the FCC using step 4. Leave SerialLoom stopped. Run the pump simulator on the second PC using that PC's own adapter and matching settings. Lift and finish on the second PC, then check the POS using step 7. For a first connection check, the FCC sends `:01|STATUS||15` and expects an idle pump to reply `:01|STATUS|01|14`. Each line ends with CR LF.

**Single-PC practice:** steps 3, 5 and 6 use the local SerialLoom bench. To return to that setup, stop the FCC, set `SERIAL_PORT=COM10` and `SERIAL_BAUD=19200` in its existing `.env`, then follow the numbered steps.

**Finishing a simulated transaction adds it to the real POS totals and automatically requests a paper receipt.** The example uses pump 1 and 12.64 kg. At 321 TSh/kg, that transaction is **4,057 TSh**.

## 1. Check what is already running

1. Switch on the printer, connect its USB cable to this PC, and check the paper.
2. Open [PTS Transactions](http://127.0.0.1:3001/ops/transactions). If you see your station's transaction history, the receiver is running. Skip step 2 below.
3. Open [FCC diagnostics](http://127.0.0.1:7080/diagnostics). Look for `"serialConnected": true` and addresses `01`, `02`, and `03`. Refresh after two seconds. If their `lastSuccessfulPollAt` values advance and `lastError` is `null`, the FCC and simulator are running. Skip steps 3 and 4 below.

**If both checks pass, go straight to step 5.** After a reboot, use steps 2–4 to start the missing services. Keep each service's PowerShell window open.

## 2. Start pts-system and its database

Open Docker Desktop and wait for the engine to be ready. Run these commands in PowerShell.

```powershell
Set-Location 'D:\DEV\TS\BACK-END\express\pts-system'
bun run db:up
bun run --cwd api printer:usb:list
```

`db:up` starts the station's existing MySQL database. `printer:usb:list` lists connected receipt printers. On this PC, look for vendor `0x04b8` and product `0x0e28`. If the list is empty, reconnect the printer and run the list command again.

Start the receiver in that same window.

```powershell
bun run start
```

Open [PTS Transactions](http://127.0.0.1:3001/ops/transactions) and confirm that the history loads.

## 3. Start the three simulated dispensers

Open **SerialLoom** and make sure the bus named **Forecourt - 3 dispensers** is running. Start the simulator in another PowerShell window.

```powershell
Set-Location 'D:\DEV\TS\BACK-END\express\Dispensers-fcc'
.\DispenserBus.ps1 -Action Start -Ports COM11,COM12,COM13
```

This window runs pumps 1, 2, and 3. The FCC uses COM10 to reach all three. Docklight is optional. If PowerShell reports that a simulator already owns the bus, continue to step 4 and verify the replies.

## 4. Start the FCC on its configured port

Build and start the FCC in another PowerShell window.

```powershell
Set-Location 'D:\DEV\TS\BACK-END\express\Dispensers-fcc'
npm.cmd run build
npm.cmd start
```

The FCC reads the serial port and baud rate from its `.env`, sends completed transactions to `http://127.0.0.1:3001`, and saves them to PostgreSQL using `DATABASE_URL` in `.env`. Run `npm run db:migrate` before first startup. Keep the controller ID and database across restarts so pending uploads can finish. Check [FCC diagnostics](http://127.0.0.1:7080/diagnostics) for a fresh reply from each pump configured on the simulator.

### Watch the FCC logs

The COM14 setup has `LOG_LEVEL=debug` in the FCC `.env`. After rebuilding, restart the FCC in its own PowerShell window to see each poll. On another installation, set `$env:LOG_LEVEL = 'debug'` in PowerShell before `npm.cmd start` to turn on the same view.

Read the arrows from the FCC window. For example, an idle pump at address `01` produces these two messages.

```text
TX  FCC -> pump 01 on COM14 | STATUS | :01|STATUS||15\r\n
RX  pump 01 -> FCC on COM14 | STATUS: idle | :01|STATUS|01|14\r\n
```

`TX` is the FCC asking pump `01` for its status. On the simulator PC, Docklight sees that same request as `[RX]`. When Docklight sends its answer as `[TX]`, the FCC sees `RX`. In the answer, the first `01` is the pump address. The `01` after `STATUS` means **idle**. That field changes to `02` for **fueling** and `03` when a **transaction is ready**. The `\r\n` symbols show the two line-ending bytes.

If you see `TIMEOUT` with **no bytes received**, the FCC heard nothing during that poll. If you see `RX` with **ignored**, the FCC heard bytes on the port. The rest of the line explains why they couldn't answer that poll, for example an echo of its own request or XML from a different protocol.

For a completed transaction, look for the FCC's `GET_TXN`, the pump's `TXN`, the FCC's `ACK_TXN`, and the pump's `ACK_OK`. The trace shows standard transaction fields such as `VOL`, `PRICE` and `AMT`. It masks private extensions and free-text error descriptions. In the main FCC window, follow `transactionId` from the PostgreSQL message to `PTS acknowledged the transaction` to confirm the POS upload.

If the FCC is already running in the background, open a PowerShell window and follow its current log file:

```powershell
Set-Location 'D:\DEV\TS\BACK-END\express\Dispensers-fcc'
$log = Get-ChildItem .\logs\fcc.*.log | Sort-Object LastWriteTime -Descending | Select-Object -First 1
Get-Content -LiteralPath $log.FullName -Tail 20 -Wait | .\node_modules\.bin\pino-pretty.cmd --messageKey message --hideObject
```

Press **Ctrl+C** in the log viewer to stop watching. Run the block again after the file rotates. Set `LOG_LEVEL=info` and restart the FCC for quieter operation. The station's own window shows what happened at the printer.

### Check a 20-byte STATUS reply on the two-PC bus

A standard STATUS reply is 18 bytes including `0D 0A` (carriage return and line feed). The simulator on the second PC sends the four printable characters `\r\n` (`5C 72 5C 6E`), producing a 20-byte reply. For this COM14 setup the FCC `.env` enables `SERIAL_ACCEPT_LITERAL_CRLF=true`. Restart the FCC to load it. In this mode, either ending marks the end of an incoming frame. The default is `false` for installations using the protocol's standard ending.

For pump `03`, `:03|STATUS|03|14` followed by either accepted ending triggers `GET_TXN`. The captured reply `:03|STATUS|03|6B` still fails the checksum. The returned `TXN` also needs its own calculated checksum and correctly formatted transaction fields before it can be saved.

Also check the two checksum digits before the ending. For pump `02` at idle, calculate XOR over `02|STATUS|01`, which gives `17`. Including the following `|` gives `6B`. The FCC follows the written checksum rule on page 4 of the protocol PDF. Its page 5 pump `01` fueling example shows `6B`, although the written rule gives `17` for that example too. A correct pump `02` idle reply in Docklight HEX is:

```text
3A 30 32 7C 53 54 41 54 55 53 7C 30 31 7C 31 37 0D 0A
```

To check the physical link using known idle replies for all three pumps:

1. On the **FCC PC**, let the FCC own `COM14`. Keep Docklight communication closed there.
2. On the **simulator PC**, stop the program currently using its RS-485 adapter. Copy and open [Dispenser-3Pump-Idle.ptp](Dispenser-3Pump-Idle.ptp) in Docklight. In **Tools → Project Settings**, select that PC's adapter at **9600 baud, 8 data bits, even parity, 1 stop bit**.
3. Press **F5** on the simulator PC. The project automatically receives each STATUS request and sends the matching idle reply. Look for `RX  pump 01`, `RX  pump 02` and `RX  pump 03` with `STATUS: idle` in the FCC window. These sequences only report idle.

## 5. Lift pump 1

Open a fresh PowerShell window for the transaction controls. Use this same window for the rest of the guide.

```powershell
Set-Location 'D:\DEV\TS\BACK-END\express\Dispensers-fcc'
$diag = 'http://127.0.0.1:7080/diagnostics'
(Invoke-RestMethod $diag).nozzles | Format-Table address,status,lastError
```

Look for address `01` with status `01` (idle). Then lift its nozzle.

```powershell
.\DispenserBus.ps1 -Action Lift -Address '01' | Select-Object Address,Status,LiftPrice
```

Expect status `02` (fueling) and `LiftPrice` of `321` TSh/kg for this example. Open [Pump status](http://127.0.0.1:3001/ops/pumps) to see pump 1 switch to **Filling** alongside the other two pumps. When you finish, it briefly shows **complet**, then returns to **Idle** on the next idle reply.

## 6. Finish one transaction

**Run this block once when you want to record the transaction and print its receipt.** The volume is in kg.

```powershell
$transaction = (.\DispenserBus.ps1 -Action Finish -Address '01' -Volume 12.64).Pending
$transaction | Format-List TXN_ID,DATE,TIME,VOL,PRICE,AMT
```

Keep this output to match the receipt. Expect `VOL=12.64`, `PRICE=321` and `AMT=4057` at the example price. The FCC reads the completed transaction, saves it in PostgreSQL, acknowledges the dispenser, and uploads the saved transaction to the station. Pump 1 returns to idle automatically.

## 7. Find the transaction and check the paper receipt

1. On [PTS Transactions](http://127.0.0.1:3001/ops/transactions), click **Refresh**. Find **Pump 1**, **Nozzle 1**, **CNG**. Match **Ended**, **Volume**, **Price**, and **Amount** to the output from step 6. The **Transaction** column is the POS record number. The simulator assigns its own `TXN_ID`.
2. Check the paper receipt for **4,057 TSh**. A dashboard status of **Printed** or **Verified** means the station recorded a successful transfer to the printer. **Reprint** requests another copy.
3. Check the FCC's delivery record in the transaction controls window.

```powershell
$d = Invoke-RestMethod $diag
$d | Select-Object pendingCount,lastCapture,lastUpload | ConvertTo-Json -Depth 4
```

After this transaction, `lastCapture.sourceId` should match `$transaction.TXN_ID`, `lastUpload.status` should be `delivered`, and `pendingCount` should be `0`.

### If the transaction or receipt is delayed

- **Transaction missing from the POS, FCC shows pending.** Restore `pts-system` using step 2 and leave the FCC running. It retries the saved transaction with its original completion time. Use the same receipt details to check again.
- **Transaction visible in the POS, paper missing.** Check the printer's power, paper, and USB connection. Use `printer:usb:list` from step 2 and refresh the transaction's status. Creating another transaction would add another charge.
- **Stopping after practice.** Once the upload is delivered, press **Ctrl+C** in the FCC window you started. To stop the simulator, run `.\DispenserBus.ps1 -Action Stop` from the FCC project directory. Leave `pts-system` and Docker running if staff are using the POS.
