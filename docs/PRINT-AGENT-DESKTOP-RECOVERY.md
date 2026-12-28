# Anchor Print Agent desktop recovery shortcut

Run `tools/install-print-agent-desktop-shortcut.ps1` once on each Kitchen, Bar and Cashier PC. It copies the recovery script to `C:\ProgramData\AnchorLAN\print-agent\tools` and creates a common-desktop shortcut named **Anchor Print Agent - Start and Status**.

The shortcut locates the existing scheduled task by its action referencing `print-agent.ps1`, starts it only if stopped, checks the agent process and TCP reachability of the configured server URL (read from the task action when available; otherwise defaults to `http://AC-HALL:4100`), and displays installed Windows printer names/status. It writes a diagnostic log under `C:\ProgramData\AnchorLAN\print-agent\logs`.

It does not create or replace the scheduled task, alter DPAPI credentials, reinstall the agent, change printer configuration, or modify the Anchor server.

**Status limitation:** a running process plus reachable server port is a local health check, not proof of a recent server-side heartbeat. The output explicitly says so; authoritative heartbeat status would require a read-only server status endpoint.
