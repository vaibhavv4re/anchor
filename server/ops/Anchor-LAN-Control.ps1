param([ValidateSet('Menu','Status','Recover')][string]$Action='Menu',[string]$DataRoot='C:\ProgramData\AnchorLAN',[int]$PgPort=5432,[int]$HttpPort=4100)
$ErrorActionPreference='Continue'
$TaskName='AnchorLANServer'; $LogDir=Join-Path $DataRoot 'logs'
function Result([string]$n,[string]$s,[string]$d='') {
  $c=switch($s){'OK'{'Green'}'FIXED'{'Green'}'WARNING'{'Yellow'}'FAILED'{'Red'}default{'Gray'}}
  Write-Host ("{0,-23} [{1}]" -f $n,$s) -ForegroundColor $c
  if($d){Write-Host "  $d" -ForegroundColor Gray}
}
function Log([string]$m){try{if(!(Test-Path $LogDir)){New-Item -ItemType Directory -Path $LogDir -Force|Out-Null};Add-Content (Join-Path $LogDir 'anchor-control.log') ("{0} {1}" -f (Get-Date -Format o),$m)}catch{}}
function DbReady {
  $p=Join-Path $DataRoot 'pgsql\bin\pg_isready.exe'
  if(Test-Path $p){& $p -h 127.0.0.1 -p $PgPort -t 3 -q 2>$null;return ($LASTEXITCODE -eq 0)}
  return [bool](Get-NetTCPConnection -LocalPort $PgPort -State Listen -ErrorAction SilentlyContinue)
}
function Nodes {
  @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object {$_.CommandLine -match '(?i)src[\\/]+server\.mjs' -and $_.CommandLine -match '(?i)AnchorLAN|Anchor\\app'})
}
function Listeners {@(Get-NetTCPConnection -LocalPort $HttpPort -State Listen -ErrorAction SilentlyContinue)}
function HttpReady {
  $ls=Listeners; $ips=@()
  foreach($l in $ls){if($l.LocalAddress -and $l.LocalAddress -notin @('0.0.0.0','::','127.0.0.1','::1')){$ips+=$l.LocalAddress}}
  if($ls | Where-Object {$_.LocalAddress -in @('0.0.0.0','::')}){$ips+='127.0.0.1'}
  if(!$ips.Count){$ips+='127.0.0.1'}
  foreach($ip in ($ips|Select-Object -Unique)){
    try{$u='http://'+$ip+':'+$HttpPort+'/health/ready';$r=Invoke-RestMethod -Uri $u -TimeoutSec 3;return [pscustomobject]@{Ok=$true;Url=$u;Body=$r}}catch{}
  }
  return [pscustomobject]@{Ok=$false;Url='';Body=$null}
}
function Status {
  Write-Host '';Write-Host '========== ANCHOR LAN STATUS ==========' -ForegroundColor Cyan
  $db=DbReady;Result 'PostgreSQL' $(if($db){'OK'}else{'FAILED'}) "127.0.0.1:$PgPort"
  $task=Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if($task){Result 'Auto-start task' 'OK' $task.State}else{Result 'Auto-start task' 'FAILED' 'Task not registered.'}
  $ns=Nodes;Result 'Anchor Node process' $(if($ns.Count){'OK'}else{'FAILED'}) $(if($ns.Count){'PID '+(($ns|% ProcessId)-join ', ')}else{'No Anchor server process found.'})
  $ls=Listeners
  if($ls.Count){Result 'LAN port' 'OK' (($ls|%{"PID $($_.OwningProcess) on $($_.LocalAddress):$HttpPort"}|Select-Object -Unique)-join '; ')}else{Result 'LAN port' 'FAILED' "TCP $HttpPort is not listening."}
  $h=HttpReady;Result 'HTTP readiness' $(if($h.Ok){'OK'}else{'FAILED'}) $(if($h.Ok){$h.Url}else{'Health endpoint did not respond on listener address.'})
  if($h.Ok -and $h.Body.checks){Write-Host ("  Database health: "+$h.Body.checks.postgres) -ForegroundColor Gray}
  $ok=$db -and $task -and $ns.Count -gt 0 -and $ls.Count -gt 0 -and $h.Ok
  if($ok){Write-Host 'RESULT: ANCHOR LAN READY. No startup BAT needed.' -ForegroundColor Green}else{Write-Host 'RESULT: ISSUE DETECTED. Choose Recover for safe recovery.' -ForegroundColor Yellow}
  Log ("STATUS db=$db task=$([bool]$task) node=$($ns.Count) listeners=$($ls.Count) http=$($h.Ok)")
  return $ok
}
function Recover {
  $admin=([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if(!$admin){
    Result 'Recovery permission' 'WARNING' 'Administrator permission required; approve UAC.'
    $a='-NoProfile -ExecutionPolicy Bypass -File "'+$PSCommandPath+'" -Action Recover -DataRoot "'+$DataRoot+'" -PgPort '+$PgPort+' -HttpPort '+$HttpPort
    try{Start-Process powershell.exe -Verb RunAs -ArgumentList $a -Wait}catch{Result 'Recovery' 'FAILED' $_.Exception.Message}
    return
  }
  Write-Host '';Write-Host '========== SAFE RECOVERY ==========' -ForegroundColor Cyan
  if(!(DbReady)){
    $ls= @(Get-NetTCPConnection -LocalPort $PgPort -State Listen -ErrorAction SilentlyContinue)
    if($ls.Count){Result 'PostgreSQL' 'FAILED' 'Port occupied but database not ready; refusing to kill unknown process.';return}
    $ctl=Join-Path $DataRoot 'pgsql\bin\pg_ctl.exe';$data=Join-Path $DataRoot 'pgdata'
    if(!(Test-Path $ctl) -or !(Test-Path $data)){Result 'PostgreSQL' 'FAILED' 'pg_ctl or pgdata missing.';return}
    Write-Host 'Starting PostgreSQL...';Log 'Recovery: starting PostgreSQL.'
    & $ctl -D $data -l (Join-Path $LogDir 'postgres.log') -o "-p $PgPort" start
    $ready=$false;for($i=0;$i -lt 45;$i++){Start-Sleep 1;if(DbReady){$ready=$true;break}}
    if(!$ready){Result 'PostgreSQL' 'FAILED' 'Not ready after 45 seconds; inspect postgres.log.';return}
  }
  Result 'PostgreSQL' 'OK' 'Accepting connections.'
  $h=HttpReady;if($h.Ok){Result 'Anchor server' 'OK' 'Already healthy; no restart required.';return}
  $task=Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if(!$task){Result 'Anchor recovery' 'FAILED' 'AnchorLANServer task is not registered.';return}
  $ls=Listeners;$ns=Nodes
  if($ls.Count -and !$ns.Count){
    $who=@($ls|%{$p=Get-CimInstance Win32_Process -Filter "ProcessId=$($_.OwningProcess)" -ErrorAction SilentlyContinue;"PID $($_.OwningProcess): $($p.Name) $($p.CommandLine)"}) -join '; '
    Result 'Port conflict' 'FAILED' "TCP $HttpPort belongs to an unverified process. Not killing it. $who";Log 'Recovery refused unknown port owner.';return
  }
  foreach($n in $ns){Write-Host "Stopping stale Anchor Node PID $($n.ProcessId)";Stop-Process -Id $n.ProcessId -Force -ErrorAction SilentlyContinue}
  try{$t=Get-ScheduledTask -TaskName $TaskName;if($t.State -ne 'Ready'){Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue;Start-Sleep 3};Start-ScheduledTask -TaskName $TaskName}catch{Result 'Task restart' 'FAILED' $_.Exception.Message;return}
  Write-Host 'Waiting up to 60 seconds for HTTP readiness...'
  for($i=0;$i -lt 60;$i++){Start-Sleep 1;$h=HttpReady;if($h.Ok){Result 'Anchor server' 'FIXED' $h.Url;Result 'PostgreSQL' 'OK' 'Still accepting connections.';Log 'Recovery succeeded.';return}}
  Result 'Anchor server' 'FAILED' 'Not healthy after 60 seconds. Recent server errors:'
  $err=Join-Path $LogDir 'anchor-server.err.log';if(Test-Path $err){Get-Content $err -Tail 20|%{Write-Host $_ -ForegroundColor DarkYellow}}
  Log 'Recovery failed: HTTP readiness timeout.'
}
if($Action -eq 'Status'){[void](Status);exit}
if($Action -eq 'Recover'){Recover;Read-Host 'Press Enter to close';exit}
do{
  Clear-Host;[void](Status);Write-Host '';Write-Host '1. Check status again';Write-Host '2. Recover / restart Anchor if necessary';Write-Host '3. Exit'
  $choice=Read-Host 'Select'
  switch($choice){'1'{continue}'2'{Recover;Read-Host 'Press Enter to return to menu'}'3'{break}default{Write-Host 'Invalid selection';Start-Sleep 2}}
}while($choice -ne '3')
