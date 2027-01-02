# Personal host workflows

Parent package and repository instructions apply. Edit `AGENTS.md` only.

- `restoreVaultWorkspaces` restores at most four distinct workspace targets concurrently.
  Keep every reference for the same target in its original serial order and return
  results in vault-index order. Each attempt retains its own Scope and durable
  progress; parent completion joins all admitted work before releasing the vault.
  `onResult` observes each adopted result after its attempt scope drains; observer
  failure cannot undo committed work. Partial epoch keys remain explicitly marked.
  Rationale and ownership are in the
  [recovery integration note](../../../.agents/notes/implemented/feature/2026-10-30-e2ee-recovery-vault-desktop.md#restore-scheduling).

Restores report partial epoch-key recovery separately from admission and content
readiness, and retain the retryable journal until the current epoch key is installed.
The host's single-workspace `restoreRecovery` writes the same progress markers through
`recoveryRestoreProgress`. An account-pairing offer always restores through the account
identity, so a revoked identity, or an interrupted or partial replacement, restores
or resumes on its replacement. A retained ordinary offer whose identity the verified
history shows lost fails as access loss and is never restored onto.

`open-key-round.ts` is the only schedule for the background key round after an open; the
portable runtime and the desktop main process both run on it. Hosts own the slot and the
round, and a round never opens a workspace.

Remote CLI pairing requires an active non-guest personal device and the retained
verified ledger. Persist command and admission originals per installation before
network dispatch; retries reuse them and terminal retirement archives them.

Shared whole-vault replacement (`vault-replacement.ts`) owns one-step creation,
crash-resumable continuation (unlocking `state.replacing` only), unlock-free
abandonment, and persistent `methods-summary` reads across desktop, Web and mobile.
Any unreadable pin/identity or non-access-loss workspace error fails closed before
calling `finish`.

`recoveryWorkspaceStatus` is the one plan status rule for every host. A workspace is
`verified` only while the recovery device its journal names is active in the host's
stored verified ledger; a revoked one is `revoked`, and an unreadable ledger is `unknown`.
A workspace this device only restored stays `notSet`, with `restored` while the exact recovery
device that admitted it is active; an unreadable ledger drops `restored`, so hosts still remind.
Hosts read that ledger locally, so the plan adds no network round trip. Setup and restore
retry their own `Conflict` a bounded number of times (`retryDisplacedOriginal`); core keeps
one submission per call.

The requester may mark its own discovery announcement approved only when the host
reports the opened workspace joined under the exact retained request lookup ID.
Discovery writes never gate key reception.
