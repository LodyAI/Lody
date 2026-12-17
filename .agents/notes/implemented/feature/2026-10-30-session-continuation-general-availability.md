# Session continuation controls without a beta gate

Date: 2026-10-30
Status: implemented
Translation: current

[中文](2026-10-30-session-continuation-general-availability.zh.md)

## Abstract

Automation was available to Agents through MCP while its Session controls required a separate developer beta opt-in. Supported Sessions show their continuation notes and settings without that UI gate. Automatic recovery remains a per-Session opt-in. Encrypted workspaces have local-machine controls only.

## Boundary

Electron manages local and eligible remote machine automation owners, and the web app manages eligible remote owners; both consult the shared workspace content capability before making requests. Web has no local machine, so its Session pages always use remote control, while Electron keeps a Session on its own machine on local IPC and does not fall back to remote control while that CLI is unreachable. The renderer also requires the target daemon’s `sessionAutomations` capability for local IPC or `remoteAutomationControl` for remote control; missing capabilities disable reads and controls without reporting a connection failure. The Agent's MCP server and the Host act for one principal who must be able to edit the target Session, as the remote control design describes. Removing the old renderer-only preference does not enable any Session policy or migrate persisted automation. Remote control uses the [remote control design](../architecture/2026-10-30-remote-session-automation-control.md) and follows the shared `rpc` content verdict, so encrypted workspaces have no remote automation control.

The component tests exercise normal-mode waiting, settings and cancellation. Live cross-device and encrypted delivery remain unverified.
