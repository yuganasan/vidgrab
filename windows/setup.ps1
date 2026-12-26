# VidGrab setup for Chrome, Edge and Brave. Started by Setup.bat.
#
# Copies VidGrab to a fixed folder, installs what is missing (Python, ffmpeg,
# Deno) with winget, and registers the helper. No administrator rights needed.

param([string]$Target = (Join-Path $env:USERPROFILE 'VidGrab'), [switch]$NoOpen)

$ErrorActionPreference = 'Stop'
$turkish = (Get-UICulture).Name -like 'tr*'
function Say([string]$tr, [string]$en, [string]$color = 'Gray') {
    if ($turkish) { Write-Host $tr -ForegroundColor $color } else { Write-Host $en -ForegroundColor $color }
}
function Stop-Setup([string]$tr, [string]$en) { Say "`n$tr" "`n$en" 'Red'; exit 1 }

function Update-Path {
    $new = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = $env:Path + ';' + $new
}

function Find-Python {
    $places = @()
    foreach ($base in "$env:LOCALAPPDATA\Programs\Python", $env:ProgramFiles) {
        $places += Get-ChildItem $base -Directory -Filter 'Python3*' -ErrorAction SilentlyContinue |
            ForEach-Object { Join-Path $_.FullName 'python.exe' }
    }
    $places += Get-Command python -All -ErrorAction SilentlyContinue | ForEach-Object { $_.Source }
    # The WindowsApps "python" may only be a link to the Store.
    foreach ($exe in $places | Where-Object { $_ -and $_ -notlike '*\WindowsApps\*' -and (Test-Path $_) }) {
        & $exe -c 'import sys, pip; sys.exit(sys.version_info < (3, 10))' 2>$null
        if ($LASTEXITCODE -eq 0) { return $exe }
    }
}

function Install-Package([string]$id, [string]$name) {
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        Stop-Setup "$name gerekli ama winget yok. Microsoft Store'dan 'App Installer' kurup tekrar dene." `
                   "$name is needed but winget is missing. Install 'App Installer' from the Microsoft Store and try again."
    }
    Say "  $name kuruluyor..." "  Installing $name..."
    winget install -e --id $id --source winget --silent --accept-package-agreements --accept-source-agreements | Out-Host
    Update-Path
}

Say "VidGrab kuruluyor: $Target" "Installing VidGrab to $Target" 'Cyan'

# 1. A fixed home, so that emptying Downloads does not break it.
$source = $PSScriptRoot
if ($source.TrimEnd('\') -ne $Target.TrimEnd('\')) {
    New-Item -ItemType Directory -Force $Target | Out-Null
    $old = Join-Path $Target 'chrome-extension'
    if (Test-Path (Join-Path $old 'manifest.json')) { Remove-Item $old -Recurse -Force }
    Copy-Item (Join-Path $source '*') $Target -Recurse -Force
}

# 2. The programs it needs.
Update-Path
$python = Find-Python
if (-not $python) { Install-Package 'Python.Python.3.13' 'Python'; $python = Find-Python }
if (-not $python) { Stop-Setup 'Python kurulamadı.' 'Python could not be installed.' }
if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) { Install-Package 'Gyan.FFmpeg' 'ffmpeg' }
if (-not (Get-Command deno, node -ErrorAction SilentlyContinue)) { Install-Package 'DenoLand.Deno' 'Deno' }

# 3. The helper.
Say "  Yardımcı program kaydediliyor (yt-dlp iniyor, bir dakika sürebilir)..." `
    "  Registering the helper (downloads yt-dlp, may take a minute)..."
$ErrorActionPreference = 'Continue'   # Python's warnings are not failures
& $python (Join-Path $Target 'native\install_host.py') | Out-Host
if ($LASTEXITCODE -ne 0) { Stop-Setup 'Yardımcı program kaydedilemedi.' 'The helper could not be registered.' }

# 4. The one step a program may not do for you.
$extension = Join-Path $Target 'chrome-extension'
if (-not $NoOpen) { try { Set-Clipboard $extension } catch {} }
Say "`nNeredeyse bitti. Tarayıcıda:" "`nAlmost done. In the browser:" 'Green'
Say "  1. Adres çubuğuna chrome://extensions yaz." "  1. Go to chrome://extensions"
Say "  2. Sağ üstten 'Geliştirici modu'nu aç." "  2. Turn on 'Developer mode' (top right)."
Say "  3. 'Paketlenmemiş öğe yükle'ye bas, bu klasörü seç (yolu kopyalandı, yapıştırabilirsin):" `
    "  3. Press 'Load unpacked' and choose this folder (its path is on the clipboard):"
Write-Host "     $extension" -ForegroundColor Yellow
Say "  4. Tarayıcıyı tamamen kapatıp aç." "  4. Close the browser completely and open it again."
Say "`nBu klasörü silme veya taşıma: $Target" "`nDo not delete or move this folder: $Target"
