param(
  [ValidateSet("worker", "primary", "manager")]
  [string]$Target = "worker",
  [ValidateSet("status", "enable", "disable")]
  [string]$Action = "status",
  [string]$NodePath = "node.exe"
)
$ErrorActionPreference = "Stop"
$ProjectRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$NodePath = (Get-Command -Name $NodePath -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$Entry = Join-Path $ProjectRoot "scripts\windows-boot.cjs"
$Arguments = '"' + $Entry + '" ' + $Target
# Different checkouts may legitimately run on the same machine.
$Hash = [System.Security.Cryptography.SHA256]::Create()
try {
  $Bytes = $Hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($ProjectRoot.ToLowerInvariant()))
  $Name = "VideoBlog-$Target-" + [BitConverter]::ToString($Bytes).Replace("-", "").Substring(0, 16)
} finally { $Hash.Dispose() }
$Identity = [Security.Principal.WindowsIdentity]::GetCurrent()
function Get-BlogStartupTask {
  $Task = Get-ScheduledTask -TaskPath '\' | Where-Object { $_.TaskName -eq $Name }
  if (-not $Task) { return }
  $Owner = $Task.Principal.UserId
  if ($Owner -ne $Identity.Name -and $Owner -ne $Identity.User.Value) {
    $Owner = ([Security.Principal.NTAccount]$Owner).Translate([Security.Principal.SecurityIdentifier]).Value
    if ($Owner -ne $Identity.User.Value) { throw "The startup task belongs to another account." }
  }
  if ($Task.Principal.RunLevel -ne 'Limited' -or $Task.Principal.LogonType -ne 'S4U' -or
      $Task.Actions.Count -ne 1 -or $Task.Actions[0].Execute -ne $NodePath -or
      $Task.Actions[0].Arguments -ne $Arguments -or $Task.Actions[0].WorkingDirectory -ne $ProjectRoot -or
      $Task.Triggers.Count -ne 1 -or $Task.Triggers[0].CimClass.CimClassName -ne 'MSFT_TaskBootTrigger') {
    throw "The task name belongs to another program. Check Task Scheduler."
  }
  return $Task
}
$Current = Get-BlogStartupTask
if ($Action -eq 'enable') {
  if ($Current) {
    Enable-ScheduledTask -InputObject $Current | Out-Null
  } else {
    # No account password, service token, shell or command from a browser.
    $Principal = New-ScheduledTaskPrincipal -UserId $Identity.Name -LogonType S4U -RunLevel Limited
    $Command = New-ScheduledTaskAction -Execute $NodePath -Argument $Arguments -WorkingDirectory $ProjectRoot
    $Trigger = New-ScheduledTaskTrigger -AtStartup
    $Settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName $Name -TaskPath '\' -Action $Command -Trigger $Trigger -Settings $Settings -Principal $Principal | Out-Null
  }
} elseif ($Action -eq 'disable' -and $Current) {
  Disable-ScheduledTask -InputObject $Current | Out-Null
}
if ($Action -ne 'status') { $Current = Get-BlogStartupTask }
@{ enabled = [bool]($Current -and $Current.Settings.Enabled -and $Current.Triggers[0].Enabled) } | ConvertTo-Json -Compress
