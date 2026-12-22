@echo off
rem ---------------------------------------------------------------------------
rem local-model-bridge -- double-click entry.
rem
rem ASCII ONLY. cmd.exe decodes a .bat/.cmd file byte by byte under the current
rem code page, so a single non-ASCII character corrupts every line after it.
rem Moving "chcp 65001" earlier does NOT help: the bytes before it are already
rem read wrong. All human-facing text lives in Node (bin/control.mjs) instead.
rem ---------------------------------------------------------------------------
setlocal
cd /d "%~dp0"

set "NODE=%~dp0runtime\node\node.exe"
if not exist "%NODE%" set "NODE=node"

if "%~1"=="" goto usage
"%NODE%" "%~dp0bin\control.mjs" %*
goto done

:usage
"%NODE%" "%~dp0bin\control.mjs" help
echo.
pause

:done
endlocal
