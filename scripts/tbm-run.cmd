@echo off
REM Supervisor loop for the telegram-bot-mcp daemon, started hidden by
REM tbm-launch.vbs at logon: it appends the daemon's output to data\daemon.log
REM and, when the daemon exits with an error, waits 10 s and restarts it.
setlocal
cd /d "%~dp0.."
:loop
node "dist\main.js" >> "data\daemon.log" 2>&1
REM Exit code 0 means we shut down deliberately (SIGINT/SIGTERM) - stop looping.
if "%ERRORLEVEL%"=="0" goto :eof
timeout /t 10 /nobreak >nul
goto loop
