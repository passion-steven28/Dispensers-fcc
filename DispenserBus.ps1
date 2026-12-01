#requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Start', 'Stop', 'Lift', 'Finish', 'Status')][string]$Action,
    [ValidateSet('01', '02', '03')][string]$Address,
    [decimal]$Volume = 12.64,
    [string[]]$Ports,
    [ValidateSet(19200, 115200)][int]$BaudRate = 19200,
    [string]$StateDirectory = (Join-Path $env:LOCALAPPDATA 'DispenserFcc\VirtualBus')
)

$ErrorActionPreference = 'Stop'
$culture = [Globalization.CultureInfo]::InvariantCulture
$StateDirectory = [IO.Path]::GetFullPath($StateDirectory)
$statePath = Join-Path $StateDirectory 'state.json'
$readyPath = Join-Path $StateDirectory 'ready.json'
$stopPath = Join-Path $StateDirectory 'stop.json'
$addresses = @('01', '02', '03')

function Write-AtomicJson($Path, $Value) {
    $temporary = Join-Path $StateDirectory ([Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        $json = ConvertTo-Json -InputObject $Value -Depth 8
        $bytes = [Text.Encoding]::UTF8.GetBytes($json)
        $stream = [IO.File]::Open($temporary, 'CreateNew', 'Write', 'None')
        try {
            $stream.Write($bytes, 0, $bytes.Length)
            $stream.Flush($true)
        } finally { $stream.Dispose() }
        if ([IO.File]::Exists($Path)) {
            [IO.File]::Replace($temporary, $Path, $Path + '.previous')
        } else {
            [IO.File]::Move($temporary, $Path)
        }
    } finally { [IO.File]::Delete($temporary) }
}

# The open file handle serializes edits across the bus and independent local controls.
# Windows releases it if either process exits unexpectedly.
function Open-StateLock {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        try {
            return [IO.File]::Open((Join-Path $StateDirectory 'state.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
        } catch [IO.IOException] {
            if ($timer.ElapsedMilliseconds -ge 5000) { throw }
            Start-Sleep -Milliseconds 15
        }
    }
}

function Read-State {
    if ([IO.File]::Exists($statePath)) {
        $saved = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($statePath))
        $storedAddresses = @($saved.Nozzles | ForEach-Object { $_.Address })
        if ($saved.Version -ne 1 -or ($storedAddresses -join ',') -ne '01,02,03') {
            throw "Unexpected dispenser state in $statePath."
        }
        return $saved
    }
    $nozzles = foreach ($id in $addresses) {
        [pscustomobject]@{
            Address = $id; Status = '01'; Price = '321'; LiftPrice = $null
            TotalVolume = '0.00'; NextId = 1050; Pending = $null; LastAcknowledgedId = $null
        }
    }
    $created = [pscustomobject]@{ Version = 1; Nozzles = @($nozzles) }
    Write-AtomicJson $statePath $created
    return $created
}

function Invoke-LocalControl {
    if ($Action -ne 'Status' -and !$Address) { throw "-Address 01, 02 or 03 is required for $Action." }
    $lock = Open-StateLock
    try {
        $state = Read-State
        $nozzle = $state.Nozzles | Where-Object Address -eq $Address
        if ($Action -eq 'Status') {
            if ($Address) { return $nozzle }
            return $state.Nozzles
        }
        if ($Action -eq 'Lift') {
            if ($nozzle.Status -ne '01') { throw "Nozzle $Address must be idle to lift." }
            $nozzle.LiftPrice = $nozzle.Price
            $nozzle.Status = '02'
        } else {
            if ($nozzle.Status -ne '02') { throw "Nozzle $Address must be fueling to finish." }
            if ($Volume -le 0 -or [decimal]::Round($Volume, 2) -ne $Volume) {
                throw 'Volume must be positive with at most two decimal places.'
            }
            $previous = [decimal]::Parse($nozzle.TotalVolume, $culture)
            $unitPrice = [decimal]::Parse($nozzle.LiftPrice, $culture)
            $amount = [decimal]::Round(($Volume * $unitPrice), 0, [MidpointRounding]::AwayFromZero)
            $timestamp = [DateTime]::Now
            $transaction = [pscustomobject][ordered]@{
                TXN_ID = ([long]$nozzle.NextId).ToString($culture)
                DATE = $timestamp.ToString('yyMMdd', $culture)
                TIME = $timestamp.ToString('HHmmss', $culture)
                VOL = $Volume.ToString('0.00', $culture)
                PRICE = $nozzle.LiftPrice
                AMT = $amount.ToString('0', $culture)
                TOT_VOL = ($previous + $Volume).ToString('0.00', $culture)
            }
            $nozzle.TotalVolume = $transaction.TOT_VOL
            $nozzle.NextId = [long]($nozzle.NextId + 1)
            $nozzle.Pending = $transaction
            $nozzle.LiftPrice = $null
            $nozzle.Status = '03'
        }
        Write-AtomicJson $statePath $state
        return $nozzle
    } finally { $lock.Dispose() }
}

function Get-Xor([string]$Body) {
    $checksum = 0
    foreach ($character in $Body.ToCharArray()) { $checksum = $checksum -bxor [int]$character }
    return $checksum.ToString('X2', $culture)
}

function New-Frame([string]$Body) {
    return ':' + $Body + '|' + (Get-Xor $Body) + "`r`n"
}

function Get-Reply([string]$Line, [string]$OwnAddress) {
    if ($Line -cnotmatch '\A:(?<id>[0-9]{2})\|(?<cmd>[A-Z][A-Z0-9_]*)\|(?<data>[^|\x00-\x1F\x7F-\uFFFF]*)\|(?<check>[0-9A-Fa-f]{2})\z') { return }
    $id = $Matches.id
    $command = $Matches.cmd
    $payload = $Matches.data
    $check = $Matches.check
    if ($id -cne $OwnAddress) { return }
    # Every bus member sees other members' replies. STATUS is both a request
    # and a response verb; only the empty payload is a poll.
    if ($command -in @('TXN', 'OK', 'ACK_OK', 'ERROR') -or ($command -eq 'STATUS' -and $payload)) { return }
    if ((Get-Xor "$id|$command|$payload") -cne $check) {
        return New-Frame "$id|ERROR|CODE=03;DESC=CHECKSUM_ERROR"
    }
    $invalid = "$id|ERROR|CODE=02;DESC=INVALID_COMMAND"
    $missing = "$id|ERROR|CODE=01;DESC=NO_TXN"
    $lock = Open-StateLock
    try {
        $state = Read-State
        $nozzle = $state.Nozzles | Where-Object Address -eq $id
        switch ($command) {
            'STATUS' { return New-Frame "$id|STATUS|$($nozzle.Status)" }
            'GET_TXN' {
                if ($payload) { return New-Frame $invalid }
                if (!$nozzle.Pending) { return New-Frame $missing }
                $transaction = $nozzle.Pending
                $fields = foreach ($key in @('TXN_ID', 'DATE', 'TIME', 'VOL', 'PRICE', 'AMT', 'TOT_VOL')) {
                    $key + '=' + $transaction.$key + ';'
                }
                return New-Frame ("$id|TXN|" + ($fields -join ''))
            }
            'ACK_TXN' {
                if ($payload -cnotmatch '\ATXN_ID=([0-9]+)\z') { return New-Frame $invalid }
                $ackId = $Matches[1]
                if ($nozzle.Pending -and $ackId -ceq $nozzle.Pending.TXN_ID) {
                    $nozzle.LastAcknowledgedId = $ackId
                    $nozzle.Pending = $null
                    $nozzle.Status = '01'
                    Write-AtomicJson $statePath $state
                } elseif ($ackId -cne $nozzle.LastAcknowledgedId) {
                    return New-Frame $missing
                }
                return New-Frame "$id|ACK_OK|"
            }
            'SET_PRICE' {
                if ($payload -cnotmatch '\APRICE=([0-9]+(?:\.[0-9]{1,2})?)\z') { return New-Frame $invalid }
                [decimal]$price = 0
                if (![decimal]::TryParse($Matches[1], [Globalization.NumberStyles]::AllowDecimalPoint, $culture, [ref]$price) -or $price -le 0) {
                    return New-Frame $invalid
                }
                $nozzle.Price = $price.ToString('0.##', $culture)
                Write-AtomicJson $statePath $state
                return New-Frame "$id|OK|"
            }
            default { return New-Frame $invalid }
        }
    } finally { $lock.Dispose() }
}

function Assert-VirtualBus {
    if ($Ports.Count -ne 3 -or @($Ports | Sort-Object -Unique).Count -ne 3) {
        throw 'Start requires three distinct -Ports in nozzle order 01, 02, 03.'
    }
    foreach ($name in $Ports) {
        if ($name -notmatch '\ACOM[1-9][0-9]*\z') { throw "Invalid COM port name: $name" }
    }
    $topologyPath = Join-Path $env:APPDATA 'io.github.serialloom\topology.json'
    $topology = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($topologyPath))
    $found = $false
    foreach ($hub in $topology.hubs) {
        if ($hub.kind -ne 'bus') { continue }
        $ends = @($hub.master) + @($hub.members) | Where-Object { $_ }
        $others = @($ends | Where-Object { $_.spec.kind -ne 'virtual' })
        $names = @($ends | ForEach-Object { $_.spec.port })
        if (!$others.Count -and !@($Ports | Where-Object { $_ -notin $names }).Count) { $found = $true; break }
    }
    if (!$found) { throw 'Selected ports must belong to one all-virtual SerialLoom bus.' }
    # Windows keeps unplugged devices under Enum. Check the USB serial driver's
    # active instances as well before opening COM names that Windows can reassign.
    $activeUsb = Get-Item -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Services\usbser\Enum'
    $virtual = @(foreach ($entry in $activeUsb.GetValueNames()) {
        if ($entry -notmatch '^[0-9]+$') { continue }
        $instance = $activeUsb.GetValue($entry)
        if (!$instance.StartsWith('USB\VID_1209&PID_0001&MI_00\', [StringComparison]::OrdinalIgnoreCase)) { continue }
        $parameters = Get-ItemProperty -LiteralPath "HKLM:\SYSTEM\CurrentControlSet\Enum\$instance\Device Parameters"
        $parameters.PortName
    })
    $present = [IO.Ports.SerialPort]::GetPortNames()
    foreach ($name in $Ports) {
        if ($name -notin $virtual -or $name -notin $present) { throw "Expected an available SerialLoom virtual port at $name." }
    }
}

function Start-VirtualBus {
    Assert-VirtualBus
    $channels = @()
    $runtimePath = Join-Path $StateDirectory 'runtime.lock'
    try { $runtime = [IO.File]::Open($runtimePath, 'OpenOrCreate', 'ReadWrite', 'None') }
    catch [IO.IOException] { throw "A simulator already owns $StateDirectory, or its runtime lock is inaccessible." }
    $instanceId = [Guid]::NewGuid().ToString('N')
    try {
        [IO.File]::Delete($readyPath)
        [IO.File]::Delete($stopPath)
        $lock = Open-StateLock
        try { $null = Read-State } finally { $lock.Dispose() }
        for ($index = 0; $index -lt $addresses.Count; $index++) {
            $port = [IO.Ports.SerialPort]::new($Ports[$index], $BaudRate, [IO.Ports.Parity]::Even, 8, [IO.Ports.StopBits]::One)
            $channels += [pscustomobject]@{ Port = $port; Address = $addresses[$index]; Buffer = '' }
            $port.Handshake = [IO.Ports.Handshake]::None
            $port.ReadTimeout = 100
            $port.WriteTimeout = 500
            $port.Open()
        }
        Write-AtomicJson $readyPath ([ordered]@{
            ProcessId = $PID; InstanceId = $instanceId; Ports = $Ports; BaudRate = $BaudRate; StateDirectory = $StateDirectory
        })
        Write-Host "Dispenser addresses 01, 02, 03 are listening on $($Ports -join ', ') at $BaudRate 8E1."
        $bytes = [byte[]]::new(1024)
        while ($true) {
            if ([IO.File]::Exists($stopPath)) {
                $requested = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($stopPath))
                if ($requested.InstanceId -eq $instanceId) { break }
            }
            foreach ($channel in $channels) {
                $available = [Math]::Min($bytes.Length, $channel.Port.BytesToRead)
                if ($available -gt 0) {
                    $count = $channel.Port.Read($bytes, 0, $available)
                    $channel.Buffer += [Text.Encoding]::ASCII.GetString($bytes, 0, $count)
                }
                # Bound work per endpoint and yield to the other nozzles even under continuous traffic.
                for ($frame = 0; $frame -lt 8; $frame++) {
                    $end = $channel.Buffer.IndexOf("`r`n", [StringComparison]::Ordinal)
                    if ($end -lt 0) {
                        if ($channel.Buffer.Length -gt 4096) {
                            $start = $channel.Buffer.LastIndexOf(':')
                            if ($start -ge 0 -and $channel.Buffer.Length - $start -le 4096) {
                                $channel.Buffer = $channel.Buffer.Substring($start)
                            } else { $channel.Buffer = '' }
                        }
                        break
                    }
                    $line = $channel.Buffer.Substring(0, $end)
                    $channel.Buffer = $channel.Buffer.Substring($end + 2)
                    $start = $line.LastIndexOf(':')
                    if ($start -lt 0 -or $line.Length - $start -gt 4096) { continue }
                    try { $reply = Get-Reply $line.Substring($start) $channel.Address }
                    catch {
                        Write-Warning "Nozzle $($channel.Address): $($_.Exception.Message)"
                        $reply = New-Frame "$($channel.Address)|ERROR|CODE=04;DESC=INTERNAL_ERROR"
                    }
                    if ($reply) {
                        Start-Sleep -Milliseconds 2
                        $channel.Port.Write([string]$reply)
                    }
                }
            }
            Start-Sleep -Milliseconds 5
        }
    } finally {
        foreach ($channel in $channels) { $channel.Port.Dispose() }
        [IO.File]::Delete($readyPath)
        [IO.File]::Delete($stopPath)
        $runtime.Dispose()
    }
}

[void][IO.Directory]::CreateDirectory($StateDirectory)
switch ($Action) {
    'Start' { Start-VirtualBus }
    'Stop' {
        if (![IO.File]::Exists($readyPath)) { throw "No ready simulator at $StateDirectory." }
        $ready = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($readyPath))
        Write-AtomicJson $stopPath ([ordered]@{ InstanceId = $ready.InstanceId })
    }
    default { Invoke-LocalControl }
}
