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
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_client::e2ee::{ClientE2eeEngine, E2eeStateV2, ListedDeviceEntry};
use lody_client::host_bridge::ClientHostBridge;
use lody_client::{
    ClientCommand, ClientReply, ClientStartConfig, LodyClientPort, LodyClientRuntime,
};
use lody_core::today::seal_today_asset;
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, ServerId,
    ServerProfile, StreamsTokenPort, WellKnownDiscoveryDoc,
};
use lody_mobile_uniffi::{
    MobileAuthBridge, MobileClientConfig, MobileClientError, MobileClientEvent,
    MobileEventListener, MobileKekCustodyBridge, MobileLodyClient, MobileProductionConfig,
    MobileTodayCommand, MobileTodayPasteKind, create_mobile_lody_client,
    open_mobile_lody_client_production,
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
    state_errors: Mutex<BTreeMap<WorkspaceId, PortError>>,
    write_device_note_calls: AtomicUsize,
    rpc_secret_send_calls: AtomicUsize,
    agent_config_rpc_calls: AtomicUsize,
    execute_write_calls: AtomicUsize,
    content_grant_calls: AtomicUsize,
}

impl RecordingE2eeEngine {
    fn new() -> Self {
        Self {
            modes: Mutex::new(BTreeMap::new()),
            states: Mutex::new(BTreeMap::new()),
            state_errors: Mutex::new(BTreeMap::new()),
            write_device_note_calls: AtomicUsize::new(0),
            rpc_secret_send_calls: AtomicUsize::new(0),
            agent_config_rpc_calls: AtomicUsize::new(0),
            execute_write_calls: AtomicUsize::new(0),
            content_grant_calls: AtomicUsize::new(0),
        }
    }

    fn set_mode(&self, ws: &WorkspaceId, mode: WorkspaceSecurityMode) {
        self.modes
            .lock()
            .expect("lock modes")
            .insert(ws.clone(), mode);
    }

    fn set_state(&self, ws: &WorkspaceId, state: E2eeStateV2) {
        self.state_errors
            .lock()
            .expect("lock state_errors")
            .remove(ws);
        self.states
            .lock()
            .expect("lock states")
            .insert(ws.clone(), state);
    }

    fn set_state_error(&self, ws: &WorkspaceId, err: PortError) {
        self.state_errors
            .lock()
            .expect("lock state_errors")
            .insert(ws.clone(), err);
    }

    fn clear_mode(&self, ws: &WorkspaceId) {
        self.modes.lock().expect("lock modes").remove(ws);
        self.states.lock().expect("lock states").remove(ws);
        self.state_errors
            .lock()
            .expect("lock state_errors")
            .remove(ws);
    }

    fn content_grant_calls(&self) -> usize {
        self.content_grant_calls.load(Ordering::SeqCst)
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
        if let Some(err) = self
            .state_errors
            .lock()
            .expect("lock state_errors")
            .get(workspace_id)
            .cloned()
        {
            return Err(err);
        }
        Ok(self
            .states
            .lock()
            .expect("lock states")
            .get(workspace_id)
            .cloned())
    }

    async fn content_grant(
        &self,
        workspace: &WorkspaceId,
        _genesis: &str,
    ) -> PortResult<StreamsSyncToken> {
        self.content_grant_calls.fetch_add(1, Ordering::SeqCst);
        Ok(StreamsSyncToken {
            token: format!("grant-{}", workspace.0),
            sync_url: "http://127.0.0.1:9/streams".to_string(),
            expires_at_epoch_ms: 4_102_444_800_000,
        })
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

#[derive(Default)]
struct MockAttachmentCloudInner {
    ws_seq: usize,
    reject_new_mints: bool,
    workspaces: BTreeMap<String, MockAttachmentWs>,
    chunks: BTreeMap<(String, String, u32), (String, Vec<u8>)>,
}

struct MockAttachmentWs {
    genesis_hash: String,
    records: Vec<Vec<u8>>,
    record_hashes: Vec<String>,
}

#[derive(Clone)]
struct MockAttachmentCloud {
    origin: String,
    jwt: String,
    inner: Arc<Mutex<MockAttachmentCloudInner>>,
}

fn mock_convex_ok(value: Value) -> (StatusCode, Json<Value>) {
    (
        StatusCode::OK,
        Json(json!({ "status": "success", "value": value })),
    )
}

async fn handle_mock_convex_token(State(cloud): State<MockAttachmentCloud>) -> Json<Value> {
    Json(json!({ "token": cloud.jwt }))
}

async fn handle_mock_convex_rpc(
    State(cloud): State<MockAttachmentCloud>,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    let path = body
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let args = body.get("args").cloned().unwrap_or_else(|| json!({}));
    let mut guard = cloud.inner.lock().expect("lock mock attachment cloud");
    match path.as_str() {
        "e2eeWorkspaces:create" => {
            let genesis_hex = args
                .get("genesisRecordHex")
                .and_then(Value::as_str)
                .unwrap_or("");
            let genesis_bytes = hex::decode(genesis_hex).expect("decode genesis hex");
            let hash_bytes = loro_e2ee::loro_e2ee_core::protocol::ledger::hash_record_bytes(
                &genesis_bytes,
                &loro_e2ee::loro_e2ee_core::ProtocolProfile::LODY_V1,
            )
            .expect("hash genesis");
            let hash = hex::encode(hash_bytes);
            guard.ws_seq += 1;
            let ws_id = format!("ws-att-{}", guard.ws_seq);
            guard.workspaces.insert(
                ws_id.clone(),
                MockAttachmentWs {
                    genesis_hash: hash.clone(),
                    records: vec![genesis_bytes],
                    record_hashes: vec![hash.clone()],
                },
            );
            mock_convex_ok(json!({
                "workspaceId": ws_id,
                "contentMode": "e2ee",
                "contentModeVersion": 1,
                "cryptoOrgId": hash,
                "genesisHash": hash,
                "activation": "control-only",
                "name": args.get("name").and_then(Value::as_str).unwrap_or("ws"),
                "slug": args.get("slug").and_then(Value::as_str).unwrap_or("ws"),
            }))
        }
        "e2eeWorkspaces:appendRecord" => {
            let ws_id = args
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let rec_hex = args.get("recordHex").and_then(Value::as_str).unwrap_or("");
            let rec_bytes = hex::decode(rec_hex).expect("decode record hex");
            let rec_hash_bytes = loro_e2ee::loro_e2ee_core::protocol::ledger::hash_record_bytes(
                &rec_bytes,
                &loro_e2ee::loro_e2ee_core::ProtocolProfile::LODY_V1,
            )
            .expect("hash record");
            let rec_hash = hex::encode(rec_hash_bytes);
            let ws = guard.workspaces.get_mut(&ws_id).expect("ws exists");
            ws.records.push(rec_bytes);
            ws.record_hashes.push(rec_hash.clone());
            mock_convex_ok(json!({
                "status": "committed",
                "recordHash": rec_hash,
                "historyPage": {
                    "workspaceId": ws_id,
                    "genesisHash": ws.genesis_hash,
                    "checkpoint": {
                        "headHash": ws.record_hashes.last().cloned().unwrap_or_default(),
                        "length": ws.records.len(),
                    },
                    "startIndex": ws.records.len().saturating_sub(1),
                    "recordsHex": [rec_hex],
                    "position": format!("p1:{ws_id}:{}", ws.records.len()),
                    "nextCursor": null,
                }
            }))
        }
        "e2eeWorkspaces:describe" => {
            let ws_id = args
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let ws = guard.workspaces.get(ws_id).expect("ws exists");
            mock_convex_ok(json!({
                "workspaceId": ws_id,
                "contentMode": "e2ee",
                "contentModeVersion": 1,
                "cryptoOrgId": ws.genesis_hash,
                "genesisHash": ws.genesis_hash,
                "activation": "control-only",
            }))
        }
        "e2eeWorkspaces:ledgerHead" => {
            let ws_id = args
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let ws = guard.workspaces.get(ws_id).expect("ws exists");
            mock_convex_ok(json!({
                "workspaceId": ws_id,
                "genesisHash": ws.genesis_hash,
                "checkpoint": {
                    "headHash": ws.record_hashes.last().cloned().unwrap_or_default(),
                    "length": ws.records.len(),
                },
            }))
        }
        "e2eeWorkspaces:history" => {
            let ws_id = args
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let ws = guard.workspaces.get(ws_id).expect("ws exists");
            let start = args.get("fromIndex").and_then(Value::as_u64).unwrap_or(0) as usize;
            let total = ws.records.len();
            let head_hash = ws.record_hashes.last().cloned().unwrap_or_default();
            let records_hex: Vec<String> = if start >= total {
                Vec::new()
            } else {
                ws.records[start..].iter().map(hex::encode).collect()
            };
            mock_convex_ok(json!({
                "workspaceId": ws_id,
                "genesisHash": ws.genesis_hash,
                "checkpoint": { "headHash": head_hash, "length": total },
                "startIndex": start,
                "recordsHex": records_hex,
                "position": format!("p1:{ws_id}:{total}:{head_hash}"),
                "nextCursor": null,
            }))
        }
        "e2eeContent:contentStreamsToken" => {
            if guard.reject_new_mints {
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(
                        json!({ "status": "error", "errorMessage": "minting frozen for phase 2" }),
                    ),
                );
            }
            let ws_id = args
                .get("workspaceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            mock_convex_ok(json!({
                "bucketId": "lody-ec",
                "token": format!("streams-tok-{ws_id}"),
                "gatewayBaseUrl": format!("{}/streams", cloud.origin),
                "expiresIn": 3600,
                "attachmentToken": format!("att-tok-{ws_id}"),
            }))
        }
        other => (
            StatusCode::NOT_FOUND,
            Json(json!({ "status": "error", "errorMessage": format!("unknown rpc {other}") })),
        ),
    }
}

async fn handle_mock_today_chunk(
    State(cloud): State<MockAttachmentCloud>,
    AxumPath((ws_id, asset_id, idx)): AxumPath<(String, String, u32)>,
    headers: HeaderMap,
) -> (StatusCode, Vec<u8>) {
    let bearer = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .unwrap_or("");
    let guard = cloud.inner.lock().expect("lock mock attachment cloud");
    match guard.chunks.get(&(ws_id, asset_id, idx)) {
        Some((expected_tok, bytes)) if bearer == expected_tok => (StatusCode::OK, bytes.clone()),
        Some(_) => (StatusCode::UNAUTHORIZED, Vec::new()),
        None => (StatusCode::NOT_FOUND, Vec::new()),
    }
}

fn sample_png_bytes(seed: u32) -> Vec<u8> {
    let pixels = image::RgbaImage::from_fn(16, 16, |x, y| {
        let v = x.wrapping_mul(31) ^ y.wrapping_mul(97) ^ seed;
        image::Rgba([v as u8, (v >> 8) as u8, 128, 255])
    });
    let mut out = std::io::Cursor::new(Vec::new());
    pixels
        .write_to(&mut out, image::ImageFormat::Png)
        .expect("encode png");
    out.into_inner()
}

fn sample_asset_id(n: u32) -> String {
    const ALPHABET: &[u8] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let mut seed = u64::from(std::process::id()) << 20 | u64::from(n);
    let tail: String = (0..26)
        .map(|_| {
            let c = ALPHABET[(seed % 32) as usize] as char;
            seed = seed / 32 + 0x9E37_79B9;
            c
        })
        .collect();
    format!("ta_{tail}")
}

fn make_test_convex_jwt(sub: &str) -> String {
    let header = URL_SAFE_NO_PAD.encode(r#"{"alg":"none","typ":"JWT"}"#);
    let payload = URL_SAFE_NO_PAD.encode(format!(r#"{{"sub":"{sub}","exp":4102444800}}"#));
    format!("{header}.{payload}.sig")
}

struct MockKekCustody;

impl MobileKekCustodyBridge for MockKekCustody {
    fn wrap_kek(&self, _: String, _: String, kek: Vec<u8>) -> Result<Vec<u8>, MobileClientError> {
        Ok([&[0xA5][..], &kek].concat())
    }
    fn unwrap_kek(&self, _: String, _: String, w: Vec<u8>) -> Result<Vec<u8>, MobileClientError> {
        match w.split_first() {
            Some((0xA5, kek)) => Ok(kek.to_vec()),
            _ => Err(MobileClientError::invalid_input("bad kek frame")),
        }
    }
    fn delete_kek(&self, _: String, _: String) -> Result<(), MobileClientError> {
        Ok(())
    }
}

#[test]
fn p1_attachment_token_and_today_resolve_image_enforce_canonical_read_pregate_and_eviction() {
    let rt = shared_test_runtime();
    let dir = make_temp_dir("att-token-pregate");
    let overlay_dir = make_temp_dir("att-token-overlay");

    let listener = rt
        .block_on(tokio::net::TcpListener::bind("127.0.0.1:0"))
        .expect("bind loopback");
    let addr = listener.local_addr().expect("local addr");
    let origin = format!("http://{addr}");
    let cloud = MockAttachmentCloud {
        origin: origin.clone(),
        jwt: make_test_convex_jwt("u-gates"),
        inner: Arc::new(Mutex::new(MockAttachmentCloudInner::default())),
    };
    let app = Router::new()
        .route("/api/auth/convex/token", get(handle_mock_convex_token))
        .route("/api/action", post(handle_mock_convex_rpc))
        .route("/api/mutation", post(handle_mock_convex_rpc))
        .route("/api/query", post(handle_mock_convex_rpc))
        .route(
            "/api/workspaces/{ws}/today-assets/{asset}/chunks/{idx}",
            get(handle_mock_today_chunk),
        )
        .with_state(cloud.clone());
    let server_task = rt.spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    // 1. Open real production `MobileLodyClient` backed by `MobileConvexControlBackend`.
    let client = open_mobile_lody_client_production(MobileProductionConfig {
        server_id: "selfhost-gates".to_string(),
        base_data_dir: dir.to_string_lossy().into_owned(),
        instance_id: "inst-att".to_string(),
        control_api_url: origin.clone(),
        auth_issuer_url: origin.clone(),
        streams_sync_url: Some(format!("{origin}/streams")),
        user_id: Some("u-gates".to_string()),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .expect("open production client");
    client
        .start(
            Box::new(MockAuthBridge),
            Some(Box::new(MockKekCustody)),
            None,
            Box::new(NoopEventListener),
        )
        .expect("start production client");

    // 2. Create 6 real encrypted workspaces, mint & cache real attachment tokens in
    //    `client.mobile_backend`, and paste one uncached encrypted Today image per workspace.
    let date = "2026-12-19";
    let mut seeded = Vec::new();
    for idx in 1..=6u32 {
        let created_json = client
            .runtime_call(
                "e2eeCreateWorkspace".to_string(),
                json!({ "name": format!("Vault {idx}") }).to_string(),
            )
            .expect("e2eeCreateWorkspace");
        let created: Value = serde_json::from_str(&created_json).expect("decode created ws");
        let ws_id = WorkspaceId(
            created["workspaceId"]
                .as_str()
                .expect("workspaceId")
                .to_string(),
        );
        let genesis = created["genesisHash"]
            .as_str()
            .expect("genesisHash")
            .to_string();
        let token = client
            .e2ee_attachment_token(ws_id.0.clone())
            .expect("mint initial cached attachment token");
        assert_eq!(token, format!("att-tok-{}", ws_id.0));

        let png_bytes = sample_png_bytes(idx);
        let asset = sample_asset_id(idx);
        let sealed =
            seal_today_asset(&ws_id.0, &asset, "image/png", &png_bytes).expect("seal today image");
        {
            let mut guard = cloud.inner.lock().expect("lock cloud");
            for (chunk_idx, bytes) in sealed.chunks.iter().enumerate() {
                guard.chunks.insert(
                    (ws_id.0.clone(), asset.clone(), chunk_idx as u32),
                    (token.clone(), bytes.clone()),
                );
            }
        }
        client
            .today_open_page(
                ws_id.0.clone(),
                "u-gates".to_string(),
                date.to_string(),
                None,
            )
            .expect("open today page");
        let pasted = client
            .today_command(
                ws_id.0.clone(),
                "u-gates".to_string(),
                date.to_string(),
                MobileTodayCommand::PasteFragments {
                    position_kind: MobileTodayPasteKind::PageEnd,
                    node_id: None,
                    offset: None,
                    fragments_json: json!([{
                        "text": format!("secret image {idx}"),
                        "image": {
                            "assetId": asset,
                            "transport": "cloud",
                            "mime": "image/png",
                            "bytes": png_bytes.len(),
                            "width": 16,
                            "height": 16,
                            "encryption": sealed.encryption,
                        },
                        "children": [],
                    }])
                    .to_string(),
                },
            )
            .expect("paste encrypted today image");
        let node_id = pasted
            .page
            .visible
            .iter()
            .find(|row| row.image.as_ref().is_some_and(|img| img.encrypted))
            .expect("pasted encrypted image row")
            .id
            .clone();
        seeded.push((ws_id, genesis, token, node_id, png_bytes));
    }

    // 3. Freeze background minting on the loopback cloud, then swap in a controlled
    //    `RecordingE2eeEngine` port while keeping the real `client.mobile_backend` (with all 6
    //    cached attachment tokens), `client.today`, and `client.production_plan` intact!
    cloud.inner.lock().expect("lock cloud").reject_new_mints = true;
    let e2ee = Arc::new(RecordingE2eeEngine::new());
    let (helper_client, overlay_rt) = build_wired_client(&overlay_dir, false, Arc::clone(&e2ee));
    client
        .attach_client_port(Arc::clone(&overlay_rt) as Arc<dyn LodyClientPort>)
        .expect("attach controlled client port");

    let (ws_sealing, g_sealing, tok_sealing, node_sealing, png_sealing) = &seeded[0];
    let (ws_upgrade, g_upgrade, _tok_upgrade, node_upgrade, _) = &seeded[1];
    let (ws_wipe, g_wipe, _tok_wipe, node_wipe, _) = &seeded[2];
    let (ws_locked, g_locked, _tok_locked, node_locked, _) = &seeded[3];
    let (ws_unknown, g_unknown, _tok_unknown, node_unknown, _) = &seeded[4];
    let (ws_corrupt, g_corrupt, _tok_corrupt, node_corrupt, _) = &seeded[5];

    // --- Case 1: `SealingHeld` unlocked Guest reader MUST SUCCEED on both `e2ee_attachment_token`
    //     (cached + force-refresh) AND `today_resolve_image`! ---
    e2ee.set_mode(
        ws_sealing,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: g_sealing.clone(),
        },
    );
    e2ee.set_state(
        ws_sealing,
        E2eeStateV2::SealingHeld {
            workspace_id: ws_sealing.clone(),
            epoch: Some(1),
        },
    );
    client
        .set_workspace_read_only_for(ws_sealing.0.clone(), true)
        .expect("mark sealing_held ws as Guest");
    overlay_rt.set_workspace_read_only_for(ws_sealing, true);

    let untrimmed_sealing = format!("  {}  ", ws_sealing.0);
    let sealing_tok = client
        .e2ee_attachment_token(untrimmed_sealing.clone())
        .expect("SealingHeld Guest must be allowed to read cached e2ee_attachment_token");
    assert_eq!(sealing_tok, *tok_sealing);
    assert_eq!(e2ee.content_grant_calls(), 0);

    let resolved_path = client
        .today_resolve_image(
            untrimmed_sealing,
            "u-gates".to_string(),
            date.to_string(),
            node_sealing.clone(),
        )
        .expect("SealingHeld Guest must be allowed to resolve & decrypt Today image");
    assert_eq!(
        std::fs::read(&resolved_path).expect("read decrypted today image"),
        *png_sealing,
        "today_resolve_image under SealingHeld must decrypt exact PNG bytes"
    );

    // Force-refresh under `SealingHeld` must pass the read pre-gate and invoke `content_grant`
    // (rather than rejecting with Forbidden before reaching `content_grant`).
    let grants_before = e2ee.content_grant_calls();
    let force_err = client
        .refresh_e2ee_attachment_token(ws_sealing.0.clone(), true)
        .expect_err("RecordingE2eeEngine content_grant does not populate mobile_backend cache");
    assert!(
        matches!(
            force_err,
            MobileClientError::Failed { ref code, .. } if code == "upstream_unavailable"
        ),
        "SealingHeld force-refresh must pass canonical read pre-gate and reach post-grant cache check, got {force_err:?}"
    );
    assert_eq!(
        e2ee.content_grant_calls(),
        grants_before + 1,
        "SealingHeld force-refresh must pass canonical read pre-gate and call content_grant"
    );

    // --- Cases 2..6: Terminal / blocked custody states MUST return exact canonical error AND
    //     evict the cached attachment token from `mobile_backend`! ---
    let blocked_cases: Vec<(&str, &WorkspaceId, &str, &str, &str)> = vec![
        (
            "UpgradeRequired",
            ws_upgrade,
            g_upgrade.as_str(),
            node_upgrade.as_str(),
            "e2ee_upgrade_required",
        ),
        (
            "PendingWipe",
            ws_wipe,
            g_wipe.as_str(),
            node_wipe.as_str(),
            "e2ee_device_revoked",
        ),
        (
            "Locked",
            ws_locked,
            g_locked.as_str(),
            node_locked.as_str(),
            "e2ee_workspace_locked",
        ),
        (
            "Unknown",
            ws_unknown,
            g_unknown.as_str(),
            node_unknown.as_str(),
            "e2ee_workspace_locked",
        ),
        (
            "CorruptCustody",
            ws_corrupt,
            g_corrupt.as_str(),
            node_corrupt.as_str(),
            "e2ee_workspace_locked",
        ),
    ];

    e2ee.set_mode(
        ws_upgrade,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: g_upgrade.clone(),
        },
    );
    e2ee.set_state(
        ws_upgrade,
        E2eeStateV2::UpgradeRequired {
            workspace_id: ws_upgrade.clone(),
            upgrade_required: "v99".to_string(),
        },
    );

    e2ee.set_mode(
        ws_wipe,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: g_wipe.clone(),
        },
    );
    e2ee.set_state(
        ws_wipe,
        E2eeStateV2::PendingWipe {
            workspace_id: ws_wipe.clone(),
            wiped_reason: "revoked".to_string(),
        },
    );

    e2ee.set_mode(
        ws_locked,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: g_locked.clone(),
        },
    );
    e2ee.set_state(
        ws_locked,
        E2eeStateV2::Locked {
            workspace_id: ws_locked.clone(),
            genesis_hash: Some(g_locked.clone()),
        },
    );

    e2ee.clear_mode(ws_unknown);

    e2ee.set_mode(
        ws_corrupt,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: g_corrupt.clone(),
        },
    );
    e2ee.set_state_error(
        ws_corrupt,
        PortError::new(PortErrorKind::Internal, "corrupt custody store"),
    );

    for (label, ws, genesis, node_id, expected_msg) in blocked_cases {
        let grants_pre = e2ee.content_grant_calls();
        let tok_err = client
            .e2ee_attachment_token(format!("  {}  ", ws.0))
            .expect_err("blocked state e2ee_attachment_token must fail");
        assert_forbidden_msg(
            tok_err,
            expected_msg,
            &format!("{label} e2ee_attachment_token"),
        );

        let refresh_err = client
            .refresh_e2ee_attachment_token(ws.0.clone(), true)
            .expect_err("blocked state refresh_e2ee_attachment_token must fail");
        assert_forbidden_msg(
            refresh_err,
            expected_msg,
            &format!("{label} refresh_e2ee_attachment_token"),
        );

        let img_err = client
            .today_resolve_image(
                ws.0.clone(),
                "u-gates".to_string(),
                date.to_string(),
                node_id.to_string(),
            )
            .expect_err("blocked state today_resolve_image must fail");
        assert_forbidden_msg(
            img_err,
            expected_msg,
            &format!("{label} today_resolve_image"),
        );
        assert_eq!(
            e2ee.content_grant_calls(),
            grants_pre,
            "{label}: blocked state must fail BEFORE invoking content_grant"
        );

        // Prove cached attachment token was EVICTED from `mobile_backend`: switching back to
        // `Unlocked` and calling `e2ee_attachment_token(..., false)` MUST NOT return the old
        // cached token — it must call `engine.content_grant` again!
        e2ee.set_mode(
            ws,
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: genesis.to_string(),
            },
        );
        e2ee.set_state(
            ws,
            E2eeStateV2::Unlocked {
                workspace_id: ws.clone(),
                genesis_hash: genesis.to_string(),
                epoch: Some(1),
                can_seal_writes: true,
                installed_epochs: vec![1],
                write_grace_deadline_ms: None,
            },
        );
        let post_evict_err = client.e2ee_attachment_token(ws.0.clone()).expect_err(
            "evicted token must miss cache and call RecordingE2eeEngine::content_grant",
        );
        assert!(
            matches!(
                post_evict_err,
                MobileClientError::Failed { ref code, .. } if code == "upstream_unavailable"
            ),
            "{label}: expected cache miss -> content_grant -> upstream_unavailable, got {post_evict_err:?}"
        );
        assert_eq!(
            e2ee.content_grant_calls(),
            grants_pre + 1,
            "{label}: cached attachment token MUST have been evicted on failure"
        );
    }

    // --- Case 7: Plaintext workspace still returns InvalidInput and evicts any stale token ---
    let ws_plain = WorkspaceId("ws-att-plain".to_string());
    e2ee.set_mode(&ws_plain, WorkspaceSecurityMode::Plaintext);
    let plain_err = client
        .e2ee_attachment_token(ws_plain.0.clone())
        .expect_err("plaintext e2ee_attachment_token must fail with invalid_input");
    assert!(
        matches!(
            plain_err,
            MobileClientError::Failed { ref code, .. } if code == "invalid_input"
        ),
        "plaintext e2ee_attachment_token expected invalid_input, got {plain_err:?}"
    );

    server_task.abort();
    client.stop().expect("stop client");
    helper_client.stop().expect("stop helper client");
    drop(std::fs::remove_dir_all(&overlay_dir));
    drop(std::fs::remove_dir_all(&dir));
}

/// Regression: production `MobileLodyClient::stop()` MUST tear down its runtime, clear
/// `client_port` / `client_runtime`, scrub `AtRestKeyRing`, and close the old in-process
/// `RepoClient` so a subsequent `start()` cleanly connects a fresh `RepoClient` and runtime;
/// and `attach_client_port` MUST clear any stale `client_runtime` so `pregate_workspace_read` /
/// `pregate_workspace_write` consults the newly attached port instead of the superseded runtime.
#[test]
fn production_stop_recreates_in_process_repo_client_and_attach_clears_runtime() {
    let dir = make_temp_dir("prod-stop-restart-attach");
    let ws = WorkspaceId("ws-prod-restart".to_string());

    let client = open_mobile_lody_client_production(MobileProductionConfig {
        server_id: "official-cloud".to_string(),
        instance_id: "inst-restart".to_string(),
        control_api_url: "https://api.lody.ai/api".to_string(),
        auth_issuer_url: "https://api.lody.ai".to_string(),
        streams_sync_url: None,
        base_data_dir: dir.to_string_lossy().to_string(),
        initial_workspace_id: None,
        user_id: Some("u-restart".to_string()),
        read_only_offline: false,
    })
    .expect("open production client");

    // 1. First start -> execute_json succeeds with schemaVersion=1.
    client
        .start(
            Box::new(MockAuthBridge),
            None,
            None,
            Box::new(NoopEventListener),
        )
        .expect("first start");
    let pin_cmd = json!({
        "schemaVersion": 1,
        "command": {
            "domain": "workspace",
            "action": "pin_security_mode",
            "workspace_id": ws.0,
            "payload": { "mode": "plaintext" }
        }
    })
    .to_string();
    let pin_reply = client
        .execute_json(pin_cmd.clone())
        .expect("pin plaintext on first start");
    assert!(pin_reply.contains("\"accepted\""), "got {pin_reply}");

    // Seed a Today page before `stop()` so `RepoTodayMetaStore` persists date registration to `:meta`.
    client
        .today_open_page(
            ws.0.clone(),
            "u-restart".to_string(),
            "2026-12-21".to_string(),
            None,
        )
        .expect("open Today page before stop");
    client
        .today_command(
            ws.0.clone(),
            "u-restart".to_string(),
            "2026-12-21".to_string(),
            MobileTodayCommand::InsertFirst {
                text: Some("before stop".to_string()),
                parent_id: None,
            },
        )
        .expect("write Today item before stop");
    assert_eq!(
        client
            .today_list_dates(ws.0.clone(), "u-restart".to_string())
            .expect("list dates before stop")
            .dates,
        vec!["2026-12-21".to_string()],
    );

    // 2. Stop -> second start must cleanly rebuild `LodyClientRuntime` AND rebind
    //    `RepoTodayMetaStore` / `MetaSessionTitleResolver` onto the fresh in-process `RepoClient`.
    client.stop().expect("first stop");
    client
        .start(
            Box::new(MockAuthBridge),
            None,
            None,
            Box::new(NoopEventListener),
        )
        .expect("second start after stop");
    let hello_reply = client
        .runtime_call("hello".to_string(), "{}".to_string())
        .expect("hello after restart");
    assert!(
        hello_reply.contains("protocolVersion"),
        "restarted runtime must serve hello: {hello_reply}"
    );
    let pin_reply_2 = client
        .execute_json(pin_cmd)
        .expect("execute_json must work cleanly after stop -> start");
    assert!(pin_reply_2.contains("\"accepted\""), "got {pin_reply_2}");
    assert_eq!(
        client
            .today_list_dates(ws.0.clone(), "u-restart".to_string())
            .expect("today_list_dates must read persisted dates via fresh RepoClient after restart")
            .dates,
        vec!["2026-12-21".to_string()],
    );
    client
        .today_open_page(
            ws.0.clone(),
            "u-restart".to_string(),
            "2026-12-22".to_string(),
            None,
        )
        .expect("open second Today page after restart");
    client
        .today_command(
            ws.0.clone(),
            "u-restart".to_string(),
            "2026-12-22".to_string(),
            MobileTodayCommand::InsertFirst {
                text: Some("after restart".to_string()),
                parent_id: None,
            },
        )
        .expect("write second Today date after restart");
    assert_eq!(
        client
            .today_list_dates(ws.0.clone(), "u-restart".to_string())
            .expect("today_list_dates must include newly registered date after restart")
            .dates,
        vec!["2026-12-22".to_string(), "2026-12-21".to_string()],
    );

    // 3. `attach_client_port` replacing the production runtime MUST clear stale `client_runtime`
    //    so `pregate_workspace_read` / `today_list_dates` consults the newly attached mock port.
    let overlay_dir = make_temp_dir("prod-stop-restart-overlay");
    let e2ee = Arc::new(RecordingE2eeEngine::new());
    let ws_revoked = WorkspaceId("ws-attached-revoked".to_string());
    e2ee.set_mode(
        &ws_revoked,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: "22".repeat(32),
        },
    );
    e2ee.set_state(
        &ws_revoked,
        E2eeStateV2::PendingWipe {
            workspace_id: ws_revoked.clone(),
            wiped_reason: "revoked_by_peer".to_string(),
        },
    );
    let (helper_client, overlay_rt) = build_wired_client(&overlay_dir, false, Arc::clone(&e2ee));
    client
        .attach_client_port(Arc::clone(&overlay_rt) as Arc<dyn LodyClientPort>)
        .expect("attach replacement mock port");

    let read_err = client
        .today_list_dates(ws_revoked.0.clone(), "u-restart".to_string())
        .expect_err("pregate_workspace_read must consult newly attached port");
    assert_forbidden_msg(
        read_err,
        "e2ee_device_revoked",
        "attach_client_port must clear stale client_runtime",
    );

    client.stop().expect("final stop");
    helper_client.stop().expect("stop helper client");
    drop(std::fs::remove_dir_all(&overlay_dir));
    drop(std::fs::remove_dir_all(&dir));
}

/// Real-`RepoEngine` integration test verifying `loro-repo@abedba0` native behavior inside
/// `LodyClientRuntime` with zero Lody shadow state:
/// 1. Peer connection holds `KeyringHoldReceiving` -> `primary` calling `KeyringReleaseReceiving`
///    receives `Ack { receiving_held: true }` and fans out `is_receive_halted() == true` across
///    ALL live `Namespace` handles (including `AttachedWorkspace.ns` with 0 sessions open),
///    blocking both `pregate_workspace_write` and `check_workspace_e2ee_read_pregate` with
///    `e2ee_upgrade_required`.
/// 2. Peer releases hold -> `primary` `KeyringReleaseReceiving` receives
///    `Ack { receiving_held: false }` and clears `is_receive_halted()` natively across all live
///    handles -> reads and writes immediately succeed again.
/// 3. Active `Observation` + `drop_namespace` drains cleanly and resets `is_receive_halted()`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_loro_repo_multi_conn_receive_halted_recovery_and_drop_namespace_drain() {
    use lody_client::{check_workspace_e2ee_read_pregate, pregate_workspace_write};
    use loro_repo_client::Observed;
    use loro_repo_client::loro_repo_types::ClientRequest;
    use std::time::Duration;

    let dir = make_temp_dir("native-abedba0-multi-conn");
    let repo_dir = dir.join("repo");
    std::fs::create_dir_all(&repo_dir).expect("mkdir repo");
    let engine = RepoEngine::open_dir(&repo_dir).expect("open RepoEngine");

    let primary_client = engine.connect_in_process(ClientOptions::default());
    let peer_client = engine.connect_in_process(ClientOptions::default());

    let profile = ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-native".to_string(),
            control_api_url: "https://api.lody.ai/api".to_string(),
            auth_issuer_url: "https://api.lody.ai".to_string(),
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
    let ws = WorkspaceId("ws-native-multi-conn".to_string());
    let e2ee = Arc::new(RecordingE2eeEngine::new());
    e2ee.set_mode(&ws, WorkspaceSecurityMode::Plaintext);

    let runtime = Arc::new(LodyClientRuntime::new(
        Arc::clone(&primary_client),
        Arc::new(DummyBackend {
            profile: profile.clone(),
        }),
        Arc::new(DummyHostBridge),
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.clone(),
            initial_workspace_id: Some(ws.clone()),
            read_only_offline: false,
        })
        .await
        .expect("start runtime");

    // Verify clean initial read/write pre-gates pass (0 sessions open).
    check_workspace_e2ee_read_pregate(&runtime, &ws)
        .await
        .expect("initial read pregate");
    pregate_workspace_write(&runtime, &ws)
        .await
        .expect("initial write pregate");

    // Open a live sibling Namespace handle on primary and install an active Observation.
    let primary_ns = primary_client.namespace(&ws.0, Default::default());
    let mut obs = primary_ns
        .flock("native-drain-room")
        .observe_state(Vec::new());
    tokio::time::timeout(Duration::from_secs(2), obs.ready())
        .await
        .expect("obs ready timeout")
        .expect("obs ready ok");
    let first_ev = tokio::time::timeout(Duration::from_secs(2), obs.next())
        .await
        .expect("obs baseline timeout")
        .expect("obs baseline event");
    assert!(matches!(first_ev, Observed::Snapshot(_)));

    // 1. Peer holds receiving; primary issuing `KeyringReleaseReceiving` receives
    //    `Ack { receiving_held: true }` and fans out `receive_halted = true` to ALL live
    //    Namespace handles (`primary_ns` AND `LodyClientRuntime`'s `AttachedWorkspace.ns`).
    peer_client
        .raw_call(ClientRequest::KeyringHoldReceiving {
            namespace: ws.0.clone(),
            writer: None,
        })
        .await
        .expect("peer KeyringHoldReceiving");
    primary_client
        .raw_call(ClientRequest::KeyringReleaseReceiving {
            namespace: ws.0.clone(),
            writer: None,
        })
        .await
        .expect("primary KeyringReleaseReceiving while peer holds");

    assert!(
        primary_ns.is_receive_halted(),
        "Ack {{ receiving_held: true }} must natively preserve/set receive_halted across all live handles"
    );

    // Both read and write pre-gates on `LodyClientRuntime` fail closed with `e2ee_upgrade_required`
    // even with 0 sessions open!
    let read_err = check_workspace_e2ee_read_pregate(&runtime, &ws)
        .await
        .expect_err("read pregate must fail closed under peer ReceiveHalted");
    assert_eq!(read_err.kind, PortErrorKind::Forbidden);
    assert_eq!(read_err.message, "e2ee_upgrade_required");
    let write_err = pregate_workspace_write(&runtime, &ws)
        .await
        .expect_err("write pregate must fail closed under peer ReceiveHalted");
    assert_eq!(write_err.kind, PortErrorKind::Forbidden);
    assert_eq!(write_err.message, "e2ee_upgrade_required");

    // 2. Peer releases hold -> primary `KeyringReleaseReceiving` receives
    //    `Ack { receiving_held: false }` and clears ALL live Namespace handles natively.
    peer_client
        .raw_call(ClientRequest::KeyringReleaseReceiving {
            namespace: ws.0.clone(),
            writer: None,
        })
        .await
        .expect("peer KeyringReleaseReceiving");
    primary_client
        .raw_call(ClientRequest::KeyringReleaseReceiving {
            namespace: ws.0.clone(),
            writer: None,
        })
        .await
        .expect("primary KeyringReleaseReceiving after peer release");

    assert!(
        !primary_ns.is_receive_halted(),
        "Ack {{ receiving_held: false }} must natively clear primary_ns.is_receive_halted()"
    );
    check_workspace_e2ee_read_pregate(&runtime, &ws)
        .await
        .expect("read pregate must recover immediately after peer hold releases");
    pregate_workspace_write(&runtime, &ws)
        .await
        .expect("write pregate must recover immediately after peer hold releases");

    // 3. Re-halt, then drop_namespace -> natively drains active Observation & clears receive_halted.
    primary_client
        .raw_call(ClientRequest::KeyringHoldReceiving {
            namespace: ws.0.clone(),
            writer: None,
        })
        .await
        .expect("primary re-hold");
    assert!(primary_ns.is_receive_halted());

    let drop_res =
        tokio::time::timeout(Duration::from_secs(5), primary_client.drop_namespace(&ws.0))
            .await
            .expect("drop_namespace must not hang with active observation");
    assert!(
        drop_res.is_ok(),
        "drop_namespace must succeed cleanly: {drop_res:?}"
    );
    assert!(
        !primary_ns.is_receive_halted(),
        "drop_namespace must natively reset receive_halted on live handles"
    );
    while let Some(ev) = tokio::time::timeout(Duration::from_secs(2), obs.next())
        .await
        .expect("obs.next() must not hang after drop_namespace")
    {
        // Releasing the hold resumes the observation, so its reload may already be queued.
        assert!(matches!(ev, Observed::Invalidated | Observed::Snapshot(_)));
    }

    runtime.stop().await.expect("stop runtime");
    drop(peer_client.close().await);
    drop(primary_client.close().await);
    drop(engine);
    drop(std::fs::remove_dir_all(&dir));
}
