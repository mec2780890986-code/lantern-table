@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 提灯桌 - 公网开团
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-public.ps1"
