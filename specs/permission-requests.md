# Answering a permission request

Status: draft
Translation: current

[中文](permission-requests.zh.md)

## Scenario

An agent is working and stops to ask: may it run `pnpm install`, edit two files,
reach `registry.npmjs.org`, or leave plan mode? The person answering needs three
things, in this order: what the agent wants to do in plain words, exactly what
that would run or touch, and the answers the agent offers. They answer where
their hands already are, and they must not answer by accident.

## Contract

- **The executing CLI owns the queue.** With `pendingInteractions` v1, the
  client requests every outstanding approval, question and plan decision on
  open and reconnect, even before the first history body arrives. With
  `pendingInteractions` v2, `session/hold-interaction` lets the client pause a
  provider auto-resolve deadline once the user starts interacting. Each wait
  has its own identity. A restarted agent can reuse a request ID without
  accepting the previous answer. Only the first valid answer can resume work.
  An exact retry can recover its receipt while the owner retains it.
  The conversation records decisions for review. Old clients and older CLIs
  retain the history response path.
- **Waiting for a person has no general timeout.** A provider can supply a
  deadline, which pauses when the user starts interacting with the question.
  Stop, withdrawal and turn completion close turn-scoped requests. Async
  questions (`delivery: "async"`) survive normal turn completion while the warm
  agent process remains live and close when that agent terminates.
- **One live surface.** A pending request is answered in the prompt that stands
  in for the composer. The conversation shows the request's place in the turn
  ("Waiting for your answer"), never a second set of answers. Once answered, the
  conversation keeps a one-line record of the choice; a withdrawn request leaves
  none.
- **The provider's words.** The heading and reason are the ones the agent sent,
  when it sent them. Otherwise the heading is a question derived from the tool
  kind. The answers are the agent's own option names and descriptions, never
  rewritten or merged, because "Yes, and don't ask again for `git` commands"
  says what the answer means.
- **Exactly what would happen.** A command shows in full, with its directory; a
  file request lists each path once; anything else shows the agent's title for
  the call. A plan decision shows the plan in the prompt when
  its message is unavailable and the owner supplies the text.
- **The suggestion.** One answer is marked as suggested: the first one-time
  refusal when the provider marks the request `defaultToNo` or leads its standard
  ACP options with a refusal, otherwise the first one-time allow. An "always" answer is never the suggestion.
- **Shape.** The composer's scale, not a dialog's: the question and why, the
  subject, and one row of answers at the end — a split button for refusing and
  one for allowing. Each shows its one-time answer (the suggestion is primary)
  and keeps the answers that change what happens from now on ("don't ask
  again", "block this host") in its menu, in the provider's words. When the
  shown answer is too long for a compact control, that family becomes a menu
  trigger ("Decline", "Allow", or "Choose an answer"). Opening it does not
  answer the request; the menu shows the family's complete original option
  names in provider order, left-aligned and wrapping within the viewport.
  A direct answer and its options chevron form one segmented control. Permission
  menus prefer opening above the trigger, with viewport collision avoidance.
- **Keyboard.** The arrows walk the answers, starting on the suggestion; Enter or
  Space activates the focused control: a direct answer submits, a family trigger
  opens its menu for selection. Escape on the prompt refuses once and never picks an "always"
  refusal; with no one-time refusal, Escape answers nothing. Enter on the prompt
  itself answers nothing, so an Enter meant for a message that the prompt just
  replaced cannot approve the request.
- **Focus.** The prompt takes focus when it appears only if nothing else holds
  it, which is where focus lands when the composer it replaced unmounts.
- **One at a time.** Several requests can be pending at once. The prompt shows
  one, says which of how many, and walks between them; answering one brings up
  the next in the same place.
- **Failure is visible.** An answer that does not reach the agent says so in the
  prompt, and the prompt stays answerable. While the workspace is connecting,
  the answers are disabled and the prompt says why.
- **A way out.** The prompt offers Stop, because the composer that holds Stop is
  hidden while a request is pending.
- Questions (AskUserQuestion forms) are answered in the same place and queue,
  with the question form rather than the option list. Switching between pending
  requests preserves each form's choices, replacement answer, notes, and current
  page within the mounted session surface. Only the displayed form is answerable.
  Accepted answers, accepted cancellation, withdrawal, or surface unmount release
  that request's local draft; transient UI remounts and refreshes preserve it
  within the session cache, and unexpected closure recovers non-secret free-text
  answers and notes into the session composer (never recovering `isSecret`
  fields). Persistence across app restart is not promised.

## Open questions

- Edit requests arrive without their diff: history drops edit `diff` content
  before storage, so the prompt can show the paths but not the change.

## Evidence

- Implementation: `packages/components/src/components/sessions/floating-permission-request.tsx`,
  `packages/components/src/lib/permission-request-presentation.ts`.
- Validation: `packages/components/tests/permission-prompt.test.tsx` and
  `packages/components/tests/e2e/composer-submission-focus.spec.ts`.
- Decision record: [permission prompt note](../.agents/notes/implemented/feature/2026-09-24-permission-prompt.md).
- [Question recovery decision](../.agents/notes/implemented/bug-fix/2026-10-13-question-request-continuity.md).
