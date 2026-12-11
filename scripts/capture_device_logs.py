"""Compatibility launcher for the Windows device log collector.

The PowerShell collector owns the ADB and ESP32 serial capture logic.
This entry point preserves the earlier ``py scripts/capture_device_logs.py``
command while forwarding any collector options unchanged.
"""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path


USAGE = """Capture Android phone and ESP32 logs on Windows.

Usage:
  py scripts/capture_device_logs.py
  py scripts/capture_device_logs.py -PhoneA <adb-serial> -PhoneB <adb-serial>
  py scripts/capture_device_logs.py -Esp32Port COM9 -AllPhoneLogs

Options are forwarded to scripts/debug-log-console.ps1. By default, the
collector detects the first two authorized phones, captures filtered phone
logs and ESP32 serial output, and writes under logs/debug/.
"""


def main() -> int:
    if any(arg in {"-h", "--help"} for arg in sys.argv[1:]):
        print(USAGE)
        return 0

    script = Path(__file__).with_name("debug-log-console.ps1")
    if not script.is_file():
        print(f"Log collector script not found: {script}", file=sys.stderr)
        return 2

    powershell = shutil.which("pwsh.exe") or shutil.which("powershell.exe")
    if not powershell:
        print("PowerShell was not found. Install PowerShell or Windows PowerShell.", file=sys.stderr)
        return 2

    command = [
        powershell,
        "-NoLogo",
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        str(script),
        *sys.argv[1:],
    ]
    try:
        return subprocess.run(command, check=False).returncode
    except OSError as exc:
        print(f"Could not start PowerShell log collector: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
