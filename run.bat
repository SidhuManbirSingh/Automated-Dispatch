@echo off
echo ================================================================================
echo   GUARDTECK DISPATCH CONSOLE - Docker Compose Launcher
echo ================================================================================
echo.

where docker >nul 2>nul
if %ERRORLEVEL% equ 0 (
    echo [OK] Docker detected. Starting MySQL 8, Fastify Console App, and n8n...
    docker compose up -d --build
    echo.
    echo Console URL: http://localhost:3000
    echo n8n URL:     http://localhost:5678
) else (
    echo [ERROR] Docker was not found on PATH. Install Docker Desktop first.
    pause
)
