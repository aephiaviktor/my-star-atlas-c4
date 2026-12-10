# My Star Atlas C4

## Inventory collector

Run the collector on an always-on host with Node.js 24 and this repository. It reads finalized Zink PTR starbase cargo using public C4 player profile addresses. Keep its SQLite database on persistent storage.

### Linux

1. Install the runtime dependencies with `npm ci --omit=dev`.
2. Save a private configuration file at `/var/lib/msa-inventory/collector.json` and replace the sample values. Generate the access token with `node -p "require('node:crypto').randomBytes(32).toString('base64url')"`.

   ```json
   {
     "profiles": ["YOUR_PUBLIC_PLAYER_PROFILE_ADDRESS"],
     "token": "YOUR_GENERATED_ACCESS_TOKEN",
     "port": 8789,
     "databasePath": "inventory-collector.sqlite"
   }
   ```

3. Start it with `npm run inventory:collector -- /var/lib/msa-inventory/collector.json`. On Linux, run it as a service so it starts on boot and restarts after a process failure. This example assumes the `msa-inventory` service user can read the checkout and owns the private config and data directory. Adjust the Node.js and checkout paths for the host.

   ```ini
   [Unit]
   Description=My Star Atlas C4 Inventory Collector
   Wants=network-online.target
   After=network-online.target

   [Service]
   User=msa-inventory
   WorkingDirectory=/opt/my-star-atlas-c4
   ExecStart=/usr/bin/node electron/c4-inventory-collector.mjs /var/lib/msa-inventory/collector.json
   Restart=on-failure
   RestartSec=10s
   UMask=0077

   [Install]
   WantedBy=multi-user.target
   ```

   Save it as `/etc/systemd/system/msa-inventory.service` and run `sudo systemctl enable --now msa-inventory.service`.

4. Route HTTPS requests for `/inventory` through your TLS reverse proxy to `http://127.0.0.1:8789/inventory`. Preserve the request's query string and Authorization header. In the desktop app, enter that HTTPS URL and the access token under **Settings → Inventory Collector**. The app imports the saved snapshots at startup and when Inventory refreshes.

### Windows on SA-Apps

Use a separate collector checkout under `C:\Program Files\MSA C4 Inventory Collector` with its runtime dependencies installed. Keep the checkout and Node.js executable writable only by administrators. In an elevated PowerShell session, prepare the server's data directory before creating the configuration.

```powershell
$collectorRoot = Join-Path $env:ProgramFiles 'MSA C4 Inventory Collector'
$collectorData = Join-Path $env:ProgramData 'MSA C4 Inventory Collector'
$collectorConfig = Join-Path $collectorData 'collector.json'
New-Item -ItemType Directory -Force -Path $collectorData | Out-Null
icacls $collectorData /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' '*S-1-5-19:(OI)(CI)M'
if ($LASTEXITCODE -ne 0) { throw 'Could not set the Inventory collector data directory permissions.' }
```

Save the configuration shown above in `$collectorConfig` with the SA-Apps C4 profile address and a freshly generated access token. Register the task from the same elevated session after verifying the paths.

```powershell
$node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
$entry = Join-Path $collectorRoot 'electron\c4-inventory-collector.mjs'
foreach ($file in @($node, $entry, $collectorConfig)) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing file $file" }
}
$action = New-ScheduledTaskAction -Execute $node -WorkingDirectory $collectorRoot `
    -Argument ('"{0}" "{1}"' -f $entry, $collectorConfig)
$principal = New-ScheduledTaskPrincipal -UserId 'LOCALSERVICE' -LogonType ServiceAccount
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew -RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1)
$taskName = 'My Star Atlas C4 Inventory Collector'
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger (New-ScheduledTaskTrigger -AtStartup) `
    -Principal $principal -Settings $settings
Start-ScheduledTask -TaskName $taskName
```

For MSA C4 running on SA-Apps, set **Settings → Inventory Collector** to `http://127.0.0.1:8789/inventory` and enter the configured token. Verify that Inventory shows a recent collector timestamp before relying on the scheduled task. A desktop app on another computer uses the HTTPS address of a TLS proxy in front of the collector.

### Recording behavior

The collector tries at startup and within five minutes of a new UTC day. After a successful capture, it refreshes roughly hourly. Failed reads are retried every five minutes. Check the service log for failed captures and missed completed UTC days. The desktop Inventory status shows the last server snapshot and any missed days. Each UTC day uses the newest saved snapshot from either the server or desktop. An entire UTC day without a successful snapshot remains a dashed gap in the chart.
