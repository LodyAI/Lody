use crate::DaemonRuntime;
use crate::ts_schedule_sync_gate::read_json_file;
use lody_core::{ExecutionIntentSubject, ExecutionIntentV2, IntentKind};
use lody_ports::{
    DataPlaneSyncPort, LocalProjectId, PortResult, TsScheduleAuthSnapshot, WorkspaceId,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::Path;

#[derive(Debug, Clone)]
pub(crate) struct AuthorizedE2eeScheduleRun {
    pub(crate) snapshot: TsScheduleAuthSnapshot,
    pub(crate) manual_run_key: Option<String>,
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct E2eeScheduleAuthRequest<'a> {
    pub(crate) workspace_id: &'a WorkspaceId,
    pub(crate) expected_genesis_hex: &'a str,
    pub(crate) schedule_id: &'a str,
    pub(crate) expected_fp: &'a str,
    pub(crate) expected_owner_uid: &'a str,
    pub(crate) manual_run_key: Option<&'a str>,
    pub(crate) allow_disabled: bool,
}

fn is_safe_workspace_segment(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn decode_hex_32(raw: &str) -> Option<[u8; 32]> {
    if raw.len() != 64
        || !raw
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return None;
    }
    let decoded = hex::decode(raw).ok()?;
    decoded.try_into().ok()
}

fn has_active_e2ee_binding(
    data_dir: &Path,
    auth_user_id: &str,
    workspace_id: &WorkspaceId,
    expected_genesis_hex: &str,
) -> bool {
    if !is_safe_workspace_segment(&workspace_id.0) {
        return false;
    }
    let user_hash = hex::encode(Sha256::digest(auth_user_id.as_bytes()));
    let ws_dir = data_dir.join("e2ee").join(user_hash).join(&workspace_id.0);
    if ws_dir.join("removed.json").try_exists().unwrap_or(true)
        || ws_dir
            .join("pending_wipe.json")
            .try_exists()
            .unwrap_or(true)
    {
        return false;
    }
    let Some(binding) = read_json_file(&ws_dir.join("binding.json")) else {
        return false;
    };
    binding.get("workspaceId").and_then(Value::as_str) == Some(workspace_id.0.as_str())
        && binding.get("genesisHash").and_then(Value::as_str) == Some(expected_genesis_hex)
}

fn plaintext_catalog_marks_inactive(data_dir: &Path, workspace_id: &WorkspaceId) -> bool {
    let Some(catalog_doc) = read_json_file(&data_dir.join("workspace-catalog.json")) else {
        return false;
    };
    let Some(workspaces) = catalog_doc.get("workspaces").and_then(Value::as_array) else {
        return false;
    };
    workspaces.iter().any(|ws| {
        ws.get("workspaceId").and_then(Value::as_str) == Some(workspace_id.0.as_str())
            && ws.get("state").and_then(Value::as_str) != Some("active")
    })
}

fn resolve_remote_paired_account_id(
    runtime: &DaemonRuntime,
    data_dir: &Path,
    workspace_id: &WorkspaceId,
    expected_genesis_hex: &str,
) -> Option<String> {
    if !is_safe_workspace_segment(&workspace_id.0)
        || plaintext_catalog_marks_inactive(data_dir, workspace_id)
    {
        return None;
    }
    let machine_id = runtime.deps.machine_id.0.as_str();
    let e2ee_dir = data_dir.join("e2ee");
    let accounts = std::fs::read_dir(&e2ee_dir).ok()?;
    for account_dir in accounts.flatten() {
        let Some(dir_hash) = account_dir.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let boot_path = account_dir
            .path()
            .join(&workspace_id.0)
            .join("remote-bootstrap.json");
        let Some(boot_json) = read_json_file(&boot_path) else {
            continue;
        };
        let Some(device_id_hex) = boot_json.get("deviceId").and_then(Value::as_str) else {
            continue;
        };
        let Some(device_id) = decode_hex_32(device_id_hex) else {
            continue;
        };
        let Some(device) = runtime
            .e2ee_gateway()
            .resolve_verified_device(workspace_id, &device_id)
        else {
            continue;
        };
        let Ok(verified_boot) =
            lody_core::e2ee::machine_pairing::MachineBootstrapV2::verify_from_json_value(
                boot_json,
                &device.signing_public_key,
            )
        else {
            continue;
        };
        let account_id = verified_boot.data.account_id.trim();
        if account_id.is_empty() || account_id == "local-host" || account_id.starts_with("local:") {
            continue;
        }
        if verified_boot.data.workspace_id != workspace_id.0
            || verified_boot.data.machine_id != machine_id
            || hex::encode(verified_boot.data.genesis_hash) != expected_genesis_hex
            || verified_boot.data.device_id != device_id
        {
            continue;
        }
        let expected_dir_hash = hex::encode(Sha256::digest(account_id.as_bytes()));
        if dir_hash != expected_dir_hash {
            continue;
        }
        if has_active_e2ee_binding(data_dir, account_id, workspace_id, expected_genesis_hex) {
            return Some(account_id.to_string());
        }
    }
    None
}

/// Resolves the authenticated local owner user ID for an unlocked connected E2EE workspace.
pub(crate) fn resolve_connected_e2ee_user_id(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    expected_genesis_hex: &str,
) -> Option<String> {
    if !runtime
        .e2ee_gateway()
        .has_verified_workspace_trust(workspace_id, expected_genesis_hex)
    {
        return None;
    }

    let Some(data_dir) = runtime.project_catalog_data_dir.as_deref() else {
        let backend = runtime.deps.backend.as_ref()?;
        if backend.control_plane().has_authenticated_session() == Some(false) {
            return None;
        }
        let uid = backend
            .control_plane()
            .authenticated_user_id()
            .ok()
            .flatten()?
            .0
            .trim()
            .to_string();
        if uid.is_empty() || uid == "local-host" || uid.starts_with("local:") {
            return None;
        }
        return Some(uid);
    };

    if data_dir
        .join("workspace-catalog.json.e2ee-invalid")
        .try_exists()
        .unwrap_or(true)
    {
        return None;
    }

    let credentials_path = data_dir.join("credentials.json");
    let Some(credentials_doc) = read_json_file(&credentials_path) else {
        if credentials_path.try_exists().unwrap_or(true) {
            return None;
        }
        // Headless remote-paired daemons authenticate via per-workspace E2EE device custody
        // and signed `remote-bootstrap.json` rather than `credentials.json`, so they must not
        // be blocked by `has_authenticated_session() == Some(false)`.
        return resolve_remote_paired_account_id(
            runtime,
            data_dir,
            workspace_id,
            expected_genesis_hex,
        );
    };
    let backend = runtime.deps.backend.as_ref()?;
    if backend.control_plane().has_authenticated_session() == Some(false) {
        return None;
    }
    credentials_doc
        .get("token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    if let Some(cred_mid) = credentials_doc
        .pointer("/machine/machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && cred_mid != runtime.deps.machine_id.0
    {
        return None;
    }
    let cred_uid = credentials_doc
        .pointer("/user/id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "local-host" && !s.starts_with("local:"));

    if plaintext_catalog_marks_inactive(data_dir, workspace_id) {
        return None;
    }

    let encrypted_path = data_dir.join("workspace-catalog.json.e2ee");
    match std::fs::read_to_string(&encrypted_path) {
        Ok(raw) => {
            let Ok(catalog) = serde_json::from_str::<Value>(&raw) else {
                return None;
            };
            let uid = catalog
                .pointer("/identity/userId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != "local-host" && !s.starts_with("local:"))?;
            if let Some(cuid) = cred_uid
                && cuid != uid
            {
                return None;
            }
            if catalog
                .pointer("/machine/machineId")
                .and_then(Value::as_str)
                != Some(runtime.deps.machine_id.0.as_str())
            {
                return None;
            }
            let workspaces = catalog.get("workspaces").and_then(Value::as_array)?;
            let matched = workspaces.iter().any(|ws| {
                if ws.get("workspaceId").and_then(Value::as_str) != Some(workspace_id.0.as_str()) {
                    return false;
                }
                if let Some(state) = ws.get("state").and_then(Value::as_str)
                    && state != "active"
                {
                    return false;
                }
                if let Some(hash) = ws.get("genesisHash").and_then(Value::as_str)
                    && !hash.trim().is_empty()
                    && hash != expected_genesis_hex
                {
                    return false;
                }
                ws.get("contentMode").and_then(Value::as_str) == Some("e2ee")
                    || ws
                        .get("genesisHash")
                        .and_then(Value::as_str)
                        .is_some_and(|h| !h.trim().is_empty())
            });
            if !matched {
                return None;
            }
            Some(uid.to_string())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let uid = cred_uid?;
            if has_active_e2ee_binding(data_dir, uid, workspace_id, expected_genesis_hex) {
                Some(uid.to_string())
            } else {
                None
            }
        }
        Err(_) => None,
    }
}

/// Verifies TS-aligned E2EE schedule authorization (`scheduleAuthorizations` `LoroList`,
/// definition fingerprint, optional `manualRunKey`, signer device identity & sharing policy,
/// `ExecutionIntentV2`, and post-signing Loro causal mutation checks).
pub(crate) async fn authorize_e2ee_ts_schedule_run(
    runtime: &DaemonRuntime,
    dp: &dyn DataPlaneSyncPort,
    req: E2eeScheduleAuthRequest<'_>,
) -> PortResult<Result<AuthorizedE2eeScheduleRun, &'static str>> {
    let E2eeScheduleAuthRequest {
        workspace_id,
        expected_genesis_hex,
        schedule_id,
        expected_fp,
        expected_owner_uid,
        manual_run_key,
        allow_disabled,
    } = req;
    let Some(content_digest) = decode_hex_32(expected_fp) else {
        return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
    };
    if let Some(key) = manual_run_key
        && decode_hex_32(key).is_none()
    {
        return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
    }

    let Some(snapshot) =
        dp.inspect_ts_schedule_authorization(workspace_id, schedule_id, manual_run_key)?
    else {
        return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
    };

    if snapshot.computed_fingerprint.as_deref() != Some(expected_fp)
        || snapshot.machine_id.as_deref() != Some(runtime.deps.machine_id.0.as_str())
        || expected_owner_uid.trim().is_empty()
        || snapshot.owner_id.as_deref() != Some(expected_owner_uid)
    {
        return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
    }
    if snapshot.enabled != Some(true) && !(allow_disabled && manual_run_key.is_some()) {
        return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
    }

    let gateway = runtime.e2ee_gateway();
    let trust = gateway.trust_port();
    let Some(trust_state) = trust.workspace_trust(workspace_id)? else {
        return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
    };
    if hex::encode(trust_state.genesis) != expected_genesis_hex {
        return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
    }

    let local_project_id = snapshot
        .local_project_id
        .as_deref()
        .map(|s| LocalProjectId(s.to_string()));

    for req_manual_key in [None].into_iter().chain(manual_run_key.map(Some)) {
        let selected = match req_manual_key {
            None => snapshot.selected_definition.as_ref(),
            Some(_) => snapshot.selected_manual.as_ref(),
        };
        let Some(obj) = selected.and_then(Value::as_object) else {
            return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
        };
        let expected_kind = if req_manual_key.is_some() {
            "manual"
        } else {
            "definition"
        };
        if obj.get("definitionFingerprint").and_then(Value::as_str) != Some(expected_fp)
            || obj.get("kind").and_then(Value::as_str) != Some(expected_kind)
        {
            return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
        }
        if let Some(key) = req_manual_key
            && obj.get("manualRunKey").and_then(Value::as_str) != Some(key)
        {
            return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
        }

        let Some(encoded_intent) = obj
            .get("e2eeIntent")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
        };
        let Ok(record) = ExecutionIntentV2::decode_base64url(encoded_intent) else {
            return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
        };
        if record.kind != IntentKind::ScheduleDeclaration {
            return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
        }

        let Some(device) = trust.resolve_device(workspace_id, &record.signer_device_id)? else {
            return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
        };
        if device.revoked || device.is_recovery || device.user_id.0 != expected_owner_uid {
            return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
        }
        if !trust.verify_ledger_position(
            workspace_id,
            record.ledger_position,
            &record.ledger_head,
        )? {
            return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
        }

        let message_id = match req_manual_key {
            Some(key) => format!("manual:{key}"),
            None => "definition".to_string(),
        };
        let subject = ExecutionIntentSubject {
            kind: IntentKind::ScheduleDeclaration,
            genesis: trust_state.genesis,
            workspace_id: workspace_id.0.clone(),
            target_machine_id: runtime.deps.machine_id.0.clone(),
            scope: schedule_id.to_string(),
            message_id,
            content_digest,
            ledger_position: record.ledger_position,
            ledger_head: record.ledger_head,
        };
        if record.verify(&device.signing_public_key, &subject).is_err() {
            return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
        }

        if gateway
            .authorize_schedule_signer(
                workspace_id,
                expected_genesis_hex,
                &record.signer_device_id,
                local_project_id.as_ref(),
            )
            .await
            .is_err()
        {
            return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
        }

        // Re-read device/trust state after async policy checks in case ledger revocation landed.
        let Some(latest_trust) = trust.workspace_trust(workspace_id)? else {
            return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
        };
        if hex::encode(latest_trust.genesis) != expected_genesis_hex {
            return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
        }
        let Some(latest_device) = trust.resolve_device(workspace_id, &record.signer_device_id)?
        else {
            return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
        };
        if latest_device.revoked
            || latest_device.is_recovery
            || latest_device.user_id.0 != expected_owner_uid
        {
            return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
        }
    }

    if !dp.ts_schedule_doc_unchanged_since(workspace_id, schedule_id, manual_run_key, &snapshot)? {
        return Ok(Err("E2EE_SCHEDULE_NOT_AUTHORIZED"));
    }

    Ok(Ok(AuthorizedE2eeScheduleRun {
        snapshot,
        manual_run_key: manual_run_key.map(str::to_string),
    }))
}

/// Synchronous post-signing mutation fence check before session materialization and final dispatch.
pub(crate) fn verify_e2ee_schedule_auth_still_current(
    runtime: &DaemonRuntime,
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    expected_genesis_hex: &str,
    schedule_id: &str,
    expected_fp: &str,
    auth: &AuthorizedE2eeScheduleRun,
) -> bool {
    if auth.snapshot.computed_fingerprint.as_deref() != Some(expected_fp) {
        return false;
    }
    if !runtime
        .e2ee_gateway()
        .has_verified_workspace_trust(workspace_id, expected_genesis_hex)
    {
        return false;
    }
    dp.ts_schedule_doc_unchanged_since(
        workspace_id,
        schedule_id,
        auth.manual_run_key.as_deref(),
        &auth.snapshot,
    )
    .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        DaemonDependencies, E2eeLedgerDeviceRecord, E2eeWorkspaceTrustPort,
        E2eeWorkspaceTrustState, InMemoryE2eeWorkspaceTrust,
    };
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_ports::{
        AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, AdmissionVerdict,
        AdmittedTurnInput, ArtifactRegistryPort, DataPlaneDelta, DataPlaneRoom, DiffCaptureScope,
        DiffStorePort, HistoryPort, HistoryTurnRecord, InboxStorePort, InstalledArtifact,
        MachineId, ManagedArtifactSource, PermissionDecision, ProjectStorePort,
        SequentialIdGenerator, SessionId, StaticMachineIdentity, SteerVerdict, StorageLeaseMode,
        SubmissionStage, TurnDiffSummary, TurnId, UnavailableAutomationSandbox,
        UnavailableAutomationStore, UnavailableGithubPollerClient, UnavailablePrPollerStore,
        UnavailablePtyPort, UnavailableScheduleLedger, UnavailableScheduleRepo, UserId,
        VirtualClock, WorktreeLease, WorktreePort,
    };
    use loro::{LoroDoc, LoroMap, LoroValue};
    use loro_e2ee_core::ProtocolProfile;
    use loro_e2ee_core::pq_sig::{
        derive_control_public_key, derive_device_id, derive_device_p384_key, ed25519_public_key,
    };
    use loro_e2ee_core::xwing_hpke::derive_public_key as xwing_derive_pk;
    use serde_json::json;
    use std::collections::BTreeMap;
    use std::path::PathBuf;
    use std::sync::Arc;
    use zeroize::Zeroizing;

    #[derive(Default)]
    struct TestInbox;
    impl InboxStorePort for TestInbox {
        fn store_name(&self) -> &'static str {
            "test-inbox"
        }
        fn admit_turn(&self, _: &AdmittedTurnInput) -> PortResult<AdmissionVerdict> {
            Ok(AdmissionVerdict::Admitted)
        }
        fn claim_next_runnable(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<AdmittedTurnInput>> {
            Ok(None)
        }
        fn update_submission_stage(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
            _: SubmissionStage,
        ) -> PortResult<()> {
            Ok(())
        }
        fn set_inbox_paused(&self, _: &WorkspaceId, _: &SessionId, _: bool) -> PortResult<()> {
            Ok(())
        }
    }

    #[derive(Default)]
    struct TestHistory;
    impl HistoryPort for TestHistory {
        fn backend_name(&self) -> &'static str {
            "test-history"
        }
        fn is_user_turn_durable(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
        ) -> PortResult<bool> {
            Ok(true)
        }
        fn read_session_turns(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Vec<HistoryTurnRecord>> {
            Ok(Vec::new())
        }
        fn upsert_turn_record(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &HistoryTurnRecord,
        ) -> PortResult<()> {
            Ok(())
        }
    }

    #[derive(Default)]
    struct TestProjects;
    impl ProjectStorePort for TestProjects {
        fn register_project(
            &self,
            _: &str,
            _: &Path,
        ) -> PortResult<lody_ports::LocalProjectRecord> {
            Err(lody_ports::PortError::capability_unavailable("projects"))
        }
        fn get_project(
            &self,
            _: &LocalProjectId,
        ) -> PortResult<Option<lody_ports::LocalProjectRecord>> {
            Ok(None)
        }
        fn list_projects(&self) -> PortResult<Vec<lody_ports::LocalProjectRecord>> {
            Ok(Vec::new())
        }
    }

    #[derive(Default)]
    struct TestDiffs;
    impl DiffStorePort for TestDiffs {
        fn capture_turn_snapshot(
            &self,
            _: &WorkspaceId,
            sid: &SessionId,
            tid: &TurnId,
            _: &Path,
            _: &DiffCaptureScope,
            _: i64,
        ) -> PortResult<TurnDiffSummary> {
            Ok(TurnDiffSummary {
                session_id: sid.clone(),
                turn_id: tid.clone(),
                files: Vec::new(),
            })
        }
        fn read_turn_diff(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: &TurnId,
            _: i64,
        ) -> PortResult<Option<TurnDiffSummary>> {
            Ok(None)
        }
    }

    struct TestArtifacts(ManagedArtifactSource);
    impl ArtifactRegistryPort for TestArtifacts {
        fn source(&self) -> &ManagedArtifactSource {
            &self.0
        }
        fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
            Err(lody_ports::PortError::capability_unavailable("artifacts"))
        }
    }

    struct TestSession;
    impl AcpSessionPort for TestSession {
        fn acp_session_id(&self) -> &str {
            "test-acp"
        }
        fn send_prompt(&self, _: &str) -> PortResult<()> {
            Ok(())
        }
        fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
            Ok(SteerVerdict::Applied)
        }
        fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
            Ok(())
        }
        fn cancel_turn(&self) -> PortResult<()> {
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            Ok(())
        }
    }

    struct TestAcp;
    impl AcpLauncherPort for TestAcp {
        fn max_concurrent_starts(&self) -> usize {
            1
        }
        fn launch_session(
            &self,
            _: &AcpSpawnSpec,
            _: Arc<dyn AcpEventSink>,
        ) -> PortResult<Box<dyn AcpSessionPort>> {
            Ok(Box::new(TestSession))
        }
    }

    struct TestWorktree;
    impl WorktreePort for TestWorktree {
        fn supports_git_worktree(&self) -> bool {
            false
        }
        fn acquire_worktree(
            &self,
            pid: &LocalProjectId,
            root: &Path,
            sid: &SessionId,
            base: Option<&str>,
        ) -> PortResult<WorktreeLease> {
            Ok(WorktreeLease {
                session_id: sid.clone(),
                project_id: pid.clone(),
                branch_name: "main".to_string(),
                base_branch: base.map(ToOwned::to_owned),
                worktree_path: root.to_path_buf(),
            })
        }
        fn release_worktree(&self, _: &WorktreeLease) -> PortResult<()> {
            Ok(())
        }
    }

    struct DevKeys {
        seed: [u8; 32],
        device_id: [u8; 32],
        signing_pk: Vec<u8>,
    }

    fn derive_dev_keys(base: u8) -> DevKeys {
        let profile = ProtocolProfile::lody_v1();
        let seed = [base; 32];
        let enc_seed = [base.wrapping_add(0x40); 32];
        let tr_seed = [base.wrapping_add(0x80); 32];
        let ctrl_pk = derive_control_public_key(&seed, &profile);
        let dev_p384 = derive_device_p384_key(&seed, &profile);
        let enc_pk = xwing_derive_pk(&enc_seed).expect("xwing pk");
        let tr_pk = ed25519_public_key(&tr_seed);
        let device_id =
            derive_device_id(&profile, &ctrl_pk, dev_p384.public_key(), &enc_pk, &tr_pk);
        DevKeys {
            seed,
            device_id,
            signing_pk: dev_p384.public_key().to_vec(),
        }
    }

    fn write_json_map(map: &LoroMap, obj: &serde_json::Map<String, Value>) {
        fn to_loro(val: &Value) -> LoroValue {
            match val {
                Value::Null => LoroValue::Null,
                Value::Bool(b) => LoroValue::Bool(*b),
                Value::Number(n) => {
                    if let Some(i) = n.as_i64() {
                        if i > i32::MAX as i64 || i < i32::MIN as i64 {
                            LoroValue::Double(i as f64)
                        } else {
                            LoroValue::I64(i)
                        }
                    } else {
                        LoroValue::Double(n.as_f64().unwrap_or(0.0))
                    }
                }
                Value::String(s) => LoroValue::String(s.clone().into()),
                Value::Array(arr) => LoroValue::from(arr.iter().map(to_loro).collect::<Vec<_>>()),
                Value::Object(map) => {
                    let mut out = std::collections::HashMap::new();
                    for (k, v) in map {
                        out.insert(k.as_str(), to_loro(v));
                    }
                    LoroValue::from(out)
                }
            }
        }
        for (k, v) in obj {
            match v {
                Value::Object(nested) => {
                    let sub = match map.get(k) {
                        Some(loro::ValueOrContainer::Container(c)) => c.into_map().unwrap(),
                        _ => map.insert_container(k, LoroMap::new()).unwrap(),
                    };
                    write_json_map(&sub, nested);
                }
                _ => {
                    map.insert(k, to_loro(v)).unwrap();
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn import_schedule_doc(
        hub: &LoroEngineHub,
        ws: &WorkspaceId,
        sched_id: &str,
        enabled: bool,
        prompt_text: &str,
        auths: &[Value],
        mid: &str,
        owner_uid: &str,
    ) -> LoroDoc {
        use std::sync::atomic::{AtomicU64, Ordering};
        static PEER_SEQ: AtomicU64 = AtomicU64::new(100);
        let doc = LoroDoc::new();
        doc.set_peer_id(PEER_SEQ.fetch_add(1, Ordering::Relaxed))
            .unwrap();
        let def = json!({
            "scheduleId": sched_id,
            "title": "E2EE Unit Schedule",
            "ownerId": owner_uid,
            "machineId": mid,
            "enabled": enabled,
            "activationId": "act_e2ee_1",
            "activeFrom": 1_700_000_000_000_i64,
            "trigger": { "kind": "cron", "expression": "0 9 * * *", "timeZone": "UTC" },
            "misfirePolicy": { "kind": "run_once" },
            "overlapPolicy": "queue_one",
            "agent": { "agentConfigId": "scripted-acp" },
            "destination": { "kind": "own_session", "epoch": 1 },
            "retryPolicy": { "dispatchMaxAttempts": 3, "dispatchMaxAgeMs": 60_000 }
        });
        write_json_map(&doc.get_map("definition"), def.as_object().unwrap());
        doc.get_text("prompt").insert(0, prompt_text).unwrap();
        let list = doc.get_list("scheduleAuthorizations");
        for auth in auths {
            let entry = list.push_container(LoroMap::new()).unwrap();
            write_json_map(&entry, auth.as_object().unwrap());
        }
        doc.commit();
        let b64 = STANDARD.encode(doc.export(loro::ExportMode::Snapshot).unwrap());
        hub.import_room_delta(
            ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("schedule-{sched_id}"),
            },
            DataPlaneDelta::DocUpdate { data_base64: b64 },
        )
        .unwrap();
        doc
    }

    #[allow(clippy::too_many_arguments)]
    fn sign_schedule_decl(
        keys: &DevKeys,
        genesis: [u8; 32],
        ws: &WorkspaceId,
        mid: &MachineId,
        sched_id: &str,
        message_id: &str,
        fp_hex: &str,
        ledger_pos: u64,
        ledger_head: [u8; 32],
    ) -> String {
        let content_digest: [u8; 32] = hex::decode(fp_hex).unwrap().try_into().unwrap();
        let subject = ExecutionIntentSubject {
            kind: IntentKind::ScheduleDeclaration,
            genesis,
            workspace_id: ws.0.clone(),
            target_machine_id: mid.0.clone(),
            scope: sched_id.to_string(),
            message_id: message_id.to_string(),
            content_digest,
            ledger_position: ledger_pos,
            ledger_head,
        };
        subject
            .sign_record_with_device_seed(&keys.seed, keys.device_id, &ProtocolProfile::lody_v1())
            .unwrap()
            .encode_base64url()
            .unwrap()
    }

    #[allow(clippy::too_many_arguments)]
    fn setup_runtime(
        mid: &MachineId,
        ws: &WorkspaceId,
        genesis: [u8; 32],
        ledger_pos: u64,
        ledger_head: [u8; 32],
        owner_keys: &DevKeys,
        other_user_keys: &DevKeys,
        revoked_keys: &DevKeys,
        recovery_keys: &DevKeys,
    ) -> (DaemonRuntime, Arc<LoroEngineHub>) {
        let hub = LoroEngineHub::in_memory(mid.clone());
        hub.configure_workspace_e2ee(ws, genesis, [0x09u8; 32], &[])
            .unwrap();
        let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
        trust.set_workspace_trust(E2eeWorkspaceTrustState {
            workspace_id: ws.clone(),
            genesis,
            owner_membership_id: hex::encode([0x22u8; 16]),
            generation: hex::encode([0xAAu8; 32]),
            protocol_profile: ProtocolProfile::lody_v1(),
        });
        trust.insert_epoch_key(ws.clone(), 1, Zeroizing::new([0x42u8; 32]));
        trust.insert_ledger_head(ws.clone(), ledger_pos, ledger_head);
        for (keys, uid, is_owner, is_recovery, revoked) in [
            (owner_keys, "u_owner", true, false, false),
            (other_user_keys, "u_other", false, false, false),
            (revoked_keys, "u_owner", true, false, true),
            (recovery_keys, "u_owner", true, true, false),
        ] {
            trust.upsert_device(
                ws.clone(),
                E2eeLedgerDeviceRecord {
                    device_id: keys.device_id,
                    membership_id: hex::encode([0x22u8; 16]),
                    user_id: UserId(uid.to_string()),
                    is_owner,
                    is_recovery,
                    revoked,
                    signing_public_key: keys.signing_pk.clone(),
                },
            );
        }
        let runtime = DaemonRuntime::new(DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: PathBuf::from("."),
            shell_command: ("/bin/sh".to_string(), vec![]),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
            history: Arc::new(TestHistory),
            inbox: Arc::new(TestInbox),
            projects: Arc::new(TestProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            diff_store: Arc::new(TestDiffs),
            artifacts: Arc::new(TestArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(TestAcp),
            pty: Arc::new(UnavailablePtyPort),
            worktree: Arc::new(TestWorktree),
            backend: None,
            clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
            ids: Arc::new(SequentialIdGenerator::default()),
        })
        .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>)
        .with_e2ee_trust(trust as Arc<dyn E2eeWorkspaceTrustPort>);
        (runtime, hub)
    }

    #[tokio::test]
    async fn authorize_e2ee_ts_schedule_run_enforces_declarations_identities_and_mutation_fence() {
        let mid = MachineId("m_e2ee_sched_unit".to_string());
        let ws = WorkspaceId("ws_e2ee_sched_unit".to_string());
        let sched_id = "sched_unit_1";
        let genesis = [0x11u8; 32];
        let genesis_hex = hex::encode(genesis);
        let ledger_pos = 7;
        let ledger_head = [0x77u8; 32];
        let owner_keys = derive_dev_keys(0x01);
        let other_keys = derive_dev_keys(0x02);
        let revoked_keys = derive_dev_keys(0x03);
        let recovery_keys = derive_dev_keys(0x04);
        let (runtime, hub) = setup_runtime(
            &mid,
            &ws,
            genesis,
            ledger_pos,
            ledger_head,
            &owner_keys,
            &other_keys,
            &revoked_keys,
            &recovery_keys,
        );
        let dp = hub.as_ref();

        // Import initial unsigned doc first just to read canonical TS fingerprint computed by engine.
        let doc = import_schedule_doc(
            &hub,
            &ws,
            sched_id,
            true,
            "Run daily check",
            &[],
            &mid.0,
            "u_owner",
        );
        let fp = dp
            .inspect_ts_schedule_authorization(&ws, sched_id, None)
            .unwrap()
            .unwrap()
            .computed_fingerprint
            .unwrap();

        let push_auth_and_import = |auth: Value| {
            let entry = doc
                .get_list("scheduleAuthorizations")
                .push_container(LoroMap::new())
                .unwrap();
            write_json_map(&entry, auth.as_object().unwrap());
            doc.commit();
            let b64 = STANDARD.encode(doc.export(loro::ExportMode::Snapshot).unwrap());
            hub.import_room_delta(
                &ws,
                &DataPlaneRoom::Doc {
                    doc_id: format!("schedule-{sched_id}"),
                },
                DataPlaneDelta::DocUpdate { data_base64: b64 },
            )
            .unwrap();
        };

        // 1. Legacy/unsigned declaration without e2eeIntent is rejected.
        push_auth_and_import(json!({ "kind": "definition", "definitionFingerprint": fp }));
        let res = authorize_e2ee_ts_schedule_run(
            &runtime,
            dp,
            E2eeScheduleAuthRequest {
                workspace_id: &ws,
                expected_genesis_hex: &genesis_hex,
                schedule_id: sched_id,
                expected_fp: &fp,
                expected_owner_uid: "u_owner",
                manual_run_key: None,
                allow_disabled: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(res.unwrap_err(), "E2EE_SCHEDULE_NOT_AUTHORIZED");

        // 2. Wrong user, revoked device, and recovery device signatures are all rejected.
        for bad_keys in [&other_keys, &revoked_keys, &recovery_keys] {
            let bad_intent = sign_schedule_decl(
                bad_keys,
                genesis,
                &ws,
                &mid,
                sched_id,
                "definition",
                &fp,
                ledger_pos,
                ledger_head,
            );
            push_auth_and_import(json!({
                "kind": "definition",
                "definitionFingerprint": fp,
                "e2eeIntent": bad_intent,
            }));
            let rejected = authorize_e2ee_ts_schedule_run(
                &runtime,
                dp,
                E2eeScheduleAuthRequest {
                    workspace_id: &ws,
                    expected_genesis_hex: &genesis_hex,
                    schedule_id: sched_id,
                    expected_fp: &fp,
                    expected_owner_uid: "u_owner",
                    manual_run_key: None,
                    allow_disabled: false,
                },
            )
            .await
            .unwrap();
            assert_eq!(rejected.unwrap_err(), "E2EE_SCHEDULE_NOT_AUTHORIZED");
        }

        // 3. Valid owner signature appended as newest entry passes due check and rejects unsigned manual run.
        let valid_def_intent = sign_schedule_decl(
            &owner_keys,
            genesis,
            &ws,
            &mid,
            sched_id,
            "definition",
            &fp,
            ledger_pos,
            ledger_head,
        );
        push_auth_and_import(json!({
            "kind": "definition",
            "definitionFingerprint": fp,
            "e2eeIntent": valid_def_intent,
        }));
        let auth = authorize_e2ee_ts_schedule_run(
            &runtime,
            dp,
            E2eeScheduleAuthRequest {
                workspace_id: &ws,
                expected_genesis_hex: &genesis_hex,
                schedule_id: sched_id,
                expected_fp: &fp,
                expected_owner_uid: "u_owner",
                manual_run_key: None,
                allow_disabled: false,
            },
        )
        .await
        .unwrap()
        .expect("valid owner definition signature authorized");
        assert!(verify_e2ee_schedule_auth_still_current(
            &runtime,
            dp,
            &ws,
            &genesis_hex,
            sched_id,
            &fp,
            &auth
        ));

        let manual_key = hex::encode(Sha256::digest(b"manual-run-1"));
        let missing_manual = authorize_e2ee_ts_schedule_run(
            &runtime,
            dp,
            E2eeScheduleAuthRequest {
                workspace_id: &ws,
                expected_genesis_hex: &genesis_hex,
                schedule_id: sched_id,
                expected_fp: &fp,
                expected_owner_uid: "u_owner",
                manual_run_key: Some(&manual_key),
                allow_disabled: true,
            },
        )
        .await
        .unwrap();
        assert_eq!(missing_manual.unwrap_err(), "E2EE_SCHEDULE_NOT_AUTHORIZED");

        // 4. Appending post-sign timeline entry preserves validity; mutating prompt breaks fence.
        let tl = doc.get_list("timeline");
        let entry = tl.push_container(LoroMap::new()).unwrap();
        entry.insert("kind", "dispatched").unwrap();
        doc.commit();
        let b64_tl = STANDARD.encode(doc.export(loro::ExportMode::Snapshot).unwrap());
        hub.import_room_delta(
            &ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("schedule-{sched_id}"),
            },
            DataPlaneDelta::DocUpdate {
                data_base64: b64_tl,
            },
        )
        .unwrap();
        assert!(verify_e2ee_schedule_auth_still_current(
            &runtime,
            dp,
            &ws,
            &genesis_hex,
            sched_id,
            &fp,
            &auth
        ));

        doc.get_text("prompt").insert(0, "tampered ").unwrap();
        doc.commit();
        let b64_mut = STANDARD.encode(doc.export(loro::ExportMode::Snapshot).unwrap());
        hub.import_room_delta(
            &ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("schedule-{sched_id}"),
            },
            DataPlaneDelta::DocUpdate {
                data_base64: b64_mut,
            },
        )
        .unwrap();
        assert!(!verify_e2ee_schedule_auth_still_current(
            &runtime,
            dp,
            &ws,
            &genesis_hex,
            sched_id,
            &fp,
            &auth
        ));

        // 5. Disabled schedule with BOTH valid `definition` and `manual` declarations authorizes manual run.
        let doc_dis = import_schedule_doc(
            &hub,
            &ws,
            "sched_unit_disabled",
            false,
            "Run disabled manual check",
            &[],
            &mid.0,
            "u_owner",
        );
        let fp_dis = dp
            .inspect_ts_schedule_authorization(&ws, "sched_unit_disabled", None)
            .unwrap()
            .unwrap()
            .computed_fingerprint
            .unwrap();
        let dis_def = sign_schedule_decl(
            &owner_keys,
            genesis,
            &ws,
            &mid,
            "sched_unit_disabled",
            "definition",
            &fp_dis,
            ledger_pos,
            ledger_head,
        );
        let dis_man = sign_schedule_decl(
            &owner_keys,
            genesis,
            &ws,
            &mid,
            "sched_unit_disabled",
            &format!("manual:{manual_key}"),
            &fp_dis,
            ledger_pos,
            ledger_head,
        );
        for auth in [
            json!({
                "kind": "definition",
                "definitionFingerprint": fp_dis,
                "e2eeIntent": dis_def,
            }),
            json!({
                "kind": "manual",
                "manualRunKey": manual_key,
                "definitionFingerprint": fp_dis,
                "e2eeIntent": dis_man,
            }),
        ] {
            let entry = doc_dis
                .get_list("scheduleAuthorizations")
                .push_container(LoroMap::new())
                .unwrap();
            write_json_map(&entry, auth.as_object().unwrap());
        }
        doc_dis.commit();
        let b64_dis = STANDARD.encode(doc_dis.export(loro::ExportMode::Snapshot).unwrap());
        hub.import_room_delta(
            &ws,
            &DataPlaneRoom::Doc {
                doc_id: "schedule-sched_unit_disabled".to_string(),
            },
            DataPlaneDelta::DocUpdate {
                data_base64: b64_dis,
            },
        )
        .unwrap();
        let ok_man = authorize_e2ee_ts_schedule_run(
            &runtime,
            dp,
            E2eeScheduleAuthRequest {
                workspace_id: &ws,
                expected_genesis_hex: &genesis_hex,
                schedule_id: "sched_unit_disabled",
                expected_fp: &fp_dis,
                expected_owner_uid: "u_owner",
                manual_run_key: Some(&manual_key),
                allow_disabled: true,
            },
        )
        .await
        .unwrap();
        assert!(ok_man.is_ok());
    }

    #[test]
    fn remote_paired_headless_daemon_resolves_account_id_without_credentials_json() {
        use lody_core::e2ee::machine_pairing::{MachineBootstrapV2, UnsignedMachineBootstrapV2};
        use loro_e2ee_core::SignatureSeed;

        let dir = tempfile::tempdir().expect("tempdir");
        let ws = WorkspaceId("ws_headless_sched".into());
        let account_id = "u_owner";
        let mid = MachineId("m_headless_1".into());
        let genesis = [0xABu8; 32];
        let genesis_hex = hex::encode(genesis);
        let owner_keys = derive_dev_keys(0x55);
        let other_keys = derive_dev_keys(0x56);
        let revoked_keys = derive_dev_keys(0x57);
        let recovery_keys = derive_dev_keys(0x58);

        let (mut runtime, _hub) = setup_runtime(
            &mid,
            &ws,
            genesis,
            1,
            [0x11; 32],
            &owner_keys,
            &other_keys,
            &revoked_keys,
            &recovery_keys,
        );
        runtime.project_catalog_data_dir = Some(dir.path().to_path_buf());

        let account_hash = hex::encode(Sha256::digest(account_id.as_bytes()));
        let ws_dir = dir.path().join("e2ee").join(&account_hash).join(&ws.0);
        std::fs::create_dir_all(&ws_dir).unwrap();

        let unsigned_boot = UnsignedMachineBootstrapV2 {
            account_id: account_id.to_string(),
            workspace_id: ws.0.clone(),
            genesis_hash: genesis,
            device_id: owner_keys.device_id,
            machine_id: mid.0.clone(),
            deployment_url: "https://convex.lody.ai".to_string(),
            ingress_url: Some("https://ingress.lody.ai".to_string()),
        };
        let sig_seed = SignatureSeed::from_bytes(owner_keys.seed);
        let signed_boot =
            MachineBootstrapV2::sign(unsigned_boot, &sig_seed, &ProtocolProfile::LODY_V1).unwrap();
        let boot_bytes = serde_json::to_vec_pretty(&signed_boot).unwrap();
        std::fs::write(ws_dir.join("remote-bootstrap.json"), &boot_bytes).unwrap();

        // Without binding.json, resolution and the workspace schedule gate fail closed.
        assert!(runtime.deps.backend.is_none());
        assert_eq!(
            resolve_connected_e2ee_user_id(&runtime, &ws, &genesis_hex),
            None
        );
        assert_eq!(
            crate::ts_schedule_sync_gate::evaluate_ts_workspace_gate(&runtime, &ws),
            crate::ts_schedule_sync_gate::TsWorkspaceExecutionGate::Blocked
        );

        // With matching binding.json + verified signed remote-bootstrap.json, succeeds without
        // credentials.json or backend, advancing past the headless gate to ConnectedSyncPending!
        std::fs::write(
            ws_dir.join("binding.json"),
            serde_json::to_vec(&json!({
                "workspaceId": ws.0,
                "genesisHash": genesis_hex,
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            resolve_connected_e2ee_user_id(&runtime, &ws, &genesis_hex).as_deref(),
            Some(account_id)
        );
        assert_eq!(
            crate::ts_schedule_sync_gate::evaluate_ts_workspace_gate(&runtime, &ws),
            crate::ts_schedule_sync_gate::TsWorkspaceExecutionGate::ConnectedSyncPending
        );

        // Tampered signature in remote-bootstrap.json fails closed at both auth and gate!
        let mut tampered: Value = serde_json::from_slice(&boot_bytes).unwrap();
        tampered["signature"] = json!("00".repeat(96));
        std::fs::write(
            ws_dir.join("remote-bootstrap.json"),
            serde_json::to_vec(&tampered).unwrap(),
        )
        .unwrap();
        assert_eq!(
            resolve_connected_e2ee_user_id(&runtime, &ws, &genesis_hex),
            None
        );
        assert_eq!(
            crate::ts_schedule_sync_gate::evaluate_ts_workspace_gate(&runtime, &ws),
            crate::ts_schedule_sync_gate::TsWorkspaceExecutionGate::Blocked
        );

        // Restore valid signed bootstrap, then verify pending_wipe.json fails closed at both!
        std::fs::write(ws_dir.join("remote-bootstrap.json"), &boot_bytes).unwrap();
        std::fs::write(ws_dir.join("pending_wipe.json"), b"{}").unwrap();
        assert_eq!(
            resolve_connected_e2ee_user_id(&runtime, &ws, &genesis_hex),
            None
        );
        assert_eq!(
            crate::ts_schedule_sync_gate::evaluate_ts_workspace_gate(&runtime, &ws),
            crate::ts_schedule_sync_gate::TsWorkspaceExecutionGate::Blocked
        );
    }
}
