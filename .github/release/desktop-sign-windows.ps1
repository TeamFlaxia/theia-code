# Signs Theia Code Desktop Windows binaries with a configured base64 PFX, or emits a warning and
# leaves the artifacts unsigned when THEIACODE_WINDOWS_PFX is unset.
#
#   .github/release/desktop-sign-windows.ps1 -StageDir <staged install folder>
#   .github/release/desktop-sign-windows.ps1 -FilePath <setup.exe>
#
# Environment:
#   THEIACODE_WINDOWS_PFX                 base64-encoded .pfx (secret)
#   THEIACODE_WINDOWS_PFX_PASSWORD        .pfx password (secret)
#   THEIACODE_WINDOWS_PUBLISHER           optional expected publisher for Rust compilation (var)
[CmdletBinding()]
param(
    [string] $StageDir = '',
    [string] $FilePath = ''
)
$ErrorActionPreference = 'Stop'

if (-not $StageDir -and -not $FilePath) { throw 'Pass -StageDir or -FilePath.' }

function Find-SignTool {
    $command = Get-Command signtool.exe -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    $roots = @(
        (Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'),
        (Join-Path $env:ProgramFiles 'Windows Kits\10\bin')
    )
    foreach ($root in $roots) {
        if ($root -and (Test-Path -LiteralPath $root -PathType Container)) {
            $found = Get-ChildItem -LiteralPath $root -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue |
                Where-Object { $_.FullName -match '\\x64\\signtool\.exe$' } |
                Sort-Object FullName -Descending |
                Select-Object -First 1
            if ($found) { return $found.FullName }
        }
    }
    return $null
}

$base64 = $env:THEIACODE_WINDOWS_PFX
if (-not $base64) {
    $message = 'THEIACODE_WINDOWS_PFX is not configured; skipping Windows Authenticode signing and shipping unsigned artifacts.'
    if ($env:GITHUB_ACTIONS -eq 'true') { Write-Host "::warning::$message" } else { Write-Warning $message }
    return
}

$targets = @()
if ($StageDir) {
    if (-not (Test-Path -LiteralPath $StageDir -PathType Container)) { throw "Missing stage directory: $StageDir" }
    $targets += @(Get-ChildItem -LiteralPath $StageDir -Recurse -File |
        Where-Object { $_.Extension -ieq '.exe' -or $_.Extension -ieq '.dll' } |
        Sort-Object FullName |
        ForEach-Object FullName)
}
if ($FilePath) {
    if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) { throw "Missing file to sign: $FilePath" }
    $targets += (Resolve-Path -LiteralPath $FilePath).Path
}
$targets = @($targets | Sort-Object -Unique)
if ($targets.Count -eq 0) { throw 'No .exe/.dll files found to sign.' }

$signtool = Find-SignTool
if (-not $signtool) { throw 'signtool.exe was not found (install the Windows SDK).' }

$tempDir = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
New-Item -ItemType Directory -Force -Path $tempDir | Out-Null
$pfx = Join-Path $tempDir ("theiacode-signing-" + [guid]::NewGuid().ToString('N') + ".pfx")
try {
    $bytes = [Convert]::FromBase64String(($base64 -replace '\s', ''))
    [IO.File]::WriteAllBytes($pfx, $bytes)
    $password = if ($env:THEIACODE_WINDOWS_PFX_PASSWORD) { $env:THEIACODE_WINDOWS_PFX_PASSWORD } else { '' }
    foreach ($target in $targets) {
        [string[]]$argsList = @('sign', '/fd', 'sha256', '/tr', 'http://timestamp.digicert.com', '/td', 'sha256', '/f', $pfx)
        if ($password) { $argsList += @('/p', $password) }
        $argsList += $target
        & $signtool @argsList
        if ($LASTEXITCODE -ne 0) { throw "signtool failed signing $target" }
        $signature = Get-AuthenticodeSignature -LiteralPath $target
        if ($signature.Status -ne 'Valid') { throw "Invalid Authenticode signature on ${target}: $($signature.Status)" }
        if (-not $signature.TimeStamperCertificate) { throw "Missing RFC 3161 timestamp on $target" }
        Write-Host "signed $target ($($signature.SignerCertificate.Subject))"
    }
} finally {
    if (Test-Path -LiteralPath $pfx) { Remove-Item -Force -LiteralPath $pfx -ErrorAction SilentlyContinue }
}
