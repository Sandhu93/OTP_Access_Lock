<#
.SYNOPSIS
  Builds the Access Lock demo APK pointed at a given Worker API URL.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File mobile\scripts\build-demo-apk.ps1 -ApiUrl https://access-lock-api.myaccount.workers.dev

.DESCRIPTION
  1. Sets MOBILE_PUBLIC_ORIGIN in mobile/src/config/localDemo.js to -ApiUrl.
  2. Finds Node, a JDK (17-21) and the Android SDK (it does not install anything).
  3. Runs `npm ci` only if mobile/node_modules is missing.
  4. Runs `gradlew assembleRelease` (release is signed with the debug keystore, which is fine for the demo
     and keeps the signature constant so `adb install -r` upgrades in place and keeps app data).
  5. Prints the APK path, size, SHA-256 and signature check.
#>
param(
  [Parameter(Mandatory = $true)][string]$ApiUrl,
  [switch]$SkipTests
)

$ErrorActionPreference = 'Stop'
$mobile = Split-Path -Parent $PSScriptRoot
$config = Join-Path $mobile 'src\config\localDemo.js'

# --- Validate the URL -------------------------------------------------------------------------
$ApiUrl = $ApiUrl.Trim().TrimEnd('/')
if ($ApiUrl -notmatch '^https://[A-Za-z0-9.-]+(:\d+)?(/[A-Za-z0-9._~/-]*)?$') {
  throw "ApiUrl must be an https URL with no query or spaces (Android blocks cleartext). Got: $ApiUrl"
}

# --- Locate the toolchain ---------------------------------------------------------------------
function Find-Node {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return Split-Path -Parent $cmd.Source }
  foreach ($dir in 'D:\Programs\nodejs', 'C:\Program Files\nodejs', "$env:ProgramFiles\nodejs") {
    if (Test-Path (Join-Path $dir 'node.exe')) { return $dir }
  }
  throw 'Node.js not found. Install Node 18+ or add it to PATH.'
}

function Find-Jdk {
  $candidates = @()
  if ($env:JAVA_HOME) { $candidates += $env:JAVA_HOME }
  $candidates += Get-ChildItem "$env:USERPROFILE\.gradle\jdks" -Directory -ErrorAction SilentlyContinue |
    ForEach-Object { Get-ChildItem $_.FullName -Directory -Filter 'jdk-*' -ErrorAction SilentlyContinue } | ForEach-Object { $_.FullName }
  $candidates += 'D:\Program Files\Android\Android Studio\jbr', "$env:ProgramFiles\Android\Android Studio\jbr"
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path (Join-Path $candidate 'bin\java.exe'))) { return $candidate }
  }
  throw 'No JDK found. Set JAVA_HOME to a JDK 17-21 (Gradle 8.13 and RN 0.79 need one).'
}

function Find-AndroidSdk {
  $candidates = @($env:ANDROID_HOME, $env:ANDROID_SDK_ROOT, 'D:\android_sdk', "$env:LOCALAPPDATA\Android\Sdk")
  foreach ($candidate in $candidates) {
    # This project builds with compileSdk 35 / build-tools 35.0.0 / NDK 25.1.8937393.
    if ($candidate -and (Test-Path (Join-Path $candidate 'platforms\android-35')) -and (Test-Path (Join-Path $candidate 'build-tools\35.0.0'))) { return $candidate }
  }
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path (Join-Path $candidate 'platforms'))) {
      Write-Warning "Using $candidate, which lacks android-35 / build-tools 35.0.0; Gradle will try to download them."
      return $candidate
    }
  }
  throw 'Android SDK not found. Set ANDROID_HOME.'
}

$nodeDir = Find-Node
$env:Path = "$nodeDir;$env:Path"
$env:JAVA_HOME = Find-Jdk
$env:ANDROID_HOME = Find-AndroidSdk
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
Write-Host "Node:        $nodeDir"
Write-Host "JAVA_HOME:   $env:JAVA_HOME"
Write-Host "ANDROID_HOME: $env:ANDROID_HOME"

# --- Point the app at the API -----------------------------------------------------------------
$text = [System.IO.File]::ReadAllText($config)
$pattern = "(?m)^export const MOBILE_PUBLIC_ORIGIN = '[^']*';"
if ($text -notmatch $pattern) { throw "Could not find the MOBILE_PUBLIC_ORIGIN line in $config" }
$updated = [regex]::Replace($text, $pattern, "export const MOBILE_PUBLIC_ORIGIN = '$ApiUrl';")
if ($updated -ne $text) { [System.IO.File]::WriteAllText($config, $updated, (New-Object System.Text.UTF8Encoding($false))) }
Write-Host "API URL:     $ApiUrl"

Push-Location $mobile
try {
  if (-not (Test-Path 'node_modules\@react-native\gradle-plugin')) {
    Write-Host 'node_modules missing; running npm ci ...'
    & npm ci --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
  }
  if (-not $SkipTests) {
    & npm test
    if ($LASTEXITCODE -ne 0) { throw 'JS tests failed; fix them or pass -SkipTests' }
  }

  Push-Location android
  try {
    & .\gradlew.bat assembleRelease --console=plain
    if ($LASTEXITCODE -ne 0) { throw "gradlew assembleRelease failed (exit $LASTEXITCODE)" }
  } finally { Pop-Location }
} finally { Pop-Location }

# --- Report -----------------------------------------------------------------------------------
$apk = Join-Path $mobile 'android\app\build\outputs\apk\release\app-release.apk'
if (-not (Test-Path $apk)) { throw "Build finished but $apk was not produced." }
$item = Get-Item $apk
$hash = (Get-FileHash $apk -Algorithm SHA256).Hash
Write-Host ''
Write-Host 'Signature check:'
$apksigner = Get-ChildItem (Join-Path $env:ANDROID_HOME 'build-tools') -Recurse -Filter apksigner.bat -ErrorAction SilentlyContinue |
  Sort-Object FullName -Descending | Select-Object -First 1
if ($apksigner) { & $apksigner.FullName verify --print-certs $apk 2>&1 | Select-Object -First 4 | ForEach-Object { Write-Host "  $_" } }
else { Write-Host '  (apksigner not found; skipped)' }
Write-Host ''
Write-Host "APK:    $($item.FullName)"
Write-Host ("Size:   {0:N1} MB   Built: {1}" -f ($item.Length / 1MB), $item.LastWriteTime)
Write-Host "SHA256: $hash"
Write-Host "API:    $ApiUrl"
Write-Host "Install: adb install -r `"$($item.FullName)`""
