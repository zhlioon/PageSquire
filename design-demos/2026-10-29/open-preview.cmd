@echo off
setlocal
for %%I in (node.exe) do set "PAGESQUIRE_NODE=%%~$PATH:I"
if not defined PAGESQUIRE_NODE set "PAGESQUIRE_NODE=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
if not exist "%PAGESQUIRE_NODE%" (
  start "" "%~dp0index.html"
  exit /b 0
)
"%PAGESQUIRE_NODE%" "%~dp0open-preview.mjs" %*
if errorlevel 1 pause
