@echo off
setlocal
if "%DAFEIYU_ROOT%"=="" (
  echo [FAIL-CLOSED] DAFEIYU_ROOT is required and cannot fall back to a hardcoded path. 1>&2
  exit /b 1
)
if exist "%~dp0..\dsh-aurabot-qq\scripts\start-project.mjs" (
  node "%~dp0..\dsh-aurabot-qq\scripts\start-project.mjs" %*
  exit /b %ERRORLEVEL%
)
node "%DAFEIYU_ROOT%\Source-Code\Aurabot-Core\canonical\dsh-aurabot-qq\scripts\start-project.mjs" %*
exit /b %ERRORLEVEL%
