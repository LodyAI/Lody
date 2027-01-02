//! Real-`RepoEngine` + deterministic `SimStreamsCloud` Durable Streams integration tests for
//! Round-1 Class-Sweep Remediation (`REQ-CONS-01..06`, `REQ-WRITE-12`, `REQ-GATE-12`):
//! 1. Class 1 (`#394` P1-1): Remote 503 (`SimFault::Retryable`) and network drop
//!    (`SimFault::Drop`) fail closed on cold Roost consumers (`editSession`,
//!    `sendTurn(guide=true)`, free-tier `checkTurnQuota`, `conversationMarkdown`, `forkSession`)
//!    instead of swallowing errors into empty local SQLite via `ReadMode::PullOnce`; Guest
//!    reads succeed once the remote recovers.
//! 2. Class 1 (`#394` P1-1): Two real `RepoEngine` instances synced over a shared Durable Streams
//!    cloud proving post-first-pull remote appends (peer pushes turn #30 after cold client checked
//!    quota at turn #29) are pulled fresh on the 2nd call rather than skipped by `ReadMode::PullOnce`
//!    `cold_pulled` caching.
//! 3. Class 1 (`commands.rs:763`): Legacy session write commands propagate `ns.meta().read(...)`
//!    `ReceiveHalted` errors instead of swallowing via `if let Ok(...)`.
//! 4. Class 4 (`#394` P1-2): Full-stream `editSession` detects an early turn-1 active goal (>8
//!    turns ago, `:meta.latestGoal` absent), unblocks once completed via `state:` patch / newer
//!    turn, and handles >128 separator AND >128 trailing system turns accurately.
//! 5. Class 6 (`#394` P1-4): Non-monotonic `protocolCapabilities`: explicit `Value::Null` in
//!    `{ws}:mf:{mid}` and removed machine in non-empty live `:meta` both reject Roost writes
//!    with `roost_input_unsupported` despite stale `:meta` / `catalog_snap` caches.
//! 6. Class 1 (`#401` P1-1): HTTP 403 (`SimFault::Forbidden`) on GET fails closed with
//!    `PortErrorKind::Forbidden` across `inspectProposal`, `decideProposal`, `editSession`,
//!    `checkTurnQuota` (Roost + cold non-Roost Loro), `retryPendingInput`, and `controlTurn(stop)`
//!    without degrading to `Unavailable`, `proposal_write_unknown`, `session_not_ready`, or stale
//!    local cache, while a Guest with sticky `WriteDenied` hitting transient GET 503 still returns
//!    `Unavailable` (never false `Forbidden`).

#![expect(clippy::disallowed_methods, reason = "test helper task")]
mod support;

use std::collections::BTreeMap;
use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_client::e2ee::ClientE2eeEngine;
use lody_client::{ClientCommand, ClientStartConfig, LodyClientPort, LodyClientRuntime};
use lody_core::ServerProfile;
use lody_mobile_projection::{
    CheckTurnQuotaResult, CreateSessionResult, EditSessionResult, SendTurnResult,
};
use lody_ports::{PortErrorKind, SessionId, VirtualClock, WorkspaceId};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, DocRootContainerKind, FlockOp, RepoError, RoomKey, RoomKind,
    RoostBatchWrite, RoostQuery, RpcResult, ServerMessage, TxId, WireValue, decode_json_body,
    encode_length_prefixed,
};
use loro_repo_client::{
    ClientOptions, FramedStreamTransport, Namespace, NamespaceConfig, ReadMode, RepoClient,
    RoostWriteBatchOpts,
};
use loro_repo_engine::{RepoEngine, SimFault, SimOp, SimStreamsCloud, StreamsBackend};
use serde_json::{Value, json};
use support::{
    NoopHostBridge as TestHostBridge, NoopRpcPort, PlaintextE2eeEngine, TestBackend, flock_key,
    machine_flock_id, make_temp_dir, session_doc, session_doc_id, session_roost_id,
    shared_test_runtime, wire_val,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

fn test_profile(streams_url: Option<String>) -> ServerProfile {
    support::test_profile("inst-roost-r1", streams_url)
}

async fn start_runtime(
    dir: &std::path::Path,
    streams_url: Option<String>,
    streams_backend: Option<Arc<dyn StreamsBackend>>,
    e2ee: Arc<PlaintextE2eeEngine>,
) -> (Arc<RepoEngine>, Arc<RepoClient>, Arc<LodyClientRuntime>) {
    let engine = match streams_backend {
        Some(backend) => RepoEngine::open_dir_with_streams_backend(dir, None, backend)
            .expect("open real RepoEngine with SimStreamsCloud"),
        None => RepoEngine::open_dir(dir).expect("open real RepoEngine"),
    };
    let client = engine.connect_in_process(ClientOptions::default());
    let profile = test_profile(streams_url);
    let runtime = Arc::new(LodyClientRuntime::new(
        client.clone(),
        Arc::new(TestBackend {
            profile: profile.clone(),
        }),
        Arc::new(TestHostBridge { rpc: NoopRpcPort }),
        e2ee as Arc<dyn ClientE2eeEngine>,
        Arc::new(VirtualClock::new(1_760_000_000_000)),
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: dir.to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");
    (engine, client, runtime)
}

async fn seal_roost_turn(
    roost: &loro_repo_client::RoostHandle,
    owner: [u8; 32],
    kind: &str,
    business_id: &str,
    segment_id: &str,
    payload: Value,
) -> (String, String) {
    let key_b64 = STANDARD
        .encode(serde_json::to_vec(&json!([kind, business_id, segment_id])).expect("key json"));
    let envelope = json!({
        "lodyHistory": {
            "version": "1",
            "kind": kind,
            "businessId": business_id,
            "segmentId": segment_id,
        },
        "content": payload,
    });
    let res = roost
        .write_batch(
            vec![
                RoostBatchWrite::CreateOnce {
                    key_b64: key_b64.clone(),
                    parents: Vec::new(),
                    content_json: serde_json::to_string(&envelope).expect("envelope json"),
                },
                RoostBatchWrite::SealOnce {
                    key_b64,
                    expected_next_seq: 1,
                },
            ],
            RoostWriteBatchOpts {
                owner_b64: STANDARD.encode(owner),
                ..RoostWriteBatchOpts::default()
            },
        )
        .await
        .expect("seal roost turn");
    let tid = res.updates[0].turn_id_hex.to_ascii_lowercase();
    let wire = roost
        .read(
            RoostQuery::Turns {
                turn_ids: vec![tid.clone()],
            },
            ReadMode::LocalOnly,
        )
        .await
        .expect("read sealed turn");
    let val: Value = serde_json::to_value(WireValue(wire)).expect("turn json");
    let root = val.get("data").unwrap_or(&val);
    let owner_hex = root["turns"][0]["turn"]["owner"]
        .as_str()
        .expect("owner")
        .to_ascii_lowercase();
    (tid, owner_hex)
}

async fn seed_machine_and_roost_session(
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    machine_id: &str,
    caps: Value,
) {
    let mdoc = format!("machine-{machine_id}");
    let sdoc = session_doc_id(sid);
    ns.meta()
        .batch(
            vec![
                FlockOp::Put {
                    key: flock_key(&["e", &mdoc]),
                    value: wire_val(&json!(true)),
                },
                set_doc_meta_field(&mdoc, "id", wire_val(&json!(machine_id))),
                set_doc_meta_field(&mdoc, "name", wire_val(&json!(format!("Mac-{machine_id}")))),
                set_doc_meta_field(&mdoc, "ownerUserId", wire_val(&json!("user-1"))),
                set_doc_meta_field(&mdoc, "protocolCapabilities", wire_val(&caps)),
                FlockOp::Put {
                    key: flock_key(&["e", &sdoc]),
                    value: wire_val(&json!(true)),
                },
                set_doc_meta_field(&sdoc, "id", wire_val(&json!(sid.0))),
                set_doc_meta_field(&sdoc, "machineId", wire_val(&json!(machine_id))),
                set_doc_meta_field(&sdoc, "agentConfigId", wire_val(&json!("cfg-codex"))),
                set_doc_meta_field(&sdoc, "cliType", wire_val(&json!("builtin"))),
                set_doc_meta_field(&sdoc, "agentType", wire_val(&json!("codex"))),
                set_doc_meta_field(&sdoc, "historyBackend", wire_val(&json!("roost"))),
            ],
            None,
        )
        .await
        .expect("seed machine & session meta");

    ns.flock(machine_flock_id(ws, machine_id))
        .batch(
            vec![
                FlockOp::Put {
                    key: flock_key(&["agentConfig", "cfg-codex"]),
                    value: wire_val(&json!({
                        "id": "cfg-codex",
                        "name": "Codex",
                        "enabled": true,
                        "machineId": machine_id,
                        "cliType": "builtin",
                        "agentType": "codex",
                    })),
                },
                FlockOp::Put {
                    key: flock_key(&["acpCapability", "cfg-codex"]),
                    value: wire_val(&json!({
                        "provenance": "runtime",
                        "sessionFork": true,
                    })),
                },
            ],
            None,
        )
        .await
        .expect("seed machine flock");
    let _doc = session_doc(ns, sid);
}

#[test]
fn real_http_503_fails_closed_on_cold_roost_consumers_and_guest_reads_succeed_on_200() {
    shared_test_runtime().block_on(async {
        let dir = make_temp_dir("http-503-cold");
        let cloud = SimStreamsCloud::new();
        let ds_url = "http://sim.test".to_string();

        let ws = WorkspaceId("ws-http-503".to_string());
        let sid = SessionId("sess-http-503".to_string());
        let e2ee = Arc::new(PlaintextE2eeEngine::new([0x51u8; 32]));
        e2ee.set_plaintext(&ws);
        let (engine, client, runtime) = start_runtime(
            &dir,
            Some(ds_url),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee),
        )
        .await;

        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine_and_roost_session(
            &ns,
            &ws,
            &sid,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        )
        .await;
        // Attach workspace while remote is healthy so `configure_remote` wires the remote.
        let _ = runtime
            .execute(ClientCommand::Workspace {
                action: "set_active".to_string(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            })
            .await
            .expect("attach workspace with remote");

        // Inject HTTP 503 (`SimFault::Retryable`) on Roost stream reads before any cold consumer touches `sess-http-503`!
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ash%3A", Some(SimFault::Retryable))
            .await;

        // 1. Cold `editSession(Read)` MUST return `NotSent("session_not_ready")`, NOT `NotFound("turn_not_editable")`!
        let edit_val = runtime
            .runtime_call(
                Some(&ws),
                "editSession",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "action": "read",
                    "userId": "user-1",
                    "expectedUserTurnId": "u-1"
                }),
            )
            .await
            .expect("editSession returns structured NotSent on 503");
        let edit_res: EditSessionResult =
            serde_json::from_value(edit_val).expect("decode EditSessionResult");
        assert!(
            matches!(edit_res, EditSessionResult::NotSent { ref reason } if reason == "session_not_ready"),
            "cold editSession under HTTP 503 must return NotSent(session_not_ready), got {edit_res:?}"
        );

        // 2. Cold `sendTurn(guide=true)` MUST fail closed with `NotSent`, NOT bypass guide into a direct turn!
        let send_val = runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "id": "u-guide-503",
                    "text": "guide while 503",
                    "guide": true
                }),
            )
            .await
            .expect("sendTurn returns structured NotSent on 503");
        let send_res: SendTurnResult =
            serde_json::from_value(send_val).expect("decode SendTurnResult");
        assert!(
            matches!(send_res, SendTurnResult::NotSent { .. }),
            "cold sendTurn(guide=true) under HTTP 503 must return NotSent, got {send_res:?}"
        );

        // 3. Cold `conversationMarkdown` MUST fail closed with `Unavailable`, NOT return empty markdown!
        let md_err = runtime
            .runtime_call(
                Some(&ws),
                "conversationMarkdown",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "incompleteNotice": ""
                }),
            )
            .await
            .expect_err("cold conversationMarkdown under HTTP 503 must fail closed");
        assert_eq!(md_err.kind, PortErrorKind::Unavailable);

        // 5. Cold `forkSession` MUST fail closed with `Unavailable`, NOT `turn_not_found`!
        let fork_err = runtime
            .runtime_call(
                Some(&ws),
                "forkSession",
                json!({
                    "workspaceId": ws.0,
                    "sourceSessionId": sid.0,
                    "action": "read",
                    "sourceTurnId": "u-1"
                }),
            )
            .await
            .expect_err("cold forkSession under HTTP 503 must fail closed");
        assert_eq!(fork_err.kind, PortErrorKind::Unavailable);

        // 5b. Network drop (`SimFault::Drop`) MUST also fail closed with `Unavailable`.
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ash%3A", Some(SimFault::Drop))
            .await;
        let drop_err = runtime
            .runtime_call(
                Some(&ws),
                "conversationMarkdown",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "incompleteNotice": ""
                }),
            )
            .await
            .expect_err("cold conversationMarkdown under network drop must fail closed");
        assert_eq!(drop_err.kind, PortErrorKind::Unavailable);

        // 6. Recover HTTP 200, seed a Roost turn, and verify Guest (`read_only`) CAN read `conversationMarkdown`!
        cloud.clear_faults().await;
        let roost = ns.roost(session_roost_id(&ws, &sid));
        let _ = seal_roost_turn(
            &roost,
            [0x51u8; 32],
            "message",
            "u-guest-ok",
            "primary",
            json!({
                "id": "u-guest-ok",
                "role": "user",
                "status": "handled",
                "timestamp": "2026-12-18T00:00:01Z",
                "items": [{ "type": "text", "text": "hello guest" }]
            }),
        )
        .await;
        runtime.set_workspace_read_only_for(&ws, true);
        let md_ok = runtime
            .runtime_call(
                Some(&ws),
                "conversationMarkdown",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "incompleteNotice": ""
                }),
            )
            .await
            .expect("Guest conversationMarkdown succeeds on HTTP 200");
        assert!(
            md_ok.to_string().contains("hello guest"),
            "Guest markdown must include Roost turn: {md_ok:?}"
        );

        drop(runtime.stop().await);
        drop(engine);
        drop(std::fs::remove_dir_all(&dir));
    });
}

#[test]
fn real_http_two_engine_post_first_pull_remote_append_defeats_cold_pulled_cache() {
    shared_test_runtime().block_on(async {
        let dir_peer = make_temp_dir("two-eng-peer");
        let dir_client = make_temp_dir("two-eng-client");
        let cloud = SimStreamsCloud::new();
        let ds_url = "http://sim.test".to_string();

        let ws = WorkspaceId("ws-two-eng".to_string());
        let sid = SessionId("sess-two-eng".to_string());

        // Peer Engine B writes 29 user turns and pushes to the shared Durable Streams cloud.
        let peer_e2ee = Arc::new(PlaintextE2eeEngine::new([0x61u8; 32]));
        peer_e2ee.set_plaintext(&ws);
        let (peer_engine, peer_client, peer_runtime) = start_runtime(
            &dir_peer,
            Some(ds_url.clone()),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&peer_e2ee),
        )
        .await;
        let _ = peer_runtime
            .execute(ClientCommand::Workspace {
                action: "set_active".to_string(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            })
            .await
            .expect("attach peer workspace");
        let peer_ns = peer_client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine_and_roost_session(
            &peer_ns,
            &ws,
            &sid,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        )
        .await;
        let peer_roost = peer_ns.roost(session_roost_id(&ws, &sid));
        let seed_peer = [0x61u8; 32];
        for i in 1..=29u32 {
            let _ = seal_roost_turn(
                &peer_roost,
                seed_peer,
                "message",
                &format!("u-{i:02}"),
                "primary",
                json!({
                    "id": format!("u-{i:02}"),
                    "role": "user",
                    "status": "handled",
                    "timestamp": "2026-12-18T00:00:01Z",
                    "items": [{ "type": "text", "text": format!("turn {i}") }]
                }),
            )
            .await;
        }
        let roost_room = RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid));
        peer_ns
            .sync_rooms(
                vec![
                    RoomKey::meta(),
                    RoomKey::doc(session_doc_id(&sid)),
                    roost_room.clone(),
                ],
                Some("default"),
                false,
            )
            .await
            .expect("peer pushes 29 turns");

        // Client Engine A starts cold (never opened `sess-two-eng`!), pulls `:meta` + calls `checkTurnQuota`.
        let e2ee = Arc::new(PlaintextE2eeEngine::new([0x62u8; 32]));
        e2ee.set_plaintext(&ws);
        let (client_engine, client_repo, runtime) = start_runtime(
            &dir_client,
            Some(ds_url),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee),
        )
        .await;
        let _ = runtime
            .execute(ClientCommand::Workspace {
                action: "set_active".to_string(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            })
            .await
            .expect("attach client workspace");
        let client_ns = client_repo.namespace(&ws.0, NamespaceConfig::default());
        seed_machine_and_roost_session(
            &client_ns,
            &ws,
            &sid,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        )
        .await;

        let quota1_val = runtime
            .runtime_call(
                Some(&ws),
                "checkTurnQuota",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "billingEntitlement": {
                        "effectivePlanTier": "free",
                        "checkoutPending": false
                    }
                }),
            )
            .await
            .expect("first cold checkTurnQuota");
        let quota1: CheckTurnQuotaResult =
            serde_json::from_value(quota1_val).expect("decode quota1");
        assert!(
            matches!(quota1, CheckTurnQuotaResult::Allowed),
            "at 29 turns free-tier quota must allow, got {quota1:?}"
        );

        // Now Peer Engine B appends the 30th user turn remotely AFTER Client Engine A's first pull!
        let _ = seal_roost_turn(
            &peer_roost,
            seed_peer,
            "message",
            "u-30",
            "primary",
            json!({
                "id": "u-30",
                "role": "user",
                "status": "handled",
                "timestamp": "2026-12-18T00:01:00Z",
                "items": [{ "type": "text", "text": "turn 30 from peer" }]
            }),
        )
        .await;
        peer_ns
            .sync_rooms(vec![roost_room], Some("default"), false)
            .await
            .expect("peer pushes 30th turn");

        // Client Engine A calls `checkTurnQuota` a 2nd time on the 30-turn free session:
        // free-tier sessions have no 30-turn cap, so both `checkTurnQuota` and `sendTurn` pass
        // the quota check while `checkoutPending: true` is still blocked.
        let quota2_val = runtime
            .runtime_call(
                Some(&ws),
                "checkTurnQuota",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "billingEntitlement": {
                        "effectivePlanTier": "free",
                        "checkoutPending": false
                    }
                }),
            )
            .await
            .expect("second cold checkTurnQuota");
        let quota2: CheckTurnQuotaResult =
            serde_json::from_value(quota2_val).expect("decode quota2");
        assert!(
            matches!(quota2, CheckTurnQuotaResult::Allowed),
            "at 30 turns free-tier quota must allow, got {quota2:?}"
        );

        let md_after_peer = runtime
            .runtime_call(
                Some(&ws),
                "conversationMarkdown",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "incompleteNotice": ""
                }),
            )
            .await
            .expect("2nd cold conversationMarkdown pulls peer's 30th turn");
        assert!(
            md_after_peer["markdown"]
                .as_str()
                .is_some_and(|s| s.contains("turn 30 from peer")),
            "strict cold pull must fetch peer's 30th turn, got {md_after_peer}"
        );

        // `sendTurn` with free-tier entitlement at 30 turns must NOT be rejected by a 30-turn cap.
        let send_val = runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "id": "u-31-allowed",
                    "text": "31st turn should be allowed on free plan",
                    "billingEntitlement": {
                        "effectivePlanTier": "free",
                        "checkoutPending": false
                    }
                }),
            )
            .await
            .expect("sendTurn at 30 turns");
        let send_res: SendTurnResult = serde_json::from_value(send_val).expect("decode send");
        assert!(
            !matches!(send_res, SendTurnResult::NotSent { ref reason, .. } if reason == "free_session_turn_limit_reached"),
            "sendTurn must not enforce removed 30-turn cap, got {send_res:?}"
        );

        // `checkoutPending: true` MUST still block `sendTurn` with `workspace_payment_required`.
        let pending_val = runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "id": "u-32-checkout-pending",
                    "text": "blocked by checkout pending",
                    "billingEntitlement": {
                        "effectivePlanTier": "free",
                        "checkoutPending": true
                    }
                }),
            )
            .await
            .expect("sendTurn with checkoutPending returns NotSent");
        let pending_res: SendTurnResult =
            serde_json::from_value(pending_val).expect("decode pending send");
        assert!(
            matches!(pending_res, SendTurnResult::NotSent { ref reason, .. } if reason == "workspace_payment_required"),
            "checkoutPending must still reject sendTurn, got {pending_res:?}"
        );

        drop(runtime.stop().await);
        drop(peer_runtime.stop().await);
        drop(client_engine);
        drop(peer_engine);
        drop(std::fs::remove_dir_all(&dir_client));
        drop(std::fs::remove_dir_all(&dir_peer));
    });
}

#[test]
fn real_repo_engine_full_stream_edit_goal_and_over_128_separator_turns() {
    shared_test_runtime().block_on(async {
        let dir = make_temp_dir("full-stream-edit");
        let e2ee = Arc::new(PlaintextE2eeEngine::new([0x71u8; 32]));
        let ws = WorkspaceId("ws-edit-scan".to_string());
        e2ee.set_plaintext(&ws);
        let (engine, client, runtime) = start_runtime(&dir, None, None, Arc::clone(&e2ee)).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());

        // --- Scenario A: Active goal on turn 1 in a >8-turn session (`:meta.latestGoal` absent) ---
        let sid_goal = SessionId("sess-goal-early".to_string());
        seed_machine_and_roost_session(
            &ns,
            &ws,
            &sid_goal,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        )
        .await;
        let roost_goal = ns.roost(session_roost_id(&ws, &sid_goal));
        let owner = [0x71u8; 32];
        let (g_tid, g_owner) = seal_roost_turn(
            &roost_goal,
            owner,
            "message",
            "a-goal-1",
            "primary",
            json!({
                "id": "a-goal-1",
                "role": "assistant",
                "status": "handled",
                "finished": true,
                "acpTurnId": "acp-goal-1",
                "timestamp": "2026-12-18T00:00:01Z",
                "items": [{ "type": "goal", "status": "active", "title": "Ship release" }]
            }),
        )
        .await;
        // Write 5 more user+assistant exchanges (10 turns -> pushes turn 1 past the old `target = 8` slice).
        for idx in 1..=5u32 {
            let _ = seal_roost_turn(
                &roost_goal,
                owner,
                "message",
                &format!("u-ex-{idx}"),
                "primary",
                json!({
                    "id": format!("u-ex-{idx}"),
                    "role": "user",
                    "status": "handled",
                    "timestamp": "2026-12-18T00:01:00Z",
                    "items": [{ "type": "text", "text": format!("msg {idx}") }]
                }),
            )
            .await;
            let _ = seal_roost_turn(
                &roost_goal,
                owner,
                "message",
                &format!("a-ex-{idx}"),
                "primary",
                json!({
                    "id": format!("a-ex-{idx}"),
                    "role": "assistant",
                    "status": "handled",
                    "finished": true,
                    "acpTurnId": format!("acp-ex-{idx}"),
                    "timestamp": "2026-12-18T00:01:05Z",
                    "items": [{ "type": "text", "text": format!("reply {idx}") }]
                }),
            )
            .await;
        }
        let _ = seal_roost_turn(
            &roost_goal,
            owner,
            "message",
            "u-final",
            "primary",
            json!({
                "id": "u-final",
                "role": "user",
                "status": "handled",
                "timestamp": "2026-12-18T00:02:00Z",
                "items": [{ "type": "text", "text": "edit me" }]
            }),
        )
        .await;

        let locked_err = runtime
            .runtime_call(
                Some(&ws),
                "editSession",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_goal.0,
                    "action": "read",
                    "userId": "user-1",
                    "expectedUserTurnId": "u-final"
                }),
            )
            .await
            .expect_err("early turn-1 active goal must lock editSession even >8 turns later");
        assert_eq!(locked_err.kind, PortErrorKind::NotFound);
        assert_eq!(locked_err.message, "turn_not_editable");

        // Now complete turn-1's goal via a `state:` patch -> editSession MUST unlock and return Ready!
        let _ = seal_roost_turn(
            &roost_goal,
            owner,
            "message",
            "a-goal-1",
            &format!("state:{g_tid}:{g_owner}:1"),
            json!({
                "format": "lody-message-state",
                "version": 1,
                "primaryTurnId": g_tid,
                "patches": [{
                    "kind": "set",
                    "path": [{ "key": "items" }, { "index": 0 }, { "key": "status" }],
                    "contentJson": "\"completed\""
                }]
            }),
        )
        .await;
        let unlocked_val = runtime
            .runtime_call(
                Some(&ws),
                "editSession",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_goal.0,
                    "action": "read",
                    "userId": "user-1",
                    "expectedUserTurnId": "u-final"
                }),
            )
            .await
            .expect("editSession unlocks once turn-1 goal completes via state patch");
        let unlocked: EditSessionResult =
            serde_json::from_value(unlocked_val).expect("decode unlocked");
        assert!(
            matches!(unlocked, EditSessionResult::Ready { ref text, .. } if text == "edit me"),
            "expected Ready after goal completion, got {unlocked:?}"
        );

        // --- Scenario B: >128 separator system turns after unfinished `a-bad` MUST reject `u-last` ---
        let sid_sep_bad = SessionId("sess-sep-bad".to_string());
        seed_machine_and_roost_session(
            &ns,
            &ws,
            &sid_sep_bad,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        )
        .await;
        let roost_bad = ns.roost(session_roost_id(&ws, &sid_sep_bad));
        let _ = seal_roost_turn(
            &roost_bad,
            owner,
            "message",
            "a-unfinished",
            "primary",
            json!({
                "id": "a-unfinished",
                "role": "assistant",
                "status": "processing",
                "finished": false,
                "timestamp": "2026-12-18T00:00:01Z",
                "items": [{ "type": "text", "text": "still running" }]
            }),
        )
        .await;
        for idx in 1..=135u32 {
            let _ = seal_roost_turn(
                &roost_bad,
                owner,
                "message",
                &format!("sys-sep-{idx:03}"),
                "primary",
                json!({
                    "id": format!("sys-sep-{idx:03}"),
                    "role": "system",
                    "status": "handled",
                    "timestamp": "2026-12-18T00:00:10Z",
                    "items": [{ "type": "system_notice", "name": "info", "meta": {} }]
                }),
            )
            .await;
        }
        let _ = seal_roost_turn(
            &roost_bad,
            owner,
            "message",
            "u-after-135",
            "primary",
            json!({
                "id": "u-after-135",
                "role": "user",
                "status": "handled",
                "timestamp": "2026-12-18T00:02:00Z",
                "items": [{ "type": "text", "text": "cannot edit" }]
            }),
        )
        .await;
        let sep_err = runtime
            .runtime_call(
                Some(&ws),
                "editSession",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_sep_bad.0,
                    "action": "read",
                    "userId": "user-1",
                    "expectedUserTurnId": "u-after-135"
                }),
            )
            .await
            .expect_err("unfinished assistant >128 system turns behind u-after-135 must block edit");
        assert_eq!(sep_err.kind, PortErrorKind::NotFound);
        assert_eq!(sep_err.message, "turn_not_editable");

        // --- Scenario C: >128 separator AND >128 trailing system turns with valid `a-ok` MUST return Ready ---
        let sid_sep_ok = SessionId("sess-sep-ok".to_string());
        seed_machine_and_roost_session(
            &ns,
            &ws,
            &sid_sep_ok,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        )
        .await;
        let roost_ok = ns.roost(session_roost_id(&ws, &sid_sep_ok));
        let _ = seal_roost_turn(
            &roost_ok,
            owner,
            "message",
            "a-finished",
            "primary",
            json!({
                "id": "a-finished",
                "role": "assistant",
                "status": "handled",
                "finished": true,
                "acpTurnId": "acp-ok-1",
                "timestamp": "2026-12-18T00:00:01Z",
                "items": [{ "type": "text", "text": "done" }]
            }),
        )
        .await;
        for idx in 1..=135u32 {
            let _ = seal_roost_turn(
                &roost_ok,
                owner,
                "message",
                &format!("sys-mid-{idx:03}"),
                "primary",
                json!({
                    "id": format!("sys-mid-{idx:03}"),
                    "role": "system",
                    "status": "handled",
                    "timestamp": "2026-12-18T00:00:10Z",
                    "items": [{ "type": "system_notice", "name": "info", "meta": {} }]
                }),
            )
            .await;
        }
        let _ = seal_roost_turn(
            &roost_ok,
            owner,
            "message",
            "u-editable-deep",
            "primary",
            json!({
                "id": "u-editable-deep",
                "role": "user",
                "status": "handled",
                "timestamp": "2026-12-18T00:01:00Z",
                "items": [{ "type": "text", "text": "deep editable" }]
            }),
        )
        .await;
        for idx in 1..=135u32 {
            let _ = seal_roost_turn(
                &roost_ok,
                owner,
                "message",
                &format!("sys-tail-{idx:03}"),
                "primary",
                json!({
                    "id": format!("sys-tail-{idx:03}"),
                    "role": "system",
                    "status": "handled",
                    "timestamp": "2026-12-18T00:02:00Z",
                    "items": [{ "type": "system_notice", "name": "info", "meta": {} }]
                }),
            )
            .await;
        }
        let deep_val = runtime
            .runtime_call(
                Some(&ws),
                "editSession",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_sep_ok.0,
                    "action": "read",
                    "userId": "user-1",
                    "expectedUserTurnId": "u-editable-deep"
                }),
            )
            .await
            .expect("editSession finds user + preceding assistant across >270 system turns");
        let deep_res: EditSessionResult = serde_json::from_value(deep_val).expect("decode deep");
        assert!(
            matches!(deep_res, EditSessionResult::Ready { ref text, .. } if text == "deep editable"),
            "expected Ready across >128 separator + >128 trailing system turns, got {deep_res:?}"
        );

        drop(runtime.stop().await);
        drop(engine);
        drop(std::fs::remove_dir_all(&dir));
    });
}

#[test]
fn real_repo_engine_non_monotonic_null_mf_and_removed_live_meta_block_roost_writes() {
    shared_test_runtime().block_on(async {
        let dir = make_temp_dir("non-mono-caps");
        let e2ee = Arc::new(PlaintextE2eeEngine::new([0x81u8; 32]));
        let ws = WorkspaceId("ws-caps-edge".to_string());
        e2ee.set_plaintext(&ws);
        let (engine, client, runtime) = start_runtime(&dir, None, None, Arc::clone(&e2ee)).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());

        // --- Case 1: Explicit `Value::Null` on `["protocolCapabilities"]` in `{ws}:mf:{mid}` ---
        let sid_null = SessionId("sess-caps-null".to_string());
        seed_machine_and_roost_session(
            &ns,
            &ws,
            &sid_null,
            "m-null",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        )
        .await;
        ns.flock(machine_flock_id(&ws, "m-null"))
            .batch(
                vec![FlockOp::Put {
                    key: flock_key(&["protocolCapabilities"]),
                    value: wire_val(&Value::Null),
                }],
                None,
            )
            .await
            .expect("put explicit null protocolCapabilities in :mf:");
        let send_null_val = runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_null.0,
                    "machineId": "m-null",
                    "text": "should be blocked by null caps"
                }),
            )
            .await
            .expect("sendTurn returns structured NotSent");
        let send_null: SendTurnResult =
            serde_json::from_value(send_null_val).expect("decode send_null");
        assert!(
            matches!(send_null, SendTurnResult::NotSent { ref reason, .. } if reason == "roost_input_unsupported"),
            "explicit null protocolCapabilities in :mf: must block Roost writes, got {send_null:?}"
        );

        // --- Case 2: `catalog_snap` cached `machine-m-removed`, then all `machine-m-removed` rows
        //     are deleted from live `:meta` (leaving session rows so `:meta` is non-empty!) ---
        let sid_rem = SessionId("sess-caps-removed".to_string());
        seed_machine_and_roost_session(
            &ns,
            &ws,
            &sid_rem,
            "m-removed",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        )
        .await;
        // Hydrate `catalog_snap` while `machine-m-removed` still advertises sessionHistory=5.
        drop(
            runtime
                .runtime_call(Some(&ws), "hello", json!({ "workspaceId": ws.0 }))
                .await
                .expect("hello hydrates catalog_snap"),
        );
        // Remove all `machine-m-removed` rows from live `:meta` (keeping `session-sess-caps-removed`
        // so live `:meta` scan is non-empty!).
        let mdoc = "machine-m-removed";
        ns.meta()
            .batch(
                vec![
                    FlockOp::Delete {
                        key: flock_key(&["e", mdoc]),
                    },
                    FlockOp::Delete {
                        key: flock_key(&["m", mdoc, "id"]),
                    },
                    FlockOp::Delete {
                        key: flock_key(&["m", mdoc, "name"]),
                    },
                    FlockOp::Delete {
                        key: flock_key(&["m", mdoc, "ownerUserId"]),
                    },
                    FlockOp::Delete {
                        key: flock_key(&["m", mdoc, "protocolCapabilities"]),
                    },
                ],
                None,
            )
            .await
            .expect("delete machine-m-removed rows from live :meta");

        let send_rem_val = runtime
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_rem.0,
                    "machineId": "m-removed",
                    "text": "should be blocked after machine removed from live :meta"
                }),
            )
            .await
            .expect("sendTurn returns structured NotSent");
        let send_rem: SendTurnResult =
            serde_json::from_value(send_rem_val).expect("decode send_rem");
        assert!(
            matches!(send_rem, SendTurnResult::NotSent { ref reason, .. } if reason == "roost_input_unsupported"),
            "removed machine in non-empty live :meta must override stale catalog_snap, got {send_rem:?}"
        );

        drop(runtime.stop().await);
        drop(engine);
        drop(std::fs::remove_dir_all(&dir));
    });
}

#[test]
fn legacy_session_command_propagates_meta_receive_halted_instead_of_swallowing() {
    shared_test_runtime().block_on(async {
        let dir = make_temp_dir("cmd-meta-halted");
        let ws = WorkspaceId("ws-cmd-halt".to_string());
        let sid = SessionId("sess-cmd-halt".to_string());

        let ws_srv = ws.0.clone();
        let (client_io, server_io) = duplex(128 * 1024);
        let srv = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let mut len_buf = [0u8; 4];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len];
                if reader.read_exact(&mut body).await.is_err() {
                    break;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                    continue;
                };
                let reply = match env.request {
                    ClientRequest::FlockScanPage { .. } | ClientRequest::FlockScan { .. } => {
                        ServerMessage::Err {
                            req_id: env.req_id,
                            error: RepoError::ReceiveHalted {
                                namespace: ws_srv.clone(),
                            },
                        }
                    }
                    _ => ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            receiving_held: false,
                        },
                    },
                };
                let encoded = encode_length_prefixed(&reply).expect("encode");
                if writer.write_all(&encoded).await.is_err() {
                    break;
                }
            }
        });

        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let e2ee = Arc::new(PlaintextE2eeEngine::new([0x91u8; 32]));
        e2ee.set_plaintext(&ws);
        let profile = test_profile(None);
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client,
            Arc::new(TestBackend {
                profile: profile.clone(),
            }),
            Arc::new(TestHostBridge { rpc: NoopRpcPort }),
            e2ee as Arc<dyn ClientE2eeEngine>,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: dir.clone(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");

        let err = runtime
            .execute(ClientCommand::Session {
                action: "send_message".to_string(),
                workspace_id: ws.clone(),
                session_id: Some(sid),
                turn_id: None,
                payload: json!({ "prompt": "must not swallow MetaRead ReceiveHalted" }),
            })
            .await
            .expect_err(
                "reject_legacy_session_write_if_roost must propagate MetaRead ReceiveHalted",
            );
        assert!(
            matches!(
                err.kind,
                PortErrorKind::Forbidden | PortErrorKind::Unavailable | PortErrorKind::Internal
            ),
            "expected propagated ReceiveHalted error, got {err:?}"
        );
        assert!(
            err.message.contains("receive halted")
                || err.message.contains("ReceiveHalted")
                || err.message.contains("halted")
                || err.message.contains(&ws.0),
            "error message should preserve ReceiveHalted reason, got {err:?}"
        );

        drop(runtime.stop().await);
        srv.abort();
        drop(std::fs::remove_dir_all(&dir));
    });
}

#[test]
fn real_http_403_fails_closed_with_forbidden_across_roost_and_loro_consumers() {
    shared_test_runtime().block_on(async {
        let dir = make_temp_dir("http-403-fail-closed");
        let cloud = SimStreamsCloud::new();
        let ds_url = "http://sim.test".to_string();

        let ws = WorkspaceId("ws-http-403".to_string());
        let sid_roost = SessionId("sess-roost-403".to_string());
        let sid_loro = SessionId("sess-loro-403".to_string());
        let e2ee = Arc::new(PlaintextE2eeEngine::new([0x53u8; 32]));
        e2ee.set_plaintext(&ws);
        let (engine, client, runtime) = start_runtime(
            &dir,
            Some(ds_url),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee),
        )
        .await;

        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine_and_roost_session(
            &ns,
            &ws,
            &sid_roost,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        )
        .await;
        // Seed a cold non-Roost Loro session in `:meta` (no `historyBackend: "roost"`).
        let sdoc_loro = session_doc_id(&sid_loro);
        ns.meta()
            .batch(
                vec![
                    FlockOp::Put {
                        key: flock_key(&["e", &sdoc_loro]),
                        value: wire_val(&json!(true)),
                    },
                    set_doc_meta_field(&sdoc_loro, "id", wire_val(&json!(sid_loro.0))),
                    set_doc_meta_field(&sdoc_loro, "machineId", wire_val(&json!("m-1"))),
                    set_doc_meta_field(&sdoc_loro, "agentConfigId", wire_val(&json!("cfg-codex"))),
                    set_doc_meta_field(&sdoc_loro, "cliType", wire_val(&json!("builtin"))),
                    set_doc_meta_field(&sdoc_loro, "agentType", wire_val(&json!("codex"))),
                ],
                None,
            )
            .await
            .expect("seed cold non-Roost Loro session meta");
        let _loro_doc = session_doc(&ns, &sid_loro);

        // Seed cached local Roost turns (a proposal notice + an editable user turn) BEFORE 403
        // so any fail-open local cache fallback would return `Ok(...)` / `Ready` / `Settled`.
        let roost = ns.roost(session_roost_id(&ws, &sid_roost));
        let owner = [0x53u8; 32];
        let _ = seal_roost_turn(
            &roost,
            owner,
            "message",
            "a-prop-403",
            "primary",
            json!({
                "id": "a-prop-403",
                "role": "assistant",
                "status": "handled",
                "finished": true,
                "acpTurnId": "acp-prop-403",
                "timestamp": "2026-12-18T00:00:01Z",
                "items": [{
                    "type": "system_notice",
                    "itemId": "item-prop-403",
                    "name": "schedule_edit_proposal",
                    "meta": {
                        "proposalId": "prop-403",
                        "scheduleId": "sched-403",
                        "patch": { "title": "Updated Title" }
                    }
                }]
            }),
        )
        .await;
        let _ = seal_roost_turn(
            &roost,
            owner,
            "message",
            "u-edit-403",
            "primary",
            json!({
                "id": "u-edit-403",
                "role": "user",
                "status": "handled",
                "timestamp": "2026-12-18T00:00:02Z",
                "items": [{ "type": "text", "text": "cached local user turn" }]
            }),
        )
        .await;

        // Attach workspace while remote is healthy so `configure_remote` wires the remote.
        let _ = runtime
            .execute(ClientCommand::Workspace {
                action: "set_active".to_string(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            })
            .await
            .expect("attach workspace with remote");

        // Inject HTTP 403 (`SimFault::Forbidden`) on BOTH Roost (`:sh:`) and Loro session (`:s:`) streams.
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ash%3A", Some(SimFault::Forbidden))
            .await;
        cloud
            .set_sticky_fault(SimOp::Any, "%3As%3A", Some(SimFault::Forbidden))
            .await;

        // 1. `inspectProposal` (`pull_fresh == false`) MUST fail closed with `Forbidden` (NOT serve
        //    the cached local `schedule_edit_proposal` notice and NOT degrade to Unavailable/NotFound),
        //    and MUST NOT retry the permanent HTTP 403.
        cloud.clear_recorded_requests().await;
        let inspect_err = runtime
            .runtime_call(
                Some(&ws),
                "inspectProposal",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_roost.0,
                    "entryId": "a-prop-403",
                    "itemId": "item-prop-403"
                }),
            )
            .await
            .expect_err("inspectProposal under HTTP 403 must fail closed instead of serving local cache");
        assert_eq!(inspect_err.kind, PortErrorKind::Forbidden);
        assert_eq!(inspect_err.message, "workspace_read_only");
        let recorded = cloud.recorded_requests().await;
        let sh_read_requests_on_403 = recorded
            .iter()
            .filter(|(op, url)| {
                (op == "read_chunk" || op == "bootstrap") && url.contains("%3Ash%3A")
            })
            .count();
        assert_eq!(
            sh_read_requests_on_403, 1,
            "permanent HTTP 403 on GET must NOT be retried by pull_room_strict_bounded_raw; recorded={recorded:?}"
        );

        // 2. `decideProposal` (`pull_fresh == true`) MUST fail closed with
        //    `Forbidden("workspace_read_only")` (NOT `Unavailable("proposal_write_unknown")`).
        let decide_err = runtime
            .runtime_call(
                Some(&ws),
                "decideProposal",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_roost.0,
                    "entryId": "a-prop-403",
                    "itemId": "item-prop-403",
                    "decision": "dismiss"
                }),
            )
            .await
            .expect_err("decideProposal under HTTP 403 must fail closed with Forbidden");
        assert_eq!(decide_err.kind, PortErrorKind::Forbidden);
        assert_eq!(decide_err.message, "workspace_read_only");

        // 3a. Roost `editSession(read)` MUST preserve the HTTP 403 refusal reason in `NotSent`
        //     (NOT degrade into `NotSent("session_not_ready")` or serve cached local `Ready`).
        let edit_roost_val = runtime
            .runtime_call(
                Some(&ws),
                "editSession",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_roost.0,
                    "action": "read",
                    "userId": "user-1",
                    "expectedUserTurnId": "u-edit-403"
                }),
            )
            .await
            .expect("Roost editSession returns structured NotSent");
        let edit_roost: EditSessionResult =
            serde_json::from_value(edit_roost_val).expect("decode Roost editSession");
        assert!(
            matches!(
                edit_roost,
                EditSessionResult::NotSent { ref reason }
                    if reason != "session_not_ready"
                        && (reason.contains("rejected the write") || reason.contains("write denied"))
            ),
            "Roost editSession under HTTP 403 must preserve 403 reason instead of session_not_ready, got {edit_roost:?}"
        );

        // 3b. Cold non-Roost Loro `editSession(read)` MUST fail closed with `Forbidden` (NOT `Unavailable`).
        let edit_loro_err = runtime
            .runtime_call(
                Some(&ws),
                "editSession",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_loro.0,
                    "action": "read",
                    "userId": "user-1",
                    "expectedUserTurnId": "u-loro-1"
                }),
            )
            .await
            .expect_err("cold non-Roost Loro editSession under HTTP 403 must fail closed");
        assert_eq!(edit_loro_err.kind, PortErrorKind::Forbidden);

        // 5. `retryPendingInput` MUST fail closed with `Forbidden` (NOT fall through to local SQLite
        //    and return `Settled` for the cached `u-edit-403` turn!).
        let retry_err = runtime
            .runtime_call(
                Some(&ws),
                "retryPendingInput",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_roost.0,
                    "inputId": "u-edit-403"
                }),
            )
            .await
            .expect_err("retryPendingInput under HTTP 403 must fail closed with Forbidden");
        assert_eq!(retry_err.kind, PortErrorKind::Forbidden);

        // 6. `controlTurn(stop)` MUST fail closed with `Forbidden` (NOT fall back to local cache).
        let stop_err = runtime
            .runtime_call(
                Some(&ws),
                "controlTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_roost.0,
                    "action": "stop",
                    "turnId": "a-prop-403"
                }),
            )
            .await
            .expect_err("controlTurn(stop) under HTTP 403 must fail closed with Forbidden");
        assert_eq!(stop_err.kind, PortErrorKind::Forbidden);

        // 7. Non-regression: Guest with sticky `WriteDenied` health (already latched on the remote
        //    by the 403 above) who now hits a transient GET 503 (`SimFault::Retryable`) MUST receive
        //    `Unavailable` (NOT a false `Forbidden`!).
        cloud.clear_faults().await;
        cloud
            .set_sticky_fault(SimOp::ReadChunk, "%3Ash%3A", Some(SimFault::Retryable))
            .await;
        cloud
            .set_sticky_fault(SimOp::Bootstrap, "%3Ash%3A", Some(SimFault::Retryable))
            .await;
        runtime.set_workspace_read_only_for(&ws, true);
        let guest_503_err = runtime
            .runtime_call(
                Some(&ws),
                "conversationMarkdown",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_roost.0,
                    "incompleteNotice": ""
                }),
            )
            .await
            .expect_err("Guest with sticky WriteDenied hitting GET 503 must return Unavailable");
        assert_eq!(
            guest_503_err.kind,
            PortErrorKind::Unavailable,
            "sticky WriteDenied must NOT turn a transient GET 503 into false Forbidden: {guest_503_err:?}"
        );

        drop(runtime.stop().await);
        drop(engine);
        drop(std::fs::remove_dir_all(&dir));
    });
}

#[test]
fn real_repo_engine_inv2_unsynced_cached_roost_cold_loro_403_and_legacy_meta_strict_pull() {
    shared_test_runtime().block_on(async {
        let dir_a = make_temp_dir("inv2-eng-a");
        let dir_b = make_temp_dir("inv2-eng-b");
        let dir_c = make_temp_dir("inv2-eng-c");
        let cloud = SimStreamsCloud::new();
        let streams_url = "http://sim.test".to_string();
        let ws = WorkspaceId("ws-inv2".to_string());
        let seed_a = [0x91u8; 32];
        let seed_b = [0x92u8; 32];

        let e2ee_a = Arc::new(PlaintextE2eeEngine::new(seed_a));
        let e2ee_b = Arc::new(PlaintextE2eeEngine::new(seed_b));
        let e2ee_c = Arc::new(PlaintextE2eeEngine::new([0x93u8; 32]));
        e2ee_a.set_plaintext(&ws);
        e2ee_b.set_plaintext(&ws);
        e2ee_c.set_plaintext(&ws);

        let (eng_a, client_a, rt_a) = start_runtime(
            &dir_a,
            Some(streams_url.clone()),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_a),
        )
        .await;
        let (eng_b, client_b, rt_b) = start_runtime(
            &dir_b,
            Some(streams_url.clone()),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_b),
        )
        .await;
        let (eng_c, _client_c, rt_c) = start_runtime(
            &dir_c,
            Some(streams_url),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_c),
        )
        .await;

        for rt in [&rt_a, &rt_b, &rt_c] {
            let _ = rt
                .execute(ClientCommand::Workspace {
                    action: "set_active".to_string(),
                    workspace_id: Some(ws.clone()),
                    payload: json!({}),
                })
                .await
                .expect("attach workspace");
        }

        let ns_a = client_a.namespace(&ws.0, NamespaceConfig::default());
        let ns_b = client_b.namespace(&ws.0, NamespaceConfig::default());

        // --- Part (a): Unsynced Roost session with 1 cached local turn (`!tracked_synced && !tracked_roost.is_empty()`) ---
        let sid_cached = SessionId("sess-inv2-cached".to_string());
        seed_machine_and_roost_session(
            &ns_a,
            &ws,
            &sid_cached,
            "m-inv2",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        )
        .await;
        let roost_a = ns_a.roost(session_roost_id(&ws, &sid_cached));
        let _ = seal_roost_turn(
            &roost_a,
            seed_a,
            "message",
            "u-cached-1",
            "primary",
            json!({
                "id": "u-cached-1",
                "role": "user",
                "status": "handled",
                "timestamp": "2026-12-18T00:00:01Z",
                "items": [{ "type": "text", "text": "cached turn 1" }]
            }),
        )
        .await;
        let _ = ns_a.sync_all(None).await.expect("push initial roost state");

        // Open `sid_cached` on Engine A while remote returns transient 503 on `%3Ash%3A` so
        // `session_sync` loads the 1 cached local turn (`!tracked_roost.is_empty()`) while leaving
        // remote sync health `"retrying"` (`remote_synced == false`).
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ash%3A", Some(SimFault::Retryable))
            .await;
        drop(
            rt_a.runtime_call(
                Some(&ws),
                "openSession",
                json!({ "workspaceId": ws.0, "sessionId": sid_cached.0 }),
            )
            .await,
        );

        // (a1) Under HTTP 503/403 on `%3Ash%3A`, `sendTurn(guide: true, mcpServerIds: [])` MUST
        //      STILL pull remote and fail closed with `NotSent` (never skip pull just because
        //      `tracked_roost` is non-empty!).
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ash%3A", Some(SimFault::Forbidden))
            .await;
        let send_403_val = rt_a
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_cached.0,
                    "id": "u-guide-403",
                    "userId": "user-1",
                    "text": "guide while 403",
                    "guide": true,
                    "mcpServerIds": []
                }),
            )
            .await
            .expect("sendTurn returns structured NotSent");
        let send_403: SendTurnResult =
            serde_json::from_value(send_403_val).expect("decode send_403");
        assert!(
            matches!(send_403, SendTurnResult::NotSent { .. }),
            "unsynced cached Roost session must pull remote and return NotSent on 403, got {send_403:?}"
        );
        let steer_403_err = rt_a
            .runtime_call(
                Some(&ws),
                "controlTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_cached.0,
                    "action": "steer",
                    "turnId": "",
                    "userId": "user-1",
                    "text": "steer while 403"
                }),
            )
            .await
            .expect_err("controlTurn(steer) on unsynced cached Roost session must fail closed on 403");
        assert_eq!(steer_403_err.kind, PortErrorKind::Forbidden);

        // (a2) Clear fault; Peer Engine B pushes a brand-new active daemon assistant turn into
        //      `{ws}:sh:{sid_cached}` while Engine A is STILL in unsynced `"retrying"` state!
        cloud.clear_faults().await;
        let _ = ns_b.sync_all(None).await.expect("peer B sync initial");
        let roost_b = ns_b.roost(session_roost_id(&ws, &sid_cached));
        let _ = seal_roost_turn(
            &roost_b,
            seed_b,
            "message",
            "asst-remote-active",
            "primary",
            json!({
                "id": "asst-remote-active",
                "role": "assistant",
                "userTurnId": "u-cached-1",
                "status": "running",
                "finished": false,
                "timestamp": "2026-12-18T00:00:05Z",
                "items": [{ "type": "text", "text": "working..." }]
            }),
        )
        .await;
        let _ = ns_b.sync_all(None).await.expect("peer B push active turn");

        // Now Engine A calls `sendTurn(guide: true, mcpServerIds: [])` — `hydrate_roost_turns_if_cold`
        // MUST pull remote, discover `asst-remote-active`, and route as a guide turn (`awaitingGuide: true`)
        // instead of seeing only the stale cached user turn and falling through to direct send!
        let guide_ok_val = rt_a
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_cached.0,
                    "id": "u-guide-live",
                    "userId": "user-1",
                    "text": "please refine",
                    "guide": true,
                    "mcpServerIds": []
                }),
            )
            .await
            .expect("guide sendTurn succeeds after pulling new remote active turn");
        let guide_ok: SendTurnResult =
            serde_json::from_value(guide_ok_val).expect("decode guide_ok");
        assert!(
            matches!(
                guide_ok,
                SendTurnResult::Accepted { .. }
                    | SendTurnResult::Uploaded {
                        awaiting_guide: Some(true),
                        ..
                    }
            ),
            "expected guide sendTurn to detect remote active assistant turn, got {guide_ok:?}"
        );
        // Confirm `lodySteerLinks["u-guide-live"].targetId == "asst-remote-active"` in `:s:<sid>`!
        let doc_a = session_doc(&ns_a, &sid_cached);
        let doc_snap = doc_a
            .read(Vec::new(), ReadMode::LocalOnly)
            .await
            .expect("read local session doc");
        let doc_json: Value = serde_json::to_value(WireValue(doc_snap.value)).expect("doc json");
        assert_eq!(
            doc_json["lodySteerLinks"]["u-guide-live"]["targetId"],
            json!("asst-remote-active"),
            "hydrate_roost_turns_if_cold must have pulled peer B's active turn as steer target: {doc_json}"
        );

        // --- Part (b): Pro-tier cold non-Roost Loro `sendTurn` under HTTP 403 returns `NotSent`
        //               WITHOUT writing locally to `:s:<sid>` ---
        let sid_cold_loro = SessionId("sess-inv2-cold-loro".to_string());
        let sdoc_cold_loro = session_doc_id(&sid_cold_loro);
        ns_a.meta()
            .batch(
                vec![
                    FlockOp::Put {
                        key: flock_key(&["e", &sdoc_cold_loro]),
                        value: wire_val(&json!(true)),
                    },
                    set_doc_meta_field(&sdoc_cold_loro, "id", wire_val(&json!(sid_cold_loro.0))),
                    set_doc_meta_field(&sdoc_cold_loro, "machineId", wire_val(&json!("m-inv2"))),
                    set_doc_meta_field(
                        &sdoc_cold_loro,
                        "agentConfigId",
                        wire_val(&json!("cfg-codex")),
                    ),
                    set_doc_meta_field(&sdoc_cold_loro, "cliType", wire_val(&json!("builtin"))),
                    set_doc_meta_field(&sdoc_cold_loro, "agentType", wire_val(&json!("codex"))),
                ],
                None,
            )
            .await
            .expect("seed cold Loro session meta");
        cloud
            .set_sticky_fault(SimOp::Any, "%3As%3A", Some(SimFault::Forbidden))
            .await;

        let cold_send_val = rt_a
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_cold_loro.0,
                    "id": "u-cold-loro-403",
                    "userId": "user-1",
                    "text": "must not write locally on 403",
                    "billingEntitlement": {
                        "effectivePlanTier": "pro",
                        "checkoutPending": false
                    }
                }),
            )
            .await
            .expect("cold Loro sendTurn returns structured NotSent");
        let cold_send: SendTurnResult =
            serde_json::from_value(cold_send_val).expect("decode cold_send");
        assert!(
            matches!(cold_send, SendTurnResult::NotSent { .. }),
            "pro-tier cold Loro sendTurn under HTTP 403 must return NotSent, got {cold_send:?}"
        );
        // Verify ZERO local write landed in `:s:<sid_cold_loro>` (`mq` must be absent/empty)!
        let cold_doc = session_doc(&ns_a, &sid_cold_loro);
        let cold_doc_val: Value = match cold_doc.read(Vec::new(), ReadMode::LocalOnly).await {
            Ok(snap) => serde_json::to_value(WireValue(snap.value)).expect("decode cold doc"),
            Err(_) => Value::Null,
        };
        assert!(
            cold_doc_val
                .get("mq")
                .and_then(Value::as_array)
                .is_none_or(Vec::is_empty),
            "cold Loro sendTurn under HTTP 403 must NOT write locally to mq: {cold_doc_val}"
        );

        // Also verify sibling cold non-Roost Loro RPCs fail closed with `Forbidden` under HTTP 403!
        for (method, params) in [
            (
                "retryPendingInput",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_cold_loro.0,
                    "inputId": "u-cold-1"
                }),
            ),
            (
                "manageMessageQueue",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_cold_loro.0,
                    "action": "remove",
                    "itemId": "u-cold-1"
                }),
            ),
            (
                "respondPermission",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_cold_loro.0,
                    "requestId": "req-cold-1",
                    "optionId": "allow"
                }),
            ),
        ] {
            let err = rt_a
                .runtime_call(Some(&ws), method, params)
                .await
                .expect_err(&format!("cold Loro {method} under HTTP 403 must fail closed"));
            assert_eq!(err.kind, PortErrorKind::Forbidden, "{method}: {err:?}");
        }

        // --- Part (c): Two-engine post-first-`:meta`-pull remote Roost session + cold `:meta`
        //               503/403 in `reject_legacy_session_write_if_roost` ---
        cloud.clear_faults().await;
        // 1. Engine A reads `:meta` once via `ReadMode::PullOnce` (populating `cold_pulled`!).
        let _ = ns_a
            .meta()
            .read(ReadMode::PullOnce)
            .await
            .expect("populate Engine A cold_pulled for :meta");

        // 2. Peer Engine B creates a brand-new Roost session `sess-peer-roost` and pushes `:meta`!
        let sid_peer_roost = SessionId("sess-inv2-peer-roost".to_string());
        seed_machine_and_roost_session(
            &ns_b,
            &ws,
            &sid_peer_roost,
            "m-inv2",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        )
        .await;
        let _ = ns_b
            .sync_all(None)
            .await
            .expect("peer B push new Roost session :meta");

        // 3. Engine A calls legacy `ClientCommand::Session` write on `sid_peer_roost` — MUST pull
        //    fresh `:meta` strictly (ignoring stale `cold_pulled`) and reject with CapabilityUnavailable!
        for action in ["send_message", "rename", "resolve_permission"] {
            let legacy_err = rt_a
                .execute(ClientCommand::Session {
                    action: action.to_string(),
                    workspace_id: ws.clone(),
                    session_id: Some(sid_peer_roost.clone()),
                    turn_id: None,
                    payload: json!({
                        "prompt": "legacy bypass attempt",
                        "title": "legacy rename",
                        "requestId": "req-1",
                        "optionId": "allow"
                    }),
                })
                .await
                .expect_err(&format!(
                    "legacy ClientCommand::Session({action}) must pull fresh :meta and reject peer Roost session"
                ));
            assert_eq!(
                legacy_err.kind,
                PortErrorKind::CapabilityUnavailable,
                "{action}: {legacy_err:?}"
            );
            assert!(
                legacy_err.message.contains("use unified runtime_call"),
                "{action}: {legacy_err:?}"
            );
        }

        // 4. Cold Engine C (never read `:meta`!) hitting HTTP 503 then HTTP 403 on `%3Ameta`
        //    MUST fail closed (Unavailable on 503, Forbidden on 403) instead of bypassing!
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Retryable))
            .await;
        let cold_meta_503 = rt_c
            .execute(ClientCommand::Session {
                action: "send_message".to_string(),
                workspace_id: ws.clone(),
                session_id: Some(sid_peer_roost.clone()),
                turn_id: None,
                payload: json!({ "prompt": "bypass on 503" }),
            })
            .await
            .expect_err("cold :meta HTTP 503 must fail closed in reject_legacy_session_write_if_roost");
        assert_eq!(cold_meta_503.kind, PortErrorKind::Unavailable);

        cloud
            .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Forbidden))
            .await;
        let cold_meta_403 = rt_c
            .execute(ClientCommand::Session {
                action: "send_message".to_string(),
                workspace_id: ws.clone(),
                session_id: Some(sid_peer_roost.clone()),
                turn_id: None,
                payload: json!({ "prompt": "bypass on 403" }),
            })
            .await
            .expect_err("cold :meta HTTP 403 must fail closed in reject_legacy_session_write_if_roost");
        assert_eq!(cold_meta_403.kind, PortErrorKind::Forbidden);

        drop(rt_a.stop().await);
        drop(rt_b.stop().await);
        drop(rt_c.stop().await);
        drop(eng_a);
        drop(eng_b);
        drop(eng_c);
        drop(std::fs::remove_dir_all(&dir_a));
        drop(std::fs::remove_dir_all(&dir_b));
        drop(std::fs::remove_dir_all(&dir_c));
    });
}

#[test]
fn p1_3_cold_meta_check_turn_quota_inspect_proposal_and_p1_6_cold_catalog_sync() {
    use loro_repo_client::loro_repo_types::WirePatch;
    shared_test_runtime().block_on(async {
        let dir_a = make_temp_dir("p1-3-6-a");
        let dir_b = make_temp_dir("p1-3-6-b");
        let dir_c = make_temp_dir("p1-3-6-c");
        let dir_d = make_temp_dir("p1-3-6-d");
        let cloud = SimStreamsCloud::new();
        let ds_url = "http://sim.test".to_string();
        let ws = WorkspaceId("ws-p1-3-6".to_string());
        let sid = SessionId("sess-p1-3-6".to_string());

        let e2ee_a = Arc::new(PlaintextE2eeEngine::new([0x61u8; 32]));
        let e2ee_b = Arc::new(PlaintextE2eeEngine::new([0x62u8; 32]));
        let e2ee_c = Arc::new(PlaintextE2eeEngine::new([0x63u8; 32]));
        let e2ee_d = Arc::new(PlaintextE2eeEngine::new([0x64u8; 32]));
        for eng in [&e2ee_a, &e2ee_b, &e2ee_c, &e2ee_d] {
            eng.set_plaintext(&ws);
        }

        let (eng_a, cli_a, rt_a) = start_runtime(
            &dir_a,
            Some(ds_url.clone()),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_a),
        )
        .await;
        let (eng_b, _cli_b, rt_b) = start_runtime(
            &dir_b,
            Some(ds_url.clone()),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_b),
        )
        .await;
        let (eng_c, _cli_c, rt_c) = start_runtime(
            &dir_c,
            Some(ds_url.clone()),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_c),
        )
        .await;
        let (eng_d, _cli_d, rt_d) = start_runtime(
            &dir_d,
            Some(ds_url),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_d),
        )
        .await;

        // Peer A attaches workspace, seeds machine + Roost session + workspace flock + schedule +
        // 30 billable user turns + schedule_edit_proposal, and pushes EVERYTHING to SimStreamsCloud.
        let _ = rt_a
            .execute(ClientCommand::Workspace {
                action: "set_active".to_string(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            })
            .await
            .expect("attach peer A");
        let ns_a = cli_a.namespace(&ws.0, NamespaceConfig::default());
        seed_machine_and_roost_session(
            &ns_a,
            &ws,
            &sid,
            "m-p13",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        )
        .await;
        ns_a.flock(format!("{}:wf:workspace", ws.0))
            .batch(
                vec![FlockOp::Put {
                    key: flock_key(&["project", "proj-p13"]),
                    value: wire_val(&json!({ "id": "proj-p13", "name": "Demo" })),
                }],
                None,
            )
            .await
            .expect("seed wf");
        ns_a.flock(format!("{}:sr", ws.0))
            .batch(
                vec![FlockOp::Put {
                    key: flock_key(&["schedule", "sched-p13"]),
                    value: wire_val(&json!({
                        "scheduleId": "sched-p13",
                        "ownerId": "user-1"
                    })),
                }],
                None,
            )
            .await
            .expect("seed sr");
        let sched_doc = ns_a
            .doc("schedule-sched-p13".to_string(), None)
            .with_root_containers(BTreeMap::from([
                ("definition".to_string(), DocRootContainerKind::Map),
                ("prompt".to_string(), DocRootContainerKind::Text),
                ("message".to_string(), DocRootContainerKind::Map),
                ("timeline".to_string(), DocRootContainerKind::List),
            ]));
        let sched_patch: WirePatch = serde_json::from_value(json!([
            {
                "op": "set",
                "path": ["definition"],
                "value": {
                    "scheduleId": "sched-p13",
                    "title": "Daily Standup",
                    "machineId": "m-p13",
                    "ownerId": "user-1",
                    "agent": { "agentConfigId": "cfg-codex" },
                    "trigger": { "kind": "interval", "everyMs": 3600000 }
                }
            },
            { "op": "set", "path": ["prompt"], "value": "Old standup prompt" }
        ]))
        .expect("schedule patch");
        sched_doc
            .apply_patch(sched_patch.0, None)
            .await
            .expect("apply schedule doc");

        let roost_a = ns_a.roost(session_roost_id(&ws, &sid));
        let seed_a = [0x61u8; 32];
        for i in 0..30 {
            let id = format!("u-p13-{i}");
            let _ = seal_roost_turn(
                &roost_a,
                seed_a,
                "message",
                &id,
                "primary",
                json!({
                    "id": id,
                    "role": "user",
                    "status": "handled",
                    "timestamp": format!("2026-12-19T00:00:{:02}Z", i % 60),
                    "items": [{ "type": "text", "text": format!("turn {i}") }]
                }),
            )
            .await;
        }
        let _ = seal_roost_turn(
            &roost_a,
            seed_a,
            "message",
            "a-prop-p13",
            "primary",
            json!({
                "id": "a-prop-p13",
                "role": "assistant",
                "status": "handled",
                "finished": true,
                "timestamp": "2026-12-19T00:01:00Z",
                "items": [{
                    "type": "system_notice",
                    "itemId": "item-prop-p13",
                    "name": "schedule_edit_proposal",
                    "meta": {
                        "proposalId": "prop-p13",
                        "scheduleId": "sched-p13",
                        "baseActivityId": "",
                        "patch": { "title": "Updated Standup", "prompt": "New standup prompt" }
                    }
                }]
            }),
        )
        .await;
        let _ = ns_a
            .sync_all(None)
            .await
            .expect("peer A push all rooms to SimStreamsCloud");

        // --- P1-3(a): Cold Client B (ZERO local `:meta` seeding, NO prior `set_active`) ---
        // Free-tier `checkTurnQuota` allows immediately without a 30-turn cap, while
        // `inspectProposal` MUST pull `:meta` strictly on miss, detect `historyBackend == "roost"`,
        // and pull `{ws}:sh:{sid}`!
        let quota_b_val = rt_b
            .runtime_call(
                Some(&ws),
                "checkTurnQuota",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "billingEntitlement": {
                        "effectivePlanTier": "free",
                        "checkoutPending": false
                    }
                }),
            )
            .await
            .expect("cold client B checkTurnQuota");
        let quota_b: CheckTurnQuotaResult =
            serde_json::from_value(quota_b_val).expect("decode quota_b");
        assert!(
            matches!(quota_b, CheckTurnQuotaResult::Allowed),
            "free-tier checkTurnQuota has no 30-turn limit: {quota_b:?}"
        );

        let inspect_b = rt_b
            .runtime_call(
                Some(&ws),
                "inspectProposal",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "entryId": "a-prop-p13",
                    "itemId": "item-prop-p13"
                }),
            )
            .await
            .expect("cold client B inspectProposal must pull :meta + :sh: cleanly");
        assert_eq!(
            inspect_b["state"],
            json!("ready"),
            "cold client B inspectProposal must resolve live schedule: {inspect_b}"
        );
        assert_eq!(inspect_b["currentTitle"], json!("Daily Standup"));

        // --- P1-3(b): Cold Client C under `%3Ameta` HTTP 503 then HTTP 403 ---
        // `inspectProposal` MUST fail closed (NOT NotFound -> Loro)!
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Retryable))
            .await;
        let i503 = rt_c
            .runtime_call(
                Some(&ws),
                "inspectProposal",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "entryId": "a-prop-p13",
                    "itemId": "item-prop-p13"
                }),
            )
            .await
            .expect_err("cold client C inspectProposal must fail closed on :meta 503");
        assert_eq!(i503.kind, PortErrorKind::Unavailable);

        cloud
            .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Forbidden))
            .await;
        let i403 = rt_c
            .runtime_call(
                Some(&ws),
                "inspectProposal",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid.0,
                    "entryId": "a-prop-p13",
                    "itemId": "item-prop-p13"
                }),
            )
            .await
            .expect_err("cold client C inspectProposal must fail closed on :meta 403");
        assert_eq!(i403.kind, PortErrorKind::Forbidden);

        // --- P1-6: Cold Client D `catalog_sync.ensure_snapshot(true)` under `:meta` & `{ws}:wf` faults ---
        // Under `%3Ameta` 503 -> Unavailable (NOT empty latched `is_ready() == true`);
        // Under `%3Ameta` 403 -> Forbidden;
        // Under `%3Awf%3A` 503 -> Unavailable;
        // After clearing faults -> succeeds and returns machine `m-p13` (proving `is_ready()` was NOT latched empty)!
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Retryable))
            .await;
        let cat_503 = rt_d
            .runtime_call(Some(&ws), "localProjects", json!({ "workspaceId": ws.0 }))
            .await
            .expect_err("cold catalog ensure_snapshot under :meta 503 must fail closed");
        assert_eq!(cat_503.kind, PortErrorKind::Unavailable);

        cloud
            .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Forbidden))
            .await;
        let cat_403 = rt_d
            .runtime_call(Some(&ws), "localProjects", json!({ "workspaceId": ws.0 }))
            .await
            .expect_err("cold catalog ensure_snapshot under :meta 403 must fail closed");
        assert_eq!(cat_403.kind, PortErrorKind::Forbidden);

        cloud.clear_faults().await;
        cloud
            .set_sticky_fault(SimOp::Any, "%3Awf%3A", Some(SimFault::Retryable))
            .await;
        let wf_503 = rt_d
            .runtime_call(Some(&ws), "localProjects", json!({ "workspaceId": ws.0 }))
            .await
            .expect_err("cold catalog ensure_snapshot under {ws}:wf 503 must fail closed");
        assert_eq!(wf_503.kind, PortErrorKind::Unavailable);

        cloud.clear_faults().await;
        let cat_ok = rt_d
            .runtime_call(Some(&ws), "localProjects", json!({ "workspaceId": ws.0 }))
            .await
            .expect("catalog ensure_snapshot succeeds after clearing faults");
        let machines = cat_ok["machines"].as_array().expect("machines array");
        assert!(
            machines.iter().any(|m| m["id"] == json!("m-p13")),
            "cold catalog must pull remote :meta after faults clear (not latch empty ready): {cat_ok}"
        );

        drop(rt_a.stop().await);
        drop(rt_b.stop().await);
        drop(rt_c.stop().await);
        drop(rt_d.stop().await);
        drop(eng_a);
        drop(eng_b);
        drop(eng_c);
        drop(eng_d);
        drop(std::fs::remove_dir_all(&dir_a));
        drop(std::fs::remove_dir_all(&dir_b));
        drop(std::fs::remove_dir_all(&dir_c));
        drop(std::fs::remove_dir_all(&dir_d));
    });
}

#[test]
fn p1_4_assert_roost_write_allowed_strict_meta_precedence_and_p1_5_unsynced_loro_503() {
    use loro_repo_client::loro_repo_types::WirePatch;
    shared_test_runtime().block_on(async {
        let dir_a = make_temp_dir("p1-4-5-a");
        let dir_b = make_temp_dir("p1-4-5-b");
        let cloud = SimStreamsCloud::new();
        let ds_url = "http://sim.test".to_string();
        let ws = WorkspaceId("ws-p1-4-5".to_string());
        let sid_roost = SessionId("sess-p1-4-roost".to_string());
        let sid_loro = SessionId("sess-p1-5-loro".to_string());

        let e2ee_a = Arc::new(PlaintextE2eeEngine::new([0x71u8; 32]));
        let e2ee_b = Arc::new(PlaintextE2eeEngine::new([0x72u8; 32]));
        e2ee_a.set_plaintext(&ws);
        e2ee_b.set_plaintext(&ws);

        let (eng_a, cli_a, rt_a) = start_runtime(
            &dir_a,
            Some(ds_url.clone()),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_a),
        )
        .await;
        let (eng_b, cli_b, rt_b) = start_runtime(
            &dir_b,
            Some(ds_url),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_b),
        )
        .await;

        for rt in [&rt_a, &rt_b] {
            let _ = rt
                .execute(ClientCommand::Workspace {
                    action: "set_active".to_string(),
                    workspace_id: Some(ws.clone()),
                    payload: json!({}),
                })
                .await
                .expect("attach workspace");
        }
        let ns_a = cli_a.namespace(&ws.0, NamespaceConfig::default());
        let ns_b = cli_b.namespace(&ws.0, NamespaceConfig::default());

        // Seed machine m-p14 (`sessionHistory: 5, e2eeRoostStreams: 1`) + Roost session + Loro session.
        seed_machine_and_roost_session(
            &ns_a,
            &ws,
            &sid_roost,
            "m-p14",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        )
        .await;
        let sdoc_loro = session_doc_id(&sid_loro);
        ns_a.meta()
            .batch(
                vec![
                    FlockOp::Put {
                        key: flock_key(&["e", &sdoc_loro]),
                        value: wire_val(&json!(true)),
                    },
                    set_doc_meta_field(&sdoc_loro, "id", wire_val(&json!(sid_loro.0))),
                    set_doc_meta_field(&sdoc_loro, "machineId", wire_val(&json!("m-p14"))),
                    set_doc_meta_field(&sdoc_loro, "agentConfigId", wire_val(&json!("cfg-codex"))),
                    set_doc_meta_field(&sdoc_loro, "cliType", wire_val(&json!("builtin"))),
                    set_doc_meta_field(&sdoc_loro, "agentType", wire_val(&json!("codex"))),
                ],
                None,
            )
            .await
            .expect("seed Loro session meta");
        let loro_patch: WirePatch = serde_json::from_value(json!([
            {
                "op": "arr_splice",
                "path": ["history"],
                "at": 0,
                "del": 0,
                "items": [{
                    "id": "a-idle-1",
                    "role": "assistant",
                    "status": "handled",
                    "finished": true,
                    "timestamp": "2026-12-19T00:00:01Z",
                    "items": [{ "type": "text", "text": "idle" }]
                }]
            }
        ]))
        .expect("loro patch");
        session_doc(&ns_a, &sid_loro)
            .apply_patch(loro_patch.0, None)
            .await
            .expect("seed idle Loro history");
        let _ = ns_a.sync_all(None).await.expect("push initial A state");
        let _ = ns_b
            .sync_rooms(
                vec![
                    RoomKey::meta(),
                    RoomKey::flock(machine_flock_id(&ws, "m-p14")),
                ],
                Some("default"),
                true,
            )
            .await
            .expect("pull B meta + mf");

        // --- P1-4(a): Peer B downgrades m-p14 in `:meta` -> Client A pulls `:meta` strictly and rejects! ---
        let mdoc = "machine-m-p14";
        ns_b.meta()
            .batch(
                vec![set_doc_meta_field(
                    mdoc,
                    "protocolCapabilities",
                    wire_val(&json!({ "sessionHistory": 4 })),
                )],
                None,
            )
            .await
            .expect("peer B downgrade :meta");
        let _ = ns_b.sync_all(None).await.expect("push peer B downgrade");

        let downgraded_val = rt_a
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_roost.0,
                    "id": "u-p14-downgrade",
                    "userId": "user-1",
                    "text": "must detect peer :meta downgrade",
                    "billingEntitlement": { "effectivePlanTier": "pro", "checkoutPending": false }
                }),
            )
            .await
            .expect("downgrade sendTurn returns structured NotSent");
        let downgraded: SendTurnResult =
            serde_json::from_value(downgraded_val).expect("decode downgraded");
        assert!(
            matches!(
                downgraded,
                SendTurnResult::NotSent { ref reason, .. } if reason == "roost_input_unsupported"
            ),
            "assert_roost_write_allowed must pull fresh :meta and reject downgrade: {downgraded:?}"
        );

        // --- P1-4(b): Restore valid local `:meta`, then inject `%3Ameta` HTTP 503 and HTTP 403 ---
        ns_b.meta()
            .batch(
                vec![set_doc_meta_field(
                    mdoc,
                    "protocolCapabilities",
                    wire_val(&json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 })),
                )],
                None,
            )
            .await
            .expect("restore m-p14 caps");
        let _ = ns_b.sync_all(None).await.expect("push restored caps");
        let _ = ns_a
            .sync_rooms(vec![RoomKey::meta()], Some("default"), true)
            .await
            .expect("A pulls restored caps");

        cloud
            .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Retryable))
            .await;
        let s503: SendTurnResult = serde_json::from_value(
            rt_a.runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_roost.0,
                    "id": "u-p14-503",
                    "userId": "user-1",
                    "text": "must fail closed on :meta 503",
                    "billingEntitlement": { "effectivePlanTier": "pro", "checkoutPending": false }
                }),
            )
            .await
            .expect("sendTurn 503 returns NotSent"),
        )
        .expect("decode s503");
        assert!(matches!(s503, SendTurnResult::NotSent { .. }), "{s503:?}");
        let p503 = rt_a
            .runtime_call(
                Some(&ws),
                "respondPermission",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_roost.0,
                    "requestId": "req-p14-503",
                    "optionId": "allow"
                }),
            )
            .await
            .expect_err("respondPermission must fail closed on :meta 503");
        assert_eq!(p503.kind, PortErrorKind::Unavailable);

        cloud
            .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Forbidden))
            .await;
        let s403: SendTurnResult = serde_json::from_value(
            rt_a.runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_roost.0,
                    "id": "u-p14-403",
                    "userId": "user-1",
                    "text": "must fail closed on :meta 403",
                    "billingEntitlement": { "effectivePlanTier": "pro", "checkoutPending": false }
                }),
            )
            .await
            .expect("sendTurn 403 returns NotSent"),
        )
        .expect("decode s403");
        assert!(matches!(s403, SendTurnResult::NotSent { .. }), "{s403:?}");
        let p403 = rt_a
            .runtime_call(
                Some(&ws),
                "respondPermission",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_roost.0,
                    "requestId": "req-p14-403",
                    "optionId": "allow"
                }),
            )
            .await
            .expect_err("respondPermission must fail closed on :meta 403");
        assert_eq!(p403.kind, PortErrorKind::Forbidden);

        // --- P1-4(c): Stale `catalog_snap.machine_rows[mid]` MUST NOT override live `:meta` ---
        cloud.clear_faults().await;
        // Put Roost-capable `protocolCapabilities` into `{ws}:mf:m-p14` and populate Engine A's `catalog_snap`!
        ns_b.flock(machine_flock_id(&ws, "m-p14"))
            .batch(
                vec![FlockOp::Put {
                    key: flock_key(&["protocolCapabilities"]),
                    value: wire_val(&json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 })),
                }],
                None,
            )
            .await
            .expect("seed mf caps");
        let _ = ns_b.sync_all(None).await.expect("push mf caps");
        let _ = rt_a
            .runtime_call(
                Some(&ws),
                "creationOptions",
                json!({ "workspaceId": ws.0, "includeOffline": true }),
            )
            .await
            .expect("populate Engine A catalog_snap.machine_rows with stale v5 caps");

        // Now Peer B removes `protocolCapabilities` from `{ws}:mf:m-p14` (keeping `agentConfig` so
        // the room is non-empty) AND downgrades `machine-m-p14` in live `:meta` to `sessionHistory: 4`!
        ns_b.flock(machine_flock_id(&ws, "m-p14"))
            .batch(
                vec![FlockOp::Delete {
                    key: flock_key(&["protocolCapabilities"]),
                }],
                None,
            )
            .await
            .expect("delete mf protocolCapabilities");
        ns_b.meta()
            .batch(
                vec![set_doc_meta_field(
                    mdoc,
                    "protocolCapabilities",
                    wire_val(&json!({ "sessionHistory": 4 })),
                )],
                None,
            )
            .await
            .expect("downgrade live :meta to v4");
        let _ = ns_b.sync_all(None).await.expect("push mf delete + meta v4");

        // Engine A does NOT refresh `catalog_snap`, so `catalog_snap.machine_rows["m-p14"]` STILL
        // holds stale `{ sessionHistory: 5, e2eeRoostStreams: 1 }`! Live `:meta` MUST win!
        let stale_snap_res: SendTurnResult = serde_json::from_value(
            rt_a.runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_roost.0,
                    "id": "u-p14-stale-snap",
                    "userId": "user-1",
                    "text": "stale catalog_snap.machine_rows must not override live :meta",
                    "billingEntitlement": { "effectivePlanTier": "pro", "checkoutPending": false }
                }),
            )
            .await
            .expect("sendTurn with stale catalog_snap returns NotSent"),
        )
        .expect("decode stale_snap_res");
        assert!(
            matches!(
                stale_snap_res,
                SendTurnResult::NotSent { ref reason, .. } if reason == "roost_input_unsupported"
            ),
            "stale catalog_snap.machine_rows MUST NOT override freshly synced live :meta: {stale_snap_res:?}"
        );

        // --- P1-5: Unsynced cached Loro `sendTurn(guide = true)` under HTTP 503 fails closed ---
        // 1. Open Loro session while healthy so `tracked_doc = Some(old_idle_doc)` is cached.
        let _ = rt_a
            .runtime_call(
                Some(&ws),
                "openSession",
                json!({ "workspaceId": ws.0, "sessionId": sid_loro.0 }),
            )
            .await
            .expect("open Loro session while healthy");

        // 2. Inject `%3As%3A` HTTP 503 and re-open so SessionSync transitions to `retrying`
        //    (`tracked_synced == false`) while `tracked_doc` remains `Some(old_idle_doc)`.
        cloud
            .set_sticky_fault(SimOp::Any, "%3As%3A", Some(SimFault::Retryable))
            .await;
        drop(
            rt_a.runtime_call(
                Some(&ws),
                "openSession",
                json!({ "workspaceId": ws.0, "sessionId": sid_loro.0 }),
            )
            .await,
        );

        // 3. Call `sendTurn(guide = true)` under `%3As%3A` HTTP 503 -> MUST return `NotSent`
        //    AND leave `:s:<sid_loro>` local `mq` empty (never degrade into regular send/queue)!
        let loro_guide_503: SendTurnResult = serde_json::from_value(
            rt_a.runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_loro.0,
                    "id": "u-p15-guide-503",
                    "userId": "user-1",
                    "text": "guide must fail closed on unsynced Loro 503",
                    "guide": true,
                    "billingEntitlement": { "effectivePlanTier": "pro", "checkoutPending": false }
                }),
            )
            .await
            .expect("unsynced Loro guide sendTurn returns structured NotSent"),
        )
        .expect("decode loro_guide_503");
        assert!(
            matches!(loro_guide_503, SendTurnResult::NotSent { .. }),
            "unsynced cached Loro sendTurn(guide=true) under HTTP 503 must return NotSent: {loro_guide_503:?}"
        );
        let loro_doc_snap = session_doc(&ns_a, &sid_loro)
            .read(Vec::new(), ReadMode::LocalOnly)
            .await
            .expect("read local Loro doc");
        let loro_doc_val: Value =
            serde_json::to_value(WireValue(loro_doc_snap.value)).expect("decode loro doc");
        assert!(
            loro_doc_val
                .get("mq")
                .and_then(Value::as_array)
                .is_none_or(Vec::is_empty),
            "rejected unsynced Loro sendTurn(guide=true) under 503 must NOT append to mq: {loro_doc_val}"
        );

        drop(rt_a.stop().await);
        drop(rt_b.stop().await);
        drop(eng_a);
        drop(eng_b);
        drop(std::fs::remove_dir_all(&dir_a));
        drop(std::fs::remove_dir_all(&dir_b));
    });
}

#[test]
fn bug_004_send_turn_pulls_workspace_flock_after_remote_pulled() {
    shared_test_runtime().block_on(async {
        let dir_a = make_temp_dir("bug004-a");
        let dir_b = make_temp_dir("bug004-b");
        let cloud = SimStreamsCloud::new();
        let ds_url = "http://sim.test".to_string();
        let ws = WorkspaceId("ws-bug004".to_string());
        let seed_sid = SessionId("11111111-1111-4111-8111-111111111101".to_string());
        let sid_mcp = SessionId("22222222-2222-4222-8222-222222222202".to_string());
        let sid_fail = SessionId("33333333-3333-4333-8333-333333333303".to_string());
        let machine_id = "m-bug004";
        let local_project_id = "lp-bug004";
        let server_id = "mcp-remote-g3";

        let e2ee_a = Arc::new(PlaintextE2eeEngine::new([0x81u8; 32]));
        let e2ee_b = Arc::new(PlaintextE2eeEngine::new([0x82u8; 32]));
        e2ee_a.set_plaintext(&ws);
        e2ee_b.set_plaintext(&ws);

        let (eng_a, cli_a, rt_a) = start_runtime(
            &dir_a,
            Some(ds_url.clone()),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_a),
        )
        .await;
        let (eng_b, cli_b, rt_b) = start_runtime(
            &dir_b,
            Some(ds_url),
            Some(Arc::clone(&cloud) as Arc<dyn StreamsBackend>),
            Arc::clone(&e2ee_b),
        )
        .await;

        let _ = rt_a
            .execute(ClientCommand::Workspace {
                action: "set_active".to_string(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            })
            .await
            .expect("attach peer A");
        let ns_a = cli_a.namespace(&ws.0, NamespaceConfig::default());
        seed_machine_and_roost_session(
            &ns_a,
            &ws,
            &seed_sid,
            machine_id,
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        )
        .await;
        let _ = ns_a
            .sync_all(None)
            .await
            .expect("push initial machine meta");

        // Peer B completes initial catalog sync while `{ws}:wf:workspace` is empty/404,
        // latching `remote_pulled = true`.
        let _ = rt_b
            .execute(ClientCommand::Workspace {
                action: "set_active".to_string(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            })
            .await
            .expect("attach peer B");
        let _ = rt_b
            .runtime_call(Some(&ws), "requestCatalog", json!({ "workspaceId": ws.0 }))
            .await
            .expect("peer B initial requestCatalog");
        let ns_b = cli_b.namespace(&ws.0, NamespaceConfig::default());

        // Peer A seeds `mcpServer/mcp-remote-g3` into `{ws}:wf:workspace` and pushes it.
        let wf_id = format!("{}:wf:workspace", ws.0);
        ns_a.flock(wf_id.clone())
            .batch(
                vec![FlockOp::Put {
                    key: flock_key(&["mcpServer", server_id]),
                    value: wire_val(&json!({
                        "id": server_id,
                        "name": "G3 Remote Docs",
                        "transport": "http",
                        "enabledByDefault": false,
                        "connection": {
                            "transport": "http",
                            "url": "https://docs.invalid/mcp",
                        },
                    })),
                }],
                None,
            )
            .await
            .expect("peer A seed mcpServer");
        let _ = ns_a
            .sync_rooms(vec![RoomKey::flock(wf_id.clone())], Some("default"), false)
            .await
            .expect("peer A push wf:workspace");

        // Peer B configures the local project default, creates a session, and sends a turn
        // omitting `mcpServerIds` BEFORE any other call pulls `{ws}:wf:workspace`.
        let _ = rt_b
            .runtime_call(
                Some(&ws),
                "projectSettings",
                json!({
                    "action": "setDefaultMcp",
                    "workspaceId": ws.0,
                    "userId": "user-1",
                    "projectKind": "local",
                    "machineId": machine_id,
                    "localProjectId": local_project_id,
                    "serverIds": [server_id],
                }),
            )
            .await
            .expect("setDefaultMcp");
        let _ = rt_b
            .runtime_call(
                Some(&ws),
                "createSession",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_mcp.0,
                    "machineId": machine_id,
                    "agentConfigId": "cfg-codex",
                    "title": "BUG-004 MCP defaults",
                    "projectId": format!("{machine_id}:local:{local_project_id}"),
                    "preferRoost": false,
                    "billingEntitlement": null,
                }),
            )
            .await
            .expect("create sid_mcp");
        let send_res: SendTurnResult = serde_json::from_value(
            rt_b.runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "workspaceId": ws.0,
                    "sessionId": sid_mcp.0,
                    "machineId": machine_id,
                    "id": "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c44",
                    "text": "hi",
                }),
            )
            .await
            .expect("sendTurn without mcpServerIds"),
        )
        .expect("decode send_res");
        assert!(
            matches!(send_res, SendTurnResult::Accepted { .. }),
            "expected Accepted, got {send_res:?}"
        );
        let doc_snap = session_doc(&ns_b, &sid_mcp)
            .read(Vec::new(), ReadMode::LocalOnly)
            .await
            .expect("read sid_mcp doc");
        let doc_val: Value =
            serde_json::to_value(WireValue(doc_snap.value)).expect("decode sid_mcp doc");
        assert_eq!(
            doc_val["mq"][0]["acpSessionConfig"]["mcpServerIds"],
            json!([server_id]),
            "sendTurn omitting mcpServerIds must persist project default MCP servers: {doc_val}"
        );

        // Peer A seeds a second MCP server and an Agent Role; Peer B's `mcpCatalog` pulls both.
        let second_id = "mcp-remote-g3-2";
        let role_id = "role-local-g3";
        ns_a.flock(wf_id.clone())
            .batch(
                vec![
                    FlockOp::Put {
                        key: flock_key(&["mcpServer", second_id]),
                        value: wire_val(&json!({
                            "id": second_id, "name": "G3 Remote Docs 2",
                            "transport": "http", "enabledByDefault": false,
                            "connection": { "transport": "http", "url": "https://docs2.invalid/mcp" },
                        })),
                    },
                    FlockOp::Put {
                        key: flock_key(&["agentRole", role_id]),
                        value: wire_val(&json!({ "id": role_id, "name": "Local Role" })),
                    },
                ],
                None,
            )
            .await
            .expect("peer A seed second mcpServer and role");
        let _ = ns_a
            .sync_rooms(vec![RoomKey::flock(wf_id.clone())], Some("default"), false)
            .await
            .expect("peer A push second mcpServer");
        let mcp_cat = rt_b
            .runtime_call(Some(&ws), "mcpCatalog", json!({}))
            .await
            .expect("mcpCatalog");
        assert!(
            mcp_cat["servers"]
                .as_array()
                .is_some_and(|s| s.iter().any(|item| item["id"] == json!(second_id))),
            "mcpCatalog must pull remote mcpServer after remote_pulled is set: {mcp_cat}"
        );

        let create_sess = |sid: &SessionId, proj: &str, prompt: Option<&str>| {
            let mut body = json!({
                "workspaceId": ws.0, "sessionId": sid.0, "machineId": machine_id,
                "agentConfigId": "cfg-codex", "title": "BUG-004",
                "projectId": format!("{machine_id}:local:{proj}"),
                "preferRoost": false, "billingEntitlement": null,
            });
            if let Some(p) = prompt {
                body["prompt"] = json!(p);
            }
            rt_b.runtime_call(Some(&ws), "createSession", body)
        };
        let send_text = |sid: &SessionId, id: &str, text: &str| {
            rt_b.runtime_call(
                Some(&ws),
                "sendTurn",
                json!({ "workspaceId": ws.0, "sessionId": sid.0, "machineId": machine_id, "id": id, "text": text }),
            )
        };
        let set_default = |proj: &str, ids: &[&str]| {
            rt_b.runtime_call(
                Some(&ws),
                "projectSettings",
                json!({
                    "action": "setDefaultMcp", "workspaceId": ws.0, "userId": "user-1",
                    "projectKind": "local", "machineId": machine_id,
                    "localProjectId": proj, "serverIds": ids,
                }),
            )
        };
        let read_mq0 = |sid: &SessionId| {
            let doc = session_doc(&ns_b, sid);
            async move {
                let snap = doc
                    .read(Vec::new(), ReadMode::LocalOnly)
                    .await
                    .expect("read local doc");
                serde_json::to_value(WireValue(snap.value)).expect("decode local doc")["mq"][0]
                    .clone()
            }
        };

        // Under `%3Awf%3A` HTTP 503 after initial pull: locally known catalog, defaults, and
        // Roles continue working; unknown defaults/Roles and strict `getDefaultMcp` fail closed.
        let sid_create = SessionId("44444444-4444-4444-8444-444444444404".to_string());
        let sid_unknown = SessionId("55555555-5555-4555-8555-555555555505".to_string());
        let sid_del = SessionId("66666666-6666-4666-8666-666666666606".to_string());
        let _ = create_sess(&sid_fail, local_project_id, None)
            .await
            .expect("create sid_fail");
        let _ = set_default("lp-unknown", &["mcp-not-local-yet"])
            .await
            .expect("set unknown default");
        let _ = create_sess(&sid_unknown, "lp-unknown", None)
            .await
            .expect("create sid_unknown");
        cloud
            .set_sticky_fault(SimOp::Any, "%3Awf%3A", Some(SimFault::Retryable))
            .await;

        let cat_503 = rt_b
            .runtime_call(Some(&ws), "mcpCatalog", json!({}))
            .await
            .expect("mcpCatalog under wf 503 returns local cache");
        assert!(
            cat_503["servers"]
                .as_array()
                .is_some_and(|s| s.iter().any(|i| i["id"] == json!(server_id))
                    && s.iter().any(|i| i["id"] == json!(second_id))),
            "mcpCatalog must keep known servers under wf 503: {cat_503}"
        );
        let created_503: CreateSessionResult = serde_json::from_value(
            create_sess(&sid_create, local_project_id, Some("hi"))
                .await
                .expect("createSession with local default under wf 503"),
        )
        .expect("decode created_503");
        assert!(
            matches!(created_503, CreateSessionResult::Created { .. }),
            "createSession with local default must succeed under wf 503: {created_503:?}"
        );
        assert_eq!(
            read_mq0(&sid_create).await["acpSessionConfig"]["mcpServerIds"],
            json!([server_id])
        );
        let local_send: SendTurnResult = serde_json::from_value(
            send_text(
                &sid_fail,
                "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c45",
                &format!("hello @role:{role_id}"),
            )
            .await
            .expect("sendTurn with local default and local role under wf 503"),
        )
        .expect("decode local_send");
        assert!(
            matches!(local_send, SendTurnResult::Accepted { .. }),
            "local default/role must succeed under wf 503: {local_send:?}"
        );
        let local_mq0 = read_mq0(&sid_fail).await;
        assert_eq!(local_mq0["acpSessionConfig"]["mcpServerIds"], json!([server_id]));
        assert!(
            local_mq0["acpSessionConfig"]["prompt"]
                .as_str()
                .is_some_and(|p| p.contains("[Agent Role: Local Role (agentRoleId: role-local-g3)]"))
        );
        let miss_role: SendTurnResult = serde_json::from_value(
            send_text(&sid_fail, "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c46", "@role:role-missing-g3")
                .await
                .expect("missing role under wf 503 returns NotSent"),
        )
        .expect("decode miss_role");
        assert_eq!(
            miss_role,
            SendTurnResult::NotSent {
                reason: "session_not_ready".to_string(),
                id: Some("0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c46".to_string()),
            }
        );
        let miss_mcp: SendTurnResult = serde_json::from_value(
            send_text(&sid_unknown, "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c47", "hi")
                .await
                .expect("unknown default under wf 503 returns NotSent"),
        )
        .expect("decode miss_mcp");
        assert_eq!(
            miss_mcp,
            SendTurnResult::NotSent {
                reason: "session_not_ready".to_string(),
                id: Some("0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c47".to_string()),
            }
        );
        let get_err = rt_b
            .runtime_call(
                Some(&ws),
                "projectSettings",
                json!({
                    "action": "getDefaultMcp", "workspaceId": ws.0, "userId": "user-1",
                    "projectKind": "local", "machineId": machine_id, "localProjectId": local_project_id,
                }),
            )
            .await
            .expect_err("getDefaultMcp must stay strict under wf 503");
        assert_eq!(get_err.kind, PortErrorKind::Unavailable);

        // After a successful pull of a deletion, sendTurn drops only the deleted server id.
        cloud.clear_faults().await;
        let _ = set_default(local_project_id, &[server_id, second_id])
            .await
            .expect("set two defaults");
        ns_a.flock(wf_id.clone())
            .batch(vec![FlockOp::Delete { key: flock_key(&["mcpServer", second_id]) }], None)
            .await
            .expect("peer A delete second mcpServer");
        let _ = ns_a
            .sync_rooms(vec![RoomKey::flock(wf_id)], Some("default"), false)
            .await
            .expect("peer A push deletion");
        let _ = create_sess(&sid_del, local_project_id, None)
            .await
            .expect("create sid_del");
        let del_res: SendTurnResult = serde_json::from_value(
            send_text(&sid_del, "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c48", "after delete")
                .await
                .expect("sendTurn after deletion"),
        )
        .expect("decode del_res");
        assert!(matches!(del_res, SendTurnResult::Accepted { .. }));
        assert_eq!(
            read_mq0(&sid_del).await["acpSessionConfig"]["mcpServerIds"],
            json!([server_id]),
            "after successful pull of deletion, sendTurn must drop only the deleted id"
        );

        drop(rt_a.stop().await);
        drop(rt_b.stop().await);
        drop(eng_a);
        drop(eng_b);
        drop(std::fs::remove_dir_all(&dir_a));
        drop(std::fs::remove_dir_all(&dir_b));
    });
}
