@echo off
setlocal DisableDelayedExpansion
(
  "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0scraper\deploy\native\update-source.ps1"
  if errorlevel 1 (
    echo Update did not complete.
    pause
    exit /b 1
  )
  pause
  exit /b 0
)
