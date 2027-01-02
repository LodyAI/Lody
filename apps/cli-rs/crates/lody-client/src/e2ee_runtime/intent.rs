//! Member-signed `ExecutionIntentV2` records for encrypted workspaces.
//!
//! The host computes every content digest from the data it is about to persist or send;
//! callers never supply a digest or reach the device signing seed. Three closed uses:
//! - a member turn (`entry.e2eeIntent` / queued `mq[].e2eeIntent`, kind `MemberMessage`)
//!   bound to `(session, turn id, canonical input)` via `lody_core::turn_execution_content`;
//! - a permission answer (`outcome.e2eeIntent`, kind `PermissionResponse`) bound to
//!   `(session, request id, canonical prompt + outcome)` via `lody_core::permission_response_content`;
//! - an encrypted write RPC (`params.e2eeIntent`, kind `MemberMessage`) bound to
//!   `(target, request id, {v, method, params})`, which the Rust machine gateway verifies.
//!
//! The module also owns the crash-safe, per-`(serverId, accountId)` Roost writer seed
//! persisted inside the client's scoped data directory.

use super::LoroE2eeRuntimeEngine;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_core::e2ee::rpc_secret::{E2eeFeatureTarget, E2eeRpcLane};
use lody_core::{
    ExecutionIntentSubject, IntentKind, canonical_intent_digest, e2ee_feature_target,
    e2ee_rpc_policy,
};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

/// Internal engine method: sign a member turn. Never routed from product RPC names,
/// which must start with `e2ee` and be S5-listed to reach the engine.
pub(crate) const SIGN_MEMBER_TURN: &str = "lodyInternal/signMemberTurn";
/// Internal engine method: sign a permission answer.
pub(crate) const SIGN_PERMISSION_RESPONSE: &str = "lodyInternal/signPermissionResponse";
/// Internal engine method: this installation's public Roost owner ID (base64, 32 bytes).
pub(crate) const ROOST_WRITER_OWNER: &str = "lodyInternal/roostWriterOwner";

const LEGACY_ROOST_WRITER_SEED_FILE: &str = "roost_writer_seed.bin";
const ROOST_WRITER_SEED_PREFIX: &str = "roost_writer_seed.";
const ANONYMOUS_ACCOUNT_SCOPE: &str = "anonymous";
const MAX_SEED_CREATE_ATTEMPTS: usize = 4;

fn invalid(msg: &str) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, msg.to_string())
}

fn required<'a>(params: &'a Value, key: &str) -> PortResult<&'a str> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid(&format!("invalid_params: {key} is required")))
}

/// Canonical bytes of what a member chose for a turn (`turnExecutionContent`).
/// Delegates directly to `lody_core::turn_execution_content` as single source of truth.
pub(crate) fn turn_execution_content(input_config: &Value) -> PortResult<String> {
    lody_core::turn_execution_content(input_config, None, None)
}

/// Canonical prompt binding of a pending `tool_call` or standalone `permission_request` item.
/// Delegates directly to `lody_core::permission_prompt_binding`.
pub(crate) fn permission_prompt_binding(item: &Value) -> PortResult<Value> {
    lody_core::permission_prompt_binding(item)
}

/// Canonical content signed for a permission answer (`permissionResponseContent`).
/// Delegates directly to `lody_core::permission_response_content`.
pub(crate) fn permission_response_content(outcome: &Value, prompt: &Value) -> PortResult<String> {
    lody_core::permission_response_content(outcome, prompt)
}

/// Computes the per-`(serverId, accountId)` Roost writer seed filename:
/// `roost_writer_seed.<sha256_hex_32("v1\0{server_id}\0{account_id}")>.bin`.
pub(crate) fn scoped_roost_writer_seed_filename(server_id: &str, account_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"v1\0");
    hasher.update(server_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(account_id.as_bytes());
    let digest_hex = hex::encode(hasher.finalize());
    let prefix = digest_hex.get(..32).unwrap_or(&digest_hex);
    format!("{ROOST_WRITER_SEED_PREFIX}{prefix}.bin")
}

fn sha256(content: &str) -> [u8; 32] {
    Sha256::digest(content.as_bytes()).into()
}

/// RAII guard that removes only its own unique temporary seed file on drop.
struct TempFileGuard {
    path: PathBuf,
    active: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, active: true }
    }

    fn cleanup_now(mut self) {
        self.active = false;
        drop(std::fs::remove_file(&self.path));
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.active {
            drop(std::fs::remove_file(&self.path));
        }
    }
}

/// RAII logout fence preventing any concurrent `ROOST_WRITER_OWNER` (whether started before
/// logout or mid-logout) from recreating a deleted writer seed or restoring `last_bound_account_id`.
///
/// Uses `SeqCst` ordering on both atomics so ARM64/weak-memory targets observe a strict total order:
/// - `enter`: increments `logout_in_progress` BEFORE bumping `logout_gen`.
/// - `Drop` / `finish_under_seed_lock`: bumps `logout_gen` a second time BEFORE decrementing
///   `logout_in_progress`, so cancelled futures cannot wedge `logout_in_progress > 0` and normal
///   completion under `seed_lock` closes the entire Step 1–4 TOCTOU window.
pub(super) struct LogoutFenceGuard<'a> {
    engine: &'a LoroE2eeRuntimeEngine,
}

impl<'a> LogoutFenceGuard<'a> {
    pub(super) fn enter(engine: &'a LoroE2eeRuntimeEngine) -> Self {
        engine.logout_in_progress.fetch_add(1, Ordering::SeqCst);
        engine.logout_gen.fetch_add(1, Ordering::SeqCst);
        engine.private_rings.lock().clear();
        engine.unsealed_deks.write().clear();
        Self { engine }
    }

    pub(super) fn finish_under_seed_lock(self) {
        drop(self);
    }
}

impl Drop for LogoutFenceGuard<'_> {
    fn drop(&mut self) {
        self.engine.logout_gen.fetch_add(1, Ordering::SeqCst);
        self.engine
            .logout_in_progress
            .fetch_sub(1, Ordering::SeqCst);
    }
}

/// What an intent binds besides the workspace, genesis and verified ledger tip.
pub(crate) struct IntentBinding<'a> {
    pub kind: IntentKind,
    pub target_machine_id: &'a str,
    pub scope: &'a str,
    pub message_id: &'a str,
    pub content_digest: [u8; 32],
}

impl LoroE2eeRuntimeEngine {
    /// Signs `binding` with this device's ledger signing key at the verified ledger tip
    /// and returns the canonical 227-character base64url record.
    pub(crate) async fn sign_execution_intent(
        &self,
        ws: &WorkspaceId,
        binding: IntentBinding<'_>,
    ) -> PortResult<String> {
        let custody = self.unseal_workspace_custody(ws).await?;
        let needs_account_bind = self.last_bound_account_id.read().is_none();
        if needs_account_bind {
            self.refresh_bound_account_id();
        }
        let genesis =
            lody_core::GenesisHash::parse_lowercase_hex(&custody.genesis_hash)?.into_bytes();
        let (head, length) = custody.checkpoint.ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "e2ee_intent_ledger_unverified: no verified ledger tip to sign against",
            )
        })?;
        let subject = ExecutionIntentSubject {
            kind: binding.kind,
            genesis,
            workspace_id: ws.0.clone(),
            target_machine_id: binding.target_machine_id.to_string(),
            scope: binding.scope.to_string(),
            message_id: binding.message_id.to_string(),
            content_digest: binding.content_digest,
            ledger_position: length.saturating_sub(1),
            ledger_head: head,
        };
        let seed = custody.signature_seed();
        subject
            .sign_record_with_device_seed(&seed, custody.device_id, &ProtocolProfile::LODY_V1)?
            .encode_base64url()
    }

    /// Signs an encrypted write-lane RPC exactly as the machine gateway re-derives it:
    /// `{v: 1, method, params}` without `e2eeIntent`/`e2ee_intent`, scoped to the policy
    /// target and bound to the encrypted request id. Read-lane methods carry no intent.
    pub(crate) async fn sign_rpc_intent(
        &self,
        ws: &WorkspaceId,
        target_machine_id: &str,
        request_id: &str,
        method: &str,
        params: &Value,
    ) -> PortResult<Option<String>> {
        if e2ee_rpc_policy(method).is_none_or(|p| p.lane != E2eeRpcLane::Write) {
            return Ok(None);
        }
        let mut signed_params = params.clone();
        if let Some(map) = signed_params.as_object_mut() {
            map.remove("e2eeIntent");
            map.remove("e2ee_intent");
        }
        let scope = match e2ee_feature_target(method, &signed_params) {
            E2eeFeatureTarget::Session { session_id }
            | E2eeFeatureTarget::SessionRead { session_id } => session_id,
            E2eeFeatureTarget::Project { local_project_id } => local_project_id,
            E2eeFeatureTarget::Machine => target_machine_id.to_string(),
        };
        let content_digest =
            canonical_intent_digest(&json!({ "v": 1, "method": method, "params": signed_params }))?;
        self.sign_execution_intent(
            ws,
            IntentBinding {
                kind: IntentKind::MemberMessage,
                target_machine_id,
                scope: &scope,
                message_id: request_id,
                content_digest,
            },
        )
        .await
        .map(Some)
    }

    /// Handles the closed internal signing methods; `None` for every other method.
    pub(super) async fn handle_internal_intent(
        &self,
        method: &str,
        params: &Value,
    ) -> Option<PortResult<Value>> {
        let reply = match method {
            SIGN_MEMBER_TURN => self.internal_sign_turn(params).await,
            SIGN_PERMISSION_RESPONSE => self.internal_sign_permission(params).await,
            ROOST_WRITER_OWNER => self
                .roost_writer_owner_b64()
                .await
                .map(|owner| json!({ "ownerB64": owner })),
            _ => return None,
        };
        Some(reply)
    }

    fn encrypted_workspace(&self, params: &Value) -> PortResult<WorkspaceId> {
        let ws = WorkspaceId(required(params, "workspaceId")?.to_string());
        match self.pins.get(&ws) {
            Some(WorkspaceSecurityMode::Encrypted { .. }) => Ok(ws),
            _ => Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_intent_requires_encrypted_workspace",
            )),
        }
    }

    async fn internal_sign_turn(&self, params: &Value) -> PortResult<Value> {
        let ws = self.encrypted_workspace(params)?;
        let input_config = params
            .get("inputConfig")
            .unwrap_or(&serde_json::Value::Null);
        if !lody_core::is_member_signable_input(input_config) {
            return Err(invalid("e2ee_member_input_unsignable"));
        }
        let content = lody_core::turn_execution_content(input_config, None, None)?;
        let intent = self
            .sign_execution_intent(
                &ws,
                IntentBinding {
                    kind: IntentKind::MemberMessage,
                    target_machine_id: required(params, "targetMachineId")?,
                    scope: required(params, "sessionId")?,
                    message_id: required(params, "messageId")?,
                    content_digest: sha256(&content),
                },
            )
            .await?;
        Ok(json!({ "e2eeIntent": intent }))
    }

    async fn internal_sign_permission(&self, params: &Value) -> PortResult<Value> {
        let ws = self.encrypted_workspace(params)?;
        let prompt =
            permission_prompt_binding(params.get("item").unwrap_or(&serde_json::Value::Null))?;
        let content = permission_response_content(
            params.get("outcome").unwrap_or(&serde_json::Value::Null),
            &prompt,
        )?;
        let intent = self
            .sign_execution_intent(
                &ws,
                IntentBinding {
                    kind: IntentKind::PermissionResponse,
                    target_machine_id: required(params, "targetMachineId")?,
                    scope: required(params, "sessionId")?,
                    message_id: required(params, "requestId")?,
                    content_digest: sha256(&content),
                },
            )
            .await?;
        Ok(json!({ "e2eeIntent": intent }))
    }

    fn seed_data_dir(&self) -> Option<PathBuf> {
        self.scoped_dir()
            .or_else(|| self.legacy_ts_data_dir.read().clone())
    }

    fn all_seed_data_dirs(&self) -> Vec<PathBuf> {
        let mut dirs = Vec::new();
        if let Some(scoped) = self.scoped_dir() {
            dirs.push(scoped);
        }
        if let Some(legacy) = self.legacy_ts_data_dir.read().clone()
            && !dirs.contains(&legacy)
        {
            dirs.push(legacy);
        }
        dirs
    }

    /// Best-effort non-blocking cache of the locally known account ID so a cold-started session
    /// that unlocks or signs without invoking `ROOST_WRITER_OWNER` still knows which scoped
    /// writer seed to delete if the host clears auth tokens before `e2ee.lock(logout)`.
    /// Strictly synchronous: never triggers network I/O or JWT exchange on offline-capable paths.
    pub(super) fn refresh_bound_account_id(&self) {
        if let Some(uid) = self.control_backend().auth_and_access().cached_user_id() {
            let trimmed = uid.0.trim();
            if !trimmed.is_empty() {
                *self.last_bound_account_id.write() = Some(trimmed.to_string());
            }
        }
    }

    async fn is_authenticated_remote_context(&self) -> bool {
        let backend = self.control_backend();
        if backend.auth_and_access().has_local_auth_credential() == Some(true) {
            return true;
        }
        let server_id = &backend.profile().server_id;
        match self.host_bridge.current_auth_token(server_id).await {
            Ok(Some(token)) if !token.trim().is_empty() => return true,
            Err(_) => return true,
            Ok(_) => {}
        }
        let profile = backend.profile();
        profile.discovery.streams_sync_url.is_some()
            || self.cloud_rpc().is_some()
            || self.blind_backend.is_some()
            || self.blind_backend_factory().is_some()
    }

    async fn resolve_seed_account_scope(&self) -> PortResult<String> {
        let backend = self.control_backend();
        match backend.auth_and_access().current_user_id().await {
            Ok(Some(uid)) => {
                let trimmed = uid.0.trim();
                if !trimmed.is_empty() {
                    return Ok(trimmed.to_string());
                }
            }
            Err(err) => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    format!("roost_writer_seed_unavailable: {err}"),
                ));
            }
            Ok(None) => {}
        }
        if self.is_authenticated_remote_context().await {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "roost_writer_seed_unavailable: authenticated remote context missing account_id",
            ));
        }
        Ok(ANONYMOUS_ACCOUNT_SCOPE.to_string())
    }

    /// The public Roost owner ID of this `(serverId, accountId)`.
    ///
    /// The scoped file still stores the 32-byte value that wire v1 used as an Ed25519 seed, and
    /// the owner stays its public key, so turns written before wire v2 keep their owner. The
    /// stored value itself must never be used as an owner: every frame publishes its owner.
    /// The file is created atomically on first use under the async `seed_lock` fence.
    /// Account resolution runs strictly OUTSIDE `seed_lock` and is fenced against both
    /// `logout_in_progress` and `logout_gen` (`SeqCst`) so a slow/hung network lookup or a call
    /// entering mid-logout never blocks logout, recreates a deleted seed, or re-populates
    /// `last_bound_account_id`.
    async fn roost_writer_owner_b64(&self) -> PortResult<String> {
        let dir = self.seed_data_dir().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "roost_writer_seed_unavailable: client data dir is not bound",
            )
        })?;
        let captured_gen = self.logout_gen.load(Ordering::SeqCst);
        if self.logout_in_progress.load(Ordering::SeqCst) > 0 {
            return Err(PortError::with_code(
                lody_ports::ErrorCode::E2eeWorkspaceLocked,
                "e2ee_workspace_locked",
            ));
        }
        let account_id = self.resolve_seed_account_scope().await?;
        let _guard = self.seed_lock.lock().await;
        if self.logout_in_progress.load(Ordering::SeqCst) > 0
            || self.logout_gen.load(Ordering::SeqCst) != captured_gen
        {
            return Err(PortError::with_code(
                lody_ports::ErrorCode::E2eeWorkspaceLocked,
                "e2ee_workspace_locked",
            ));
        }
        *self.last_bound_account_id.write() = Some(account_id.clone());
        let backend = self.control_backend();
        let server_id = backend.profile().server_id.as_str();
        let filename = scoped_roost_writer_seed_filename(server_id, &account_id);
        load_or_create_seed(&dir.join(filename))
            .map(|seed| STANDARD.encode(crate::rpc::legacy_roost_owner(&seed)))
    }

    /// Removes candidate per-`(serverId, accountId)` Roost writer seed files, legacy
    /// `roost_writer_seed.bin`, and any `roost_writer_seed*.tmp` files while the caller
    /// holds `self.seed_lock`. Strictly non-blocking (uses only local/cached identity, never
    /// network I/O), ignores `NotFound`, sweeps all configured data dirs without short-circuiting,
    /// surfaces the first real I/O error, and retains failed account IDs (plus
    /// `last_bound_account_id`) on `Err` so subsequent retries converge deterministically.
    pub(super) fn delete_roost_writer_seeds_under_lock(
        &self,
        payload_account_id: Option<&str>,
    ) -> PortResult<()> {
        let mut candidate_accounts = BTreeSet::new();
        let backend = self.control_backend();
        if let Some(uid) = backend.auth_and_access().cached_user_id() {
            let trimmed = uid.0.trim();
            if !trimmed.is_empty() {
                candidate_accounts.insert(trimmed.to_string());
            }
        }
        if let Some(cached) = self.last_bound_account_id.read().clone() {
            let trimmed = cached.trim();
            if !trimmed.is_empty() {
                candidate_accounts.insert(trimmed.to_string());
            }
        }
        for pending in self.pending_seed_delete_accounts.read().iter() {
            let trimmed = pending.trim();
            if !trimmed.is_empty() {
                candidate_accounts.insert(trimmed.to_string());
            }
        }
        if let Some(raw) = payload_account_id {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                candidate_accounts.insert(trimmed.to_string());
            }
        }

        let dirs = self.all_seed_data_dirs();
        let server_id = backend.profile().server_id.as_str();
        let mut first_err: Option<PortError> = None;
        let mut failed_accounts: BTreeSet<String> = BTreeSet::new();
        for dir in &dirs {
            remove_scoped_seed_files_in_dir(
                dir,
                server_id,
                &candidate_accounts,
                &mut first_err,
                &mut failed_accounts,
            );
        }
        match first_err {
            None => {
                *self.last_bound_account_id.write() = None;
                self.pending_seed_delete_accounts.write().clear();
                Ok(())
            }
            Some(err) => {
                // Retain every failed account (and keep `last_bound_account_id`) so a retry
                // after tokens have been cleared still deletes every remaining seed file.
                let mut pending = self.pending_seed_delete_accounts.write();
                pending.clear();
                pending.extend(failed_accounts);
                Err(err)
            }
        }
    }

    /// Removes the bound account's Ed25519 Roost writer seed and any stale temp files
    /// under `self.seed_lock`. Ignores `NotFound`.
    pub async fn delete_roost_writer_seed(&self) -> PortResult<()> {
        let logout_fence = LogoutFenceGuard::enter(self);
        let _guard = self.seed_lock.lock().await;
        let res = self.delete_roost_writer_seeds_under_lock(None);
        logout_fence.finish_under_seed_lock();
        drop(_guard);
        res
    }
}

fn record_first_err(first_err: &mut Option<PortError>, err: PortError) {
    if first_err.is_none() {
        *first_err = Some(err);
    }
}

fn remove_file_ignoring_not_found(path: &Path) -> PortResult<()> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("roost_writer_seed_io: {err}"),
        )),
    }
}

fn remove_scoped_seed_files_in_dir(
    dir: &Path,
    server_id: &str,
    candidate_accounts: &BTreeSet<String>,
    first_err: &mut Option<PortError>,
    failed_accounts: &mut BTreeSet<String>,
) {
    for account_id in candidate_accounts {
        let filename = scoped_roost_writer_seed_filename(server_id, account_id);
        if let Err(err) = remove_file_ignoring_not_found(&dir.join(filename)) {
            failed_accounts.insert(account_id.clone());
            record_first_err(first_err, err);
        }
    }
    if let Err(err) = remove_file_ignoring_not_found(&dir.join(LEGACY_ROOST_WRITER_SEED_FILE)) {
        record_first_err(first_err, err);
    }
    let entries = match std::fs::read_dir(dir) {
        Ok(rd) => rd,
        // Preserve any earlier `first_err`; do not short-circuit it away on NotFound.
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return,
        Err(err) => {
            record_first_err(
                first_err,
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("roost_writer_seed_io: {err}"),
                ),
            );
            return;
        }
    };
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(err) => {
                record_first_err(
                    first_err,
                    PortError::new(
                        PortErrorKind::Unavailable,
                        format!("roost_writer_seed_io: {err}"),
                    ),
                );
                continue;
            }
        };
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.starts_with("roost_writer_seed")
            && name_str.ends_with(".tmp")
            && let Err(err) = remove_file_ignoring_not_found(&entry.path())
        {
            record_first_err(first_err, err);
        }
    }
}

// Android's app sandbox denies hard links even within the app's private directory.
// Preserve atomic, first-writer-wins publication without replacing a concurrent seed.
#[cfg(target_os = "android")]
fn publish_seed(tmp: &Path, path: &Path) -> std::io::Result<()> {
    use rustix::fs::{CWD, RenameFlags, renameat_with};
    renameat_with(CWD, tmp, CWD, path, RenameFlags::NOREPLACE).map_err(Into::into)
}

#[cfg(not(target_os = "android"))]
fn publish_seed(tmp: &Path, path: &Path) -> std::io::Result<()> {
    std::fs::hard_link(tmp, path)
}

fn load_or_create_seed(path: &Path) -> PortResult<[u8; 32]> {
    let io_err = |err: std::io::Error| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("roost_writer_seed_io: {err}"),
        )
    };
    for _attempt in 0..MAX_SEED_CREATE_ATTEMPTS {
        // Only an absent file means "first use"; any other read failure surfaces.
        let existing = match std::fs::read(path) {
            Ok(bytes) => Some(bytes),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(err) => return Err(io_err(err)),
        };
        if let Some(bytes) = existing {
            return bytes
                .try_into()
                .map_err(|_| PortError::new(PortErrorKind::Internal, "roost_writer_seed_corrupt"));
        }
        if let Some(parent) = path.parent() {
            let mut builder = std::fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt as _;
                builder.mode(0o700);
            }
            builder.create(parent).map_err(io_err)?;
        }

        let seed = crate::util::random_bytes::<32>()?;
        let rand_hex = hex::encode(crate::util::random_bytes::<8>()?);
        let base_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(LEGACY_ROOST_WRITER_SEED_FILE);
        let tmp = path.with_file_name(format!("{base_name}.{}.{rand_hex}.tmp", std::process::id()));

        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        // Construct guard BEFORE opening `file` so `file` is guaranteed closed before
        // `TempFileGuard::drop` unlinks `tmp` on any write/sync error (Windows-safe).
        let guard = TempFileGuard::new(tmp.clone());
        {
            let mut file = options.open(&tmp).map_err(io_err)?;
            std::io::Write::write_all(&mut file, &seed).map_err(io_err)?;
            file.sync_all().map_err(io_err)?;
        }

        match publish_seed(&tmp, path) {
            Ok(()) => {
                #[cfg(unix)]
                if let Some(parent) = path.parent()
                    && let Ok(dir_file) = std::fs::File::open(parent)
                {
                    drop(dir_file.sync_all());
                }
                guard.cleanup_now();
                return Ok(seed);
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                guard.cleanup_now();
                continue;
            }
            Err(err) => {
                guard.cleanup_now();
                return Err(io_err(err));
            }
        }
    }
    Err(PortError::new(
        PortErrorKind::Unavailable,
        "roost_writer_seed_race_exhausted",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_core::ExecutionIntentV2;
    use loro_e2ee::loro_e2ee_core::pq_sig::derive_device_p384_key;

    // The machine re-derives the digest from what it stores; a member input signed over a
    // prompt-only config must equal the same input once its single text block is explicit.
    #[test]
    fn turn_content_is_stable_across_prompt_only_and_explicit_blocks() {
        let base = json!({ "prompt": "hi", "cliType": "custom", "agentType": "x",
                           "mcpServerIds": [], "resume": "acp-1" });
        let explicit = json!({ "prompt": "hi", "cliType": "custom", "agentType": "x",
                               "inputBlocks": [{ "type": "text", "text": "hi" }] });
        assert_eq!(
            turn_execution_content(&base).unwrap(),
            turn_execution_content(&explicit).unwrap()
        );
        let cleared = json!({ "prompt": "hi", "cliType": "custom", "agentType": "x",
                              "agentRoleId": null });
        assert_ne!(
            turn_execution_content(&cleared).unwrap(),
            turn_execution_content(&explicit).unwrap(),
            "an explicit Role clear is part of what the member chose"
        );
    }

    #[test]
    fn signed_rpc_intent_verifies_against_the_device_key() {
        let seed = [9u8; 32];
        let subject = ExecutionIntentSubject {
            kind: IntentKind::PermissionResponse,
            genesis: [1; 32],
            workspace_id: "ws".into(),
            target_machine_id: "m".into(),
            scope: "s".into(),
            message_id: "perm-req-1".into(),
            content_digest: sha256(
                &permission_response_content(
                    &json!({ "outcome": "selected", "optionId": "allow", "e2eeIntent": "x" }),
                    &json!({ "toolCallId": "t", "options": [] }),
                )
                .unwrap(),
            ),
            ledger_position: 3,
            ledger_head: [2; 32],
        };
        let encoded = subject
            .sign_record_with_device_seed(&seed, [7; 32], &ProtocolProfile::LODY_V1)
            .unwrap()
            .encode_base64url()
            .unwrap();
        let record = ExecutionIntentV2::decode_base64url(&encoded).unwrap();
        let key = derive_device_p384_key(&seed, &ProtocolProfile::LODY_V1);
        record.verify(key.public_key(), &subject).unwrap();
    }

    #[test]
    fn roost_writer_seed_is_stable_and_crash_safe_under_concurrency() {
        let dir = std::env::temp_dir().join(format!(
            "lody-roost-seed-{}",
            hex::encode(crate::util::random_bytes::<8>().unwrap())
        ));
        let path = dir.join(scoped_roost_writer_seed_filename("lody-cloud", "u-race"));
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(16));
        let mut handles = Vec::new();
        for _ in 0..16 {
            let b = std::sync::Arc::clone(&barrier);
            let p = path.clone();
            handles.push(std::thread::spawn(move || {
                b.wait();
                load_or_create_seed(&p).expect("concurrent load_or_create_seed")
            }));
        }
        let results: Vec<[u8; 32]> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        let first = results[0];
        for seed in &results[1..] {
            assert_eq!(
                seed, &first,
                "all racing threads must observe identical seed"
            );
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let dir_mode = std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o700, "parent dir must be created 0o700");
            let file_mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(file_mode, 0o600, "seed file must be created 0o600");
        }
        let leftover_tmp: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftover_tmp.is_empty(), "no temp files may remain");

        // A second publisher that already staged its seed must never replace the winner.
        let staged = dir.join("loser.tmp");
        let mut other = first;
        other[0] ^= 1;
        std::fs::write(&staged, other).unwrap();
        assert_eq!(
            publish_seed(&staged, &path).unwrap_err().kind(),
            std::io::ErrorKind::AlreadyExists
        );
        assert_eq!(load_or_create_seed(&path).unwrap(), first);

        // Corrupt seed file (wrong length) must fail closed.
        let corrupt = dir.join("corrupt_seed.bin");
        std::fs::write(&corrupt, [0u8; 16]).unwrap();
        let err = load_or_create_seed(&corrupt).expect_err("corrupt seed must fail closed");
        assert_eq!(err.kind, PortErrorKind::Internal);

        drop(std::fs::remove_dir_all(&dir));
    }

    #[test]
    fn remove_scoped_seed_files_clears_scoped_legacy_and_all_tmp_files() {
        let dir = std::env::temp_dir().join(format!(
            "lody-roost-seed-del-{}",
            hex::encode(crate::util::random_bytes::<8>().unwrap())
        ));
        let server_id = "lody-cloud";
        let acct_a = "acct-a";
        let acct_b = "acct-b";
        let path_a = dir.join(scoped_roost_writer_seed_filename(server_id, acct_a));
        let path_b = dir.join(scoped_roost_writer_seed_filename(server_id, acct_b));
        let legacy = dir.join(LEGACY_ROOST_WRITER_SEED_FILE);
        let first_a = load_or_create_seed(&path_a).unwrap();
        let _seed_b = load_or_create_seed(&path_b).unwrap();
        std::fs::write(&legacy, [0x44u8; 32]).unwrap();
        let stale_tmp = dir.join(format!(
            "{}.1234.deadbeefdeadbeef.tmp",
            scoped_roost_writer_seed_filename(server_id, acct_a)
        ));
        std::fs::write(&stale_tmp, [0x55u8; 32]).unwrap();

        let mut candidates = BTreeSet::new();
        candidates.insert(acct_a.to_string());
        let mut first_err = None;
        let mut failed_accounts = BTreeSet::new();
        remove_scoped_seed_files_in_dir(
            &dir,
            server_id,
            &candidates,
            &mut first_err,
            &mut failed_accounts,
        );
        assert!(first_err.is_none());
        assert!(failed_accounts.is_empty());
        assert!(!path_a.exists());
        assert!(!legacy.exists());
        assert!(!stale_tmp.exists());
        assert!(
            path_b.exists(),
            "other account's scoped seed must remain isolated"
        );
        // Idempotent when already deleted.
        remove_scoped_seed_files_in_dir(
            &dir,
            server_id,
            &candidates,
            &mut first_err,
            &mut failed_accounts,
        );
        assert!(first_err.is_none());

        let rotated = load_or_create_seed(&path_a).unwrap();
        drop(std::fs::remove_dir_all(&dir));
        assert_ne!(first_a, rotated);
    }

    #[test]
    fn scoped_roost_writer_seed_filename_matches_sha256_v1_contract() {
        let name = scoped_roost_writer_seed_filename("lody-cloud", "user-42");
        let expected_hash = hex::encode(Sha256::digest(b"v1\0lody-cloud\0user-42"));
        assert_eq!(
            name,
            format!("roost_writer_seed.{}.bin", &expected_hash[..32])
        );
        assert_ne!(
            scoped_roost_writer_seed_filename("lody-cloud", "user-42"),
            scoped_roost_writer_seed_filename("lody-cloud", "user-99")
        );
        assert_ne!(
            scoped_roost_writer_seed_filename("lody-cloud", "user-42"),
            scoped_roost_writer_seed_filename("selfhost-1", "user-42")
        );
    }

    #[test]
    fn client_intent_helpers_match_ts_golden_vectors_byte_for_byte() {
        let raw = include_str!(
            "../../../lody-core/tests/fixtures/e2ee-intent-normalization-vectors.json"
        );
        let parsed: Value = serde_json::from_str(raw).expect("parse TS golden vectors");

        for tc in parsed["turnCases"].as_array().expect("turnCases") {
            let name = tc["name"].as_str().unwrap_or("");
            if tc.get("derivedFrom").is_some() || tc.get("scheduleRun").is_some() {
                continue;
            }
            let expected = tc["canonicalContent"].as_str().expect("canonicalContent");
            let expected_hex = tc["digestHex"].as_str().expect("digestHex");
            let input_cfg: Value = if let Some(raw_json) = tc["inputConfigJson"].as_str() {
                serde_json::from_str(raw_json).expect("parse inputConfigJson")
            } else {
                tc["inputConfig"].clone()
            };
            let actual = turn_execution_content(&input_cfg)
                .unwrap_or_else(|e| panic!("client turn_execution_content failed for {name}: {e}"));
            assert_eq!(actual, expected, "client turn JSON mismatch for {name}");
            assert_eq!(
                hex::encode(Sha256::digest(actual.as_bytes())),
                expected_hex,
                "client turn SHA-256 mismatch for {name}"
            );
        }

        for pc in parsed["permissionCases"]
            .as_array()
            .expect("permissionCases")
        {
            let name = pc["name"].as_str().unwrap_or("");
            let binding = permission_prompt_binding(&pc["item"]);
            if let Some(expected_json) = pc["canonicalContent"].as_str() {
                let b = binding.unwrap_or_else(|e| panic!("client binding failed for {name}: {e}"));
                assert_eq!(b, pc["expectedBinding"], "binding mismatch for {name}");
                let actual = permission_response_content(&pc["outcome"], &b)
                    .unwrap_or_else(|e| panic!("client response failed for {name}: {e}"));
                assert_eq!(
                    actual, expected_json,
                    "client perm JSON mismatch for {name}"
                );
                assert_eq!(
                    hex::encode(Sha256::digest(actual.as_bytes())),
                    pc["digestHex"].as_str().expect("digestHex"),
                    "client perm SHA-256 mismatch for {name}"
                );
            } else {
                assert!(binding.is_err(), "expected binding rejection for {name}");
            }
        }
    }

    #[test]
    fn concurrent_load_or_create_seed_converges_atomically_with_strict_unix_permissions() {
        let dir = std::env::temp_dir().join(format!(
            "lody-roost-seed-race-{}",
            hex::encode(crate::util::random_bytes::<8>().unwrap())
        ));
        let nested = dir.join("scoped");
        let path = nested.join(scoped_roost_writer_seed_filename("lody-cloud", "u-race"));
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
        let mut handles = Vec::new();
        for _ in 0..8 {
            let b = std::sync::Arc::clone(&barrier);
            let p = path.clone();
            handles.push(std::thread::spawn(move || {
                b.wait();
                load_or_create_seed(&p).expect("atomic load_or_create_seed")
            }));
        }
        let seeds: Vec<[u8; 32]> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        for s in &seeds[1..] {
            assert_eq!(
                *s, seeds[0],
                "all racing creators must observe winning seed"
            );
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let dir_mode = std::fs::metadata(&nested).unwrap().permissions().mode() & 0o777;
            let file_mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o700);
            assert_eq!(file_mode, 0o600);
        }
        let leftover_tmps: Vec<_> = std::fs::read_dir(&nested)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(
            leftover_tmps.is_empty(),
            "zero leftover temp files after atomic hard_link race"
        );
        drop(std::fs::remove_dir_all(&dir));
    }
}
