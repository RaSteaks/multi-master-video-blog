# Cross-platform PowerShell check. All ScheduledTasks commands and the Windows
# identity are isolated. Nothing contacts the machine's Task Scheduler.
param([string]$NodePath = (Get-Command node -CommandType Application | Select-Object -First 1).Source)
$ErrorActionPreference = 'Stop'
$Root = Join-Path ([IO.Path]::GetTempPath()) ("Video Blog startup " + [Guid]::NewGuid())
$Directory = Join-Path $Root "deployment/windows"
$Program = Join-Path $Directory 'managed-startup.ps1'
$Tasks = @{}
function Get-ScheduledTask { param($TaskPath) return $Tasks.Values }
function New-ScheduledTaskPrincipal {
  param($UserId, $LogonType, $RunLevel)
  return @{ UserId = $UserId; LogonType = $LogonType; RunLevel = $RunLevel }
}
function New-ScheduledTaskAction {
  param($Execute, $Argument, $WorkingDirectory)
  return @{ Execute = $Execute; Arguments = $Argument; WorkingDirectory = $WorkingDirectory }
}
function New-ScheduledTaskTrigger {
  param([switch]$AtStartup)
  if (-not $AtStartup) { throw 'Must run at boot' }
  return @{ Enabled = $true; CimClass = @{ CimClassName = 'MSFT_TaskBootTrigger' } }
}
function New-ScheduledTaskSettingsSet {
  param($ExecutionTimeLimit, $MultipleInstances, [switch]$StartWhenAvailable, [switch]$AllowStartIfOnBatteries, [switch]$DontStopIfGoingOnBatteries)
  if ($ExecutionTimeLimit -ne [TimeSpan]::Zero -or $MultipleInstances -ne 'IgnoreNew') { throw 'Unexpected limits' }
  return @{ Enabled = $true }
}
function Register-ScheduledTask {
  param($TaskName, $TaskPath, $Action, $Trigger, $Settings, $Principal)
  if ($Tasks.ContainsKey($TaskName) -or $Principal.LogonType -ne 'S4U' -or $Principal.RunLevel -ne 'Limited') { throw 'Unexpected principal or overwrite' }
  if ($Action.Arguments -notmatch '^".+windows-boot\.cjs" (primary|worker|manager)$') { throw 'Unexpected launch arguments' }
  $Tasks[$TaskName] = @{ TaskName = $TaskName; Actions = @($Action); Triggers = @($Trigger); Settings = $Settings; Principal = $Principal }
}
function Disable-ScheduledTask { param($InputObject) $InputObject.Settings.Enabled = $false }
function Enable-ScheduledTask { param($InputObject) $InputObject.Settings.Enabled = $true }
function Test-BootAction($Target, $Action, $Expected) {
  $Status = & $Program -Target $Target -Action $Action -NodePath $NodePath | ConvertFrom-Json
  if ($Status.enabled -ne $Expected) { throw "$Target $Action returned an incorrect state." }
}
try {
  New-Item -ItemType Directory -Force -Path $Directory | Out-Null
  $Source = (Resolve-Path (Join-Path $PSScriptRoot "../deployment/windows/managed-startup.ps1")).Path
  $ErrorsFound = $null
  $Tokens = $null
  $null = [Management.Automation.Language.Parser]::ParseFile($Source, [ref]$Tokens, [ref]$ErrorsFound)
  if ($ErrorsFound.Count) { throw $ErrorsFound[0].Message }
  $Text = [IO.File]::ReadAllText($Source).Replace('[Security.Principal.WindowsIdentity]::GetCurrent()', '@{ Name = "Fixture\Manager"; User = @{ Value = "S-1-5-21-999" } }')
  [IO.File]::WriteAllText($Program, $Text)
  foreach ($Target in @('worker', 'manager', 'primary')) {
    Test-BootAction $Target 'status' $false
    Test-BootAction $Target 'enable' $true
    Test-BootAction $Target 'disable' $false
    Test-BootAction $Target 'enable' $true
  }
  if ($Tasks.Count -ne 3) { throw 'Tasks not independent' }
  $Worker = $Tasks.Values | Where-Object { $_.TaskName -like 'VideoBlog-worker-*' }
  $Worker.Actions[0].Arguments = 'unrelated'
  $Rejected = $false
  try { Test-BootAction 'worker' 'disable' $false } catch { $Rejected = $_.Exception.Message -like '*another program*' }
  if (-not $Rejected -or -not $Worker.Settings.Enabled) { throw 'Foreign task not protected' }
  Write-Output "PASS worker, manager and primary register, disable, re-enable and protect mismatched tasks"
} finally {
  if (Test-Path -LiteralPath $Root) { Remove-Item -LiteralPath $Root -Recurse -Force }
}
