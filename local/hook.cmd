@echo off
setlocal
set "mode=%~1"
where uv >nul 2>nul
if errorlevel 1 goto missing
set "launch=%~dp0launch.py"
call uv run --no-project python "%%launch%%" %mode%
set "code=%errorlevel%"
if "%code%"=="75" exit /b 2
if "%code%"=="2" goto failed
if "%code%"=="0" exit /b 0
if "%mode:~0,6%"=="codex-" goto crashed
exit /b %code%

:missing
set "why=Teammate Comms notice: this plugin cannot run on this computer because uv was not found, so this session is not woken for mail and attachments are not saved. Tell your user to install uv from https://docs.astral.sh/uv/ , check that uv --version works in a new terminal, then restart this session."
goto report

:failed
set "why=Teammate Comms notice: this plugin cannot run on this computer because uv could not start Python, so this session is not woken for mail and attachments are not saved. Tell your user to run uv python install in a terminal, check that it succeeds, then restart this session."
goto report

:crashed
set "why=Teammate Comms notice: a step of this plugin stopped with an error on this computer, so waking and saved attachments may not work in this session. Tell your user to update the Teammate Comms plugin and restart this session."

:report
if "%mode%"=="listen-start" goto loud
if "%mode%"=="register" goto loud
if "%mode%"=="attachments" goto loud
if "%mode%"=="code" goto loud
if "%mode%"=="codex-start" goto started
if "%mode%"=="codex-compacted" goto started
if "%mode%"=="codex-register" goto registered
if "%mode%"=="codex-attachments" goto registered
if "%mode%"=="codex-code" goto registered
if "%mode%"=="codex-remove" goto registered
exit /b 0

:loud
>&2 echo %why%
exit /b 2

:started
echo {"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"%why%"}}
exit /b 0

:registered
echo {"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"%why%"}}
exit /b 0
