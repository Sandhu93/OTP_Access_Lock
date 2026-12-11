param(
  [ValidateSet('start', 'phone', 'esp32')]
  [string]$Mode = 'start',
  [string]$PhoneA,
  [string]$PhoneB,
  [string]$Serial,
  [string]$Esp32Port = 'COM9',
  [string]$LogRoot,
  [string]$LogFile,
  [switch]$AllPhoneLogs,
  [switch]$SeparateWindows
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$adbPath = 'D:\android_sdk\platform-tools\adb.exe'

function Resolve-PowerShell {
  $pwsh = Get-Command pwsh.exe -ErrorAction SilentlyContinue
  if ($pwsh) { return $pwsh.Source }
  return (Get-Command powershell.exe -ErrorAction Stop).Source
}

function New-LogWriter([string]$Path, [string]$Title) {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Path) | Out-Null
  $writer = [System.IO.StreamWriter]::new($Path, $true, [System.Text.UTF8Encoding]::new($false))
  $writer.WriteLine("`r`n===== $Title | $(Get-Date -Format o) =====")
  $writer.Flush()
  return ,$writer
}

function Write-LogLine([System.IO.StreamWriter]$Writer, [string]$Line) {
  $Writer.WriteLine($Line)
  $Writer.Flush()
  Write-Host $Line
}

function Write-StreamToFile([scriptblock]$Producer, [string]$Path, [string]$Title) {
  $writer = New-LogWriter -Path $Path -Title $Title
  try {
    while ($true) {
      try {
        & $Producer 2>&1 | ForEach-Object { Write-LogLine -Writer $writer -Line $_.ToString() }
      } catch {
        $message = "[$(Get-Date -Format o)] collector error: $($_.Exception.Message)"
        Write-LogLine -Writer $writer -Line $message
      }
      Write-LogLine -Writer $writer -Line "[$(Get-Date -Format o)] stream ended; retrying in 2 seconds"
      Start-Sleep -Seconds 2
    }
  } finally {
    $writer.Dispose()
  }
}

function Run-Phone([string]$DeviceSerial, [string]$Path, [string]$Label) {
  if (-not (Test-Path -LiteralPath $adbPath)) { throw "ADB was not found at $adbPath" }
  Write-Host "$Label log -> $Path"
  Write-StreamToFile -Path $Path -Title "$Label ($DeviceSerial)" -Producer {
    if ($AllPhoneLogs) {
      & $adbPath -s $DeviceSerial logcat -v threadtime '*:I'
    } else {
      & $adbPath -s $DeviceSerial logcat -v threadtime '*:I' |
        Where-Object { $_ -match 'com\.accesslockmobileshell|ReactNativeJS|AndroidRuntime|FATAL EXCEPTION|Fatal signal|crash|Exception|E/' }
    }
  }
}

function Write-SerialToFile([string]$PortName, [int]$BaudRate, [string]$Path, [string]$Title) {
  $writer = New-LogWriter -Path $Path -Title $Title
  try {
    while ($true) {
      $serialPort = $null
      try {
        $serialPort = [System.IO.Ports.SerialPort]::new($PortName, $BaudRate, [System.IO.Ports.Parity]::None, 8, [System.IO.Ports.StopBits]::One)
        $serialPort.ReadTimeout = 1000
        $serialPort.DtrEnable = $false
        $serialPort.RtsEnable = $false
        $serialPort.Open()
        Write-LogLine -Writer $writer -Line "[$(Get-Date -Format o)] serial connected: $PortName @ $BaudRate"
        while ($serialPort.IsOpen) {
          try {
            $line = $serialPort.ReadLine()
            Write-LogLine -Writer $writer -Line $line
          } catch [System.TimeoutException] {
            continue
          }
        }
      } catch {
        $message = "[$(Get-Date -Format o)] serial collector error: $($_.Exception.Message)"
        Write-LogLine -Writer $writer -Line $message
      } finally {
        if ($serialPort) {
          if ($serialPort.IsOpen) { $serialPort.Close() }
          $serialPort.Dispose()
        }
      }
      Write-LogLine -Writer $writer -Line "[$(Get-Date -Format o)] serial stream ended; retrying in 2 seconds"
      Start-Sleep -Seconds 2
    }
  } finally {
    $writer.Dispose()
  }
}

function Run-Esp32([string]$Path) {
  Write-Host "ESP32 $Esp32Port log -> $Path"
  Write-SerialToFile -PortName $Esp32Port -BaudRate 115200 -Path $Path -Title "ESP32 $Esp32Port"
}

if ($Mode -ne 'start') {
  if ([string]::IsNullOrWhiteSpace($LogFile)) { throw '-LogFile is required for a collector pane.' }
  switch ($Mode) {
    'phone' { Run-Phone -DeviceSerial $Serial -Path $LogFile -Label "Phone $($Serial)" }
    'esp32' { Run-Esp32 -Path $LogFile }
  }
  exit 0
}

if (-not (Test-Path -LiteralPath $adbPath)) { throw "ADB was not found at $adbPath" }
$adbOutput = @(& $adbPath devices -l 2>&1)
$adbExitCode = $LASTEXITCODE
if ($adbExitCode -ne 0) {
  $details = ($adbOutput | ForEach-Object { $_.ToString() }) -join [Environment]::NewLine
  throw "ADB could not list Android devices (exit code $adbExitCode). Check the local ADB server on port 5037 and retry. ADB output:`n$details"
}
$deviceRows = @($adbOutput | Where-Object { $_ -match '^\S+\s+(device|unauthorized|offline)\b' })
$devices = @($deviceRows | Where-Object { $_ -match '^\S+\s+device\b' } | ForEach-Object { ($_ -split '\s+')[0] })
if ($devices.Count -lt 2) {
  $listed = if ($deviceRows.Count) { $deviceRows -join [Environment]::NewLine } else { 'ADB listed no connected devices.' }
  throw "Two authorized Android devices are required; found $($devices.Count) authorized. Device status:`n$listed`nReconnect both phones, unlock them, accept each USB debugging prompt, then verify with adb devices -l."
}
if ([string]::IsNullOrWhiteSpace($PhoneA)) { $PhoneA = $devices[0] }
if ([string]::IsNullOrWhiteSpace($PhoneB)) { $PhoneB = ($devices | Where-Object { $_ -ne $PhoneA } | Select-Object -First 1) }
if ($PhoneA -eq $PhoneB) { throw 'Phone A and Phone B must be different ADB serials.' }

$sessionName = Get-Date -Format 'yyyyMMdd-HHmmss'
if ([string]::IsNullOrWhiteSpace($LogRoot)) { $LogRoot = Join-Path $repoRoot "logs\debug\$sessionName" }
New-Item -ItemType Directory -Force -Path $LogRoot | Out-Null
$phoneALog = Join-Path $LogRoot 'phone-a.log'
$phoneBLog = Join-Path $LogRoot 'phone-b.log'
$esp32Log = Join-Path $LogRoot 'esp32-com9.log'

$shell = Resolve-PowerShell
$scriptPath = (Resolve-Path $PSCommandPath).Path
function CollectorArgs([string]$PaneMode, [string]$Path, [string]$Device) {
  $args = @('-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-NoExit', '-File', $scriptPath, '-Mode', $PaneMode, '-LogRoot', $LogRoot, '-LogFile', $Path, '-Esp32Port', $Esp32Port)
  if ($AllPhoneLogs -and $PaneMode -eq 'phone') { $args += '-AllPhoneLogs' }
  if ($Device) { $args += @('-Serial', $Device) }
  return $args
}

function PaneArgs([string]$PaneMode, [string]$Title, [string]$Path, [string]$Device) {
  return @('--title', $Title, $shell) + (CollectorArgs $PaneMode $Path $Device)
}

function Quote-ProcessArgument([string]$Value) {
  if ($Value -match '[\s"]') {
    return '"' + $Value.Replace('"', '\"') + '"'
  }
  return $Value
}

$wt = Get-Command wt.exe -ErrorAction SilentlyContinue
$wtUsable = $false
if ($wt) {
  try {
    & $wt.Source '--version' 2>$null | Out-Null
    $wtUsable = ($LASTEXITCODE -eq 0)
  } catch {
    $wtUsable = $false
  }
}
if ($wtUsable -and -not $SeparateWindows) {
  $wtArgs = @('new-tab') + (PaneArgs 'phone' "Phone A - $PhoneA" $phoneALog $PhoneA)
  $wtArgs += @(';', 'split-pane', '-H') + (PaneArgs 'phone' "Phone B - $PhoneB" $phoneBLog $PhoneB)
  $wtArgs += @(';', 'split-pane', '-V') + (PaneArgs 'esp32' "ESP32 $Esp32Port" $esp32Log '')
  $wtCommandLine = ($wtArgs | ForEach-Object { Quote-ProcessArgument ([string]$_) }) -join ' '
  Start-Process -FilePath $wt.Source -ArgumentList $wtCommandLine | Out-Null
} else {
  if ($SeparateWindows) {
    Write-Warning 'Opening three separate PowerShell windows by request.'
  } else {
    Write-Warning 'Windows Terminal (wt.exe) could not be launched; opening three separate PowerShell windows.'
  }
  Start-Process -FilePath $shell -ArgumentList (CollectorArgs 'phone' $phoneALog $PhoneA) | Out-Null
  Start-Process -FilePath $shell -ArgumentList (CollectorArgs 'phone' $phoneBLog $PhoneB) | Out-Null
  Start-Process -FilePath $shell -ArgumentList (CollectorArgs 'esp32' $esp32Log '') | Out-Null
}

$expectedLogs = @($phoneALog, $phoneBLog, $esp32Log)
$deadline = (Get-Date).AddSeconds(10)
do {
  $missingLogs = @($expectedLogs | Where-Object { -not (Test-Path -LiteralPath $_) })
  if ($missingLogs.Count -eq 0) { break }
  Start-Sleep -Milliseconds 500
} while ((Get-Date) -lt $deadline)

if ($missingLogs.Count -gt 0) {
  $missingNames = ($missingLogs | ForEach-Object { Split-Path -Leaf $_ }) -join ', '
  throw "Log collector windows did not start; these logs were not created: $missingNames. Try -SeparateWindows or run the collector panes directly."
}

$layout = if ($wtUsable -and -not $SeparateWindows) { 'split log console' } else { 'separate log windows' }
Write-Host "Opened $layout. Logs are saved under $LogRoot"

Write-Host "Phone A: $PhoneA"
Write-Host "Phone B: $PhoneB"
Write-Host "ESP32: $Esp32Port"
Write-Host "Log directory: $LogRoot"
