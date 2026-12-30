@echo off
setlocal
cd /d "%~dp0"

if "%PORT%"=="" set PORT=8787
if "%HOST%"=="" set HOST=127.0.0.1

if defined NODE (
  "%NODE%" server.mjs
  goto :eof
)

where node >nul 2>nul
if not errorlevel 1 (
  node server.mjs
  goto :eof
)

set "BUNDLED=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if exist "%BUNDLED%" (
  "%BUNDLED%" server.mjs
  goto :eof
)

echo 没有找到 Node.js。请安装 Node.js 18+，或设置环境变量 NODE 指向 node.exe。
exit /b 1
