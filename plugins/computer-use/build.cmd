@echo off
setlocal
cd /d "%~dp0"
set "compiler=%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
set "options=/nologo /platform:x64 /optimize+ /codepage:65001 /r:System.Web.Extensions.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll"
if not exist dist\native mkdir dist\native || exit /b 1
"%compiler%" %options% /target:winexe /out:dist\computer-use.exe Companion.cs Desktop.cs Display.cs Flame.cs Input.cs || exit /b 1
copy /y /b dist\computer-use.exe dist\native\computer-use-v1-windows-amd64.bin >nul || exit /b 1
if /i not "%~1"=="test" exit /b 0
"%compiler%" %options% /main:Tests /out:tests.exe Companion.cs Desktop.cs Display.cs Flame.cs Input.cs Tests.cs || exit /b 1
tests.exe || exit /b 1
node --check plugin.js || exit /b 1
node --check test.mjs || exit /b 1
node --test test.mjs
