//! Round-9 regression integration tests for Fix PR-3B (`#512` P1-1..P1-3, `#513` P1-1):
//!
//! 1. (`#512` P1-1 / `#513` P1-1) Warm Roost `sendTurn` (direct + `guide=true`), `createSession`,
//!    and `controlTurn(stop)` perform ZERO post-fence `ReadMode::PullOnce` GETs on `:s:{sid}`
//!    before local write execution.
//! 2. (`#512` P1-2) Burned `manageMessageQueue(save|remove)` and `controlTurn(steer, interrupt=true)`
//!    perform ZERO local SQLite writes (`T_sup`, `:s:{sid}`, `:meta`, `burn:`) when blocked
//!    mid-call by `ReadOnlyRole`, `e2ee("lock")`, or `runtime.stop()`.
//! 3. (`#512` P1-3) `confirm_room_upload_bounded` enforces:
//!    (a) `ns.is_receive_halted()` + `ReadOnlyRole` + `read_only_offline()` -> `"e2ee_upgrade_required"`,
//!    (b) mid-Step-B `ReadOnlyRole` during HTTP 503 (`Retrying`) -> `WriteBlocked("workspace_read_only")`
//!    (recording `burn:` + `last_error_403 = true` and keeping `mq` on both `promote` and `steer`,
//!    allowing subsequent `save` to rotate `userTurnId` + retire `T_old` via `T_sup`).

#[allow(dead_code)]
mod pr3b_support;

use std::sync::Arc;

use lody_client::e2ee::ClientE2eeEngine;
use lody_client::{
    ClientCommand, ClientEventKind, ClientStartConfig, LodyClientPort, WorkspaceRolePolicy,
};
use lody_mobile_projection::{
    ControlTurnResult, CreateSessionResult, EditSessionResult, ManageMessageQueueResult,
    ManageMessageQueueResultState, SendTurnResult,
};
use lody_ports::{PortErrorKind, SessionId, WorkspaceId};
use loro_e2ee::{E2eeStore, SimControlCloud, UpgradeHalt};
use loro_repo_client::NamespaceConfig;
use loro_repo_client::loro_repo_types::{ClientRequest, RoomKey, RoomKind};
use loro_repo_engine::{SimFault, SimOp, SimStreamsCloud};
use serde_json::{Value, json};

use pr3b_support::{
    RecordingRpcPort, attach_workspace, call_rpc, load_session_meta_fields, make_temp_dir,
    open_and_read_projected_session, read_all_roost_turns, read_doc_root, run_async_test,
    scan_supp_table, seal_roost_turn, seed_machine, seed_session_meta, session_doc, session_doc_id,
    session_roost_id, start_encrypted_runtime_with_store, start_plaintext_runtime_as_user,
    sync_rooms, test_profile, wire_patch,
};

fn mq_contains(doc: &Value, item_id: &str) -> bool {
    doc.get("mq")
        .and_then(Value::as_array)
        .is_some_and(|mq| mq.iter().any(|e| e["userTurnId"].as_str() == Some(item_id)))
}

async fn seed_r9_roost_session(
    ns: &loro_repo_client::Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
    seed: [u8; 32],
    assistant_turn: Option<(&str, bool)>,
    queued_id: Option<&str>,
    encrypted: bool,
) -> loro_repo_client::DocHandle {
    let caps = if encrypted {
        json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 })
    } else {
        json!({ "sessionHistory": 5 })
    };
    seed_machine(ns, ws, "m-r9", caps, "cfg-1").await;
    seed_session_meta(ns, sid, "m-r9", "roost", "cfg-1").await;
    let doc = session_doc(ns, sid);
    let mq_items = match queued_id {
        Some(qid) => json!([{
            "userTurnId": qid,
            "operationId": format!("queue:{qid}"),
            "userId": "user-1",
            "task": format!("queued {qid}"),
            "timestamp": "2026-12-19T00:00:00.000Z",
            "acpSessionConfig": {
                "prompt": format!("queued {qid}"),
                "cliType": "builtin",
                "agentType": "claude-code"
            }
        }]),
        None => json!([]),
    };
    let mut ops = vec![
        json!({ "op": "set", "path": ["meta"], "value": { "sessionId": sid.0, "queuePaused": false } }),
        json!({ "op": "set", "path": ["history"], "value": [] }),
        json!({ "op": "set", "path": ["mq"], "value": mq_items }),
    ];
    if let Some(qid) = queued_id {
        ops.push(json!({
            "op": "set",
            "path": ["humanInputReceipts"],
            "value": { qid: { "userId": "user-1" } }
        }));
    }
    let _ = doc
        .apply_patch(wire_patch(Value::Array(ops)).0, None)
        .await
        .expect("seed r9 doc");
    let mut rooms = vec![RoomKey::meta(), RoomKey::doc(session_doc_id(sid))];
    if let Some((asst_id, finished)) = assistant_turn {
        let roost = ns.roost(session_roost_id(ws, sid));
        let _ = seal_roost_turn(
            &roost,
            seed,
            "message",
            asst_id,
            "primary",
            json!({
                "id": asst_id,
                "role": "assistant",
                "status": if finished { "handled" } else { "processing" },
                "finished": finished,
                "timestamp": "2026-12-19T00:00:00.000Z",
                "items": []
            }),
            Vec::new(),
        )
        .await;
        rooms.push(RoomKey::new(
            RoomKind::RoostStream,
            session_roost_id(ws, sid),
        ));
    }
    sync_rooms(ns, rooms).await;
    doc
}

#[test]
fn r9_p1_1_warm_roost_send_guide_create_session_and_stop_never_pull_once_before_local_write() {
    run_async_test(async {
        // 1. Warm Roost `sendTurn` (direct AND `guide=true`): ZERO pre-write `ReadChunk`/`Bootstrap`
        //    on `:s:{sid}` during local write execution (`ReadMode::LocalOnly`).
        for is_guide in [false, true] {
            let label = if is_guide { "guide" } else { "direct" };
            let dir = make_temp_dir(&format!("r9-p1-1-send-{label}"));
            let cloud = SimStreamsCloud::new();
            let ws = WorkspaceId(format!("ws-r9-p1-1-send-{label}"));
            let sid = SessionId(if is_guide {
                "91000000-0000-4910-8910-000000000002".into()
            } else {
                "91000000-0000-4910-8910-000000000001".into()
            });
            let meta_sse = cloud.arm_gate(SimOp::OpenSse, "%3Ameta").await;
            let ctx = start_encrypted_runtime_with_store(
                &dir,
                Arc::clone(&cloud),
                Arc::new(SimControlCloud::default()),
                Arc::new(RecordingRpcPort::new()),
                &ws,
                "user-1",
                if is_guide { 0x92 } else { 0x91 },
            )
            .await;
            let doc = seed_r9_roost_session(
                &ctx.ns,
                &ws,
                &sid,
                [0x91; 32],
                Some(if is_guide {
                    ("asst-r9-guide", false)
                } else {
                    ("asst-r9-done", true)
                }),
                None,
                true,
            )
            .await;
            let doc_sub = format!("%3As%3A{}", sid.0);
            // Park `RepoEngine`'s background live-poll loop inside `open_sse` and wait until
            // `watch_loop` finishes its initial `catch_up_once` and parks in `open_sse`, so ONLY
            // explicit `SyncRooms` / `ReadMode::PullOnce` pulls can issue `ReadChunk` on `:s:{sid}`.
            let sse_gate = cloud.arm_gate(SimOp::OpenSse, &doc_sub).await;
            let snap = open_and_read_projected_session(&ctx.rt, &ws, &sid).await;
            assert_eq!(
                snap["historySync"]["phase"].as_str(),
                Some("ready"),
                "{label}: warm session must be remote-synced ready"
            );
            tokio::time::timeout(std::time::Duration::from_secs(5), sse_gate.wait_entered())
                .await
                .expect("doc watch_loop parks in open_sse after initial catch_up_once");
            tokio::time::timeout(std::time::Duration::from_secs(5), meta_sse.wait_entered())
                .await
                .expect("meta watch_loop parks in open_sse after initial catch_up_once");

            let turn_id = format!("u-r9-{label}");
            let roost_sub = format!("%3Ash%3A{}", sid.0);
            // `resolve_s2_ctx` -> `replace_namespace` respawns the background `doc_obs` watch loop
            // whose initial `catch_up_once` takes `watch_read_gate` and parks there; holding BOTH
            // `watch_read_gate` and `send_read_gate` closed proves `sendTurn` writes local receipt
            // (+ steer link) and seals the Roost turn BEFORE any `sendTurn`-initiated `ReadChunk`
            // on `:s:{sid}` (which would otherwise deadlock before `roost_append_gate`!).
            let watch_read_gate = cloud.arm_gate(SimOp::ReadChunk, &doc_sub).await;
            let send_read_gate = cloud.arm_gate(SimOp::ReadChunk, &doc_sub).await;
            let boot_gate = cloud.arm_gate(SimOp::Bootstrap, &doc_sub).await;
            let roost_append_gate = cloud.arm_gate(SimOp::AppendBatch, &roost_sub).await;

            let (rt_c, ws_c, sid_c, tid_c) = (
                Arc::clone(&ctx.rt),
                ws.clone(),
                sid.clone(),
                turn_id.clone(),
            );
            let mut h = tokio::spawn(async move {
                let mut params = json!({
                    "sessionId": sid_c.0,
                    "id": tid_c,
                    "machineId": "m-r9",
                    "text": format!("r9 {label} turn"),
                });
                if is_guide {
                    params["guide"] = json!(true);
                }
                call_rpc::<SendTurnResult>(&rt_c, &ws_c, "sendTurn", params).await
            });

            let hit_gate = tokio::select! {
                () = roost_append_gate.wait_entered() => true,
                () = send_read_gate.wait_entered() => true,
                () = boot_gate.wait_entered() => true,
                res = &mut h => {
                    watch_read_gate.release();
                    send_read_gate.release();
                    boot_gate.release();
                    roost_append_gate.release();
                    let sent = res.expect("join sendTurn");
                    assert!(
                        matches!(sent, SendTurnResult::Accepted { .. }),
                        "{label}: expected Accepted, got {sent:?}"
                    );
                    assert_eq!(send_read_gate.entered_count(), 0);
                    assert_eq!(boot_gate.entered_count(), 0);
                    false
                }
            };
            if hit_gate {
                // Local receipt (+ steer link) and Roost primary seal MUST already be durable
                // in SQLite before ANY `sendTurn`-initiated `ReadChunk` or upload on `:s:{sid}`.
                let local_doc = read_doc_root(&doc).await;
                let reqs_now = cloud.recorded_requests().await;
                assert_eq!(
                    local_doc["humanInputReceipts"][&turn_id]["userId"].as_str(),
                    Some("user-1"),
                    "{label}: ReadChunk fired BEFORE persist_roost_control_receipt: doc={local_doc:?} reqs={reqs_now:?}"
                );
                if is_guide {
                    assert_eq!(
                        local_doc["lodySteerLinks"][&turn_id]["targetId"].as_str(),
                        Some("asst-r9-guide"),
                        "{label}: ReadChunk fired BEFORE lodySteerLinks write: {local_doc:?}"
                    );
                }
                let local_turns =
                    read_all_roost_turns(&ctx.ns.roost(session_roost_id(&ws, &sid))).await;
                assert!(
                    local_turns.iter().any(|t| {
                        t.envelope["lodyHistory"]["businessId"].as_str() == Some(turn_id.as_str())
                    }),
                    "{label}: ReadChunk fired BEFORE atomic_write_and_seal_roost_turn"
                );
                watch_read_gate.release();
                send_read_gate.release();
                boot_gate.release();
                roost_append_gate.release();
                let sent = h.await.expect("join sendTurn");
                assert!(
                    matches!(sent, SendTurnResult::Accepted { .. }),
                    "{label}: expected Accepted after releasing upload gate, got {sent:?}"
                );
            }

            // Mid-call lock at pre-fence `:meta` pull aborts with 0 local writes and 0 `:s:{sid}` GETs.
            let meta_gate = cloud.arm_gate(SimOp::ReadChunk, "%3Ameta").await;
            let (rt_c, ws_c, sid_c) = (Arc::clone(&ctx.rt), ws.clone(), sid.clone());
            let locked_tid = format!("u-r9-{label}-locked");
            let locked_tid_c = locked_tid.clone();
            let mut h_lock = tokio::spawn(async move {
                let mut params = json!({
                    "sessionId": sid_c.0,
                    "id": locked_tid_c,
                    "machineId": "m-r9",
                    "text": "must not write when locked",
                });
                if is_guide {
                    params["guide"] = json!(true);
                }
                call_rpc::<SendTurnResult>(&rt_c, &ws_c, "sendTurn", params).await
            });
            tokio::select! {
                () = meta_gate.wait_entered() => {}
                early = &mut h_lock => panic!("{label}: exited before :meta gate: {early:?}"),
            }
            let _ = ctx
                .e2ee
                .execute_e2ee_command(&ws, "lock", json!({}))
                .await
                .expect("lock");
            // Clear AFTER `lock` (which halts/aborts background observers) and BEFORE releasing
            // `meta_gate`, so any `:s:{sid}` GET recorded next can only come from `sendTurn`.
            cloud.clear_recorded_requests().await;
            meta_gate.release();
            assert_eq!(
                h_lock.await.expect("join locked sendTurn"),
                SendTurnResult::NotSent {
                    reason: "e2ee_workspace_locked".into(),
                    id: Some(locked_tid.clone()),
                }
            );
            assert!(
                read_doc_root(&doc).await["humanInputReceipts"][&locked_tid].is_null(),
                "{label}: locked sendTurn must write 0 humanInputReceipts"
            );
            let reqs = cloud.recorded_requests().await;
            assert!(
                !reqs
                    .iter()
                    .any(|(op, url)| (op == "read_chunk" || op == "bootstrap")
                        && url.contains(&doc_sub)),
                "{label}: locked sendTurn must issue 0 :s:{{sid}} GETs: {reqs:?}"
            );
            sse_gate.release();
            meta_sse.release();
            drop(ctx);
            drop(std::fs::remove_dir_all(&dir));
        }

        // 2. `createSession` (with initial Roost turn): ZERO pre-write `ReadChunk`/`Bootstrap`
        //    on `:s:{sid}` during `init_new_session_doc_cas` or `write_and_sync_roost_initial_turn`.
        {
            let dir = make_temp_dir("r9-p1-1-create-session");
            let cloud = SimStreamsCloud::new();
            let ws = WorkspaceId("ws-r9-p1-1-create".into());
            let sid = SessionId("91000000-0000-4910-8910-000000000003".into());
            let ctx = start_encrypted_runtime_with_store(
                &dir,
                Arc::clone(&cloud),
                Arc::new(SimControlCloud::default()),
                Arc::new(RecordingRpcPort::new()),
                &ws,
                "user-1",
                0x93,
            )
            .await;
            seed_machine(
                &ctx.ns,
                &ws,
                "m-r9",
                json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
                "cfg-1",
            )
            .await;
            sync_rooms(&ctx.ns, vec![RoomKey::meta()]).await;

            let doc_sub = format!("%3As%3A{}", sid.0);
            let sse_gate = cloud.arm_gate(SimOp::OpenSse, &doc_sub).await;
            let read_gate = cloud.arm_gate(SimOp::ReadChunk, &doc_sub).await;
            let boot_gate = cloud.arm_gate(SimOp::Bootstrap, &doc_sub).await;
            let (rt_c, ws_c, sid_c) = (Arc::clone(&ctx.rt), ws.clone(), sid.clone());
            let mut h = tokio::spawn(async move {
                call_rpc::<CreateSessionResult>(
                    &rt_c,
                    &ws_c,
                    "createSession",
                    json!({
                        "sessionId": sid_c.0,
                        "machineId": "m-r9",
                        "agentConfigId": "cfg-1",
                        "preferRoost": true,
                        "prompt": "r9 initial roost turn",
                        "turnId": "u-r9-init"
                    }),
                )
                .await
            });
            let hit_gate = tokio::select! {
                () = read_gate.wait_entered() => true,
                () = boot_gate.wait_entered() => true,
                res = &mut h => {
                    read_gate.release();
                    boot_gate.release();
                    assert!(matches!(
                        res.expect("join createSession"),
                        CreateSessionResult::Created { .. }
                    ));
                    false
                }
            };
            if hit_gate {
                let doc = session_doc(&ctx.ns, &sid);
                let local_doc = read_doc_root(&doc).await;
                assert_eq!(
                    local_doc["meta"]["sessionId"].as_str(),
                    Some(sid.0.as_str()),
                    "createSession ReadChunk fired BEFORE init_new_session_doc_cas: {local_doc:?}"
                );
                assert_eq!(
                    local_doc["humanInputReceipts"]["u-r9-init"]["userId"].as_str(),
                    Some("user-1"),
                    "createSession ReadChunk fired BEFORE write_and_sync_roost_initial_turn receipt"
                );
                let local_turns =
                    read_all_roost_turns(&ctx.ns.roost(session_roost_id(&ws, &sid))).await;
                assert!(
                    local_turns.iter().any(|t| {
                        t.envelope["lodyHistory"]["businessId"].as_str() == Some("u-r9-init")
                    }),
                    "createSession ReadChunk fired BEFORE initial Roost primary turn was sealed"
                );
                read_gate.release();
                boot_gate.release();
                assert!(matches!(
                    h.await.expect("join createSession"),
                    CreateSessionResult::Created { .. }
                ));
            }
            sse_gate.release();
            drop(ctx);
            drop(std::fs::remove_dir_all(&dir));
        }

        // 3. `controlTurn(stop)`: at most 1 pre-fence `:s:{sid}` GET (`read_session_doc_root_strict`),
        //    ZERO post-fence `ReadMode::PullOnce` GETs, and mid-call block at that pre-fence GET
        //    writes ZERO `cancelRequest` and ZERO `:meta.lastCanceledTurn`.
        {
            let dir = make_temp_dir("r9-p1-1-stop");
            let cloud = SimStreamsCloud::new();
            let ws = WorkspaceId("ws-r9-p1-1-stop".into());
            let sid = SessionId("91000000-0000-4910-8910-000000000004".into());
            let ctx = start_encrypted_runtime_with_store(
                &dir,
                Arc::clone(&cloud),
                Arc::new(SimControlCloud::default()),
                Arc::new(RecordingRpcPort::new()),
                &ws,
                "user-1",
                0x94,
            )
            .await;
            let doc = seed_r9_roost_session(
                &ctx.ns,
                &ws,
                &sid,
                [0x94; 32],
                Some(("asst-r9-stop", false)),
                None,
                true,
            )
            .await;
            let doc_sub = format!("%3As%3A{}", sid.0);
            // Keep session untracked by `session_coord` so `replace_namespace` spawns no background
            // `doc_obs` watch loop; every `:s:{sid}` GET comes exclusively from `controlTurn(stop)`.
            cloud.clear_recorded_requests().await;
            let res: ControlTurnResult = call_rpc(
                &ctx.rt,
                &ws,
                "controlTurn",
                json!({
                    "sessionId": sid.0,
                    "action": "stop",
                    "machineId": "m-r9",
                    "turnId": "asst-r9-stop",
                    "requestId": "req-r9-ok"
                }),
            )
            .await;
            assert_eq!(res, ControlTurnResult::Stopped);
            let doc_gets = cloud
                .recorded_requests()
                .await
                .into_iter()
                .filter(|(op, url)| {
                    (op == "read_chunk" || op == "bootstrap") && url.contains(&doc_sub)
                })
                .count();
            assert!(
                doc_gets <= 1,
                "controlTurn(stop) must issue at most 1 pre-fence :s:{{sid}} GET, saw {doc_gets}"
            );

            let stop_gate = cloud.arm_gate(SimOp::ReadChunk, &doc_sub).await;
            let (rt_c, ws_c, sid_c) = (Arc::clone(&ctx.rt), ws.clone(), sid.clone());
            let mut h_stop = tokio::spawn(async move {
                rt_c.runtime_call(
                    Some(&ws_c),
                    "controlTurn",
                    json!({
                        "sessionId": sid_c.0,
                        "action": "stop",
                        "machineId": "m-r9",
                        "turnId": "asst-r9-stop",
                        "requestId": "req-r9-blocked"
                    }),
                )
                .await
            });
            tokio::select! {
                () = stop_gate.wait_entered() => {}
                early = &mut h_stop => panic!("stop exited before pre-fence GET gate: {early:?}"),
            }
            ctx.rt
                .set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
            stop_gate.release();
            let err = h_stop
                .await
                .expect("join blocked stop")
                .expect_err("mid-call ReadOnlyRole stop must fail closed");
            assert_eq!(err.kind, PortErrorKind::Forbidden);
            assert_eq!(err.message, "workspace_read_only");
            assert_ne!(
                read_doc_root(&doc).await["cancelRequest"]["id"].as_str(),
                Some("req-r9-blocked"),
                "blocked stop must not mutate :s:{{sid}} cancelRequest"
            );
            let meta = load_session_meta_fields(&ctx.ns, &sid).await.expect("meta");
            assert_ne!(
                meta.get("lastCanceledTurn").and_then(Value::as_str),
                Some("cancel-request:req-r9-blocked"),
                "blocked stop must not mutate :meta lastCanceledTurn"
            );
            drop(ctx);
            drop(std::fs::remove_dir_all(&dir));
        }
    });
}

#[test]
fn r9_p1_2_burned_mq_save_remove_and_interrupt_steer_zero_local_writes_when_blocked_mid_call() {
    run_async_test(async {
        let dir = make_temp_dir("r9-p1-2-burned-fence");
        let cloud = SimStreamsCloud::new();
        let rpc = Arc::new(RecordingRpcPort::new());
        let ws = WorkspaceId("ws-r9-p1-2-burned".into());
        let sid = SessionId("92000000-0000-4920-8920-000000000001".into());
        let ctx = start_encrypted_runtime_with_store(
            &dir,
            Arc::clone(&cloud),
            Arc::new(SimControlCloud::default()),
            Arc::clone(&rpc),
            &ws,
            "user-1",
            0x95,
        )
        .await;
        let doc = seed_r9_roost_session(
            &ctx.ns,
            &ws,
            &sid,
            [0x95; 32],
            Some(("asst-r9-mq", false)),
            Some("q-burn-r9"),
            true,
        )
        .await;
        let doc_sub = format!("%3As%3A{}", sid.0);
        // Do NOT open `sid` via `openSession` here so zero background `:s:{sid}` observer
        // `watch_loop`s issue competing `ReadChunk` requests while subcases 1..4 arm gates on
        // `read_session_doc_root_strict`.

        // Burn `q-burn-r9` via Step B Roost-only 403.
        let roost_sub = format!("%3Ash%3A{}", sid.0);
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_sub, Some(SimFault::Forbidden))
            .await;
        let burn_res: ManageMessageQueueResult = call_rpc(
            &ctx.rt,
            &ws,
            "manageMessageQueue",
            json!({
                "sessionId": sid.0,
                "machineId": "m-r9",
                "userId": "user-1",
                "action": "send",
                "itemId": "q-burn-r9"
            }),
        )
        .await;
        assert_eq!(burn_res.state, ManageMessageQueueResultState::Unknown);
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_sub, None)
            .await;

        let roost = ctx.ns.roost(session_roost_id(&ws, &sid));
        let turns_before = read_all_roost_turns(&roost).await.len();
        let (_, burn_before) = scan_supp_table(&roost).await;
        assert_eq!(burn_before.len(), 1, "expected 1 burned primary");
        let meta_updated_before = load_session_meta_fields(&ctx.ns, &sid)
            .await
            .and_then(|m| m.get("messageQueueUpdatedAt").cloned());

        // 1. Burned `manageMessageQueue(save)` + mid-call `ReadOnlyRole`: 0 T_sup, 0 mq, 0 meta.
        {
            let gate = cloud.arm_gate(SimOp::ReadChunk, &doc_sub).await;
            let (rt_c, ws_c, sid_c) = (Arc::clone(&ctx.rt), ws.clone(), sid.clone());
            let mut h = tokio::spawn(async move {
                call_rpc::<ManageMessageQueueResult>(
                    &rt_c,
                    &ws_c,
                    "manageMessageQueue",
                    json!({
                        "sessionId": sid_c.0,
                        "machineId": "m-r9",
                        "userId": "user-1",
                        "action": "save",
                        "itemId": "q-burn-r9",
                        "text": "blocked edit"
                    }),
                )
                .await
            });
            tokio::select! {
                () = gate.wait_entered() => {}
                early = &mut h => panic!("save exited before :s:{{sid}} GET gate: {early:?}"),
            }
            ctx.rt
                .set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
            gate.release();
            assert_eq!(
                h.await.expect("join save"),
                ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Rejected,
                    reason: Some("workspace_read_only".into()),
                }
            );
            assert_eq!(read_all_roost_turns(&roost).await.len(), turns_before);
            assert!(mq_contains(&read_doc_root(&doc).await, "q-burn-r9"));
            assert_eq!(scan_supp_table(&roost).await.1.len(), 1);
            assert_eq!(
                load_session_meta_fields(&ctx.ns, &sid)
                    .await
                    .and_then(|m| m.get("messageQueueUpdatedAt").cloned()),
                meta_updated_before
            );
            ctx.rt
                .set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadWrite);
        }

        // 2. Burned `manageMessageQueue(remove)` + mid-call `ReadOnlyRole`: 0 T_sup, 0 mq, 0 meta.
        {
            let gate = cloud.arm_gate(SimOp::ReadChunk, &doc_sub).await;
            let (rt_c, ws_c, sid_c) = (Arc::clone(&ctx.rt), ws.clone(), sid.clone());
            let mut h = tokio::spawn(async move {
                call_rpc::<ManageMessageQueueResult>(
                    &rt_c,
                    &ws_c,
                    "manageMessageQueue",
                    json!({
                        "sessionId": sid_c.0,
                        "machineId": "m-r9",
                        "userId": "user-1",
                        "action": "remove",
                        "itemId": "q-burn-r9"
                    }),
                )
                .await
            });
            tokio::select! {
                () = gate.wait_entered() => {}
                early = &mut h => panic!("remove exited before :s:{{sid}} GET gate: {early:?}"),
            }
            ctx.rt
                .set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
            gate.release();
            assert_eq!(
                h.await.expect("join remove"),
                ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Rejected,
                    reason: Some("workspace_read_only".into()),
                }
            );
            assert_eq!(read_all_roost_turns(&roost).await.len(), turns_before);
            assert!(mq_contains(&read_doc_root(&doc).await, "q-burn-r9"));
            assert_eq!(scan_supp_table(&roost).await.1.len(), 1);
            assert_eq!(
                load_session_meta_fields(&ctx.ns, &sid)
                    .await
                    .and_then(|m| m.get("messageQueueUpdatedAt").cloned()),
                meta_updated_before
            );
            ctx.rt
                .set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadWrite);
        }

        // 3. Burned `controlTurn(steer, interrupt=true)` + mid-call `ReadOnlyRole`:
        //    0 T_sup, 0 mq rotation, burn intact, 0 `session/cancel` RPC.
        {
            let _ = rpc.take_calls();
            let gate = cloud.arm_gate(SimOp::ReadChunk, &doc_sub).await;
            let (rt_c, ws_c, sid_c) = (Arc::clone(&ctx.rt), ws.clone(), sid.clone());
            let mut h = tokio::spawn(async move {
                rt_c.runtime_call(
                    Some(&ws_c),
                    "controlTurn",
                    json!({
                        "sessionId": sid_c.0,
                        "action": "steer",
                        "machineId": "m-r9",
                        "turnId": "asst-r9-mq",
                        "messageId": "q-burn-r9",
                        "interrupt": true
                    }),
                )
                .await
            });
            tokio::select! {
                () = gate.wait_entered() => {}
                early = &mut h => panic!("interrupt steer exited before gate: {early:?}"),
            }
            ctx.rt
                .set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
            gate.release();
            match h.await.expect("join interrupt steer") {
                Err(err) => {
                    assert_eq!(err.kind, PortErrorKind::Forbidden);
                    assert_eq!(err.message, "workspace_read_only");
                }
                Ok(raw) => {
                    let out: ControlTurnResult = serde_json::from_value(raw).expect("decode");
                    assert_eq!(
                        out,
                        ControlTurnResult::NotApplied {
                            reason: Some("workspace_read_only".into()),
                        }
                    );
                }
            }
            assert_eq!(read_all_roost_turns(&roost).await.len(), turns_before);
            assert!(mq_contains(&read_doc_root(&doc).await, "q-burn-r9"));
            assert_eq!(scan_supp_table(&roost).await.1.len(), 1);
            assert!(
                rpc.take_calls().is_empty(),
                "blocked interrupt steer must send 0 RPCs"
            );
            ctx.rt
                .set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadWrite);
        }

        // 4. Burned `manageMessageQueue(save)` + mid-call `e2ee("lock")`: 0 T_sup, 0 mq, 0 meta.
        {
            let gate = cloud.arm_gate(SimOp::ReadChunk, &doc_sub).await;
            let (rt_c, ws_c, sid_c) = (Arc::clone(&ctx.rt), ws.clone(), sid.clone());
            let mut h = tokio::spawn(async move {
                call_rpc::<ManageMessageQueueResult>(
                    &rt_c,
                    &ws_c,
                    "manageMessageQueue",
                    json!({
                        "sessionId": sid_c.0,
                        "machineId": "m-r9",
                        "userId": "user-1",
                        "action": "save",
                        "itemId": "q-burn-r9",
                        "text": "blocked locked edit"
                    }),
                )
                .await
            });
            tokio::select! {
                () = gate.wait_entered() => {}
                early = &mut h => panic!("locked save exited before gate: {early:?}"),
            }
            let _ = ctx
                .e2ee
                .execute_e2ee_command(&ws, "lock", json!({}))
                .await
                .expect("lock");
            gate.release();
            assert_eq!(
                h.await.expect("join locked save"),
                ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Rejected,
                    reason: Some("e2ee_workspace_locked".into()),
                }
            );
            assert_eq!(read_all_roost_turns(&roost).await.len(), turns_before);
            assert!(mq_contains(&read_doc_root(&doc).await, "q-burn-r9"));
            assert_eq!(scan_supp_table(&roost).await.1.len(), 1);
        }

        drop(ctx);
        drop(std::fs::remove_dir_all(&dir));
    });
}

#[test]
fn r9_p1_3_receive_halted_and_mid_step_b_readonly_under_503_triggers_burn_and_403() {
    run_async_test(async {
        // 1. Real `RepoEngine` + `KeyringHoldReceiving` (latching `ReceiveHalted` on `rt`'s
        //    workspace `Namespace`) + `ReadOnlyRole` + `rt.stop()` (`read_only_offline() == true`)
        //    during Step B upload MUST return `"e2ee_upgrade_required"` (NEVER `"workspace_read_only"`).
        {
            let dir = make_temp_dir("r9-p1-3-receive-halted-offline");
            let cloud = SimStreamsCloud::new();
            let ws = WorkspaceId("ws-r9-p1-3-halt".into());
            let sid = SessionId("93000000-0000-4930-8930-000000000001".into());
            let ctx = start_encrypted_runtime_with_store(
                &dir,
                Arc::clone(&cloud),
                Arc::new(SimControlCloud::default()),
                Arc::new(RecordingRpcPort::new()),
                &ws,
                "user-1",
                0x96,
            )
            .await;
            let doc = seed_r9_roost_session(
                &ctx.ns,
                &ws,
                &sid,
                [0x96; 32],
                Some(("asst-r9-halt-done", true)),
                Some("q-halt-r9"),
                true,
            )
            .await;
            let _ = open_and_read_projected_session(&ctx.rt, &ws, &sid).await;

            let roost_sub = format!("%3Ash%3A{}", sid.0);
            let gate = cloud.arm_gate(SimOp::AppendBatch, &roost_sub).await;
            cloud
                .set_sticky_fault(SimOp::AppendBatch, &roost_sub, Some(SimFault::Retryable))
                .await;
            let (rt_c, ws_c, sid_c) = (Arc::clone(&ctx.rt), ws.clone(), sid.clone());
            let mut h = tokio::spawn(async move {
                call_rpc::<ManageMessageQueueResult>(
                    &rt_c,
                    &ws_c,
                    "manageMessageQueue",
                    json!({
                        "sessionId": sid_c.0,
                        "machineId": "m-r9",
                        "userId": "user-1",
                        "action": "send",
                        "itemId": "q-halt-r9"
                    }),
                )
                .await
            });
            tokio::select! {
                () = gate.wait_entered() => {}
                early = &mut h => panic!("halt case exited before Step B gate: {early:?}"),
            }
            // Hold receiving in real `RepoEngine` and trigger `ReceiveHalted` on `rt`'s own
            // workspace namespace via `openSession`, then set `ReadOnlyRole` + `rt.stop()`.
            let _ = ctx
                .client
                .raw_call(ClientRequest::KeyringHoldReceiving {
                    namespace: ws.0.clone(),
                    writer: None,
                })
                .await
                .expect("hold receiving");
            let halt_err = ctx
                .rt
                .runtime_call(
                    Some(&ws),
                    "openSession",
                    json!({ "workspaceId": ws.0, "sessionId": sid.0 }),
                )
                .await
                .expect_err("openSession under KeyringHoldReceiving must latch ReceiveHalted");
            assert_eq!(halt_err.kind, PortErrorKind::Forbidden);
            assert_eq!(
                halt_err.message, "e2ee_upgrade_required",
                "unexpected openSession halt_err: {halt_err:?}"
            );
            ctx.rt
                .set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
            ctx.rt.stop().await.expect("stop");
            gate.release();

            let res = h.await.expect("join halt promote");
            assert_eq!(
                res,
                ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Unknown,
                    reason: Some("e2ee_upgrade_required".into()),
                },
                "ReceiveHalted + ReadOnlyRole + offline must report e2ee_upgrade_required"
            );
            assert!(mq_contains(&read_doc_root(&doc).await, "q-halt-r9"));
            let (supp, burn) = scan_supp_table(&ctx.ns.roost(session_roost_id(&ws, &sid))).await;
            assert!(supp.iter().any(|r| r["last_error_403"] == json!(true)));
            assert!(
                burn.iter()
                    .any(|r| r["logical_turn_id"] == json!("q-halt-r9"))
            );
            drop(ctx);
            drop(std::fs::remove_dir_all(&dir));
        }

        // 2. Mid-Step-B `ReadOnlyRole` during HTTP 503 (`Retrying`) on BOTH
        //    `manageMessageQueue(send)` (promote) AND `controlTurn(steer)`:
        //    MUST return `WriteBlocked("workspace_read_only")` -> keeps `mq`, records `burn:` +
        //    `last_error_403 = true` (NEVER `OfflineOrTimeout`!).
        for is_steer in [false, true] {
            let label = if is_steer { "steer" } else { "promote" };
            let dir = make_temp_dir(&format!("r9-p1-3-503-ro-{label}"));
            let cloud = SimStreamsCloud::new();
            let ws = WorkspaceId(format!("ws-r9-p1-3-503-ro-{label}"));
            let sid = SessionId(if is_steer {
                "93000000-0000-4930-8930-000000000003".into()
            } else {
                "93000000-0000-4930-8930-000000000002".into()
            });
            let (_eng, client, rt, e2ee) = start_plaintext_runtime_as_user(
                &dir,
                Arc::clone(&cloud),
                [0x97; 32],
                Arc::new(RecordingRpcPort::new()),
                "user-1",
            )
            .await;
            e2ee.set_plaintext(&ws);
            attach_workspace(&rt, &ws).await;
            let ns = client.namespace(&ws.0, NamespaceConfig::default());
            let qid = format!("q-503-ro-{label}");
            let doc = seed_r9_roost_session(
                &ns,
                &ws,
                &sid,
                [0x97; 32],
                Some(if is_steer {
                    ("asst-r9-503", false)
                } else {
                    ("asst-r9-503-done", true)
                }),
                Some(&qid),
                false,
            )
            .await;
            let _ = open_and_read_projected_session(&rt, &ws, &sid).await;

            let roost_sub = format!("%3Ash%3A{}", sid.0);
            let gate = cloud.arm_gate(SimOp::AppendBatch, &roost_sub).await;
            cloud
                .set_sticky_fault(SimOp::AppendBatch, &roost_sub, Some(SimFault::Retryable))
                .await;

            let (rt_c, ws_c, sid_c, qid_c) =
                (Arc::clone(&rt), ws.clone(), sid.clone(), qid.clone());
            if is_steer {
                let mut h = tokio::spawn(async move {
                    call_rpc::<ControlTurnResult>(
                        &rt_c,
                        &ws_c,
                        "controlTurn",
                        json!({
                            "sessionId": sid_c.0,
                            "action": "steer",
                            "machineId": "m-r9",
                            "turnId": "asst-r9-503",
                            "messageId": qid_c
                        }),
                    )
                    .await
                });
                tokio::select! {
                    () = gate.wait_entered() => {}
                    early = &mut h => panic!("{label}: exited before Step B gate: {early:?}"),
                }
                rt.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
                gate.release();
                assert_eq!(
                    h.await.expect("join steer"),
                    ControlTurnResult::NotApplied {
                        reason: Some("workspace_read_only".into()),
                    },
                    "{label}: mid-Step-B ReadOnlyRole under 503 must return workspace_read_only"
                );
            } else {
                let mut h = tokio::spawn(async move {
                    call_rpc::<ManageMessageQueueResult>(
                        &rt_c,
                        &ws_c,
                        "manageMessageQueue",
                        json!({
                            "sessionId": sid_c.0,
                            "machineId": "m-r9",
                            "userId": "user-1",
                            "action": "send",
                            "itemId": qid_c
                        }),
                    )
                    .await
                });
                tokio::select! {
                    () = gate.wait_entered() => {}
                    early = &mut h => panic!("{label}: exited before Step B gate: {early:?}"),
                }
                rt.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
                gate.release();
                assert_eq!(
                    h.await.expect("join promote"),
                    ManageMessageQueueResult {
                        state: ManageMessageQueueResultState::Unknown,
                        reason: Some("workspace_read_only".into()),
                    },
                    "{label}: mid-Step-B ReadOnlyRole under 503 must return workspace_read_only"
                );
            }

            assert!(
                mq_contains(&read_doc_root(&doc).await, &qid),
                "{label}: mq item MUST stay queued after mid-Step-B ReadOnlyRole under 503"
            );
            let roost = ns.roost(session_roost_id(&ws, &sid));
            let (supp, burn) = scan_supp_table(&roost).await;
            assert!(
                supp.iter().any(|r| r["last_error_403"] == json!(true)),
                "{label}: MUST mark last_error_403=true, got {supp:?}"
            );
            assert!(
                burn.iter().any(|r| r["logical_turn_id"] == json!(qid)),
                "{label}: MUST record burned primary, got {burn:?}"
            );

            // Verify recovery (`REQ-WRITE-07`): restore ReadWrite + clear 503, edit queued item
            // via `save` -> rotates `userTurnId`, retires `T_old` via `T_sup`, clears `burn:`,
            // and subsequent `send` seals edited prompt.
            if !is_steer {
                cloud
                    .set_sticky_fault(SimOp::AppendBatch, &roost_sub, None)
                    .await;
                rt.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadWrite);
                let save_res: ManageMessageQueueResult = call_rpc(
                    &rt,
                    &ws,
                    "manageMessageQueue",
                    json!({
                        "sessionId": sid.0,
                        "machineId": "m-r9",
                        "userId": "user-1",
                        "action": "save",
                        "itemId": qid,
                        "text": "edited after 503+readonly burn"
                    }),
                )
                .await;
                assert_eq!(save_res.state, ManageMessageQueueResultState::Ok);
                let (_, burn_after) = scan_supp_table(&roost).await;
                assert!(
                    burn_after.is_empty(),
                    "save must retire & clear burn record"
                );
                let rotated_id = read_doc_root(&doc).await["mq"][0]["userTurnId"]
                    .as_str()
                    .expect("rotated userTurnId")
                    .to_string();
                assert_ne!(
                    rotated_id, qid,
                    "save on burned item must rotate userTurnId"
                );
                let resend_res: ManageMessageQueueResult = call_rpc(
                    &rt,
                    &ws,
                    "manageMessageQueue",
                    json!({
                        "sessionId": sid.0,
                        "machineId": "m-r9",
                        "userId": "user-1",
                        "action": "send",
                        "itemId": rotated_id
                    }),
                )
                .await;
                assert_eq!(resend_res.state, ManageMessageQueueResultState::Ok);
                let turns = read_all_roost_turns(&roost).await;
                assert!(
                    turns.iter().any(|t| {
                        t.envelope["lodyHistory"]["businessId"].as_str()
                            == Some(rotated_id.as_str())
                            && t.envelope["content"]["inputConfig"]["prompt"].as_str()
                                == Some("edited after 503+readonly burn")
                    }),
                    "resent turn must carry edited prompt under rotated userTurnId"
                );
            }
            drop(std::fs::remove_dir_all(&dir));
        }
    });
}

#[test]
fn r10_p1_1_receive_halted_continuity_across_replace_namespace_stop_start_and_write_rpc() {
    run_async_test(async {
        // 1. `#519` P1-1(A): `KeyringHoldReceiving` latches `coord.ns.is_receive_halted()`,
        //    followed by a concurrent `ensureSession` (`resolve_s2_ctx` -> `replace_namespace`),
        //    MUST preserve the ReceiveHalted latch across `replace_namespace`, block
        //    `pregate_workspace_write` (`sendTurn`) with `"e2ee_upgrade_required"` over
        //    `ReadOnlyRole`, AND survive `rt.stop()` -> `rt.start()` -> `ensure_workspace()`!
        {
            let dir = make_temp_dir("r10-p1-1-replace-stop-start");
            let cloud = SimStreamsCloud::new();
            let ws = WorkspaceId("ws-r10-p1-1-cont".into());
            let sid = SessionId("94000000-0000-4940-8940-000000000001".into());
            let ctx = start_encrypted_runtime_with_store(
                &dir,
                Arc::clone(&cloud),
                Arc::new(SimControlCloud::default()),
                Arc::new(RecordingRpcPort::new()),
                &ws,
                "user-1",
                0xA1,
            )
            .await;
            let _doc = seed_r9_roost_session(
                &ctx.ns,
                &ws,
                &sid,
                [0xA1; 32],
                Some(("asst-r10-done", true)),
                Some("q-r10-halt"),
                true,
            )
            .await;
            let _ = open_and_read_projected_session(&ctx.rt, &ws, &sid).await;

            let roost_sub = format!("%3Ash%3A{}", sid.0);
            let gate = cloud.arm_gate(SimOp::AppendBatch, &roost_sub).await;
            cloud
                .set_sticky_fault(SimOp::AppendBatch, &roost_sub, Some(SimFault::Retryable))
                .await;
            let (rt_c, ws_c, sid_c) = (Arc::clone(&ctx.rt), ws.clone(), sid.clone());
            let mut h = tokio::spawn(async move {
                call_rpc::<ManageMessageQueueResult>(
                    &rt_c,
                    &ws_c,
                    "manageMessageQueue",
                    json!({
                        "sessionId": sid_c.0,
                        "machineId": "m-r9",
                        "userId": "user-1",
                        "action": "send",
                        "itemId": "q-r10-halt"
                    }),
                )
                .await
            });
            tokio::select! {
                () = gate.wait_entered() => {}
                early = &mut h => panic!("r10 halt case exited before Step B gate: {early:?}"),
            }

            // Hold receiving directly on `RepoEngine` (without calling `openSession`), then run
            // `ensureSession` (`resolve_s2_ctx` -> `replace_namespace(fresh_ns)`).
            let _ = ctx
                .client
                .raw_call(ClientRequest::KeyringHoldReceiving {
                    namespace: ws.0.clone(),
                    writer: None,
                })
                .await
                .expect("hold receiving");
            drop(
                ctx.rt
                    .runtime_call(
                        Some(&ws),
                        "ensureSession",
                        json!({ "workspaceId": ws.0, "sessionId": sid.0 }),
                    )
                    .await,
            );

            // Even with `ReadOnlyRole` active, `pregate_workspace_write` (`sendTurn`) MUST report
            // `"e2ee_upgrade_required"` (NOT `"workspace_read_only"`), proving `replace_namespace`
            // carried `is_receive_halted() == true` onto the fresh `Namespace`!
            ctx.rt
                .set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
            let pregate_res: SendTurnResult = call_rpc(
                &ctx.rt,
                &ws,
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-r10-after-replace",
                    "machineId": "m-r9",
                    "text": "must fail upgrade required",
                    "mcpServerIds": []
                }),
            )
            .await;
            assert_eq!(
                pregate_res,
                SendTurnResult::NotSent {
                    reason: "e2ee_upgrade_required".into(),
                    id: Some("u-r10-after-replace".into()),
                },
                "replace_namespace must preserve ReceiveHalted ahead of ReadOnlyRole"
            );

            // Stop runtime while Step B is gated, then release gate: in-flight promote MUST
            // observe `"e2ee_upgrade_required"` (NEVER `"workspace_read_only"`).
            ctx.rt.stop().await.expect("stop");
            gate.release();
            let promote_res = h.await.expect("join promote");
            assert_eq!(
                promote_res,
                ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Unknown,
                    reason: Some("e2ee_upgrade_required".into()),
                },
                "ReceiveHalted preserved across replace_namespace + stop must beat ReadOnlyRole"
            );

            // Restart runtime (`stop()` -> `start()` on the SAME profile/data-dir):
            // BEFORE any online `ensureSession`/`openSession`, `stopped_receive_halted` MUST
            // survive `start()`, block local-first writes, and return `"e2ee_upgrade_required"`
            // ahead of `"workspace_read_only"` across `sendTurn`, non-exempt `WorkspaceWrite`/
            // `ReadOnly` RPCs, and `execute()` commands under BOTH `ReadOnlyRole` and
            // `read_only_offline: true` (`#524` #2 & #3)!
            ctx.rt
                .start(ClientStartConfig {
                    server_profile: test_profile(Some("https://sim.streams.local".into())),
                    base_data_dir: dir.clone(),
                    initial_workspace_id: None,
                    read_only_offline: false,
                })
                .await
                .expect("restart runtime");
            ctx.rt
                .set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
            let pre_ensure_send: SendTurnResult = call_rpc(
                &ctx.rt,
                &ws,
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-r10-before-ensure",
                    "machineId": "m-r9",
                    "text": "must stay halted before ensureSession",
                    "mcpServerIds": []
                }),
            )
            .await;
            assert_eq!(
                pre_ensure_send,
                SendTurnResult::NotSent {
                    reason: "e2ee_upgrade_required".into(),
                    id: Some("u-r10-before-ensure".into()),
                },
                "stop() -> start() must preserve ReceiveHalted BEFORE ensureSession under ReadOnlyRole"
            );
            let pre_ensure_write_err = ctx
                .rt
                .runtime_call(
                    Some(&ws),
                    "renameSession",
                    json!({ "sessionId": sid.0, "title": "blocked" }),
                )
                .await
                .expect_err("non-exempt WorkspaceWrite RPC must fail closed");
            assert_eq!(pre_ensure_write_err.kind, PortErrorKind::Forbidden);
            assert_eq!(pre_ensure_write_err.message, "e2ee_upgrade_required");

            let pre_ensure_read_err = ctx
                .rt
                .runtime_call(Some(&ws), "checkTurnQuota", json!({ "sessionId": sid.0 }))
                .await
                .expect_err("non-exempt ReadOnly RPC must fail closed under ReceiveHalted");
            assert_eq!(pre_ensure_read_err.kind, PortErrorKind::Forbidden);
            assert_eq!(pre_ensure_read_err.message, "e2ee_upgrade_required");

            let pre_ensure_cmd_err = ctx
                .rt
                .execute(ClientCommand::Session {
                    workspace_id: ws.clone(),
                    session_id: Some(sid.clone()),
                    turn_id: None,
                    action: "rename".to_string(),
                    payload: json!({ "title": "blocked" }),
                })
                .await
                .expect_err("execute() write command must fail closed under ReceiveHalted");
            assert_eq!(pre_ensure_cmd_err.kind, PortErrorKind::Forbidden);
            assert_eq!(pre_ensure_cmd_err.message, "e2ee_upgrade_required");

            // Under ReadWrite (no ReadOnlyRole), local-first write RPC must STILL be blocked!
            ctx.rt
                .set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadWrite);
            let pre_ensure_rw_err = ctx
                .rt
                .runtime_call(
                    Some(&ws),
                    "renameSession",
                    json!({ "sessionId": sid.0, "title": "blocked-rw" }),
                )
                .await
                .expect_err("ReadWrite write RPC must still be blocked by ReceiveHalted");
            assert_eq!(pre_ensure_rw_err.kind, PortErrorKind::Forbidden);
            assert_eq!(pre_ensure_rw_err.message, "e2ee_upgrade_required");

            // Under `read_only_offline: true` (same profile/data-dir), ReceiveHalted must STILL
            // beat `"workspace_read_only"` before any online recovery!
            ctx.rt.stop().await.expect("stop before offline restart");
            ctx.rt
                .start(ClientStartConfig {
                    server_profile: test_profile(Some("https://sim.streams.local".into())),
                    base_data_dir: dir.clone(),
                    initial_workspace_id: None,
                    read_only_offline: true,
                })
                .await
                .expect("restart offline runtime");
            let offline_send: SendTurnResult = call_rpc(
                &ctx.rt,
                &ws,
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-r10-offline-restart",
                    "machineId": "m-r9",
                    "text": "must beat read_only_offline",
                    "mcpServerIds": []
                }),
            )
            .await;
            assert_eq!(
                offline_send,
                SendTurnResult::NotSent {
                    reason: "e2ee_upgrade_required".into(),
                    id: Some("u-r10-offline-restart".into()),
                },
                "stop() -> start(read_only_offline=true) must preserve ReceiveHalted over workspace_read_only"
            );

            // Restart online + `ensureSession` transfers `stopped_receive_halted` onto fresh `ns`.
            ctx.rt.stop().await.expect("stop before online restart");
            ctx.rt
                .start(ClientStartConfig {
                    server_profile: test_profile(Some("https://sim.streams.local".into())),
                    base_data_dir: dir.clone(),
                    initial_workspace_id: None,
                    read_only_offline: false,
                })
                .await
                .expect("restart online runtime");
            drop(
                ctx.rt
                    .runtime_call(
                        Some(&ws),
                        "ensureSession",
                        json!({ "workspaceId": ws.0, "sessionId": sid.0 }),
                    )
                    .await,
            );
            ctx.rt
                .set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
            let after_restart_res: SendTurnResult = call_rpc(
                &ctx.rt,
                &ws,
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-r10-after-restart",
                    "machineId": "m-r9",
                    "text": "must stay halted after restart",
                    "mcpServerIds": []
                }),
            )
            .await;
            assert_eq!(
                after_restart_res,
                SendTurnResult::NotSent {
                    reason: "e2ee_upgrade_required".into(),
                    id: Some("u-r10-after-restart".into()),
                },
                "stop() -> start() -> ensure_workspace() must preserve ReceiveHalted latch"
            );

            // Switching profile/data-dir clears `stopped_receive_halted`.
            let dir_other = make_temp_dir("r10-p1-1-switched-dir");
            ctx.rt.stop().await.expect("stop before dir switch");
            ctx.rt
                .start(ClientStartConfig {
                    server_profile: test_profile(Some("https://sim.streams.local".into())),
                    base_data_dir: dir_other.clone(),
                    initial_workspace_id: None,
                    read_only_offline: false,
                })
                .await
                .expect("start switched data dir");
            let switched_err = ctx
                .rt
                .runtime_call(
                    Some(&ws),
                    "renameSession",
                    json!({ "sessionId": sid.0, "title": "switched" }),
                )
                .await
                .expect_err("unpinned workspace in switched dir fails with workspace_locked");
            assert_eq!(switched_err.kind, PortErrorKind::Forbidden);
            assert_eq!(
                switched_err.message, "workspace_read_only",
                "switching data-dir must clear stopped_receive_halted (yielding ReadOnlyRole instead of e2ee_upgrade_required)"
            );
            drop(ctx);
            drop(std::fs::remove_dir_all(&dir_other));
            drop(std::fs::remove_dir_all(&dir));
        }

        // 2. `#519` P1-1(B): Write-RPC hitting `RepoError::ReceiveHalted` on unified `Namespace`
        //    marks `runtime.is_workspace_receive_halted(ws) == true` and blocks subsequent
        //    `pregate_workspace_write` with `"e2ee_upgrade_required"` over `"workspace_read_only"`.
        {
            let dir = make_temp_dir("r10-p1-1-write-rpc-halt");
            let cloud = SimStreamsCloud::new();
            let ws = WorkspaceId("ws-r10-p1-1-write".into());
            let sid = SessionId("94000000-0000-4940-8940-000000000002".into());
            let ctx = start_encrypted_runtime_with_store(
                &dir,
                Arc::clone(&cloud),
                Arc::new(SimControlCloud::default()),
                Arc::new(RecordingRpcPort::new()),
                &ws,
                "user-1",
                0xA2,
            )
            .await;
            let _doc = seed_r9_roost_session(
                &ctx.ns,
                &ws,
                &sid,
                [0xA2; 32],
                Some(("asst-r10-w-done", true)),
                None,
                true,
            )
            .await;

            // Hold receiving before the first S2 coordinator open so the write RPC itself hits
            // `RepoError::ReceiveHalted` during strict pull/upload on its single `Namespace`.
            let _ = ctx
                .client
                .raw_call(ClientRequest::KeyringHoldReceiving {
                    namespace: ws.0.clone(),
                    writer: None,
                })
                .await
                .expect("hold receiving");
            let first_send: SendTurnResult = call_rpc(
                &ctx.rt,
                &ws,
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-r10-first-write-halt",
                    "machineId": "m-r9",
                    "text": "triggers ReceiveHalted on write RPC",
                    "mcpServerIds": []
                }),
            )
            .await;
            assert_eq!(
                first_send,
                SendTurnResult::NotSent {
                    reason: "e2ee_upgrade_required".into(),
                    id: Some("u-r10-first-write-halt".into()),
                }
            );

            // Flip `ReadOnlyRole` too: `pregate_workspace_write` MUST still return
            // `"e2ee_upgrade_required"` (proving `mark_workspace_receive_halted` latched it).
            ctx.rt
                .set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
            let second_send: SendTurnResult = call_rpc(
                &ctx.rt,
                &ws,
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-r10-second-write-halt",
                    "machineId": "m-r9",
                    "text": "must stay upgrade required over ReadOnlyRole",
                    "mcpServerIds": []
                }),
            )
            .await;
            assert_eq!(
                second_send,
                SendTurnResult::NotSent {
                    reason: "e2ee_upgrade_required".into(),
                    id: Some("u-r10-second-write-halt".into()),
                }
            );

            drop(ctx);
            drop(std::fs::remove_dir_all(&dir));
        }
    });
}

#[test]
fn r10_p1_2_preloop_readonly_zero_cloud_append_and_projection_upgrade_required() {
    run_async_test(async {
        // 1. Real `SimStreamsCloud` + `RepoEngine`: flipping `ReadOnlyRole` mid-call before
        //    upload confirmation performs ZERO `AppendBatch` pushes to `SimStreamsCloud` and
        //    returns `"workspace_read_only"`.
        {
            let dir = make_temp_dir("r10-p1-2-readonly-zero-push");
            let cloud = SimStreamsCloud::new();
            let ws = WorkspaceId("ws-r10-p1-2-ro".into());
            let sid = SessionId("94000000-0000-4940-8940-000000000003".into());
            let ctx = start_encrypted_runtime_with_store(
                &dir,
                Arc::clone(&cloud),
                Arc::new(SimControlCloud::default()),
                Arc::new(RecordingRpcPort::new()),
                &ws,
                "user-1",
                0xA3,
            )
            .await;
            let _doc = seed_r9_roost_session(
                &ctx.ns,
                &ws,
                &sid,
                [0xA3; 32],
                Some(("asst-r10-ro-done", true)),
                Some("q-r10-ro"),
                true,
            )
            .await;
            let _ = open_and_read_projected_session(&ctx.rt, &ws, &sid).await;

            let meta_gate = cloud.arm_gate(SimOp::ReadChunk, "%3Ameta").await;
            let (rt_c, ws_c, sid_c) = (Arc::clone(&ctx.rt), ws.clone(), sid.clone());
            let mut h = tokio::spawn(async move {
                call_rpc::<ManageMessageQueueResult>(
                    &rt_c,
                    &ws_c,
                    "manageMessageQueue",
                    json!({
                        "sessionId": sid_c.0,
                        "machineId": "m-r9",
                        "userId": "user-1",
                        "action": "send",
                        "itemId": "q-r10-ro"
                    }),
                )
                .await
            });
            tokio::select! {
                () = meta_gate.wait_entered() => {}
                early = &mut h => panic!("r10 readonly case exited before :meta gate: {early:?}"),
            }
            cloud.clear_recorded_requests().await;
            ctx.rt
                .set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
            meta_gate.release();

            let res = h.await.expect("join readonly promote");
            assert_eq!(
                res,
                ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Rejected,
                    reason: Some("workspace_read_only".into()),
                }
            );
            let reqs = cloud.recorded_requests().await;
            assert!(
                !reqs.iter().any(|(op, _)| op == "append_batch"),
                "ReadOnlyRole must issue 0 AppendBatch pushes to SimStreamsCloud: {reqs:?}"
            );

            drop(ctx);
            drop(std::fs::remove_dir_all(&dir));
        }

        // 2. `#519` P1-2: Real `LoroE2eeRuntimeEngine` + `SqliteE2eeStore`: persisted
        //    `rec.upgrade_required = true` AND persisted `rec.safety_flags.upgrade_halts` (with
        //    `rec.upgrade_required = false`) while in-memory `snap.upgrade_required == None` MUST
        //    BOTH emit `phase == "upgrade_required"` AND `upgradeRequired == true`!
        for (label, set_bool, set_halts) in
            [("store-bool", true, false), ("store-halts", false, true)]
        {
            let dir = make_temp_dir(&format!("r10-p1-2-proj-{label}"));
            let cloud = SimStreamsCloud::new();
            let ws = WorkspaceId(format!("ws-r10-proj-{label}"));
            let ctx = start_encrypted_runtime_with_store(
                &dir,
                Arc::clone(&cloud),
                Arc::new(SimControlCloud::default()),
                Arc::new(RecordingRpcPort::new()),
                &ws,
                "user-1",
                if set_bool { 0xA4 } else { 0xA5 },
            )
            .await;
            let mut rec = ctx
                .store
                .load(&ctx.scope)
                .await
                .expect("load custody")
                .expect("present");
            let prev = rec.rev;
            rec.rev = prev.saturating_add(1);
            rec.upgrade_required = set_bool;
            if set_halts {
                rec.safety_flags.upgrade_halts.push(UpgradeHalt {
                    position: 3,
                    head: [0xCD; 32],
                    required_version: Some(99),
                    required_capabilities: vec![99],
                    detail: "requires v99".to_string(),
                });
            }
            let _ = ctx
                .store
                .save_atomic(&ctx.scope, Some(prev), &rec)
                .await
                .expect("save persisted upgrade halt");

            let status = match ctx
                .e2ee
                .execute_e2ee_command(&ws, "status", json!({}))
                .await
                .expect("e2ee status")
            {
                lody_client::ClientReply::Json { data, .. } => data,
                other => panic!("expected ClientReply::Json, got {other:?}"),
            };
            assert_eq!(status["phase"], "upgrade_required", "{label}: {status}");
            assert_eq!(
                status["upgradeRequired"], true,
                "{label}: upgradeRequired must be true whenever phase == upgrade_required: {status}"
            );
            assert_eq!(status["receivingHeld"], true, "{label}: {status}");
            assert!(
                status["upgradeDetail"]
                    .as_str()
                    .is_some_and(|detail| !detail.is_empty()),
                "{label}: expected non-empty upgradeDetail: {status}"
            );
            if set_bool {
                assert_eq!(
                    status["upgradeDetail"], "workspace upgrade required",
                    "{label}: {status}"
                );
            }

            drop(ctx);
            drop(std::fs::remove_dir_all(&dir));
        }
    });
}

#[test]
fn r11_receive_halted_recovery_and_mq_forbidden_regressions() {
    run_async_test(async {
        // 1. `#524` #4: `KeyringHoldReceiving` -> `e2ee("status")` (calling `open_guarded_namespace`
        //    and overwriting `RepoClient.session.namespaces[ws]`) -> `KeyringReleaseReceiving` ->
        //    online `openSession` recovery MUST clear `coord.ns.is_receive_halted()` to `false`
        //    and restore subsequent writes (`sendTurn` succeeds)!
        {
            let dir = make_temp_dir("r11-p1-4-unhalt-recovery");
            let cloud = SimStreamsCloud::new();
            let ws = WorkspaceId("ws-r11-p1-4-rec".into());
            let sid = SessionId("95000000-0000-4950-8950-000000000001".into());
            let ctx = start_encrypted_runtime_with_store(
                &dir,
                Arc::clone(&cloud),
                Arc::new(SimControlCloud::default()),
                Arc::new(RecordingRpcPort::new()),
                &ws,
                "user-1",
                0xB1,
            )
            .await;
            let _doc = seed_r9_roost_session(
                &ctx.ns,
                &ws,
                &sid,
                [0xB1; 32],
                Some(("asst-r11-rec", true)),
                None,
                true,
            )
            .await;
            let _ = open_and_read_projected_session(&ctx.rt, &ws, &sid).await;

            // Hold receiving and latch `coord.ns.is_receive_halted()` + `workspace_e2ee_halt`.
            let _ = ctx
                .client
                .raw_call(ClientRequest::KeyringHoldReceiving {
                    namespace: ws.0.clone(),
                    writer: None,
                })
                .await
                .expect("hold receiving");
            let halt_err = ctx
                .rt
                .runtime_call(
                    Some(&ws),
                    "openSession",
                    json!({ "workspaceId": ws.0, "sessionId": sid.0 }),
                )
                .await
                .expect_err("openSession while receive-halted must fail closed");
            assert_eq!(halt_err.kind, PortErrorKind::Forbidden);
            assert_eq!(halt_err.message, "e2ee_upgrade_required");

            // `e2ee("status")` calls `load_device_notes` -> `open_guarded_namespace`, overwriting
            // `RepoClient.session.namespaces[ws]` with a temporary `Namespace` that drops right away.
            let _ = ctx
                .e2ee
                .execute_e2ee_command(&ws, "status", json!({}))
                .await
                .expect("e2ee status");

            // Now release receiving on `RepoEngine` (which only clears the overwritten weak entry,
            // leaving `coord.ns.is_receive_halted() == true` until `refresh_session_once` unhalts it).
            let _ = ctx
                .client
                .raw_call(ClientRequest::KeyringReleaseReceiving {
                    namespace: ws.0.clone(),
                    writer: None,
                })
                .await
                .expect("release receiving");

            // Online `openSession` recovery MUST succeed AND clear `coord.ns.is_receive_halted()`.
            let _ = ctx
                .rt
                .runtime_call(
                    Some(&ws),
                    "openSession",
                    json!({ "workspaceId": ws.0, "sessionId": sid.0 }),
                )
                .await
                .expect("online openSession recovery must succeed after KeyringReleaseReceiving");

            let post_rec_send: SendTurnResult = call_rpc(
                &ctx.rt,
                &ws,
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-r11-after-recovery",
                    "machineId": "m-r9",
                    "text": "write restored after recovery",
                    "mcpServerIds": []
                }),
            )
            .await;
            assert!(
                matches!(post_rec_send, SendTurnResult::Accepted { .. }),
                "sendTurn after REQ-E2EE-27 online recovery must succeed, got {post_rec_send:?}"
            );

            drop(ctx);
            drop(std::fs::remove_dir_all(&dir));
        }

        // 2. `#525` #2: Roost `manageMessageQueue(send)` hitting HTTP 403 or mid-call `e2ee("lock")`
        //    inside `read_session_doc_root_strict` MUST return structured `Rejected` (NEVER bare
        //    `Err(Forbidden)`).
        {
            let dir = make_temp_dir("r11-p1-6-mq-send-forbidden");
            let cloud = SimStreamsCloud::new();
            let ws = WorkspaceId("ws-r11-p1-6-send".into());
            let sid = SessionId("95000000-0000-4950-8950-000000000002".into());
            let ctx = start_encrypted_runtime_with_store(
                &dir,
                Arc::clone(&cloud),
                Arc::new(SimControlCloud::default()),
                Arc::new(RecordingRpcPort::new()),
                &ws,
                "user-1",
                0xB2,
            )
            .await;
            let _doc = seed_r9_roost_session(
                &ctx.ns,
                &ws,
                &sid,
                [0xB2; 32],
                Some(("asst-r11-send", true)),
                Some("q-r11-send"),
                true,
            )
            .await;
            let doc_sub = format!("%3As%3A{}", sid.0);

            // (a) HTTP 403 on `:s:{sid}` strict pull -> structured `Rejected("workspace_read_only")`.
            cloud
                .set_sticky_fault(SimOp::ReadChunk, &doc_sub, Some(SimFault::Forbidden))
                .await;
            let res_403: ManageMessageQueueResult = call_rpc(
                &ctx.rt,
                &ws,
                "manageMessageQueue",
                json!({
                    "sessionId": sid.0,
                    "machineId": "m-r9",
                    "userId": "user-1",
                    "action": "send",
                    "itemId": "q-r11-send"
                }),
            )
            .await;
            assert_eq!(
                res_403,
                ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Rejected,
                    reason: Some("workspace_read_only".into()),
                }
            );
            cloud
                .set_sticky_fault(SimOp::ReadChunk, &doc_sub, None)
                .await;

            // (b) Mid-call `e2ee("lock")` during `:s:{sid}` strict pull -> structured `Rejected("e2ee_workspace_locked")`.
            let gate = cloud.arm_gate(SimOp::ReadChunk, &doc_sub).await;
            let (rt_c, ws_c, sid_c) = (Arc::clone(&ctx.rt), ws.clone(), sid.clone());
            let mut h = tokio::spawn(async move {
                call_rpc::<ManageMessageQueueResult>(
                    &rt_c,
                    &ws_c,
                    "manageMessageQueue",
                    json!({
                        "sessionId": sid_c.0,
                        "machineId": "m-r9",
                        "userId": "user-1",
                        "action": "send",
                        "itemId": "q-r11-send"
                    }),
                )
                .await
            });
            tokio::select! {
                () = gate.wait_entered() => {}
                early = &mut h => panic!("mq send exited before doc ReadChunk gate: {early:?}"),
            }
            let _ = ctx
                .e2ee
                .execute_e2ee_command(&ws, "lock", json!({}))
                .await
                .expect("lock");
            gate.release();
            assert_eq!(
                h.await.expect("join locked mq send"),
                ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Rejected,
                    reason: Some("e2ee_workspace_locked".into()),
                }
            );

            drop(ctx);
            drop(std::fs::remove_dir_all(&dir));
        }

        // 3. `#525` #1 (`load_session_meta_for_write`): mid-call `e2ee("lock")` during `:meta` pull
        //    in `manageMessageQueue(save)` MUST return structured `Rejected("e2ee_workspace_locked")`.
        {
            let dir = make_temp_dir("r11-p1-5-meta-lock");
            let cloud = SimStreamsCloud::new();
            let ws = WorkspaceId("ws-r11-p1-5-meta".into());
            let sid = SessionId("95000000-0000-4950-8950-000000000003".into());
            let ctx = start_encrypted_runtime_with_store(
                &dir,
                Arc::clone(&cloud),
                Arc::new(SimControlCloud::default()),
                Arc::new(RecordingRpcPort::new()),
                &ws,
                "user-1",
                0xB3,
            )
            .await;
            let _doc = seed_r9_roost_session(
                &ctx.ns,
                &ws,
                &sid,
                [0xB3; 32],
                Some(("asst-r11-meta", true)),
                Some("q-r11-meta"),
                true,
            )
            .await;

            let meta_gate = cloud.arm_gate(SimOp::ReadChunk, "%3Ameta").await;
            let (rt_c, ws_c, sid_c) = (Arc::clone(&ctx.rt), ws.clone(), sid.clone());
            let mut h = tokio::spawn(async move {
                call_rpc::<ManageMessageQueueResult>(
                    &rt_c,
                    &ws_c,
                    "manageMessageQueue",
                    json!({
                        "sessionId": sid_c.0,
                        "machineId": "m-r9",
                        "userId": "user-1",
                        "action": "save",
                        "itemId": "q-r11-meta",
                        "text": "blocked on meta lock"
                    }),
                )
                .await
            });
            tokio::select! {
                () = meta_gate.wait_entered() => {}
                early = &mut h => panic!("mq save exited before :meta gate: {early:?}"),
            }
            let _ = ctx
                .e2ee
                .execute_e2ee_command(&ws, "lock", json!({}))
                .await
                .expect("lock");
            meta_gate.release();
            assert_eq!(
                h.await.expect("join meta-locked mq save"),
                ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Rejected,
                    reason: Some("e2ee_workspace_locked".into()),
                }
            );

            drop(ctx);
            drop(std::fs::remove_dir_all(&dir));
        }

        // 4. `#524` #3: Loro `manageMessageQueue` + cold `sendTurn` under `ReceiveHalted` +
        //    `ReadOnlyRole` MUST return `"e2ee_upgrade_required"` (NEVER `"workspace_read_only"`
        //    or `"session_not_ready"`).
        {
            let dir = make_temp_dir("r11-p1-3-loro-receive-halted");
            let cloud = SimStreamsCloud::new();
            let ws = WorkspaceId("ws-r11-p1-3-loro".into());
            let sid = SessionId("95000000-0000-4950-8950-000000000004".into());
            let ctx = start_encrypted_runtime_with_store(
                &dir,
                Arc::clone(&cloud),
                Arc::new(SimControlCloud::default()),
                Arc::new(RecordingRpcPort::new()),
                &ws,
                "user-1",
                0xB4,
            )
            .await;
            seed_machine(
                &ctx.ns,
                &ws,
                "m-loro",
                json!({ "sessionHistory": 4 }),
                "cfg-1",
            )
            .await;
            seed_session_meta(&ctx.ns, &sid, "m-loro", "loro", "cfg-1").await;
            let doc = session_doc(&ctx.ns, &sid);
            let _ = doc
                .apply_patch(
                    wire_patch(json!([
                        { "op": "set", "path": ["history"], "value": [] },
                        { "op": "set", "path": ["mq"], "value": [{
                            "userTurnId": "q-loro-halt",
                            "userId": "user-1",
                            "task": "loro queued",
                            "timestamp": "2026-12-19T00:00:00.000Z"
                        }] }
                    ]))
                    .0,
                    None,
                )
                .await
                .expect("seed loro doc");
            sync_rooms(
                &ctx.ns,
                vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
            )
            .await;

            // Latch `ReceiveHalted` on `ws` while flipping `ReadOnlyRole`.
            let _ = ctx
                .client
                .raw_call(ClientRequest::KeyringHoldReceiving {
                    namespace: ws.0.clone(),
                    writer: None,
                })
                .await
                .expect("hold receiving");
            let loro_halt_err = ctx
                .rt
                .runtime_call(
                    Some(&ws),
                    "openSession",
                    json!({ "workspaceId": ws.0, "sessionId": sid.0 }),
                )
                .await
                .expect_err("openSession on Loro session while receive-halted must fail closed");
            assert_eq!(loro_halt_err.kind, PortErrorKind::Forbidden);
            assert_eq!(loro_halt_err.message, "e2ee_upgrade_required");
            ctx.rt
                .set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);

            let mq_res: ManageMessageQueueResult = call_rpc(
                &ctx.rt,
                &ws,
                "manageMessageQueue",
                json!({
                    "sessionId": sid.0,
                    "userId": "user-1",
                    "action": "save",
                    "itemId": "q-loro-halt",
                    "text": "blocked loro edit"
                }),
            )
            .await;
            assert_eq!(
                mq_res,
                ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Rejected,
                    reason: Some("e2ee_upgrade_required".into()),
                }
            );
            let send_res: SendTurnResult = call_rpc(
                &ctx.rt,
                &ws,
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-loro-halt",
                    "machineId": "m-loro",
                    "text": "blocked loro send",
                    "mcpServerIds": []
                }),
            )
            .await;
            assert_eq!(
                send_res,
                SendTurnResult::NotSent {
                    reason: "e2ee_upgrade_required".into(),
                    id: Some("u-loro-halt".into()),
                }
            );

            drop(ctx);
            drop(std::fs::remove_dir_all(&dir));
        }
    });
}

#[test]
fn r12_p1_receive_halted_unified_latch_and_encrypted_loro_mid_call_forbidden() {
    run_async_test(async {
        // 1. `#531` P1-2: `ReceiveHalted` latched via `sendTurn` (`mark_workspace_receive_halted`)
        //    MUST immediately latch `store.workspace_e2ee_halt`, block `loadOlderSession` &
        //    `ensureSession`, halt live observers, AND after `stop() -> start(read_only_offline)`
        //    `openSession` MUST immediately report halted state (`offline` / `refused` /
        //    `e2ee_upgrade_required`), NEVER `syncing` / `null`.
        {
            let dir = make_temp_dir("r12-p1-2-receive-halted-unified");
            let cloud = SimStreamsCloud::new();
            let ws = WorkspaceId("ws-r12-p1-2-unified".into());
            let sid = SessionId("96000000-0000-4960-8960-000000000001".into());
            let ctx = start_encrypted_runtime_with_store(
                &dir,
                Arc::clone(&cloud),
                Arc::new(SimControlCloud::default()),
                Arc::new(RecordingRpcPort::new()),
                &ws,
                "user-1",
                0xC1,
            )
            .await;
            let _doc =
                seed_r9_roost_session(&ctx.ns, &ws, &sid, [0xC1; 32], None, None, true).await;
            // Seed 42 turns so `roost_has_more == Some(true)` after `openSession`.
            let roost = ctx.ns.roost(session_roost_id(&ws, &sid));
            for idx in 0..42usize {
                let role = if idx.is_multiple_of(2) {
                    "user"
                } else {
                    "assistant"
                };
                let turn_id = format!("t-r12-{idx:03}");
                let _ = seal_roost_turn(
                    &roost,
                    [0xC1; 32],
                    "message",
                    &turn_id,
                    "primary",
                    json!({
                        "id": turn_id,
                        "role": role,
                        "status": "handled",
                        "finished": true,
                        "timestamp": "2026-12-19T00:00:00.000Z",
                        "items": [{ "type": "text", "text": format!("msg {idx}") }]
                    }),
                    Vec::new(),
                )
                .await;
            }
            sync_rooms(
                &ctx.ns,
                vec![
                    RoomKey::meta(),
                    RoomKey::doc(session_doc_id(&sid)),
                    RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid)),
                ],
            )
            .await;

            let initial_snap = open_and_read_projected_session(&ctx.rt, &ws, &sid).await;
            assert_eq!(initial_snap["status"].as_str(), Some("live"));
            assert_eq!(initial_snap["historyHasMore"].as_bool(), Some(true));

            // Hold receiving and trigger `mark_workspace_receive_halted` via `sendTurn` ONLY
            // (without calling `openSession`).
            let mut rx_live = ctx.rt.subscribe_events().await.expect("subscribe live");
            let _ = ctx
                .client
                .raw_call(ClientRequest::KeyringHoldReceiving {
                    namespace: ws.0.clone(),
                    writer: None,
                })
                .await
                .expect("hold receiving");
            let send_res: SendTurnResult = call_rpc(
                &ctx.rt,
                &ws,
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-r12-trigger-halt",
                    "machineId": "m-r9",
                    "text": "triggers mark_workspace_receive_halted",
                    "mcpServerIds": []
                }),
            )
            .await;
            assert_eq!(
                send_res,
                SendTurnResult::NotSent {
                    reason: "e2ee_upgrade_required".into(),
                    id: Some("u-r12-trigger-halt".into()),
                }
            );

            // Live session event MUST immediately transition to `offline` / `refused`.
            let halted_live = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                loop {
                    let ev = rx_live.recv().await.expect("live halt event");
                    if let ClientEventKind::Runtime { event_json } = ev.kind {
                        let parsed: Value = serde_json::from_str(&event_json).expect("event json");
                        if parsed["method"] == "session"
                            && parsed["payload"]["sessionId"].as_str() == Some(sid.0.as_str())
                            && let Some(s) = parsed["payload"]["session"].as_str()
                        {
                            let snap: Value = serde_json::from_str(s).expect("snap json");
                            if snap["status"].as_str() == Some("offline") {
                                break snap;
                            }
                        }
                    }
                }
            })
            .await
            .expect("must broadcast halted offline session event on mark_workspace_receive_halted");
            assert_eq!(
                halted_live["reason"].as_str(),
                Some("e2ee_upgrade_required")
            );
            assert_eq!(
                halted_live["historySync"]["phase"].as_str(),
                Some("refused")
            );

            // Both `loadOlderSession` and `ensureSession` MUST fail closed (never bypass).
            let older_err = ctx
                .rt
                .runtime_call(
                    Some(&ws),
                    "loadOlderSession",
                    json!({ "workspaceId": ws.0, "sessionId": sid.0 }),
                )
                .await
                .expect_err("loadOlderSession must fail closed under ReceiveHalted");
            assert_eq!(older_err.kind, PortErrorKind::Forbidden);
            assert_eq!(older_err.message, "e2ee_upgrade_required");

            let ensure_err = ctx
                .rt
                .runtime_call(
                    Some(&ws),
                    "ensureSession",
                    json!({ "workspaceId": ws.0, "sessionId": sid.0 }),
                )
                .await
                .expect_err("ensureSession must fail closed under ReceiveHalted");
            assert_eq!(ensure_err.kind, PortErrorKind::Forbidden);
            assert_eq!(ensure_err.message, "e2ee_upgrade_required");

            // `stop() -> start(read_only_offline: true)` -> `openSession` MUST immediately report
            // halted state (`offline` / `refused` / `e2ee_upgrade_required`), NEVER `syncing`/`null`.
            ctx.rt.stop().await.expect("stop before offline restart");
            ctx.rt
                .start(ClientStartConfig {
                    server_profile: test_profile(Some("https://sim.streams.local".into())),
                    base_data_dir: dir.clone(),
                    initial_workspace_id: None,
                    read_only_offline: true,
                })
                .await
                .expect("start offline");
            let mut rx_offline = ctx.rt.subscribe_events().await.expect("subscribe offline");
            let open_err = ctx
                .rt
                .runtime_call(
                    Some(&ws),
                    "openSession",
                    json!({ "workspaceId": ws.0, "sessionId": sid.0 }),
                )
                .await
                .expect_err("offline openSession after ReceiveHalted must fail closed");
            assert_eq!(open_err.kind, PortErrorKind::Forbidden);
            assert_eq!(open_err.message, "e2ee_upgrade_required");

            let offline_snap = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                loop {
                    let ev = rx_offline.recv().await.expect("offline session event");
                    if let ClientEventKind::Runtime { event_json } = ev.kind {
                        let parsed: Value = serde_json::from_str(&event_json).expect("event json");
                        if parsed["method"] == "session"
                            && parsed["payload"]["sessionId"].as_str() == Some(sid.0.as_str())
                            && let Some(s) = parsed["payload"]["session"].as_str()
                        {
                            break serde_json::from_str::<Value>(s).expect("snap json");
                        }
                    }
                }
            })
            .await
            .expect("offline openSession must broadcast halted snapshot");
            assert_eq!(offline_snap["status"].as_str(), Some("offline"));
            assert_eq!(
                offline_snap["reason"].as_str(),
                Some("e2ee_upgrade_required")
            );
            assert_eq!(
                offline_snap["historySync"]["phase"].as_str(),
                Some("refused")
            );

            drop(ctx);
            drop(std::fs::remove_dir_all(&dir));
        }

        // 2. `#530` P1-2: Encrypted Loro `read_session_doc_root_strict` mid-call E2EE `Forbidden`
        //    MUST map to structured `Rejected` (`manageMessageQueue`) / `NotSent` (`editSession`),
        //    while plaintext Loro HTTP 403 STILL returns bare `Err(Forbidden)`.
        {
            // (a) Encrypted Loro `manageMessageQueue` + `editSession` mid-call `lock`.
            for (idx, is_edit) in [(2usize, false), (3usize, true)] {
                let label = if is_edit { "edit" } else { "mq" };
                let dir = make_temp_dir(&format!("r12-p1-2-enc-loro-{label}"));
                let cloud = SimStreamsCloud::new();
                let ws = WorkspaceId(format!("ws-r12-enc-loro-{label}"));
                let sid = SessionId(format!("96000000-0000-4960-8960-00000000000{idx}"));
                let ctx = start_encrypted_runtime_with_store(
                    &dir,
                    Arc::clone(&cloud),
                    Arc::new(SimControlCloud::default()),
                    Arc::new(RecordingRpcPort::new()),
                    &ws,
                    "user-1",
                    0xC2 + idx as u8,
                )
                .await;
                seed_machine(
                    &ctx.ns,
                    &ws,
                    "m-loro",
                    json!({ "sessionHistory": 4 }),
                    "cfg-1",
                )
                .await;
                seed_session_meta(&ctx.ns, &sid, "m-loro", "loro", "cfg-1").await;
                let doc = session_doc(&ctx.ns, &sid);
                let _ = doc
                    .apply_patch(
                        wire_patch(json!([
                            { "op": "set", "path": ["history"], "value": [{
                                "id": "u-loro-1",
                                "role": "user",
                                "status": "handled",
                                "finished": true,
                                "timestamp": "2026-12-19T00:00:00.000Z",
                                "items": [{ "type": "text", "text": "hello" }]
                            }] },
                            { "op": "set", "path": ["mq"], "value": [{
                                "userTurnId": "q-loro-1",
                                "userId": "user-1",
                                "task": "loro queued",
                                "timestamp": "2026-12-19T00:00:00.000Z"
                            }] }
                        ]))
                        .0,
                        None,
                    )
                    .await
                    .expect("seed enc loro doc");
                sync_rooms(
                    &ctx.ns,
                    vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
                )
                .await;

                let doc_sub = format!("%3As%3A{}", sid.0);
                let gate = cloud.arm_gate(SimOp::ReadChunk, &doc_sub).await;
                let (rt_c, ws_c, sid_c) = (Arc::clone(&ctx.rt), ws.clone(), sid.clone());
                let mut h = tokio::spawn(async move {
                    if is_edit {
                        rt_c.runtime_call(
                            Some(&ws_c),
                            "editSession",
                            json!({
                                "sessionId": sid_c.0,
                                "userId": "user-1",
                                "action": "read",
                                "expectedUserTurnId": "u-loro-1"
                            }),
                        )
                        .await
                    } else {
                        rt_c.runtime_call(
                            Some(&ws_c),
                            "manageMessageQueue",
                            json!({
                                "sessionId": sid_c.0,
                                "userId": "user-1",
                                "action": "save",
                                "itemId": "q-loro-1",
                                "text": "updated"
                            }),
                        )
                        .await
                    }
                });
                tokio::select! {
                    () = gate.wait_entered() => {}
                    early = &mut h => panic!("enc loro {label} exited before doc gate: {early:?}"),
                }
                let _ = ctx
                    .e2ee
                    .execute_e2ee_command(&ws, "lock", json!({}))
                    .await
                    .expect("lock");
                gate.release();
                let raw = h
                    .await
                    .expect("join enc loro")
                    .expect("encrypted Loro mid-call E2EE lock must return structured result");
                if is_edit {
                    let parsed: EditSessionResult =
                        serde_json::from_value(raw).expect("decode EditSessionResult");
                    assert_eq!(
                        parsed,
                        EditSessionResult::NotSent {
                            reason: "e2ee_workspace_locked".into(),
                        }
                    );
                } else {
                    let parsed: ManageMessageQueueResult =
                        serde_json::from_value(raw).expect("decode ManageMessageQueueResult");
                    assert_eq!(
                        parsed,
                        ManageMessageQueueResult {
                            state: ManageMessageQueueResultState::Rejected,
                            reason: Some("e2ee_workspace_locked".into()),
                        }
                    );
                }

                drop(ctx);
                drop(std::fs::remove_dir_all(&dir));
            }

            // (b) Plaintext Loro HTTP 403 on `:s:{sid}` STILL returns bare `Err(Forbidden)`.
            let dir = make_temp_dir("r12-p1-2-plain-loro-403");
            let cloud = SimStreamsCloud::new();
            let ws = WorkspaceId("ws-r12-plain-loro-403".into());
            let sid = SessionId("96000000-0000-4960-8960-000000000004".into());
            let (_eng, client, rt, e2ee) = start_plaintext_runtime_as_user(
                &dir,
                Arc::clone(&cloud),
                [0xC6; 32],
                Arc::new(RecordingRpcPort::new()),
                "user-1",
            )
            .await;
            e2ee.set_plaintext(&ws);
            attach_workspace(&rt, &ws).await;
            let ns = client.namespace(&ws.0, NamespaceConfig::default());
            seed_machine(&ns, &ws, "m-plain", json!({ "sessionHistory": 4 }), "cfg-1").await;
            seed_session_meta(&ns, &sid, "m-plain", "loro", "cfg-1").await;
            let doc = session_doc(&ns, &sid);
            let _ = doc
                .apply_patch(
                    wire_patch(json!([
                        { "op": "set", "path": ["history"], "value": [{
                            "id": "u-plain-1",
                            "role": "user",
                            "status": "handled",
                            "finished": true,
                            "timestamp": "2026-12-19T00:00:00.000Z",
                            "items": [{ "type": "text", "text": "hello" }]
                        }] },
                        { "op": "set", "path": ["mq"], "value": [{
                            "userTurnId": "q-plain-1",
                            "userId": "user-1",
                            "task": "plain queued",
                            "timestamp": "2026-12-19T00:00:00.000Z"
                        }] }
                    ]))
                    .0,
                    None,
                )
                .await
                .expect("seed plain loro doc");
            sync_rooms(
                &ns,
                vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
            )
            .await;

            let doc_sub = format!("%3As%3A{}", sid.0);
            cloud
                .set_sticky_fault(SimOp::ReadChunk, &doc_sub, Some(SimFault::Forbidden))
                .await;
            let mq_403: ManageMessageQueueResult = serde_json::from_value(
                rt.runtime_call(
                    Some(&ws),
                    "manageMessageQueue",
                    json!({
                        "sessionId": sid.0,
                        "userId": "user-1",
                        "action": "save",
                        "itemId": "q-plain-1",
                        "text": "blocked 403"
                    }),
                )
                .await
                .expect("INV-6 P1-2: plaintext Loro manageMessageQueue HTTP 403 must return structured Rejected"),
            )
            .expect("decode mq 403");
            assert_eq!(mq_403.state, ManageMessageQueueResultState::Rejected);
            assert_eq!(mq_403.reason.as_deref(), Some("workspace_read_only"));

            let edit_err = rt
                .runtime_call(
                    Some(&ws),
                    "editSession",
                    json!({
                        "sessionId": sid.0,
                        "userId": "user-1",
                        "action": "read",
                        "expectedUserTurnId": "u-plain-1"
                    }),
                )
                .await
                .expect_err("plaintext Loro editSession HTTP 403 must remain bare Err(Forbidden)");
            assert_eq!(edit_err.kind, PortErrorKind::Forbidden);

            drop(rt.stop().await);
            drop(std::fs::remove_dir_all(&dir));
        }
    });
}

// ===========================================================================
// Round-13 Regression (`#537` P1-2, P1-3):
// 1. Loro `controlTurn(action="steer", interrupt=false)` confirms `[doc]` upload
//    BEFORE firing `session/steer` RPC: HTTP 403 / HTTP 503 return `NotApplied`
//    with 0 `session/steer` RPC calls (and roll back local `pending_apply` on 403).
// 2. Cross-member encrypted `controlTurn(action="steer", interrupt=false)` (Member A
//    queued valid receipted item with reusable `e2eeIntent`, Member B steers) preserves
//    Member A's persisted `userId` + `e2eeIntent` on BOTH Roost and Loro while sending
//    authenticated caller Member B (`"user-b"`) as `session/steer` RPC `"userId"`.
// ===========================================================================
#[test]
fn r13_p1_2_and_p1_3_loro_steer_upload_confirm_and_encrypted_cross_member_rpc_user() {
    run_async_test(async {
        // 1. `#537` P1-2: Loro `controlTurn(action="steer")` on `[doc]` HTTP 403 & HTTP 503
        //    -> `NotApplied` with 0 `session/steer` RPC calls, rolling back local `pending_apply` on 403.
        for (idx, fault, label) in [
            (1usize, SimFault::Forbidden, "403"),
            (2usize, SimFault::Retryable, "503"),
        ] {
            let dir = make_temp_dir(&format!("r13-p1-2-loro-{label}"));
            let cloud = SimStreamsCloud::new();
            let rpc = Arc::new(RecordingRpcPort::new());
            let ws = WorkspaceId(format!("ws-r13-p1-2-{label}"));
            let sid = SessionId(format!("97000000-0000-4970-8970-00000000000{idx}"));
            let (_eng, client, rt, e2ee) = start_plaintext_runtime_as_user(
                &dir,
                Arc::clone(&cloud),
                [0xD0 + idx as u8; 32],
                Arc::clone(&rpc),
                "user-1",
            )
            .await;
            e2ee.set_plaintext(&ws);
            attach_workspace(&rt, &ws).await;
            let ns = client.namespace(&ws.0, NamespaceConfig::default());
            seed_machine(
                &ns,
                &ws,
                "m-r13-loro",
                json!({ "sessionHistory": 4 }),
                "cfg-1",
            )
            .await;
            seed_session_meta(&ns, &sid, "m-r13-loro", "loro", "cfg-1").await;
            let qid = format!("q-r13-loro-{label}");
            let doc = session_doc(&ns, &sid);
            let _ = doc
                .apply_patch(
                    wire_patch(json!([
                        {
                            "op": "set",
                            "path": ["history"],
                            "value": [{
                                "id": "asst-r13-active",
                                "role": "assistant",
                                "status": "processing",
                                "finished": false,
                                "items": []
                            }]
                        },
                        {
                            "op": "set",
                            "path": ["mq"],
                            "value": [{
                                "userTurnId": qid,
                                "userId": "user-1",
                                "task": format!("loro steer {label}"),
                                "timestamp": "2026-12-19T00:00:00.000Z",
                                "acpSessionConfig": {
                                    "prompt": format!("loro steer {label}"),
                                    "cliType": "builtin",
                                    "agentType": "claude"
                                }
                            }]
                        },
                        {
                            "op": "set",
                            "path": ["humanInputReceipts"],
                            "value": { qid.clone(): { "userId": "user-1" } }
                        }
                    ]))
                    .0,
                    None,
                )
                .await
                .expect("seed loro doc");
            sync_rooms(
                &ns,
                vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
            )
            .await;
            let _ = open_and_read_projected_session(&rt, &ws, &sid).await;

            rpc.set_steer_reply(Ok(json!({ "applied": true })));
            let _ = rpc.take_calls();

            let doc_sub = format!("%3As%3A{}", sid.0);
            cloud
                .set_sticky_fault(SimOp::AppendBatch, &doc_sub, Some(fault))
                .await;

            let res: ControlTurnResult = call_rpc(
                &rt,
                &ws,
                "controlTurn",
                json!({
                    "sessionId": sid.0,
                    "action": "steer",
                    "machineId": "m-r13-loro",
                    "turnId": "asst-r13-active",
                    "messageId": qid,
                }),
            )
            .await;
            assert!(
                matches!(res, ControlTurnResult::NotApplied { reason: Some(_) }),
                "loro steer on HTTP {label} must return NotApplied, got {res:?}"
            );
            let steer_calls: Vec<_> = rpc
                .take_calls()
                .into_iter()
                .filter(|c| c.method == "session/steer")
                .collect();
            assert!(
                steer_calls.is_empty(),
                "loro steer on HTTP {label} MUST fire 0 session/steer RPC calls, got {steer_calls:?}"
            );

            let doc_after = read_doc_root(&doc).await;
            let has_pending_apply = doc_after["history"]
                .as_array()
                .expect("history array")
                .iter()
                .any(|e| e["id"].as_str() == Some(qid.as_str()));
            // `INV-6` P0-1: `mq[message_id]` removal + `history(pending_apply)` insertion happen
            // atomically in ONE pre-RPC CAS patch. On both HTTP 403 (`WriteBlocked`) and HTTP 503
            // (`OfflineOrTimeout`), `mq` is already removed and `history(pending_apply)` is kept
            // in local SQLite outbox (NEVER delete `history` after `mq` is removed — zero prompt loss!).
            assert!(
                has_pending_apply,
                "HTTP {label} pre-RPC failure must keep pending_apply staged in history (zero prompt loss)"
            );
            assert!(
                !mq_contains(&doc_after, &qid),
                "HTTP {label} pre-RPC failure must never leave mq and history(pending_apply) coexisting"
            );
            assert!(
                doc_after
                    .get("lodySteerLinks")
                    .and_then(|m| m.get(&qid))
                    .is_some(),
                "HTTP {label} pre-RPC failure must preserve lodySteerLinks alongside history(pending_apply)"
            );

            drop(rt.stop().await);
            drop(std::fs::remove_dir_all(&dir));
        }

        // 2. `#537` P1-3: Cross-member encrypted `controlTurn(action="steer", interrupt=false)`
        //    on BOTH Roost and Loro -> persisted turn preserves Member A's `userId` + reusable
        //    `e2eeIntent`, while `session/steer` RPC `"userId"` equals authenticated Member B (`"user-b"`).
        for (idx, backend_kind) in [(3usize, "roost"), (4usize, "loro")] {
            let dir = make_temp_dir(&format!("r13-p1-3-enc-{backend_kind}"));
            let cloud = SimStreamsCloud::new();
            let rpc = Arc::new(RecordingRpcPort::new());
            let ws = WorkspaceId(format!("ws-r13-p1-3-{backend_kind}"));
            let sid = SessionId(format!("97000000-0000-4970-8970-00000000000{idx}"));
            let ctx = start_encrypted_runtime_with_store(
                &dir,
                Arc::clone(&cloud),
                Arc::new(SimControlCloud::default()),
                Arc::clone(&rpc),
                &ws,
                "user-b",
                0xD0 + idx as u8,
            )
            .await;
            seed_machine(
                &ctx.ns,
                &ws,
                "m-r13-enc",
                json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
                "cfg-1",
            )
            .await;
            seed_session_meta(&ctx.ns, &sid, "m-r13-enc", backend_kind, "cfg-1").await;

            let qid = format!("q-r13-member-a-{backend_kind}");
            let reusable_intent = "member-a-reusable-intent-r13";
            let doc = session_doc(&ctx.ns, &sid);
            let history_init = if backend_kind == "loro" {
                json!([{
                    "id": "asst-r13-enc",
                    "role": "assistant",
                    "status": "processing",
                    "finished": false,
                    "items": []
                }])
            } else {
                json!([])
            };
            let _ = doc
                .apply_patch(
                    wire_patch(json!([
                        { "op": "set", "path": ["history"], "value": history_init },
                        {
                            "op": "set",
                            "path": ["mq"],
                            "value": [{
                                "userTurnId": qid,
                                "userId": "user-a",
                                "author": { "v": 1, "kind": "human", "userId": "user-a", "name": "Alice" },
                                "userName": "Alice",
                                "e2eeIntent": reusable_intent,
                                "task": "member a queued turn",
                                "timestamp": "2026-12-19T00:00:00.000Z",
                                "acpSessionConfig": {
                                    "prompt": "member a queued turn",
                                    "cliType": "builtin",
                                    "agentType": "claude"
                                }
                            }]
                        },
                        {
                            "op": "set",
                            "path": ["humanInputReceipts"],
                            "value": { qid.clone(): { "userId": "user-a" } }
                        }
                    ]))
                    .0,
                    None,
                )
                .await
                .expect("seed cross-member doc");
            let mut rooms = vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))];
            if backend_kind == "roost" {
                let roost = ctx.ns.roost(session_roost_id(&ws, &sid));
                let _ = seal_roost_turn(
                    &roost,
                    [0xD5; 32],
                    "message",
                    "asst-r13-enc",
                    "primary",
                    json!({
                        "id": "asst-r13-enc",
                        "role": "assistant",
                        "status": "processing",
                        "finished": false,
                        "timestamp": "2026-12-19T00:00:00.000Z",
                        "items": []
                    }),
                    Vec::new(),
                )
                .await;
                rooms.push(RoomKey::new(
                    RoomKind::RoostStream,
                    session_roost_id(&ws, &sid),
                ));
            }
            sync_rooms(&ctx.ns, rooms).await;
            let _ = open_and_read_projected_session(&ctx.rt, &ws, &sid).await;

            rpc.set_steer_reply(Ok(json!({ "applied": true })));
            let _ = rpc.take_calls();

            let res: ControlTurnResult = call_rpc(
                &ctx.rt,
                &ws,
                "controlTurn",
                json!({
                    "sessionId": sid.0,
                    "action": "steer",
                    "machineId": "m-r13-enc",
                    "turnId": "asst-r13-enc",
                    "messageId": qid,
                }),
            )
            .await;
            assert_eq!(
                res,
                ControlTurnResult::Applied,
                "encrypted cross-member {backend_kind} steer must succeed"
            );

            let steer_calls: Vec<_> = rpc
                .take_calls()
                .into_iter()
                .filter(|c| c.method == "session/steer")
                .collect();
            assert_eq!(
                steer_calls.len(),
                1,
                "expected 1 session/steer RPC call for {backend_kind}"
            );
            assert_eq!(
                steer_calls[0].params["userId"],
                json!("user-b"),
                "encrypted {backend_kind} session/steer RPC userId MUST be authenticated caller Member B"
            );
            assert!(
                steer_calls[0].params.get("e2eeIntent").is_none(),
                "session/steer RPC must never carry e2eeIntent"
            );

            let doc_after = read_doc_root(&doc).await;
            assert!(
                !mq_contains(&doc_after, &qid),
                "mq item must be removed after steer ({backend_kind})"
            );
            assert_eq!(
                doc_after["humanInputReceipts"][&qid]["userId"],
                json!("user-a"),
                "humanInputReceipts must preserve Member A ({backend_kind})"
            );

            if backend_kind == "roost" {
                let turns = read_all_roost_turns(&ctx.ns.roost(session_roost_id(&ws, &sid))).await;
                let entry = turns
                    .iter()
                    .find_map(|t| {
                        (t.envelope["lodyHistory"]["businessId"].as_str() == Some(qid.as_str()))
                            .then_some(&t.envelope["content"])
                    })
                    .expect("persisted roost user turn");
                assert_eq!(entry["userId"], json!("user-a"));
                assert_eq!(entry["author"]["userId"], json!("user-a"));
                assert_eq!(entry["author"]["name"], json!("Alice"));
                assert_eq!(entry["e2eeIntent"], json!(reusable_intent));
            } else {
                let row = doc_after["history"]
                    .as_array()
                    .expect("loro history")
                    .iter()
                    .find(|e| e["id"].as_str() == Some(qid.as_str()))
                    .expect("persisted loro user row");
                assert_eq!(row["userId"], json!("user-a"));
                assert_eq!(row["author"]["userId"], json!("user-a"));
                assert_eq!(row["author"]["name"], json!("Alice"));
                assert_eq!(row["e2eeIntent"], json!(reusable_intent));
            }

            drop(ctx);
            drop(std::fs::remove_dir_all(&dir));
        }
    });
}
