# desktop_workspace invariants

`CLAUDE.md` is a symlink to this file. Edit `AGENTS.md` only.
Root `AGENTS.md` and [`apps/cli-rs/AGENTS.md`](../../../../AGENTS.md) also apply.

## Window lifecycle and `ObservationGuard`

- `DesktopWindow` stores its active state, cancellation token, observations, and tracked E2EE readers inside a single `Arc<Mutex<WindowLifecycle>>` (`Open` or `Closed`).
- `ObservationGuard` holds `Arc<Mutex<WindowLifecycle>>` and must never hold `Arc<DesktopWindow>`, preventing reference cycles that would keep a closed window alive.
- On `Drop`, `ObservationGuard` cancels its token and removes its entry from `WindowLifecycle::Open.observations` only when the stored `instance_id` matches the guard's own `instance_id`, so a stale guard cannot evict a replacement observation.

## Fail-closed access authority

- `access.rs` is the sole authority for what the signed-in account may read and write in a workspace. It reads facts from the control plane for plaintext workspaces and from the verified ledger for encrypted workspaces, never from renderer payloads.
- Treat workspace identifiers in request payloads as routing input only, and deny access whenever required facts are missing, unreadable, or unverified.
- A window refreshes on a `sealingHeld` transition. Suppress repeated identical hints per window, and forget them on lock, loss, attachment changes or lag. Always forward access loss and preserve shared access invalidation.
- A structural Roost observation may name affected business ids only for a complete, contiguous event interval, including edits to surviving turns. Uncertain coverage, suppression changes and supersession require a structural refresh without ids.

- A Next history tail read must seek directly to the newest locally visible messages. It may advance an existing index by one contiguous event page in one atomic write. Bound work across batches, including subscriptions and acknowledgements. Defer full catch-up to explicit seeks or repairs and mark incomplete coverage.
- Capture changed session IDs and their Meta revision together. Coalesce repeated changes by ID, include deletions and invalidate missing intervals on snapshot replacement or eviction.

## Single `E2eeAction` enum

- Use `lody_ports::E2eeAction` as the single action enum across `lody-app-protocol` and `lody-client`.
- Keep role checks (`is_e2ee_action_allowed_for_role` in `lody-app-protocol`) and action dispatch matches exhaustive with zero `_` wildcard arms, and keep the `UiClient` subset identical to [`ui-allowed-e2ee-actions.json`](../../../lody-app-protocol/contracts/ui-allowed-e2ee-actions.json).

## Secret and token cleanup generations

- Guard global secret clearing with `E2eeRuntime::logout_gen` (`AtomicU64`, `SeqCst`): `LogoutFenceGuard::enter` increments `logout_in_progress` before bumping `logout_gen`, finish or drop bumps `logout_gen` again before decrementing `logout_in_progress`, and `clear_runtime_secrets` bumps `logout_gen` before clearing loaded rings. In-flight seed, ring, and key-round work must abort when `logout_in_progress > 0` or `logout_gen` changed.
- Guard single-workspace resets with `ws_gens` in `desktop_private.rs` (`LoadedRings::reset_workspace`) so resetting one workspace invalidates only that workspace's in-flight ring loads without disturbing other workspaces or bumping global `logout_gen`.
- Guard plaintext RPC token caching with `LodyClientRuntime::plaintext_rpc_token_gen` (`AtomicU64`, `AcqRel`/`Acquire`): `rpc.rs` caches a newly minted token only when `plaintext_rpc_token_gen` still matches the pre-mint value and the workspace remains connected (`is_workspace_connected`).

## Token expiry, RPC size bounds, and lag handling

- When parsing `desktop_content_streams_token` in `rpc.rs`, compute `expires_at_ms` from relative `expiresIn` seconds (accepted only in `1..=900`) added to local `now_ms` rather than trusting an absolute server `expiresAt`, protecting token refresh from clock skew.
- Keep `MAX_FEATURE_RESULT_BYTES` in `streams_remote_rpc.rs` at `16 * 1024 * 1024` bytes (`16 MiB`). `FeatureResponseReassembler::push_page` must reject header mismatches (`total_pages`, `total_bytes`) and reject duplicate page sequence numbers whose payload bytes differ from the previously accepted page (`ResponseOpenFailure::FrameFormat`), accepting only byte-identical duplicates.
- Never ignore `tokio::sync::broadcast::error::RecvError::Lagged(_)` on the client event bus. In `access.rs`, caches call `shared.invalidate_all()` and the window watcher runs `resync_e2ee_states_on_lag` to re-emit tracked workspace E2EE states; in `rpc.rs`, on `RecvError::Lagged(_)`, the encrypted RPC channel re-checks live workspace, E2EE unlock, and open-reader state (`is_runtime_live()`) and fails closed with `channel.kill("e2ee_rpc_closed")` whenever any check fails.
