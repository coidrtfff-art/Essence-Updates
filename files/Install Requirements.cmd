@echo off
rem Installs the Windows parts Fortnite 1.7.2 needs on a fresh PC: Visual C++ (x64) and DirectX (June 2010).
rem Windows asks for permission once; everything downloads straight from Microsoft.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0LawinServer\Launcher\Setup\install-requirements.ps1"
