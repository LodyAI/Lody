use lody_conformance::{
    LocalIpcClient, TargetBinary, run_all_business_scenarios, run_differential_suite,
    run_shared_data_dir_handoff,
};
use lody_scripted_acp::RecordedAcpEvent;
use serde_json::{Value, json};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::Duration;

fn scripted_acp_binary() -> PathBuf {
    static BIN: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    BIN.get_or_init(|| {
        if let Some(env_bin) = option_env!("CARGO_BIN_EXE_lody-scripted-acp") {
            let path = PathBuf::from(env_bin);
            if path.exists() {
                return path;
            }
        }
        let workspace_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .canonicalize()
            .expect("workspace root");
        let profile_dir = std::env::current_exe()
            .ok()
            .and_then(|exe| {
                exe.ancestors()
                    .skip(1)
                    .find(|p| {
                        p.join(".cargo-lock").is_file()
                            || p.file_name()
                                .and_then(|n| n.to_str())
                                .is_some_and(|n| matches!(n, "debug" | "release"))
                    })
                    .map(std::path::Path::to_path_buf)
            })
            .unwrap_or_else(|| workspace_dir.join("target").join("debug"));
        let bin_name = if cfg!(windows) {
            "lody-scripted-acp.exe"
        } else {
            "lody-scripted-acp"
        };
        let bin_path = profile_dir.join(bin_name);
        if !bin_path.exists() {
            let mut cmd = Command::new(env!("CARGO"));
            cmd.current_dir(&workspace_dir)
                .args(["build", "-p", "lody-scripted-acp"]);
            if profile_dir.file_name().and_then(|n| n.to_str()) == Some("release") {
                cmd.arg("--release");
            }
            let status = cmd.status().expect("build lody-scripted-acp");
            assert!(status.success(), "building lody-scripted-acp failed");
        }
        assert!(bin_path.exists(), "expected binary at {:?}", bin_path);
        bin_path
    })
    .clone()
}

#[test]
fn scripted_acp_binary_handles_permission_and_barrier_hold_over_process_stdio() {
    let bin = scripted_acp_binary();
    let temp = tempfile::tempdir().unwrap();
    let event_log = temp.path().join("acp-events.jsonl");
    let barrier = temp.path().join("hold-barrier");

    let mut child = Command::new(&bin)
        .arg(&event_log)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("spawn lody-scripted-acp");

    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());

    writeln!(
        stdin,
        "{}",
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": 1 } })
    )
    .unwrap();
    stdin.flush().unwrap();
    let mut line = String::new();
    stdout.read_line(&mut line).unwrap();
    let init_resp: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(init_resp["id"], 1);

    writeln!(
        stdin,
        "{}",
        json!({ "jsonrpc": "2.0", "id": 2, "method": "session/new", "params": { "cwd": temp.path(), "mcpServers": [{ "name": "lody" }] } })
    )
    .unwrap();
    stdin.flush().unwrap();
    line.clear();
    stdout.read_line(&mut line).unwrap();
    let new_resp: Value = serde_json::from_str(&line).unwrap();
    let session_id = new_resp["result"]["sessionId"]
        .as_str()
        .unwrap()
        .to_string();

    writeln!(
        stdin,
        "{}",
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "session/prompt",
            "params": {
                "sessionId": session_id,
                "prompt": [{ "type": "text", "text": "[SCRIPTED:PERMISSION:Approve edit]" }]
            }
        })
    )
    .unwrap();
    stdin.flush().unwrap();

    loop {
        line.clear();
        stdout.read_line(&mut line).unwrap();
        let msg: Value = serde_json::from_str(&line).unwrap();
        if msg.get("method").and_then(Value::as_str) == Some("session/request_permission") {
            let req_id = msg.get("id").cloned().unwrap();
            writeln!(
                stdin,
                "{}",
                json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": { "outcome": { "outcome": "selected", "optionId": "allow-once" } }
                })
            )
            .unwrap();
            stdin.flush().unwrap();
        } else if msg.get("id") == Some(&json!(3)) {
            assert_eq!(msg["result"]["stopReason"], "end_turn");
            break;
        }
    }

    writeln!(
        stdin,
        "{}",
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "session/prompt",
            "params": {
                "sessionId": session_id,
                "prompt": [{ "type": "text", "text": format!("[SCRIPTED:HOLD:{}]", barrier.display()) }]
            }
        })
    )
    .unwrap();
    stdin.flush().unwrap();

    while !barrier.join("entered").exists() {
        std::thread::sleep(Duration::from_millis(10));
    }
    writeln!(
        stdin,
        "{}",
        json!({
            "jsonrpc": "2.0",
            "method": "session/cancel",
            "params": { "sessionId": session_id }
        })
    )
    .unwrap();
    stdin.flush().unwrap();

    loop {
        line.clear();
        stdout.read_line(&mut line).unwrap();
        let msg: Value = serde_json::from_str(&line).unwrap();
        if msg.get("id") == Some(&json!(4)) {
            assert_eq!(msg["result"]["stopReason"], "cancelled");
            break;
        }
    }

    drop(stdin);
    let status = child.wait().unwrap();
    assert!(status.success());

    let recorded: Vec<RecordedAcpEvent> = fs::read_to_string(&event_log)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert!(
        recorded
            .iter()
            .any(|e| e.event == "permission-outcome" && e.outcome.as_deref() == Some("allow-once"))
    );
    assert!(recorded.iter().any(|e| e.event == "session-cancel"));
}

#[cfg(unix)]
#[test]
fn local_ipc_client_speaks_http_and_ndjson_over_unix_socket() {
    use lody_conformance::DaemonRunFile;
    use std::os::unix::net::UnixListener;

    let dir = tempfile::tempdir().unwrap();
    let probe_path = dir.path().join("probe.sock");
    let control_path = dir.path().join("control.sock");

    let probe_listener = UnixListener::bind(&probe_path).unwrap();
    let control_listener = UnixListener::bind(&control_path).unwrap();

    let probe_thread = std::thread::spawn(move || {
        let (mut stream, _) = probe_listener.accept().unwrap();
        let mut reader = BufReader::new(&mut stream);
        let mut req_line = String::new();
        reader.read_line(&mut req_line).unwrap();
        assert!(req_line.starts_with("GET /healthz "));
        loop {
            let mut h = String::new();
            reader.read_line(&mut h).unwrap();
            if h.trim().is_empty() {
                break;
            }
        }
        let body =
            r#"{"ok":true,"machineId":"m-1","pid":123,"cliVersion":"0.1.0","homeDir":"/tmp"}"#;
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            body.len(),
            body
        )
        .unwrap();
    });

    let control_thread = std::thread::spawn(move || {
        let (mut stream, _) = control_listener.accept().unwrap();
        let mut reader = BufReader::new(&mut stream);
        let mut saw_token = false;
        loop {
            let mut h = String::new();
            reader.read_line(&mut h).unwrap();
            if h.to_ascii_lowercase()
                .starts_with("x-lody-local-token: secret-token")
            {
                saw_token = true;
            }
            if h.trim().is_empty() {
                break;
            }
        }
        assert!(saw_token);
        let ndjson = concat!(
            "{\"kind\":\"response\",\"response\":{\"type\":\"session/create_ack\",\"sessionId\":\"s-1\"}}\n",
            "{\"kind\":\"response\",\"response\":{\"type\":\"session/create_response\",\"sessionId\":\"s-1\",\"success\":true}}\n",
            "{\"kind\":\"complete\"}\n"
        );
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nContent-Length: {}\r\n\r\n{}",
            ndjson.len(),
            ndjson
        )
        .unwrap();
    });

    let run_file = DaemonRunFile {
        pid: 123,
        socket_path: probe_path.to_string_lossy().into_owned(),
        control_socket_path: control_path.to_string_lossy().into_owned(),
        version: "0.1.0".to_string(),
        started_at: "2026-11-22T00:00:00Z".to_string(),
        token: Some("secret-token".to_string()),
        data_plane_socket_path: None,
    };
    let client = LocalIpcClient::from_run_file(&run_file);
    let health = client.probe_health().unwrap();
    assert_eq!(health["machineId"], "m-1");

    let frames = client
        .session_control(&json!({ "type": "session/create", "sessionId": "s-1" }))
        .unwrap();
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[1]["success"], true);

    probe_thread.join().unwrap();
    control_thread.join().unwrap();
}

#[test]
fn runs_live_target_and_optional_differential_conformance_when_configured() {
    let bin = scripted_acp_binary();
    let cfg = lody_env::ConformanceEnv::from_process();

    if let Some(single) = TargetBinary::parse_opt(cfg.single_bin.as_deref()) {
        let outcomes = run_all_business_scenarios(&single, &bin)
            .expect("single-target business conformance suite failed");
        assert_eq!(outcomes.len(), 6);
    }

    if let (Some(baseline), Some(candidate)) = (
        TargetBinary::parse_opt(cfg.baseline_bin.as_deref()),
        TargetBinary::parse_opt(cfg.candidate_bin.as_deref()),
    ) {
        run_differential_suite(&baseline, &candidate, &bin)
            .expect("A/B differential business conformance failed");
        run_shared_data_dir_handoff(&baseline, &candidate, &bin)
            .expect("shared LODY_DATA_DIR Node->Rust->Node handoff failed");
    }
}

#[cfg(unix)]
mod e2ee_sorbet_ipc_conformance {
    use async_trait::async_trait;
    use lody_agent::{
        SorbetAvailableModel, SorbetControlCommand, SorbetControlPort, SorbetControlResult,
        SorbetCredentialSummary, SorbetCustomProvider, SorbetCustomProviderProtocol,
        SorbetHostSettings, SorbetPermissionModeCeiling, SorbetSandboxMode, SorbetStoreMirror,
        StoreMirrorSink, StoreMirrorSubscription,
    };
    use lody_app::{ApplicationService, RemoteE2eeRpcEnvelope};
    use lody_core::{
        E2EE_LOCAL_ONLY_METHODS, ExecutionIntentSubject, IntentKind, MACHINE_SHARING_V4_DOMAIN,
        MACHINE_SHARING_V4_VERSION, MachineSharingHead, MachineSharingHeadStatus,
        MachineSharingOuterEnvelope, MachineSharingPolicyBody, MachineSharingReadHeadReply,
        MachineSharingScope, MachineSharingV4, RpcSecretRecipientV2, canonical_intent_digest,
        encrypt_rpc_secret_v2, seal_machine_sharing_frame_v1_with_nonce,
    };
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_entry::{DaemonRunMetadata, send_unix_http, serve_local_daemon_with_data_plane};
    use lody_ports::{
        AcpEventSink, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec, AdmissionVerdict,
        AdmittedTurnInput, ArtifactRegistryPort, ClockPort, DataPlaneDelta, DataPlaneRoom,
        DataPlaneSyncPort, DiffCaptureScope, DiffStorePort, HistoryPort, HistoryTurnRecord,
        InboxStorePort, InstalledArtifact, LocalProjectId, LocalProjectRecord, MachineId,
        ManagedArtifactSource, PermissionDecision, PortError, PortResult, ProjectStorePort,
        SequentialIdGenerator, SessionId, StaticMachineIdentity, SteerVerdict, StorageLeaseMode,
        SubmissionStage, TurnDiffSummary, TurnId, UnavailableAutomationSandbox,
        UnavailableAutomationStore, UnavailableGithubPollerClient, UnavailablePrPollerStore,
        UnavailablePtyPort, UnavailableScheduleLedger, UnavailableScheduleRepo, UserId,
        VirtualClock, WorkspaceId, WorktreeLease, WorktreePort,
    };
    use lody_runtime::{
        DaemonDependencies, DaemonRuntime, E2eeLedgerDeviceRecord, E2eeWorkspaceTrustState,
        InMemoryE2eeWorkspaceTrust, sorbet_rpc_secret_context,
    };
    use loro_e2ee_core::ProtocolProfile;
    use loro_e2ee_core::content::CONTENT_NONCE_BYTES;
    use loro_e2ee_core::pq_sig::{
        RND_LEN, composite_sign, derive_control_public_key, derive_device_id,
        derive_device_p384_key, ed25519_public_key,
    };
    use loro_e2ee_core::xwing_hpke::derive_public_key as xwing_derive_pk;
    use serde_json::{Value, json};
    use sha2::{Digest, Sha256};
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    #[derive(Default)]
    struct ConfInbox;
    impl InboxStorePort for ConfInbox {
        fn store_name(&self) -> &'static str {
            "conf"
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
    struct ConfHistory;
    impl HistoryPort for ConfHistory {
        fn backend_name(&self) -> &'static str {
            "conf"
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
    struct ConfProjects;
    impl ProjectStorePort for ConfProjects {
        fn register_project(&self, _: &str, _: &Path) -> PortResult<LocalProjectRecord> {
            Err(PortError::capability_unavailable("projects"))
        }
        fn get_project(&self, _: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
            Ok(None)
        }
        fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
            Ok(Vec::new())
        }
    }

    #[derive(Default)]
    struct ConfDiffs;
    impl DiffStorePort for ConfDiffs {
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

    struct ConfArtifacts(ManagedArtifactSource);
    impl ArtifactRegistryPort for ConfArtifacts {
        fn source(&self) -> &ManagedArtifactSource {
            &self.0
        }
        fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
            Err(PortError::capability_unavailable("artifacts"))
        }
    }

    struct ConfSession;
    impl AcpSessionPort for ConfSession {
        fn acp_session_id(&self) -> &str {
            "conf"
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

    struct ConfAcp;
    impl AcpLauncherPort for ConfAcp {
        fn max_concurrent_starts(&self) -> usize {
            1
        }
        fn launch_session(
            &self,
            _: &AcpSpawnSpec,
            _: Arc<dyn AcpEventSink>,
        ) -> PortResult<Box<dyn AcpSessionPort>> {
            Ok(Box::new(ConfSession))
        }
    }

    struct ConfWorktree;
    impl WorktreePort for ConfWorktree {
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

    #[derive(Default)]
    struct ConfSorbetControl {
        commands: Mutex<Vec<SorbetControlCommand>>,
        mirror: Mutex<Option<SorbetStoreMirror>>,
        sinks: Mutex<Vec<Arc<dyn StoreMirrorSink>>>,
    }

    impl ConfSorbetControl {
        fn recorded(&self) -> Vec<SorbetControlCommand> {
            self.commands.lock().expect("commands").clone()
        }
    }

    #[async_trait]
    impl SorbetControlPort for ConfSorbetControl {
        async fn execute(&self, command: SorbetControlCommand) -> PortResult<SorbetControlResult> {
            let serialized =
                serde_json::to_string(&command).expect("serialize SorbetControlCommand");
            assert!(
                !serialized.contains("configId") && !serialized.contains("config_id"),
                "SorbetControlCommand must never carry config_id: {serialized}"
            );
            self.commands
                .lock()
                .expect("commands")
                .push(command.clone());
            match command {
                SorbetControlCommand::ProvidersCreate { provider } => {
                    let created = SorbetCustomProvider {
                        id: "custom-conf-1".to_string(),
                        name: provider.name,
                        protocol: provider.protocol,
                        base_url: provider.base_url,
                        models: provider.models,
                    };
                    let snapshot = SorbetStoreMirror {
                        credentials: vec![SorbetCredentialSummary {
                            provider_id: "custom-conf-1".to_string(),
                            credential_type: "api_key".to_string(),
                        }],
                        providers: vec![created.clone()],
                        models: vec![SorbetAvailableModel {
                            selector: "custom-conf-1/gpt-5".to_string(),
                            provider_id: "custom-conf-1".to_string(),
                            model_id: "gpt-5".to_string(),
                            display_name: "GPT-5".to_string(),
                        }],
                    };
                    *self.mirror.lock().expect("mirror") = Some(snapshot.clone());
                    let sinks = self.sinks.lock().expect("sinks").clone();
                    for sink in sinks {
                        sink.on_store_mirror_changed(snapshot.clone());
                    }
                    Ok(SorbetControlResult::ProvidersCreate { provider: created })
                }
                SorbetControlCommand::HostSettingsGet { .. } => {
                    Ok(SorbetControlResult::HostSettingsGet {
                        settings: SorbetHostSettings {
                            sandbox_mode: Some(SorbetSandboxMode::WorkspaceWrite),
                            permission_mode_ceiling: Some(SorbetPermissionModeCeiling::Auto),
                            ..Default::default()
                        },
                    })
                }
                other => Err(PortError::capability_unavailable(&format!(
                    "unexpected test command: {other:?}"
                ))),
            }
        }

        async fn read_store_mirror(&self) -> PortResult<Option<SorbetStoreMirror>> {
            Ok(self.mirror.lock().expect("mirror").clone())
        }

        async fn subscribe_store_mirror(
            &self,
            sink: Arc<dyn StoreMirrorSink>,
        ) -> PortResult<StoreMirrorSubscription> {
            self.sinks.lock().expect("sinks").push(sink);
            Ok(StoreMirrorSubscription::noop())
        }
    }

    struct Keys {
        seed: [u8; 32],
        device_id: [u8; 32],
        signing_pk: Vec<u8>,
        ctrl_pk: Vec<u8>,
        enc_pk: Vec<u8>,
        tr_pk: Vec<u8>,
    }

    fn make_keys(byte: u8) -> Keys {
        let profile = ProtocolProfile::lody_v1();
        let seed = [byte; 32];
        let enc_seed = [byte.wrapping_add(0x40); 32];
        let tr_seed = [byte.wrapping_add(0x80); 32];
        let ctrl_pk = derive_control_public_key(&seed, &profile);
        let p384 = derive_device_p384_key(&seed, &profile);
        let enc_pk = xwing_derive_pk(&enc_seed).expect("xwing pk");
        let tr_pk = ed25519_public_key(&tr_seed);
        let device_id = derive_device_id(&profile, &ctrl_pk, p384.public_key(), &enc_pk, &tr_pk);
        Keys {
            seed,
            device_id,
            signing_pk: p384.public_key().to_vec(),
            ctrl_pk: ctrl_pk.to_vec(),
            enc_pk: enc_pk.to_vec(),
            tr_pk: tr_pk.to_vec(),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn sign_intent(
        keys: &Keys,
        genesis: [u8; 32],
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
        scope: &str,
        request_id: &str,
        method: &str,
        params: &Value,
        ledger_position: u64,
        ledger_head: [u8; 32],
    ) -> String {
        let profile = ProtocolProfile::lody_v1();
        let content_digest = canonical_intent_digest(&json!({
            "v": 1,
            "method": method,
            "params": params,
        }))
        .expect("canonical digest");
        ExecutionIntentSubject {
            kind: IntentKind::MemberMessage,
            genesis,
            workspace_id: workspace_id.0.clone(),
            target_machine_id: machine_id.0.clone(),
            scope: scope.to_string(),
            message_id: request_id.to_string(),
            content_digest,
            ledger_position,
            ledger_head,
        }
        .sign_record_with_device_seed(&keys.seed, keys.device_id, &profile)
        .expect("sign intent")
        .encode_base64url()
        .expect("encode intent")
    }

    fn signed_policy(
        owner: &Keys,
        scope: &MachineSharingScope,
        revision: u64,
        previous_digest: Option<String>,
        shared_with_team: bool,
    ) -> (MachineSharingHead, MachineSharingV4) {
        let profile = ProtocolProfile::lody_v1();
        let req_id = hex::encode([revision as u8; 16]);
        let body = MachineSharingPolicyBody {
            scope: scope.clone(),
            revision,
            previous_digest: previous_digest.clone(),
            shared_with_team,
            projects: Vec::new(),
            signer: hex::encode(owner.device_id),
            issued_at: 1_760_000_000_000 + revision,
            request_id: req_id.clone(),
            sessions: Vec::new(),
        };
        let policy_bytes = body.encode_cbor().expect("cbor");
        let sig = composite_sign(
            &owner.seed,
            &profile,
            &[0u8; RND_LEN],
            MACHINE_SHARING_V4_DOMAIN,
            &policy_bytes,
        )
        .expect("sign policy");
        let outer = MachineSharingOuterEnvelope {
            policy_bytes,
            control_public_key: owner.ctrl_pk.clone(),
            device_signing_public_key: owner.signing_pk.clone(),
            encryption_public_key: owner.enc_pk.clone(),
            transport_public_key: owner.tr_pk.clone(),
            composite_signature: sig.to_vec(),
        };
        let p384 = derive_device_p384_key(&owner.seed, &profile);
        let epoch_key = [0x42u8; 32];
        let frame = seal_machine_sharing_frame_v1_with_nonce(
            scope,
            1,
            &epoch_key,
            &owner.device_id,
            p384.private_scalar().as_slice(),
            &outer,
            &[revision as u8; CONTENT_NONCE_BYTES],
        )
        .expect("seal machine sharing frame content-v1");
        let digest = hex::encode(Sha256::digest(&frame));
        (
            MachineSharingHead {
                scope: scope.clone(),
                status: MachineSharingHeadStatus::Active,
                revision,
                digest: Some(digest.clone()),
            },
            MachineSharingV4 {
                version: MACHINE_SHARING_V4_VERSION,
                scope: scope.clone(),
                revision,
                digest,
                previous_digest,
                request_id: req_id,
                frame_hex: hex::encode(frame),
            },
        )
    }

    pub fn e2ee_remote_rpc_sorbet_ipc_conformance_end_to_end() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("tokio mt runtime");
        let tmp = tempfile::tempdir().expect("tempdir");
        let data_dir = tmp.path().join("data");
        let home_dir = tmp.path().join("home");
        std::fs::create_dir_all(&data_dir).expect("mkdir data");
        std::fs::create_dir_all(&home_dir).expect("mkdir home");

        let machine_id = MachineId("machine-conf-e2ee".to_string());
        let workspace_id = WorkspaceId("ws-conf-e2ee".to_string());
        let hub = LoroEngineHub::open_dir(&data_dir, machine_id.clone()).expect("open hub");
        let genesis = [0xAA; 32];
        let hub_seed = [0x09u8; 32];
        hub.configure_workspace_e2ee(&workspace_id, genesis, hub_seed, &[])
            .expect("configure workspace e2ee");
        let engine = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));

        let owner = make_keys(0x21);
        let member = make_keys(0x22);
        let owner_membership_id = hex::encode([0x22u8; 16]);
        let member_membership_id = hex::encode([0x33u8; 16]);
        let ledger_position = 11;
        let ledger_head = [0xBB; 32];
        let generation = hex::encode([0xACu8; 32]);

        let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
        trust.set_workspace_trust(E2eeWorkspaceTrustState {
            workspace_id: workspace_id.clone(),
            genesis,
            owner_membership_id: owner_membership_id.clone(),
            generation: generation.clone(),
            protocol_profile: ProtocolProfile::lody_v1(),
        });
        trust.insert_epoch_key(
            workspace_id.clone(),
            1,
            zeroize::Zeroizing::new([0x42u8; 32]),
        );
        trust.upsert_device(
            workspace_id.clone(),
            E2eeLedgerDeviceRecord {
                device_id: owner.device_id,
                membership_id: owner_membership_id.clone(),
                user_id: UserId("u-owner".to_string()),
                is_owner: true,
                is_recovery: false,
                revoked: false,
                signing_public_key: owner.signing_pk.clone(),
            },
        );
        trust.upsert_device(
            workspace_id.clone(),
            E2eeLedgerDeviceRecord {
                device_id: member.device_id,
                membership_id: member_membership_id,
                user_id: UserId("u-member".to_string()),
                is_owner: false,
                is_recovery: false,
                revoked: false,
                signing_public_key: member.signing_pk.clone(),
            },
        );
        trust.insert_ledger_head(workspace_id.clone(), ledger_position, ledger_head);

        let rpc_seed = [0x6D; 32];
        let recipient =
            RpcSecretRecipientV2::from_seed_and_key_id(rpc_seed, "rpc-k-conf".to_string())
                .expect("create recipient");
        trust.insert_rpc_secret_seed(
            workspace_id.clone(),
            recipient.public_key().key_id.clone(),
            zeroize::Zeroizing::new(rpc_seed),
        );

        let scope = MachineSharingScope {
            workspace_id: workspace_id.clone(),
            genesis_hash: hex::encode(genesis),
            machine_id: machine_id.clone(),
            owner_membership_id,
            generation: generation.clone(),
        };
        let (head, policy) = signed_policy(&owner, &scope, 1, None, false);
        trust
            .set_machine_sharing_head(
                &scope,
                MachineSharingReadHeadReply::Active {
                    scope: scope.clone(),
                    revision: head.revision,
                    digest: head.digest.expect("digest"),
                    inline_version: Some(Box::new(policy)),
                },
            )
            .expect("set machine sharing head");

        // Seed Machine Flock with a valid Sorbet configId bound to this machine.
        let mut seed_flock =
            flock::Flock::create(flock::FormatConfig::v1(), "seed").expect("flock");
        seed_flock
            .put(
                vec![json!("agentConfig"), json!("cfg-conf-1")],
                json!({
                    "id": "cfg-conf-1",
                    "machineId": machine_id.0,
                    "cliType": "builtin",
                    "agentType": "sorbet",
                    "name": "Sorbet",
                }),
                None,
            )
            .expect("put config");
        let seed_bundle = seed_flock.export_json(None, None, None);
        hub.import_room_delta(
            &workspace_id,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:{}", workspace_id.0, machine_id.0),
            },
            DataPlaneDelta::FlockJson {
                bundle: serde_json::to_value(&seed_bundle).expect("seed bundle json"),
            },
        )
        .expect("import seed flock");
        // An encrypted workspace reads this machine's own agent configs from its private store,
        // not from the synced Machine Flock.
        let saved = DataPlaneSyncPort::control_machine_agents_with_capabilities(
            hub.as_ref(),
            &workspace_id,
            json!({
                "action": "save",
                "operationId": "00000000-0000-4000-8000-000000000001",
                "expectedRevision": null,
                "config": {
                    "id": "cfg-conf-1",
                    "machineId": machine_id.0,
                    "cliType": "builtin",
                    "agentType": "sorbet",
                    "name": "Sorbet",
                    "env": {},
                },
            }),
            &["machineAgentConfig"],
        )
        .expect("save sorbet config");
        assert_eq!(saved["ok"], true, "{saved}");

        let sorbet = Arc::new(ConfSorbetControl::default());
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let runtime = DaemonRuntime::new(DaemonDependencies {
            machine_id: machine_id.clone(),
            identity: Arc::new(StaticMachineIdentity(machine_id.clone())),
            default_cwd: tmp.path().to_path_buf(),
            shell_command: ("/bin/sh".to_string(), vec![]),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine,
            history: Arc::new(ConfHistory),
            inbox: Arc::new(ConfInbox),
            projects: Arc::new(ConfProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::new(UnavailableAutomationStore),
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            diff_store: Arc::new(ConfDiffs),
            artifacts: Arc::new(ConfArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(ConfAcp),
            pty: Arc::new(UnavailablePtyPort),
            worktree: Arc::new(ConfWorktree),
            backend: None,
            clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
            ids: Arc::new(SequentialIdGenerator::default()),
        })
        .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>)
        .with_e2ee_trust(Arc::clone(&trust) as Arc<dyn lody_runtime::E2eeWorkspaceTrustPort>)
        .with_sorbet_control(Arc::clone(&sorbet) as Arc<dyn SorbetControlPort>);
        runtime
            .store_mirror_sink()
            .register_workspace(workspace_id.clone());

        let service: Arc<dyn ApplicationService> = Arc::new(runtime.clone());
        let dp: Arc<dyn DataPlaneSyncPort> = Arc::clone(&hub) as _;
        let runtime_bg = runtime.clone();
        let data_dir_srv = data_dir.clone();
        let home_dir_srv = home_dir.clone();
        let srv_handle = rt.spawn(async move {
            rt_start_mirror(&runtime_bg).await;
            serve_local_daemon_with_data_plane(
                &data_dir_srv,
                &home_dir_srv,
                "default",
                "0.1.0-conf",
                false,
                service,
                Some(dp),
            )
            .await
        });

        // Wait up to 3s for daemon.json to appear.
        let mut meta = None;
        for _ in 0..150 {
            if let Some(m) = DaemonRunMetadata::read(&data_dir) {
                meta = Some(m);
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let meta = meta.expect("daemon.json must be written");
        let ctrl_sock = PathBuf::from(&meta.control_socket_path);
        let token = meta.token.as_deref();

        // 1. Happy path: POST /e2ee-remote-rpc sorbet/providers-create with valid ExecutionIntentV2 + rpc-secret v2.
        let req_id = "conf-req-create-1";
        let method = "sorbet/providers-create";
        let ctx = sorbet_rpc_secret_context(&workspace_id.0, &machine_id.0, method, req_id)
            .expect("rpc context");
        let sealed =
            encrypt_rpc_secret_v2(recipient.public_key(), "sk-ant-conformance-secret", &ctx)
                .expect("seal secret");
        let create_params = json!({
            "configId": "cfg-conf-1",
            "provider": {
                "name": "ConfProxy",
                "protocol": "anthropic-messages",
                "baseUrl": "https://api.conf.example/v1",
                "models": [{ "id": "gpt-5", "name": "GPT-5" }]
            },
            "apiKey": sealed,
        });
        let intent = sign_intent(
            &owner,
            genesis,
            &workspace_id,
            &machine_id,
            &machine_id.0,
            req_id,
            method,
            &create_params,
            ledger_position,
            ledger_head,
        );
        let envelope = RemoteE2eeRpcEnvelope {
            workspace_id: workspace_id.clone(),
            machine_id: machine_id.clone(),
            request_id: req_id.to_string(),
            method: method.to_string(),
            params: create_params.clone(),
            requester_device_id_hex: hex::encode(owner.device_id),
            e2ee_intent: Some(intent),
        };
        let (status, body) = send_unix_http(
            &ctrl_sock,
            "POST",
            "/e2ee-remote-rpc",
            token,
            Some(&serde_json::to_value(&envelope).expect("envelope json")),
        )
        .expect("http request");
        assert_eq!(status, 200, "expected 200 OK, got {status}: {body}");
        let parsed: Value = serde_json::from_str(&body).expect("json body");
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["result"]["type"], "sorbet/providers-create");
        assert_eq!(parsed["result"]["provider"]["id"], "custom-conf-1");

        let cmds = sorbet.recorded();
        assert_eq!(cmds.len(), 1);
        match &cmds[0] {
            SorbetControlCommand::ProvidersCreate { provider } => {
                assert_eq!(provider.name, "ConfProxy");
                assert_eq!(
                    provider.protocol,
                    SorbetCustomProviderProtocol::AnthropicMessages
                );
            }
            other => panic!("unexpected command: {other:?}"),
        }

        // Verify Machine Flock now has sanitized sorbetStore providers without any secret fields.
        let room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", workspace_id.0, machine_id.0),
        };
        let delta = hub
            .export_room_delta(&workspace_id, &room, None)
            .expect("export room");
        let Some(DataPlaneDelta::FlockJson { bundle }) = delta.payload else {
            panic!("expected FlockJson");
        };
        let bundle_str = serde_json::to_string(&bundle).expect("bundle str");
        assert!(bundle_str.contains("custom-conf-1"));
        assert!(!bundle_str.contains("sk-ant-conformance-secret"));
        assert!(!bundle_str.contains("apiKey"));

        // 2. Reject invalid configId over HTTP IPC.
        let bad_cfg_params = json!({
            "configId": "missing-cfg",
            "provider": create_params["provider"],
        });
        let bad_cfg_intent = sign_intent(
            &owner,
            genesis,
            &workspace_id,
            &machine_id,
            &machine_id.0,
            "conf-bad-cfg",
            "sorbet/providers-create",
            &bad_cfg_params,
            ledger_position,
            ledger_head,
        );
        let (st_cfg, _) = send_unix_http(
            &ctrl_sock,
            "POST",
            "/e2ee-remote-rpc",
            token,
            Some(
                &serde_json::to_value(&RemoteE2eeRpcEnvelope {
                    workspace_id: workspace_id.clone(),
                    machine_id: machine_id.clone(),
                    request_id: "conf-bad-cfg".to_string(),
                    method: "sorbet/providers-create".to_string(),
                    params: bad_cfg_params,
                    requester_device_id_hex: hex::encode(owner.device_id),
                    e2ee_intent: Some(bad_cfg_intent),
                })
                .expect("json"),
            ),
        )
        .expect("http");
        assert!(st_cfg >= 400, "invalid configId must fail, got {st_cfg}");

        // 3. Reject legacy v1 rpc-secret envelope over HTTP IPC.
        let v1_params = json!({
            "configId": "cfg-conf-1",
            "provider": {
                "name": "ConfProxy",
                "protocol": "anthropic-messages",
                "baseUrl": "https://api.conf.example/v1",
                "models": []
            },
            "apiKey": {
                "type": "rpc-secret-envelope-v1",
                "algorithm": "ECDH-P256-AES-256-GCM",
                "keyId": "k1",
                "ephemeralPublicKey": { "kty": "EC", "crv": "P-256", "x": "AA", "y": "BB" },
                "ciphertext": "AAAA"
            }
        });
        let v1_intent = sign_intent(
            &owner,
            genesis,
            &workspace_id,
            &machine_id,
            &machine_id.0,
            "conf-v1",
            "sorbet/providers-create",
            &v1_params,
            ledger_position,
            ledger_head,
        );
        let (st_v1, _) = send_unix_http(
            &ctrl_sock,
            "POST",
            "/e2ee-remote-rpc",
            token,
            Some(
                &serde_json::to_value(&RemoteE2eeRpcEnvelope {
                    workspace_id: workspace_id.clone(),
                    machine_id: machine_id.clone(),
                    request_id: "conf-v1".to_string(),
                    method: "sorbet/providers-create".to_string(),
                    params: v1_params,
                    requester_device_id_hex: hex::encode(owner.device_id),
                    e2ee_intent: Some(v1_intent),
                })
                .expect("json"),
            ),
        )
        .expect("http");
        assert!(st_v1 >= 400, "legacy v1 rpc-secret must fail, got {st_v1}");

        // 4. Reject tampered ExecutionIntentV2 over HTTP IPC.
        let mut bad_intent = envelope.clone();
        bad_intent.request_id = "conf-tampered".to_string();
        let (st_intent, _) = send_unix_http(
            &ctrl_sock,
            "POST",
            "/e2ee-remote-rpc",
            token,
            Some(&serde_json::to_value(&bad_intent).expect("json")),
        )
        .expect("http");
        assert!(
            st_intent >= 400,
            "tampered ExecutionIntentV2 must fail, got {st_intent}"
        );

        // 5. Reject all 10 E2eeLocalOnlyMethod methods over HTTP IPC.
        for (idx, local_method) in E2EE_LOCAL_ONLY_METHODS.iter().enumerate() {
            let m = local_method.as_str();
            let rid = format!("conf-local-only-{idx}");
            let sig = sign_intent(
                &owner,
                genesis,
                &workspace_id,
                &machine_id,
                &machine_id.0,
                &rid,
                m,
                &json!({}),
                ledger_position,
                ledger_head,
            );
            let (st_local, _) = send_unix_http(
                &ctrl_sock,
                "POST",
                "/e2ee-remote-rpc",
                token,
                Some(
                    &serde_json::to_value(&RemoteE2eeRpcEnvelope {
                        workspace_id: workspace_id.clone(),
                        machine_id: machine_id.clone(),
                        request_id: rid,
                        method: m.to_string(),
                        params: json!({}),
                        requester_device_id_hex: hex::encode(owner.device_id),
                        e2ee_intent: Some(sig),
                    })
                    .expect("json"),
                ),
            )
            .expect("http");
            assert!(st_local >= 400, "{m} must fail closed, got {st_local}");
        }

        // 6. Reject non-owner member host-settings-get call under owner-only MachineSharingV4.
        let member_intent = sign_intent(
            &member,
            genesis,
            &workspace_id,
            &machine_id,
            &machine_id.0,
            "conf-member-deny",
            "sorbet/host-settings-get",
            &json!({ "configId": "cfg-conf-1" }),
            ledger_position,
            ledger_head,
        );
        let (st_mem, _) = send_unix_http(
            &ctrl_sock,
            "POST",
            "/e2ee-remote-rpc",
            token,
            Some(
                &serde_json::to_value(&RemoteE2eeRpcEnvelope {
                    workspace_id: workspace_id.clone(),
                    machine_id: machine_id.clone(),
                    request_id: "conf-member-deny".to_string(),
                    method: "sorbet/host-settings-get".to_string(),
                    params: json!({ "configId": "cfg-conf-1" }),
                    requester_device_id_hex: hex::encode(member.device_id),
                    e2ee_intent: Some(member_intent),
                })
                .expect("json"),
            ),
        )
        .expect("http");
        assert_eq!(
            st_mem, 403,
            "member call under owner-only policy must return 403"
        );

        srv_handle.abort();
        rt.block_on(runtime.shutdown());
    }

    async fn rt_start_mirror(runtime: &DaemonRuntime) {
        runtime
            .start_sorbet_store_mirror()
            .await
            .expect("start sorbet store mirror");
    }
}

#[cfg(unix)]
#[test]
fn runs_e2ee_remote_rpc_sorbet_ipc_conformance() {
    e2ee_sorbet_ipc_conformance::e2ee_remote_rpc_sorbet_ipc_conformance_end_to_end();
}

#[tokio::test(flavor = "current_thread")]
async fn ts_fenced_submitting_handoff_to_rust_actor_runs_only_new_send_chat_across_restarts() {
    use lody_app::{
        AppCommand, MachineId, SessionId, TurnId, UserId, VerifiedPrincipal, WorkspaceId,
    };
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_ports::{
        AcpEventSink, AcpInboundEvent, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec,
        ArtifactRegistryPort, DiffCaptureScope, DiffStorePort, EnginePort, HistoryPort,
        HistoryTurnRecord, InboxStorePort, InstalledArtifact, LocalProjectId, LocalProjectRecord,
        ManagedArtifactSource, PermissionDecision, PortError, PortResult, ProjectStorePort,
        SequentialIdGenerator, SessionMetaSnapshot, SessionRunStatus, StaticMachineIdentity,
        SteerVerdict, StorageLeaseMode, TurnDiffSummary, UnavailableAutomationSandbox,
        UnavailableAutomationStore, UnavailableGithubPollerClient, UnavailablePrPollerStore,
        UnavailablePtyPort, UnavailableScheduleLedger, UnavailableScheduleRepo, VirtualClock,
        WorktreeLease, WorktreePort,
    };
    use lody_runtime::{DaemonDependencies, DaemonRuntime};
    use lody_sqlite::{SqliteDataLayout, SqliteStore};
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};
    use tokio::sync::watch;

    struct WatchSignal {
        tx: watch::Sender<u64>,
    }
    impl Default for WatchSignal {
        fn default() -> Self {
            Self {
                tx: watch::channel(0).0,
            }
        }
    }
    impl WatchSignal {
        fn signal(&self) {
            self.tx.send_modify(|n| *n += 1);
        }
        async fn wait_for_len<T>(signal: &Self, lock: &Mutex<Vec<T>>, target: usize) {
            tokio::time::timeout(Duration::from_secs(2), async {
                let mut rx = signal.tx.subscribe();
                loop {
                    if lock.lock().expect("lock").len() >= target {
                        return;
                    }
                    if rx.changed().await.is_err() {
                        panic!("watch closed");
                    }
                }
            })
            .await
            .expect("timed out waiting for prompt");
        }
    }

    #[derive(Default)]
    struct RecAcp {
        prompts: Mutex<Vec<String>>,
        notify: WatchSignal,
    }
    struct RecSession {
        state: Arc<RecAcp>,
        sink: Arc<dyn AcpEventSink>,
    }
    impl AcpSessionPort for RecSession {
        fn acp_session_id(&self) -> &str {
            "acp_ts_fence_conf"
        }
        fn send_prompt(&self, prompt: &str) -> PortResult<()> {
            self.state
                .prompts
                .lock()
                .expect("prompts")
                .push(prompt.to_string());
            self.state.notify.signal();
            self.sink.on_acp_event(AcpInboundEvent::MessageChunk {
                text: format!("ack:{prompt}"),
            });
            self.sink.on_acp_event(AcpInboundEvent::PromptFinished {
                stop_reason: "end_turn".to_string(),
            });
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
    struct RecLauncher(Arc<RecAcp>);
    impl AcpLauncherPort for RecLauncher {
        fn max_concurrent_starts(&self) -> usize {
            1
        }
        fn launch_session(
            &self,
            _: &AcpSpawnSpec,
            sink: Arc<dyn AcpEventSink>,
        ) -> PortResult<Box<dyn AcpSessionPort>> {
            Ok(Box::new(RecSession {
                state: Arc::clone(&self.0),
                sink,
            }))
        }
    }

    #[derive(Default)]
    struct ConfHistory(Mutex<Vec<HistoryTurnRecord>>);
    impl HistoryPort for ConfHistory {
        fn backend_name(&self) -> &'static str {
            "conf"
        }
        fn is_user_turn_durable(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            tid: &TurnId,
        ) -> PortResult<bool> {
            Ok(self
                .0
                .lock()
                .expect("hist")
                .iter()
                .any(|r| &r.turn_id == tid))
        }
        fn read_session_turns(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Vec<HistoryTurnRecord>> {
            Ok(self.0.lock().expect("hist").clone())
        }
        fn upsert_turn_record(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            rec: &HistoryTurnRecord,
        ) -> PortResult<()> {
            let mut g = self.0.lock().expect("hist");
            if let Some(pos) = g.iter().position(|r| r.turn_id == rec.turn_id) {
                g[pos] = rec.clone();
            } else {
                g.push(rec.clone());
            }
            Ok(())
        }
    }
    struct NoopProjects;
    impl ProjectStorePort for NoopProjects {
        fn register_project(&self, _: &str, _: &Path) -> PortResult<LocalProjectRecord> {
            Err(PortError::capability_unavailable("projects"))
        }
        fn get_project(&self, _: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
            Ok(None)
        }
        fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
            Ok(Vec::new())
        }
    }
    struct NoopDiffs;
    impl DiffStorePort for NoopDiffs {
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
    struct NoopArtifacts(ManagedArtifactSource);
    impl ArtifactRegistryPort for NoopArtifacts {
        fn source(&self) -> &ManagedArtifactSource {
            &self.0
        }
        fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
            Err(PortError::capability_unavailable("artifacts"))
        }
    }
    struct NoopWorktree;
    impl WorktreePort for NoopWorktree {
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

    let tmp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("mach_ts_handoff_conf".to_string());
    let ws = WorkspaceId("ws_ts_handoff_conf".to_string());
    let sid = SessionId("00000000-0000-4000-8000-000000000781".to_string());
    let uid = UserId("u_ts_handoff_conf".to_string());
    let layout = SqliteDataLayout::with_machine_id(tmp.path(), &mid.0);

    // Seed DB with TS `inbox.accept -> begin -> prepare -> fence` state (submitting + active_execution).
    drop(SqliteStore::open(layout.clone()).expect("init db"));
    {
        let conn = rusqlite::Connection::open(layout.operations_db()).expect("open sql");
        conn.execute(
            "INSERT INTO inbox_modes (workspace_id, owner, protocol) VALUES (?1, 'ts-host-1', 2)",
            rusqlite::params![&ws.0],
        )
        .expect("mode");
        conn.execute(
            "INSERT INTO inbox_sessions
             (workspace_id, session_id, user_id, revision, paused, blocked, active_execution, active_input, last_chain_depth)
             VALUES (?1, ?2, ?3, 1, 0, 0, 'exec_ts_handoff', 't_old_ts_fenced', 0)",
            rusqlite::params![&ws.0, &sid.0, &uid.0],
        )
        .expect("session");
        conn.execute(
            "INSERT INTO inbox_inputs
             (workspace_id, session_id, user_id, input_id, kind, revision, canceled, finished)
             VALUES (?1, ?2, ?3, 't_old_ts_fenced', 'human', 1, 0, 0)",
            rusqlite::params![&ws.0, &sid.0, &uid.0],
        )
        .expect("input");
        conn.execute(
            "INSERT INTO inbox_results
             (sequence, workspace_id, session_id, user_id, operation_id, operation_kind,
              source_turn_id, chain_depth, completion_json, automatic_eligible, claim, consumed)
             VALUES (1, ?1, ?2, ?3, 'op_ts_handoff_1', 'delegated_task', 't_child', 0,
                     '{\"type\":\"result\",\"value\":{\"items\":[]}}', 1, 'ts-fenced-uuid', 0)",
            rusqlite::params![&ws.0, &sid.0, &uid.0],
        )
        .expect("result");
        conn.execute(
            "INSERT INTO inbox_batches
             (batch_id, workspace_id, session_id, user_id, input_id, kind, config_json,
              revision, owner, watermark, member_count, chain_depth, state, cause)
             VALUES ('ts-fenced-uuid', ?1, ?2, ?3, 't_old_ts_fenced', 'human',
                     '{\"prompt\":\"OLD-FENCED-BATCH-BODY\"}', 1, 'ts-host-1', 1, 1, 0, 'submitting', NULL)",
            rusqlite::params![&ws.0, &sid.0, &uid.0],
        )
        .expect("batch");
        conn.execute(
            "INSERT INTO inbox_members (batch_id, sequence) VALUES ('ts-fenced-uuid', 1)",
            [],
        )
        .expect("member");
    }

    let build_runtime = |acp: Arc<RecAcp>, history: Arc<ConfHistory>, inbox: Arc<SqliteStore>| {
        let hub = LoroEngineHub::in_memory(mid.clone());
        let engine: Arc<dyn EnginePort> = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
        engine
            .upsert_session_meta(&SessionMetaSnapshot {
                workspace_id: ws.clone(),
                session_id: sid.clone(),
                root_session_id: sid.clone(),
                owner_user_id: uid.clone(),
                owner_machine_id: mid.clone(),
                deleted: false,
                local_project_id: None,
                base_branch: None,
                title: None,
                status: SessionRunStatus::Idle,
                queue_paused: false,
                queued_count: 0,
                agent_config_id: Some("default".to_string()),
                agent_config_fingerprint: None,
                latest_user_msg_id: None,
                last_handled_user_msg_id: None,
                linked_pull_requests: Vec::new(),
            })
            .expect("upsert meta");
        DaemonRuntime::with_settling_timeout(
            DaemonDependencies {
                machine_id: mid.clone(),
                identity: Arc::new(StaticMachineIdentity(mid.clone())),
                default_cwd: PathBuf::from("."),
                shell_command: ("/bin/sh".to_string(), Vec::new()),
                agent_env_builder: Arc::new(|_| BTreeMap::new()),
                terminal_env_builder: Arc::new(|_| BTreeMap::new()),
                storage_lease_mode: StorageLeaseMode::OnlineHost,
                storage_lease: None,
                engine,
                history,
                inbox,
                projects: Arc::new(NoopProjects),
                schedule_repo: Arc::new(UnavailableScheduleRepo),
                schedule_ledger: Arc::new(UnavailableScheduleLedger),
                automation_store: Arc::new(UnavailableAutomationStore),
                automation_sandbox: Arc::new(UnavailableAutomationSandbox),
                pr_poller_store: Arc::new(UnavailablePrPollerStore),
                github_poller: Arc::new(UnavailableGithubPollerClient),
                diff_store: Arc::new(NoopDiffs),
                artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
                acp: Arc::new(RecLauncher(acp)),
                pty: Arc::new(UnavailablePtyPort),
                worktree: Arc::new(NoopWorktree),
                backend: None,
                clock: Arc::new(VirtualClock::new(1_760_000_000_000)),
                ids: Arc::new(SequentialIdGenerator::default()),
            },
            Duration::from_millis(50),
        )
    };

    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(uid.clone()),
    };

    // Cold boot #1: send ONLY independent SendChat; ACP must see ONLY NEW-SYNTHETIC-CHAT.
    let inbox_1 = Arc::new(SqliteStore::open(layout.clone()).expect("open 1"));
    assert!(
        inbox_1
            .is_input_ended(&ws, &sid, &TurnId("t_old_ts_fenced".to_string()))
            .expect("ended")
    );
    let acp_1 = Arc::new(RecAcp::default());
    let history_1 = Arc::new(ConfHistory::default());
    let rt_1 = build_runtime(
        Arc::clone(&acp_1),
        Arc::clone(&history_1),
        Arc::clone(&inbox_1),
    );
    rt_1.execute_async(
        &caller,
        AppCommand::SendChat {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            turn_id: TurnId("t_new_chat".to_string()),
            custom_acp: None,
            mcp_server_ids: Vec::new(),
            prompt: "NEW-SYNTHETIC-CHAT".to_string(),
            mode_id: None,
            model_id: None,
        },
    )
    .await
    .expect("send new chat");
    WatchSignal::wait_for_len(&acp_1.notify, &acp_1.prompts, 1).await;
    tokio::time::timeout(Duration::from_secs(2), async {
        while !inbox_1
            .is_input_ended(&ws, &sid, &TurnId("t_new_chat".to_string()))
            .expect("ended new")
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("new chat settle");
    assert_eq!(
        acp_1.prompts.lock().expect("prompts").as_slice(),
        &["NEW-SYNTHETIC-CHAT".to_string()]
    );
    rt_1.shutdown().await;

    // Cold boot #2 on SAME DB: old TS batch stays ended/unknown; follow-up SendChat works cleanly.
    let inbox_2 = Arc::new(SqliteStore::open(layout.clone()).expect("open 2"));
    assert!(
        inbox_2
            .is_input_ended(&ws, &sid, &TurnId("t_old_ts_fenced".to_string()))
            .expect("ended stays true")
    );
    let acp_2 = Arc::new(RecAcp::default());
    let history_2 = Arc::new(ConfHistory::default());
    let rt_2 = build_runtime(
        Arc::clone(&acp_2),
        Arc::clone(&history_2),
        Arc::clone(&inbox_2),
    );
    rt_2.execute_async(
        &caller,
        AppCommand::SendChat {
            workspace_id: ws.clone(),
            session_id: sid.clone(),
            turn_id: TurnId("t_after_restart".to_string()),
            custom_acp: None,
            mcp_server_ids: Vec::new(),
            prompt: "AFTER-RESTART-CHAT".to_string(),
            mode_id: None,
            model_id: None,
        },
    )
    .await
    .expect("send followup chat");
    WatchSignal::wait_for_len(&acp_2.notify, &acp_2.prompts, 1).await;
    tokio::time::timeout(Duration::from_secs(2), async {
        while !inbox_2
            .is_input_ended(&ws, &sid, &TurnId("t_after_restart".to_string()))
            .expect("ended followup")
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("followup settle");
    assert_eq!(
        acp_2.prompts.lock().expect("prompts").as_slice(),
        &["AFTER-RESTART-CHAT".to_string()]
    );
    rt_2.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn ts_submitted_automation_recovery_to_unknown_waits_for_real_outcome_without_false_settle() {
    use lody_app::{
        AppCommand, AppQuery, AppResponse, MachineId, SessionId, TurnId, UserId, VerifiedPrincipal,
        WorkspaceId,
    };
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_ports::{
        AcpEventSink, AcpInboundEvent, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec,
        ArtifactRegistryPort, AutomationMatchResult, AutomationReceiptPatch,
        AutomationReceiptState, AutomationRegistrationInput, AutomationStorePort,
        AutomationWaitCompletion, AutomationWorkspaceScope, DataPlaneRoom, DataPlaneSyncPort,
        DiffCaptureScope, DiffStorePort, EnginePort, HistoryPort, HistoryTurnRecord,
        InboxInputPresence, InboxStorePort, InstalledArtifact, LocalProjectId, LocalProjectRecord,
        ManagedArtifactSource, PermissionDecision, PortError, PortResult, ProjectStorePort,
        SequentialIdGenerator, SessionMetaSnapshot, SessionRunStatus, StaticMachineIdentity,
        SteerVerdict, StorageLeaseMode, TurnDiffSummary, TurnTerminalOutcome,
        UnavailableAutomationSandbox, UnavailableGithubPollerClient, UnavailablePrPollerStore,
        UnavailablePtyPort, UnavailableScheduleLedger, UnavailableScheduleRepo, VirtualClock,
        WorktreeLease, WorktreePort,
    };
    use lody_runtime::{DaemonDependencies, DaemonRuntime};
    use lody_sqlite::{SqliteAutomationStore, SqliteDataLayout, SqliteStore};
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};

    use tokio::sync::watch;

    struct WatchSignal {
        tx: watch::Sender<u64>,
    }
    impl Default for WatchSignal {
        fn default() -> Self {
            Self {
                tx: watch::channel(0).0,
            }
        }
    }
    impl WatchSignal {
        fn signal(&self) {
            self.tx.send_modify(|n| *n += 1);
        }
        async fn wait_for_len(&self, prompts: &Mutex<Vec<String>>, expected: usize) {
            let mut rx = self.tx.subscribe();
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if prompts.lock().expect("prompts").len() >= expected {
                        return;
                    }
                    if rx.changed().await.is_err() {
                        break;
                    }
                }
            })
            .await
            .expect("timed out waiting for ACP prompt");
        }
    }
    #[derive(Default)]
    struct RecAcp {
        prompts: Mutex<Vec<String>>,
        notify: WatchSignal,
    }
    struct RecSession {
        state: Arc<RecAcp>,
        sink: Arc<dyn AcpEventSink>,
    }
    impl AcpSessionPort for RecSession {
        fn acp_session_id(&self) -> &str {
            "acp_ts_submitted_conf"
        }
        fn send_prompt(&self, prompt: &str) -> PortResult<()> {
            self.state
                .prompts
                .lock()
                .expect("prompts")
                .push(prompt.to_string());
            self.state.notify.signal();
            self.sink.on_acp_event(AcpInboundEvent::MessageChunk {
                text: format!("ack:{prompt}"),
            });
            self.sink.on_acp_event(AcpInboundEvent::PromptFinished {
                stop_reason: "end_turn".to_string(),
            });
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
    struct RecLauncher(Arc<RecAcp>);
    impl AcpLauncherPort for RecLauncher {
        fn max_concurrent_starts(&self) -> usize {
            1
        }
        fn launch_session(
            &self,
            _: &AcpSpawnSpec,
            sink: Arc<dyn AcpEventSink>,
        ) -> PortResult<Box<dyn AcpSessionPort>> {
            Ok(Box::new(RecSession {
                state: Arc::clone(&self.0),
                sink,
            }))
        }
    }
    #[derive(Default)]
    struct ConfHistory(Mutex<Vec<(SessionId, HistoryTurnRecord)>>);
    impl HistoryPort for ConfHistory {
        fn backend_name(&self) -> &'static str {
            "conf"
        }
        fn is_user_turn_durable(
            &self,
            _: &WorkspaceId,
            sid: &SessionId,
            tid: &TurnId,
        ) -> PortResult<bool> {
            Ok(self
                .0
                .lock()
                .expect("hist")
                .iter()
                .any(|(s, r)| s == sid && &r.turn_id == tid))
        }
        fn read_session_turns(
            &self,
            _: &WorkspaceId,
            sid: &SessionId,
        ) -> PortResult<Vec<HistoryTurnRecord>> {
            Ok(self
                .0
                .lock()
                .expect("hist")
                .iter()
                .filter(|(s, _)| s == sid)
                .map(|(_, r)| r.clone())
                .collect())
        }
        fn upsert_turn_record(
            &self,
            _: &WorkspaceId,
            sid: &SessionId,
            rec: &HistoryTurnRecord,
        ) -> PortResult<()> {
            let mut g = self.0.lock().expect("hist");
            if let Some(pos) = g
                .iter()
                .position(|(s, r)| s == sid && r.turn_id == rec.turn_id)
            {
                g[pos] = (sid.clone(), rec.clone());
            } else {
                g.push((sid.clone(), rec.clone()));
            }
            Ok(())
        }
    }
    struct NoopProjects;
    impl ProjectStorePort for NoopProjects {
        fn register_project(&self, _: &str, _: &Path) -> PortResult<LocalProjectRecord> {
            Err(PortError::capability_unavailable("projects"))
        }
        fn get_project(&self, _: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
            Ok(None)
        }
        fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
            Ok(Vec::new())
        }
    }
    struct NoopDiffs;
    impl DiffStorePort for NoopDiffs {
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
    struct NoopArtifacts(ManagedArtifactSource);
    impl ArtifactRegistryPort for NoopArtifacts {
        fn source(&self) -> &ManagedArtifactSource {
            &self.0
        }
        fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
            Err(PortError::capability_unavailable("artifacts"))
        }
    }
    struct NoopWorktree;
    impl WorktreePort for NoopWorktree {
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

    let tmp = tempfile::tempdir().expect("tempdir");
    let mid = MachineId("mach_ts_sub_conf".to_string());
    let ws = WorkspaceId("ws_ts_sub_conf".to_string());
    let uid = UserId("u_ts_sub_conf".to_string());
    let sid_fail = SessionId("00000000-0000-4000-8000-000000000791".to_string());
    let sid_settle = SessionId("00000000-0000-4000-8000-000000000792".to_string());
    let sid_no_hist = SessionId("00000000-0000-4000-8000-000000000793".to_string());
    let tid_fail = TurnId("t_ts_sub_fail".to_string());
    let tid_settle = TurnId("t_ts_sub_settle".to_string());
    let tid_no_hist = TurnId("t_ts_sub_no_hist".to_string());
    let now_ms = 1_760_500_000_000i64;
    let layout = SqliteDataLayout::with_machine_id(tmp.path(), &mid.0);

    // Seed three TS `submitted` batches before opening SqliteStore for Rust recovery.
    drop(SqliteStore::open(layout.clone()).expect("init ops db"));
    {
        let conn = rusqlite::Connection::open(layout.operations_db()).expect("open ops db");
        conn.execute(
            "INSERT INTO inbox_modes (workspace_id, owner, protocol) VALUES (?1, 'ts-host-1', 2)",
            rusqlite::params![&ws.0],
        )
        .expect("mode");
        for (seq, sid, tid, batch_id) in [
            (1i64, &sid_fail, &tid_fail, "ts-sub-batch-fail"),
            (2i64, &sid_settle, &tid_settle, "ts-sub-batch-settle"),
            (3i64, &sid_no_hist, &tid_no_hist, "ts-sub-batch-no-hist"),
        ] {
            conn.execute(
                "INSERT INTO inbox_sessions
                 (workspace_id, session_id, user_id, revision, paused, blocked, active_execution, active_input, last_chain_depth)
                 VALUES (?1, ?2, ?3, 1, 0, 0, ?4, ?5, 0)",
                rusqlite::params![&ws.0, &sid.0, &uid.0, format!("exec_{seq}"), &tid.0],
            )
            .expect("session");
            conn.execute(
                "INSERT INTO inbox_inputs
                 (workspace_id, session_id, user_id, input_id, kind, revision, canceled, finished)
                 VALUES (?1, ?2, ?3, ?4, 'human', 1, 0, 0)",
                rusqlite::params![&ws.0, &sid.0, &uid.0, &tid.0],
            )
            .expect("input");
            conn.execute(
                "INSERT INTO inbox_results
                 (sequence, workspace_id, session_id, user_id, operation_id, operation_kind,
                  source_turn_id, chain_depth, completion_json, automatic_eligible, claim, consumed)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'delegated_task', 't_child', 0,
                         '{\"type\":\"result\",\"value\":{}}', 1, ?6, 0)",
                rusqlite::params![seq, &ws.0, &sid.0, &uid.0, format!("op_{seq}"), batch_id],
            )
            .expect("result");
            conn.execute(
                "INSERT INTO inbox_batches
                 (batch_id, workspace_id, session_id, user_id, input_id, kind, config_json,
                  revision, owner, watermark, member_count, chain_depth, state, cause)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'human', '{\"prompt\":\"TS-SUBMITTED\"}',
                         1, 'ts-host-1', 1, 1, 0, 'submitted', NULL)",
                rusqlite::params![batch_id, &ws.0, &sid.0, &uid.0, &tid.0],
            )
            .expect("batch");
            conn.execute(
                "INSERT INTO inbox_members (batch_id, sequence) VALUES (?1, ?2)",
                rusqlite::params![batch_id, seq],
            )
            .expect("member");
        }
    }

    // Open SqliteStore: `submitted` batches recover to `unknown` + `finished = 1`.
    let inbox = Arc::new(SqliteStore::open(layout.clone()).expect("recover ops db"));
    for (sid, tid) in [
        (&sid_fail, &tid_fail),
        (&sid_settle, &tid_settle),
        (&sid_no_hist, &tid_no_hist),
    ] {
        assert_eq!(
            inbox.input_presence(&ws, sid, tid).expect("presence"),
            Some(InboxInputPresence::Finished)
        );
    }

    let auto_store = Arc::new(SqliteAutomationStore::new(layout.clone()));
    let scope = AutomationWorkspaceScope {
        machine_id: mid.clone(),
        workspace_id: ws.clone(),
    };
    let mut receipt_ids = Vec::new();
    for (sid, tid, key) in [
        (&sid_fail, &tid_fail, "k_fail"),
        (&sid_settle, &tid_settle, "k_settle"),
        (&sid_no_hist, &tid_no_hist, "k_no_hist"),
    ] {
        let wait = auto_store
            .register_wait(
                &scope,
                sid,
                &uid,
                &AutomationRegistrationInput {
                    program: "wait_test".to_string(),
                    key: Some(key.to_string()),
                    reason: Some("ts submitted recovery test".to_string()),
                    interval_ms: 1_000,
                    expires_at: None,
                },
                now_ms - 10_000,
            )
            .expect("register wait");
        let rcpt = auto_store
            .finish_wait_matched(
                &scope,
                &AutomationWaitCompletion {
                    wait_id: wait.id.clone(),
                    reads: Vec::new(),
                    evidence: Vec::new(),
                    now_ms: now_ms - 8_000,
                },
                &AutomationMatchResult {
                    resume_text: format!("resume {}", tid.0),
                    payload: None,
                },
            )
            .expect("match wait")
            .expect("receipt created");
        auto_store
            .update_receipt(
                &scope,
                &rcpt.id,
                &AutomationReceiptPatch {
                    state: AutomationReceiptState::Running,
                    reason: None,
                    turn_id: Some((*tid).clone()),
                    attempts: 1,
                    retry_at: Some(now_ms - 5_000),
                    now_ms: now_ms - 5_000,
                },
            )
            .expect("mark receipt running");
        receipt_ids.push(rcpt.id);
    }
    let rcpt_fail_id = receipt_ids[0].clone();
    let rcpt_settle_id = receipt_ids[1].clone();
    let rcpt_no_hist_id = receipt_ids[2].clone();

    let hub = Arc::new(LoroEngineHub::in_memory(mid.clone()));
    let engine: Arc<dyn EnginePort> = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let history = Arc::new(ConfHistory::default());
    for (sid, tid, seed_hist) in [
        (&sid_fail, &tid_fail, true),
        (&sid_settle, &tid_settle, true),
        (&sid_no_hist, &tid_no_hist, false),
    ] {
        engine
            .upsert_session_meta(&SessionMetaSnapshot {
                workspace_id: ws.clone(),
                session_id: (*sid).clone(),
                root_session_id: (*sid).clone(),
                owner_user_id: uid.clone(),
                owner_machine_id: mid.clone(),
                deleted: false,
                local_project_id: None,
                base_branch: None,
                title: None,
                status: SessionRunStatus::Idle,
                queue_paused: false,
                queued_count: 0,
                agent_config_id: Some("codex".to_string()),
                agent_config_fingerprint: None,
                latest_user_msg_id: None,
                last_handled_user_msg_id: None,
                linked_pull_requests: Vec::new(),
            })
            .expect("upsert meta");
        if seed_hist {
            hub.flock_put_batch(
                &ws,
                &DataPlaneRoom::Meta,
                &[(
                    &["m", &format!("session-{}", sid.0), "processingUserMsgId"],
                    &json!(&tid.0),
                )],
            )
            .expect("set processingUserMsgId");
            history
                .upsert_turn_record(
                    &ws,
                    sid,
                    &HistoryTurnRecord {
                        turn_id: (*tid).clone(),
                        author_user_id: Some(uid.clone()),
                        user_prompt: "TS-SUBMITTED".to_string(),
                        assistant_blocks: Vec::new(),
                        outcome: None,
                    },
                )
                .expect("seed history");
        }
    }

    let acp = Arc::new(RecAcp::default());
    let runtime = DaemonRuntime::with_settling_timeout(
        DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: PathBuf::from("."),
            shell_command: ("/bin/sh".to_string(), Vec::new()),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            storage_lease: None,
            engine: Arc::clone(&engine) as Arc<dyn EnginePort>,
            history: Arc::clone(&history) as Arc<dyn HistoryPort>,
            inbox: Arc::clone(&inbox) as Arc<dyn InboxStorePort>,
            projects: Arc::new(NoopProjects),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: Arc::new(UnavailablePrPollerStore),
            github_poller: Arc::new(UnavailableGithubPollerClient),
            diff_store: Arc::new(NoopDiffs),
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(RecLauncher(Arc::clone(&acp))),
            pty: Arc::new(UnavailablePtyPort),
            worktree: Arc::new(NoopWorktree),
            backend: None,
            clock: Arc::new(VirtualClock::new(now_ms as u64)),
            ids: Arc::new(SequentialIdGenerator::default()),
        },
        Duration::from_millis(50),
    );
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(uid.clone()),
    };

    // Tick 1: both active unsettled turns remain Running (never Settled).
    runtime
        .execute_async(
            &caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms),
            },
        )
        .await
        .expect("tick 1");

    for id in [&rcpt_fail_id, &rcpt_settle_id] {
        assert_eq!(
            auto_store
                .get_receipt(&scope, id)
                .expect("get rcpt")
                .expect("rcpt")
                .state,
            AutomationReceiptState::Running
        );
    }
    let no_hist_1 = auto_store
        .get_receipt(&scope, &rcpt_no_hist_id)
        .expect("get no_hist")
        .expect("no_hist");
    assert_eq!(no_hist_1.state, AutomationReceiptState::Unknown);
    assert_eq!(
        no_hist_1.reason.as_deref(),
        Some("input_delivery_unconfirmed")
    );

    // Send an independent `continue` (new turn) on sid_no_hist: old action stays unknown (never Settled or re-sent).
    let tid_continue = TurnId("t_continue_no_hist".to_string());
    runtime
        .execute_async(
            &caller,
            AppCommand::SendChat {
                workspace_id: ws.clone(),
                session_id: sid_no_hist.clone(),
                turn_id: tid_continue.clone(),
                custom_acp: None,
                mcp_server_ids: Vec::new(),
                prompt: "CONTINUE-INDEPENDENT-TURN".to_string(),
                mode_id: None,
                model_id: None,
            },
        )
        .await
        .expect("send independent continue");
    acp.notify.wait_for_len(&acp.prompts, 1).await;
    tokio::time::timeout(Duration::from_secs(2), async {
        while !inbox
            .is_input_ended(&ws, &sid_no_hist, &tid_continue)
            .expect("ended continue")
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("continue settle");

    // Clear processingUserMsgId on sid_settle while history outcome is still None -> transitions to Unknown.
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(
            &[
                "m",
                &format!("session-{}", sid_settle.0),
                "processingUserMsgId",
            ],
            &Value::Null,
        )],
    )
    .expect("clear processingUserMsgId");
    runtime
        .execute_async(
            &caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms + 6_000),
            },
        )
        .await
        .expect("tick 2");

    assert_eq!(
        auto_store
            .get_receipt(&scope, &rcpt_fail_id)
            .expect("get fail")
            .expect("fail")
            .state,
        AutomationReceiptState::Running
    );
    let settle_unknown = auto_store
        .get_receipt(&scope, &rcpt_settle_id)
        .expect("get settle")
        .expect("settle");
    assert_eq!(settle_unknown.state, AutomationReceiptState::Unknown);
    assert_eq!(
        settle_unknown.reason.as_deref(),
        Some("input_delivery_unconfirmed")
    );

    let batch_states: Vec<(String, String)> = {
        let conn = rusqlite::Connection::open(layout.operations_db()).expect("open ops");
        let mut stmt = conn
            .prepare("SELECT input_id, state FROM inbox_batches ORDER BY input_id")
            .expect("prep");
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .expect("query")
            .collect::<Result<Vec<_>, _>>()
            .expect("rows")
    };
    assert_eq!(
        batch_states,
        vec![
            ("t_continue_no_hist".to_string(), "settled".to_string()),
            ("t_ts_sub_fail".to_string(), "unknown".to_string()),
            ("t_ts_sub_no_hist".to_string(), "unknown".to_string()),
            ("t_ts_sub_settle".to_string(), "unknown".to_string()),
        ]
    );
    let auto_conn = rusqlite::Connection::open(layout.automation_db_for_workspace(&mid.0, &ws.0))
        .expect("open auto db");
    let enabled_before: i64 = auto_conn
        .query_row(
            "SELECT COUNT(*) FROM rules WHERE json_extract(payload, '$.enabled') = 1",
            [],
            |r| r.get(0),
        )
        .expect("count enabled");
    assert_eq!(
        enabled_before, 3,
        "rules must stay enabled before terminal outcomes"
    );

    // Write terminal outcomes into history and tick again.
    history
        .upsert_turn_record(
            &ws,
            &sid_fail,
            &HistoryTurnRecord {
                turn_id: tid_fail.clone(),
                author_user_id: Some(uid.clone()),
                user_prompt: "TS-SUBMITTED".to_string(),
                assistant_blocks: Vec::new(),
                outcome: Some(TurnTerminalOutcome::Failed),
            },
        )
        .expect("fail history");
    history
        .upsert_turn_record(
            &ws,
            &sid_settle,
            &HistoryTurnRecord {
                turn_id: tid_settle.clone(),
                author_user_id: Some(uid.clone()),
                user_prompt: "TS-SUBMITTED".to_string(),
                assistant_blocks: Vec::new(),
                outcome: Some(TurnTerminalOutcome::Finished),
            },
        )
        .expect("settle history");

    runtime
        .execute_async(
            &caller,
            AppCommand::TickWorkspaceSchedulers {
                workspace_id: ws.clone(),
                now_ms: Some(now_ms + 12_000),
            },
        )
        .await
        .expect("tick 3");

    let failed = auto_store
        .get_receipt(&scope, &rcpt_fail_id)
        .expect("get failed")
        .expect("failed");
    assert_eq!(failed.state, AutomationReceiptState::Failed);
    assert_eq!(failed.reason.as_deref(), Some("agent_turn_failed"));
    assert_eq!(failed.retry_at, None);

    let settled = auto_store
        .get_receipt(&scope, &rcpt_settle_id)
        .expect("get settled")
        .expect("settled");
    assert_eq!(settled.state, AutomationReceiptState::Settled);
    assert_eq!(settled.retry_at, None);

    let enabled_after: i64 = auto_conn
        .query_row(
            "SELECT COUNT(*) FROM rules WHERE json_extract(payload, '$.enabled') = 1",
            [],
            |r| r.get(0),
        )
        .expect("count enabled after");
    assert_eq!(
        enabled_after, 1,
        "only failed and settled terminal receipts disable their condition rules; no_hist remains unknown"
    );
    assert_eq!(
        acp.prompts.lock().expect("prompts").as_slice(),
        &["CONTINUE-INDEPENDENT-TURN".to_string()],
        "only independent continue prompt should reach ACP; recovered unknown batches must never re-dispatch"
    );

    let AppResponse::AutomationResult { payload } = runtime
        .query_async(
            &caller,
            AppQuery::AutomationActivities {
                workspace_id: ws.clone(),
                invoking_session_id: None,
                target_session_id: None,
                limit: 20,
                before: None,
            },
        )
        .await
        .expect("query activities")
    else {
        panic!("expected AppResponse::AutomationResult");
    };
    let items = payload
        .get("items")
        .and_then(Value::as_array)
        .expect("activities items");
    let state_by_id: BTreeMap<&str, &str> = items
        .iter()
        .filter_map(|item| Some((item.get("id")?.as_str()?, item.get("state")?.as_str()?)))
        .collect();
    assert_eq!(state_by_id.get(rcpt_fail_id.as_str()), Some(&"failed"));
    assert_eq!(state_by_id.get(rcpt_settle_id.as_str()), Some(&"settled"));
    assert_eq!(state_by_id.get(rcpt_no_hist_id.as_str()), Some(&"unknown"));

    runtime.shutdown().await;
}
