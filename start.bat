@echo off
title ClipStream AI - Live Stream Radar & Opus-Style Clipper
echo Starting ClipStream AI Server...
cd /d "%~dp0"
node server/index.js
pause
