#Requires -Version 5.1
<#
.SYNOPSIS
Runs three transactions and a restart-recovery test on the local SerialLoom bus.
.DESCRIPTION
Stop the regular dispenser simulator and other polling clients first. Docklight
can remain open on its own port to display the traffic. The test starts its own
dispenser process, creates fresh state in TEMP, and retains the test receipts.
It fails before sending requests if the virtual endpoints are in use or do not
share a SerialLoom bus. It does not alter the normal simulator's state.
#>
param(
    [ValidatePattern('^COM[1-9][0-9]*$')]
    [string]$ControllerPort = 'COM10',
    [ValidateCount(3,3)]
    [ValidatePattern('^COM[1-9][0-9]*$')]
    [string[]]$Ports = @('COM11','COM12','COM13')
)

$ErrorActionPreference = 'Stop'
$simulator = Join-Path $PSScriptRoot 'DispenserBus.ps1'
$culture = [Globalization.CultureInfo]::InvariantCulture
$addresses = @('01', '02', '03')
$testPorts = @($ControllerPort) + $Ports
if (@($testPorts | Sort-Object -Unique).Count -ne 4) {
    throw 'Specify four distinct ports for the test client and three dispensers.'
}

# Checking the topology also protects against relaying test traffic to a real
# serial device or TCP endpoint attached to the same bus.
$topologyFile = Join-Path $env:APPDATA 'io.github.serialloom\topology.json'
$topology = Get-Content -LiteralPath $topologyFile -Raw | ConvertFrom-Json
$testBus = @($topology.hubs | Where-Object {
    $ends = @($_.master) + @($_.members) | Where-Object { $_ }
    $endPorts = @($ends | ForEach-Object { $_.spec.port })
    $_.kind -eq 'bus' -and
        @($ends | Where-Object { $_.spec.kind -ne 'virtual' }).Count -eq 0 -and
        @($testPorts | Where-Object { $_ -notin $endPorts }).Count -eq 0
})
if ($testBus.Count -ne 1) {
    throw "The four test ports must belong to one all-virtual SerialLoom bus. Requested: $($testPorts -join ', ')."
}

$stateDirectory = Join-Path ([IO.Path]::GetTempPath()) ('DispenserBus-Test-' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($stateDirectory)
$receiptDirectory = Join-Path $stateDirectory 'receipts'
[void][IO.Directory]::CreateDirectory($receiptDirectory)
$readyFile = Join-Path $stateDirectory 'ready.json'
$diagnosticsFile = Join-Path $stateDirectory 'simulator.log'
$testJob = $null
$readyInstance = $null
$testFailure = $null
$port = [IO.Ports.SerialPort]::new($ControllerPort,19200,[IO.Ports.Parity]::Even,8,[IO.Ports.StopBits]::One)
$port.Handshake = [IO.Ports.Handshake]::None
$port.Encoding = [Text.Encoding]::ASCII
$port.NewLine = "`r`n"
$port.ReadTimeout = 2500
$port.WriteTimeout = 2500

function Start-TestSimulator {
    $script:testJob = Start-Job -ArgumentList $simulator,$stateDirectory,($Ports -join ','),$diagnosticsFile -ScriptBlock {
        param($program, $directory, $portList, $log)
        $ErrorActionPreference = 'Stop'
        Add-Content -LiteralPath $log -Value "Starting simulator PID $PID on $portList"
        try {
            & $program -Action Start -Ports ($portList -split ',') -StateDirectory $directory *>&1 |
                ForEach-Object { Add-Content -LiteralPath $log -Value $_.ToString() }
            Add-Content -LiteralPath $log -Value "Simulator PID $PID exited normally."
        } catch {
            Add-Content -LiteralPath $log -Value ($_ | Out-String)
            throw
        }
    }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($clock.Elapsed.TotalSeconds -lt 30) {
        if ($testJob.State -notin @('Running','NotStarted')) {
            $details = Receive-Job -Job $testJob -ErrorAction Continue 2>&1 | Out-String
            throw "Test simulator stopped before opening its three endpoints. $details"
        }
        if (Test-Path -LiteralPath $readyFile) {
            $ready = Get-Content -LiteralPath $readyFile -Raw | ConvertFrom-Json
            if ($ready.InstanceId -and $ready.InstanceId -ne $script:readyInstance -and
                $ready.StateDirectory -eq $stateDirectory -and ($ready.Ports -join ',') -eq ($Ports -join ',')) {
                $script:readyInstance = $ready.InstanceId
                return
            }
        }
        Start-Sleep -Milliseconds 75
    }
    throw 'Timed out waiting for the test simulator to acquire the virtual ports.'
}

function Stop-TestSimulator {
    if ($null -eq $testJob) { return }
    try {
        if ($testJob.State -eq 'Running' -and (Test-Path -LiteralPath $readyFile)) {
            & $simulator -Action Stop -StateDirectory $stateDirectory | Out-Null
            if (-not (Wait-Job -Job $testJob -Timeout 10)) { throw 'Test simulator did not stop cleanly.' }
        }
    } catch {
        Add-Content -LiteralPath $diagnosticsFile -Value ("Simulator cleanup failed: " + $_)
        throw
    } finally {
        Remove-Job -Job $testJob -Force
        $script:testJob = $null
    }
}

function Get-Checksum([string]$body) {
    $xor = 0
    foreach ($b in [Text.Encoding]::ASCII.GetBytes($body)) { $xor = $xor -bxor $b }
    return $xor.ToString('X2')
}

function Exchange([string]$address, [string]$command, [string]$data, [string]$response, [switch]$BadChecksum) {
    $body = "$address|$command|$data"
    $check = Get-Checksum $body
    if ($BadChecksum) { $check = if ($check -eq '00') { '01' } else { '00' } }
    $port.WriteLine(":$body|$check")
    $wire = $port.ReadLine()
    $frame = [regex]::Match($wire, '^:([0-9]{2})\|([A-Z_]+)\|([^|\r\n]*)\|([0-9A-F]{2})$')
    if (-not $frame.Success) { throw "Invalid reply to $body : $wire" }
    $replyBody = $wire.Substring(1, $wire.Length - 4)
    if ((Get-Checksum $replyBody) -cne $frame.Groups[4].Value -or
        $frame.Groups[1].Value -cne $address -or $frame.Groups[2].Value -cne $response) {
        throw "Unexpected address, command or checksum in reply to $body : $wire"
    }
    return $frame.Groups[3].Value
}

function Expect([string]$actual, [string]$expected, [string]$context) {
    if ($actual -cne $expected) { throw "$context expected '$expected', received '$actual'." }
}

function Verify-Status([string]$address, [string]$state) {
    Expect (Exchange $address 'STATUS' '' 'STATUS') $state "STATUS on nozzle $address"
}

function Read-Transaction([string]$address, [decimal]$volume, [decimal]$price, [decimal]$total) {
    $raw = Exchange $address 'GET_TXN' '' 'TXN'
    if (-not $raw.EndsWith(';')) { throw "Missing final semicolon in TXN: $raw" }
    $fields = @{}
    foreach ($segment in $raw.Substring(0,$raw.Length-1).Split(';')) {
        $field = $segment -csplit '=', 2
        if ($field.Count -ne 2 -or $fields.ContainsKey($field[0])) { throw "Malformed TXN field: $segment" }
        $fields[$field[0]] = $field[1]
    }
    foreach ($key in 'TXN_ID','DATE','TIME','VOL','PRICE','AMT','TOT_VOL') {
        if (-not $fields.ContainsKey($key)) { throw "Missing TXN field $key in $raw" }
    }
    if ($fields.TXN_ID -cnotmatch '^[0-9]+$') { throw "Invalid transaction ID: $raw" }
    [void][DateTime]::ParseExact(($fields.DATE + $fields.TIME), 'yyMMddHHmmss', $culture)
    $expectedValues = @{
        VOL = $volume; PRICE = $price; TOT_VOL = $total
        AMT = [Math]::Round(($price * $volume),0,[MidpointRounding]::AwayFromZero)
    }
    foreach ($key in $expectedValues.Keys) {
        if ([decimal]::Parse($fields[$key],$culture) -ne $expectedValues[$key]) {
            throw "$address $key expected $($expectedValues[$key]), received $($fields[$key])."
        }
    }
    return [pscustomobject]@{ Data = $raw; Id = $fields.TXN_ID }
}

$volumes = @([decimal]12.64, [decimal]2.50, [decimal]3.75)
$prices = @([decimal]323, [decimal]1700, [decimal]248)
$transactions = @{}
try {
    Write-Host "Test receipts: $receiptDirectory"
    Start-TestSimulator
    $port.Open()
    $port.DiscardInBuffer()
    foreach ($address in $addresses) {
        Verify-Status $address '01'
        Expect (Exchange $address 'GET_TXN' '' 'ERROR') 'CODE=01;DESC=NO_TXN' "GET_TXN $address"
    }
    Expect (Exchange '01' 'STATUS' '' 'ERROR' -BadChecksum) 'CODE=03;DESC=CHECKSUM_ERROR' 'Invalid checksum'
    Expect (Exchange '02' 'UNKNOWN' '' 'ERROR') 'CODE=02;DESC=INVALID_COMMAND' 'Unknown command'

    for ($i=0; $i -lt 3; $i++) {
        $address = $addresses[$i]
        Expect (Exchange $address 'SET_PRICE' ('PRICE=' + $prices[$i].ToString($culture)) 'OK') '' "SET_PRICE $address"
        & $simulator -Action Lift -Address $address -StateDirectory $stateDirectory | Out-Null
        Verify-Status $address '02'
        if ($i -lt 2) { Verify-Status $addresses[$i+1] '01' }
    }
    for ($i=0; $i -lt 3; $i++) {
        $address = $addresses[$i]
        & $simulator -Action Finish -Address $address -Volume $volumes[$i] -StateDirectory $stateDirectory | Out-Null
        Verify-Status $address '03'
        $transactions[$address] = Read-Transaction $address $volumes[$i] $prices[$i] $volumes[$i]
        Expect (Exchange $address 'GET_TXN' '' 'TXN') $transactions[$address].Data "Repeat GET_TXN $address"
        if ($i -lt 2) { Verify-Status $addresses[$i+1] '02' }
    }
    Write-Host 'All three independent transactions completed. Restarting the test simulator before acknowledgment.'
    Stop-TestSimulator
    Start-TestSimulator
    Expect (Exchange '02' 'ACK_TXN' 'TXN_ID=0' 'ERROR') 'CODE=01;DESC=NO_TXN' 'Unmatched transaction ACK'
    foreach ($address in $addresses) {
        Verify-Status $address '03'
        $raw = Exchange $address 'GET_TXN' '' 'TXN'
        Expect $raw $transactions[$address].Data "Recovery read $address"
        $receipt = Join-Path $receiptDirectory ("$address-" + $transactions[$address].Id + '.txt')
        [IO.File]::WriteAllText($receipt, $raw, [Text.Encoding]::ASCII)
        Expect ([IO.File]::ReadAllText($receipt)) $raw "Stored receipt $address"
        $ack = 'TXN_ID=' + $transactions[$address].Id
        Expect (Exchange $address 'ACK_TXN' $ack 'ACK_OK') '' "ACK $address"
        Expect (Exchange $address 'ACK_TXN' $ack 'ACK_OK') '' "Repeated ACK $address"
        Verify-Status $address '01'
        Expect (Exchange $address 'GET_TXN' '' 'ERROR') 'CODE=01;DESC=NO_TXN' "Cleared transaction $address"
        Write-Host "PASS nozzle $address | $raw"
    }
    & $simulator -Action Lift -Address '01' -StateDirectory $stateDirectory | Out-Null
    & $simulator -Action Finish -Address '01' -Volume 1.50 -StateDirectory $stateDirectory | Out-Null
    Verify-Status '01' '03'
    $next = Read-Transaction '01' ([decimal]1.50) $prices[0] ($volumes[0] + [decimal]1.50)
    if ($next.Id -eq $transactions['01'].Id) { throw 'A second transaction reused the first transaction ID.' }
    [IO.File]::WriteAllText((Join-Path $receiptDirectory ("01-" + $next.Id + '.txt')), $next.Data, [Text.Encoding]::ASCII)
    Expect (Exchange '01' 'ACK_TXN' ('TXN_ID=' + $next.Id) 'ACK_OK') '' 'Second transaction ACK'
    foreach ($address in $addresses) { Verify-Status $address '01' }
    if ($port.BytesToRead -gt 0) { throw 'Unexpected trailing bus traffic after the final reply.' }
    Write-Host "PASS subsequent transaction, totalizer, per-nozzle pricing, checksums, CRLF and recovery."
} catch {
    $testFailure = $_
    throw
} finally {
    try {
        try { $port.Dispose() } finally { Stop-TestSimulator }
    } catch {
        if (!$testFailure) { throw }
        Write-Warning "Additional cleanup error: $_"
    } finally {
        if ($testFailure -and (Test-Path -LiteralPath $diagnosticsFile)) {
            Write-Warning "Simulator diagnostics from $diagnosticsFile"
            Get-Content -LiteralPath $diagnosticsFile -Tail 40 -ErrorAction SilentlyContinue |
                ForEach-Object { Write-Warning $_ }
        }
    }
}
