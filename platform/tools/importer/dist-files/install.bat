@echo off
chcp 65001 >nul
rem Batch importer install (Windows): venv at %USERPROFILE%\ai-platform-importer, offline from wheels
setlocal
set "TARGET=%USERPROFILE%\ai-platform-importer"
where py >nul 2>nul && (set "PY=py -3") || (set "PY=python")
%PY% -c "import sys; sys.exit(0 if sys.version_info >= (3, 12) else 1)"
if errorlevel 1 (
  echo 需要 Python 3.12 以上，請先到 python.org 安裝（勾選 Add python.exe to PATH）
  pause
  exit /b 1
)
%PY% -m venv "%TARGET%"
if errorlevel 1 goto fail
"%TARGET%\Scripts\pip.exe" install -q --no-index --find-links "%~dp0wheels" --upgrade importer
if errorlevel 1 goto fail
echo 安裝完成：%TARGET%\Scripts\importer.exe
"%TARGET%\Scripts\importer.exe" --version
pause
exit /b 0
:fail
echo 安裝失敗
pause
exit /b 1
