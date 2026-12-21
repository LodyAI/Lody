# Machine owner approval of shared commands

Status: draft
Translation: pending

In an end-to-end encrypted workspace, MCP server definitions live in the shared
workspace document and repository setup and cleanup scripts are stored with the
workspace. Members with write access, or the server, can change them. A machine
runs such content only after its owner has seen the exact text and approved it.

This Spec covers encrypted workspaces. Ordinary workspaces are unchanged.

## What needs approval

- A stdio MCP server: command, arguments and the names of its environment variables.
- A repository worktree setup or cleanup script: script text, and the names of its
  environment variables, together with the repository it belongs to.
- A setup script carried by a session start request.

HTTP MCP servers run nothing on the machine and need no approval.

## What is recorded

Each machine keeps, in its private Agent file, one record per approved item: the kind,
the item's ID and a SHA-256 hash of the canonical content. The hash covers everything
that decides what runs, including environment values, but values are never shown or
sent. Approval belongs to one machine and one hash. Any change to the content gives a
new hash that is not approved, and an earlier approval never carries over.

## Who may approve

Only the machine's owner, from a currently authorized device, with the same sealed
request that manages Agents. The machine checks the owner itself. Members and the
server cannot approve, and the shared document stores no approval.

The owner can list what waits (kind, ID, command, arguments, environment names, script
text, hash), approve a hash, or revoke an approval. An approval request names the hash
shown to the owner; if the content changed since, it is refused.

## What a run does

Before starting, the machine compares the hash of each stdio server it is about to
start, and each script it is about to run, with its records.

- Approved: runs as before.
- Not approved: it does not run. The session says which item was skipped and that the
  machine's owner must approve it. A session that does not depend on the item continues.
- Schedules and automations behave the same way; they never wait for approval.

A script from a session start request is treated like a repository script.

## What each client shows

- Web and desktop: a list in the machine's settings with the exact content and
  Approve and Revoke for the owner; others see that approval is pending and who owns
  the machine. A skipped item in a session links to it.
- CLI: `lody agent-config approvals` lists, `approve <hash>` and `revoke <hash>` change.
- A machine on an older version cannot be approved from a newer client; the client
  says to update Lody on that machine.

## Limits

- The record protects against members and the server, not against software running as
  the same operating system user.
- The owner approves what they read. Content that fetches other code at run time is
  approved as written.
- Items approved before this change are not migrated; every item needs one approval.

Evidence: decision recorded in the pull request; tests in
`apps/cli/tests/machine-execution-approval.test.ts`.
