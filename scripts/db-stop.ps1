param(
  [string]$PgHome = (Join-Path $env:USERPROFILE '.pgsql\pgsql'),
  [string]$DataDir = (Join-Path $PSScriptRoot '..\pgdata')
)
& (Join-Path $PgHome 'bin\pg_ctl.exe') -D $DataDir stop -m fast
