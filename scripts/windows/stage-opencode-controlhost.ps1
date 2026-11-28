[CmdletBinding(DefaultParameterSetName = 'Stage')]
param(
    [Parameter(ParameterSetName = 'Stage')]
    [string]$DesktopPointer = (Join-Path ([Environment]::GetFolderPath('UserProfile')) 'Applications/LLPlayer-Avalonia-TestBuild/current.json'),
    [Parameter(ParameterSetName = 'Stage')]
    [ValidatePattern('^[a-f0-9]{40}$')][string]$ExpectedSourceCommit,
    [Parameter(ParameterSetName = 'Retained', Mandatory)]
    [ValidatePattern('^[a-f0-9]{12}-[0-9]{8}T[0-9]{9}Z-[a-f0-9]{8}$')][string]$RetainedBuildId,
    [Parameter(ParameterSetName = 'Retained', Mandatory)]
    [ValidatePattern('^[a-f0-9]{64}$')][string]$RetainedReceiptSha256,
    [string]$InstallRoot = (Join-Path ([Environment]::GetFolderPath('UserProfile')) 'Applications/LLPlayer-OpenCodeControlHost')
)
# Stage a byte-identical package for either recognition profile. Emit pins for the caller to activate.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'OpenCode ControlHost staging requires Windows.' }
$desktopOwner = 'LLPlayer.Avalonia.DesktopTest'
$buildPattern = '^[a-f0-9]{12}-[0-9]{8}T[0-9]{9}Z-[a-f0-9]{8}$'
$hashPattern = '^[a-f0-9]{64}$'

function Assert($Condition, [string]$Message) { if (-not $Condition) { throw $Message } }
function Get-LocalPath([string]$Path) {
    Assert ($Path -match '^[A-Za-z]:[\\/]' -and -not $Path.Substring(2).Contains(':')) 'A local absolute drive path is required.'
    $full = [IO.Path]::GetFullPath($Path)
    if ($full.Length -gt 3) { $full = $full.TrimEnd('\') }
    $probe = $full
    while ($probe) {
        if (Test-Path -LiteralPath $probe) {
            Assert (-not ((Get-Item -LiteralPath $probe -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) "Linked paths are not supported: $probe"
        }
        $parent = [IO.Directory]::GetParent($probe)
        $probe = if ($parent) { $parent.FullName } else { $null }
    }
    return $full
}
function Test-Within([string]$Root, [string]$Path) { $Path.StartsWith($Root.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase) }
function Get-Hash([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Read-Record([string]$Path, [long]$Limit, [string]$ExpectedHash) {
    $item = Get-Item -LiteralPath (Get-LocalPath $Path) -Force
    Assert (-not $item.PSIsContainer -and $item.Length -gt 0 -and $item.Length -le $Limit) "Invalid record file: $Path"
    $bytes = [IO.File]::ReadAllBytes($item.FullName)
    Assert ($bytes.Length -le $Limit) "Record grew while reading: $Path"
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hash = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
    Assert (-not $ExpectedHash -or $hash -ceq $ExpectedHash) "The receipt hash differs: $Path"
    return @{ json = ([Text.Encoding]::UTF8.GetString($bytes).TrimStart([char]0xFEFF) | ConvertFrom-Json); bytes = $bytes; hash = $hash }
}
function Read-Payload([string]$Payload, $Receipt) {
    Assert (Test-Path -LiteralPath $Payload -PathType Container) "The payload directory is missing: $Payload"
    $expected = @{}
    Assert ($Receipt.files.Count -gt 0 -and $Receipt.files.Count -le 4096) 'Invalid receipt inventory size.'
    foreach ($entry in $Receipt.files) {
        $name = [string]$entry.path
        $segments = $name -split '/'
        Assert ($name.Length -le 1024 -and -not ($segments | Where-Object {
            -not $_ -or $_ -in '.', '..' -or $_.EndsWith('.') -or $_.EndsWith(' ') -or
            $_ -match '^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)' -or
            $_.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -ge 0
        })) "Found an unsafe receipt entry: $name"
        Assert (-not $expected.ContainsKey($name) -and $entry.sha256 -cmatch $hashPattern -and $entry.bytes -ge 0) "Invalid or duplicate receipt entry: $name"
        $expected.Add($name, $entry)
    }
    $pending = New-Object 'System.Collections.Generic.Queue[string]'
    $pending.Enqueue($Payload)
    $seen = @{}
    while ($pending.Count) {
        foreach ($file in @(Get-ChildItem -LiteralPath $pending.Dequeue() -Force)) {
            Assert (-not ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) "Unexpected linked payload entry: $($file.FullName)"
            if ($file.PSIsContainer) { $pending.Enqueue($file.FullName); continue }
            $name = $file.FullName.Substring($Payload.Length + 1).Replace('\', '/')
            $entry = $expected[$name]
            Assert ($entry -and -not $seen.ContainsKey($name) -and $file.Length -eq $entry.bytes -and
                (Get-Hash $file.FullName) -ceq $entry.sha256) "The payload file does not match the receipt: $name"
            $seen.Add($name, $true)
        }
    }
    Assert ($seen.Count -eq $expected.Count) 'The payload file inventory does not match the receipt.'
    foreach ($name in 'LLPlayer.ControlHost.exe', 'LLPlayer.ControlHost.dll', 'LLPlayer.ControlHost.deps.json',
        'LLPlayer.ControlHost.runtimeconfig.json', 'FFmpeg/avcodec-62.dll') {
        Assert ($expected.ContainsKey($name) -and $expected[$name].bytes -gt 0) "The receipt does not contain the dedicated ControlHost dependency: $name"
    }
    return $expected
}
function Remove-Temporary([string]$Directory) {
    $path = Get-LocalPath $Directory
    Assert ([IO.Path]::GetDirectoryName($path) -ieq $InstallRoot -and
        [IO.Path]::GetFileName($path) -match '^\.[ps]-[a-f0-9]{12}$') 'Refusing to remove a directory not created for this staging run.'
    if (Test-Path -LiteralPath $path -PathType Container) { Remove-Item -LiteralPath $path -Recurse -Force }
}
function Invoke-ControlHostProbe([string]$Payload) {
    # The host writes atomic siblings and private SQLite files below its state path.
    $probe = Join-Path $InstallRoot ('.p-' + [Guid]::NewGuid().ToString('N').Substring(0, 12))
    Add-Type -AssemblyName System.Net.Http
    $handler = New-Object System.Net.Http.HttpClientHandler
    $handler.UseProxy = $false
    $handler.AllowAutoRedirect = $false
    $client = New-Object System.Net.Http.HttpClient($handler)
    $client.Timeout = [TimeSpan]::FromSeconds(5)
    $process = $null
    $probeOwned = $false
    try {
        Assert (-not (Test-Path -LiteralPath $probe)) 'Private ControlHost probe path is already occupied.'
        [void][IO.Directory]::CreateDirectory($probe)
        $probeOwned = $true
        $config = Join-Path $probe 'c'
        $state = Join-Path $probe 's'
        [void][IO.Directory]::CreateDirectory($config)
        [void][IO.Directory]::CreateDirectory($state)
        $workerState = Join-Path $state 'BrokerWorkerState'
        $discovery = Join-Path $workerState 'BrokerControl/host.json'
        $stdout = Join-Path $probe 'host.stdout.log'
        $stderr = Join-Path $probe 'host.stderr.log'
        $inheritedFfmpeg = $env:LLPLAYER_FFMPEG_DIR
        try {
            $env:LLPLAYER_FFMPEG_DIR = Join-Path $Payload 'FFmpeg'
            $process = Start-Process -FilePath (Join-Path $Payload 'LLPlayer.ControlHost.exe') -WorkingDirectory $Payload `
                -ArgumentList @('--broker-serve', '--config-dir', ('"' + $config + '"'), '--state-dir', ('"' + $state + '"')) `
                -RedirectStandardOutput $stdout -RedirectStandardError $stderr -WindowStyle Hidden -PassThru
            # Keep the OS process handle through shutdown so Windows PowerShell also retains its exit code.
            $null = $process.Handle
        }
        finally { $env:LLPLAYER_FFMPEG_DIR = $inheritedFfmpeg }
        $timer = [Diagnostics.Stopwatch]::StartNew()
        while (-not (Test-Path -LiteralPath $discovery -PathType Leaf) -and -not $process.HasExited -and $timer.Elapsed.TotalSeconds -lt 30) {
            Start-Sleep -Milliseconds 100
        }
        if ($process.HasExited -or -not (Test-Path -LiteralPath $discovery -PathType Leaf)) {
            $reason = if ($process.HasExited) { "exit $($process.ExitCode)" } else { 'timed out waiting for discovery' }
            $detail = @(Get-Content -LiteralPath $stderr -Tail 4 -ErrorAction SilentlyContinue) -join ' '
            throw "The staged ControlHost did not start in isolated --broker-serve mode ($reason). $detail"
        }
        $binding = (Read-Record $discovery 16384 '').json
        Assert ($binding.apiVersion -eq 1 -and $binding.profileId -ceq 'default' -and $binding.processId -eq $process.Id -and
            $binding.configDirectory -ieq $config -and $binding.credential -match $hashPattern -and
            $binding.address -match '^http://127\.0\.0\.1:[0-9]{1,5}$') 'Untrusted private ControlHost discovery.'
        $client.DefaultRequestHeaders.Authorization = [System.Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer', $binding.credential)
        $identity = $client.GetStringAsync($binding.address + '/v1/identity').GetAwaiter().GetResult() | ConvertFrom-Json
        Assert ($identity.processId -eq $process.Id -and $identity.instanceId -eq $binding.instanceId -and
            $identity.stateDirectory -ieq $workerState) 'Private ControlHost returned a different identity.'
        $caps = $client.GetStringAsync($binding.address + '/v1/capabilities?profileId=default').GetAwaiter().GetResult() | ConvertFrom-Json
        $ready = @($caps.operations | Where-Object { $_.supported -and $_.available })
        $omissions = @($ready | Where-Object { $_.operation.id -ceq 'recognition.omissions.read' })
        $start = @($ready | Where-Object { $_.operation.id -ceq 'recognition.start' })
        Assert ($omissions.Count -eq 1 -and $start.Count -eq 1 -and
            $start[0].inputSchema.properties.PSObject.Properties['detectAsrOmissions']) 'The dedicated ControlHost does not support per-job omission checking.'
        $stop = $client.PostAsync($binding.address + '/v1/stop', $null).GetAwaiter().GetResult()
        try { Assert $stop.IsSuccessStatusCode 'Private ControlHost did not acknowledge stop.' }
        finally { $stop.Dispose() }
        Assert ($process.WaitForExit(15000)) 'Private ControlHost did not exit after stop.'
        Assert ($process.ExitCode -eq 0 -and -not (Test-Path -LiteralPath $discovery)) "Private ControlHost did not stop cleanly (exit '$($process.ExitCode)')."
    }
    finally {
        if ($process) {
            if (-not $process.HasExited) { $process.Kill(); Assert ($process.WaitForExit(10000)) 'The owned ControlHost probe is still running.' }
            $process.Dispose()
        }
        $client.Dispose()
        if ($probeOwned) { Remove-Temporary $probe }
    }
}

$InstallRoot = Get-LocalPath $InstallRoot
$stage = $null
if ($PSCmdlet.ParameterSetName -eq 'Retained') {
    $buildId = $RetainedBuildId
    $destination = Get-LocalPath (Join-Path $InstallRoot $buildId)
    $sourcePayload = Get-LocalPath (Join-Path $destination 'payload')
    $record = Read-Record (Join-Path $destination 'source-receipt.json') 1048576 $RetainedReceiptSha256
}
else {
    $DesktopPointer = Get-LocalPath $DesktopPointer
    $desktopRoot = [IO.Path]::GetDirectoryName($DesktopPointer)
    Assert ($InstallRoot -ine $desktopRoot -and -not (Test-Within $desktopRoot $InstallRoot) -and
        -not (Test-Within $InstallRoot $desktopRoot)) 'Worker and Desktop installation roots must not overlap.'
    $pointerRecord = Read-Record $DesktopPointer 65536 ''
    $pointer = $pointerRecord.json
    $buildId = [string]$pointer.buildId
    Assert ($pointer.schema -eq 2 -and $pointer.owner -ceq $desktopOwner -and $pointer.buildMode -ceq 'fresh-published' -and
        $buildId -cmatch $buildPattern -and $pointer.sourceCommit -cmatch '^[a-f0-9]{40}$' -and
        $buildId.StartsWith($pointer.sourceCommit.Substring(0, 12)) -and $pointer.receiptSha256 -cmatch $hashPattern) 'Expected an official fresh Desktop build pointer.'
    Assert (-not $ExpectedSourceCommit -or $pointer.sourceCommit -ceq $ExpectedSourceCommit) 'The selected Desktop build differs from the expected source commit.'
    $sourceBuild = Get-LocalPath (Join-Path $desktopRoot ('builds/' + $buildId))
    $sourcePayload = Get-LocalPath (Join-Path $sourceBuild 'payload')
    $sourceReceipt = Get-LocalPath (Join-Path $sourceBuild 'receipt.json')
    Assert ((Get-LocalPath $pointer.receiptPath) -ieq $sourceReceipt -and
        (Get-LocalPath $pointer.workingDirectory) -ieq $sourcePayload) 'The Desktop pointer refers to a different payload.'
    $record = Read-Record $sourceReceipt 1048576 $pointer.receiptSha256
    Assert ($record.json.sourceCommit -ceq $pointer.sourceCommit -and
        (Get-LocalPath $record.json.payloadPath) -ieq $sourcePayload -and
        (Get-LocalPath $record.json.workingDirectory) -ieq $sourcePayload) 'The Desktop receipt refers to a different payload.'
    $destination = Get-LocalPath (Join-Path $InstallRoot $buildId)
}
$receipt = $record.json
Assert ($receipt.schema -eq 2 -and $receipt.owner -ceq $desktopOwner -and $receipt.buildId -ceq $buildId -and
    $receipt.buildMode -ceq 'fresh-published' -and $receipt.sourceCommit -cmatch '^[a-f0-9]{40}$' -and
    $buildId.StartsWith($receipt.sourceCommit.Substring(0, 12))) 'The source receipt is not an official fresh Desktop build.'
$inventory = Read-Payload $sourcePayload $receipt
$payload = Get-LocalPath (Join-Path $destination 'payload')
$receiptPath = Get-LocalPath (Join-Path $destination 'source-receipt.json')

try {
    if (Test-Path -LiteralPath $destination) {
        $installed = Read-Record $receiptPath 1048576 $record.hash
        if ($sourcePayload -ine $payload) { $null = Read-Payload $payload $installed.json }
        Invoke-ControlHostProbe $payload
        $null = Read-Payload $payload $installed.json
        if ($PSCmdlet.ParameterSetName -eq 'Stage') {
            Assert ((Get-Hash $DesktopPointer) -ceq $pointerRecord.hash) 'The selected Desktop build changed during staging.'
        }
    }
    else {
        $temporary = Join-Path $InstallRoot ('.s-' + [Guid]::NewGuid().ToString('N').Substring(0, 12))
        Assert (-not (Test-Path -LiteralPath $temporary)) 'ControlHost staging path is already occupied.'
        [void][IO.Directory]::CreateDirectory($temporary)
        $stage = $temporary
        $tempPayload = Join-Path $stage 'payload'
        [void][IO.Directory]::CreateDirectory($tempPayload)
        foreach ($relative in $inventory.Keys) {
            $copy = Join-Path $tempPayload $relative
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($copy))
            [IO.File]::Copy((Join-Path $sourcePayload $relative), $copy, $false)
        }
        [IO.File]::WriteAllBytes((Join-Path $stage 'source-receipt.json'), $record.bytes)
        $null = Read-Payload $tempPayload $receipt
        & (Join-Path $PSScriptRoot 'validate-avalonia-package.ps1') -PackageDir $tempPayload | Out-Null
        Invoke-ControlHostProbe $tempPayload
        $null = Read-Payload $tempPayload $receipt
        Assert ((Get-Hash $DesktopPointer) -ceq $pointerRecord.hash) 'The selected Desktop build changed during staging.'
        [IO.Directory]::Move($stage, $destination)
    }
}
finally {
    if ($stage) { Remove-Temporary $stage }
}

[pscustomobject]@{
    buildId = $buildId
    sourceCommit = $receipt.sourceCommit
    payloadPath = $payload
    fileCount = $inventory.Count
    hostExecutable = Join-Path $payload 'LLPlayer.ControlHost.exe'
    hostExecutableSha256 = $inventory['LLPlayer.ControlHost.exe'].sha256
    gpuWorkerReceipt = @{ path = $receiptPath; sha256 = $record.hash }
}
