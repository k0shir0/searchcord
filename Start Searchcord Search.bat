@echo off
setlocal DisableDelayedExpansion
set "SEARCHCORD_ROOT=%~dp0"
pushd "%SEARCHCORD_ROOT%" || exit /b 1
if not defined SEARCHCORD_DATA_DIR set "SEARCHCORD_DATA_DIR=%SEARCHCORD_ROOT%data"
set "SEARCHCORD_EXEC=%SEARCHCORD_ROOT%searchcord-search.exe"
if not exist "%SEARCHCORD_EXEC%" set "SEARCHCORD_EXEC=%SEARCHCORD_ROOT%target\release\searchcord-search.exe"
if exist "Cargo.toml" (
  set "SEARCHCORD_EXEC=%SEARCHCORD_ROOT%target\release\searchcord-search.exe"
) else if exist ".searchcord-version" (
  set "SEARCHCORD_LAUNCHER_DIR=%~dp0"
  set "SEARCHCORD_EXEC="
  for /f "delims=" %%V in ('%SystemRoot%\System32\findstr.exe /r /x "[0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*" .searchcord-version') do set "SEARCHCORD_EXEC=%~dp0app\%%V\searchcord-search.exe"
)
if not exist "%SEARCHCORD_EXEC%" (
  if exist "Cargo.toml" (
    echo Searchcord Search is missing. Run Update Searchcord.bat to build this checkout.
  ) else (
    echo Searchcord Search is missing. Use the full Windows download.
  )
  popd
  pause
  exit /b 1
)
"%SEARCHCORD_EXEC%" %*
set "SEARCHCORD_EXIT=%errorlevel%"
if errorlevel 1 (
  echo.
  echo Could not start. Check the error above and pass --data-dir with your archive directory.
)
popd
pause
exit /b %SEARCHCORD_EXIT%
