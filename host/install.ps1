# YT Clip Downloader - one-time setup of the local download helper.
#
# What it does:
#   1. Finds Python 3 and installs/updates yt-dlp (pip, for this user's Python).
#   2. Checks for ffmpeg (offers to install it with winget) and Node.js.
#   3. Registers the helper with Chrome, Edge, Brave and Chromium for this
#      Windows user (HKCU registry), so the extension can start it.
#
# Run from anywhere:
#   powershell -ExecutionPolicy Bypass -File <path>\host\install.ps1

param(
    # Only needed if you changed the "key" in manifest.json.
    [string]$ExtensionId = "ohbkempmmiojhmobgaddennkfabibimn",
    [string]$DownloadDir = ""
)

$ErrorActionPreference = "Stop"
$HostName = "com.ytclip.downloader"
$HostDir = $PSScriptRoot

function Write-Step($text) { Write-Host "`n==> $text" -ForegroundColor Cyan }
function Write-Ok($text) { Write-Host "    $text" -ForegroundColor Green }
function Write-Warn2($text) { Write-Host "    $text" -ForegroundColor Yellow }

# --- 1. Python ---------------------------------------------------------------
Write-Step "Looking for Python 3"
$python = $null
foreach ($candidate in @("py", "python", "python3")) {
    $cmd = Get-Command $candidate -ErrorAction SilentlyContinue
    if (-not $cmd) { continue }
    # Skip the Microsoft Store stub, which only opens the Store.
    if ($cmd.Source -like "*\WindowsApps\*") { continue }
    try {
        $pyArgs = if ($candidate -eq "py") { @("-3", "-c", "import sys; print(sys.executable)") } else { @("-c", "import sys; print(sys.executable)") }
        $exe = (& $cmd.Source @pyArgs 2>$null | Select-Object -First 1)
        if ($exe -and (Test-Path $exe)) { $python = $exe.Trim(); break }
    } catch { }
}
if (-not $python) {
    Write-Host "Python 3 was not found. Install it from https://www.python.org/downloads/ (tick 'Add python.exe to PATH') and run this again." -ForegroundColor Red
    exit 1
}
Write-Ok "Python: $python"

Write-Step "Installing / updating yt-dlp"
& $python -m pip install --upgrade --disable-pip-version-check "yt-dlp[default]"
if ($LASTEXITCODE -ne 0) {
    # A Python installed for all users isn't writable; install for this user instead.
    & $python -m pip install --user --upgrade --disable-pip-version-check "yt-dlp[default]"
}
$ytVersion = & $python -c "import yt_dlp.version as v; print(v.__version__)" 2>$null
if (-not $ytVersion) {
    Write-Host "yt-dlp could not be installed. See the pip output above." -ForegroundColor Red
    exit 1
}
Write-Ok "yt-dlp $ytVersion"

# --- 2. ffmpeg and Node.js ---------------------------------------------------
Write-Step "Looking for ffmpeg"
$ffmpeg = (Get-Command ffmpeg -ErrorAction SilentlyContinue).Source
if (-not $ffmpeg) {
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if ($winget) {
        $answer = Read-Host "    ffmpeg is needed to make MP3s and cut clips. Install it now with winget? [Y/n]"
        if ($answer -eq "" -or $answer -match "^[Yy]") {
            winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements
            # winget updates PATH for new terminals only; look for it directly.
            $found = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" -Recurse -Filter ffmpeg.exe -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($found) { $ffmpeg = $found.FullName }
        }
    }
}
if ($ffmpeg) { Write-Ok "ffmpeg: $ffmpeg" }
else { Write-Warn2 "ffmpeg not found. Install it (winget install Gyan.FFmpeg) and run this script again." }

Write-Step "Looking for a JavaScript runtime (needed by yt-dlp for YouTube)"
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
$deno = (Get-Command deno -ErrorAction SilentlyContinue).Source
if ($node) { Write-Ok "Node.js: $node" }
if ($deno) { Write-Ok "Deno: $deno" }
if (-not $node -and -not $deno) {
    Write-Warn2 "Neither Node.js nor Deno found. Some videos may fail. Install one: winget install OpenJS.NodeJS.LTS"
}

# --- 3. Helper files ---------------------------------------------------------
Write-Step "Writing helper files"
$config = [ordered]@{ python = $python; ffmpeg = $ffmpeg; node = $node; deno = $deno }
if ($DownloadDir) { $config.downloadDir = $DownloadDir }
$config | ConvertTo-Json | Set-Content -Path (Join-Path $HostDir "config.json") -Encoding UTF8

$bat = Join-Path $HostDir "yt_host.bat"
@"
@echo off
"$python" -u "%~dp0yt_host.py" %*
"@ | Set-Content -Path $bat -Encoding ASCII

$manifestPath = Join-Path $HostDir "$HostName.json"
$manifest = [ordered]@{
    name            = $HostName
    description     = "YT Clip Downloader helper"
    path            = $bat
    type            = "stdio"
    allowed_origins = @("chrome-extension://$ExtensionId/")
}
# Write without a BOM; Chrome rejects host manifests that start with one.
[System.IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json), (New-Object System.Text.UTF8Encoding $false))
Write-Ok "Host manifest: $manifestPath"

Write-Step "Registering with your browsers"
$browsers = [ordered]@{
    "Chrome"   = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName"
    "Edge"     = "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName"
    "Brave"    = "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName"
    "Chromium" = "HKCU:\Software\Chromium\NativeMessagingHosts\$HostName"
}
foreach ($b in $browsers.GetEnumerator()) {
    New-Item -Path $b.Value -Force | Out-Null
    Set-Item -Path $b.Value -Value $manifestPath
    Write-Ok $b.Key
}

Write-Host "`nDone! Reload the extension (chrome://extensions) and refresh any open YouTube tabs." -ForegroundColor Green
Write-Host "Downloads are saved to: $(if ($DownloadDir) { $DownloadDir } else { Join-Path $HOME 'Downloads\YouTube Downloads' })"
