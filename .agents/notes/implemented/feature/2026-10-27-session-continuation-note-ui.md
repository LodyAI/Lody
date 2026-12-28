# Session continuation UI: a note, not a panel

Date: 2026-10-27
Status: implemented
Translation: current

[中文](2026-10-27-session-continuation-note-ui.zh.md)

## Abstract

Durable Session continuations appear as a single quiet note at the end of the
conversation, a compact popover for inspection, and per-Session tweaks in the session
menu. An earlier design with a right-side panel, status pills, a settings page and an
activity feed made a small trick feel like a control console. The UI never announces an
unknown delivery as success, and a continuation blocked by Stop is the only state that
escalates to a direct nudge. The desktop manages waits on its own machine over local IPC;
other machines and Web go through authorized remote control.

## Decision

- One note, not a panel. No new right-side tab, no new navigation item and no
  feature-level status vocabulary. The conversation is the surface.
- The note and tweaks are available in supported Sessions without a developer
  or beta switch. Existing Session authorization and workspace capability still apply.
- The note is the Agent's own sentence plus a countdown and one action. Inspection
  details live in a popover; check counts, program source and evidence are not
  primary UI. The popover uses the shared spacing scale and a common icon/text
  grid for its heading, description and detail rows.
- `settled`, `cancelled` and `expired` leave the note. `matched` is not "done":
  queued, running, blocked and unknown delivery each keep their own honest copy.
- A continuation blocked by Stop becomes a nudge with `恢复会话` / `取消等待`; the UI
  never clears Stop on its own. Permission, unavailable and failed states keep the
  same non-success rule.
- The behaviors are per-Session switches under the session menu, not a settings page:
  quota recovery, archive after merge, idle compaction and Auto delivery. A Host may
  disable a switch with a reason when the current Provider cannot support it. Auto
  delivery is also offered from the Info Bar, with one progress line and a sidebar
  attention mark when it stops; see the [Auto delivery note](2026-11-16-session-auto-delivery.md).
- The view model is deliberately small: phase, next check, last check, expiry,
  delivery state and block reason. Raw programs, ledger receipts, bindings and
  evidence never cross into the renderer.

## Evidence and limits

- `packages/components/src/components/sessions/session-continuation.ts` owns the
  state collapse; `session-continuation-note.tsx` and
  `session-continuation-tweaks.tsx` are the surfaces. Stories cover waiting,
  queued, blocked-by-Stop, failed, offline, unknown delivery and phone.
- Quota recovery is verified for Claude Code and Codex subscription accounts only.
  The Claude, Codex and Grok adapters advertise `rateLimits.query`; Grok recovery is
  unverified. Unknown quota waits for a later observation without dispatching. The Claude failure banner enables Session recovery rather than creating a Schedule; see the [restoration decision](2026-10-30-restore-quota-continue-shortcut.md).
- `session-continuation-target.ts` selects the owner. The desktop reaches its own machine
  through a scoped IPC bridge; every other Session, including every Web Session, uses
  workspace Machine RPC with a cloud-minted proof, and needs a machine that supports remote
  automation control. A Session on the desktop's own machine never falls back to remote
  control while its CLI is unreachable. Rejected reads show unavailable state and Session
  switches discard late results. Host responses are filtered before reaching the renderer.
  The explicit Stop restoration action uses existing collaboration control; see the
  [reliability correction](../bug-fix/2026-10-30-automation-pending-observations-and-stop.md).
- The note, tweaks and state-collapse suites pin this behavior. Visual appearance has no
  recorded verification.
- The backend contract and policy remain owned by
  [the continuation coordinator note](../architecture/2026-10-25-session-automation-coordinator.md).
