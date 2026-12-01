#Requires -Version 5.1
param(
    [Parameter(Mandatory)][ValidateSet('Probe','Start','Stop','Lift','Finish')][string]$Action,
    [Parameter(Mandatory)][string]$StateDirectory,
    [ValidateSet('01','02','03')][string]$Address,
    [decimal]$Volume
)
$ErrorActionPreference = 'Stop'
$simulator = Join-Path $PSScriptRoot '..\..\DispenserBus.ps1'
if ($Action -eq 'Probe') {
    $ports = @('COM10','COM11','COM12','COM13')
    $topology = Get-Content -Raw -LiteralPath (Join-Path $env:APPDATA 'io.github.serialloom\topology.json') | ConvertFrom-Json
    $buses = @($topology.hubs | Where-Object {
        $ends = @($_.master) + @($_.members) | Where-Object { $_ }
        $names = @($ends | ForEach-Object { $_.spec.port } | Sort-Object)
        $_.kind -eq 'bus' -and $_.name -eq 'Forecourt - 3 dispensers' -and
            ($names -join ',') -eq 'COM10,COM11,COM12,COM13,COM9' -and
            !@($ends | Where-Object { $_.spec.kind -ne 'virtual' }).Count
    })
    if ($buses.Count -ne 1) { throw 'Expected the five-endpoint all-virtual Forecourt bus.' }
    $active = Get-Item -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Services\usbser\Enum'
    $virtual = @(foreach ($entry in $active.GetValueNames()) {
        if ($entry -notmatch '^\d+$') { continue }
        $instance = $active.GetValue($entry)
        if ($instance -like 'USB\VID_1209&PID_0001&MI_00\*') {
            (Get-ItemProperty -LiteralPath "HKLM:\SYSTEM\CurrentControlSet\Enum\$instance\Device Parameters").PortName
        }
    })
    foreach ($name in @('COM9') + $ports) {
        if ($name -notin $virtual -or $name -notin [IO.Ports.SerialPort]::GetPortNames()) { throw "Expected active SerialLoom device $name." }
    }
    foreach ($name in $ports) {
        $port = [IO.Ports.SerialPort]::new($name,19200,[IO.Ports.Parity]::Even,8,[IO.Ports.StopBits]::One)
        try { $port.Open() } finally { $port.Dispose() }
    }
    [pscustomobject]@{ Bus=$buses[0].name; Virtual=@('COM9') + $ports; OpenedAndReleased=$ports } | ConvertTo-Json -Compress
} elseif ($Action -eq 'Start') {
    & $simulator -Action Start -Ports COM11,COM12,COM13 -StateDirectory $StateDirectory
} elseif ($Action -eq 'Stop') {
    & $simulator -Action Stop -StateDirectory $StateDirectory
} elseif ($Action -eq 'Lift') {
    & $simulator -Action Lift -Address $Address -StateDirectory $StateDirectory | Out-Null
} else {
    $result = & $simulator -Action Finish -Address $Address -Volume $Volume -StateDirectory $StateDirectory
    [pscustomobject]@{ Address=$Address; Transaction=$result.Pending } | ConvertTo-Json -Compress
}
