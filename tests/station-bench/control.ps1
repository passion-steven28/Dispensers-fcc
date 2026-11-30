#Requires -Version 5.1
param([Parameter(Mandatory)][ValidateSet('Offline','Online')][string]$Action)
$ErrorActionPreference = 'Stop'
$dir = $env:FCC_BENCH_DIRECTORY
if (!$dir -or (Split-Path $dir -Leaf) -notmatch '^fcc-pts-bench-[a-f0-9]{12}$') { throw 'Expected an isolated station bench.' }
$config = Get-Content -Raw -LiteralPath (Join-Path $dir 'station.json') | ConvertFrom-Json
if ($config.name -ne (Split-Path $dir -Leaf)) { throw 'Bench identity mismatch.' }
$readyFile = Join-Path $dir 'ready.json'
$stopFile = Join-Path $dir 'STOP'
$old = if (Test-Path -LiteralPath $readyFile) { Get-Content -Raw -LiteralPath $readyFile | ConvertFrom-Json }
if ($old -and $old.controllerId -ne $config.controllerId) { throw 'Unexpected receiver identity.' }
if ($Action -eq 'Offline') {
    # Only a receiver started inside this fresh working directory observes this file.
    [IO.File]::WriteAllText($stopFile, $config.controllerId)
    if ($old) {
        $process = Get-Process -Id $old.pid -ErrorAction SilentlyContinue
        if ($process -and $process.ProcessName -eq 'bun' -and !$process.WaitForExit(12000)) { throw 'Receiver did not exit.' }
    }
    return
}
if ($old -and !(Test-Path -LiteralPath $stopFile)) { throw 'Receiver already started.' }
if (Test-Path -LiteralPath $stopFile) { [IO.File]::Delete($stopFile) }
$program = Join-Path $PSScriptRoot 'receiver.mjs'
$stamp = [Guid]::NewGuid().ToString('N')
$proc = Start-Process -FilePath (Get-Command bun.exe).Source -ArgumentList '--no-env-file',('"' + $program + '"') -WorkingDirectory $dir -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $dir "out-$stamp.log") -RedirectStandardError (Join-Path $dir "error-$stamp.log")
try {
    $limit = [DateTimeOffset]::UtcNow.AddSeconds(50)
    do {
        if ($proc.HasExited) { throw "Receiver exited before readiness. Inspect error-$stamp.log." }
        if (Test-Path -LiteralPath $readyFile) {
            $ready = Get-Content -Raw -LiteralPath $readyFile | ConvertFrom-Json
            if ($ready.pid -eq $proc.Id -and $ready.controllerId -eq $config.controllerId -and
                (!$old -or $ready.origin -eq $old.origin)) { return }
        }
        Start-Sleep -Milliseconds 100
    } while ([DateTimeOffset]::UtcNow -lt $limit)
    throw 'Receiver readiness timed out.'
} catch {
    if (!$proc.HasExited) { $proc.Kill(); [void]$proc.WaitForExit(5000) }
    throw
}
