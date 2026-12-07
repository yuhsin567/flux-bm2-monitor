@echo off
cd /d "%~dp0"
echo Starting FLUX beamo II Monitor...
start "" http://127.0.0.1:3721
node server.mjs
pause
