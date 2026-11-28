param([string]$DesktopPointer)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'The ControlHost staging fixture requires Windows.' }

$installer = Join-Path $PSScriptRoot 'stage-opencode-controlhost.ps1'
$artifactRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../artifacts')).TrimEnd('\')
$root = Join-Path $artifactRoot ('opencode-host-tests-' + [Guid]::NewGuid().ToString('N'))
$utf8 = New-Object Text.UTF8Encoding($false)
$passed = 0

function Assert($Condition, [string]$Message) { if (-not $Condition) { throw $Message } }
function Check-Rejection([string]$Expected, [scriptblock]$Run) {
    $failure = $null
    try { & $Run | Out-Null } catch { $failure = $_ }
    Assert ($failure -and $failure.Exception.Message -like "*$Expected*") "Expected '$Expected', got '$failure'"
    $script:passed++
}
function Write-Json([string]$Path, $Value) { [IO.File]::WriteAllText($Path, ($Value | ConvertTo-Json -Depth 8), $utf8) }
function Hash([string]$Path) { (Get-FileHash -LiteralPath $Path).Hash.ToLowerInvariant() }

try {
    [void][IO.Directory]::CreateDirectory($root)
    $sourceCommit = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    $buildId = 'aaaaaaaaaaaa-20261128T190000000Z-00112233'
    $desktop = Join-Path $root 'desktop'
    $install = Join-Path $root 'worker'
    $build = Join-Path $desktop ('builds/' + $buildId)
    $payload = Join-Path $build 'payload'
    [void][IO.Directory]::CreateDirectory($payload)
    $file = Join-Path $payload 'LLPlayer.ControlHost.exe'
    [IO.File]::WriteAllText($file, 'fixture', $utf8)
    $receiptPath = Join-Path $build 'receipt.json'
    $pointerPath = Join-Path $desktop 'current.json'
    $receipt = [ordered]@{ schema = 2; owner = 'LLPlayer.Avalonia.DesktopTest'; buildId = $buildId;
        sourceCommit = $sourceCommit; buildMode = 'fresh-published'; payloadPath = $payload; workingDirectory = $payload;
        files = @([ordered]@{ path = 'LLPlayer.ControlHost.exe'; bytes = 7; sha256 = (Hash $file) }) }
    Write-Json $receiptPath $receipt
    $pointer = [ordered]@{ schema = 2; owner = 'LLPlayer.Avalonia.DesktopTest'; buildId = $buildId;
        sourceCommit = $sourceCommit; buildMode = 'fresh-published'; workingDirectory = $payload;
        receiptPath = $receiptPath; receiptSha256 = (Hash $receiptPath) }
    Write-Json $pointerPath $pointer

    Check-Rejection 'overlap' { & $installer -DesktopPointer $pointerPath -InstallRoot $build }
    Check-Rejection 'expected source commit' { & $installer -DesktopPointer $pointerPath -InstallRoot $install -ExpectedSourceCommit ('b' * 40) }
    $pointer.receiptSha256 = '0' * 64
    Write-Json $pointerPath $pointer
    Check-Rejection 'receipt hash' { & $installer -DesktopPointer $pointerPath -InstallRoot $install }

    $receipt.files[0].path = '../LLPlayer.ControlHost.exe'
    Write-Json $receiptPath $receipt
    $pointer.receiptSha256 = Hash $receiptPath
    Write-Json $pointerPath $pointer
    Check-Rejection 'unsafe receipt entry' { & $installer -DesktopPointer $pointerPath -InstallRoot $install }

    $receipt.files[0].path = 'LLPlayer.ControlHost.exe'
    Write-Json $receiptPath $receipt
    $pointer.receiptSha256 = Hash $receiptPath
    Write-Json $pointerPath $pointer
    [IO.File]::WriteAllText($file, 'altered', $utf8)
    Check-Rejection 'does not match the receipt' { & $installer -DesktopPointer $pointerPath -InstallRoot $install }
    [IO.File]::WriteAllText($file, 'fixture', $utf8)
    [IO.File]::WriteAllText((Join-Path $payload 'foreign.dll'), 'unexpected', $utf8)
    Check-Rejection 'does not match the receipt' { & $installer -DesktopPointer $pointerPath -InstallRoot $install }
    $receipt.files = @($receipt.files[0], [ordered]@{ path = 'llplayer.controlhost.EXE'; bytes = 7; sha256 = (Hash $file) })
    Write-Json $receiptPath $receipt
    $pointer.receiptSha256 = Hash $receiptPath
    Write-Json $pointerPath $pointer
    Check-Rejection 'duplicate receipt entry' { & $installer -DesktopPointer $pointerPath -InstallRoot $install }
    Assert (-not (Test-Path -LiteralPath $install)) 'Failed input must not create a worker installation.'

    if ($DesktopPointer) {
        $first = & $installer -DesktopPointer $DesktopPointer -InstallRoot $install
        $second = & $installer -DesktopPointer $DesktopPointer -InstallRoot $install -ExpectedSourceCommit $first.sourceCommit
        $retained = & $installer -InstallRoot $install -RetainedBuildId $first.buildId -RetainedReceiptSha256 $first.gpuWorkerReceipt.sha256
        Assert ($first.hostExecutableSha256 -ceq (Hash $first.hostExecutable)) 'The CPU executable pin differs from its bytes.'
        Assert ($first.gpuWorkerReceipt.sha256 -ceq (Hash $first.gpuWorkerReceipt.path)) 'The GPU receipt pin differs from its bytes.'
        Assert ($first.hostExecutable -eq $second.hostExecutable -and $first.hostExecutable -eq $retained.hostExecutable) 'Stage and retained rollback must select the same immutable payload.'
        Assert (Test-Path -LiteralPath (Join-Path $first.payloadPath 'FFmpeg/avcodec-62.dll') -PathType Leaf) 'The copied FFmpeg runtime is missing.'
        Check-Rejection 'receipt hash' { & $installer -InstallRoot $install -RetainedBuildId $first.buildId -RetainedReceiptSha256 ('0' * 64) }
        $passed += 4
    }
    Write-Host "OpenCode ControlHost staging checks passed: $passed"
}
finally {
    # Test data is created under an exact, fresh descendant of the repository artifacts directory.
    $full = [IO.Path]::GetFullPath($root)
    if ($full.StartsWith($artifactRoot + '\', [StringComparison]::OrdinalIgnoreCase) -and
        [IO.Path]::GetDirectoryName($full) -ieq $artifactRoot -and
        ([IO.Path]::GetFileName($full) -match '^opencode-host-tests-[a-f0-9]{32}$') -and
        (Test-Path -LiteralPath $full -PathType Container)) {
        Remove-Item -LiteralPath $full -Recurse -Force
    }
}
