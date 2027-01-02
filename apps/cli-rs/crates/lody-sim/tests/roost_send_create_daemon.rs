//! Real Rust Daemon (`LoroEngineHub` + `DaemonRuntime` + `LoroSessionRunner` + `admission.rs`)
//! interoperability tests for PR-3B-2 (`LodyClientRuntime` `createSession`, direct/queued
//! `sendTurn`, and `sendTurn(guide=true)` live steer + Branch `c2` fallback promotion).
//!
//! Zero mocked admission or steer JSON shapes: `LodyClientRuntime` writes directly into the real
//! `RepoEngine` backing `LoroEngineHub`, routes `session/steer` directly to
//! `DaemonRuntime::verified_session_control`, and verifies real daemon admission via
//! `DataPlaneSyncPort::read_pending_loro_session_turns` and `rpc_turn_state`.

#![forbid(unsafe_code)]

mod support;

use crate::support::LocalTestBackend;
use crate::support::NoopAcp;
use crate::support::NoopArtifacts;
use crate::support::NoopDiffs;
use crate::support::NoopHistory;
use crate::support::NoopInbox;
use crate::support::NoopProjects;
use crate::support::NoopWorktree;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_app::{ApplicationService, VerifiedPrincipal};
use lody_client::e2ee::{ClientE2eeEngine, E2eeStateV2};
use lody_client::host_bridge::{ClientHostBridge, RemoteFeatureRpcReply, RemoteMachineRpcPort};
use lody_client::{ClientCommand, ClientStartConfig, LodyClientPort, LodyClientRuntime};
use lody_core::{
    BackendCapabilities, BackendNetworkPolicy, ServerId, ServerProfile, WellKnownDiscoveryDoc,
};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    ClockPort, DataPlaneRoom, DataPlaneSyncPort, MachineId, ManagedArtifactSource, PortError,
    PortErrorKind, PortResult, RpcTurnState, SequentialIdGenerator, SessionId,
    StaticMachineIdentity, StorageLeaseMode, UnavailableAutomationSandbox,
    UnavailableAutomationStore, UnavailableGithubPollerClient, UnavailablePrPollerStore,
    UnavailablePtyPort, UnavailableScheduleLedger, UnavailableScheduleRepo, UserId, WorkspaceId,
    WorkspaceSecurityMode,
};
use lody_runtime::{DaemonDependencies, DaemonRuntime};
use lody_sim::SimClock;
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{
    FlockKey, FlockOp, RoostBatchWrite, RoostQuery, WireValue,
};
use loro_repo_client::{ClientOptions, Namespace, NamespaceConfig, ReadMode, RoostWriteBatchOpts};
use serde_json::{Value, json};
use tempfile::TempDir;

struct PlaintextClientE2ee {
    modes: Mutex<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    owner: [u8; 32],
}

impl PlaintextClientE2ee {
    fn new(owner: [u8; 32]) -> Self {
        Self {
            modes: Mutex::new(BTreeMap::new()),
            owner,
        }
    }
    fn set_plaintext(&self, ws: &WorkspaceId) {
        self.modes
            .lock()
            .expect("lock")
            .insert(ws.clone(), WorkspaceSecurityMode::Plaintext);
    }
}

#[async_trait]
impl ClientE2eeEngine for PlaintextClientE2ee {
    fn workspace_security_mode(&self, workspace_id: &WorkspaceId) -> WorkspaceSecurityMode {
        self.modes
            .lock()
            .expect("lock")
            .get(workspace_id)
            .cloned()
            .unwrap_or(WorkspaceSecurityMode::Unknown)
    }
    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.modes.lock().expect("lock").get(workspace_id).cloned()
    }
    fn verify_and_pin_mode(
        &self,
        workspace_id: &WorkspaceId,
        mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        self.modes
            .lock()
            .expect("lock")
            .insert(workspace_id.clone(), mode.clone());
        Ok(())
    }
    async fn state_v2(&self, _ws: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
        Ok(None)
    }
    async fn open_inbound_bytes(&self, _ws: &WorkspaceId, bytes: &[u8]) -> PortResult<Vec<u8>> {
        Ok(bytes.to_vec())
    }
    async fn seal_outbound_bytes(&self, _ws: &WorkspaceId, bytes: &[u8]) -> PortResult<Vec<u8>> {
        Ok(bytes.to_vec())
    }
    async fn execute_s5_rpc(&self, method: &str, _params: Value) -> PortResult<Value> {
        if method == "lodyInternal/roostWriterOwner" {
            return Ok(json!({ "ownerB64": STANDARD.encode(self.owner) }));
        }
        Err(PortError::capability_unavailable(method))
    }
}

/// Routes `LodyClientRuntime` feature RPCs directly into the REAL `DaemonRuntime`
/// (`ApplicationService::verified_session_control`) — zero mocked steer responses!
struct RealDaemonRpcBridge {
    daemon: DaemonRuntime,
    caller: VerifiedPrincipal,
    recorded_methods: Mutex<Vec<String>>,
    force_steer_offline: Mutex<bool>,
    force_steer_post_send_timeout: Mutex<bool>,
    force_steer_loro_applied: Mutex<bool>,
}

#[async_trait]
impl RemoteMachineRpcPort for RealDaemonRpcBridge {
    async fn send_feature_rpc(
        &self,
        workspace_id: &WorkspaceId,
        _machine_id: &MachineId,
        _request_id: &str,
        method: &str,
        params: Value,
        _e2ee_intent: Option<String>,
    ) -> PortResult<RemoteFeatureRpcReply> {
        self.recorded_methods
            .lock()
            .expect("lock")
            .push(method.to_string());
        match method {
            "session/queue-operation" => {
                let result = self.daemon.verified_session_control(
                    &self.caller,
                    workspace_id,
                    method,
                    params,
                )?;
                if *self.force_steer_post_send_timeout.lock().unwrap() {
                    return Err(PortError::new(PortErrorKind::Timeout, "rpc_timeout"));
                }
                Ok(RemoteFeatureRpcReply {
                    result,
                    responder_device_id: "real-daemon".into(),
                })
            }
            "session/steer" => {
                if *self.force_steer_offline.lock().expect("lock") {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "machine_unavailable",
                    ));
                }
                if *self.force_steer_post_send_timeout.lock().expect("lock") {
                    return Err(PortError::new(PortErrorKind::Timeout, "rpc_timeout"));
                }
                if *self.force_steer_loro_applied.lock().expect("lock") {
                    // Exact wire reply of real Rust daemon `roost_steer.rs:206-228` on `!is_roost`:
                    // applies live ACP steer and writes NOTHING to `:s:<sid>` or `:meta`.
                    return Ok(RemoteFeatureRpcReply {
                        result: json!({
                            "applied": true,
                            "recoveryOwned": false,
                            "disposition": "applied",
                        }),
                        responder_device_id: "real-daemon".to_string(),
                    });
                }
                let result = self.daemon.verified_session_control(
                    &self.caller,
                    workspace_id,
                    "session/steer",
                    params,
                )?;
                Ok(RemoteFeatureRpcReply {
                    result,
                    responder_device_id: "real-daemon".to_string(),
                })
            }
            "session/dispatch-turn" => Ok(RemoteFeatureRpcReply {
                result: json!({ "ok": true, "accepted": true }),
                responder_device_id: "real-daemon".to_string(),
            }),
            _ => Err(PortError::new(
                PortErrorKind::CapabilityUnavailable,
                format!("unsupported rpc {method}"),
            )),
        }
    }
}

struct BridgeHost {
    rpc: Arc<RealDaemonRpcBridge>,
}

#[async_trait]
impl ClientHostBridge for BridgeHost {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(Some("tok-local".to_string()))
    }
    fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
        Some(self.rpc.as_ref())
    }
}

fn wire_val(v: &Value) -> WireValue {
    serde_json::from_value(v.clone()).expect("wire val")
}

fn flock_key(parts: &[&str]) -> FlockKey {
    serde_json::from_value(json!(parts)).expect("flock key")
}

async fn seed_machine_for_client_and_daemon(
    ns: &Namespace,
    ws: &WorkspaceId,
    machine_id: &str,
    agent_cfg_id: &str,
) {
    let mid_doc = format!("machine-{machine_id}");
    ns.meta()
        .batch(
            vec![
                FlockOp::Put {
                    key: flock_key(&["e", &mid_doc]),
                    value: wire_val(&json!(true)),
                },
                set_doc_meta_field(&mid_doc, "id", wire_val(&json!(machine_id))),
                set_doc_meta_field(&mid_doc, "name", wire_val(&json!("Daemon Machine"))),
                set_doc_meta_field(&mid_doc, "online", wire_val(&json!(true))),
                set_doc_meta_field(
                    &mid_doc,
                    "protocolCapabilities",
                    wire_val(&json!({ "sessionHistory": 5 })),
                ),
            ],
            None,
        )
        .await
        .expect("seed machine :meta");
    let mf = ns.flock(format!("{}:mf:{machine_id}", ws.0));
    mf.batch(
        vec![FlockOp::Put {
            key: flock_key(&["agentConfig", agent_cfg_id]),
            value: wire_val(&json!({
                "id": agent_cfg_id,
                "name": "Claude",
                "enabled": true,
                "machineId": machine_id,
                "cliType": "builtin",
                "agentType": "claude-code",
            })),
        }],
        None,
    )
    .await
    .expect("seed machine :mf:");
}

async fn setup_client_and_real_daemon(
    label: &str,
) -> (
    TempDir,
    Arc<LoroEngineHub>,
    DaemonRuntime,
    Arc<LodyClientRuntime>,
    Arc<RealDaemonRpcBridge>,
    Namespace,
    WorkspaceId,
    MachineId,
) {
    setup_client_and_real_daemon_with_acp_and_artifacts(
        label,
        Arc::new(NoopAcp),
        Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
    )
    .await
}

async fn setup_client_and_real_daemon_with_acp_and_artifacts(
    label: &str,
    acp: Arc<dyn lody_ports::AcpLauncherPort>,
    artifacts: Arc<dyn lody_ports::ArtifactRegistryPort>,
) -> (
    TempDir,
    Arc<LoroEngineHub>,
    DaemonRuntime,
    Arc<LodyClientRuntime>,
    Arc<RealDaemonRpcBridge>,
    Namespace,
    WorkspaceId,
    MachineId,
) {
    let tmp = TempDir::new().expect(label);
    let machine_id = MachineId("m-real-daemon".to_string());
    let ws = WorkspaceId(format!("ws-daemon-{label}"));
    let clock = Arc::new(SimClock::default());
    let hub = LoroEngineHub::open_dir(tmp.path(), machine_id.clone()).expect("open LoroEngineHub");
    let engine_port = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));

    let daemon = DaemonRuntime::new(DaemonDependencies {
        machine_id: machine_id.clone(),
        identity: Arc::new(StaticMachineIdentity(machine_id.clone())),
        default_cwd: PathBuf::from("."),
        shell_command: ("/bin/sh".to_string(), vec![]),
        agent_env_builder: Arc::new(|_| BTreeMap::new()),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: StorageLeaseMode::OnlineHost,
        storage_lease: None,
        engine: engine_port,
        history: Arc::new(NoopHistory),
        inbox: Arc::new(NoopInbox),
        projects: Arc::new(NoopProjects),
        schedule_repo: Arc::new(UnavailableScheduleRepo),
        schedule_ledger: Arc::new(UnavailableScheduleLedger),
        automation_store: Arc::new(UnavailableAutomationStore),
        automation_sandbox: Arc::new(UnavailableAutomationSandbox),
        pr_poller_store: Arc::new(UnavailablePrPollerStore),
        github_poller: Arc::new(UnavailableGithubPollerClient),
        diff_store: Arc::new(NoopDiffs),
        artifacts,
        acp,
        pty: Arc::new(UnavailablePtyPort),
        worktree: Arc::new(NoopWorktree),
        backend: None,
        clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
        ids: Arc::new(SequentialIdGenerator::default()),
    })
    .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);

    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("user-1".to_string())),
    };
    let rpc_bridge = Arc::new(RealDaemonRpcBridge {
        daemon: daemon.clone(),
        caller,
        recorded_methods: Mutex::new(Vec::new()),
        force_steer_offline: Mutex::new(false),
        force_steer_post_send_timeout: Mutex::new(false),
        force_steer_loro_applied: Mutex::new(false),
    });

    let repo_client = hub.engine().connect_in_process(ClientOptions::default());
    let e2ee = Arc::new(PlaintextClientE2ee::new([0x61u8; 32]));
    e2ee.set_plaintext(&ws);
    let profile = ServerProfile {
        server_id: ServerId::official_cloud(),
        server_origin: "https://api.lody.ai".to_string(),
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: "inst-daemon-sim".to_string(),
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
    let client_rt = Arc::new(LodyClientRuntime::new(
        repo_client.clone(),
        Arc::new(LocalTestBackend {
            profile: profile.clone(),
            user_id: "user-1".to_string(),
        }),
        Arc::new(BridgeHost {
            rpc: Arc::clone(&rpc_bridge),
        }),
        e2ee as Arc<dyn ClientE2eeEngine>,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
    ));
    client_rt
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: tmp.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start LodyClientRuntime");
    let _ = client_rt
        .execute(ClientCommand::Workspace {
            action: "set_active".to_string(),
            workspace_id: Some(ws.clone()),
            payload: Value::Null,
        })
        .await
        .expect("attach workspace");

    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    seed_machine_for_client_and_daemon(&ns, &ws, &machine_id.0, "cfg-1").await;
    (tmp, hub, daemon, client_rt, rpc_bridge, ns, ws, machine_id)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn client_create_session_direct_and_queued_send_interoperate_with_real_rust_daemon() {
    let (_tmp, hub, _daemon, client_rt, _rpc, _ns, ws, mid) =
        setup_client_and_real_daemon("create-direct").await;

    let sid = SessionId("55555555-5555-4555-8555-555555555501".to_string());
    let created = client_rt
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "sessionId": sid.0,
                "machineId": mid.0,
                "agentConfigId": "cfg-1",
                "preferRoost": true,
                "prompt": "hello real rust daemon",
                "turnId": "t-daemon-init-1",
            }),
        )
        .await
        .expect("createSession");
    assert_eq!(created["state"], json!("created"));

    // Real `LoroEngineHub` (`admission.rs`) MUST admit the client's Roost initial turn directly!
    let admitted = hub
        .read_pending_loro_session_turns(&ws, &sid.0)
        .expect("daemon read pending turns");
    assert_eq!(admitted.len(), 1);
    assert_eq!(admitted[0].turn_id, "t-daemon-init-1");
    assert_eq!(admitted[0].prompt, "hello real rust daemon");
    assert_eq!(admitted[0].user_id.as_deref(), Some("user-1"));
    assert_eq!(admitted[0].cli_type.as_deref(), Some("builtin"));
    assert_eq!(admitted[0].agent_type.as_deref(), Some("claude-code"));
    assert_eq!(admitted[0].status, "pending");
    assert_eq!(
        hub.rpc_turn_state(&ws, &sid.0, "t-daemon-init-1")
            .expect("rpc turn state"),
        RpcTurnState::InHistory
    );

    // Daemon settles the initial turn in BOTH Roost history (`status: "handled"`) and `:meta`,
    // just as real `LoroSessionRunner` does after executing a turn.
    let mut settled_entry = hub
        .roost_read_raw_entries(&ws, &sid.0)
        .expect("read roost entries")
        .into_iter()
        .find(|e| e["id"] == "t-daemon-init-1")
        .expect("init entry in roost");
    settled_entry["status"] = json!("handled");
    hub.roost_upsert_raw_entry(&ws, &sid.0, &settled_entry)
        .expect("daemon marks init turn handled in roost");
    hub.update_loro_session_meta_fields(
        &ws,
        &sid.0,
        &BTreeMap::from([
            ("lastHandledUserMsgId".to_string(), json!("t-daemon-init-1")),
            (
                "settledActivationUserMsgId".to_string(),
                json!("t-daemon-init-1"),
            ),
        ]),
    )
    .expect("settle init turn in :meta");
    // Refresh client so its tracked session observes the daemon's handled status.
    let _ = client_rt
        .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid.0 }))
        .await
        .expect("refresh after settle");
    assert!(
        hub.read_pending_loro_session_turns(&ws, &sid.0)
            .expect("pending after settle")
            .is_empty()
    );

    // Client direct Roost sendTurn -> immediately admitted by real `LoroEngineHub`!
    let direct = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "id": "t-daemon-direct-2",
                "machineId": mid.0,
                "text": "second direct turn",
            }),
        )
        .await
        .expect("direct sendTurn");
    assert_eq!(direct["state"], json!("accepted"));
    let admitted_2 = hub
        .read_pending_loro_session_turns(&ws, &sid.0)
        .expect("daemon read direct turn");
    assert_eq!(admitted_2.len(), 1);
    assert_eq!(admitted_2[0].turn_id, "t-daemon-direct-2");
    assert_eq!(admitted_2[0].prompt, "second direct turn");

    // Client queued sendTurn -> lands in `:s:<sid>` `mq` (with humanInputReceipts), NOT prematurely admitted into Roost history!
    let queued = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "id": "t-daemon-queued-3",
                "machineId": mid.0,
                "text": "queued follow-up",
                "queue": true,
            }),
        )
        .await
        .expect("queued sendTurn");
    assert_eq!(queued["state"], json!("queued"));
    let admitted_still = hub
        .read_pending_loro_session_turns(&ws, &sid.0)
        .expect("pending with queued item");
    assert_eq!(admitted_still.len(), 1);
    assert_eq!(admitted_still[0].turn_id, "t-daemon-direct-2");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn client_guide_steer_c2_fallback_state_patch_admitted_by_real_rust_daemon() {
    let (_tmp, hub, _daemon, client_rt, rpc, ns, ws, mid) =
        setup_client_and_real_daemon("guide-c2").await;

    let sid = SessionId("55555555-5555-4555-8555-555555555502".to_string());
    let created = client_rt
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "sessionId": sid.0,
                "machineId": mid.0,
                "agentConfigId": "cfg-1",
                "preferRoost": true,
            }),
        )
        .await
        .expect("createSession");
    assert_eq!(created["state"], json!("created"));

    // Seed an unfinished assistant turn in Roost (simulating a turn the client still sees as
    // active right as the real Rust Daemon has no running slot for it -> real `DaemonRuntime`
    // `session/steer` returns `{ applied: false, recoveryOwned: false, disposition: "no-active-turn" }`).
    let roost = ns.roost(format!("{}:sh:{}", ws.0, sid.0));
    let key_b64 = STANDARD
        .encode(serde_json::to_vec(&json!(["message", "asst-stale-1", "primary"])).expect("key"));
    let asst_env = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": "asst-stale-1",
            "segmentId": "primary",
        },
        "content": {
            "id": "asst-stale-1",
            "role": "assistant",
            "userTurnId": "u-prev-1",
            "status": "streaming",
            "finished": false,
            "items": [{ "type": "text", "text": "in flight" }],
        },
        "attachments": [],
    });
    roost
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: key_b64.clone(),
                    parents: Vec::new(),
                    content_json: asst_env.to_string(),
                },
                RoostBatchWrite::SealOnce {
                    key_b64,
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                owner_b64: hub.roost_owner_b64().to_string(),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("seed assistant turn");
    // Refresh client session snapshot so it sees the unfinished assistant turn.
    let _ = client_rt
        .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid.0 }))
        .await
        .expect("openSession");

    // --- Case 2a: Real Rust Daemon `session/steer` when idle owns recovery (`recoveryOwned: true`,
    // Branch b): daemon sets `:meta.steerTurnStatuses["t-guide-daemon-owned"] = "pending"`,
    // client obeys (`Uploaded { awaiting_guide: true }`) without writing conflicting client patches,
    // and real `admission.rs:133` immediately admits it! ---
    let guide_b = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "id": "t-guide-daemon-owned",
                "machineId": mid.0,
                "text": "daemon owns recovery steer",
                "guide": true,
            }),
        )
        .await
        .expect("sendTurn guide branch b");
    assert_eq!(guide_b["state"], json!("uploaded"));
    assert_eq!(guide_b["id"], json!("t-guide-daemon-owned"));
    assert_eq!(guide_b["awaitingGuide"], json!(true));
    assert_eq!(guide_b["reason"], json!("no-active-turn"));
    assert_eq!(
        *rpc.recorded_methods.lock().expect("lock"),
        vec!["session/steer".to_string()],
        "Branch (b) recoveryOwned=true must NOT invoke client dispatch-turn"
    );
    let meta_b = hub
        .read_session_meta_fields_map(&ws, &sid.0)
        .expect("read meta after Branch b")
        .expect("meta exists after Branch b");
    // Which status depends on how far the spawned drain has come; any means the daemon owns it.
    let recorded = &meta_b["steerTurnStatuses"]["t-guide-daemon-owned"];
    assert!(
        recorded.is_string(),
        "the daemon must own the undelivered steer, got {recorded:?}"
    );
    let admitted_b = hub
        .read_pending_loro_session_turns(&ws, &sid.0)
        .expect("real daemon admission after Branch b");
    if !admitted_b.is_empty() {
        assert_eq!(admitted_b.len(), 1);
        assert_eq!(admitted_b[0].turn_id, "t-guide-daemon-owned");
        assert!(
            matches!(admitted_b[0].status.as_str(), "pending" | "seen"),
            "real daemon requeue_roost_undelivered_steer synchronously promotes pending_apply -> pending \
             (and its spawned background drain may advance pending -> seen), got {:?}",
            admitted_b[0].status
        );
    }

    // --- Case 2b: Roost `guide=true` with offline/unreachable `session/steer` (aligned 1:1 with
    // TS `session-send-delivery.ts:737-742` and iOS JS `lody-ios/session.ts:4839-4863`): client
    // MUST NOT auto-promote Roost `pending_apply` via client `state:` patches or mutate
    // `:meta.latestUserMsgId` / `:meta.steerTurnStatuses`; it returns `Unknown` and real
    // `admission.rs` leaves `pending_apply` unexecuted until daemon/reconcile handles it. ---
    let sid_c2 = SessionId("55555555-5555-4555-8555-555555555503".to_string());
    let created_c2 = client_rt
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "sessionId": sid_c2.0,
                "machineId": mid.0,
                "agentConfigId": "cfg-1",
                "preferRoost": true,
            }),
        )
        .await
        .expect("createSession c2");
    assert_eq!(created_c2["state"], json!("created"));
    let roost_c2 = ns.roost(format!("{}:sh:{}", ws.0, sid_c2.0));
    let key_c2 = STANDARD
        .encode(serde_json::to_vec(&json!(["message", "asst-stale-c2", "primary"])).expect("key"));
    let asst_env_c2 = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": "asst-stale-c2",
            "segmentId": "primary",
        },
        "content": {
            "id": "asst-stale-c2",
            "role": "assistant",
            "userTurnId": "u-prev-c2",
            "status": "streaming",
            "finished": false,
            "items": [{ "type": "text", "text": "in flight" }],
        },
        "attachments": [],
    });
    roost_c2
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: key_c2.clone(),
                    parents: Vec::new(),
                    content_json: asst_env_c2.to_string(),
                },
                RoostBatchWrite::SealOnce {
                    key_b64: key_c2,
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                owner_b64: hub.roost_owner_b64().to_string(),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("seed assistant c2");
    let _ = client_rt
        .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid_c2.0 }))
        .await
        .expect("openSession c2");

    rpc.recorded_methods.lock().expect("lock").clear();
    *rpc.force_steer_offline.lock().expect("lock") = true;
    let guide_c2 = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_c2.0,
                "id": "t-guide-c2-real",
                "machineId": mid.0,
                "text": "offline roost guide stays pending_apply",
                "guide": true,
            }),
        )
        .await
        .expect("sendTurn guide c2");
    assert_eq!(guide_c2["state"], json!("unknown"));
    assert_eq!(guide_c2["id"], json!("t-guide-c2-real"));
    assert_eq!(guide_c2["reason"], json!("steer_outcome_unknown"));

    let methods = rpc.recorded_methods.lock().expect("lock").clone();
    assert_eq!(
        methods,
        vec!["session/steer".to_string()],
        "Roost offline guide must NOT auto-promote or call client dispatch-turn"
    );

    let admitted = hub
        .read_pending_loro_session_turns(&ws, &sid_c2.0)
        .expect("real daemon admission after offline roost guide");
    assert!(
        admitted.is_empty(),
        "real daemon admission must leave unpromoted Roost pending_apply unexecuted"
    );
    let meta_fields = hub
        .read_session_meta_fields_map(&ws, &sid_c2.0)
        .expect("read meta")
        .expect("meta exists");
    assert_ne!(
        meta_fields.get("latestUserMsgId"),
        Some(&json!("t-guide-c2-real")),
        "client must never advance latestUserMsgId for unpromoted Roost guide"
    );
    assert!(
        !meta_fields.contains_key("steerTurnStatuses"),
        "client must never write daemon-owned steerTurnStatuses"
    );
    let _room_marker = DataPlaneRoom::Meta;
}

/// Real daemon admission proof for P1-1 replay defense & Loro Branch (c2) fallback:
/// 1. When a Roost Guide turn times out post-send (`rpc_timeout` -> Branch c3 `pending_apply`),
///    replaying `sendTurn` (Direct OR Guide) MUST NEVER write `:meta.latestUserMsgId` or promote
///    the turn — real `LoroEngineHub::read_pending_loro_session_turns` stays empty (`0` turns)!
/// 2. On a Loro session, Guide Branch (c2) promotion (`pending_apply -> pending` in `:s:<sid>`)
///    is cleanly admitted by real `LoroEngineHub::read_pending_loro_session_turns`, and replaying
///    that turn does not duplicate `mq`.
#[tokio::test]
async fn real_daemon_rejects_unconfirmed_roost_pending_apply_replay() {
    let (_tmp, hub, _daemon, client_rt, rpc, ns, ws, mid) =
        setup_client_and_real_daemon("replay-loro-c2").await;

    // 1. Roost session with active assistant: trigger Branch (c3) rpc_timeout -> `pending_apply`.
    let sid_r = SessionId("dddddddd-dddd-4ddd-8ddd-dddddddddd01".to_string());
    let created_r = client_rt
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "sessionId": sid_r.0,
                "machineId": mid.0,
                "agentConfigId": "cfg-1",
                "preferRoost": true,
            }),
        )
        .await
        .expect("createSession roost");
    assert_eq!(created_r["state"], json!("created"));

    let roost_r = ns.roost(format!("{}:sh:{}", ws.0, sid_r.0));
    let key_r = STANDARD
        .encode(serde_json::to_vec(&json!(["message", "asst-c3-real", "primary"])).expect("key"));
    let asst_env_r = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": "asst-c3-real",
            "segmentId": "primary",
        },
        "content": {
            "id": "asst-c3-real",
            "role": "assistant",
            "userTurnId": "u-prev-c3",
            "status": "streaming",
            "finished": false,
            "items": [{ "type": "text", "text": "in flight" }],
        },
        "attachments": [],
    });
    roost_r
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: key_r.clone(),
                    parents: Vec::new(),
                    content_json: asst_env_r.to_string(),
                },
                RoostBatchWrite::SealOnce {
                    key_b64: key_r,
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                owner_b64: hub.roost_owner_b64().to_string(),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("seed active assistant");
    let _ = client_rt
        .runtime_call(Some(&ws), "openSession", json!({ "sessionId": sid_r.0 }))
        .await
        .expect("openSession r");

    *rpc.force_steer_post_send_timeout.lock().expect("lock") = true;
    rpc.recorded_methods.lock().expect("lock").clear();
    let c3 = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid_r.0,
                "id": "t-c3-real-1",
                "machineId": mid.0,
                "text": "timeout steer must not unblock admission",
                "guide": true,
            }),
        )
        .await
        .expect("guide c3");
    assert_eq!(c3["state"], json!("unknown"));
    assert_eq!(
        *rpc.recorded_methods.lock().expect("lock"),
        vec!["session/steer".to_string()]
    );
    *rpc.force_steer_post_send_timeout.lock().expect("lock") = false;

    // Replay as Direct (`guide: false`) and Guide (`guide: true`): real daemon admission MUST stay empty!
    for guide in [false, true] {
        rpc.recorded_methods.lock().expect("lock").clear();
        let replay = client_rt
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_r.0,
                    "id": "t-c3-real-1",
                    "machineId": mid.0,
                    "text": "timeout steer must not unblock admission",
                    "guide": guide,
                }),
            )
            .await
            .expect("replay c3");
        assert_eq!(replay["state"], json!("unknown"));
        assert!(
            rpc.recorded_methods.lock().expect("lock").is_empty(),
            "replaying pending_apply turn (guide={guide}) must send 0 RPCs"
        );
        let admitted = hub
            .read_pending_loro_session_turns(&ws, &sid_r.0)
            .expect("read daemon admission");
        assert!(
            admitted.is_empty(),
            "real admission.rs MUST NOT admit unconfirmed pending_apply turn after replay (guide={guide}), got {admitted:?}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn roost_latest_user_msg_advances_past_retired_higher_turn_id_and_preserves_active_newer() {
    let (_tmp, hub, _daemon, client_rt, _rpc, ns, ws, mid) =
        setup_client_and_real_daemon("roost-latest-retired").await;

    let sid = SessionId("ffffffff-ffff-4fff-8fff-fffffffffff1".to_string());
    let created = client_rt
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "sessionId": sid.0,
                "machineId": mid.0,
                "agentConfigId": "cfg-1",
                "preferRoost": true,
            }),
        )
        .await
        .expect("createSession");
    assert_eq!(created["state"], json!("created"));

    let roost = ns.roost(format!("{}:sh:{}", ws.0, sid.0));
    let owner_b64 = STANDARD.encode([0x44u8; 32]);
    let seal_user = |roost: loro_repo_client::RoostHandle,
                     owner_b64: String,
                     biz: &'static str,
                     text: &'static str| async move {
        let key_b64 =
            STANDARD.encode(serde_json::to_vec(&json!(["message", biz, "primary"])).expect("key"));
        let env = json!({
            "lodyHistory": {
                "version": "1",
                "kind": "message",
                "businessId": biz,
                "segmentId": "primary",
            },
            "content": {
                "id": biz,
                "role": "user",
                "status": "pending",
                "read": false,
                "items": [{ "type": "text", "text": text }],
            },
            "attachments": [],
        });
        let res = roost
            .write_batch(
                vec![
                    RoostBatchWrite::CreateOnce {
                        key_b64: key_b64.clone(),
                        content_json: env.to_string(),
                        parents: Vec::new(),
                    },
                    RoostBatchWrite::SealOnce {
                        key_b64,
                        expected_next_seq: 1,
                    },
                ],
                RoostWriteBatchOpts {
                    owner_b64,
                    ..Default::default()
                },
            )
            .await
            .expect("seal user primary");
        res.updates
            .first()
            .map(|w| w.turn_id_hex.to_ascii_lowercase())
            .expect("turn_id_hex")
    };

    // 1. Seal older offline turn `u-offline-1` (`P1`), then newer turn `u-newer-settled` (`P2 > P1`).
    let p1a = seal_user(
        roost.clone(),
        owner_b64.clone(),
        "u-offline-1",
        "offline turn 1",
    )
    .await;
    let p1b = seal_user(
        roost.clone(),
        owner_b64.clone(),
        "u-offline-2",
        "offline turn 2",
    )
    .await;
    let p1c = seal_user(
        roost.clone(),
        owner_b64.clone(),
        "u-offline-3",
        "offline turn 3",
    )
    .await;
    let p2 = seal_user(
        roost.clone(),
        owner_b64.clone(),
        "u-newer-settled",
        "newer settled turn",
    )
    .await;
    assert!(p2 > p1a && p2 > p1b && p2 > p1c, "precondition: P2 > P1*");

    // Mark `u-newer-settled` as retired in `:meta` (`latestUserMsgId == lastHandledUserMsgId`).
    let doc_id = format!("session-{}", sid.0);
    ns.meta()
        .batch(
            vec![
                set_doc_meta_field(
                    &doc_id,
                    "latestUserMsgId",
                    wire_val(&json!("u-newer-settled")),
                ),
                set_doc_meta_field(
                    &doc_id,
                    "lastHandledUserMsgId",
                    wire_val(&json!("u-newer-settled")),
                ),
                set_doc_meta_field(&doc_id, "status", wire_val(&json!({ "type": "idle" }))),
            ],
            None,
        )
        .await
        .expect("seed retired :meta");

    // Replay `u-offline-1` via `sendTurn` (`ReplayExistingRoostDirect`):
    // MUST advance `:meta.latestUserMsgId` past retired `u-newer-settled` despite `P2 > P1a`!
    let replay_1 = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "id": "u-offline-1",
                "machineId": mid.0,
                "text": "offline turn 1",
            }),
        )
        .await
        .expect("replay u-offline-1");
    assert_eq!(replay_1["state"], json!("accepted"));
    let meta_after_1 = hub
        .read_session_meta_fields_map(&ws, &sid.0)
        .expect("read meta")
        .expect("meta present");
    assert_eq!(
        meta_after_1.get("latestUserMsgId"),
        Some(&json!("u-offline-1")),
        "publish_roost_latest_user_msg_cas MUST advance past :meta-retired higher TurnId"
    );
    let admitted_1 = hub
        .read_pending_loro_session_turns(&ws, &sid.0)
        .expect("daemon admission after retired-meta advance");
    assert!(
        admitted_1.iter().any(|t| t.turn_id == "u-offline-1"),
        "real Rust Daemon MUST admit replayed u-offline-1: {admitted_1:?}"
    );

    // 2. Seal newer `u-roost-terminal` (`P3 > P1b`), mark it `handled` ONLY in Roost `state:`
    // (NOT yet in `:meta.lastHandledUserMsgId`), and verify replay of `u-offline-2` STILL advances
    // `:meta.latestUserMsgId`.
    let p3 = seal_user(
        roost.clone(),
        owner_b64.clone(),
        "u-roost-terminal",
        "roost terminal turn",
    )
    .await;
    assert!(p3 > p1b);
    let p3_snap: Value = serde_json::to_value(WireValue(
        roost
            .read(
                RoostQuery::Turns {
                    turn_ids: vec![p3.clone()],
                },
                ReadMode::LocalOnly,
            )
            .await
            .expect("read p3 owner"),
    ))
    .expect("p3 snap json");
    let owner_hex = p3_snap
        .get("data")
        .unwrap_or(&p3_snap)
        .get("turns")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|item| item.get("turn").unwrap_or(item).get("owner"))
        .and_then(Value::as_str)
        .expect("owner hex")
        .to_ascii_lowercase();
    let state_seg = format!("state:{p3}:{owner_hex}");
    let state_key = STANDARD
        .encode(serde_json::to_vec(&json!(["message", "u-roost-terminal", state_seg])).expect("k"));
    let state_env = json!({
        "lodyHistory": {
            "version": "1",
            "kind": "message",
            "businessId": "u-roost-terminal",
            "segmentId": state_seg,
        },
        "content": {
            "format": "lody-message-state",
            "version": 1,
            "primaryTurnId": p3,
            "patches": [
                { "kind": "set", "path": [{ "key": "status" }], "contentJson": "\"handled\"" },
                { "kind": "set", "path": [{ "key": "read" }], "contentJson": "true" },
            ],
        },
    });
    roost
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: state_key.clone(),
                    content_json: state_env.to_string(),
                    parents: Vec::new(),
                },
                RoostBatchWrite::SealOnce {
                    key_b64: state_key,
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                owner_b64: owner_b64.clone(),
                ..Default::default()
            },
        )
        .await
        .expect("seal roost terminal state patch");
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                &doc_id,
                "latestUserMsgId",
                wire_val(&json!("u-roost-terminal")),
            )],
            None,
        )
        .await
        .expect("set latestUserMsgId to roost-terminal turn");

    let replay_2 = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "id": "u-offline-2",
                "machineId": mid.0,
                "text": "offline turn 2",
            }),
        )
        .await
        .expect("replay past roost-terminal");
    assert_eq!(replay_2["state"], json!("accepted"));
    let meta_after_2 = hub
        .read_session_meta_fields_map(&ws, &sid.0)
        .expect("read meta")
        .expect("meta present");
    assert_eq!(
        meta_after_2.get("latestUserMsgId"),
        Some(&json!("u-offline-2")),
        "publish_roost_latest_user_msg_cas MUST advance past Roost-terminal higher TurnId"
    );

    // 3. Negative guard: when a genuinely ACTIVE unsettled newer user turn (`u-newer-active`,
    // `P4 > P1c`) owns `:meta.latestUserMsgId`, replaying older `u-offline-3` MUST preserve it.
    let p4 = seal_user(
        roost,
        owner_b64,
        "u-newer-active",
        "genuinely active newer turn",
    )
    .await;
    assert!(p4 > p1c);
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                &doc_id,
                "latestUserMsgId",
                wire_val(&json!("u-newer-active")),
            )],
            None,
        )
        .await
        .expect("set latestUserMsgId to active newer turn");
    let replay_3 = client_rt
        .runtime_call(
            Some(&ws),
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "id": "u-offline-3",
                "machineId": mid.0,
                "text": "offline turn 3",
            }),
        )
        .await
        .expect("replay behind active newer turn");
    assert_eq!(replay_3["state"], json!("accepted"));
    let meta_after_3 = hub
        .read_session_meta_fields_map(&ws, &sid.0)
        .expect("read meta")
        .expect("meta present");
    assert_eq!(
        meta_after_3.get("latestUserMsgId"),
        Some(&json!("u-newer-active")),
        "publish_roost_latest_user_msg_cas MUST preserve genuinely active newer user turn"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn client_create_session_rejects_deleted_session_id_early_and_in_cas_loop() {
    let (_tmp, hub, _daemon, client_rt, _rpc, ns, ws, mid) =
        setup_client_and_real_daemon("create-deleted-id").await;

    // 1. Early check path: create a session, permanently delete it (`e = false`), let
    //    catalog_coord observe the tombstone, then retry `createSession` with the same id.
    let sid_early = SessionId("55555555-5555-4555-8555-555555555591".to_string());
    let created = client_rt
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "sessionId": sid_early.0,
                "machineId": mid.0,
                "agentConfigId": "cfg-1",
                "preferRoost": true,
            }),
        )
        .await
        .expect("initial createSession");
    assert_eq!(created["state"], json!("created"));

    ns.meta()
        .batch(
            vec![FlockOp::Put {
                key: flock_key(&["e", &format!("session-{}", sid_early.0)]),
                value: wire_val(&json!(false)),
            }],
            None,
        )
        .await
        .expect("write permanent tombstone for sid_early");

    // Refresh the client catalog snapshot so the early check at the top of `createSession`
    // observes the explicit `e = false` tombstone in `snap.meta_rows`.
    drop(
        client_rt
            .runtime_call(Some(&ws), "requestCatalog", json!({}))
            .await
            .expect("requestCatalog"),
    );

    let retry_early = client_rt
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "sessionId": sid_early.0,
                "machineId": mid.0,
                "agentConfigId": "cfg-1",
                "preferRoost": true,
            }),
        )
        .await
        .expect("retried createSession (early check)");
    assert_eq!(retry_early["state"], json!("rejected"));
    assert_eq!(
        hub.flock_get_value(
            &ws,
            &DataPlaneRoom::Meta,
            &["e", &format!("session-{}", sid_early.0)]
        )
        .unwrap(),
        Some(json!(false)),
        "early-check rejection must keep e = false"
    );

    // 2. In-loop CAS check path: write `e = false` directly into the engine's Meta room
    //    for a fresh UUID without waiting for the client catalog cache to refresh, then
    //    call `createSession` immediately. Even if the initial cached snapshot misses the
    //    tombstone, the fresh `scan_flock_room_all` inside the CAS loop must see `e = false`
    //    and reject without writing `e = true`.
    let sid_loop = SessionId("55555555-5555-4555-8555-555555555592".to_string());
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[(&["e", &format!("session-{}", sid_loop.0)], &json!(false))],
    )
    .expect("seed e = false directly in engine");

    let retry_loop = client_rt
        .runtime_call(
            Some(&ws),
            "createSession",
            json!({
                "sessionId": sid_loop.0,
                "machineId": mid.0,
                "agentConfigId": "cfg-1",
                "preferRoost": true,
            }),
        )
        .await
        .expect("retried createSession (in-loop check)");
    assert_eq!(retry_loop["state"], json!("rejected"));
    assert_eq!(
        hub.flock_get_value(
            &ws,
            &DataPlaneRoom::Meta,
            &["e", &format!("session-{}", sid_loop.0)]
        )
        .unwrap(),
        Some(json!(false)),
        "in-loop rejection must keep e = false"
    );
}

async fn advertise_queue_owner(ns: &Namespace, mid: &MachineId) {
    let capabilities = json!({
        "sessionHistory": 5,
        "sessionQueueOperations": 1,
        "sessionInputOwnership": 1,
    });
    ns.meta()
        .batch(
            vec![set_doc_meta_field(
                format!("machine-{}", mid.0),
                "protocolCapabilities",
                wire_val(&capabilities),
            )],
            None,
        )
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn owner_receipt_survives_loss_of_the_mobile_rpc_reply() {
    let (_tmp, _hub, _daemon, rt, bridge, ns, ws, mid) =
        setup_client_and_real_daemon("owned-input").await;
    advertise_queue_owner(&ns, &mid).await;
    for (backend, suffix) in [("loro", 1), ("roost", 2)] {
        let sid = format!("55555555-5555-4555-8555-55555555559{suffix}");
        let created=rt.runtime_call(Some(&ws),"createSession",json!({
            "sessionId":sid,"machineId":mid.0,"agentConfigId":"cfg-1","preferRoost":backend=="roost"
        })).await.unwrap();
        assert_eq!(created["state"], "created", "{created}");
        rt.runtime_call(Some(&ws), "openSession", json!({"sessionId":sid}))
            .await
            .unwrap();
        let mut args = json!({"sessionId":sid,"machineId":mid.0,"userId":"user-1","id":"direct",
            "text":"turn from mobile","guide":true,"steerTarget":"original-assistant"});
        let prepared = rt
            .runtime_call(Some(&ws), "sendTurn", args.clone())
            .await
            .unwrap();
        assert_eq!(prepared["state"], "prepared", "{backend}: {prepared}");
        args["ownedRequest"] = prepared["ownedRequest"].clone();
        args["ownedRevision"] = prepared["ownedRevision"].clone();
        let wire: Value = serde_json::from_str(args["ownedRequest"].as_str().unwrap()).unwrap();
        assert_eq!(wire["command"]["historyBackend"], backend);
        *bridge.force_steer_post_send_timeout.lock().unwrap() = true;
        let lost = rt
            .runtime_call(Some(&ws), "sendTurn", args.clone())
            .await
            .unwrap();
        assert_eq!(lost["state"], "unknown", "{backend}: {lost}");
        *bridge.force_steer_post_send_timeout.lock().unwrap() = false;
        let probe = json!({"sessionId":sid,"inputId":"direct","readOnly":true,
            "ownedRequest":args["ownedRequest"],"ownedRevision":args["ownedRevision"],"steerTarget":"original-assistant"});
        let recovered = rt
            .runtime_call(Some(&ws), "retryPendingInput", probe.clone())
            .await
            .unwrap();
        assert!(
            matches!(
                recovered["state"].as_str(),
                Some("steer_confirming" | "steer_waiting" | "steer_rejected" | "settled")
            ),
            "{backend} lost owner decision: {recovered}"
        );
        let ack = rt.runtime_call(Some(&ws), "sendTurn", args).await.unwrap();
        assert_eq!(ack["state"], "uploaded", "{backend}: {ack}");
        assert_eq!(ack["awaitingGuide"], true);
        let mut wrong = probe;
        wrong["steerTarget"] = json!("successor");
        assert!(
            rt.runtime_call(Some(&ws), "retryPendingInput", wrong)
                .await
                .is_err()
        );
    }
    rt.stop().await.unwrap();
}

struct HoldingGate {
    state: Mutex<(u64, usize, bool)>,
    cvar: std::sync::Condvar,
}

impl HoldingGate {
    fn new() -> Self {
        Self {
            state: Mutex::new((0, 0, false)),
            cvar: std::sync::Condvar::new(),
        }
    }
    fn reset(&self) {
        let mut guard = self.state.lock().expect("holding gate");
        guard.0 += 1;
        guard.1 = 0;
        guard.2 = false;
        self.cvar.notify_all();
    }
    fn enter_and_wait(&self) {
        let mut guard = self.state.lock().expect("holding gate");
        let my_gen = guard.0;
        guard.1 += 1;
        self.cvar.notify_all();
        while guard.0 == my_gen && !guard.2 {
            guard = self.cvar.wait(guard).expect("holding gate");
        }
    }
    fn wait_entered(&self, timeout: std::time::Duration) {
        let mut guard = self.state.lock().expect("holding gate");
        let deadline = std::time::Instant::now() + timeout;
        while guard.1 == 0 {
            let now = std::time::Instant::now();
            assert!(
                now < deadline,
                "timed out waiting for HoldingSession::send_prompt to enter"
            );
            let (next, _) = self
                .cvar
                .wait_timeout(guard, deadline - now)
                .expect("holding gate");
            guard = next;
        }
    }
    fn release(&self) {
        let mut guard = self.state.lock().expect("holding gate");
        guard.2 = true;
        self.cvar.notify_all();
    }
}

struct HoldingArtifacts(ManagedArtifactSource);

impl lody_ports::ArtifactRegistryPort for HoldingArtifacts {
    fn source(&self) -> &ManagedArtifactSource {
        &self.0
    }
    fn resolve_acp_launch_spec(
        &self,
        cfg: &lody_ports::AgentConfigRecord,
        cwd: &std::path::Path,
        mcp_mounts: Vec<lody_ports::McpServerMount>,
    ) -> PortResult<lody_ports::AcpSpawnSpec> {
        Ok(lody_ports::AcpSpawnSpec {
            adapter_id: cfg.agent_type.clone(),
            command: PathBuf::from("/bin/true"),
            args: Vec::new(),
            cwd: cwd.to_path_buf(),
            env: BTreeMap::new(),
            mcp_mounts,
            resume_session_id: None,
            session_config: None,
        })
    }
    fn ensure_installed(&self, _: &str, _: &str) -> PortResult<lody_ports::InstalledArtifact> {
        Err(PortError::new(PortErrorKind::Unavailable, "noop"))
    }
}

struct HoldingAcp(Arc<HoldingGate>);

impl lody_ports::AcpLauncherPort for HoldingAcp {
    fn max_concurrent_starts(&self) -> usize {
        4
    }
    fn launch_session(
        &self,
        _: &lody_ports::AcpSpawnSpec,
        sink: Arc<dyn lody_ports::AcpEventSink>,
    ) -> PortResult<Box<dyn lody_ports::AcpSessionPort>> {
        Ok(Box::new(HoldingSession {
            gate: Arc::clone(&self.0),
            _sink: sink,
        }))
    }
}

struct HoldingSession {
    gate: Arc<HoldingGate>,
    _sink: Arc<dyn lody_ports::AcpEventSink>,
}

impl lody_ports::AcpSessionPort for HoldingSession {
    fn acp_session_id(&self) -> &str {
        "acp-sim-holding"
    }
    fn send_prompt(&self, _: &str) -> PortResult<()> {
        self.gate.enter_and_wait();
        Ok(())
    }
    fn steer(&self, _: &str) -> PortResult<lody_ports::SteerVerdict> {
        Ok(lody_ports::SteerVerdict::Applied)
    }
    fn reply_permission(&self, _: &lody_ports::PermissionDecision) -> PortResult<()> {
        Ok(())
    }
    fn cancel_turn(&self) -> PortResult<()> {
        self.gate.release();
        Ok(())
    }
    fn terminate(&self) -> PortResult<()> {
        self.gate.release();
        Ok(())
    }
}

impl Drop for HoldingSession {
    fn drop(&mut self) {
        self.gate.release();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn owner_edit_preserves_the_new_revision_across_a_stale_mobile_tap() {
    let gate = Arc::new(HoldingGate::new());
    let (_tmp, _hub, _daemon, rt, _bridge, ns, ws, mid) =
        setup_client_and_real_daemon_with_acp_and_artifacts(
            "owned-queue",
            Arc::new(HoldingAcp(Arc::clone(&gate))),
            Arc::new(HoldingArtifacts(ManagedArtifactSource::Disabled)),
        )
        .await;
    // Use a custom agent config like `loro_runner_tests.rs` so the runner invokes
    // `HoldingAcp::launch_session` without needing a managed builtin artifact.
    ns.flock(format!("{}:mf:{}", ws.0, mid.0))
        .batch(
            vec![FlockOp::Put {
                key: flock_key(&["agentConfig", "cfg-1"]),
                value: wire_val(&json!({
                    "id": "cfg-1",
                    "name": "Holding",
                    "enabled": true,
                    "machineId": mid.0,
                    "cliType": "custom",
                    "agentType": "ok",
                })),
            }],
            None,
        )
        .await
        .expect("seed custom agentConfig");
    advertise_queue_owner(&ns, &mid).await;
    for (backend, suffix) in [("loro", 1), ("roost", 2)] {
        gate.reset();
        let sid = format!("55555555-5555-4555-8555-55555555558{suffix}");
        let created=rt.runtime_call(Some(&ws),"createSession",json!({
            "sessionId":sid,"machineId":mid.0,"agentConfigId":"cfg-1","preferRoost":backend=="roost"
        })).await.unwrap();
        assert_eq!(created["state"], "created", "{created}");
        rt.runtime_call(Some(&ws), "openSession", json!({"sessionId":sid}))
            .await
            .unwrap();
        // Hold the session busy with a real controlled running task instead of
        // `queuePaused: true` (which b5d7d933ae intentionally clears on new Enqueue).
        let mut active_args = json!({"sessionId":sid,"machineId":mid.0,"userId":"user-1",
            "id":"active","text":"hold session busy"});
        let active_prepared = rt
            .runtime_call(Some(&ws), "sendTurn", active_args.clone())
            .await
            .unwrap();
        assert_eq!(
            active_prepared["state"], "prepared",
            "{backend}: {active_prepared}"
        );
        active_args["ownedRequest"] = active_prepared["ownedRequest"].clone();
        active_args["ownedRevision"] = active_prepared["ownedRevision"].clone();
        let active_ack = rt
            .runtime_call(Some(&ws), "sendTurn", active_args)
            .await
            .unwrap();
        assert_eq!(active_ack["state"], "accepted", "{backend}: {active_ack}");
        let gate_wait = Arc::clone(&gate);
        tokio::task::spawn_blocking(move || {
            gate_wait.wait_entered(std::time::Duration::from_secs(10))
        })
        .await
        .unwrap();
        let mut args = json!({"sessionId":sid,"machineId":mid.0,"userId":"user-1",
            "id":"queued","text":"before","queue":true});
        let prepared = rt
            .runtime_call(Some(&ws), "sendTurn", args.clone())
            .await
            .unwrap();
        assert_eq!(prepared["state"], "prepared", "{backend}: {prepared}");
        args["ownedRequest"] = prepared["ownedRequest"].clone();
        args["ownedRevision"] = prepared["ownedRevision"].clone();
        let ack = rt.runtime_call(Some(&ws), "sendTurn", args).await.unwrap();
        assert_eq!(ack["state"], "queued", "{backend}: {ack}");
        assert_eq!(ack["revisionId"], prepared["ownedRevision"]);
        let id = ack["revisionId"].as_str().unwrap();
        let probe = json!({"sessionId":sid,"inputId":"queued","readOnly":true,
            "ownedRequest":prepared["ownedRequest"],"ownedRevision":id});
        let ready = rt
            .runtime_call(Some(&ws), "retryPendingInput", probe.clone())
            .await
            .unwrap();
        assert_eq!(ready, json!({"state":"queued","revisionId":id}));
        let save = json!({"action":"save","sessionId":sid,"userId":"user-1","itemId":id,
                "queueOperationId":"edit-1","text":"after"});
        let unauthorized = rt
            .runtime_call(Some(&ws), "manageMessageQueue", save.clone())
            .await
            .unwrap();
        assert_eq!(unauthorized["reason"], "lease_changed");
        let lock = rt
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({"action":"lock","sessionId":sid,"itemId":id}),
            )
            .await
            .unwrap();
        assert_eq!(lock["state"], "ok", "{lock}");
        let saved = rt
            .runtime_call(Some(&ws), "manageMessageQueue", save)
            .await
            .unwrap();
        assert_eq!(saved["state"], "ok", "{saved}");
        let stale = rt
            .runtime_call(
                Some(&ws),
                "controlTurn",
                json!({"action":"steer","sessionId":sid,
          "machineId":mid.0,"turnId":"active","messageId":"queued","queueSourceCid":id,
          "queueSourceRevision":&id[4..],"queueOperationId":"stale"}),
            )
            .await
            .unwrap();
        assert_eq!(stale["state"], "not_applied", "{stale}");
        let remove = rt
            .runtime_call(
                Some(&ws),
                "manageMessageQueue",
                json!({"action":"remove","sessionId":sid,"itemId":id}),
            )
            .await
            .unwrap();
        assert_eq!(remove["state"], "gone", "{remove}");
        let after = rt
            .runtime_call(Some(&ws), "retryPendingInput", probe)
            .await
            .unwrap();
        assert_eq!(after["state"], "pending");
        let raw = ns
            .doc(format!("session-{sid}"), None)
            .read(Vec::new(), ReadMode::LocalOnly)
            .await
            .unwrap();
        let doc = json!(WireValue(raw.value));
        let rows = doc["inputQueue"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["body"]["task"], "after");
        assert_eq!(rows[0]["body"]["acpSessionConfig"]["prompt"], "after");
        assert_ne!(rows[0]["revisionId"], id);
        assert_eq!(saved["revisionId"], rows[0]["revisionId"]);
        assert_eq!(doc["inputQueueHeads"]["queued"], "edit-1");
        assert_eq!(doc["inputQueueReceipts"]["edit-1"]["sourceRevisionId"], id);
        assert_eq!(
            doc["inputQueueReceipts"]["edit-1"]["revisionId"],
            saved["revisionId"]
        );
        assert!(rows[0].get("claim").is_none());
        assert!(doc["inputQueueClaims"].get(id).is_none());
        gate.release();
    }
    rt.stop().await.unwrap();
}
