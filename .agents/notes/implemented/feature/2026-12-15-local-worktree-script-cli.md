# Editing worktree scripts through local project control

Status: implemented
Translation: current

PR: [#4460](https://github.com/LodyAI/Lody/pull/4460)

[中文](2026-12-15-local-worktree-script-cli.zh.md)

## Abstract

Reusing a cleanup hook across registered projects previously required opening each
project in Settings. `lody project worktree` lets a shell loop apply one file to
explicit projects through the local daemon. A script belongs to one local project
on one machine, even when multiple workspaces register that project.

## Decision

The daemon checks the machine, workspace runtime and registered root before serving
the existing per-phase control requests. Direct file writes would skip these checks.
The CLI reads the phase and replaces only the selected shell in that snapshot.
Concurrent edits to the same phase can overwrite one another because the protocol
replaces the whole phase without a revision check.

The GitHub catalog has a CLI-token read operation. The Settings mutations in
`packages/cloud-api/src/index.ts` have no corresponding CLI-token write contract.
A workspace default in synced state would also turn shared text into an execution
input for local projects. That would require explicit inheritance, opt-out and
[machine owner approval](../../../../specs/machine-owner-execution-approval.md)
rules. Local configuration grants no approval for shared scripts.

## Verification

[Command tests](../../../../apps/cli/src/commands/project.test.ts) exercise the command
parser and real configuration store with a simulated daemon transport. They cover
ambiguous registrations and preservation of the other shell and phase. A Linux daemon
check applied the same cleanup file to two projects. Clearing Bash on one preserved
its PowerShell script and the second project’s Bash script. Concurrent writers and
remote execution remain unverified.
