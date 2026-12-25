# Removes the YT Clip Downloader helper registration from all browsers.
# Your downloaded files and yt-dlp itself are left alone.
$HostName = "com.ytclip.downloader"
foreach ($key in @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName",
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Chromium\NativeMessagingHosts\$HostName"
)) {
    if (Test-Path $key) { Remove-Item $key -Force; Write-Host "Removed $key" }
}
foreach ($f in @("yt_host.bat", "$HostName.json", "config.json", "host.log")) {
    $p = Join-Path $PSScriptRoot $f
    if (Test-Path $p) { Remove-Item $p -Force }
}
Write-Host "Helper unregistered."
