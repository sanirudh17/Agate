@echo off
title Agate — Local Bridge & Extension Relay
cd /d "%~dp0"
node src\cli.js bridge %*
pause
