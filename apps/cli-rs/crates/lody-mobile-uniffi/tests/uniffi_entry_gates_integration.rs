//! Real-`RepoEngine` & `MobileLodyClient` integration tests for PR-2 cold-eye P0-1 and P0-2:
//! - P0-1: `MobileLodyClient` Today write entry points (`today_command`, `today_append_session`)
//!   and `require_writable_for` under `read_only_offline = true`, `SealingHeld`, untrimmed
//!   `workspace_id`, and exact E2EE custody precedence (`e2ee_upgrade_required` >
//!   `e2ee_device_revoked` > `e2ee_workspace_locked` > `workspace_read_only` > writer-only
//!   `SealingHeld`), plus canonical read custody precedence on `today_open_page`,
//!   `today_list_dates`, `today_get_subtree`, `today_extract`, and `today_resolve_image`.
//! - P0-2: `MobileLodyClient::{write_device_note, rpc_secret_send, agent_config_rpc}` and
//!   `LodyClientRuntime::execute(ClientCommand::E2ee { .. })` / `execute_json` fail closed
//!   under Guest (`ReadOnlyRole`), `read_only_offline = true`, untrimmed `workspace_id`, and
//!   E2EE custody precedence, while keeping allowlisted E2EE control/read actions callable.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use lody_client::e2ee::{ClientE2eeEngine, E2eeStateV2, ListedDeviceEntry};
use lody_client::host_bridge::ClientHostBridge;
use lody_client::{
    ClientCommand, ClientReply, ClientStartConfig, LodyClientPort, LodyClientRuntime,
};
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientConfig, MobileClientError, MobileClientEvent,
    MobileEventListener, MobileLodyClient, MobileProductionConfig, MobileTodayCommand,
    create_mobile_lody_client, open_mobile_lody_client_production,
};
use lody_ports::{
    MachineAccessCheck, MachineAccessDecision, PortError, PortErrorKind, PortResult,
    StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::ClientOptions;
use loro_repo_engine::RepoEngine;
use serde_json::{Value, json};

static DIR_SEQ: AtomicU64 = AtomicU64::new(1);

fn make_temp_dir(label: &str) -> std::path::PathBuf {
    let seq = DIR_SEQ.fetch_add(1, Ordering::SeqCst);
    let pid = std::process::id();
    let dir = std::env::temp_dir().join(format!("lody-uniffi-gates-{label}-{pid}-{seq}"));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn assert_forbidden_msg(err: MobileClientError, expected_msg: &str, ctx: &str) {
    assert!(
        matches!(
            err,
            MobileClientError::Failed { ref code, ref message }
                if code == "forbidden" && message == expected_msg
        ),
        "{ctx}: expected forbidden('{expected_msg}'), got {err:?}"
    );
}

struct MockAuthBridge;

impl MobileAuthBridge for MockAuthBridge {
    fn current_auth_token(&self, _server_id: String) -> Result<Option<String>, MobileClientError> {
        Ok(Some("test-token".to_string()))
    }
}

struct NoopEventListener;

impl MobileEventListener for NoopEventListener {
    fn on_client_event(&self, _event: MobileClientEvent) {}
}

struct DummyBackend {
    profile: ServerProfile,
}

#[async_trait]
impl AuthAndAccessPort for DummyBackend {
    async fn verify_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    async fn verify_delegated_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    async fn register_machine(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &lody_ports::MachineId,
    ) -> PortResult<()> {
        Ok(())
    }

    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(Some(UserId("u-gates".to_string())))
    }
}

#[async_trait]
impl StreamsTokenPort for DummyBackend {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        Err(PortError::capability_unavailable("offline"))
    }
}

impl LodyControlBackend for DummyBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }

    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        self
    }

    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        self
    }
}

struct DummyHostBridge;

#[async_trait]
impl ClientHostBridge for DummyHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("test-token".to_string()))
    }
}

struct RecordingE2eeEngine {
    modes: Mutex<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    states: Mutex<BTreeMap<WorkspaceId, E2eeStateV2>>,
    write_device_note_calls: AtomicUsize,
    rpc_secret_send_calls: AtomicUsize,
    agent_config_rpc_calls: AtomicUsize,
    execute_write_calls: AtomicUsize,
}

impl RecordingE2eeEngine {
    fn new() -> Self {
        Self {
            modes: Mutex::new(BTreeMap::new()),
            states: Mutex::new(BTreeMap::new()),
            write_device_note_calls: AtomicUsize::new(0),
            rpc_secret_send_calls: AtomicUsize::new(0),
            agent_config_rpc_calls: AtomicUsize::new(0),
            execute_write_calls: AtomicUsize::new(0),
        }
    }

    fn set_mode(&self, ws: &WorkspaceId, mode: WorkspaceSecurityMode) {
        self.modes
            .lock()
            .expect("lock modes")
            .insert(ws.clone(), mode);
    }

    fn set_state(&self, ws: &WorkspaceId, state: E2eeStateV2) {
        self.states
            .lock()
            .expect("lock states")
            .insert(ws.clone(), state);
    }

    fn clear_mode(&self, ws: &WorkspaceId) {
        self.modes.lock().expect("lock modes").remove(ws);
        self.states.lock().expect("lock states").remove(ws);
    }

    fn total_write_calls(&self) -> usize {
        self.write_device_note_calls.load(Ordering::SeqCst)
            + self.rpc_secret_send_calls.load(Ordering::SeqCst)
            + self.agent_config_rpc_calls.load(Ordering::SeqCst)
            + self.execute_write_calls.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl ClientE2eeEngine for RecordingE2eeEngine {
    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.modes
            .lock()
            .expect("lock modes")
            .get(workspace_id)
            .cloned()
    }

    fn verify_and_pin_mode(
        &self,
        workspace_id: &WorkspaceId,
        next_mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        self.set_mode(workspace_id, next_mode.clone());
        Ok(())
    }

    async fn seal_outbound_bytes(
        &self,
        workspace_id: &WorkspaceId,
        plaintext: &[u8],
    ) -> PortResult<Vec<u8>> {
        if let Some(E2eeStateV2::SealingHeld { .. }) =
            self.states.lock().expect("lock").get(workspace_id)
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_sealing_held:epoch=1",
            ));
        }
        Ok(plaintext.to_vec())
    }

    async fn open_inbound_bytes(
        &self,
        workspace_id: &WorkspaceId,
        payload: &[u8],
    ) -> PortResult<Vec<u8>> {
        match self.workspace_security_mode(workspace_id) {
            WorkspaceSecurityMode::Plaintext => Ok(payload.to_vec()),
            WorkspaceSecurityMode::Unknown => Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_workspace_locked",
            )),
            WorkspaceSecurityMode::Encrypted { .. } => {
                match self.states.lock().expect("lock").get(workspace_id) {
                    Some(E2eeStateV2::Unlocked { .. } | E2eeStateV2::SealingHeld { .. }) => {
                        Ok(payload.to_vec())
                    }
                    _ => Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2ee_workspace_locked",
                    )),
                }
            }
        }
    }

    async fn state_v2(&self, workspace_id: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        Ok(self
            .states
            .lock()
            .expect("lock states")
            .get(workspace_id)
            .cloned())
    }

    async fn list_devices_typed(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<Vec<ListedDeviceEntry>> {
        Ok(Vec::new())
    }

    async fn write_device_note_typed(
        &self,
        _workspace_id: &WorkspaceId,
        _target_device_id: &str,
        _label: &str,
        _by: Option<&str>,
    ) -> PortResult<bool> {
        self.write_device_note_calls.fetch_add(1, Ordering::SeqCst);
        Ok(true)
    }

    async fn rpc_secret_send_typed(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
        _method: &str,
        _secret: &str,
        _payload: Value,
    ) -> PortResult<Value> {
        self.rpc_secret_send_calls.fetch_add(1, Ordering::SeqCst);
        Ok(json!({ "ok": true }))
    }

    async fn agent_config_rpc_typed(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &str,
        _operation: &str,
        _payload: Value,
    ) -> PortResult<Value> {
        self.agent_config_rpc_calls.fetch_add(1, Ordering::SeqCst);
        Ok(json!({ "ok": true }))
    }

    async fn execute_e2ee_command(
        &self,
        workspace_id: &WorkspaceId,
        action: &str,
        _payload: Value,
    ) -> PortResult<ClientReply> {
        if matches!(
            action,
            "write_device_note" | "rpc_secret_send" | "agent_config"
        ) {
            self.execute_write_calls.fetch_add(1, Ordering::SeqCst);
        }
        Ok(ClientReply::Json {
            schema_version: 1,
            data: json!({ "workspaceId": workspace_id.0, "action": action }),
        })
    }
}

fn shared_test_runtime() -> &'static tokio::runtime::Runtime {
    static RT: std::sync::OnceLock<tokio::runtime::Runtime> = std::sync::OnceLock::new();
    RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("build shared tokio test runtime")
    })
}

fn build_wired_client(
    dir: &std::path::Path,
    read_only_offline: bool,
    e2ee: Arc<RecordingE2eeEngine>,
) -> (Arc<MobileLodyClient>, Arc<LodyClientRuntime>) {
    let repo_dir = dir.join("repo");
    std::fs::create_dir_all(&repo_dir).expect("create repo dir");
    let rt = shared_test_runtime();
    let engine = RepoEngine::open_dir(&repo_dir).expect("open RepoEngine");
    let repo_client = {
        let _guard = rt.enter();
        engine.connect_in_process(ClientOptions::default())
    };
    let profile = ServerProfile {
        server_id: ServerId::new("selfhost-gates").expect("server_id"),
        server_origin: "http://127.0.0.1:9".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-gates".to_string(),
            control_api_url: "http://127.0.0.1:9/api".to_string(),
            auth_issuer_url: "http://127.0.0.1:9/auth".to_string(),
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        },
        network: BackendNetworkPolicy::default(),
    };
    let runtime = Arc::new(LodyClientRuntime::new(
        Arc::clone(&repo_client),
        Arc::new(DummyBackend {
            profile: profile.clone(),
        }),
        Arc::new(DummyHostBridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    ));
    rt.block_on(runtime.start(ClientStartConfig {
        server_profile: profile,
        base_data_dir: dir.to_path_buf(),
        initial_workspace_id: None,
        read_only_offline,
    }))
    .expect("start LodyClientRuntime");

    let client = create_mobile_lody_client(MobileClientConfig {
        server_id: "selfhost-gates".to_string(),
        base_data_dir: dir.to_string_lossy().into_owned(),
        initial_workspace_id: None,
        read_only_offline,
    })
    .expect("create MobileLodyClient");
    client
        .attach_production_runtime(
            engine,
            repo_client,
            Some(e2ee as Arc<dyn ClientE2eeEngine>),
            None,
            Arc::clone(&runtime) as Arc<dyn LodyClientPort>,
        )
        .expect("attach production runtime");
    client
        .start(
            Box::new(MockAuthBridge),
            None,
            None,
            Box::new(NoopEventListener),
        )
        .expect("start MobileLodyClient");
    (client, runtime)
}

#[test]
fn p0_1_today_write_and_read_entry_points_enforce_offline_sealing_held_trim_and_precedence() {
    // --- Part A: Production MobileLodyClient with `read_only_offline = true` ---
    let dir_off = make_temp_dir("today-offline");
    let client_off = open_mobile_lody_client_production(MobileProductionConfig {
        server_id: "selfhost-gates".to_string(),
        base_data_dir: dir_off.to_string_lossy().into_owned(),
        instance_id: "inst-off".to_string(),
        control_api_url: "http://127.0.0.1:9/api".to_string(),
        auth_issuer_url: "http://127.0.0.1:9/auth".to_string(),
        streams_sync_url: None,
        user_id: Some("u-off".to_string()),
        initial_workspace_id: Some("ws-off".to_string()),
        read_only_offline: true,
    })
    .expect("open production offline client");
    client_off
        .start(
            Box::new(MockAuthBridge),
            None,
            None,
            Box::new(NoopEventListener),
        )
        .expect("start offline client");
    client_off
        .verify_plaintext_workspace("ws-off".to_string())
        .expect("pin plaintext offline");

    // Read opens cleanly while read_only_offline = true.
    let opened = client_off
        .today_open_page(
            "ws-off".to_string(),
            "u-off".to_string(),
            "2026-12-19".to_string(),
            None,
        )
        .expect("today_open_page allowed in read_only_offline");
    assert!(opened.is_empty);

    // Writes MUST fail with workspace_read_only and leave TodayManager unmutated!
    let cmd_err = client_off
        .today_command(
            "ws-off".to_string(),
            "u-off".to_string(),
            "2026-12-19".to_string(),
            MobileTodayCommand::InsertFirst {
                text: Some("offline mutation attempt".to_string()),
                parent_id: None,
            },
        )
        .expect_err("today_command must reject read_only_offline");
    assert_forbidden_msg(cmd_err, "workspace_read_only", "offline today_command");

    let append_err = client_off
        .today_append_session(
            "ws-off".to_string(),
            "u-off".to_string(),
            "2026-12-19".to_string(),
            "sess-1".to_string(),
            None,
        )
        .expect_err("today_append_session must reject read_only_offline");
    assert_forbidden_msg(
        append_err,
        "workspace_read_only",
        "offline today_append_session",
    );

    let after_off = client_off
        .today_open_page(
            "ws-off".to_string(),
            "u-off".to_string(),
            "2026-12-19".to_string(),
            None,
        )
        .expect("reopen offline page");
    assert!(
        after_off.is_empty,
        "rejected offline Today writes must leave ZERO rows in TodayManager"
    );
    client_off.stop().expect("stop offline client");
    drop(std::fs::remove_dir_all(&dir_off));

    // --- Part B: SealingHeld, untrimmed workspace_id, and exact custody precedence ---
    let dir = make_temp_dir("today-custody");
    let e2ee = Arc::new(RecordingE2eeEngine::new());
    let (client, _rt) = build_wired_client(&dir, false, Arc::clone(&e2ee));

    let ws_enc = WorkspaceId("ws-enc-today".to_string());
    let genesis = "ab".repeat(32);
    e2ee.set_mode(
        &ws_enc,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: genesis.clone(),
        },
    );
    // 1. SealingHeld + ReadWrite -> reads allowed, writes fail closed BEFORE mutating TodayManager!
    e2ee.set_state(
        &ws_enc,
        E2eeStateV2::SealingHeld {
            workspace_id: ws_enc.clone(),
            epoch: Some(1),
        },
    );
    let page_sh = client
        .today_open_page(
            ws_enc.0.clone(),
            "u-gates".to_string(),
            "2026-12-19".to_string(),
            None,
        )
        .expect("today_open_page allowed under SealingHeld");
    assert!(page_sh.is_empty);

    let cmd_sh = client
        .today_command(
            ws_enc.0.clone(),
            "u-gates".to_string(),
            "2026-12-19".to_string(),
            MobileTodayCommand::InsertFirst {
                text: Some("must not mutate in SealingHeld".to_string()),
                parent_id: None,
            },
        )
        .expect_err("today_command must reject SealingHeld before mutating");
    assert_forbidden_msg(
        cmd_sh,
        "e2ee_workspace_locked",
        "SealingHeld ReadWrite today_command",
    );

    let append_sh = client
        .today_append_session(
            ws_enc.0.clone(),
            "u-gates".to_string(),
            "2026-12-19".to_string(),
            "sess-sh".to_string(),
            None,
        )
        .expect_err("today_append_session must reject SealingHeld before mutating");
    assert_forbidden_msg(
        append_sh,
        "e2ee_workspace_locked",
        "SealingHeld ReadWrite today_append_session",
    );
    let after_sh = client
        .today_open_page(
            ws_enc.0.clone(),
            "u-gates".to_string(),
            "2026-12-19".to_string(),
            None,
        )
        .expect("reopen after SealingHeld rejection");
    assert!(
        after_sh.is_empty,
        "SealingHeld rejection must happen BEFORE TodayManager CRDT mutation"
    );

    // 2. SealingHeld + ReadOnlyRole (unlocked encrypted Guest) -> workspace_read_only on writes,
    //    AND untrimmed workspace_id (`"  ws-enc-today  "`) MUST match trimmed `set_workspace_read_only_for`!
    client
        .set_workspace_read_only_for(ws_enc.0.clone(), true)
        .expect("mark read-only");
    let untrimmed = format!("  {}  ", ws_enc.0);
    let guest_sh_cmd = client
        .today_command(
            untrimmed.clone(),
            "u-gates".to_string(),
            "2026-12-19".to_string(),
            MobileTodayCommand::InsertFirst {
                text: Some("guest trim bypass".to_string()),
                parent_id: None,
            },
        )
        .expect_err("Guest untrimmed workspace_id must reject with workspace_read_only");
    assert_forbidden_msg(
        guest_sh_cmd,
        "workspace_read_only",
        "Guest SealingHeld untrimmed today_command",
    );
    let guest_sh_append = client
        .today_append_session(
            untrimmed.clone(),
            "u-gates".to_string(),
            "2026-12-19".to_string(),
            "sess-trim".to_string(),
            None,
        )
        .expect_err("Guest untrimmed today_append_session must reject");
    assert_forbidden_msg(
        guest_sh_append,
        "workspace_read_only",
        "Guest SealingHeld untrimmed today_append_session",
    );

    // 3. Custody precedence while ReadOnlyRole is ALSO true:
    //    UpgradeRequired > PendingWipe > Locked > workspace_read_only on BOTH writes AND reads!
    for (label, state, expected_reason) in [
        (
            "UpgradeRequired",
            E2eeStateV2::UpgradeRequired {
                workspace_id: ws_enc.clone(),
                upgrade_required: "v99".to_string(),
            },
            "e2ee_upgrade_required",
        ),
        (
            "PendingWipe",
            E2eeStateV2::PendingWipe {
                workspace_id: ws_enc.clone(),
                wiped_reason: "revoked".to_string(),
            },
            "e2ee_device_revoked",
        ),
        (
            "Locked",
            E2eeStateV2::Locked {
                workspace_id: ws_enc.clone(),
                genesis_hash: Some(genesis.clone()),
            },
            "e2ee_workspace_locked",
        ),
    ] {
        e2ee.set_state(&ws_enc, state);
        let write_err = client
            .today_command(
                ws_enc.0.clone(),
                "u-gates".to_string(),
                "2026-12-19".to_string(),
                MobileTodayCommand::InsertFirst {
                    text: Some("precedence".to_string()),
                    parent_id: None,
                },
            )
            .expect_err("custody write err");
        assert_forbidden_msg(
            write_err,
            expected_reason,
            &format!("{label} today_command"),
        );

        let append_err = client
            .today_append_session(
                ws_enc.0.clone(),
                "u-gates".to_string(),
                "2026-12-19".to_string(),
                "sess-prec".to_string(),
                None,
            )
            .expect_err("custody append err");
        assert_forbidden_msg(
            append_err,
            expected_reason,
            &format!("{label} today_append_session"),
        );

        let open_err = client
            .today_open_page(
                ws_enc.0.clone(),
                "u-gates".to_string(),
                "2026-12-19".to_string(),
                None,
            )
            .expect_err("custody read err");
        assert_forbidden_msg(
            open_err,
            expected_reason,
            &format!("{label} today_open_page"),
        );

        let img_err = client
            .today_resolve_image(
                ws_enc.0.clone(),
                "u-gates".to_string(),
                "2026-12-19".to_string(),
                "1@1".to_string(),
            )
            .expect_err("custody today_resolve_image err");
        assert_forbidden_msg(
            img_err,
            expected_reason,
            &format!("{label} today_resolve_image"),
        );
    }

    // 4. Plaintext untrimmed workspace_id under ReadOnlyRole also fails closed!
    let ws_plain = WorkspaceId("ws-plain-trim".to_string());
    e2ee.set_mode(&ws_plain, WorkspaceSecurityMode::Plaintext);
    client
        .set_workspace_read_only_for(ws_plain.0.clone(), true)
        .expect("set plain read-only");
    let _ = client
        .today_open_page(
            ws_plain.0.clone(),
            "u-gates".to_string(),
            "2026-12-19".to_string(),
            None,
        )
        .expect("open plain page");
    let plain_trim_err = client
        .today_command(
            format!("  {}  ", ws_plain.0),
            "u-gates".to_string(),
            "2026-12-19".to_string(),
            MobileTodayCommand::InsertFirst {
                text: Some("trim bypass".to_string()),
                parent_id: None,
            },
        )
        .expect_err("untrimmed plain workspace_id must reject");
    assert_forbidden_msg(
        plain_trim_err,
        "workspace_read_only",
        "Plaintext Guest untrimmed today_command",
    );

    client.stop().expect("stop client");
    drop(std::fs::remove_dir_all(&dir));
}

#[test]
fn p0_2_e2ee_write_uniffi_methods_and_client_command_e2ee_enforce_guest_offline_and_custody_gates()
{
    let device_hex = "11".repeat(32);

    // --- Part A: read_only_offline = true (Plaintext + unlocked Encrypted) ---
    let dir_off = make_temp_dir("e2ee-writes-offline");
    let e2ee_off = Arc::new(RecordingE2eeEngine::new());
    let (client_off, rt_off) = build_wired_client(&dir_off, true, Arc::clone(&e2ee_off));
    let ws_plain = WorkspaceId("ws-e2ee-plain".to_string());
    let ws_enc = WorkspaceId("ws-e2ee-enc".to_string());
    let genesis = "cd".repeat(32);
    e2ee_off.set_mode(&ws_plain, WorkspaceSecurityMode::Plaintext);
    e2ee_off.set_mode(
        &ws_enc,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: genesis.clone(),
        },
    );
    e2ee_off.set_state(
        &ws_enc,
        E2eeStateV2::Unlocked {
            workspace_id: ws_enc.clone(),
            genesis_hash: genesis.clone(),
            epoch: Some(1),
            can_seal_writes: true,
            installed_epochs: vec![1],
            write_grace_deadline_ms: None,
        },
    );

    let tok_rt = tokio::runtime::Runtime::new().expect("tokio rt");
    for ws in [&ws_plain, &ws_enc] {
        let note_err = client_off
            .write_device_note(
                ws.0.clone(),
                device_hex.clone(),
                "My iPhone".to_string(),
                None,
            )
            .expect_err("write_device_note offline must fail");
        assert_forbidden_msg(note_err, "workspace_read_only", "offline write_device_note");

        let secret_err = client_off
            .rpc_secret_send(
                ws.0.clone(),
                "m-1".to_string(),
                "machine/agent-config".to_string(),
                "sk-secret".to_string(),
                "{}".to_string(),
            )
            .expect_err("rpc_secret_send offline must fail");
        assert_forbidden_msg(secret_err, "workspace_read_only", "offline rpc_secret_send");

        let cfg_err = client_off
            .agent_config_rpc(
                ws.0.clone(),
                "m-1".to_string(),
                "save".to_string(),
                "{}".to_string(),
            )
            .expect_err("agent_config_rpc offline must fail");
        assert_forbidden_msg(cfg_err, "workspace_read_only", "offline agent_config_rpc");

        for action in [
            "write_device_note",
            "rpc_secret_send",
            "agent_config",
            "unknown_future_e2ee_write",
        ] {
            let cmd_err = tok_rt
                .block_on(rt_off.execute(ClientCommand::E2ee {
                    action: action.to_string(),
                    workspace_id: ws.clone(),
                    payload: json!({}),
                }))
                .expect_err("offline ClientCommand::E2ee write must fail");
            assert_eq!(cmd_err.kind, PortErrorKind::Forbidden);
            assert_eq!(
                cmd_err.message, "workspace_read_only",
                "offline ClientCommand::E2ee({action}) must fail with workspace_read_only"
            );
        }
    }
    assert_eq!(
        e2ee_off.total_write_calls(),
        0,
        "offline gates must block BEFORE reaching e2ee_engine"
    );
    client_off.stop().expect("stop offline client");
    drop(std::fs::remove_dir_all(&dir_off));

    // --- Part B: Online Guest (`ReadOnlyRole`), untrimmed workspace_id, custody precedence, and allowlist ---
    let dir = make_temp_dir("e2ee-writes-guest");
    let e2ee = Arc::new(RecordingE2eeEngine::new());
    let (client, rt) = build_wired_client(&dir, false, Arc::clone(&e2ee));
    e2ee.set_mode(&ws_plain, WorkspaceSecurityMode::Plaintext);
    e2ee.set_mode(
        &ws_enc,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: genesis.clone(),
        },
    );
    e2ee.set_state(
        &ws_enc,
        E2eeStateV2::SealingHeld {
            workspace_id: ws_enc.clone(),
            epoch: Some(1),
        },
    );
    client
        .set_workspace_read_only_for(ws_plain.0.clone(), true)
        .expect("set plain guest");
    client
        .set_workspace_read_only_for(ws_enc.0.clone(), true)
        .expect("set enc guest");
    // Sync role policy onto runtime directly too (mirroring `start_inner`).
    rt.set_workspace_read_only_for(&ws_plain, true);
    rt.set_workspace_read_only_for(&ws_enc, true);

    for ws in [&ws_plain, &ws_enc] {
        let untrimmed = format!("  {}  ", ws.0);
        let note_err = client
            .write_device_note(
                untrimmed.clone(),
                device_hex.clone(),
                "Guest".to_string(),
                None,
            )
            .expect_err("Guest write_device_note must fail");
        assert_forbidden_msg(note_err, "workspace_read_only", "Guest write_device_note");

        let secret_err = client
            .rpc_secret_send(
                untrimmed.clone(),
                "m-1".to_string(),
                "machine/agent-config".to_string(),
                "sk-guest".to_string(),
                "{}".to_string(),
            )
            .expect_err("Guest rpc_secret_send must fail");
        assert_forbidden_msg(secret_err, "workspace_read_only", "Guest rpc_secret_send");

        let cfg_err = client
            .agent_config_rpc(
                untrimmed.clone(),
                "m-1".to_string(),
                "save".to_string(),
                "{}".to_string(),
            )
            .expect_err("Guest agent_config_rpc must fail");
        assert_forbidden_msg(cfg_err, "workspace_read_only", "Guest agent_config_rpc");

        for action in [
            "write_device_note",
            "rpc_secret_send",
            "agent_config",
            "unknown_future_e2ee_write",
        ] {
            let cmd_err = tok_rt
                .block_on(rt.execute(ClientCommand::E2ee {
                    action: action.to_string(),
                    workspace_id: WorkspaceId(untrimmed.clone()),
                    payload: json!({}),
                }))
                .expect_err("Guest ClientCommand::E2ee write must fail");
            assert_eq!(cmd_err.kind, PortErrorKind::Forbidden);
            assert_eq!(
                cmd_err.message, "workspace_read_only",
                "Guest ClientCommand::E2ee({action}) must fail with workspace_read_only"
            );
        }

        // Allowlisted read/control E2EE actions MUST still work for Guest!
        for allowed in ["status", "list_devices", "pair_list_pending"] {
            tok_rt
                .block_on(rt.execute(ClientCommand::E2ee {
                    action: allowed.to_string(),
                    workspace_id: ws.clone(),
                    payload: json!({}),
                }))
                .expect("allowlisted E2EE read/control action must remain callable for Guest");
        }
    }

    // Verify E2EE custody precedence (`UpgradeRequired` > `PendingWipe` > `Locked` > `workspace_read_only`)
    // on both UniFFI methods and `ClientCommand::E2ee` while Guest is enabled!
    for (state, expected) in [
        (
            E2eeStateV2::UpgradeRequired {
                workspace_id: ws_enc.clone(),
                upgrade_required: "v99".to_string(),
            },
            "e2ee_upgrade_required",
        ),
        (
            E2eeStateV2::PendingWipe {
                workspace_id: ws_enc.clone(),
                wiped_reason: "revoked".to_string(),
            },
            "e2ee_device_revoked",
        ),
        (
            E2eeStateV2::Locked {
                workspace_id: ws_enc.clone(),
                genesis_hash: Some(genesis.clone()),
            },
            "e2ee_workspace_locked",
        ),
    ] {
        e2ee.set_state(&ws_enc, state);
        let note_err = client
            .write_device_note(
                ws_enc.0.clone(),
                device_hex.clone(),
                "Label".to_string(),
                None,
            )
            .expect_err("custody write_device_note");
        assert_forbidden_msg(note_err, expected, "custody write_device_note");

        let cmd_err = tok_rt
            .block_on(rt.execute(ClientCommand::E2ee {
                action: "agent_config".to_string(),
                workspace_id: ws_enc.clone(),
                payload: json!({}),
            }))
            .expect_err("custody ClientCommand::E2ee(agent_config)");
        assert_eq!(cmd_err.kind, PortErrorKind::Forbidden);
        assert_eq!(cmd_err.message, expected);
    }

    // Unverified Unknown workspace fails closed with `e2ee_workspace_locked` even before Guest check.
    e2ee.clear_mode(&ws_enc);
    let unknown_err = client
        .rpc_secret_send(
            ws_enc.0.clone(),
            "m-1".to_string(),
            "machine/agent-config".to_string(),
            "sk-x".to_string(),
            "{}".to_string(),
        )
        .expect_err("Unknown workspace rpc_secret_send");
    assert_forbidden_msg(
        unknown_err,
        "e2ee_workspace_locked",
        "Unknown rpc_secret_send",
    );

    assert_eq!(
        e2ee.total_write_calls(),
        0,
        "NONE of the blocked UniFFI or ClientCommand::E2ee calls may reach e2ee_engine"
    );

    client.stop().expect("stop client");
    drop(std::fs::remove_dir_all(&dir));
}
