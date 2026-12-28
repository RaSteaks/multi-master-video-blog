param([string]$EnvFile = (Join-Path $PSScriptRoot "worker.env"))
$ErrorActionPreference = "Stop"
$Node = (Get-Command node.exe -CommandType Application -ErrorAction Stop).Source
$Config = (Resolve-Path -LiteralPath $EnvFile).Path
$Entry = Join-Path $PSScriptRoot "apps\api\src\server.cjs"
if (-not (Test-Path -LiteralPath $Entry)) {
    $Entry = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..\..\apps\api\src\server.cjs")).Path
}
& $Node "--env-file=$Config" $Entry --video-worker
exit $LASTEXITCODE
