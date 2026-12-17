@echo off
:: Run this file as Administrator (Right-click -> Run as administrator)
:: Opens TCP port 5000 in Windows Defender Firewall for Intranet (Private & Domain) access.

net session >nul 2>&1
if %errorlevel% neq 0 (
    echo [Error] Administrator privileges required.
    echo Please right-click this file and select "Run as administrator".
    pause
    exit /b 1
)

echo Configuring Windows Defender Firewall for IRIEEN LMS (TCP Port 5000)...
netsh advfirewall firewall delete rule name="IRIEEN LMS Intranet (TCP 80, 5000)" >nul 2>&1
netsh advfirewall firewall delete rule name="IRIEEN LMS Intranet (TCP 5000)" >nul 2>&1
netsh advfirewall firewall add rule name="IRIEEN LMS Intranet (TCP 5000)" dir=in action=allow protocol=TCP localport=5000 profile=private,domain enable=yes

if %errorlevel% equ 0 (
    echo.
    echo [OK] Firewall rule added: IRIEEN LMS Intranet ^(TCP 5000^) for Private/Domain networks.
) else (
    echo.
    echo [Error] Failed to add firewall rule.
)
pause
