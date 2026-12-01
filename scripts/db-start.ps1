<#
  Bật PostgreSQL cài thủ công (không dùng Docker) trên Windows.
  Mặc định: %USERPROFILE%\.pgsql\pgsql và thư mục dữ liệu backend\pgdata, cổng 5433.
  Cách chạy (PowerShell, trong thư mục backend):
      powershell -ExecutionPolicy Bypass -File scripts\db-start.ps1
      powershell -ExecutionPolicy Bypass -File scripts\db-start.ps1 -PgHome C:\pgsql -DataDir .\pgdata
#>
param(
  [string]$PgHome = (Join-Path $env:USERPROFILE '.pgsql\pgsql'),
  [string]$DataDir = (Join-Path $PSScriptRoot '..\pgdata'),
  [int]$Port = 5433
)
$bin = Join-Path $PgHome 'bin'
& "$bin\pg_isready.exe" -h localhost -p $Port | Out-Null
if ($LASTEXITCODE -eq 0) { Write-Host "PostgreSQL đã chạy sẵn ở cổng $Port." -ForegroundColor Green; exit 0 }
$log = Join-Path $DataDir 'server.log'
# Start-Process để PostgreSQL chạy nền, không giữ cửa sổ PowerShell
Start-Process -FilePath "$bin\pg_ctl.exe" -ArgumentList @('-D', "`"$DataDir`"", '-l', "`"$log`"", '-o', "`"-p $Port`"", 'start') -WindowStyle Hidden -Wait
for ($i = 0; $i -lt 30; $i++) {
  & "$bin\pg_isready.exe" -h localhost -p $Port | Out-Null
  if ($LASTEXITCODE -eq 0) { Write-Host "✅ PostgreSQL đang chạy ở cổng $Port." -ForegroundColor Green; exit 0 }
  Start-Sleep -Milliseconds 500
}
Write-Host "❌ Không bật được PostgreSQL. Xem log: $log" -ForegroundColor Red
exit 1
