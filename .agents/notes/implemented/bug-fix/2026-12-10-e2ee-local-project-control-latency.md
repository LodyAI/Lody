# Encrypted same-machine local project control stays on local IPC

Status: implemented
Translation: current

[中文](2026-12-10-e2ee-local-project-control-latency.zh.md)

## Abstract

Encrypted workspaces force the document plane to cloud, so the Add-folder picker sent every same-computer directory browse, create and prepare-add through the encrypted Streams write lane instead of the Electron local IPC path. Same-computer `local-project/control` now uses `localProjects.control` when the host reports the target as its local machine; other machines remain on the encrypted feature lane. The daemon still binds each request to its machine and, where the operation needs one, its workspace, and no project content crosses the network. The trade-off is that same-computer writes no longer take the encrypted write lane's signed request and claim; cross-machine control still does.

## Decision

`WorkspaceTargetRouter` selects local IPC from the plane, and `RuntimeProvider` publishes `syncMode: 'cloud'` whenever content is protected, so plane-based routing cannot see the local machine. `requestLocalProjectControl` therefore also accepts the host-identified local machine (`isLocalControlMachine`) as local. The existing Electron `localProjects.control` IPC reaches the daemon's project-control dispatcher, which checks the machine and resolves or checks the workspace where the operation needs it.

Rejected alternatives:

- Keep every protected request on the encrypted lane: preserves one authorization path but leaves local navigation at an encrypted prepare/transport/verify round trip per directory step; creating a folder costs two.
- Fast-path only reads (`list-roots`/`browse-dir`): halves the picker latency but still makes New folder and Add slow.
- Send it through `machineRpc.send`: the daemon's local machine-RPC switch rejects `local-project/control` because that method is served by the dedicated project-control dispatcher.

## Limits and verification

This deliberately exempts same-computer project filesystem control from the encrypted write lane's signed ingress and claim. It relies on the local IPC boundary already used by plaintext workspaces, plus the daemon's machine and workspace checks where they apply; it is not a new remote-control grant. `local-project/control` remains a write-lane remote method for other machines. Project registration continues through the workspace CRDT writer.

The facade test covers local browse/create routing through `localProjects.control` and keeps a remote machine on the RPC client. No packaged two-device latency measurement was taken.

PR: [#4106](https://github.com/LodyAI/Lody/pull/4106).
