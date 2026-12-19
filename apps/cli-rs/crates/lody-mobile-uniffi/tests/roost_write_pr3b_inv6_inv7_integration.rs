//! Real-`RepoEngine` + `SimStreamsCloud` + real `LoroE2eeRuntimeEngine` integration tests for:
//! - `INV-7`: Single authoritative `Namespace` slot registry across `e2eeStatus`, `e2eeListDevices`,
//!   `write_device_note_typed`, `LodyExternalDocBridge`, `RepoTodayMetaStore`,
//!   `MetaSessionTitleResolver`, and `TodayManager` preserving `KeyringHoldReceiving` delivery
//! - `INV-8`: Double-paused `queue-resend:queue-resend:draft` across Roost & Loro non-interrupt
//!   `controlTurn(steer)` and Roost & Loro `manageMessageQueue(send)`
//! - `INV-6` P0-1: Loro non-interrupt `controlTurn(steer)` atomic pre-RPC `mq` removal +
//!   `history(pending_apply)` insertion + `no-active-turn` promotion (zero silent prompt loss)
//! - `INV-6` P1-1: Encrypted `controlTurn(steer, interrupt=true)` signs unsigned caller-owned `mq[0]`
//! - `INV-6` P1-2 & P1-3: Loro `manageMessageQueue(send)` full symmetry (paused, double-paused,
//!   `derivedFrom`, cross-member encrypted, doc-before-meta 403/503 withholding `:meta`,
//!   `dispatch-turn` on `Confirmed`, and Loro pull `Forbidden` -> `Rejected`)
//! - `INV-6` P1-4: Loro `createSession` with `initial_turn_id` doc-before-meta ordering & dispatch
//! - `INV-6` P1-5: Loro `sendTurn` warm `:meta` busy queuing & `history` duplicate-ID guard.

#[allow(dead_code)]
mod pr3b_support;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use lody_client::e2ee::ClientE2eeEngine;
use lody_client::today::{
    MetaSessionTitleResolver, RepoTodayMetaStore, TodayManager, TodayMetaPort,
    TodayTitleResolverPort, parse_today_date,
};
use lody_client::{ClientCommand, LodyClientPort};
use lody_mobile_projection::{
    ControlTurnResult, CreateSessionResult, ManageMessageQueueResult,
    ManageMessageQueueResultState, SendTurnResult,
};
use lody_ports::{SessionId, VirtualClock, WorkspaceId};
use loro_e2ee::SimControlCloud;
use loro_repo_client::NamespaceConfig;
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{ClientRequest, FlockOp, RoomKey, RoomKind};
use loro_repo_engine::{SimFault, SimOp, SimStreamsCloud};
use serde_json::{Value, json};

use pr3b_support::{
    RecordingRpcPort, attach_workspace, call_rpc, find_roost_turn_id, flock_key,
    load_session_meta_fields, make_temp_dir, open_and_read_projected_session,
    pair_encrypted_peer_runtime, read_all_roost_turns, read_doc_root, run_async_test,
    scan_supp_table, seal_roost_turn, seal_roost_turn_status, seed_machine, seed_session_doc_mq,
    seed_session_meta, session_doc, session_doc_id, session_roost_id,
    start_encrypted_runtime_with_store, start_plaintext_runtime_as_user, sync_rooms, sync_roost,
    wire_patch, wire_val,
};

fn mq_contains(doc: &Value, item_id: &str) -> bool {
    doc.get("mq")
        .and_then(Value::as_array)
        .is_some_and(|mq| mq.iter().any(|e| e["userTurnId"].as_str() == Some(item_id)))
}

// ===========================================================================
// 1. `INV-7`: Real `RepoEngine` + `LoroE2eeRuntimeEngine` — exercising ALL
//    external callers (`e2eeStatus`, `e2eeListDevices`, `write_device_note_typed`,
//    `LodyExternalDocBridge`, `RepoTodayMetaStore`, `MetaSessionTitleResolver`,
//    `TodayManager`) on an attached encrypted workspace MUST preserve
//    `KeyringHoldReceiving` delivery to `session_sync`'s live `Namespace`.
// ===========================================================================

#[test]
fn inv7_e2ee_notes_doc_bridge_and_today_preserve_keyring_hold_receiving_on_live_session_sync() {
    run_async_test(async {
        let dir = make_temp_dir("inv7-live-hold");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let rpc = Arc::new(RecordingRpcPort::new());
        let ws = WorkspaceId("ws-inv7-live-hold".into());
        let sid = SessionId("98000000-0000-4980-8980-000000000001".into());

        let ctx = start_encrypted_runtime_with_store(
            &dir,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc),
            &ws,
            "user-1",
            0xE1,
        )
        .await;
        seed_machine(
            &ctx.ns,
            &ws,
            "m-inv7",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;
        seed_session_meta(&ctx.ns, &sid, "m-inv7", "loro", "cfg-1").await;
        let _ = session_doc(&ctx.ns, &sid)
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["meta"], "value": { "sessionId": sid.0, "queuePaused": false } },
                    { "op": "set", "path": ["history"], "value": [] },
                    { "op": "set", "path": ["mq"], "value": [] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed inv7 session doc");
        sync_rooms(
            &ctx.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
        )
        .await;

        // Re-detach & re-attach through `ctx.rt` so `ctx.rt`'s registry + `session_sync` own the
        // sole live `Namespace` in `ctx.client`'s `session.namespaces[ws]` slot.
        let _ = ctx
            .rt
            .execute(ClientCommand::Workspace {
                action: "detach".to_string(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            })
            .await
            .expect("detach workspace");
        attach_workspace(&ctx.rt, &ws).await;
        let _ = open_and_read_projected_session(&ctx.rt, &ws, &sid).await;

        // Exercise ALL external callers on the SAME attached encrypted workspace `ws`!
        let _status = ctx
            .rt
            .runtime_call(Some(&ws), "e2eeStatus", json!({ "workspaceId": ws.0 }))
            .await
            .expect("e2eeStatus");
        let _list = ctx
            .rt
            .execute(ClientCommand::E2ee {
                action: "list_devices".to_string(),
                workspace_id: ws.clone(),
                payload: json!({}),
            })
            .await
            .expect("e2ee list_devices");
        let note_dev_id = "12".repeat(32);
        let written = ctx
            .e2ee
            .write_device_note_typed(&ws, &note_dev_id, "MacBook Pro", Some("device"))
            .await
            .expect("write_device_note_typed");
        assert!(written, "device note write should succeed");

        let _ext_snap = ctx
            .rt
            .lody_doc_bridge()
            .open_doc_in_workspace(&ws, "ext-doc-inv7")
            .await
            .expect("doc_bridge.open_doc_in_workspace");

        let today_meta = Arc::new(RepoTodayMetaStore::new(
            Arc::clone(&ctx.client),
            tokio::runtime::Handle::current(),
        ));
        today_meta.attach_e2ee_engine(Some(Arc::clone(&ctx.e2ee) as Arc<dyn ClientE2eeEngine>));
        today_meta.attach_runtime(&ctx.rt);
        let _dates = today_meta.list_dates(&ws.0, "user-1");
        let today_d = parse_today_date("2026-12-20").expect("date");
        let _reg = today_meta.is_registered(&ws.0, "user-1", &today_d);

        let title_resolver = Arc::new(MetaSessionTitleResolver::new(
            Arc::clone(&ctx.client),
            tokio::runtime::Handle::current(),
        ));
        title_resolver.attach_runtime(&ctx.rt);
        let _session_title = title_resolver.resolve_session_title(&ws.0, &sid.0);
        let _member_name = title_resolver.resolve_member_name(&ws.0, "user-1");

        let today_mgr = Arc::new(TodayManager::with_ports(
            Arc::new(VirtualClock::new(1_760_000_000_000)),
            Arc::clone(&today_meta) as Arc<dyn TodayMetaPort>,
            Arc::clone(&title_resolver) as Arc<dyn TodayTitleResolverPort>,
        ));
        today_mgr.attach_runtime(&ctx.rt);
        today_mgr.attach_repo_client(
            Arc::clone(&ctx.client),
            Some(Arc::clone(&ctx.e2ee) as Arc<dyn ClientE2eeEngine>),
            Some("default".to_string()),
        );
        let _today_page = today_mgr
            .open_page_synced(&ws.0, "user-1", "2026-12-20")
            .await
            .expect("TodayManager::open_page_synced");

        // Now deliver real `KeyringHoldReceiving` via `RepoEngine`: if ANY caller above created
        // and dropped a temporary `Namespace`, `RepoClient::session.namespaces[ws]` would be a
        // dead `Weak` and `session_sync`'s live `Namespace` would MISS `set_receive_halted(true)`!
        ctx.client
            .raw_call(ClientRequest::KeyringHoldReceiving {
                namespace: ws.0.clone(),
                writer: None,
            })
            .await
            .expect("KeyringHoldReceiving");

        // Verify the live `session_sync` Namespace immediately received `is_receive_halted() == true`:
        // calling `sendTurn` MUST immediately reject with `e2ee_upgrade_required` on the live
        // receive-halted Namespace (without needing any extra remote pull!).
        let halted_send: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "machineId": "m-inv7",
                "text": "blocked by live KeyringHoldReceiving"
            }),
        )
        .await;
        assert!(
            matches!(
                halted_send,
                SendTurnResult::NotSent { ref reason, .. }
                    | SendTurnResult::Unknown { reason: Some(ref reason), .. }
                    if reason == "e2ee_upgrade_required"
            ),
            "INV-7: live session_sync Namespace MUST observe KeyringHoldReceiving after e2ee/doc_bridge/Today calls, got {halted_send:?}"
        );

        drop(today_mgr.close_all());
        drop(ctx.rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// 2. `INV-8`: Double-paused `queue-resend:queue-resend:draft` across ALL 4
//    non-interrupt paths: Roost `controlTurn(steer)`, Loro `controlTurn(steer)`,
//    Roost `manageMessageQueue(send)`, and Loro `manageMessageQueue(send)`.
// ===========================================================================

#[test]
fn inv8_double_paused_queue_resend_across_roost_and_loro_steer_and_mq_send() {
    run_async_test(async {
        let dir = make_temp_dir("inv8-double-pause");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let rpc = Arc::new(RecordingRpcPort::new());
        let ws = WorkspaceId("ws-inv8-double-pause".into());

        let ctx = start_encrypted_runtime_with_store(
            &dir,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc),
            &ws,
            "user-1",
            0xE2,
        )
        .await;
        seed_machine(
            &ctx.ns,
            &ws,
            "m-inv8",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;

        let mk_double_paused = |base: &str| {
            json!({
                "userTurnId": format!("queue-resend:{base}"),
                "operationId": format!("queue:queue-resend:{base}"),
                "userId": "user-1",
                "paused": true,
                "task": format!("double paused {base}"),
                "timestamp": "2026-12-19T00:00:00.000Z",
                "acpSessionConfig": {
                    "prompt": format!("double paused {base}"),
                    "cliType": "builtin",
                    "agentType": "claude-code"
                }
            })
        };

        // (a) Roost non-interrupt `controlTurn(steer)` on double-paused `queue-resend:draft-rs`.
        let sid_r_steer = SessionId("98000000-0000-4980-8980-000000000011".into());
        seed_session_meta(&ctx.ns, &sid_r_steer, "m-inv8", "roost", "cfg-1").await;
        let doc_rs = session_doc(&ctx.ns, &sid_r_steer);
        let _ = doc_rs
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["meta"], "value": { "sessionId": sid_r_steer.0, "queuePaused": true } },
                    { "op": "set", "path": ["history"], "value": [] },
                    { "op": "set", "path": ["mq"], "value": [mk_double_paused("draft-rs")] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed roost steer doc");
        let roost_rs = ctx.ns.roost(session_roost_id(&ws, &sid_r_steer));
        let _ = seal_roost_turn(
            &roost_rs,
            [0x11; 32],
            "message",
            "asst-rs-1",
            "primary",
            json!({
                "id": "asst-rs-1",
                "role": "assistant",
                "status": "processing",
                "finished": false,
                "timestamp": "2026-12-19T00:00:00.000Z",
                "items": []
            }),
            Vec::new(),
        )
        .await;
        sync_rooms(
            &ctx.ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_r_steer)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_r_steer)),
            ],
        )
        .await;
        let _ = open_and_read_projected_session(&ctx.rt, &ws, &sid_r_steer).await;
        let _ = rpc.take_calls();
        rpc.set_steer_reply(Ok(json!({ "ok": true, "applied": true })));
        let res_rs: ControlTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid_r_steer.0,
                "machineId": "m-inv8",
                "action": "steer",
                "turnId": "asst-rs-1",
                "messageId": "queue-resend:draft-rs"
            }),
        )
        .await;
        assert_eq!(res_rs, ControlTurnResult::Applied);
        let turns_rs = read_all_roost_turns(&roost_rs).await;
        assert!(
            turns_rs.iter().any(|t| {
                t.envelope["lodyHistory"]["businessId"] == "queue-resend:queue-resend:draft-rs"
                    && t.envelope["content"]["e2eeIntent"]
                        .as_str()
                        .is_some_and(|s| !s.is_empty())
            }),
            "INV-8 Roost steer must mint signed queue-resend:queue-resend:draft-rs: {turns_rs:?}"
        );
        let calls_rs = rpc.take_calls();
        assert!(calls_rs.iter().any(|c| {
            c.method == "session/steer"
                && c.params["userTurnId"] == "queue-resend:queue-resend:draft-rs"
        }));

        // (b) Loro non-interrupt `controlTurn(steer)` on double-paused `queue-resend:draft-ls`.
        let sid_l_steer = SessionId("98000000-0000-4980-8980-000000000012".into());
        seed_session_meta(&ctx.ns, &sid_l_steer, "m-inv8", "loro", "cfg-1").await;
        let doc_ls = session_doc(&ctx.ns, &sid_l_steer);
        let _ = doc_ls
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["meta"], "value": { "sessionId": sid_l_steer.0, "queuePaused": true } },
                    { "op": "set", "path": ["history"], "value": [{
                        "id": "asst-ls-1",
                        "role": "assistant",
                        "status": "processing",
                        "finished": false,
                        "items": []
                    }] },
                    { "op": "set", "path": ["mq"], "value": [mk_double_paused("draft-ls")] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed loro steer doc");
        sync_rooms(
            &ctx.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_l_steer))],
        )
        .await;
        let _ = open_and_read_projected_session(&ctx.rt, &ws, &sid_l_steer).await;
        let _ = rpc.take_calls();
        rpc.set_steer_reply(Ok(json!({ "ok": true, "applied": true })));
        let res_ls: ControlTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid_l_steer.0,
                "machineId": "m-inv8",
                "action": "steer",
                "turnId": "asst-ls-1",
                "messageId": "queue-resend:draft-ls"
            }),
        )
        .await;
        assert_eq!(res_ls, ControlTurnResult::Applied);
        let root_ls = read_doc_root(&doc_ls).await;
        assert!(
            root_ls["history"]
                .as_array()
                .expect("history")
                .iter()
                .any(|e| {
                    e["id"] == "queue-resend:queue-resend:draft-ls"
                        && e["e2eeIntent"].as_str().is_some_and(|s| !s.is_empty())
                }),
            "INV-8 Loro steer must mint signed queue-resend:queue-resend:draft-ls: {root_ls:?}"
        );
        assert!(
            root_ls["mq"].as_array().expect("mq").is_empty(),
            "INV-8 Loro steer must remove original mq item"
        );
        let calls_ls = rpc.take_calls();
        assert!(calls_ls.iter().any(|c| {
            c.method == "session/steer"
                && c.params["userTurnId"] == "queue-resend:queue-resend:draft-ls"
        }));

        // (c) Roost `manageMessageQueue(send)` on double-paused `queue-resend:draft-rm`.
        let sid_r_mq = SessionId("98000000-0000-4980-8980-000000000013".into());
        seed_session_meta(&ctx.ns, &sid_r_mq, "m-inv8", "roost", "cfg-1").await;
        let doc_rm = session_doc(&ctx.ns, &sid_r_mq);
        let _ = doc_rm
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["meta"], "value": { "sessionId": sid_r_mq.0, "queuePaused": true } },
                    { "op": "set", "path": ["history"], "value": [] },
                    { "op": "set", "path": ["mq"], "value": [mk_double_paused("draft-rm")] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed roost mq doc");
        sync_rooms(
            &ctx.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_r_mq))],
        )
        .await;
        let _ = open_and_read_projected_session(&ctx.rt, &ws, &sid_r_mq).await;
        let _ = rpc.take_calls();
        let res_rm: ManageMessageQueueResult = call_rpc(
            &ctx.rt,
            &ws,
            "manageMessageQueue",
            json!({
                "sessionId": sid_r_mq.0,
                "machineId": "m-inv8",
                "userId": "user-1",
                "action": "send",
                "itemId": "queue-resend:draft-rm"
            }),
        )
        .await;
        assert_eq!(res_rm.state, ManageMessageQueueResultState::Ok);
        let roost_rm = ctx.ns.roost(session_roost_id(&ws, &sid_r_mq));
        let turns_rm = read_all_roost_turns(&roost_rm).await;
        assert!(turns_rm.iter().any(|t| {
            t.envelope["lodyHistory"]["businessId"] == "queue-resend:queue-resend:draft-rm"
                && t.envelope["content"]["e2eeIntent"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty())
        }));
        let meta_rm = load_session_meta_fields(&ctx.ns, &sid_r_mq)
            .await
            .expect("meta_rm");
        assert_eq!(
            meta_rm.get("latestUserMsgId"),
            Some(&json!("queue-resend:queue-resend:draft-rm"))
        );

        // (d) Loro `manageMessageQueue(send)` on double-paused `queue-resend:draft-lm`.
        let sid_l_mq = SessionId("98000000-0000-4980-8980-000000000014".into());
        seed_session_meta(&ctx.ns, &sid_l_mq, "m-inv8", "loro", "cfg-1").await;
        let doc_lm = session_doc(&ctx.ns, &sid_l_mq);
        let _ = doc_lm
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["meta"], "value": { "sessionId": sid_l_mq.0, "queuePaused": true } },
                    { "op": "set", "path": ["history"], "value": [] },
                    { "op": "set", "path": ["mq"], "value": [mk_double_paused("draft-lm")] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed loro mq doc");
        sync_rooms(
            &ctx.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_l_mq))],
        )
        .await;
        let _ = open_and_read_projected_session(&ctx.rt, &ws, &sid_l_mq).await;
        let _ = rpc.take_calls();
        let res_lm: ManageMessageQueueResult = call_rpc(
            &ctx.rt,
            &ws,
            "manageMessageQueue",
            json!({
                "sessionId": sid_l_mq.0,
                "machineId": "m-inv8",
                "userId": "user-1",
                "action": "send",
                "itemId": "queue-resend:draft-lm"
            }),
        )
        .await;
        assert_eq!(res_lm.state, ManageMessageQueueResultState::Ok);
        let root_lm = read_doc_root(&doc_lm).await;
        let head = &root_lm["mq"][0];
        assert_eq!(
            head["userTurnId"],
            json!("queue-resend:queue-resend:draft-lm")
        );
        assert_eq!(
            head["operationId"],
            json!("queue:queue-resend:queue-resend:draft-lm")
        );
        assert_eq!(head["paused"], json!(false));
        assert!(head["e2eeIntent"].as_str().is_some_and(|s| !s.is_empty()));
        assert_eq!(
            root_lm["humanInputReceipts"]["queue-resend:queue-resend:draft-lm"]["userId"],
            json!("user-1")
        );
        assert_eq!(root_lm["meta"]["queuePaused"], json!(false));
        let calls_lm = rpc.take_calls();
        assert!(calls_lm.iter().any(|c| {
            c.method == "session/dispatch-turn"
                && c.params["userTurnId"] == "queue-resend:queue-resend:draft-lm"
        }));

        drop(ctx.rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// 3. `INV-6` P0-1: Loro non-interrupt `controlTurn(steer)` atomically removes
//    `mq` + inserts `history(pending_apply)` BEFORE `session/steer` RPC, and
//    promotes `pending_apply -> pending` + `:meta` + `dispatch-turn` on
//    `no-active-turn` for both unpaused and paused items (zero silent loss).
// ===========================================================================

#[test]
fn inv6_p0_1_loro_non_interrupt_steer_atomic_transfer_and_no_active_turn_promotion() {
    run_async_test(async {
        let dir = make_temp_dir("inv6-p0-1-loro-steer");
        let dir_peer = make_temp_dir("inv6-p0-1-loro-peer");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-inv6-p0-1".into());
        let sid = SessionId("98000000-0000-4980-8980-000000000021".into());
        let rpc = Arc::new(RecordingRpcPort::new());

        let (_eng, client, rt, e2ee) = start_plaintext_runtime_as_user(
            &dir,
            Arc::clone(&cloud),
            [0x21; 32],
            Arc::clone(&rpc),
            "user-1",
        )
        .await;
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns, &ws, "m-p0-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_session_meta(&ns, &sid, "m-p0-1", "loro", "cfg-1").await;

        let doc = session_doc(&ns, &sid);
        let _ = doc
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["meta"], "value": { "sessionId": sid.0, "queuePaused": true } },
                    { "op": "set", "path": ["history"], "value": [{
                        "id": "asst-p0-1",
                        "role": "assistant",
                        "status": "processing",
                        "finished": false,
                        "items": []
                    }] },
                    { "op": "set", "path": ["mq"], "value": [
                        {
                            "userTurnId": "u-unpaused",
                            "operationId": "queue:u-unpaused",
                            "userId": "user-1",
                            "paused": false,
                            "task": "unpaused prompt",
                            "acpSessionConfig": { "prompt": "unpaused prompt", "cliType": "builtin", "agentType": "claude-code" }
                        },
                        {
                            "userTurnId": "u-paused",
                            "operationId": "queue:u-paused",
                            "userId": "user-1",
                            "paused": true,
                            "task": "paused prompt",
                            "acpSessionConfig": { "prompt": "paused prompt", "cliType": "builtin", "agentType": "claude-code" }
                        }
                    ] },
                    { "op": "set", "path": ["humanInputReceipts"], "value": {
                        "u-unpaused": { "userId": "user-1" },
                        "u-paused": { "userId": "user-1" }
                    } }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed p0-1 doc");
        sync_rooms(
            &ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
        )
        .await;
        let _ = open_and_read_projected_session(&rt, &ws, &sid).await;

        // Peer client observing cloud `:s:<sid>` BEFORE `session/steer` RPC returns!
        let (_eng_p, client_p, rt_p, e2ee_p) = start_plaintext_runtime_as_user(
            &dir_peer,
            Arc::clone(&cloud),
            [0x22; 32],
            Arc::new(RecordingRpcPort::new()),
            "user-2",
        )
        .await;
        e2ee_p.set_plaintext(&ws);
        attach_workspace(&rt_p, &ws).await;
        let ns_p = client_p.namespace(&ws.0, NamespaceConfig::default());
        let peer_doc = session_doc(&ns_p, &sid);

        for (msg_id, expected_turn_id) in [
            ("u-unpaused", "u-unpaused"),
            ("u-paused", "queue-resend:u-paused"),
        ] {
            let saw_atomic_cloud_state = Arc::new(AtomicBool::new(false));
            let saw_flag = Arc::clone(&saw_atomic_cloud_state);
            let ns_p_h = ns_p.clone();
            let peer_doc_h = peer_doc.clone();
            let sid_h = sid.clone();
            let msg_id_s = msg_id.to_string();
            let turn_id_s = expected_turn_id.to_string();
            let _ = rpc.take_calls();
            rpc.set_steer_hook(Arc::new(move |_params| {
                let saw_flag = Arc::clone(&saw_flag);
                let ns_p_h = ns_p_h.clone();
                let peer_doc_h = peer_doc_h.clone();
                let sid_h = sid_h.clone();
                let msg_id_s = msg_id_s.clone();
                let turn_id_s = turn_id_s.clone();
                Box::pin(async move {
                    drop(
                        peer_doc_h
                            .read(Vec::new(), loro_repo_client::ReadMode::LocalOnly)
                            .await,
                    );
                    ns_p_h
                        .sync_rooms(
                            vec![RoomKey::doc(session_doc_id(&sid_h))],
                            Some("default"),
                            true,
                        )
                        .await
                        .expect("peer sync doc inside steer hook");
                    let cloud_doc = read_doc_root(&peer_doc_h).await;
                    let mq_removed = !mq_contains(&cloud_doc, &msg_id_s);
                    let hist_staged = cloud_doc["history"]
                        .as_array()
                        .expect("history")
                        .iter()
                        .any(|e| {
                            e["id"].as_str() == Some(turn_id_s.as_str())
                                && e["status"] == "pending_apply"
                        });
                    let has_link = cloud_doc["lodySteerLinks"].get(&turn_id_s).is_some();
                    let has_receipt = cloud_doc["humanInputReceipts"].get(&turn_id_s).is_some();
                    if mq_removed && hist_staged && has_link && has_receipt {
                        saw_flag.store(true, Ordering::Release);
                    }
                    Ok(json!({
                        "ok": true,
                        "applied": false,
                        "recoveryOwned": false,
                        "disposition": "no-active-turn"
                    }))
                })
            }));

            let res: ControlTurnResult = call_rpc(
                &rt,
                &ws,
                "controlTurn",
                json!({
                    "sessionId": sid.0,
                    "machineId": "m-p0-1",
                    "action": "steer",
                    "turnId": "asst-p0-1",
                    "messageId": msg_id
                }),
            )
            .await;
            assert_eq!(
                res,
                ControlTurnResult::NotApplied {
                    reason: Some("no-active-turn".into()),
                }
            );
            assert!(
                saw_atomic_cloud_state.load(Ordering::Acquire),
                "INV-6 P0-1 ({msg_id}): mq removal + history(pending_apply) + link + receipt MUST already be uploaded to cloud BEFORE session/steer RPC arrives"
            );
            let final_doc = read_doc_root(&doc).await;
            assert!(
                !mq_contains(&final_doc, msg_id),
                "mq[{msg_id}] must remain removed"
            );
            let row = final_doc["history"]
                .as_array()
                .expect("history")
                .iter()
                .find(|e| e["id"].as_str() == Some(expected_turn_id))
                .unwrap_or_else(|| {
                    panic!("INV-6 P0-1 ({msg_id}): history[{expected_turn_id}] MUST be promoted (NEVER deleted!): {final_doc:?}")
                });
            assert_eq!(row["status"], json!("pending"));
            let meta = load_session_meta_fields(&ns, &sid).await.expect("meta");
            assert_eq!(meta.get("latestUserMsgId"), Some(&json!(expected_turn_id)));
            let calls = rpc.take_calls();
            assert!(
                calls.iter().any(|c| {
                    c.method == "session/dispatch-turn"
                        && c.params["userTurnId"].as_str() == Some(expected_turn_id)
                }),
                "INV-6 P0-1 ({msg_id}): no-active-turn promotion MUST fire session/dispatch-turn: {calls:?}"
            );
        }

        // Clearing the final paused item also cleared `meta.queuePaused`!
        let doc_end = read_doc_root(&doc).await;
        assert_eq!(doc_end["meta"]["queuePaused"], json!(false));

        drop(rt.stop().await);
        drop(rt_p.stop().await);
        drop(std::fs::remove_dir_all(&dir));
        drop(std::fs::remove_dir_all(&dir_peer));
    });
}

// ===========================================================================
// 4. `INV-6` P1-1: Encrypted `controlTurn(steer, interrupt=true)` signs an
//    unsigned caller-owned `mq[0]` BEFORE sending `session/cancel`.
// ===========================================================================

#[test]
fn inv6_p1_1_encrypted_interrupt_steer_signs_unsigned_caller_owned_mq_head() {
    run_async_test(async {
        for (idx, backend) in [(1usize, "roost"), (2usize, "loro")] {
            let dir = make_temp_dir(&format!("inv6-p1-1-{backend}"));
            let cloud = SimStreamsCloud::new();
            let e2ee_cloud = Arc::new(SimControlCloud::default());
            let rpc = Arc::new(RecordingRpcPort::new());
            let ws = WorkspaceId(format!("ws-inv6-p1-1-{backend}"));
            let sid = SessionId(format!("98000000-0000-4980-8980-00000000003{idx}"));

            let ctx = start_encrypted_runtime_with_store(
                &dir,
                Arc::clone(&cloud),
                Arc::clone(&e2ee_cloud),
                Arc::clone(&rpc),
                &ws,
                "user-1",
                0xE3 + idx as u8,
            )
            .await;
            seed_machine(
                &ctx.ns,
                &ws,
                "m-p1-1",
                json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
                "cfg-1",
            )
            .await;
            seed_session_meta(&ctx.ns, &sid, "m-p1-1", backend, "cfg-1").await;

            // Unpaused, caller-owned (`userId == "user-1"`), receipted `mq[0]` WITHOUT `e2eeIntent`!
            let doc = session_doc(&ctx.ns, &sid);
            let _ = doc
                .apply_patch(
                    wire_patch(json!([
                        { "op": "set", "path": ["meta"], "value": { "sessionId": sid.0, "queuePaused": false } },
                        { "op": "set", "path": ["history"], "value": if backend == "loro" {
                            json!([{ "id": "asst-int-1", "role": "assistant", "status": "processing", "finished": false, "items": [] }])
                        } else {
                            json!([])
                        } },
                        { "op": "set", "path": ["mq"], "value": [{
                            "userTurnId": "u-unsigned-head",
                            "operationId": "queue:u-unsigned-head",
                            "userId": "user-1",
                            "paused": false,
                            "task": "unsigned caller head",
                            "timestamp": "2026-12-19T00:00:00.000Z",
                            "acpSessionConfig": {
                                "prompt": "unsigned caller head",
                                "inputBlocks": [{ "type": "text", "text": "unsigned caller head" }],
                                "cliType": "builtin",
                                "agentType": "claude-code"
                            }
                        }] },
                        { "op": "set", "path": ["humanInputReceipts"], "value": { "u-unsigned-head": { "userId": "user-1" } } }
                    ]))
                    .0,
                    None,
                )
                .await
                .expect("seed unsigned mq[0]");
            let mut rooms = vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))];
            if backend == "roost" {
                let roost = ctx.ns.roost(session_roost_id(&ws, &sid));
                let _ = seal_roost_turn(
                    &roost,
                    [0x33; 32],
                    "message",
                    "asst-int-1",
                    "primary",
                    json!({
                        "id": "asst-int-1",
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
            let _ = rpc.take_calls();

            let res: ControlTurnResult = call_rpc(
                &ctx.rt,
                &ws,
                "controlTurn",
                json!({
                    "sessionId": sid.0,
                    "machineId": "m-p1-1",
                    "action": "steer",
                    "turnId": "asst-int-1",
                    "messageId": "u-unsigned-head",
                    "interrupt": true
                }),
            )
            .await;
            assert_eq!(
                res,
                ControlTurnResult::Applied,
                "encrypted interrupt steer ({backend}) must succeed"
            );

            let after = read_doc_root(&doc).await;
            assert!(
                after["mq"][0]["e2eeIntent"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty()),
                "INV-6 P1-1 ({backend}): encrypted interrupt steer MUST sign unsigned caller-owned mq[0] before session/cancel: {after:?}"
            );
            let calls = rpc.take_calls();
            assert!(
                calls.iter().any(|c| {
                    c.method == "session/cancel" && c.params["pauseInbox"] == json!(false)
                }),
                "encrypted interrupt steer ({backend}) must dispatch session/cancel(pauseInbox=false): {calls:?}"
            );

            drop(ctx.rt.stop().await);
            drop(std::fs::remove_dir_all(&dir));
        }
    });
}

// ===========================================================================
// 5. `INV-6` P1-2 & P1-3: Loro `manageMessageQueue(send)` full symmetry
//    (cross-member encrypted + `derivedFrom` + paused takeover, doc-before-meta
//    403/503 withholding `:meta`, `dispatch-turn`, and Loro pull 403 -> `Rejected`).
// ===========================================================================

#[test]
fn inv6_p1_2_and_p1_3_loro_manage_message_queue_send_full_symmetry() {
    run_async_test(async {
        let dir = make_temp_dir("inv6-p1-3-loro-mq");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let rpc = Arc::new(RecordingRpcPort::new());
        let ws = WorkspaceId("ws-inv6-p1-3".into());
        let sid = SessionId("98000000-0000-4980-8980-000000000041".into());

        // Member B (`user-b`) acts on an encrypted Loro session containing Member A's items.
        let ctx = start_encrypted_runtime_with_store(
            &dir,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc),
            &ws,
            "user-b",
            0xE6,
        )
        .await;
        seed_machine(
            &ctx.ns,
            &ws,
            "m-p1-3",
            json!({ "sessionHistory": 1 }),
            "cfg-1",
        )
        .await;
        seed_session_meta(&ctx.ns, &sid, "m-p1-3", "loro", "cfg-1").await;

        let doc = session_doc(&ctx.ns, &sid);
        let _ = doc
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["meta"], "value": { "sessionId": sid.0, "queuePaused": true } },
                    { "op": "set", "path": ["history"], "value": [] },
                    { "op": "set", "path": ["mq"], "value": [
                        {
                            "userTurnId": "q-head-other",
                            "operationId": "queue:q-head-other",
                            "userId": "user-a",
                            "task": "first item",
                            "acpSessionConfig": { "prompt": "first item" }
                        },
                        {
                            "userTurnId": "q-derived-paused",
                            "operationId": "queue:q-derived-paused",
                            "userId": "user-a",
                            "userName": "Alice",
                            "author": { "v": 1, "kind": "human", "userId": "user-a", "name": "Alice" },
                            "derivedFrom": { "kind": "automation", "id": "auto-1" },
                            "paused": true,
                            "task": "derived cross-member draft",
                            "timestamp": "2026-12-01T00:00:00.000Z",
                            "acpSessionConfig": { "prompt": "derived cross-member draft" }
                        },
                        {
                            "userTurnId": "q-doc-403",
                            "operationId": "queue:q-doc-403",
                            "userId": "user-b",
                            "task": "doc 403",
                            "acpSessionConfig": { "prompt": "doc 403" }
                        },
                        {
                            "userTurnId": "q-doc-503",
                            "operationId": "queue:q-doc-503",
                            "userId": "user-b",
                            "task": "doc 503",
                            "acpSessionConfig": { "prompt": "doc 503" }
                        }
                    ] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed loro mq");
        sync_rooms(
            &ctx.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
        )
        .await;
        let _ = open_and_read_projected_session(&ctx.rt, &ws, &sid).await;

        // (a) Send `q-derived-paused` (idx 1, paused + derivedFrom + cross-member encrypted):
        //     must mint `queue-resend:q-derived-paused`, take Member B authorship, unset
        //     `derivedFrom`/`author`/`userName`, sign `e2eeIntent`, move to `mq[0]`, write
        //     `humanInputReceipts`, clear `meta.queuePaused`, publish monotonic `:meta`, and fire
        //     `session/dispatch-turn`!
        let _ = rpc.take_calls();
        let res_ok: ManageMessageQueueResult = call_rpc(
            &ctx.rt,
            &ws,
            "manageMessageQueue",
            json!({
                "sessionId": sid.0,
                "machineId": "m-p1-3",
                "userId": "user-1",
                "action": "send",
                "itemId": "q-derived-paused"
            }),
        )
        .await;
        assert_eq!(res_ok.state, ManageMessageQueueResultState::Ok);
        let root_ok = read_doc_root(&doc).await;
        let head = &root_ok["mq"][0];
        assert_eq!(head["userTurnId"], json!("queue-resend:q-derived-paused"));
        assert_eq!(
            head["operationId"],
            json!("queue:queue-resend:q-derived-paused")
        );
        assert_eq!(head["userId"], json!("user-b"));
        assert_eq!(head["paused"], json!(false));
        assert!(head.get("derivedFrom").is_none() || head["derivedFrom"].is_null());
        assert!(head.get("author").is_none() || head["author"].is_null());
        assert!(head.get("userName").is_none() || head["userName"].is_null());
        assert!(head["e2eeIntent"].as_str().is_some_and(|s| !s.is_empty()));
        assert_eq!(
            root_ok["humanInputReceipts"]["queue-resend:q-derived-paused"]["userId"],
            json!("user-b")
        );
        assert_eq!(root_ok["meta"]["queuePaused"], json!(false));
        let meta_ok = load_session_meta_fields(&ctx.ns, &sid).await.expect("meta");
        assert!(
            meta_ok.contains_key("messageQueueUpdatedAt"),
            "Loro manageMessageQueue(send) must publish monotonic messageQueueUpdatedAt"
        );
        assert!(
            !meta_ok.contains_key("latestUserMsgId"),
            "Loro manageMessageQueue(send) must NOT publish dangling latestUserMsgId while item is in mq[0]"
        );
        let calls_ok = rpc.take_calls();
        assert!(
            calls_ok.iter().any(|c| {
                c.method == "session/dispatch-turn"
                    && c.params["userTurnId"] == "queue-resend:q-derived-paused"
            }),
            "Loro manageMessageQueue(send) must fire session/dispatch-turn: {calls_ok:?}"
        );

        // (b) Doc-before-meta enforcement: `[doc]` AppendBatch HTTP 403 and HTTP 503 MUST
        //     withhold `:meta` mutation (0 `:meta` updates), fire 0 `dispatch-turn`, and return `Unknown`.
        let doc_sub = format!("%3As%3A{}", sid.0);
        for (item_id, fault, label) in [
            ("q-doc-403", SimFault::Forbidden, "403"),
            ("q-doc-503", SimFault::Retryable, "503"),
        ] {
            let meta_before = load_session_meta_fields(&ctx.ns, &sid)
                .await
                .expect("meta before");
            let updated_before = meta_before.get("messageQueueUpdatedAt").cloned();
            let _ = rpc.take_calls();
            cloud
                .set_sticky_fault(SimOp::AppendBatch, &doc_sub, Some(fault))
                .await;
            let res_fail: ManageMessageQueueResult = call_rpc(
                &ctx.rt,
                &ws,
                "manageMessageQueue",
                json!({
                    "sessionId": sid.0,
                    "machineId": "m-p1-3",
                    "userId": "user-1",
                    "action": "send",
                    "itemId": item_id
                }),
            )
            .await;
            cloud
                .set_sticky_fault(SimOp::AppendBatch, &doc_sub, None)
                .await;
            assert_eq!(
                res_fail.state,
                ManageMessageQueueResultState::Unknown,
                "Loro manageMessageQueue(send) [doc] HTTP {label} must return Unknown: {res_fail:?}"
            );
            let meta_after = load_session_meta_fields(&ctx.ns, &sid)
                .await
                .expect("meta after");
            assert_eq!(
                meta_after.get("messageQueueUpdatedAt").cloned(),
                updated_before,
                "INV-6 P1-3: [doc] HTTP {label} MUST withhold :meta update"
            );
            let calls_fail = rpc.take_calls();
            assert!(
                !calls_fail
                    .iter()
                    .any(|c| c.method == "session/dispatch-turn"),
                "INV-6 P1-3: [doc] HTTP {label} must fire 0 session/dispatch-turn RPCs: {calls_fail:?}"
            );
            // Clear outbox so the next subcase starts clean.
            sync_rooms(&ctx.ns, vec![RoomKey::doc(session_doc_id(&sid))]).await;
        }

        // (c) `INV-6` P1-2: Strict `:s:<sid>` pull HTTP 403 (`Forbidden`) on Loro -> structured `Rejected`.
        cloud
            .set_sticky_fault(SimOp::ReadChunk, &doc_sub, Some(SimFault::Forbidden))
            .await;
        let res_pull_403: ManageMessageQueueResult = call_rpc(
            &ctx.rt,
            &ws,
            "manageMessageQueue",
            json!({
                "sessionId": sid.0,
                "machineId": "m-p1-3",
                "action": "remove",
                "itemId": "q-head-other"
            }),
        )
        .await;
        cloud
            .set_sticky_fault(SimOp::ReadChunk, &doc_sub, None)
            .await;
        assert_eq!(
            res_pull_403.state,
            ManageMessageQueueResultState::Rejected,
            "INV-6 P1-2: Loro pull HTTP 403 must return Rejected, got {res_pull_403:?}"
        );

        drop(ctx.rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// 6. `INV-6` P1-4: Loro `createSession` with `initial_turn_id` confirms `[doc]`
//    BEFORE `:meta` (withholds `:meta` + returns `Unknown` on `[doc]` 403/503)
//    and fires `session/dispatch-turn` on `Confirmed`.
// ===========================================================================

#[test]
fn inv6_p1_4_loro_create_session_with_initial_turn_doc_before_meta_and_dispatch() {
    run_async_test(async {
        let dir = make_temp_dir("inv6-p1-4-create");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-inv6-p1-4".into());
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_eng, client, rt, e2ee) = start_plaintext_runtime_as_user(
            &dir,
            Arc::clone(&cloud),
            [0x41; 32],
            Arc::clone(&rpc),
            "user-1",
        )
        .await;
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns, &ws, "m-p1-4", json!({ "sessionHistory": 1 }), "cfg-1").await;
        sync_rooms(&ns, vec![RoomKey::meta()]).await;

        // (a) HTTP 403 and HTTP 503 on `[doc]` AppendBatch MUST withhold `:meta`, fire 0
        //     `session/dispatch-turn`, and return `CreateSessionResult::Unknown { session: Some(..) }`.
        for (fault, label) in [(SimFault::Forbidden, "403"), (SimFault::Retryable, "503")] {
            let _ = rpc.take_calls();
            cloud
                .set_sticky_fault(SimOp::AppendBatch, "%3As%3A", Some(fault))
                .await;
            let res: CreateSessionResult = call_rpc(
                &rt,
                &ws,
                "createSession",
                json!({
                    "machineId": "m-p1-4",
                    "agentConfigId": "cfg-1",
                    "title": format!("Loro Create {label}"),
                    "text": format!("initial prompt {label}")
                }),
            )
            .await;
            cloud
                .set_sticky_fault(SimOp::AppendBatch, "%3As%3A", None)
                .await;
            let created_sid = match res {
                CreateSessionResult::Unknown { session: Some(s) } => SessionId(s.id),
                other => panic!(
                    "INV-6 P1-4: Loro createSession [doc] HTTP {label} must return Unknown {{ session: Some(..) }}, got {other:?}"
                ),
            };
            assert!(
                load_session_meta_fields(&ns, &created_sid).await.is_none(),
                "INV-6 P1-4: Loro createSession [doc] HTTP {label} MUST withhold :meta publish"
            );
            let calls = rpc.take_calls();
            assert!(
                !calls.iter().any(|c| c.method == "session/dispatch-turn"),
                "INV-6 P1-4: [doc] HTTP {label} must fire 0 session/dispatch-turn RPCs: {calls:?}"
            );
        }

        // (b) Healthy upload confirms `[doc]`, publishes `:meta` with `latestUserMsgId`, confirms
        //     `[:meta]`, returns `Created`, and fires `session/dispatch-turn`!
        let _ = rpc.take_calls();
        let res_ok: CreateSessionResult = call_rpc(
            &rt,
            &ws,
            "createSession",
            json!({
                "machineId": "m-p1-4",
                "agentConfigId": "cfg-1",
                "title": "Loro Create Healthy",
                "text": "initial prompt healthy"
            }),
        )
        .await;
        let created_ok = match res_ok {
            CreateSessionResult::Created { session } => SessionId(session.id),
            other => panic!("healthy Loro createSession must return Created, got {other:?}"),
        };
        let meta_ok = load_session_meta_fields(&ns, &created_ok)
            .await
            .expect("healthy createSession must publish :meta");
        let latest_id = meta_ok
            .get("latestUserMsgId")
            .and_then(Value::as_str)
            .expect("latestUserMsgId in :meta");
        let calls_ok = rpc.take_calls();
        assert!(
            calls_ok.iter().any(|c| {
                c.method == "session/dispatch-turn" && c.params["userTurnId"] == latest_id
            }),
            "INV-6 P1-4: healthy Loro createSession with initial prompt MUST fire session/dispatch-turn: {calls_ok:?}"
        );

        drop(rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// 7. `INV-6` P1-5: Loro `sendTurn` queues when `:meta` shows busy/unhandled
//    turn, and explicit-ID retry when already in `history` appends 0 `mq` rows.
// ===========================================================================

#[test]
fn inv6_p1_5_loro_send_turn_meta_busy_queues_and_history_duplicate_retry_no_mq() {
    run_async_test(async {
        let dir = make_temp_dir("inv6-p1-5-send");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-inv6-p1-5".into());
        let sid_busy = SessionId("98000000-0000-4980-8980-000000000051".into());
        let sid_dup = SessionId("98000000-0000-4980-8980-000000000052".into());
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_eng, client, rt, e2ee) = start_plaintext_runtime_as_user(
            &dir,
            Arc::clone(&cloud),
            [0x51; 32],
            Arc::clone(&rpc),
            "user-1",
        )
        .await;
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns, &ws, "m-p1-5", json!({ "sessionHistory": 1 }), "cfg-1").await;

        // (a) Warm `:meta` shows another device's unhandled `latestUserMsgId = "u-remote-busy"`
        //     and `status: { type: "working" }` while `:s:<sid>` `history` has caught up to empty.
        seed_session_meta(&ns, &sid_busy, "m-p1-5", "loro", "cfg-1").await;
        let busy_doc_id = session_doc_id(&sid_busy);
        ns.meta()
            .batch(
                vec![
                    FlockOp::Put {
                        key: flock_key(&["m", &busy_doc_id, "status"]),
                        value: wire_val(&json!({ "type": "working" })),
                    },
                    set_doc_meta_field(
                        &busy_doc_id,
                        "latestUserMsgId",
                        wire_val(&json!("u-remote-busy")),
                    ),
                ],
                None,
            )
            .await
            .expect("seed busy meta");
        let _ = session_doc(&ns, &sid_busy)
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["meta"], "value": { "sessionId": sid_busy.0, "queuePaused": false } },
                    { "op": "set", "path": ["history"], "value": [] },
                    { "op": "set", "path": ["mq"], "value": [] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed busy doc");
        sync_rooms(
            &ns,
            vec![RoomKey::meta(), RoomKey::doc(busy_doc_id.clone())],
        )
        .await;
        let _ = open_and_read_projected_session(&rt, &ws, &sid_busy).await;

        let res_busy: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_busy.0,
                "machineId": "m-p1-5",
                "id": "u-should-queue",
                "text": "queue behind warm meta busy"
            }),
        )
        .await;
        assert!(
            matches!(res_busy, SendTurnResult::Queued { ref id } if id == "u-should-queue"),
            "INV-6 P1-5: Loro sendTurn MUST queue when warm :meta is busy, got {res_busy:?}"
        );
        let meta_busy_after = load_session_meta_fields(&ns, &sid_busy)
            .await
            .expect("busy meta after");
        assert_eq!(
            meta_busy_after.get("latestUserMsgId"),
            Some(&json!("u-remote-busy")),
            "INV-6 P1-5: queued Loro sendTurn MUST NOT clobber :meta.latestUserMsgId"
        );

        // (b) Explicit-ID `sendTurn` retry when daemon already promoted `u-already-in-history`
        //     into `:s:<sid>` `history` -> 0 duplicate `mq` items appended!
        seed_session_meta(&ns, &sid_dup, "m-p1-5", "loro", "cfg-1").await;
        let doc_dup = session_doc(&ns, &sid_dup);
        let _ = doc_dup
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["meta"], "value": { "sessionId": sid_dup.0, "queuePaused": false } },
                    { "op": "set", "path": ["history"], "value": [{
                        "id": "u-already-in-history",
                        "role": "user",
                        "status": "pending",
                        "finished": true,
                        "items": [{ "type": "text", "text": "retry me" }]
                    }] },
                    { "op": "set", "path": ["mq"], "value": [] },
                    { "op": "set", "path": ["humanInputReceipts"], "value": { "u-already-in-history": { "userId": "user-1" } } }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed dup doc");
        sync_rooms(
            &ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_dup))],
        )
        .await;
        let _ = open_and_read_projected_session(&rt, &ws, &sid_dup).await;

        let res_dup: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_dup.0,
                "machineId": "m-p1-5",
                "id": "u-already-in-history",
                "text": "retry me"
            }),
        )
        .await;
        assert!(
            matches!(res_dup, SendTurnResult::Accepted { ref id, .. } if id == "u-already-in-history"),
            "explicit-ID retry already in history should accept cleanly: {res_dup:?}"
        );
        let root_dup = read_doc_root(&doc_dup).await;
        assert!(
            root_dup["mq"].as_array().expect("mq").is_empty(),
            "INV-6 P1-5: retrying explicit ID already in history MUST NOT append duplicate mq item: {root_dup:?}"
        );

        drop(rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// 8. `#591` P1-1 (`INV-7`): Cold encrypted start `e2eeStatus` (pre-attach) ->
//    `attach_workspace` upgrades `NamespaceConfig.remote_id` from `None` to
//    `Some("default")` so `cold_pull_once` / `ReadMode::PullOnce` pulls remote
//    rooms AND `KeyringHoldReceiving` reaches live `session_sync` `Namespace`.
// ===========================================================================

#[test]
fn inv7_r2_p1_1_cold_encrypted_e2ee_status_before_attach_upgrades_remote_id_and_preserves_hold() {
    run_async_test(async {
        let dir = make_temp_dir("inv7-r2-cold-remote");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let rpc = Arc::new(RecordingRpcPort::new());
        let ws = WorkspaceId("ws-inv7-r2-cold".into());
        let sid = SessionId("98000000-0000-4980-8980-000000000081".into());

        let ctx = start_encrypted_runtime_with_store(
            &dir,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc),
            &ws,
            "user-1",
            0xE7,
        )
        .await;
        seed_machine(
            &ctx.ns,
            &ws,
            "m-cold",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;
        seed_session_meta(&ctx.ns, &sid, "m-cold", "loro", "cfg-1").await;
        let _ = session_doc(&ctx.ns, &sid)
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["meta"], "value": { "sessionId": sid.0, "queuePaused": false } },
                    { "op": "set", "path": ["history"], "value": [] },
                    { "op": "set", "path": ["mq"], "value": [] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed doc");
        sync_rooms(
            &ctx.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
        )
        .await;

        // Detach workspace to simulate cold encrypted startup where `workspaces[ws]` is not
        // yet Attached when `e2eeStatus` runs (invoking `load_device_notes` -> caches `remote_id: None`).
        let _ = ctx
            .rt
            .execute(ClientCommand::Workspace {
                action: "detach".to_string(),
                workspace_id: Some(ws.clone()),
                payload: json!({}),
            })
            .await
            .expect("detach workspace");

        let _status = ctx
            .rt
            .runtime_call(Some(&ws), "e2eeStatus", json!({ "workspaceId": ws.0 }))
            .await
            .expect("pre-attach e2eeStatus");

        // Now attach online: MUST upgrade `NamespaceConfig.remote_id` from `None` to `Some("default")`
        // and bind `catalog_sync` + `session_sync` to the upgraded authoritative `Namespace`.
        attach_workspace(&ctx.rt, &ws).await;
        assert_eq!(
            ctx.rt.effective_remote_id_for(&ws).as_deref(),
            Some("default")
        );
        let _ = open_and_read_projected_session(&ctx.rt, &ws, &sid).await;

        // Verify `KeyringHoldReceiving` reaches the live `session_sync` `Namespace`
        // (not orphaned by the `None -> Some("default")` upgrade!).
        ctx.client
            .raw_call(ClientRequest::KeyringHoldReceiving {
                namespace: ws.0.clone(),
                writer: None,
            })
            .await
            .expect("KeyringHoldReceiving");

        let halted_send: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "machineId": "m-cold",
                "text": "must observe KeyringHoldReceiving after cold remote_id upgrade"
            }),
        )
        .await;
        assert!(
            matches!(
                halted_send,
                SendTurnResult::NotSent { ref reason, .. }
                    | SendTurnResult::Unknown { reason: Some(ref reason), .. }
                    if reason == "e2ee_upgrade_required"
            ),
            "INV-7 P1-1: live session_sync Namespace MUST observe KeyringHoldReceiving after cold e2eeStatus -> attach upgrade, got {halted_send:?}"
        );

        drop(ctx.rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// 9. `#592` P1-1 + P1-3 (`INV-6`): Empty `createSession` (no `initial_turn_id`)
//    confirms `[doc]` before `:meta`, AND `createSession` with `initial_turn_id`
//    marks `rpc_delivered` AFTER `open_session` so projected `delivered == true`.
// ===========================================================================

#[test]
fn inv6_r2_p1_1_and_p1_3_create_session_empty_doc_before_meta_and_initial_turn_rpc_delivered() {
    run_async_test(async {
        let dir = make_temp_dir("inv6-r2-create-p13");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-inv6-r2-p13".into());
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_eng, client, rt, e2ee) = start_plaintext_runtime_as_user(
            &dir,
            Arc::clone(&cloud),
            [0x61; 32],
            Arc::clone(&rpc),
            "user-1",
        )
        .await;
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns, &ws, "m-p13", json!({ "sessionHistory": 5 }), "cfg-1").await;
        sync_rooms(&ns, vec![RoomKey::meta()]).await;

        // (a) P1-1: Empty `createSession` (no `text`/`prompt`) under `[doc]` HTTP 503 MUST
        //     withhold `:meta` and return `CreateSessionResult::Unknown { session: Some(..) }`.
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3As%3A", Some(SimFault::Retryable))
            .await;
        let empty_res: CreateSessionResult = call_rpc(
            &rt,
            &ws,
            "createSession",
            json!({
                "machineId": "m-p13",
                "agentConfigId": "cfg-1",
                "title": "Empty Session 503"
            }),
        )
        .await;
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3As%3A", None)
            .await;
        let empty_sid = match empty_res {
            CreateSessionResult::Unknown { session: Some(s) } => SessionId(s.id),
            other => {
                panic!("Track B P1-1: empty createSession 503 must return Unknown, got {other:?}")
            }
        };
        assert!(
            load_session_meta_fields(&ns, &empty_sid).await.is_none(),
            "Track B P1-1: empty createSession MUST withhold :meta when [doc] upload fails"
        );

        // (b) P1-3: Healthy `createSession` WITH `text` where `session/dispatch-turn` returns
        //     `accepted: true` MUST record `mark_rpc_delivered` AFTER `open_session` so the
        //     projected session snapshot immediately reports `delivered == true`!
        let _ = rpc.take_calls();
        let mut rx = rt.subscribe_events().await.expect("subscribe");
        let created_res: CreateSessionResult = call_rpc(
            &rt,
            &ws,
            "createSession",
            json!({
                "machineId": "m-p13",
                "agentConfigId": "cfg-1",
                "preferRoost": true,
                "title": "Initial Turn Delivered",
                "text": "hello initial prompt"
            }),
        )
        .await;
        let created_sid = match created_res {
            CreateSessionResult::Created { session } => SessionId(session.id),
            other => panic!("healthy createSession must return Created, got {other:?}"),
        };
        let mut saw_delivered = false;
        let mut last_snap: Option<Value> = None;
        while let Ok(ev) = rx.try_recv() {
            if let lody_client::ClientEventKind::Runtime { event_json } = ev.kind {
                let parsed: Value = serde_json::from_str(&event_json).expect("ev json");
                if parsed["method"] == "session"
                    && parsed["payload"]["sessionId"].as_str() == Some(created_sid.0.as_str())
                    && let Some(s) = parsed["payload"]["session"].as_str()
                {
                    let snap: Value = serde_json::from_str(s).expect("session snap");
                    if snap["entries"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|e| e["role"] == "user" && e["delivered"] == json!(true))
                    {
                        saw_delivered = true;
                    }
                    last_snap = Some(snap);
                }
            }
        }
        assert!(
            saw_delivered,
            "Track B P1-3: createSession with accepted dispatch-turn MUST mark_rpc_delivered AFTER open_session so delivered==true is projected, last_snap={last_snap:?}, rpcs={:?}",
            rpc.take_calls()
        );

        drop(rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// 10. `#592` P1-2 (`INV-6`): `manageMessageQueue(save)` confirms `[doc]` BEFORE
//     mutating `:meta`, AND `messageQueueUpdatedAt` is strictly monotonic
//     (`max(now_ms, prev + 1)`) under clock skew / same-ms updates.
// ===========================================================================

#[test]
fn inv6_r2_p1_2_manage_mq_save_doc_before_meta_and_strictly_monotonic_updated_at() {
    run_async_test(async {
        let dir = make_temp_dir("inv6-r2-mq-p12");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-inv6-r2-p12".into());
        let sid = SessionId("98000000-0000-4980-8980-000000000092".into());
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_eng, client, rt, e2ee) = start_plaintext_runtime_as_user(
            &dir,
            Arc::clone(&cloud),
            [0x62; 32],
            Arc::clone(&rpc),
            "user-1",
        )
        .await;
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns, &ws, "m-p12", json!({ "sessionHistory": 1 }), "cfg-1").await;
        seed_session_meta(&ns, &sid, "m-p12", "loro", "cfg-1").await;

        let doc_id = session_doc_id(&sid);
        // Seed `:meta.messageQueueUpdatedAt` FAR AHEAD of local `VirtualClock` (`1_760_000_000_000`)
        // to simulate clock skew + `messageQueueCheckedAt == messageQueueUpdatedAt`!
        let skewed_ts: u64 = 1_800_000_000_000;
        ns.meta()
            .batch(
                vec![
                    set_doc_meta_field(
                        &doc_id,
                        "messageQueueUpdatedAt",
                        wire_val(&json!(skewed_ts)),
                    ),
                    set_doc_meta_field(
                        &doc_id,
                        "messageQueueCheckedAt",
                        wire_val(&json!(skewed_ts)),
                    ),
                ],
                None,
            )
            .await
            .expect("seed skewed meta timestamps");
        let _ = session_doc(&ns, &sid)
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["meta"], "value": { "sessionId": sid.0, "queuePaused": false } },
                    { "op": "set", "path": ["history"], "value": [] },
                    { "op": "set", "path": ["mq"], "value": [{
                        "userTurnId": "u-mq-edit-1",
                        "operationId": "queue:u-mq-edit-1",
                        "userId": "user-1",
                        "task": "before edit",
                        "acpSessionConfig": { "prompt": "before edit" }
                    }] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed mq doc");
        sync_rooms(&ns, vec![RoomKey::meta(), RoomKey::doc(doc_id.clone())]).await;
        let _ = open_and_read_projected_session(&rt, &ws, &sid).await;

        // (a) Fault `[doc]` with HTTP 503 -> `manageMessageQueue(save)` MUST return `Unknown`
        //     and MUST NOT bump `:meta.messageQueueUpdatedAt`!
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3As%3A", Some(SimFault::Retryable))
            .await;
        let save_fail: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({
                "sessionId": sid.0,
                "machineId": "m-p12",
                "userId": "user-1",
                "action": "save",
                "itemId": "u-mq-edit-1",
                "text": "edited during 503"
            }),
        )
        .await;
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3As%3A", None)
            .await;
        assert_eq!(
            save_fail.state,
            ManageMessageQueueResultState::Unknown,
            "Track B P1-2: manageMessageQueue(save) [doc] 503 must return Unknown, got {save_fail:?}"
        );
        let meta_after_503 = load_session_meta_fields(&ns, &sid).await.expect("meta");
        assert_eq!(
            meta_after_503.get("messageQueueUpdatedAt"),
            Some(&json!(skewed_ts)),
            "Track B P1-2: manageMessageQueue(save) MUST withhold :meta mutation when [doc] fails"
        );

        // (b) Healthy `manageMessageQueue(save)` under clock skew (`now_ms < skewed_ts`) MUST
        //     strictly increment `:meta.messageQueueUpdatedAt` to `skewed_ts + 1`!
        let save_ok: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({
                "sessionId": sid.0,
                "machineId": "m-p12",
                "userId": "user-1",
                "action": "save",
                "itemId": "u-mq-edit-1",
                "text": "edited cleanly"
            }),
        )
        .await;
        assert_eq!(save_ok.state, ManageMessageQueueResultState::Ok);
        let meta_after_ok = load_session_meta_fields(&ns, &sid).await.expect("meta ok");
        assert_eq!(
            meta_after_ok.get("messageQueueUpdatedAt"),
            Some(&json!(skewed_ts + 1)),
            "Track B P1-2: messageQueueUpdatedAt MUST be strictly monotonic (prev + 1) under clock skew"
        );

        // (c) Queued `sendTurn` via `publish_send_meta_cas` also strictly increments to `skewed_ts + 2`!
        let q_res: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "machineId": "m-p12",
                "id": "u-mq-queued-2",
                "queue": true,
                "text": "second queued item"
            }),
        )
        .await;
        assert!(matches!(q_res, SendTurnResult::Queued { .. }));
        let meta_after_q = load_session_meta_fields(&ns, &sid).await.expect("meta q");
        assert_eq!(
            meta_after_q.get("messageQueueUpdatedAt"),
            Some(&json!(skewed_ts + 2)),
            "Track B P1-2: publish_send_meta_cas MUST strictly increment messageQueueUpdatedAt to prev + 1"
        );

        drop(rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// 11. `#592` P1-5b + P1-6 (`INV-6`):
//     (a) Roost `sendTurn` reloads fresh remote `:meta` pulled by
//         `assert_roost_write_allowed` (catching remote `isArchived` / `initializing`).
//     (b) Loro `sendTurn` duplicate-ID replay of an already-settled `history` turn
//         NEVER rewinds `:meta.latestUserMsgId` and NEVER re-fires `dispatch-turn`.
// ===========================================================================

#[test]
fn inv6_r2_p1_5_and_p1_6_roost_reloads_pulled_meta_and_loro_history_replay_no_rewind() {
    run_async_test(async {
        let dir = make_temp_dir("inv6-r2-p15-p16");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-inv6-r2-p1516".into());
        let sid_roost_arch = SessionId("98000000-0000-4980-8980-000000000151".into());
        let sid_roost_init = SessionId("98000000-0000-4980-8980-000000000152".into());
        let sid_loro_replay = SessionId("98000000-0000-4980-8980-000000000161".into());
        let rpc_a = Arc::new(RecordingRpcPort::new());
        let rpc_b = Arc::new(RecordingRpcPort::new());

        let dir_a = dir.join("peer-a");
        let dir_b = dir.join("peer-b");
        std::fs::create_dir_all(&dir_a).expect("mkdir a");
        std::fs::create_dir_all(&dir_b).expect("mkdir b");

        let (_eng_a, client_a, rt_a, e2ee_a) = start_plaintext_runtime_as_user(
            &dir_a,
            Arc::clone(&cloud),
            [0x71; 32],
            Arc::clone(&rpc_a),
            "user-1",
        )
        .await;
        e2ee_a.set_plaintext(&ws);
        attach_workspace(&rt_a, &ws).await;
        let ns_a = client_a.namespace(&ws.0, NamespaceConfig::default());

        let (_eng_b, client_b, rt_b, e2ee_b) = start_plaintext_runtime_as_user(
            &dir_b,
            Arc::clone(&cloud),
            [0x72; 32],
            Arc::clone(&rpc_b),
            "user-2",
        )
        .await;
        e2ee_b.set_plaintext(&ws);
        attach_workspace(&rt_b, &ws).await;
        let ns_b = client_b.namespace(&ws.0, NamespaceConfig::default());

        seed_machine(
            &ns_a,
            &ws,
            "m-p1516",
            json!({ "sessionHistory": 5 }),
            "cfg-1",
        )
        .await;
        seed_session_meta(&ns_a, &sid_roost_arch, "m-p1516", "roost", "cfg-1").await;
        seed_session_meta(&ns_a, &sid_roost_init, "m-p1516", "roost", "cfg-1").await;
        seed_session_meta(&ns_a, &sid_loro_replay, "m-p1516", "loro", "cfg-1").await;
        for sid in [&sid_roost_arch, &sid_roost_init] {
            let _ = session_doc(&ns_a, sid)
                .apply_patch(
                    wire_patch(json!([
                        { "op": "set", "path": ["meta"], "value": { "sessionId": sid.0, "queuePaused": false } },
                        { "op": "set", "path": ["history"], "value": [] },
                        { "op": "set", "path": ["mq"], "value": [] }
                    ]))
                    .0,
                    None,
                )
                .await
                .expect("seed roost doc");
        }
        sync_rooms(
            &ns_a,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_roost_arch)),
                RoomKey::doc(session_doc_id(&sid_roost_init)),
            ],
        )
        .await;

        // Peer B pulls `:meta`, archives `sid_roost_arch`, sets `status = initializing` on
        // `sid_roost_init`, and pushes `:meta` to `SimStreamsCloud` WITHOUT Peer A pulling yet!
        sync_rooms(&ns_b, vec![RoomKey::meta()]).await;
        ns_b.meta()
            .batch(
                vec![
                    set_doc_meta_field(
                        session_doc_id(&sid_roost_arch),
                        "isArchived",
                        wire_val(&json!(true)),
                    ),
                    FlockOp::Put {
                        key: flock_key(&["m", &session_doc_id(&sid_roost_init), "status"]),
                        value: wire_val(&json!({ "type": "initializing", "stage": "acp" })),
                    },
                ],
                None,
            )
            .await
            .expect("peer B mutates remote meta");
        sync_rooms(&ns_b, vec![RoomKey::meta()]).await;

        // (a1) Peer A has STALE local `:meta` (unarchived), calls `sendTurn` on `sid_roost_arch`:
        //      `assert_roost_write_allowed` pulls fresh `:meta` and `handle_send_turn` reloads it,
        //      rejecting with `session_archived`!
        let arch_err = rt_a
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_roost_arch.0,
                    "machineId": "m-p1516",
                    "text": "must fail archived after meta pull"
                }),
            )
            .await
            .expect_err("Track B P1-5b: archived remote session must fail with Conflict");
        assert!(
            arch_err.message.contains("session_archived"),
            "expected session_archived, got {arch_err:?}"
        );

        // (a2) Peer A has STALE local `:meta` (`idle`), calls `sendTurn` on `sid_roost_init`
        //      (remote `status = initializing`): MUST reload pulled `:meta` and queue!
        let init_res: SendTurnResult = call_rpc(
            &rt_a,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_roost_init.0,
                "machineId": "m-p1516",
                "id": "u-roost-init-q",
                "text": "must queue while initializing"
            }),
        )
        .await;
        assert!(
            matches!(init_res, SendTurnResult::Queued { ref id } if id == "u-roost-init-q"),
            "Track B P1-5: Roost sendTurn on remotely-initializing session MUST queue, got {init_res:?}"
        );

        // (b) P1-6: Loro session has completed `u1` and `u2` in `history`
        //     (`meta.latestUserMsgId = "u2"`, `meta.lastHandledUserMsgId = "u2"`, `mq = []`).
        //     Retrying `sendTurn(id = "u1")` MUST NOT rewind `:meta.latestUserMsgId` to `"u1"`
        //     and MUST NOT re-fire `session/dispatch-turn`!
        let replay_doc_id = session_doc_id(&sid_loro_replay);
        ns_a.meta()
            .batch(
                vec![
                    set_doc_meta_field(&replay_doc_id, "latestUserMsgId", wire_val(&json!("u2"))),
                    set_doc_meta_field(
                        &replay_doc_id,
                        "lastHandledUserMsgId",
                        wire_val(&json!("u2")),
                    ),
                ],
                None,
            )
            .await
            .expect("seed loro replay meta");
        let replay_doc = session_doc(&ns_a, &sid_loro_replay);
        let _ = replay_doc
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["meta"], "value": { "sessionId": sid_loro_replay.0, "queuePaused": false } },
                    { "op": "set", "path": ["history"], "value": [
                        { "id": "u1", "role": "user", "status": "handled", "items": [{ "type": "text", "text": "first" }] },
                        { "id": "a1", "role": "assistant", "finished": true, "items": [{ "type": "text", "text": "reply 1" }] },
                        { "id": "u2", "role": "user", "status": "handled", "items": [{ "type": "text", "text": "second" }] }
                    ] },
                    { "op": "set", "path": ["mq"], "value": [] },
                    { "op": "set", "path": ["humanInputReceipts"], "value": {
                        "u1": { "userId": "user-1" },
                        "u2": { "userId": "user-1" }
                    } }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed loro replay doc");
        sync_rooms(
            &ns_a,
            vec![RoomKey::meta(), RoomKey::doc(replay_doc_id.clone())],
        )
        .await;
        let _ = open_and_read_projected_session(&rt_a, &ws, &sid_loro_replay).await;

        let _ = rpc_a.take_calls();
        let replay_res: SendTurnResult = call_rpc(
            &rt_a,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_loro_replay.0,
                "machineId": "m-p1516",
                "id": "u1",
                "text": "first"
            }),
        )
        .await;
        assert!(
            matches!(
                replay_res,
                SendTurnResult::Accepted {
                    ref id,
                    rpc_accepted: Some(false)
                } if id == "u1"
            ),
            "Track B P1-6: duplicate replay of settled history turn u1 must return Accepted(rpc_accepted=Some(false)), got {replay_res:?}"
        );
        let replay_meta_after = load_session_meta_fields(&ns_a, &sid_loro_replay)
            .await
            .expect("replay meta");
        assert_eq!(
            replay_meta_after.get("latestUserMsgId"),
            Some(&json!("u2")),
            "Track B P1-6: replaying settled history turn u1 MUST NOT rewind :meta.latestUserMsgId from u2 to u1"
        );
        let replay_doc_after = read_doc_root(&replay_doc).await;
        assert!(
            replay_doc_after["mq"].as_array().expect("mq").is_empty(),
            "Track B P1-6: replaying u1 must append 0 mq rows"
        );
        let replay_rpcs = rpc_a.take_calls();
        assert!(
            !replay_rpcs
                .iter()
                .any(|c| c.method == "session/dispatch-turn"),
            "Track B P1-6: replaying settled history turn u1 MUST NOT re-fire session/dispatch-turn: {replay_rpcs:?}"
        );

        drop(rt_a.stop().await);
        drop(rt_b.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// 12. `#599` P1-4: `load_device_notes` ensures `{ws}:dn` locally FIRST and
//     calls `ns.sync_rooms(..., pull_only = true)` so fresh paired devices
//     cold-pull remote notes AND pure reads (`e2eeStatus`/`list_devices`)
//     NEVER push rooms.
// ===========================================================================

#[test]
fn r3_a_p1_4_load_device_notes_fresh_device_cold_pulls_and_never_pushes_on_read() {
    run_async_test(async {
        let dir = make_temp_dir("r3-a-p1-4-dn");
        let dir_a = dir.join("dev-a");
        let dir_b = dir.join("dev-b");
        std::fs::create_dir_all(&dir_a).expect("mkdir a");
        std::fs::create_dir_all(&dir_b).expect("mkdir b");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let ws = WorkspaceId("ws-r3-p1-4-dn".into());

        let ctx_a = start_encrypted_runtime_with_store(
            &dir_a,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::new(RecordingRpcPort::new()),
            &ws,
            "user-1",
            0xA4,
        )
        .await;

        let ctx_b = pair_encrypted_peer_runtime(
            &dir_b,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::new(RecordingRpcPort::new()),
            &ws,
            &ctx_a.e2ee,
            "user-1",
            0xA4,
        )
        .await;

        // Device A writes a device note for Device B's real device ID and pushes `{ws}:dn` to cloud.
        let status_b_before = ctx_b
            .rt
            .runtime_call(Some(&ws), "e2eeStatus", json!({ "workspaceId": ws.0 }))
            .await
            .expect("status B");
        let dev_b_id = status_b_before["deviceId"]
            .as_str()
            .expect("deviceId")
            .to_string();
        let written = ctx_a
            .e2ee
            .write_device_note_typed(&ws, &dev_b_id, "Approver MacBook Label", Some("approver"))
            .await
            .expect("write device note on A");
        assert!(written, "device note must write on A");
        let dn_room = RoomKey::flock(format!("{}:dn", ws.0));
        sync_rooms(&ctx_a.ns, vec![dn_room.clone()]).await;

        // Brand-new Device C joins the exact same workspace with empty SQLite (has NEVER opened `{ws}:dn`).
        let dir_c = dir.join("dev-c");
        std::fs::create_dir_all(&dir_c).expect("mkdir c");
        let ctx_c = pair_encrypted_peer_runtime(
            &dir_c,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::new(RecordingRpcPort::new()),
            &ws,
            &ctx_a.e2ee,
            "user-1",
            0xA4,
        )
        .await;

        // Fault ALL remote `AppendBatch` pushes with HTTP 403 (`Forbidden`) and clear request log
        // BEFORE `list_devices` on fresh Device C: `load_device_notes` MUST register `{ws}:dn`
        // locally, cold-pull it with `pull_only = true`, and emit ZERO push requests.
        cloud.clear_recorded_requests().await;
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "", Some(SimFault::Forbidden))
            .await;

        let list_reply = ctx_c
            .rt
            .execute(ClientCommand::E2ee {
                action: "list_devices".to_string(),
                workspace_id: ws.clone(),
                payload: json!({}),
            })
            .await
            .expect("list_devices on fresh Device C");
        let list_json = serde_json::to_value(&list_reply).expect("encode list reply");
        let list_str = list_json.to_string();
        assert!(
            list_str.contains("Approver MacBook Label"),
            "Track A P1-4: fresh device cold-pull of {{ws}}:dn MUST read remote device note on first list_devices, got {list_str}"
        );

        let reqs = cloud.recorded_requests().await;
        assert!(
            reqs.iter()
                .any(|(op, url)| (op == "bootstrap" || op == "read_chunk") && url.contains("%3Adn")),
            "Track A P1-4: fresh device list_devices MUST cold-pull {{ws}}:dn, got {reqs:?}"
        );
        assert!(
            !reqs
                .iter()
                .any(|(op, url)| (op == "append_batch" || op == "put_snapshot")
                    && url.contains("%3Adn")),
            "Track A P1-4: pure list_devices read MUST pass pull_only=true and NEVER push {{ws}}:dn, got {reqs:?}"
        );
        cloud.set_sticky_fault(SimOp::AppendBatch, "", None).await;

        drop(ctx_a.rt.stop().await);
        drop(ctx_b.rt.stop().await);
        drop(ctx_c.rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// 13. `#599` P1-5: Roost non-interrupt `controlTurn(action="steer")` on the
//     last paused `mq` draft atomically clears `meta.queuePaused = false` so
//     subsequent `sendTurn`s are NOT wedged into `mq`.
// ===========================================================================

#[test]
fn r3_a_p1_5_roost_non_interrupt_steer_last_paused_draft_clears_queue_paused_and_unwedges_session()
{
    run_async_test(async {
        let dir = make_temp_dir("r3-a-p1-5-unwedge");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-r3-p1-5".into());
        let sid = SessionId("99000000-0000-4990-8990-000000000015".into());
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_eng, client, rt, e2ee) = start_plaintext_runtime_as_user(
            &dir,
            Arc::clone(&cloud),
            [0x51; 32],
            Arc::clone(&rpc),
            "user-1",
        )
        .await;
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = rt
            .reuse_or_open_namespace_sync(&ws, rt.effective_remote_id_for(&ws))
            .expect("ns");
        let _ = &client;
        seed_machine(&ns, &ws, "m-p1-5", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_session_meta(&ns, &sid, "m-p1-5", "roost", "cfg-1").await;

        let roost = ns.roost(session_roost_id(&ws, &sid));
        let (asst_tid, daemon_owner, _) = seal_roost_turn(
            &roost,
            [0x52; 32],
            "message",
            "asst-running",
            "primary",
            json!({
                "id": "asst-running", "role": "assistant", "status": "processing",
                "finished": false, "timestamp": "2026-12-20T00:00:00.000Z", "items": []
            }),
            Vec::new(),
        )
        .await;
        let doc = seed_session_doc_mq(
            &ns,
            &sid,
            true,
            json!([{
                "userTurnId": "d1-paused", "operationId": "queue:d1-paused",
                "userId": "user-1", "paused": true, "task": "paused draft after stop",
                "timestamp": "2026-12-20T00:00:01.000Z",
                "acpSessionConfig": { "prompt": "paused draft after stop" }
            }]),
        )
        .await;
        sync_rooms(
            &ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid)),
            ],
        )
        .await;
        let _ = open_and_read_projected_session(&rt, &ws, &sid).await;

        let steer_res: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0, "machineId": "m-p1-5", "action": "steer",
                "turnId": "asst-running", "messageId": "d1-paused", "interrupt": false
            }),
        )
        .await;
        assert_eq!(steer_res, ControlTurnResult::Applied);

        let doc_after_steer = read_doc_root(&doc).await;
        assert!(doc_after_steer["mq"].as_array().expect("mq").is_empty());
        assert_eq!(
            doc_after_steer["meta"]["queuePaused"],
            json!(false),
            "Track A P1-5: non-interrupt Roost steer of last paused draft MUST clear meta.queuePaused=false"
        );

        // Settle active assistant & steered turn, then verify next sendTurn goes directly to Roost.
        seal_roost_turn_status(
            &roost,
            [0x52; 32],
            &daemon_owner,
            "asst-running",
            &asst_tid,
            "handled",
            Some(true),
        )
        .await;
        let steer_tid = find_roost_turn_id(
            &read_all_roost_turns(&roost).await,
            "queue-resend:d1-paused",
        );
        seal_roost_turn_status(
            &roost,
            [0x52; 32],
            &daemon_owner,
            "queue-resend:d1-paused",
            &steer_tid,
            "handled",
            None,
        )
        .await;
        sync_roost(&ns, &ws, &sid).await;
        let _ = open_and_read_projected_session(&rt, &ws, &sid).await;

        let next_send: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid.0, "machineId": "m-p1-5",
                "id": "u-after-unwedge", "text": "direct after unwedge"
            }),
        )
        .await;
        assert!(
            matches!(next_send, SendTurnResult::Accepted { ref id, .. } if id == "u-after-unwedge"),
            "Track A P1-5: idle Roost session after steering last paused draft must accept direct sendTurn, got {next_send:?}"
        );

        drop(rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// 14. `#598` P1-2: Roost `sendTurn` duplicate-ID replay symmetry with Loro
//     (`INV-6`) across same-device 403, cross-device (encrypted), queued
//     replay, and active-confirmed replay.
// ===========================================================================

#[test]
fn r3_b_p1_2_roost_send_turn_duplicate_replay_same_device_cross_device_and_queued_symmetry() {
    run_async_test(async {
        let dir = make_temp_dir("r3-b-p1-2-replay");
        let (dir_a, dir_b) = (dir.join("dev-a"), dir.join("dev-b"));
        std::fs::create_dir_all(&dir_a).expect("mkdir a");
        std::fs::create_dir_all(&dir_b).expect("mkdir b");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let (rpc_a, rpc_b) = (
            Arc::new(RecordingRpcPort::new()),
            Arc::new(RecordingRpcPort::new()),
        );
        let ws = WorkspaceId("ws-r3-p1-2-enc".into());
        let sid = SessionId("99000000-0000-4990-8990-000000000021".into());

        let ctx_a = start_encrypted_runtime_with_store(
            &dir_a,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc_a),
            &ws,
            "user-1",
            0xB2,
        )
        .await;
        let ctx_b = pair_encrypted_peer_runtime(
            &dir_b,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc_b),
            &ws,
            &ctx_a.e2ee,
            "user-1",
            0xB2,
        )
        .await;

        seed_machine(
            &ctx_a.ns,
            &ws,
            "m-p1-2",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;
        seed_session_meta(&ctx_a.ns, &sid, "m-p1-2", "roost", "cfg-1").await;
        let doc_a = seed_session_doc_mq(&ctx_a.ns, &sid, false, json!([])).await;
        sync_rooms(
            &ctx_a.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
        )
        .await;
        let _ = open_and_read_projected_session(&ctx_a.rt, &ws, &sid).await;

        // Device A sends `u1` (handled + reply `a1`) and `u2` (handled, `:meta.latestUserMsgId = "u2"`).
        let r1: SendTurnResult = call_rpc(
            &ctx_a.rt, &ws, "sendTurn",
            json!({ "sessionId": sid.0, "machineId": "m-p1-2", "id": "u1", "text": "first encrypted turn" }),
        ).await;
        assert!(matches!(r1, SendTurnResult::Accepted { ref id, .. } if id == "u1"));
        let roost_a = ctx_a.ns.roost(session_roost_id(&ws, &sid));
        let u1_tid = find_roost_turn_id(&read_all_roost_turns(&roost_a).await, "u1");
        let (_, daemon_owner, _) = seal_roost_turn(
            &roost_a, [0x61; 32], "message", "a1", "primary",
            json!({ "id": "a1", "role": "assistant", "userTurnId": "u1", "status": "handled", "finished": true, "timestamp": "2026-12-20T00:00:02.000Z", "items": [{ "type": "text", "text": "reply 1" }] }),
            Vec::new(),
        ).await;
        seal_roost_turn_status(
            &roost_a,
            [0x61; 32],
            &daemon_owner,
            "u1",
            &u1_tid,
            "handled",
            None,
        )
        .await;
        ctx_a
            .ns
            .meta()
            .batch(
                vec![set_doc_meta_field(
                    session_doc_id(&sid),
                    "lastHandledUserMsgId",
                    wire_val(&json!("u1")),
                )],
                None,
            )
            .await
            .expect("u1 handled");
        sync_rooms(
            &ctx_a.ns,
            vec![
                RoomKey::meta(),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid)),
            ],
        )
        .await;
        let _ = open_and_read_projected_session(&ctx_a.rt, &ws, &sid).await;

        let r2: SendTurnResult = call_rpc(
            &ctx_a.rt, &ws, "sendTurn",
            json!({ "sessionId": sid.0, "machineId": "m-p1-2", "id": "u2", "text": "second encrypted turn" }),
        ).await;
        assert!(matches!(r2, SendTurnResult::Accepted { ref id, .. } if id == "u2"));
        let u2_tid = find_roost_turn_id(&read_all_roost_turns(&roost_a).await, "u2");
        seal_roost_turn_status(
            &roost_a,
            [0x61; 32],
            &daemon_owner,
            "u2",
            &u2_tid,
            "handled",
            None,
        )
        .await;
        ctx_a
            .ns
            .meta()
            .batch(
                vec![set_doc_meta_field(
                    session_doc_id(&sid),
                    "lastHandledUserMsgId",
                    wire_val(&json!("u2")),
                )],
                None,
            )
            .await
            .expect("u2 handled");
        sync_rooms(
            &ctx_a.ns,
            vec![
                RoomKey::meta(),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid)),
            ],
        )
        .await;
        let _ = open_and_read_projected_session(&ctx_a.rt, &ws, &sid).await;
        let _ = open_and_read_projected_session(&ctx_b.rt, &ws, &sid).await;

        let turns_before = read_all_roost_turns(&roost_a).await.len();
        let meta_before = load_session_meta_fields(&ctx_a.ns, &sid)
            .await
            .expect("meta before");
        let mq_updated_before = meta_before.get("messageQueueUpdatedAt").cloned();

        // (a) Same-device replay of settled `u1` under Roost 403 fault -> short-circuits cleanly!
        let _ = rpc_a.take_calls();
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", Some(SimFault::Forbidden))
            .await;
        let same_replay: SendTurnResult = call_rpc(
            &ctx_a.rt, &ws, "sendTurn",
            json!({ "sessionId": sid.0, "machineId": "m-p1-2", "id": "u1", "text": "first encrypted turn" }),
        ).await;
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", None)
            .await;
        assert_eq!(
            same_replay,
            SendTurnResult::Accepted {
                id: "u1".to_string(),
                rpc_accepted: Some(false)
            }
        );
        assert!(
            scan_supp_table(&roost_a).await.0.is_empty(),
            "settled replay MUST NOT suppress u1"
        );
        assert!(
            !rpc_a
                .take_calls()
                .iter()
                .any(|c| c.method == "session/dispatch-turn")
        );
        let meta_after_a = load_session_meta_fields(&ctx_a.ns, &sid)
            .await
            .expect("meta after a");
        assert_eq!(meta_after_a.get("latestUserMsgId"), Some(&json!("u2")));
        assert_eq!(
            meta_after_a.get("messageQueueUpdatedAt"),
            mq_updated_before.as_ref()
        );

        // (b) Queued replay (`queue: true`) of settled `u1` -> short-circuits with 0 `mq` rows!
        let queued_replay: SendTurnResult = call_rpc(
            &ctx_a.rt, &ws, "sendTurn",
            json!({ "sessionId": sid.0, "machineId": "m-p1-2", "id": "u1", "queue": true, "text": "first encrypted turn" }),
        ).await;
        assert_eq!(
            queued_replay,
            SendTurnResult::Accepted {
                id: "u1".to_string(),
                rpc_accepted: Some(false)
            }
        );
        assert!(
            read_doc_root(&doc_a).await["mq"]
                .as_array()
                .expect("mq")
                .is_empty()
        );

        // (c) Cross-device replay of `u1` on Device B -> 0 duplicate turns, 0 `:meta` rewind, 0 dispatch!
        let _ = rpc_b.take_calls();
        let cross_replay: SendTurnResult = call_rpc(
            &ctx_b.rt, &ws, "sendTurn",
            json!({ "sessionId": sid.0, "machineId": "m-p1-2", "id": "u1", "text": "cross device replay" }),
        ).await;
        assert_eq!(
            cross_replay,
            SendTurnResult::Accepted {
                id: "u1".to_string(),
                rpc_accepted: Some(false)
            }
        );
        let roost_b = ctx_b.ns.roost(session_roost_id(&ws, &sid));
        assert_eq!(read_all_roost_turns(&roost_b).await.len(), turns_before);
        assert_eq!(
            load_session_meta_fields(&ctx_b.ns, &sid)
                .await
                .expect("meta b")
                .get("latestUserMsgId"),
            Some(&json!("u2"))
        );
        assert!(
            !rpc_b
                .take_calls()
                .iter()
                .any(|c| c.method == "session/dispatch-turn")
        );

        // (d) Active confirmed `pending` turn `u3-active` replayed during 403 -> NEVER suppressed!
        let r3: SendTurnResult = call_rpc(
            &ctx_a.rt, &ws, "sendTurn",
            json!({ "sessionId": sid.0, "machineId": "m-p1-2", "id": "u3-active", "text": "active pending" }),
        ).await;
        assert!(matches!(r3, SendTurnResult::Accepted { ref id, .. } if id == "u3-active"));
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", Some(SimFault::Forbidden))
            .await;
        let _active_replay: SendTurnResult = call_rpc(
            &ctx_a.rt, &ws, "sendTurn",
            json!({ "sessionId": sid.0, "machineId": "m-p1-2", "id": "u3-active", "text": "active pending" }),
        ).await;
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", None)
            .await;
        assert!(
            scan_supp_table(&roost_a).await.0.is_empty(),
            "confirmed active replay must not insert into lody_mc_supp_v1"
        );
        let projected_str = open_and_read_projected_session(&ctx_a.rt, &ws, &sid)
            .await
            .to_string();
        assert!(projected_str.contains("u1") && projected_str.contains("u3-active"));

        drop(ctx_a.rt.stop().await);
        drop(ctx_b.rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// 15. `#598` P1-3: `handle_manage_message_queue` AND `handle_send_turn` reload
//     fresh `:meta` after `assert_roost_write_allowed` pulls remote `:meta`,
//     re-check Roost capabilities on `machineId` change, and reject `isArchived`.
// ===========================================================================

#[test]
fn r3_b_p1_3_manage_mq_and_send_turn_reload_pulled_meta_recheck_machine_and_reject_archived() {
    run_async_test(async {
        let dir = make_temp_dir("r3-b-p1-3-meta-reload");
        let (dir_a, dir_b, dir_c, dir_d) =
            (dir.join("a"), dir.join("b"), dir.join("c"), dir.join("d"));
        for d in [&dir_a, &dir_b, &dir_c, &dir_d] {
            std::fs::create_dir_all(d).expect("mkdir");
        }
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let rpc_a = Arc::new(RecordingRpcPort::new());
        let ws = WorkspaceId("ws-r3-p1-3-mq".into());
        let sid_arch = SessionId("99000000-0000-4990-8990-000000000031".into());
        let sid_xfer_ok = SessionId("99000000-0000-4990-8990-000000000032".into());
        let sid_leg_mq = SessionId("99000000-0000-4990-8990-000000000034".into());
        let sid_leg_send = SessionId("99000000-0000-4990-8990-000000000035".into());

        let ctx_a = start_encrypted_runtime_with_store(
            &dir_a,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc_a),
            &ws,
            "user-1",
            0xC3,
        )
        .await;
        let ctx_b = pair_encrypted_peer_runtime(
            &dir_b,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::new(RecordingRpcPort::new()),
            &ws,
            &ctx_a.e2ee,
            "user-1",
            0xC3,
        )
        .await;
        let ctx_c = pair_encrypted_peer_runtime(
            &dir_c,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::new(RecordingRpcPort::new()),
            &ws,
            &ctx_a.e2ee,
            "user-1",
            0xC3,
        )
        .await;
        let ctx_d = pair_encrypted_peer_runtime(
            &dir_d,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::new(RecordingRpcPort::new()),
            &ws,
            &ctx_a.e2ee,
            "user-1",
            0xC3,
        )
        .await;

        seed_machine(
            &ctx_a.ns,
            &ws,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;
        seed_machine(
            &ctx_a.ns,
            &ws,
            "m-2",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-2",
        )
        .await;
        seed_machine(
            &ctx_a.ns,
            &ws,
            "m-legacy",
            json!({ "sessionHistory": 1 }),
            "cfg-legacy",
        )
        .await;

        let q_item = json!([{
            "userTurnId": "q-1", "operationId": "queue:q-1", "userId": "user-1",
            "task": "queued roost item", "timestamp": "2026-12-20T00:00:00.000Z",
            "acpSessionConfig": { "prompt": "queued roost item" }
        }]);
        for sid in [&sid_arch, &sid_xfer_ok, &sid_leg_mq, &sid_leg_send] {
            seed_session_meta(&ctx_a.ns, sid, "m-1", "roost", "cfg-1").await;
            let _ = seed_session_doc_mq(
                &ctx_a.ns,
                sid,
                false,
                if sid == &sid_leg_send {
                    json!([])
                } else {
                    q_item.clone()
                },
            )
            .await;
        }
        let all_rooms = vec![
            RoomKey::meta(),
            RoomKey::doc(session_doc_id(&sid_arch)),
            RoomKey::doc(session_doc_id(&sid_xfer_ok)),
            RoomKey::doc(session_doc_id(&sid_leg_mq)),
            RoomKey::doc(session_doc_id(&sid_leg_send)),
        ];
        sync_rooms(&ctx_a.ns, all_rooms.clone()).await;
        // Warm Peers C & D with stale local `machineId = "m-1"` BEFORE Peer B mutates remote `:meta`.
        sync_rooms(
            &ctx_c.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_leg_mq))],
        )
        .await;
        sync_rooms(
            &ctx_d.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_leg_send))],
        )
        .await;

        // Peer B remotely archives `sid_arch`, transfers `sid_xfer_ok -> m-2`, and transfers
        // `sid_leg_mq` & `sid_leg_send -> m-legacy` (without A/C/D pulling yet!).
        sync_rooms(&ctx_b.ns, vec![RoomKey::meta()]).await;
        ctx_b
            .ns
            .meta()
            .batch(
                vec![
                    set_doc_meta_field(
                        session_doc_id(&sid_arch),
                        "isArchived",
                        wire_val(&json!(true)),
                    ),
                    set_doc_meta_field(
                        session_doc_id(&sid_xfer_ok),
                        "machineId",
                        wire_val(&json!("m-2")),
                    ),
                    set_doc_meta_field(
                        session_doc_id(&sid_xfer_ok),
                        "agentConfigId",
                        wire_val(&json!("cfg-2")),
                    ),
                    set_doc_meta_field(
                        session_doc_id(&sid_leg_mq),
                        "machineId",
                        wire_val(&json!("m-legacy")),
                    ),
                    set_doc_meta_field(
                        session_doc_id(&sid_leg_send),
                        "machineId",
                        wire_val(&json!("m-legacy")),
                    ),
                ],
                None,
            )
            .await
            .expect("peer B meta updates");
        sync_rooms(&ctx_b.ns, vec![RoomKey::meta()]).await;

        // (a) Archived session -> `{ state: "rejected", reason: "session_archived" }` with 0 mutations.
        let arch_send: ManageMessageQueueResult = call_rpc(
            &ctx_a.rt, &ws, "manageMessageQueue",
            json!({ "sessionId": sid_arch.0, "machineId": "m-1", "userId": "user-1", "action": "send", "itemId": "q-1" }),
        ).await;
        assert_eq!(arch_send.state, ManageMessageQueueResultState::Rejected);
        assert_eq!(arch_send.reason.as_deref(), Some("session_archived"));
        let arch_rm: ManageMessageQueueResult = call_rpc(
            &ctx_a.rt,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid_arch.0, "action": "remove", "itemId": "q-1" }),
        )
        .await;
        assert_eq!(arch_rm.state, ManageMessageQueueResultState::Rejected);
        assert_eq!(arch_rm.reason.as_deref(), Some("session_archived"));
        assert!(mq_contains(
            &read_doc_root(&session_doc(&ctx_a.ns, &sid_arch)).await,
            "q-1"
        ));

        // (b) Ownership transferred `m-1 -> m-2` (Roost-capable): dispatches to fresh `"m-2"`.
        let _ = rpc_a.take_calls();
        let xfer_send: ManageMessageQueueResult = call_rpc(
            &ctx_a.rt, &ws, "manageMessageQueue",
            json!({ "sessionId": sid_xfer_ok.0, "machineId": "m-1", "userId": "user-1", "action": "send", "itemId": "q-1" }),
        ).await;
        assert_eq!(xfer_send.state, ManageMessageQueueResultState::Ok);
        let calls_ok = rpc_a.take_calls();
        assert!(
            calls_ok
                .iter()
                .any(|c| c.method == "session/dispatch-turn" && c.machine_id == "m-2")
        );
        assert!(
            !calls_ok
                .iter()
                .any(|c| c.method == "session/dispatch-turn" && c.machine_id == "m-1")
        );

        // (c) Ownership transferred `m-1 -> m-legacy` (lacks Roost v5 / e2eeRoostStreams):
        //     BOTH `manageMessageQueue(send)` (Peer C) AND `sendTurn` (Peer D) re-run capability
        //     gate for `"m-legacy"` and reject with `"roost_input_unsupported"`.
        let mq_leg: ManageMessageQueueResult = call_rpc(
            &ctx_c.rt, &ws, "manageMessageQueue",
            json!({ "sessionId": sid_leg_mq.0, "machineId": "m-1", "userId": "user-1", "action": "send", "itemId": "q-1" }),
        ).await;
        assert_eq!(mq_leg.state, ManageMessageQueueResultState::Rejected);
        assert_eq!(mq_leg.reason.as_deref(), Some("roost_input_unsupported"));

        let send_leg: SendTurnResult = call_rpc(
            &ctx_d.rt, &ws, "sendTurn",
            json!({ "sessionId": sid_leg_send.0, "machineId": "m-1", "id": "u-leg-send", "text": "must reject" }),
        ).await;
        assert!(
            matches!(send_leg, SendTurnResult::NotSent { ref reason, .. } if reason == "roost_input_unsupported"),
            "expected roost_input_unsupported, got {send_leg:?}"
        );

        for rt in [&ctx_a.rt, &ctx_b.rt, &ctx_c.rt, &ctx_d.rt] {
            drop(rt.stop().await);
        }
        drop(std::fs::remove_dir_all(&dir));
    });
}
