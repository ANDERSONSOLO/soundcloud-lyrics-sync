@echo off
setlocal
cd /d "%~dp0overlay"

if not exist "node_modules\electron\package.json" (
  echo Installing Electron. This may take a few minutes...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo.
    echo npm install failed. Check your internet connection and try again.
    pause
    exit /b 1
  )
)

if not exist "node_modules\electron\dist\electron.exe" (
  echo Downloading Electron binary...
  call node "node_modules\electron\install.js"
  if errorlevel 1 (
    echo.
    echo Electron download failed. Check your internet connection and try again.
    pause
    exit /b 1
  )
)

call npm start
if errorlevel 1 (
  echo.
  echo Overlay exited with an error.
  pause
)
