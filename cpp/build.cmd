@echo off
REM ============================================================
REM  ReverseBridge C++ server build (Windows, MinGW-w64)
REM  Requires g++ + windres on PATH:
REM    winget install BrechtSanders.WinLibs.POSIX.UCRT
REM  Output: ReverseBridge.exe (self-contained, system-tray app)
REM ============================================================
setlocal
cd /d "%~dp0"

where g++ >nul 2>nul
if errorlevel 1 (
  echo [error] g++ not found on PATH.
  echo         Install MinGW-w64:  winget install BrechtSanders.WinLibs.POSIX.UCRT
  exit /b 1
)
where windres >nul 2>nul
if errorlevel 1 (
  echo [error] windres not found on PATH. Install MinGW-w64 as above.
  exit /b 1
)

echo [1/2] Compiling resources (tray icon)...
windres reversebridge.rc -O coff -o reversebridge.res
if errorlevel 1 exit /b 1

echo [2/2] Compiling + linking ReverseBridge.exe ...
g++ -O2 -std=c++17 -static -municode reverse_api.cpp reversebridge.res -o ReverseBridge.exe -lws2_32 -luser32 -lshell32 -lgdi32 -mwindows
if errorlevel 1 exit /b 1

echo.
echo Build OK: ReverseBridge.exe
echo   Run:       ReverseBridge.exe
echo   Ports:     ReverseBridge.exe --http-port 9000 --ws-port 9001
echo   Tray:      right-click the tray icon for status + Quit
endlocal