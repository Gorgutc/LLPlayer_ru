param(
    [string]$PointerPath = (Join-Path ([Environment]::GetFolderPath('UserProfile')) 'Applications/LLPlayer-Avalonia-TestBuild/current.json')
)

$ErrorActionPreference = 'Stop'
$owner = 'LLPlayer.Avalonia.DesktopTest'
$mcpRelativePath = 'mcp/LLPlayer.Mcp.exe'

function Get-Sha256($InputData) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($sha.ComputeHash($InputData)).Replace('-', '') }
    finally { $sha.Dispose() }
}

try {
    $pointerFile = Get-Item -LiteralPath $PointerPath -Force
    if ($pointerFile.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "Linked paths are not supported: $($pointerFile.FullName)"
    }
    # The updater may replace the pointer while a client opens a new connection.
    $stream = [IO.File]::Open($pointerFile.FullName, 'Open', 'Read', ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
    try {
        $reader = New-Object IO.StreamReader($stream)
        try { $pointerText = $reader.ReadToEnd() }
        finally { $reader.Dispose() }
    }
    finally { $stream.Dispose() }
    $pointer = $pointerText | ConvertFrom-Json
    $fresh = $pointer.buildMode -ceq 'fresh-published' -and $pointer.sourceCommit -cmatch '^[a-f0-9]{40}$'
    $prebuilt = $pointer.buildMode -ceq 'prebuilt-validated' -and $null -eq $pointer.sourceCommit
    if ($pointer.schema -ne 2 -or $pointer.owner -cne $owner -or
        $pointer.buildId -notmatch '^[a-z0-9][a-z0-9_-]{0,99}$' -or
        $pointer.receiptSha256 -notmatch '^[a-f0-9]{64}$' -or -not ($fresh -or $prebuilt)) {
        throw 'Invalid Desktop build pointer.'
    }

    $build = Join-Path $pointerFile.DirectoryName (Join-Path 'builds' $pointer.buildId)
    $receiptPath = Join-Path $build 'receipt.json'
    $payload = Join-Path $build 'payload'
    $mcp = Join-Path $payload $mcpRelativePath
    if ($pointer.receiptPath -ine $receiptPath -or $pointer.workingDirectory -ine $payload) {
        throw 'The Desktop pointer does not select a managed payload.'
    }
    foreach ($path in @((Split-Path -Parent $build), $build, $receiptPath, $payload, (Split-Path -Parent $mcp), $mcp)) {
        if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Linked paths are not supported: $path"
        }
    }

    $receiptBytes = [IO.File]::ReadAllBytes($receiptPath)
    if ((Get-Sha256 $receiptBytes) -ine $pointer.receiptSha256) { throw 'The Desktop receipt hash differs.' }
    $receipt = [Text.Encoding]::UTF8.GetString($receiptBytes).TrimStart([char]0xFEFF) | ConvertFrom-Json
    if ($receipt.schema -ne 2 -or $receipt.owner -cne $owner -or $receipt.buildId -cne $pointer.buildId -or
        $receipt.buildMode -cne $pointer.buildMode -or $receipt.sourceCommit -cne $pointer.sourceCommit -or
        $receipt.payloadPath -ine $payload) {
        throw 'The Desktop receipt does not describe the selected payload.'
    }
    $entry = @($receipt.files | Where-Object path -ieq $mcpRelativePath)
    $executable = [IO.File]::OpenRead($mcp)
    try {
        if ($entry.Count -ne 1 -or $entry[0].bytes -ne $executable.Length -or
            $entry[0].sha256 -ine (Get-Sha256 $executable)) {
            throw 'The MCP executable differs from the Desktop receipt.'
        }
    }
    finally { $executable.Dispose() }

    # Keep the native handles inherited from the MCP client. PowerShell's pipeline would transcode stdio.
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = $mcp
    $start.UseShellExecute = $false
    $process = [Diagnostics.Process]::Start($start)
    try {
        $process.WaitForExit()
        $exitCode = $process.ExitCode
    }
    finally { $process.Dispose() }
    exit $exitCode
}
catch {
    [Console]::Error.WriteLine('LLPlayer MCP launcher: ' + $_.Exception.Message)
    exit 1
}
