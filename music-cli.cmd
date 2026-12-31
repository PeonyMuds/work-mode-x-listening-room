@echo off
setlocal

rem Work Mode x Listening Room mood player service CLI wrapper.
rem Usage: music-cli start ^| stop ^| status ^| restart ^| help [--port 8080]
rem Double-clicking this file (no arguments) starts interactive mode, which stays
rem open and accepts start/stop/status/restart/help/exit until the user leaves.

set "NODE_EXE=%~dp0runtime\node\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE="

if not defined NODE_EXE for /f "delims=" %%I in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%I"

if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"

if not defined NODE_EXE (
  for /f "delims=" %%I in ('dir /b /s "%USERPROFILE%\.workbuddy\binaries\node\node.exe" 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%I"
)

if not defined NODE_EXE (
  echo Node.js was not found. Please install Node.js 18+ and add it to PATH.
  if "%~1"=="" pause
  exit /b 1
)

if not "%~1"=="" (
  "%NODE_EXE%" "%~dp0src\service.js" %*
  exit /b %errorlevel%
)

rem No arguments (double-click): enter interactive mode and stay open until the
rem user types exit / quit or closes the window.
"%NODE_EXE%" "%~dp0src\service.js" interactive
exit /b %errorlevel%
