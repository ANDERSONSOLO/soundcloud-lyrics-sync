@echo off
setlocal
cd /d "%~dp0"

where git >nul 2>&1
if errorlevel 1 (
  echo Git is not installed or is not in PATH.
  echo Install Git for Windows, then run this file again.
  pause
  exit /b 1
)

if not exist ".git" git init
if errorlevel 1 goto :fail

git branch -M main
if errorlevel 1 goto :fail

git add .
if errorlevel 1 goto :fail

git diff --cached --quiet
if not errorlevel 1 (
  echo No new changes to commit.
) else (
  git commit -m "Initial release: v1.3.0"
  if errorlevel 1 goto :fail
)

git remote get-url origin >nul 2>&1
if errorlevel 1 (
  git remote add origin https://github.com/ANDERSONSOLO/soundcloud-lyrics-sync.git
) else (
  git remote set-url origin https://github.com/ANDERSONSOLO/soundcloud-lyrics-sync.git
)
if errorlevel 1 goto :fail

git push -u origin main
if errorlevel 1 goto :fail

echo.
echo Published successfully: https://github.com/ANDERSONSOLO/soundcloud-lyrics-sync
pause
exit /b 0

:fail
echo.
echo Publishing failed. Read the Git error above, fix it, and run this file again.
pause
exit /b 1
