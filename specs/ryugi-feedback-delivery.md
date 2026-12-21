# Ryugi feedback delivery

Status: draft
Translation: current

[中文](ryugi-feedback-delivery.zh.md)

## Scenario

An agent in a Lody Session opens an [Artideck](https://github.com/Innei/artideck) (formerly Ryugi) artifact:
an artboard, document, whiteboard, slide deck or verify report. The user — or a
trusted collaborator with whom the user shared the artifact — picks an option, pins
a comment or passes the result on that page. The feedback should reach the same
Session, appear in its history and be handled like any other input, whatever
provider runs the Session.

Ryugi currently delivers feedback through each harness's native route, and inside Lody
those routes either bypass Lody or never arrive:

- The Pi and DeepSeek Harness extensions start a provider turn Lody did not submit.
  Lody cannot show that turn's output, and its next prompt is rejected as busy;
  [acp-extension-pi#38](https://github.com/LodyAI/acp-extension-pi/issues/38) shows
  the rejection surfacing as an internal error that terminates the Session.
- Codex delivery needs an App Server endpoint that Lody's stdio adapter does not
  expose. Kimi, Devin and Grok have no push route at all.

## Decision

Lody acts as Ryugi's host by default for owner Lody Sessions through Ryugi's public
custom-host contract: a `hosts` configuration, the `RYUGI_HOSTS_CONFIG` override,
one delivery command per event and a receipt. The mechanism lives once in Lody core
and contains no per-provider code.

```text
Ryugi page ── event ──> ryugi-hook (host lody) ──> Lody delivery command
          ──> Session Inbox ──> ordinary ACP prompt ──> any provider
```

1. **Environment.** Each ACP agent process and Lody-provided terminal already
   receives `LODY_SESSION_ID`. For owner sessions on macOS and Linux, Lody also sets
   `RYUGI_HOSTS_CONFIG` to a file it owns under the Lody data directory. Non-owner
   sessions with local owner auth disabled do not receive this override.
2. **Host file.** That file declares a `lody` host keyed on `LODY_SESSION_ID`, whose
   command invokes `lody session inbox deliver --source artideck` bound to the local
   daemon's control Unix socket (using the Node, SEA, or Electron-embedded
   `ELECTRON_RUN_AS_NODE=1` runtime path). Lody reads the user's own Artideck/Ryugi
   configuration read-only (`~/.config/ryugi/config.json`, falling back to
   `~/.config/artideck/config.json`) and carries its other hosts over. Lody never writes
   the user's file. If the user already defines a `lody` host or another custom host
   keyed on a variable set in the session environment, Lody injects nothing, so
   Artideck never resolves two hosts.
3. **Subscription.** Artideck resolves a custom host before its built-in hosts. An
   artifact opened from the Session therefore subscribes as `lody/<sessionId>` under
   every provider. Artideck's Claude and Codex watchers stand down for a custom host, and
   its Pi and DeepSeek Harness watchers receive no events.
4. **Delivery.** The receiver command (`lody session inbox deliver`) is product-agnostic:
   it accepts any lowercase `--source` slug (defaulting to `external`), optional
   `--label` or `payload.label`, and resolves inputs strictly from CLI flags, stdin JSON,
   and `LODY_SESSION_ID` without reading third-party environment variables. It forwards
   the wake message unchanged over the local control Unix socket as queued Session input
   with an external author (`kind: "external"`). Lody does not bind a default product
   display label when the caller supplies none: unlabeled external messages render
   generically as "External message" ("外部消息"), while an explicit `--label` or
   `payload.label` renders as "From <label>". Only host-file injection (`RYUGI_HOSTS_CONFIG`)
   remains as a transitional compatibility shim until upstream natively supports Lody.
   The daemon inherits the Session's current run configuration, deduplicates
   at-least-once retries by canonical event identity, signs the queued input with
   `signMachineInput` in encrypted workspaces, and signals the Session Inbox. The input
   waits behind a running turn, never steers it, and never starts provider work outside a
   prompt Lody submits.
5. **Receipt.** Accepted input (including deduplicated retries) exits 0 with
   `{"status":"queued",…}`. A transient failure, such as an unreachable daemon,
   startup sync, unconfirmed access, or unavailable encrypted signing, exits 1 with
   `{"status":"retry","reason":…}` so Ryugi retries. An archived, deleted, stopped
   (`collaborationStopped`), unowned, or no-longer-accessible Session exits 10 with
   `{"status":"unsubscribe","reason":…}`, which unsubscribes it and ends Ryugi's
   worker.

## Guarantees

- **Trust boundary.** Users are assumed to share Ryugi artifacts only with trusted
  collaborators. Lody therefore accepts Ryugi-forwarded feedback — including
  comments left on shared Ryugi Cloud artifacts — into the target Session under the
  machine-owner edit-access check, while attributing it to Ryugi rather than the
  Lody human user.
- Ryugi feedback enters a Session only as Inbox input under normal admission. Lody's
  queue orders it against the user's own messages.
- History and queued rows mark the input as an external message by default (or as coming
  from `<label>` when the caller explicitly provides one, with optional artifact
  metadata), not as typed by the user. Editing a queued external row in the
  composer replaces its author with the editor on save, matching the
  [message queue contract](message-queue.md). Delivery acts as the machine-owner
  principal that the [automation rules](../apps/cli/src/automations/AGENTS.md)
  define for CLI commands, and rechecks edit access to the Session at delivery.
- Lody adds only the origin metadata. It adds no instruction to Ryugi's text,
  following the root rule on text sent to agents.
- Sessions without Ryugi installed behave as before. The user's Ryugi configuration
  is never modified.
- Adapters must report a busy rejection as `invalid request` (`-32600`), not as an
  internal error. That adapter fix is tracked separately and does not depend on this
  Spec.

## Limits

- The agent must have Ryugi's skills loaded. Installation is provider-specific and is
  not managed here; Pi, for example, needs the extension selected in Lody.
- A provider that runs tools in a process that does not inherit the agent environment
  falls back to Ryugi's native route.
- Ryugi's hook uses Unix sockets and ships only macOS and Linux builds, so Windows is
  out of scope.
- Ryugi's background worker for an ended Session exits when its next delivery
  receives exit code 10; Lody does not actively manage Ryugi worker processes.

## Evidence

Implemented and validated with unit, Loro history/queue, UI, and local Unix-socket
IPC tests; live end-to-end execution with an installed `ryugi-hook` binary has not
yet been run in this checkout:

- Shared contracts: `packages/shared/src/message-author.ts`
  (`ExternalMessageAuthorSchema`), `packages/shared/src/session-doc-schemas.ts`
  (`messageQueueItemSchema.author`), `packages/shared/src/session-inbox-deliver.ts`
  (`/session-inbox-deliver` schemas and exit code 10),
  `packages/shared/src/node/local-ipc.ts` (`sessionInboxDeliver`), and
  `packages/shared/tests/history-writer.test.ts`.
- Host file and environment injection: `apps/cli/src/lib/ryugi-host.ts` and
  `apps/cli/src/lib/ryugi-host.test.ts`, wired in
  `apps/cli/src/session/session.ts` (`buildShellEnv`, owner sessions only) and
  `apps/cli/src/lib/terminal-pty-service.ts` (`buildTerminalEnv`).
- Delivery command and daemon handler: `apps/cli/src/commands/session-inbox.ts`,
  `apps/cli/src/lib/session-inbox-deliver.ts`,
  `apps/cli/src/lib/session-inbox-deliver.test.ts`,
  `apps/cli/src/lib/local-session-control.ts`,
  `apps/cli/src/lib/local-control-handler.ts`, `apps/cli/src/lib/lody-fleet.ts`,
  `apps/cli/src/lib/loro/doc.ts`, `apps/cli/src/lib/message-handler.ts`,
  `apps/cli/src/lib/notifications/turn-notification-audience.ts`,
  `apps/cli/src/session/session-dispatch-watcher.ts`,
  `apps/cli/src/mcp/session-history-handler.ts`,
  and `apps/cli/src/mcp/lody-mcp-server.ts`.
- UI attribution:
  `packages/components/src/components/ai-gui/message-author-identity.tsx`,
  `packages/components/src/components/ai-gui/view.tsx`,
  `packages/components/src/components/ai-gui/index.tsx`,
  `packages/components/src/components/sessions/session-chat-interface.tsx`,
  `packages/components/src/components/sessions/message-queue/message-queue-row.tsx`,
  `packages/components/src/components/sessions/message-queue/queued-message-details.tsx`,
  `packages/components/src/components/sessions/message-queue/queued-message-edit.ts`,
  `packages/components/src/stories/MessageAuthorIdentity.stories.tsx`,
  `packages/components/tests/user-message-sender-identity.test.tsx`,
  `packages/components/tests/message-queue-row-editing.test.tsx`, and
  `locales/*.json`.
- Inspected upstream sources: Ryugi `7a3ee3c` (1.108.2: `hook/src/{hosts,cmd,subs,watch,codex}.rs`,
  `.pi/extensions/ryugi.ts`, `.dsh/index.mjs`, `docs/install.md`) and Pi adapter
  `66cc30a` (`src/connection.ts`).
