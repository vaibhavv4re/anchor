param(
  [string]$ServerUrl = 'http://127.0.0.1:4100',
  [string]$DeviceId = $env:COMPUTERNAME,
  [string]$CredPath = "$env:ProgramData\AnchorLAN\print-agent\device-cred.json",
  [int]$PollMs = 1500
)

$ErrorActionPreference = 'Stop'
$ServerUrl = $ServerUrl.TrimEnd('/')
$AgentVersion = '1.1.0'

if (-not (Test-Path $CredPath)) {
  throw "Device credential file not found at '$CredPath'. Run install-print-agent-task.ps1 to provision this print agent."
}

$credObj = Get-Content -Path $CredPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($credObj.deviceId) { $DeviceId = [string]$credObj.deviceId }
$AgentId = if ($credObj.agentId) { [string]$credObj.agentId } else { $DeviceId }
if (-not $credObj.protectedSecret) {
  throw "Missing DPAPI protectedSecret in '$CredPath'."
}
$secureSecret = ConvertTo-SecureString -String ([string]$credObj.protectedSecret)
$DeviceSecret = [System.Net.NetworkCredential]::new('', $secureSecret).Password

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public class AnchorRawPrinter {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct DOCINFOW {
    [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;
    [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;
    [MarshalAs(UnmanagedType.LPWStr)] public string pDataType;
  }

  [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool OpenPrinter(string szPrinter, out IntPtr hPrinter, IntPtr pd);

  [DllImport("winspool.drv", SetLastError = true)]
  public static extern bool ClosePrinter(IntPtr hPrinter);

  [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern int StartDocPrinter(IntPtr hPrinter, int level, ref DOCINFOW di);

  [DllImport("winspool.drv", SetLastError = true)]
  public static extern bool EndDocPrinter(IntPtr hPrinter);

  [DllImport("winspool.drv", SetLastError = true)]
  public static extern bool StartPagePrinter(IntPtr hPrinter);

  [DllImport("winspool.drv", SetLastError = true)]
  public static extern bool EndPagePrinter(IntPtr hPrinter);

  [DllImport("winspool.drv", SetLastError = true)]
  public static extern bool WritePrinter(IntPtr hPrinter, byte[] pBytes, int dwCount, out int dwWritten);

  public static void SendBytes(string printerName, byte[] bytes, string docName) {
    IntPtr hPrinter;
    if (!OpenPrinter(printerName, out hPrinter, IntPtr.Zero)) {
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "OpenPrinter failed for " + printerName);
    }
    try {
      var di = new DOCINFOW { pDocName = docName, pOutputFile = null, pDataType = "RAW" };
      if (StartDocPrinter(hPrinter, 1, ref di) == 0) {
        throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "StartDocPrinter failed");
      }
      try {
        if (!StartPagePrinter(hPrinter)) {
          throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "StartPagePrinter failed");
        }
        try {
          int written;
          if (!WritePrinter(hPrinter, bytes, bytes.Length, out written) || written != bytes.Length) {
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "WritePrinter failed");
          }
        } finally {
          EndPagePrinter(hPrinter);
        }
      } finally {
        EndDocPrinter(hPrinter);
      }
    } finally {
      ClosePrinter(hPrinter);
    }
  }
}
"@

function Get-LanToken {
  $body = @{ deviceId = $DeviceId; deviceSecret = $DeviceSecret; agentVersion = $AgentVersion } | ConvertTo-Json -Compress
  $res = Invoke-RestMethod -Method Post -Uri "$ServerUrl/api/print-agents/auth" -ContentType 'application/json' -Body $body
  if ($res.device -and $res.device.agentId) {
    $script:AgentId = [string]$res.device.agentId
  }
  return $res.token
}

Write-Host "[anchor-print-agent] v$AgentVersion DeviceId=$DeviceId AgentId=$AgentId Server=$ServerUrl"
Write-Host "[anchor-print-agent] Local Windows printers installed on this PC:"
try {
  Get-Printer | Select-Object Name, PortName, DriverName | Format-Table -AutoSize
} catch {
  Write-Warning "Could not list printers via Get-Printer: $($_.Exception.Message)"
}

function Get-InstalledPrinterNames {
  try {
    return @(Get-Printer -ErrorAction Stop | Select-Object -ExpandProperty Name)
  } catch {
    return @()
  }
}

function Send-AgentHeartbeat($authHeaders) {
  try {
    $names = Get-InstalledPrinterNames
    $hbBody = @{
      agentId = $AgentId
      agentVersion = $AgentVersion
      hostname = $env:COMPUTERNAME
      printers = $names
    } | ConvertTo-Json -Compress
    Invoke-RestMethod -Method Post -Uri "$ServerUrl/api/print-agents/heartbeat" -Headers $authHeaders -ContentType 'application/json' -Body $hbBody | Out-Null
  } catch {
    Write-Warning "[anchor-print-agent] Heartbeat failed: $($_.Exception.Message)"
  }
}

function Send-JobAckWithRetry($jobId, $ackPayload) {
  $ackJson = $ackPayload | ConvertTo-Json -Compress
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    try {
      $headers = @{ Authorization = "Bearer $script:token" }
      Invoke-RestMethod -Method Post -Uri "$ServerUrl/api/print-jobs/$jobId/ack" -Headers $headers -ContentType 'application/json' -Body $ackJson | Out-Null
      return $true
    } catch {
      if ($_.Exception.Response -and $_.Exception.Response.StatusCode.value__ -eq 401) {
        try { $script:token = Get-LanToken } catch {}
      }
      if ($attempt -lt 3) { Start-Sleep -Milliseconds (400 * $attempt) }
    }
  }
  return $false
}

$script:token = $null
$backoffSeconds = 2
$maxBackoffSeconds = 30
$lastHeartbeat = [DateTime]::MinValue
Write-Host "[anchor-print-agent] Starting resilient poll loop..."

while ($true) {
  if (-not $script:token) {
    try {
      $script:token = Get-LanToken
      $backoffSeconds = 2
      Write-Host "[anchor-print-agent] Authenticated (v$AgentVersion). Listening for silent KOT/BOT/Receipt print jobs..."
    } catch {
      $statusCode = if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode.value__ } else { 0 }
      if ($statusCode -eq 426) {
        Write-Warning "[anchor-print-agent] Agent version $AgentVersion is unsupported by server; upgrade required. Retrying in ${backoffSeconds}s..."
      } else {
        Write-Warning "[anchor-print-agent] Server unavailable at boot/reconnect ($($_.Exception.Message)). Retrying in ${backoffSeconds}s..."
      }
      Start-Sleep -Seconds $backoffSeconds
      $backoffSeconds = [Math]::Min($maxBackoffSeconds, $backoffSeconds * 2)
      continue
    }
  }
  try {
    $headers = @{ Authorization = "Bearer $script:token" }
    if (((Get-Date) - $lastHeartbeat).TotalSeconds -ge 15) {
      Send-AgentHeartbeat $headers
      $lastHeartbeat = Get-Date
    }
    $encodedAgent = [Uri]::EscapeDataString($AgentId)
    $resp = Invoke-RestMethod -Method Get -Uri "$ServerUrl/api/print-jobs/pending?agentId=$encodedAgent" -Headers $headers
    foreach ($job in ($resp.jobs | Where-Object { $_ -ne $null })) {
      Write-Host "[anchor-print-agent] Printing $($job.document_type) ($($job.id)) -> $($job.target)"
      try {
        $bytes = [Convert]::FromBase64String($job.escpos_base64)
        [AnchorRawPrinter]::SendBytes($job.target, $bytes, "Anchor-$($job.document_type)-$($job.id)")
        $acked = Send-JobAckWithRetry $job.id @{ status = 'SPOOLER_ACCEPTED' }
        if ($acked) {
          Write-Host "[anchor-print-agent] SPOOLER_ACCEPTED $($job.id)"
        } else {
          Write-Warning "[anchor-print-agent] Spooled $($job.id) but ack failed after 3 retries"
        }
      } catch {
        $errMsg = $_.Exception.Message
        Write-Warning "[anchor-print-agent] FAILED $($job.id): $errMsg"
        Send-JobAckWithRetry $job.id @{ status = 'FAILED'; error = $errMsg } | Out-Null
      }
    }
  } catch {
    if ($_.Exception.Response -and $_.Exception.Response.StatusCode.value__ -eq 401) {
      Write-Warning "[anchor-print-agent] Session expired; re-authenticating..."
      try { $script:token = Get-LanToken } catch { Start-Sleep -Seconds 3 }
    } else {
      Write-Warning "[anchor-print-agent] Poll error: $($_.Exception.Message)"
    }
  }
  Start-Sleep -Milliseconds $PollMs
}
