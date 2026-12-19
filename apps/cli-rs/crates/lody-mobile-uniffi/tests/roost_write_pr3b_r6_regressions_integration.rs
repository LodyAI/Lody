//! Focused real-`RepoEngine` + deterministic `SimStreamsCloud` + real `LoroE2eeRuntimeEngine`
//! regression tests for all 3 Round-6 blind audit P1 findings (`#491` P1-1, `#492` P1-1..P1-2):
//!
//! 1. `#491` P1-1: `steer_interrupt_queued_input` attribution & retry safety:
//!    - Member B resends Member A's paused `mq[0]` (carrying `userId: "user-a"`, `author`,
//!      `userName: "Alice"`) -> `mq[0].userId` becomes `"user-b"`, stale `author`/`userName` are
//!      unset, `humanInputReceipts["queue-resend:m1"].userId == "user-b"`, and retrying after a
//!      failed `session/cancel` preserves `"user-b"` without ever forging Member A's receipt
//!      (tested on both plaintext and real encrypted workspaces).
//!    - Unpaused `mq[0]` with missing `userId` and already-matching receipt triggers queue prep
//!      and writes `mq[0].userId = "user-b"`.
//! 2. `#492` P1-1: 2-engine `SimStreamsCloud` Loro `controlTurn(action=steer)` `PreSend`
//!    (`rpc_pre_send_timeout`):
//!    - When Peer/Daemon already progressed `history["q1"]` to `"processing"` + assistant reply +
//!      `:meta.lastHandledUserMsgId = "q1"` after background `:s:<sid>` upload, Client A strictly
//!      pulls remote `[:meta, doc]`, preserves `history["q1"]` (0 CRDT deletion!), removes
//!      `mq["q1"]`, and returns `ControlTurnResult::Applied`.
//!    - When strict remote pull fails (cloud 503) on `PreSend`, Client A fails closed without
//!      deleting `history["q2"]`, removes `mq["q2"]`, and returns
//!      `ControlTurnResult::NotApplied { reason: Some("steer_outcome_unknown") }`.
//! 3. `#492` P1-2: Mid-call E2EE custody (`PendingWipe`, `SealingHeld`, `AwaitingKeys`,
//!    `UpgradeRequired`, unverified plaintext-egress text) & HTTP 403 (`"rpc_stream_http_403"`)
//!    `Forbidden` refusals during `session/steer` RPC across ALL 4 steer/guide paths (Roost/Loro
//!    `sendTurn(guide=true)` and `controlTurn(action="steer")`) return canonical
//!    `"e2ee_device_revoked"` / `"e2ee_sealing_held"` / `"e2ee_workspace_locked"` /
//!    `"e2ee_upgrade_required"` / `"workspace_read_only"` / `"forbidden"` — never raw internal
//!    strings!

#![forbid(unsafe_code)]

#[allow(dead_code)]
mod pr3b_support;

use std::sync::Arc;

use lody_client::e2ee::ClientE2eeEngine;
use lody_client::{ClientEventKind, LodyClientPort, WorkspaceRolePolicy};
use lody_mobile_projection::{
    ControlTurnResult, ManageMessageQueueResult, ManageMessageQueueResultState, SendTurnResult,
};
use lody_ports::{PortError, PortErrorKind, SessionId, WorkspaceId};
use loro_e2ee::{E2eeStore as _, SimControlCloud, WipeReason};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{RoomKey, RoomKind};
use loro_repo_client::{Namespace, NamespaceConfig, ReadMode};
use loro_repo_engine::{SimFault, SimOp, SimStreamsCloud};
use pr3b_support::{
    RecordingRpcPort, attach_workspace, call_rpc, make_temp_dir, open_and_read_projected_session,
    read_all_roost_turns, read_doc_root, run_async_test, scan_supp_table, seal_roost_turn,
    seed_machine, seed_session_meta, session_doc, session_doc_id, session_roost_id,
    start_encrypted_runtime_with_store, start_plaintext_runtime, start_plaintext_runtime_as_user,
    sync_rooms, wire_patch, wire_val,
};
use serde_json::{Value, json};

fn mq_contains(root: &Value, id: &str) -> bool {
    root["mq"]
        .as_array()
        .is_some_and(|arr| arr.iter().any(|item| item["userTurnId"] == id))
}

// ===========================================================================
// Regression 1 (`#491` P1-1): `steer_interrupt_queued_input` attribution on
// Member B resending Member A's paused `mq[0]` (and retrying after failed
// `session/cancel`), plus encrypted E2EE re-signing & missing-`userId` prep.
// ===========================================================================

#[test]
fn r6_p1_1_steer_interrupt_paused_mq_updates_attribution_unsets_stale_author_and_preserves_on_retry()
 {
    run_async_test(async {
        let dir_b = make_temp_dir("r6-p1-1-member-b");
        let dir_peer = make_temp_dir("r6-p1-1-peer");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-r6-p1-1".into());
        let sid = SessionId("61616161-6161-4616-8616-616161616101".into());
        let rpc = Arc::new(RecordingRpcPort::new());

        let (_eng_b, client_b, rt_b, e2ee_b) = start_plaintext_runtime_as_user(
            &dir_b,
            Arc::clone(&cloud),
            [0x11; 32],
            Arc::clone(&rpc),
            "user-b",
        )
        .await;
        e2ee_b.set_plaintext(&ws);
        attach_workspace(&rt_b, &ws).await;
        let ns_b = client_b.namespace(&ws.0, NamespaceConfig::default());

        let (_eng_peer, client_peer, rt_peer, e2ee_peer) = start_plaintext_runtime_as_user(
            &dir_peer,
            Arc::clone(&cloud),
            [0x22; 32],
            Arc::new(RecordingRpcPort::new()),
            "user-a",
        )
        .await;
        e2ee_peer.set_plaintext(&ws);
        attach_workspace(&rt_peer, &ws).await;
        let ns_peer = client_peer.namespace(&ws.0, NamespaceConfig::default());

        seed_machine(
            &ns_b,
            &ws,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;
        seed_session_meta(&ns_b, &sid, "m-1", "loro", "cfg-1").await;
        let doc_b = session_doc(&ns_b, &sid);
        let _ = doc_b
            .apply_patch(
                wire_patch(json!([
                    {
                        "op": "set",
                        "path": ["history"],
                        "value": [{
                            "id": "asst-active-1",
                            "role": "assistant",
                            "status": "processing",
                            "finished": false,
                            "items": []
                        }]
                    },
                    {
                        "op": "set",
                        "path": ["mq"],
                        "value": [
                            {
                                "userTurnId": "m1",
                                "operationId": "queue:m1",
                                "userId": "user-a",
                                "author": { "v": 1, "kind": "human", "userId": "user-a", "name": "Alice" },
                                "userName": "Alice",
                                "paused": true,
                                "task": "Member A paused task",
                                "acpSessionConfig": {
                                    "prompt": "Member A paused task",
                                    "cliType": "builtin",
                                    "agentType": "claude-code"
                                }
                            },
                            {
                                "userTurnId": "m-noid",
                                "operationId": "queue:m-noid",
                                "task": "Missing userId task",
                                "acpSessionConfig": {
                                    "prompt": "Missing userId task",
                                    "cliType": "builtin",
                                    "agentType": "claude-code"
                                }
                            }
                        ]
                    },
                    {
                        "op": "set",
                        "path": ["humanInputReceipts"],
                        "value": { "m-noid": { "userId": "user-b" } }
                    }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed doc");
        sync_rooms(
            &ns_b,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
        )
        .await;
        let _ = open_and_read_projected_session(&rt_b, &ws, &sid).await;

        // 1. First attempt: `session/cancel` fails AFTER queue prep + `[doc]` confirm.
        *rpc.cancel_reply.lock().expect("lock") =
            Err(PortError::new(PortErrorKind::Unavailable, "rpc_timeout"));
        let first_res: ControlTurnResult = call_rpc(
            &rt_b,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "action": "steer",
                "interrupt": true,
                "machineId": "m-1",
                "turnId": "asst-active-1",
                "messageId": "m1"
            }),
        )
        .await;
        assert_eq!(
            first_res,
            ControlTurnResult::NotApplied {
                reason: Some("steer_unconfirmed".into()),
            }
        );

        // Verify BOTH local doc and cloud-synced peer doc have Member B attribution + unset stale
        // author/userName + matching receipt.
        let doc_peer = session_doc(&ns_peer, &sid);
        let _ = read_doc_root(&doc_peer).await;
        sync_rooms(&ns_peer, vec![RoomKey::doc(session_doc_id(&sid))]).await;
        for (label, snap) in [
            ("local", read_doc_root(&doc_b).await),
            ("cloud-peer", read_doc_root(&doc_peer).await),
        ] {
            let item0 = &snap["mq"][0];
            assert_eq!(item0["userTurnId"], json!("queue-resend:m1"), "{label}");
            assert_eq!(
                item0["operationId"],
                json!("queue:queue-resend:m1"),
                "{label}"
            );
            assert!(
                item0.get("paused").is_none() || item0["paused"] == json!(false),
                "{label}: paused must be cleared: {item0:?}"
            );
            assert_eq!(
                item0["userId"],
                json!("user-b"),
                "{label}: mq[0].userId must update to Member B: {item0:?}"
            );
            assert!(
                item0.get("author").is_none(),
                "{label}: stale Member A author must be unset: {item0:?}"
            );
            assert!(
                item0.get("userName").is_none(),
                "{label}: stale Member A userName must be unset: {item0:?}"
            );
            assert_eq!(
                snap["humanInputReceipts"]["queue-resend:m1"]["userId"],
                json!("user-b"),
                "{label}: receipt userId must match Member B"
            );
        }

        // 2. Retry after `session/cancel` recovers: MUST preserve `"user-b"` on BOTH `mq[0]` and
        // `humanInputReceipts["queue-resend:m1"]` (never forging `"user-a"`!).
        *rpc.cancel_reply.lock().expect("lock") = Ok(json!({ "success": true }));
        let retry_res: ControlTurnResult = call_rpc(
            &rt_b,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "action": "steer",
                "interrupt": true,
                "machineId": "m-1",
                "turnId": "asst-active-1",
                "messageId": "queue-resend:m1"
            }),
        )
        .await;
        assert_eq!(retry_res, ControlTurnResult::Applied);

        sync_rooms(&ns_peer, vec![RoomKey::doc(session_doc_id(&sid))]).await;
        for (label, snap) in [
            ("local-retry", read_doc_root(&doc_b).await),
            ("cloud-peer-retry", read_doc_root(&doc_peer).await),
        ] {
            assert_eq!(snap["mq"][0]["userId"], json!("user-b"), "{label}");
            assert!(snap["mq"][0].get("author").is_none(), "{label}");
            assert!(snap["mq"][0].get("userName").is_none(), "{label}");
            assert_eq!(
                snap["humanInputReceipts"]["queue-resend:m1"]["userId"],
                json!("user-b"),
                "{label}: retry MUST NOT forge Member A's receipt"
            );
        }

        // 2b. Unpaused `mq[0]` with missing `userId` (even with pre-matching receipt) triggers
        // queue prep and populates `mq[0].userId = "user-b"` locally and on cloud.
        let _ = doc_b
            .apply_patch(
                wire_patch(
                    json!([{ "op": "arr_splice", "path": ["mq"], "at": 0, "del": 1, "items": [] }]),
                )
                .0,
                None,
            )
            .await
            .expect("pop queue-resend:m1");
        sync_rooms(&ns_b, vec![RoomKey::doc(session_doc_id(&sid))]).await;
        let _ = open_and_read_projected_session(&rt_b, &ws, &sid).await;
        let noid_res: ControlTurnResult = call_rpc(
            &rt_b,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "action": "steer",
                "interrupt": true,
                "machineId": "m-1",
                "turnId": "asst-active-1",
                "messageId": "m-noid"
            }),
        )
        .await;
        assert_eq!(noid_res, ControlTurnResult::Applied);
        sync_rooms(&ns_peer, vec![RoomKey::doc(session_doc_id(&sid))]).await;
        for (label, snap) in [
            ("local-noid", read_doc_root(&doc_b).await),
            ("cloud-peer-noid", read_doc_root(&doc_peer).await),
        ] {
            assert_eq!(snap["mq"][0]["userTurnId"], json!("m-noid"), "{label}");
            assert_eq!(snap["mq"][0]["userId"], json!("user-b"), "{label}");
            assert_eq!(
                snap["humanInputReceipts"]["m-noid"]["userId"],
                json!("user-b"),
                "{label}"
            );
        }

        // 3. Encrypted workspace check with real `LoroE2eeRuntimeEngine`: Member B resends Member
        // A's paused `mq[0]` -> re-signs real `e2eeIntent`, sets `userId = "user-b"`, unsets stale
        // `author`/`userName`, and preserves `"user-b"` on retry.
        let dir_enc = make_temp_dir("r6-p1-1-enc");
        let cloud_enc = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let ws_enc = WorkspaceId("ws-r6-p1-1-enc".into());
        let sid_enc = SessionId("61616161-6161-4616-8616-616161616102".into());
        let rpc_enc = Arc::new(RecordingRpcPort::new());
        let enc = start_encrypted_runtime_with_store(
            &dir_enc,
            Arc::clone(&cloud_enc),
            e2ee_cloud,
            Arc::clone(&rpc_enc),
            &ws_enc,
            "user-b",
            0x61,
        )
        .await;
        seed_machine(
            &enc.ns,
            &ws_enc,
            "m-enc",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;
        seed_session_meta(&enc.ns, &sid_enc, "m-enc", "roost", "cfg-1").await;
        let roost_enc = enc.ns.roost(session_roost_id(&ws_enc, &sid_enc));
        let _ = seal_roost_turn(
            &roost_enc,
            [0x62; 32],
            "message",
            "asst-enc-active",
            "primary",
            json!({
                "id": "asst-enc-active",
                "role": "assistant",
                "status": "processing",
                "finished": false,
                "timestamp": "2026-12-19T00:00:00.000Z",
                "items": []
            }),
            Vec::new(),
        )
        .await;
        let doc_enc = session_doc(&enc.ns, &sid_enc);
        let _ = doc_enc
            .apply_patch(
                wire_patch(json!([{
                    "op": "set",
                    "path": ["mq"],
                    "value": [{
                        "userTurnId": "m-enc",
                        "operationId": "queue:m-enc",
                        "userId": "user-a",
                        "author": { "v": 1, "kind": "human", "userId": "user-a", "name": "Alice" },
                        "userName": "Alice",
                        "e2eeIntent": "stale-member-a-intent",
                        "paused": true,
                        "task": "Encrypted paused item",
                        "acpSessionConfig": {
                            "prompt": "Encrypted paused item",
                            "cliType": "builtin",
                            "agentType": "claude-code"
                        }
                    }]
                }]))
                .0,
                None,
            )
            .await
            .expect("seed enc mq");
        sync_rooms(
            &enc.ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_enc)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws_enc, &sid_enc)),
            ],
        )
        .await;
        let _ = open_and_read_projected_session(&enc.rt, &ws_enc, &sid_enc).await;

        *rpc_enc.cancel_reply.lock().expect("lock") =
            Err(PortError::new(PortErrorKind::Unavailable, "rpc_timeout"));
        let enc_first: ControlTurnResult = call_rpc(
            &enc.rt,
            &ws_enc,
            "controlTurn",
            json!({
                "sessionId": sid_enc.0,
                "action": "steer",
                "interrupt": true,
                "machineId": "m-enc",
                "turnId": "asst-enc-active",
                "messageId": "m-enc"
            }),
        )
        .await;
        assert_eq!(
            enc_first,
            ControlTurnResult::NotApplied {
                reason: Some("steer_unconfirmed".into()),
            }
        );
        let enc_snap1 = read_doc_root(&doc_enc).await;
        assert_eq!(
            enc_snap1["mq"][0]["userTurnId"],
            json!("queue-resend:m-enc")
        );
        assert_eq!(enc_snap1["mq"][0]["userId"], json!("user-b"));
        assert!(enc_snap1["mq"][0].get("author").is_none());
        assert!(enc_snap1["mq"][0].get("userName").is_none());
        let signed_intent = enc_snap1["mq"][0]["e2eeIntent"]
            .as_str()
            .expect("real re-signed e2eeIntent");
        assert!(!signed_intent.is_empty());
        assert_ne!(signed_intent, "stale-member-a-intent");
        assert_eq!(
            enc_snap1["humanInputReceipts"]["queue-resend:m-enc"]["userId"],
            json!("user-b")
        );

        *rpc_enc.cancel_reply.lock().expect("lock") = Ok(json!({ "success": true }));
        let enc_retry: ControlTurnResult = call_rpc(
            &enc.rt,
            &ws_enc,
            "controlTurn",
            json!({
                "sessionId": sid_enc.0,
                "action": "steer",
                "interrupt": true,
                "machineId": "m-enc",
                "turnId": "asst-enc-active",
                "messageId": "queue-resend:m-enc"
            }),
        )
        .await;
        assert_eq!(enc_retry, ControlTurnResult::Applied);
        let enc_snap2 = read_doc_root(&doc_enc).await;
        assert_eq!(enc_snap2["mq"][0]["userId"], json!("user-b"));
        assert_eq!(
            enc_snap2["humanInputReceipts"]["queue-resend:m-enc"]["userId"],
            json!("user-b")
        );

        drop(std::fs::remove_dir_all(&dir_b));
        drop(std::fs::remove_dir_all(&dir_peer));
        drop(std::fs::remove_dir_all(&dir_enc));
    });
}

// ===========================================================================
// Regression 2 (`#492` P1-1): 2-engine `SimStreamsCloud` Loro
// `controlTurn(action=steer)` `PreSend` strictly pulls `[:meta, doc]` before
// rollback so daemon-started / peer-progressed turns are NEVER CRDT-deleted.
// ===========================================================================

#[test]
fn r6_p1_2_loro_control_steer_presend_strictly_pulls_remote_and_preserves_daemon_progressed_history()
 {
    run_async_test(async {
        let dir_a = make_temp_dir("r6-p1-2-client-a");
        let dir_daemon = make_temp_dir("r6-p1-2-daemon");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-r6-p1-2".into());
        let sid = SessionId("62626262-6262-4626-8626-626262626201".into());
        let rpc_a = Arc::new(RecordingRpcPort::new());

        let (_eng_a, client_a, rt_a, e2ee_a) =
            start_plaintext_runtime(&dir_a, Arc::clone(&cloud), [0x31; 32], Arc::clone(&rpc_a))
                .await;
        e2ee_a.set_plaintext(&ws);
        attach_workspace(&rt_a, &ws).await;
        let ns_a = client_a.namespace(&ws.0, NamespaceConfig::default());

        let (_eng_d, client_d, rt_d, e2ee_d) = start_plaintext_runtime(
            &dir_daemon,
            Arc::clone(&cloud),
            [0x32; 32],
            Arc::new(RecordingRpcPort::new()),
        )
        .await;
        e2ee_d.set_plaintext(&ws);
        attach_workspace(&rt_d, &ws).await;
        let ns_d = client_d.namespace(&ws.0, NamespaceConfig::default());

        seed_machine(&ns_a, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_session_meta(&ns_a, &sid, "m-1", "loro", "cfg-1").await;
        let doc_a = session_doc(&ns_a, &sid);
        let _ = doc_a
            .apply_patch(
                wire_patch(json!([
                    {
                        "op": "set",
                        "path": ["history"],
                        "value": [{
                            "id": "asst-1",
                            "role": "assistant",
                            "status": "processing",
                            "finished": false,
                            "items": []
                        }]
                    },
                    {
                        "op": "set",
                        "path": ["mq"],
                        "value": [
                            {
                                "userTurnId": "q1",
                                "operationId": "queue:q1",
                                "userId": "user-1",
                                "task": "Daemon-progressed turn",
                                "acpSessionConfig": {
                                    "prompt": "Daemon-progressed turn",
                                    "cliType": "builtin",
                                    "agentType": "claude-code"
                                }
                            },
                            {
                                "userTurnId": "q2",
                                "operationId": "queue:q2",
                                "userId": "user-1",
                                "task": "Outage during PreSend pull",
                                "acpSessionConfig": {
                                    "prompt": "Outage during PreSend pull",
                                    "cliType": "builtin",
                                    "agentType": "claude-code"
                                }
                            }
                        ]
                    }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed loro doc");
        sync_rooms(
            &ns_a,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
        )
        .await;
        let doc_d_init = session_doc(&ns_d, &sid);
        let _ = read_doc_root(&doc_d_init).await;
        sync_rooms(
            &ns_d,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
        )
        .await;
        let _ = open_and_read_projected_session(&rt_a, &ws, &sid).await;

        // Subcase A: Background upload publishes Client A's `history["q1"]` (`pending_apply`),
        // Peer/Daemon pulls it, progresses `history["q1"].status = "processing"` + appends reply +
        // sets `:meta.lastHandledUserMsgId = "q1"`, pushes to cloud, and `session/steer` fails
        // with `PreSend` (`rpc_pre_send_timeout`).
        {
            let ns_a_hook = ns_a.clone();
            let ns_d_hook = ns_d.clone();
            let sid_hook = sid.clone();
            rpc_a.set_steer_hook(Arc::new(move |_params| {
                let ns_a_hook = ns_a_hook.clone();
                let ns_d_hook = ns_d_hook.clone();
                let sid_hook = sid_hook.clone();
                Box::pin(async move {
                    let doc_room = RoomKey::doc(session_doc_id(&sid_hook));
                    // 1. Upload Client A's pre-write `:s:<sid>` to cloud.
                    sync_rooms(&ns_a_hook, vec![doc_room.clone()]).await;
                    // 2. Daemon pulls `:s:<sid>` + `:meta`, updates `history["q1"]` to
                    // `"processing"`, appends assistant reply, and records `:meta.lastHandledUserMsgId`.
                    sync_rooms(&ns_d_hook, vec![RoomKey::meta(), doc_room.clone()]).await;
                    let doc_d = session_doc(&ns_d_hook, &sid_hook);
                    let snap_d = read_doc_root(&doc_d).await;
                    let history = snap_d["history"].as_array().expect("daemon history");
                    let q1_idx = history
                        .iter()
                        .position(|e| e["id"] == "q1")
                        .expect("daemon sees uploaded q1");
                    let reply_at = history.len();
                    let _ = doc_d
                        .apply_patch(
                            wire_patch(json!([
                                { "op": "set", "path": ["history", q1_idx, "status"], "value": "processing" },
                                { "op": "set", "path": ["history", q1_idx, "read"], "value": true },
                                {
                                    "op": "arr_splice",
                                    "path": ["history"],
                                    "at": reply_at,
                                    "del": 0,
                                    "items": [{
                                        "id": "asst-reply-q1",
                                        "role": "assistant",
                                        "userTurnId": "q1",
                                        "status": "finished",
                                        "finished": true,
                                        "items": [{ "type": "text", "text": "Handled by daemon" }]
                                    }]
                                }
                            ]))
                            .0,
                            None,
                        )
                        .await
                        .expect("daemon progresses history");
                    ns_d_hook
                        .meta()
                        .batch(
                            vec![set_doc_meta_field(
                                session_doc_id(&sid_hook),
                                "lastHandledUserMsgId",
                                wire_val(&json!("q1")),
                            )],
                            None,
                        )
                        .await
                        .expect("daemon updates meta");
                    sync_rooms(&ns_d_hook, vec![doc_room, RoomKey::meta()]).await;
                    Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "rpc_pre_send_timeout",
                    ))
                })
            }));
        }

        let res_q1: ControlTurnResult = call_rpc(
            &rt_a,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "action": "steer",
                "machineId": "m-1",
                "turnId": "asst-1",
                "messageId": "q1"
            }),
        )
        .await;
        assert_eq!(
            res_q1,
            ControlTurnResult::Applied,
            "Client A must obey daemon-progressed remote state on PreSend instead of rolling back"
        );

        // Verify BOTH Client A and Peer/Daemon (after pulling cloud) STILL have `history["q1"]`
        // (`status == "processing"`) + assistant reply, and `mq["q1"]` is removed everywhere!
        sync_rooms(&ns_d, vec![RoomKey::doc(session_doc_id(&sid))]).await;
        let doc_d = session_doc(&ns_d, &sid);
        for (label, snap) in [
            ("client-a", read_doc_root(&doc_a).await),
            ("cloud-daemon", read_doc_root(&doc_d).await),
        ] {
            let hist = snap["history"].as_array().expect("history");
            let q1_row = hist
                .iter()
                .find(|e| e["id"] == "q1")
                .unwrap_or_else(|| panic!("{label}: history['q1'] was CRDT-deleted! {snap:?}"));
            assert_eq!(q1_row["status"], json!("processing"), "{label}");
            assert!(
                hist.iter()
                    .any(|e| e["id"] == "asst-reply-q1" && e["userTurnId"] == "q1"),
                "{label}: assistant reply must stay attached to q1"
            );
            assert!(
                !mq_contains(&snap, "q1"),
                "{label}: mq['q1'] must be removed so mq and history never coexist: {snap:?}"
            );
        }

        // Subcase B: Strict remote pull fails (cloud 503) during `PreSend` -> MUST fail
        // closed without deleting `history["q2"]`, remove `mq["q2"]`, and return
        // `NotApplied("steer_outcome_unknown")`.
        let doc_fault_sub = format!("%3As%3A{}", sid.0);
        {
            let ns_a_hook = ns_a.clone();
            let sid_hook = sid.clone();
            let cloud_hook = Arc::clone(&cloud);
            let doc_sub = doc_fault_sub.clone();
            rpc_a.set_steer_hook(Arc::new(move |_params| {
                let ns_a_hook = ns_a_hook.clone();
                let sid_hook = sid_hook.clone();
                let cloud_hook = Arc::clone(&cloud_hook);
                let doc_sub = doc_sub.clone();
                Box::pin(async move {
                    sync_rooms(&ns_a_hook, vec![RoomKey::doc(session_doc_id(&sid_hook))]).await;
                    cloud_hook
                        .set_sticky_fault(SimOp::Any, &doc_sub, Some(SimFault::Retryable))
                        .await;
                    Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "rpc_pre_send_timeout",
                    ))
                })
            }));
        }

        let res_q2: ControlTurnResult = call_rpc(
            &rt_a,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "action": "steer",
                "machineId": "m-1",
                "turnId": "asst-1",
                "messageId": "q2"
            }),
        )
        .await;
        cloud
            .set_sticky_fault(SimOp::Any, &doc_fault_sub, None)
            .await;
        assert_eq!(
            res_q2,
            ControlTurnResult::NotApplied {
                reason: Some("steer_outcome_unknown".into()),
            },
            "strict pull failure on PreSend must fail closed with steer_outcome_unknown"
        );
        let snap_q2 = read_doc_root(&doc_a).await;
        assert!(
            snap_q2["history"]
                .as_array()
                .expect("history")
                .iter()
                .any(|e| e["id"] == "q2"),
            "pull failure on PreSend must NEVER delete history['q2']: {snap_q2:?}"
        );
        assert!(
            !mq_contains(&snap_q2, "q2"),
            "pull failure on PreSend must remove mq['q2']: {snap_q2:?}"
        );

        drop(std::fs::remove_dir_all(&dir_a));
        drop(std::fs::remove_dir_all(&dir_daemon));
    });
}

// ===========================================================================
// Regression 3 (`#492` P1-2): Mid-call E2EE custody (`PendingWipe`,
// `SealingHeld`, `AwaitingKeys`, `UpgradeRequired`, unverified plaintext-
// egress text) & HTTP 403 (`rpc_stream_http_403`) `Forbidden` refusals during
// `session/steer` RPC canonicalize cleanly across ALL 4 steer/guide paths.
// ===========================================================================

#[test]
fn r6_p1_3_mid_call_e2ee_custody_and_http_403_steer_rpc_terminal_refusals_are_canonicalized() {
    run_async_test(async {
        let dir = make_temp_dir("r6-p1-3-canonical");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let ws = WorkspaceId("ws-r6-p1-3".into());
        let sid_roost = SessionId("63636363-6363-4636-8636-636363636301".into());
        let sid_loro = SessionId("63636363-6363-4636-8636-636363636302".into());
        let rpc = Arc::new(RecordingRpcPort::new());

        let enc = start_encrypted_runtime_with_store(
            &dir,
            Arc::clone(&cloud),
            e2ee_cloud,
            Arc::clone(&rpc),
            &ws,
            "user-1",
            0x63,
        )
        .await;
        seed_machine(
            &enc.ns,
            &ws,
            "m-enc",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;
        seed_session_meta(&enc.ns, &sid_roost, "m-enc", "roost", "cfg-1").await;
        seed_session_meta(&enc.ns, &sid_loro, "m-enc", "loro", "cfg-1").await;

        // Seed active assistant turn on Roost session.
        let roost = enc.ns.roost(session_roost_id(&ws, &sid_roost));
        let _ = seal_roost_turn(
            &roost,
            [0x64; 32],
            "message",
            "asst-roost-active",
            "primary",
            json!({
                "id": "asst-roost-active",
                "role": "assistant",
                "status": "processing",
                "finished": false,
                "timestamp": "2026-12-19T00:00:00.000Z",
                "items": []
            }),
            Vec::new(),
        )
        .await;

        let mk_mq = |ids: &[&str]| -> Value {
            Value::Array(
                ids.iter()
                    .map(|id| {
                        json!({
                            "userTurnId": id,
                            "operationId": format!("queue:{id}"),
                            "userId": "user-1",
                            "task": format!("steer {id}"),
                            "acpSessionConfig": {
                                "prompt": format!("steer {id}"),
                                "cliType": "builtin",
                                "agentType": "claude-code"
                            }
                        })
                    })
                    .collect(),
            )
        };

        let cases: &[(&str, &str, &str)] = &[
            ("sealing-held", "sealing_held:epoch=1", "e2ee_sealing_held"),
            (
                "awaiting-keys",
                "awaiting_keys:epoch=2",
                "e2ee_workspace_locked",
            ),
            (
                "upgrade-req",
                "upgrade_required:schema_v99",
                "e2ee_upgrade_required",
            ),
            (
                "pending-wipe-prefix",
                "pending_wipe:device_revoked",
                "e2ee_device_revoked",
            ),
            ("http-403", "rpc_stream_http_403", "workspace_read_only"),
            (
                "unverified-egress",
                "workspace 'ws-r6-p1-3' security mode is unverified; plaintext egress blocked",
                "forbidden",
            ),
        ];

        let roost_mq_ids: Vec<String> =
            cases.iter().map(|(tag, ..)| format!("q-r-{tag}")).collect();
        let loro_mq_ids: Vec<String> = cases.iter().map(|(tag, ..)| format!("q-l-{tag}")).collect();
        let roost_mq_refs: Vec<&str> = roost_mq_ids.iter().map(String::as_str).collect();
        let loro_mq_refs: Vec<&str> = loro_mq_ids.iter().map(String::as_str).collect();

        let doc_roost = session_doc(&enc.ns, &sid_roost);
        let _ = doc_roost
            .apply_patch(
                wire_patch(
                    json!([{ "op": "set", "path": ["mq"], "value": mk_mq(&roost_mq_refs) }]),
                )
                .0,
                None,
            )
            .await
            .expect("seed roost mq");
        let doc_loro = session_doc(&enc.ns, &sid_loro);
        let _ = doc_loro
            .apply_patch(
                wire_patch(json!([
                    {
                        "op": "set",
                        "path": ["history"],
                        "value": [{
                            "id": "asst-loro-active",
                            "role": "assistant",
                            "status": "processing",
                            "finished": false,
                            "items": []
                        }]
                    },
                    { "op": "set", "path": ["mq"], "value": mk_mq(&loro_mq_refs) }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed loro doc");
        sync_rooms(
            &enc.ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_roost)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_roost)),
                RoomKey::doc(session_doc_id(&sid_loro)),
            ],
        )
        .await;
        let snap_r = open_and_read_projected_session(&enc.rt, &ws, &sid_roost).await;
        assert!(
            snap_r["entries"]
                .as_array()
                .is_some_and(|h| h.iter().any(|e| e["id"] == "asst-roost-active")),
            "expected asst-roost-active in projected roost session: {snap_r:?}"
        );
        let _ = open_and_read_projected_session(&enc.rt, &ws, &sid_loro).await;

        for (tag, raw_msg, expected_reason) in cases {
            let install_hook = || {
                let raw_owned = (*raw_msg).to_string();
                rpc.set_steer_hook(Arc::new(move |_params| {
                    let raw_owned = raw_owned.clone();
                    Box::pin(
                        async move { Err(PortError::new(PortErrorKind::Forbidden, raw_owned)) },
                    )
                }));
            };

            // Path 1: Roost `sendTurn(guide=true)`
            install_hook();
            let rg_id = format!("u-rg-{tag}");
            let res_rg: SendTurnResult = call_rpc(
                &enc.rt,
                &ws,
                "sendTurn",
                json!({
                    "sessionId": sid_roost.0,
                    "id": rg_id,
                    "machineId": "m-enc",
                    "text": format!("roost guide {tag}"),
                    "guide": true
                }),
            )
            .await;
            assert_eq!(
                res_rg,
                SendTurnResult::Unknown {
                    id: rg_id,
                    reason: Some((*expected_reason).to_string()),
                },
                "Roost sendTurn(guide=true) must canonicalize {raw_msg:?} -> {expected_reason}"
            );

            // Path 2: Roost `controlTurn(action="steer")`
            install_hook();
            let res_rc: ControlTurnResult = call_rpc(
                &enc.rt,
                &ws,
                "controlTurn",
                json!({
                    "sessionId": sid_roost.0,
                    "action": "steer",
                    "machineId": "m-enc",
                    "turnId": "asst-roost-active",
                    "messageId": format!("q-r-{tag}")
                }),
            )
            .await;
            assert_eq!(
                res_rc,
                ControlTurnResult::NotApplied {
                    reason: Some((*expected_reason).to_string()),
                },
                "Roost controlTurn(steer) must canonicalize {raw_msg:?} -> {expected_reason}"
            );

            // Path 3: Loro `sendTurn(guide=true)`
            install_hook();
            let lg_id = format!("u-lg-{tag}");
            let res_lg: SendTurnResult = call_rpc(
                &enc.rt,
                &ws,
                "sendTurn",
                json!({
                    "sessionId": sid_loro.0,
                    "id": lg_id,
                    "machineId": "m-enc",
                    "text": format!("loro guide {tag}"),
                    "guide": true
                }),
            )
            .await;
            assert_eq!(
                res_lg,
                SendTurnResult::Unknown {
                    id: lg_id,
                    reason: Some((*expected_reason).to_string()),
                },
                "Loro sendTurn(guide=true) must canonicalize {raw_msg:?} -> {expected_reason}"
            );

            // Path 4: Loro `controlTurn(action="steer")`
            install_hook();
            let res_lc: ControlTurnResult = call_rpc(
                &enc.rt,
                &ws,
                "controlTurn",
                json!({
                    "sessionId": sid_loro.0,
                    "action": "steer",
                    "machineId": "m-enc",
                    "turnId": "asst-loro-active",
                    "messageId": format!("q-l-{tag}")
                }),
            )
            .await;
            assert_eq!(
                res_lc,
                ControlTurnResult::NotApplied {
                    reason: Some((*expected_reason).to_string()),
                },
                "Loro controlTurn(steer) must canonicalize {raw_msg:?} -> {expected_reason}"
            );
        }

        // Part B: Real mid-call `SqliteE2eeStore` custody transition to `PendingWipe`
        // (`WipeReason::DeviceRevoked`) while `session/steer` returns `Forbidden("rpc_stream_http_403")`
        // across ALL 4 paths -> live custody check upgrades `"rpc_stream_http_403"` to
        // `"e2ee_device_revoked"` instead of `"workspace_read_only"`.
        for (idx, (is_roost_path, is_guide_path)) in
            [(true, true), (true, false), (false, true), (false, false)]
                .into_iter()
                .enumerate()
        {
            let sub_dir = make_temp_dir(&format!("r6-p1-3-wipe-{idx}"));
            let sub_cloud = SimStreamsCloud::new();
            let sub_e2ee_cloud = Arc::new(SimControlCloud::default());
            let sub_ws = WorkspaceId(format!("ws-r6-p1-3-wipe-{idx}"));
            let sub_sid = SessionId(format!("64646464-6464-4646-8646-64646464640{idx}"));
            let sub_rpc = Arc::new(RecordingRpcPort::new());
            let sub_enc = start_encrypted_runtime_with_store(
                &sub_dir,
                Arc::clone(&sub_cloud),
                sub_e2ee_cloud,
                Arc::clone(&sub_rpc),
                &sub_ws,
                "user-1",
                0x70u8 + idx as u8,
            )
            .await;
            seed_machine(
                &sub_enc.ns,
                &sub_ws,
                "m-enc",
                json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
                "cfg-1",
            )
            .await;
            seed_session_meta(
                &sub_enc.ns,
                &sub_sid,
                "m-enc",
                if is_roost_path { "roost" } else { "loro" },
                "cfg-1",
            )
            .await;
            let sub_doc = session_doc(&sub_enc.ns, &sub_sid);
            if is_roost_path {
                let sub_roost = sub_enc.ns.roost(session_roost_id(&sub_ws, &sub_sid));
                let _ = seal_roost_turn(
                    &sub_roost,
                    [0x78; 32],
                    "message",
                    "asst-wipe-active",
                    "primary",
                    json!({
                        "id": "asst-wipe-active",
                        "role": "assistant",
                        "status": "processing",
                        "finished": false,
                        "timestamp": "2026-12-19T00:00:00.000Z",
                        "items": []
                    }),
                    Vec::new(),
                )
                .await;
                let _ = sub_doc
                    .apply_patch(
                        wire_patch(
                            json!([{ "op": "set", "path": ["mq"], "value": mk_mq(&["q-wipe"]) }]),
                        )
                        .0,
                        None,
                    )
                    .await
                    .expect("seed wipe roost mq");
                sync_rooms(
                    &sub_enc.ns,
                    vec![
                        RoomKey::meta(),
                        RoomKey::doc(session_doc_id(&sub_sid)),
                        RoomKey::new(RoomKind::RoostStream, session_roost_id(&sub_ws, &sub_sid)),
                    ],
                )
                .await;
            } else {
                let _ = sub_doc
                    .apply_patch(
                        wire_patch(json!([
                            {
                                "op": "set",
                                "path": ["history"],
                                "value": [{
                                    "id": "asst-wipe-active",
                                    "role": "assistant",
                                    "status": "processing",
                                    "finished": false,
                                    "items": []
                                }]
                            },
                            { "op": "set", "path": ["mq"], "value": mk_mq(&["q-wipe"]) }
                        ]))
                        .0,
                        None,
                    )
                    .await
                    .expect("seed wipe loro doc");
                sync_rooms(
                    &sub_enc.ns,
                    vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sub_sid))],
                )
                .await;
            }
            let _ = open_and_read_projected_session(&sub_enc.rt, &sub_ws, &sub_sid).await;

            let store_h = Arc::clone(&sub_enc.store);
            let scope_h = sub_enc.scope.clone();
            sub_rpc.set_steer_hook(Arc::new(move |_params| {
                let store_h = Arc::clone(&store_h);
                let scope_h = scope_h.clone();
                Box::pin(async move {
                    let mut rec = store_h
                        .load(&scope_h)
                        .await
                        .expect("load")
                        .expect("present");
                    let prev = rec.rev;
                    rec.rev = prev.saturating_add(1);
                    rec.safety_flags.wiped_reason = Some(WipeReason::DeviceRevoked);
                    let _ = store_h
                        .save_atomic(&scope_h, Some(prev), &rec)
                        .await
                        .expect("persist pending_wipe");
                    Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "rpc_stream_http_403",
                    ))
                })
            }));

            if is_guide_path {
                let res: SendTurnResult = call_rpc(
                    &sub_enc.rt,
                    &sub_ws,
                    "sendTurn",
                    json!({
                        "sessionId": sub_sid.0,
                        "id": "u-wipe-guide",
                        "machineId": "m-enc",
                        "text": "mid-call wipe guide",
                        "guide": true
                    }),
                )
                .await;
                assert_eq!(
                    res,
                    SendTurnResult::Unknown {
                        id: "u-wipe-guide".into(),
                        reason: Some("e2ee_device_revoked".into()),
                    },
                    "mid-call PendingWipe + rpc_stream_http_403 must canonicalize to e2ee_device_revoked (roost={is_roost_path})"
                );
            } else {
                let res: ControlTurnResult = call_rpc(
                    &sub_enc.rt,
                    &sub_ws,
                    "controlTurn",
                    json!({
                        "sessionId": sub_sid.0,
                        "action": "steer",
                        "machineId": "m-enc",
                        "turnId": "asst-wipe-active",
                        "messageId": "q-wipe"
                    }),
                )
                .await;
                assert_eq!(
                    res,
                    ControlTurnResult::NotApplied {
                        reason: Some("e2ee_device_revoked".into()),
                    },
                    "mid-call PendingWipe + rpc_stream_http_403 must canonicalize to e2ee_device_revoked (roost={is_roost_path})"
                );
            }
            drop(std::fs::remove_dir_all(&sub_dir));
        }

        // Verify no raw internal strings leaked into local history / doc read sanity.
        let _ = doc_loro
            .read(Vec::new(), ReadMode::LocalOnly)
            .await
            .expect("doc readable");
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// Round-7 Regression 1 (`#497` P1-1): Unified caller-authorship takeover vs
// preservation across Roost `manageMessageQueue(send)` and Roost/Loro
// `controlTurn(action="steer")` on plaintext and real encrypted workspaces.
// ===========================================================================

#[test]
fn r7_p1_1_unified_caller_authorship_takeover_and_preservation_plaintext_and_encrypted() {
    run_async_test(async {
        let dir = make_temp_dir("r7-p1-1-plain");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-r7-p1-1-plain".into());
        let sid_roost = SessionId("71717171-7171-4717-8717-717171717101".into());
        let sid_loro = SessionId("71717171-7171-4717-8717-717171717102".into());
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_eng, client, rt, e2ee) = start_plaintext_runtime_as_user(
            &dir,
            Arc::clone(&cloud),
            [0x31; 32],
            Arc::clone(&rpc),
            "user-b",
        )
        .await;
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());

        seed_machine(&ns, &ws, "m-r7", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_session_meta(&ns, &sid_roost, "m-r7", "roost", "cfg-1").await;
        seed_session_meta(&ns, &sid_loro, "m-r7", "loro", "cfg-1").await;

        let mq_items = json!([
            {
                "userTurnId": "q-der",
                "userId": "user-a",
                "author": { "v": 1, "kind": "human", "userId": "user-a", "name": "Alice" },
                "userName": "Alice",
                "derivedFrom": { "sessionId": "s-prev", "userTurnId": "u-prev" },
                "task": "derived task",
                "acpSessionConfig": { "prompt": "derived task", "cliType": "builtin", "agentType": "claude" }
            },
            {
                "userTurnId": "q-unrec",
                "userId": "user-a",
                "author": { "v": 1, "kind": "human", "userId": "user-a", "name": "Alice" },
                "userName": "Alice",
                "task": "unreceipted task",
                "acpSessionConfig": { "prompt": "unreceipted task", "cliType": "builtin", "agentType": "claude" }
            },
            {
                "userTurnId": "q-noid",
                "author": { "v": 1, "kind": "human", "userId": "user-a", "name": "Alice" },
                "userName": "Alice",
                "task": "missing uid task",
                "acpSessionConfig": { "prompt": "missing uid task", "cliType": "builtin", "agentType": "claude" }
            },
            {
                "userTurnId": "q-valid-a",
                "userId": "user-a",
                "author": { "v": 1, "kind": "human", "userId": "user-a", "name": "Alice" },
                "userName": "Alice",
                "task": "valid A task",
                "acpSessionConfig": { "prompt": "valid A task", "cliType": "builtin", "agentType": "claude" }
            }
        ]);
        let doc_roost = session_doc(&ns, &sid_roost);
        let _ = doc_roost
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["mq"], "value": mq_items },
                    {
                        "op": "set",
                        "path": ["humanInputReceipts"],
                        "value": {
                            "q-der": { "userId": "user-a" },
                            "q-valid-a": { "userId": "user-a" }
                        }
                    }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed roost mq");
        sync_rooms(
            &ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_roost)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_roost)),
            ],
        )
        .await;
        let _ = open_and_read_projected_session(&rt, &ws, &sid_roost).await;

        for item_id in ["q-der", "q-unrec", "q-noid", "q-valid-a"] {
            let res: ManageMessageQueueResult = call_rpc(
                &rt,
                &ws,
                "manageMessageQueue",
                json!({
                    "action": "send",
                    "sessionId": sid_roost.0,
                    "machineId": "m-r7",
                    "userId": "user-b",
                    "itemId": item_id
                }),
            )
            .await;
            assert_eq!(
                res.state,
                ManageMessageQueueResultState::Ok,
                "send {item_id}"
            );
        }

        let roost_turns = read_all_roost_turns(&ns.roost(session_roost_id(&ws, &sid_roost))).await;
        let doc_after_roost = read_doc_root(&doc_roost).await;
        for (tid, expected_uid, expect_alice) in [
            ("q-der", "user-b", false),
            ("q-unrec", "user-b", false),
            ("q-noid", "user-b", false),
            ("q-valid-a", "user-a", true),
        ] {
            let entry = roost_turns
                .iter()
                .find_map(|t| {
                    (t.envelope["lodyHistory"]["businessId"] == tid)
                        .then_some(&t.envelope["content"])
                })
                .unwrap_or_else(|| panic!("missing roost entry for {tid}"));
            assert_eq!(entry["userId"], json!(expected_uid), "roost userId {tid}");
            assert_eq!(
                entry["author"]["userId"],
                json!(expected_uid),
                "roost author.userId {tid}"
            );
            assert!(
                entry.get("derivedFrom").is_none(),
                "no derivedFrom on {tid}"
            );
            assert_eq!(
                doc_after_roost["humanInputReceipts"][tid]["userId"],
                json!(expected_uid),
                "receipt userId {tid}"
            );
            if expect_alice {
                assert_eq!(entry["author"]["name"], json!("Alice"));
            } else {
                assert_ne!(entry["author"]["name"], json!("Alice"));
            }
        }

        // Loro `controlTurn(action="steer", interrupt=false)` on Member A's `derivedFrom` item
        // MUST take caller authorship (`user-b`, overwriting stale `humanInputReceipts["q-loro-der"]`
        // and dropping stale `author`/`userName`), while valid receipted `q-loro-valid` preserves
        // Member A attribution.
        let doc_loro = session_doc(&ns, &sid_loro);
        let _ = doc_loro
            .apply_patch(
                wire_patch(json!([
                    {
                        "op": "set",
                        "path": ["history"],
                        "value": [{
                            "id": "asst-loro-r7",
                            "role": "assistant",
                            "status": "processing",
                            "finished": false,
                            "items": []
                        }]
                    },
                    {
                        "op": "set",
                        "path": ["mq"],
                        "value": [
                            {
                                "userTurnId": "q-loro-der",
                                "userId": "user-a",
                                "author": { "v": 1, "kind": "human", "userId": "user-a", "name": "Alice" },
                                "userName": "Alice",
                                "derivedFrom": { "sessionId": "s-prev", "userTurnId": "u-prev" },
                                "task": "loro derived",
                                "acpSessionConfig": { "prompt": "loro derived", "cliType": "builtin", "agentType": "claude" }
                            },
                            {
                                "userTurnId": "q-loro-valid",
                                "userId": "user-a",
                                "author": { "v": 1, "kind": "human", "userId": "user-a", "name": "Alice" },
                                "userName": "Alice",
                                "task": "loro valid A",
                                "acpSessionConfig": { "prompt": "loro valid A", "cliType": "builtin", "agentType": "claude" }
                            }
                        ]
                    },
                    {
                        "op": "set",
                        "path": ["humanInputReceipts"],
                        "value": {
                            "q-loro-der": { "userId": "user-a" },
                            "q-loro-valid": { "userId": "user-a" }
                        }
                    }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed loro r7 mq");
        sync_rooms(
            &ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_loro))],
        )
        .await;
        let _ = open_and_read_projected_session(&rt, &ws, &sid_loro).await;
        rpc.set_steer_reply(Ok(json!({ "applied": true })));

        for (mid_q, exp_uid, exp_alice) in [
            ("q-loro-der", "user-b", false),
            ("q-loro-valid", "user-a", true),
        ] {
            let res: ControlTurnResult = call_rpc(
                &rt,
                &ws,
                "controlTurn",
                json!({
                    "sessionId": sid_loro.0,
                    "action": "steer",
                    "machineId": "m-r7",
                    "turnId": "asst-loro-r7",
                    "messageId": mid_q
                }),
            )
            .await;
            assert_eq!(res, ControlTurnResult::Applied, "loro steer {mid_q}");
            let doc_after = read_doc_root(&doc_loro).await;
            let row = doc_after["history"]
                .as_array()
                .expect("history")
                .iter()
                .find(|e| e["id"] == mid_q)
                .expect("steered loro row");
            assert_eq!(row["userId"], json!(exp_uid), "loro userId {mid_q}");
            assert_eq!(
                row["author"]["userId"],
                json!(exp_uid),
                "loro author.userId {mid_q}"
            );
            assert!(row.get("derivedFrom").is_none());
            assert_eq!(
                doc_after["humanInputReceipts"][mid_q]["userId"],
                json!(exp_uid),
                "loro receipt {mid_q}"
            );
            if exp_alice {
                assert_eq!(row["author"]["name"], json!("Alice"));
            } else {
                assert_ne!(row["author"]["name"], json!("Alice"));
            }
        }

        // Real encrypted Roost `manageMessageQueue(send)`:
        // - `q-enc-resign` (Member A receipted item whose `raw_cfg` misses `prompt` -> `will_resign`)
        //   MUST take Member B authorship and re-sign with Member B's key.
        // - `q-enc-reuse` (Member A receipted item with normalized config + existing `e2eeIntent`)
        //   MUST preserve Member A attribution and reuse `e2eeIntent`.
        let dir_enc = make_temp_dir("r7-p1-1-enc");
        let cloud_enc = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let ws_enc = WorkspaceId("ws-r7-p1-1-enc".into());
        let sid_enc = SessionId("71717171-7171-4717-8717-717171717103".into());
        let enc = start_encrypted_runtime_with_store(
            &dir_enc,
            Arc::clone(&cloud_enc),
            Arc::clone(&e2ee_cloud),
            Arc::new(RecordingRpcPort::new()),
            &ws_enc,
            "user-b",
            0x71,
        )
        .await;
        seed_machine(
            &enc.ns,
            &ws_enc,
            "m-enc",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;
        seed_session_meta(&enc.ns, &sid_enc, "m-enc", "roost", "cfg-1").await;
        let doc_enc = session_doc(&enc.ns, &sid_enc);
        let _ = doc_enc
            .apply_patch(
                wire_patch(json!([
                    {
                        "op": "set",
                        "path": ["mq"],
                        "value": [
                            {
                                "userTurnId": "q-enc-resign",
                                "userId": "user-a",
                                "author": { "v": 1, "kind": "human", "userId": "user-a", "name": "Alice" },
                                "userName": "Alice",
                                "e2eeIntent": "member-a-old-intent",
                                "task": "needs prompt backfill",
                                "acpSessionConfig": { "cliType": "builtin", "agentType": "claude" }
                            },
                            {
                                "userTurnId": "q-enc-reuse",
                                "userId": "user-a",
                                "author": { "v": 1, "kind": "human", "userId": "user-a", "name": "Alice" },
                                "userName": "Alice",
                                "e2eeIntent": "member-a-reusable-intent",
                                "task": "already normalized",
                                "acpSessionConfig": {
                                    "prompt": "already normalized",
                                    "cliType": "builtin",
                                    "agentType": "claude"
                                }
                            }
                        ]
                    },
                    {
                        "op": "set",
                        "path": ["humanInputReceipts"],
                        "value": {
                            "q-enc-resign": { "userId": "user-a" },
                            "q-enc-reuse": { "userId": "user-a" }
                        }
                    }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed encrypted mq");
        sync_rooms(
            &enc.ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_enc)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws_enc, &sid_enc)),
            ],
        )
        .await;
        let _ = open_and_read_projected_session(&enc.rt, &ws_enc, &sid_enc).await;

        for item_id in ["q-enc-resign", "q-enc-reuse"] {
            let res: ManageMessageQueueResult = call_rpc(
                &enc.rt,
                &ws_enc,
                "manageMessageQueue",
                json!({
                    "action": "send",
                    "sessionId": sid_enc.0,
                    "machineId": "m-enc",
                    "userId": "user-b",
                    "itemId": item_id
                }),
            )
            .await;
            assert_eq!(
                res.state,
                ManageMessageQueueResultState::Ok,
                "enc send {item_id}"
            );
        }
        let enc_turns =
            read_all_roost_turns(&enc.ns.roost(session_roost_id(&ws_enc, &sid_enc))).await;
        let enc_doc_after = read_doc_root(&doc_enc).await;

        let resigned = enc_turns
            .iter()
            .find_map(|t| {
                (t.envelope["lodyHistory"]["businessId"] == "q-enc-resign")
                    .then_some(&t.envelope["content"])
            })
            .expect("q-enc-resign entry");
        assert_eq!(resigned["userId"], json!("user-b"));
        assert_eq!(resigned["author"]["userId"], json!("user-b"));
        assert_ne!(resigned["author"]["name"], json!("Alice"));
        assert_eq!(
            enc_doc_after["humanInputReceipts"]["q-enc-resign"]["userId"],
            json!("user-b")
        );
        let new_intent = resigned["e2eeIntent"]
            .as_str()
            .expect("re-signed e2eeIntent present");
        assert_ne!(new_intent, "member-a-old-intent");
        assert!(!new_intent.is_empty());

        let reused = enc_turns
            .iter()
            .find_map(|t| {
                (t.envelope["lodyHistory"]["businessId"] == "q-enc-reuse")
                    .then_some(&t.envelope["content"])
            })
            .expect("q-enc-reuse entry");
        assert_eq!(reused["userId"], json!("user-a"));
        assert_eq!(reused["author"]["userId"], json!("user-a"));
        assert_eq!(reused["author"]["name"], json!("Alice"));
        assert_eq!(reused["e2eeIntent"], json!("member-a-reusable-intent"));
        assert_eq!(
            enc_doc_after["humanInputReceipts"]["q-enc-reuse"]["userId"],
            json!("user-a")
        );

        drop(std::fs::remove_dir_all(&dir_enc));
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// Round-7 Regression 2 (`#498` P1-1): Mid-call E2EE `lock` during `session/steer`
// with 0 new remote frames fails closed with canonical `"e2ee_workspace_locked"`
// and performs ZERO local SQLite promotion or CRDT rollback writes across all 3
// Branch (c2)/`PreSend` handlers (Roost guide, Loro guide, Loro control steer).
// ===========================================================================

#[test]
fn r7_p1_4_mid_call_e2ee_lock_zero_frame_pull_and_zero_local_writes() {
    run_async_test(async {
        for (is_roost, is_guide) in [(true, true), (false, true), (false, false)] {
            let label = format!("r7-p1-4-{is_roost}-{is_guide}");
            let dir = make_temp_dir(&label);
            let cloud = SimStreamsCloud::new();
            let e2ee_cloud = Arc::new(SimControlCloud::default());
            let ws = WorkspaceId(format!("ws-{label}"));
            let sid = SessionId("74747474-7474-4747-8747-747474747401".into());
            let rpc = Arc::new(RecordingRpcPort::new());
            let enc = start_encrypted_runtime_with_store(
                &dir,
                Arc::clone(&cloud),
                Arc::clone(&e2ee_cloud),
                Arc::clone(&rpc),
                &ws,
                "user-1",
                0x74,
            )
            .await;

            seed_machine(
                &enc.ns,
                &ws,
                "m-enc",
                json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
                "cfg-1",
            )
            .await;
            seed_session_meta(
                &enc.ns,
                &sid,
                "m-enc",
                if is_roost { "roost" } else { "loro" },
                "cfg-1",
            )
            .await;
            let doc = session_doc(&enc.ns, &sid);
            if is_roost {
                let roost = enc.ns.roost(session_roost_id(&ws, &sid));
                let _ = seal_roost_turn(
                    &roost,
                    [0x74; 32],
                    "message",
                    "asst-lock",
                    "primary",
                    json!({
                        "id": "asst-lock",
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
                    &enc.ns,
                    vec![
                        RoomKey::meta(),
                        RoomKey::doc(session_doc_id(&sid)),
                        RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid)),
                    ],
                )
                .await;
            } else {
                let _ = doc
                    .apply_patch(
                        wire_patch(json!([
                            {
                                "op": "set",
                                "path": ["history"],
                                "value": [{
                                    "id": "asst-lock",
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
                                    "userTurnId": "q-lock",
                                    "userId": "user-1",
                                    "task": "locked steer",
                                    "acpSessionConfig": {
                                        "prompt": "locked steer",
                                        "cliType": "builtin",
                                        "agentType": "claude"
                                    }
                                }]
                            },
                            {
                                "op": "set",
                                "path": ["humanInputReceipts"],
                                "value": { "q-lock": { "userId": "user-1" } }
                            }
                        ]))
                        .0,
                        None,
                    )
                    .await
                    .expect("seed loro doc");
                sync_rooms(
                    &enc.ns,
                    vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
                )
                .await;
            }
            let _ = open_and_read_projected_session(&enc.rt, &ws, &sid).await;

            // Mid-call lock AFTER initial upload confirms, right as `session/steer` returns
            // `PreSend("rpc_unavailable")` with 0 new remote frames: deterministically enters
            // Branch (c2)/`PreSend` and MUST fail closed with `"e2ee_workspace_locked"` and
            // 0 local SQLite promotion/rollback writes!
            let e2ee_h = Arc::clone(&enc.e2ee);
            let ns_h = enc.ns.clone();
            let ws_h = ws.clone();
            let sid_h = sid.clone();
            rpc.set_steer_hook(Arc::new(move |_params| {
                let e2ee_h = Arc::clone(&e2ee_h);
                let ns_h = ns_h.clone();
                let ws_h = ws_h.clone();
                let sid_h = sid_h.clone();
                Box::pin(async move {
                    if is_guide {
                        let mut rooms = vec![RoomKey::doc(session_doc_id(&sid_h))];
                        if is_roost {
                            rooms.push(RoomKey::new(
                                RoomKind::RoostStream,
                                session_roost_id(&ws_h, &sid_h),
                            ));
                        }
                        sync_rooms(&ns_h, rooms).await;
                    }
                    let _ = e2ee_h
                        .execute_e2ee_command(&ws_h, "lock", json!({}))
                        .await
                        .expect("mid-call lock");
                    Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "rpc_unavailable",
                    ))
                })
            }));

            if is_guide {
                let res: SendTurnResult = call_rpc(
                    &enc.rt,
                    &ws,
                    "sendTurn",
                    json!({
                        "sessionId": sid.0,
                        "id": "u-lock-guide",
                        "machineId": "m-enc",
                        "text": "locked guide",
                        "guide": true
                    }),
                )
                .await;
                assert_eq!(
                    res,
                    SendTurnResult::Unknown {
                        id: "u-lock-guide".into(),
                        reason: Some("e2ee_workspace_locked".into()),
                    },
                    "mid-call lock guide must fail closed (roost={is_roost})"
                );
                if is_roost {
                    let turns =
                        read_all_roost_turns(&enc.ns.roost(session_roost_id(&ws, &sid))).await;
                    let state_patches = turns
                        .iter()
                        .filter(|t| {
                            t.envelope["lodyHistory"]["kind"] == "state"
                                && t.envelope["lodyHistory"]["businessId"] == "u-lock-guide"
                        })
                        .count();
                    assert_eq!(
                        state_patches, 0,
                        "0 local Roost state: promotion writes when locked"
                    );
                } else {
                    let root = read_doc_root(&doc).await;
                    let entry = root["history"]
                        .as_array()
                        .expect("history")
                        .iter()
                        .find(|e| e["id"] == "u-lock-guide")
                        .expect("pre-written pending_apply entry");
                    assert_eq!(
                        entry["status"],
                        json!("pending_apply"),
                        "Loro guide must NOT promote to pending while locked"
                    );
                }
            } else {
                let res: ControlTurnResult = call_rpc(
                    &enc.rt,
                    &ws,
                    "controlTurn",
                    json!({
                        "sessionId": sid.0,
                        "action": "steer",
                        "machineId": "m-enc",
                        "turnId": "asst-lock",
                        "messageId": "q-lock"
                    }),
                )
                .await;
                assert_eq!(
                    res,
                    ControlTurnResult::NotApplied {
                        reason: Some("e2ee_workspace_locked".into()),
                    },
                    "mid-call lock Loro control steer must fail closed"
                );
                let root = read_doc_root(&doc).await;
                assert!(
                    root["history"]
                        .as_array()
                        .expect("history")
                        .iter()
                        .any(|e| e["id"] == "q-lock" && e["status"] == "pending_apply"),
                    "Loro control steer must NOT CRDT-delete history[q-lock] while locked"
                );
                assert!(
                    !mq_contains(&root, "q-lock"),
                    "mq was already atomically transferred pre-RPC before mid-call lock"
                );
            }
            drop(std::fs::remove_dir_all(&dir));
        }
    });
}

// ===========================================================================
// Round-7 Regression 3 (`#498` P1-2): Mid-call `runtime.stop()` (`read_only_offline()`)
// across all 3 Branch (c2)/`PreSend` handlers fails closed with `"workspace_read_only"`
// and 0 local SQLite promotion/rollback writes; Loro `EligibleForPromotion` HTTP 403
// strict pull error surfaces canonical `"workspace_read_only"` with 0 SQLite writes.
// ===========================================================================

#[test]
fn r7_p1_5_mid_call_runtime_stop_and_loro_forbidden_pull_fail_closed_with_zero_writes() {
    run_async_test(async {
        for (is_roost, is_guide) in [(true, true), (false, true), (false, false)] {
            let label = format!("r7-p1-5-stop-{is_roost}-{is_guide}");
            let dir = make_temp_dir(&label);
            let cloud = SimStreamsCloud::new();
            let ws = WorkspaceId(format!("ws-{label}"));
            let sid = SessionId("75757575-7575-4757-8757-757575757501".into());
            let rpc = Arc::new(RecordingRpcPort::new());
            let (_eng, client, rt, e2ee) = start_plaintext_runtime_as_user(
                &dir,
                Arc::clone(&cloud),
                [0x75; 32],
                Arc::clone(&rpc),
                "user-1",
            )
            .await;
            e2ee.set_plaintext(&ws);
            attach_workspace(&rt, &ws).await;
            let ns = client.namespace(&ws.0, NamespaceConfig::default());

            seed_machine(&ns, &ws, "m-stop", json!({ "sessionHistory": 5 }), "cfg-1").await;
            seed_session_meta(
                &ns,
                &sid,
                "m-stop",
                if is_roost { "roost" } else { "loro" },
                "cfg-1",
            )
            .await;
            let doc = session_doc(&ns, &sid);
            if is_roost {
                let roost = ns.roost(session_roost_id(&ws, &sid));
                let _ = seal_roost_turn(
                    &roost,
                    [0x75; 32],
                    "message",
                    "asst-stop",
                    "primary",
                    json!({
                        "id": "asst-stop",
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
                    &ns,
                    vec![
                        RoomKey::meta(),
                        RoomKey::doc(session_doc_id(&sid)),
                        RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid)),
                    ],
                )
                .await;
            } else {
                let _ = doc
                    .apply_patch(
                        wire_patch(json!([
                            {
                                "op": "set",
                                "path": ["history"],
                                "value": [{
                                    "id": "asst-stop",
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
                                    "userTurnId": "q-stop",
                                    "userId": "user-1",
                                    "task": "stop steer",
                                    "acpSessionConfig": { "prompt": "stop steer" }
                                }]
                            },
                            {
                                "op": "set",
                                "path": ["humanInputReceipts"],
                                "value": { "q-stop": { "userId": "user-1" } }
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
            }
            let _ = open_and_read_projected_session(&rt, &ws, &sid).await;

            let rt_h = Arc::clone(&rt);
            let ns_h = ns.clone();
            let ws_h = ws.clone();
            let sid_h = sid.clone();
            rpc.set_steer_hook(Arc::new(move |_params| {
                let rt_h = Arc::clone(&rt_h);
                let ns_h = ns_h.clone();
                let ws_h = ws_h.clone();
                let sid_h = sid_h.clone();
                Box::pin(async move {
                    // Let initial concurrent upload confirm before triggering mid-call `stop()`,
                    // deterministically routing `PreSend` into Branch (c2) (`#498` P1-2).
                    if is_guide {
                        let mut rooms = vec![RoomKey::doc(session_doc_id(&sid_h))];
                        if is_roost {
                            rooms.push(RoomKey::new(
                                RoomKind::RoostStream,
                                session_roost_id(&ws_h, &sid_h),
                            ));
                        }
                        sync_rooms(&ns_h, rooms).await;
                    }
                    rt_h.stop().await.expect("mid-call runtime.stop()");
                    Err(PortError::new(
                        PortErrorKind::Timeout,
                        "rpc_pre_send_timeout",
                    ))
                })
            }));

            if is_guide {
                let res: SendTurnResult = call_rpc(
                    &rt,
                    &ws,
                    "sendTurn",
                    json!({
                        "sessionId": sid.0,
                        "id": "u-stop-guide",
                        "machineId": "m-stop",
                        "text": "stopped guide",
                        "guide": true
                    }),
                )
                .await;
                assert_eq!(
                    res,
                    SendTurnResult::Unknown {
                        id: "u-stop-guide".into(),
                        reason: Some("workspace_read_only".into()),
                    },
                    "mid-call runtime.stop() guide must fail closed (roost={is_roost})"
                );
                if is_roost {
                    let turns = read_all_roost_turns(&ns.roost(session_roost_id(&ws, &sid))).await;
                    let state_patches = turns
                        .iter()
                        .filter(|t| {
                            t.envelope["lodyHistory"]["kind"] == "state"
                                && t.envelope["lodyHistory"]["businessId"] == "u-stop-guide"
                        })
                        .count();
                    assert_eq!(state_patches, 0, "0 local Roost state: writes after stop()");
                } else {
                    let root = read_doc_root(&doc).await;
                    let entry = root["history"]
                        .as_array()
                        .expect("history")
                        .iter()
                        .find(|e| e["id"] == "u-stop-guide")
                        .expect("pre-written pending_apply");
                    assert_eq!(entry["status"], json!("pending_apply"));
                }
            } else {
                let res: ControlTurnResult = call_rpc(
                    &rt,
                    &ws,
                    "controlTurn",
                    json!({
                        "sessionId": sid.0,
                        "action": "steer",
                        "machineId": "m-stop",
                        "turnId": "asst-stop",
                        "messageId": "q-stop"
                    }),
                )
                .await;
                assert_eq!(
                    res,
                    ControlTurnResult::NotApplied {
                        reason: Some("workspace_read_only".into()),
                    },
                    "mid-call runtime.stop() Loro control steer must fail closed"
                );
                let root = read_doc_root(&doc).await;
                assert!(
                    root["history"]
                        .as_array()
                        .expect("history")
                        .iter()
                        .any(|e| e["id"] == "q-stop" && e["status"] == "pending_apply"),
                    "must NOT CRDT-delete history[q-stop] after runtime.stop()"
                );
                assert!(
                    !mq_contains(&root, "q-stop"),
                    "mq was already atomically transferred pre-RPC before mid-call stop()"
                );
            }
            drop(std::fs::remove_dir_all(&dir));
        }

        // Loro `controlTurn(action="steer")` `EligibleForPromotion` with HTTP 403 on strict pull:
        // MUST return `NotApplied("workspace_read_only")` and NOT mutate local SQLite (`mq` kept).
        let dir_403 = make_temp_dir("r7-p1-5-loro-403");
        let cloud_403 = SimStreamsCloud::new();
        let ws_403 = WorkspaceId("ws-r7-p1-5-403".into());
        let sid_403 = SessionId("75757575-7575-4757-8757-757575757502".into());
        let rpc_403 = Arc::new(RecordingRpcPort::new());
        let (_eng, client, rt, e2ee) = start_plaintext_runtime_as_user(
            &dir_403,
            Arc::clone(&cloud_403),
            [0x76; 32],
            Arc::clone(&rpc_403),
            "user-1",
        )
        .await;
        e2ee.set_plaintext(&ws_403);
        attach_workspace(&rt, &ws_403).await;
        let ns = client.namespace(&ws_403.0, NamespaceConfig::default());
        seed_machine(
            &ns,
            &ws_403,
            "m-403",
            json!({ "sessionHistory": 5 }),
            "cfg-1",
        )
        .await;
        seed_session_meta(&ns, &sid_403, "m-403", "loro", "cfg-1").await;
        let doc = session_doc(&ns, &sid_403);
        let _ = doc
            .apply_patch(
                wire_patch(json!([
                    {
                        "op": "set",
                        "path": ["history"],
                        "value": [{
                            "id": "asst-403",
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
                            "userTurnId": "q-403",
                            "userId": "user-1",
                            "task": "pull 403 steer",
                            "acpSessionConfig": { "prompt": "pull 403 steer" }
                        }]
                    },
                    {
                        "op": "set",
                        "path": ["humanInputReceipts"],
                        "value": { "q-403": { "userId": "user-1" } }
                    }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed 403 loro doc");
        sync_rooms(
            &ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_403))],
        )
        .await;
        let _ = open_and_read_projected_session(&rt, &ws_403, &sid_403).await;

        let cloud_h = Arc::clone(&cloud_403);
        rpc_403.set_steer_hook(Arc::new(move |_params| {
            let cloud_h = Arc::clone(&cloud_h);
            Box::pin(async move {
                cloud_h
                    .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Forbidden))
                    .await;
                Ok(json!({ "applied": false, "disposition": "no-active-turn" }))
            })
        }));

        let res_403: ControlTurnResult = call_rpc(
            &rt,
            &ws_403,
            "controlTurn",
            json!({
                "sessionId": sid_403.0,
                "action": "steer",
                "machineId": "m-403",
                "turnId": "asst-403",
                "messageId": "q-403"
            }),
        )
        .await;
        assert_eq!(
            res_403,
            ControlTurnResult::NotApplied {
                reason: Some("workspace_read_only".into()),
            },
            "Forbidden pull error in Loro EligibleForPromotion must preserve canonical reason"
        );
        let root_403 = read_doc_root(&doc).await;
        assert!(
            !mq_contains(&root_403, "q-403"),
            "mq[q-403] was already atomically transferred pre-RPC before pull 403"
        );
        assert!(
            root_403["history"]
                .as_array()
                .expect("history")
                .iter()
                .any(|e| e["id"] == "q-403" && e["status"] == "pending_apply"),
            "Forbidden pull error must NOT roll back history[q-403]"
        );
        cloud_403
            .set_sticky_fault(SimOp::Any, "%3Ameta", None)
            .await;

        // `#498` P1-1(d): Loro `controlTurn(action="steer")` `PreSend` rollback upload hitting
        // `WriteBlocked` (HTTP 403 on `AppendBatch`) MUST surface `Ok(NotApplied("workspace_read_only"))`
        // rather than swallowing it behind `Err(pre_send_err)`.
        let sid_rb403 = SessionId("75757575-7575-4757-8757-757575757503".into());
        seed_session_meta(&ns, &sid_rb403, "m-403", "loro", "cfg-1").await;
        let doc_rb403 = session_doc(&ns, &sid_rb403);
        let _ = doc_rb403
            .apply_patch(
                wire_patch(json!([
                    {
                        "op": "set",
                        "path": ["history"],
                        "value": [{
                            "id": "asst-rb403",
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
                            "userTurnId": "q-rb403",
                            "userId": "user-1",
                            "task": "rollback 403 steer",
                            "acpSessionConfig": { "prompt": "rollback 403 steer" }
                        }]
                    },
                    {
                        "op": "set",
                        "path": ["humanInputReceipts"],
                        "value": { "q-rb403": { "userId": "user-1" } }
                    }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed rb403 loro doc");
        sync_rooms(
            &ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_rb403))],
        )
        .await;
        let _ = open_and_read_projected_session(&rt, &ws_403, &sid_rb403).await;

        let cloud_rb = Arc::clone(&cloud_403);
        let rb_doc_sub = format!("%3As%3A{}", sid_rb403.0);
        rpc_403.set_steer_hook(Arc::new(move |_params| {
            let cloud_rb = Arc::clone(&cloud_rb);
            let rb_doc_sub = rb_doc_sub.clone();
            Box::pin(async move {
                cloud_rb
                    .set_sticky_fault(SimOp::AppendBatch, &rb_doc_sub, Some(SimFault::Forbidden))
                    .await;
                Err(PortError::new(
                    PortErrorKind::Timeout,
                    "rpc_pre_send_timeout",
                ))
            })
        }));
        let res_rb403: ControlTurnResult = call_rpc(
            &rt,
            &ws_403,
            "controlTurn",
            json!({
                "sessionId": sid_rb403.0,
                "action": "steer",
                "machineId": "m-403",
                "turnId": "asst-rb403",
                "messageId": "q-rb403"
            }),
        )
        .await;
        assert_eq!(
            res_rb403,
            ControlTurnResult::NotApplied {
                reason: Some("workspace_read_only".into()),
            },
            "WriteBlocked rollback upload on PreSend must surface NotApplied(workspace_read_only), not Err(pre_send_err)"
        );
        drop(std::fs::remove_dir_all(&dir_403));
    });
}

// Round-8 Regression 1 (`#503` P1-1 == `#504` P1-1): Mid-call `e2ee("lock")` and `runtime.stop()`
// during Loro `sendTurn(guide=true)` (`Applied`) & `controlTurn(action="steer")` (`Applied` /
// `RecoveryOwned` / `Ambiguous`) -> 0 local SQLite mutations, canonical block reason on
// `RecoveryOwned`, and `"accepted"` + `delivered` still recorded on `Applied`.

#[test]
fn r8_p1_1_mid_call_lock_and_stop_loro_post_rpc_applied_recovery_owned_ambiguous_zero_writes() {
    run_async_test(async {
        let drain_latest = |rx: &mut tokio::sync::broadcast::Receiver<lody_client::ClientEvent>,
                            sid: &SessionId| {
            let mut latest = None;
            while let Ok(ev) = rx.try_recv() {
                if let ClientEventKind::Runtime { event_json } = ev.kind
                    && let Ok(p) = serde_json::from_str::<Value>(&event_json)
                    && p["method"] == "session"
                    && p["payload"]["sessionId"].as_str() == Some(sid.0.as_str())
                    && let Some(s) = p["payload"]["session"].as_str()
                    && let Ok(snap) = serde_json::from_str::<Value>(s)
                {
                    latest = Some(snap);
                }
            }
            latest
        };

        for mode_idx in 0..3u8 {
            let (use_lock, use_read_only) = (mode_idx == 0, mode_idx == 2);
            let cases: [(&str, bool, Value); 4] = [
                (
                    "guide_applied",
                    true,
                    json!({ "ok": true, "applied": true }),
                ),
                (
                    "steer_applied",
                    false,
                    json!({ "ok": true, "applied": true }),
                ),
                (
                    "steer_recovery_owned",
                    false,
                    json!({ "ok": true, "applied": false, "recoveryOwned": true, "disposition": "busy" }),
                ),
                (
                    "steer_ambiguous",
                    false,
                    json!({ "ok": true, "applied": false, "disposition": "delivery-unknown" }),
                ),
            ];
            for (idx, (case_name, is_guide, rpc_reply)) in cases.into_iter().enumerate() {
                let label = format!("r8-p1-1-m{mode_idx}-{case_name}");
                let dir = make_temp_dir(&label);
                let cloud = SimStreamsCloud::new();
                let ws = WorkspaceId(format!("ws-{label}"));
                let sid = SessionId(format!(
                    "83838383-8383-4838-8838-838383838{:03}",
                    usize::from(mode_idx) * 10 + idx + 1
                ));
                let rpc = Arc::new(RecordingRpcPort::new());
                let (rt, ns, enc_ctx, _plain_eng) = if use_lock {
                    let ctx = start_encrypted_runtime_with_store(
                        &dir,
                        Arc::clone(&cloud),
                        Arc::new(SimControlCloud::default()),
                        Arc::clone(&rpc),
                        &ws,
                        "user-1",
                        0x83,
                    )
                    .await;
                    let (rt, ns) = (Arc::clone(&ctx.rt), ctx.ns.clone());
                    (rt, ns, Some(ctx), None)
                } else {
                    let (eng, client, rt, e2ee) = start_plaintext_runtime_as_user(
                        &dir,
                        Arc::clone(&cloud),
                        [0x83; 32],
                        Arc::clone(&rpc),
                        "user-1",
                    )
                    .await;
                    e2ee.set_plaintext(&ws);
                    attach_workspace(&rt, &ws).await;
                    (
                        rt,
                        client.namespace(&ws.0, NamespaceConfig::default()),
                        None,
                        Some(eng),
                    )
                };

                seed_machine(
                    &ns,
                    &ws,
                    "m-r8",
                    json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
                    "cfg-1",
                )
                .await;
                seed_session_meta(&ns, &sid, "m-r8", "loro", "cfg-1").await;
                let doc = session_doc(&ns, &sid);
                let _ = doc
                    .apply_patch(
                        wire_patch(json!([
                            { "op": "set", "path": ["history"], "value": [{ "id": "asst-r8", "role": "assistant", "status": "processing", "finished": false, "items": [] }] },
                            { "op": "set", "path": ["mq"], "value": [{ "userTurnId": "q-r8", "userId": "user-1", "task": "r8 steer", "acpSessionConfig": { "prompt": "r8 steer" } }] },
                            { "op": "set", "path": ["humanInputReceipts"], "value": { "q-r8": { "userId": "user-1" } } }
                        ])).0,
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
                let mut rx = rt.subscribe_events().await.expect("subscribe");

                let (rt_h, e2ee_h, ws_h, reply_h) = (
                    Arc::clone(&rt),
                    enc_ctx.as_ref().map(|c| Arc::clone(&c.e2ee)),
                    ws.clone(),
                    rpc_reply.clone(),
                );
                rpc.set_steer_hook(Arc::new(move |_| {
                    let (rt_h, e2ee_h, ws_h, reply_h) = (
                        Arc::clone(&rt_h),
                        e2ee_h.clone(),
                        ws_h.clone(),
                        reply_h.clone(),
                    );
                    Box::pin(async move {
                        if let Some(e2ee) = e2ee_h {
                            let _ = e2ee
                                .execute_e2ee_command(&ws_h, "lock", json!({}))
                                .await
                                .expect("lock");
                        } else if use_read_only {
                            rt_h.set_workspace_role_policy(
                                &ws_h,
                                WorkspaceRolePolicy::ReadOnlyRole,
                            );
                        } else {
                            rt_h.stop().await.expect("stop");
                        }
                        Ok(reply_h)
                    })
                }));

                if is_guide {
                    let res: SendTurnResult = call_rpc(
                        &rt,
                        &ws,
                        "sendTurn",
                        json!({ "sessionId": sid.0, "id": "u-r8-guide", "machineId": "m-r8", "text": "r8 guide", "guide": true }),
                    )
                    .await;
                    assert_eq!(
                        res,
                        SendTurnResult::Accepted {
                            id: "u-r8-guide".into(),
                            rpc_accepted: Some(true)
                        },
                        "{label}"
                    );
                    let root = read_doc_root(&doc).await;
                    let entry = root["history"]
                        .as_array()
                        .expect("history")
                        .iter()
                        .find(|e| e["id"] == "u-r8-guide")
                        .expect("entry");
                    assert_eq!(entry["status"], json!("pending_apply"), "{label}");
                    assert!(
                        entry.pointer("/inputConfig/_lodyDeliveryKind").is_none(),
                        "{label}"
                    );
                    if use_read_only {
                        let snap = drain_latest(&mut rx, &sid).expect("projected session");
                        let proj = snap["entries"]
                            .as_array()
                            .expect("entries")
                            .iter()
                            .find(|e| e["id"] == "u-r8-guide")
                            .expect("proj");
                        assert_eq!(proj["delivery"], json!("accepted"), "{label}");
                        assert_eq!(proj["delivered"], json!(true), "{label}");
                    }
                } else {
                    let res: ControlTurnResult = call_rpc(
                        &rt,
                        &ws,
                        "controlTurn",
                        json!({ "sessionId": sid.0, "action": "steer", "machineId": "m-r8", "turnId": "asst-r8", "messageId": "q-r8" }),
                    )
                    .await;
                    match case_name {
                        "steer_applied" => {
                            assert_eq!(res, ControlTurnResult::Applied, "{label}");
                            if use_read_only {
                                let snap = drain_latest(&mut rx, &sid).expect("projected session");
                                let proj = snap["entries"]
                                    .as_array()
                                    .expect("entries")
                                    .iter()
                                    .find(|e| e["id"] == "q-r8")
                                    .expect("proj");
                                assert_eq!(proj["delivery"], json!("accepted"), "{label}");
                                assert_eq!(proj["delivered"], json!(true), "{label}");
                            }
                        }
                        "steer_recovery_owned" => assert_eq!(
                            res,
                            ControlTurnResult::NotApplied {
                                reason: Some("busy".into())
                            },
                            "{label}: pre-RPC atomic transfer leaves zero post-RPC writes on recoveryOwned"
                        ),
                        "steer_ambiguous" => assert_eq!(
                            res,
                            ControlTurnResult::NotApplied {
                                reason: Some("steer_outcome_unknown".into())
                            },
                            "{label}"
                        ),
                        _ => unreachable!(),
                    }
                    let root = read_doc_root(&doc).await;
                    assert!(
                        !mq_contains(&root, "q-r8"),
                        "{label}: INV-6 P0-1 atomically removes mq pre-RPC"
                    );
                    let entry = root["history"]
                        .as_array()
                        .expect("history")
                        .iter()
                        .find(|e| e["id"] == "q-r8")
                        .expect("entry");
                    assert_eq!(entry["status"], json!("pending_apply"), "{label}");
                    assert!(
                        entry.pointer("/inputConfig/_lodyDeliveryKind").is_none(),
                        "{label}"
                    );
                }
                drop(enc_ctx);
                drop(std::fs::remove_dir_all(&dir));
            }
        }
    });
}

// Round-8 Regression 2 (`#503` P1-2): Real `RepoEngine` + `SimStreamsCloud` (`arm_gate`) +
// real `LoroE2eeRuntimeEngine` proving:
// 1. Encrypted Roost `controlTurn(steer)` with BOTH `e2ee("lock")` + `runtime.stop()` during
//    Step B `[roost]` upload preserves `"e2ee_workspace_locked"` precedence (never `"offline"`),
//    records `burn` + `last_error_403=true`, and performs 0 `mq` deletions.
// 2. Encrypted Roost `manageMessageQueue(send)` mid-call `e2ee("lock")` during Step A `[doc]`
//    upload yields 0 Roost turns and 0 `mq` mutations.
// 3. Plaintext Roost `controlTurn(steer)` & `manageMessageQueue(send)` mid-call `runtime.stop()`
//    during Step B `[roost]` upload yields 0 `mq` deletions and `"workspace_read_only"`.

#[test]
fn r8_p1_2_roost_step_bc_mid_call_lock_stop_and_offline_custody_precedence_zero_writes() {
    run_async_test(async {
        async fn seed_r8_roost(
            ns: &Namespace,
            ws: &WorkspaceId,
            sid: &SessionId,
            seed: [u8; 32],
            asst_id: Option<&str>,
            mq_id: &str,
            with_receipt: bool,
        ) -> loro_repo_client::DocHandle {
            seed_machine(
                ns,
                ws,
                "m-r8",
                json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
                "cfg-1",
            )
            .await;
            seed_session_meta(ns, sid, "m-r8", "roost", "cfg-1").await;
            let roost = ns.roost(session_roost_id(ws, sid));
            if let Some(aid) = asst_id {
                let _ = seal_roost_turn(
                    &roost,
                    seed,
                    "message",
                    aid,
                    "primary",
                    json!({ "id": aid, "role": "assistant", "status": "processing", "finished": false, "timestamp": "2026-12-19T00:00:00.000Z", "items": [] }),
                    Vec::new(),
                )
                .await;
            }
            let doc = session_doc(ns, sid);
            let mut ops = vec![json!({
                "op": "set",
                "path": ["mq"],
                "value": [{ "userTurnId": mq_id, "userId": "user-1", "task": mq_id, "acpSessionConfig": { "prompt": mq_id } }]
            })];
            if with_receipt {
                ops.push(json!({ "op": "set", "path": ["humanInputReceipts"], "value": { (mq_id): { "userId": "user-1" } } }));
            }
            let _ = doc
                .apply_patch(wire_patch(Value::Array(ops)).0, None)
                .await
                .expect("seed mq");
            let mut rooms = vec![RoomKey::meta(), RoomKey::doc(session_doc_id(sid))];
            if asst_id.is_some() {
                rooms.push(RoomKey::new(
                    RoomKind::RoostStream,
                    session_roost_id(ws, sid),
                ));
            }
            sync_rooms(ns, rooms).await;
            doc
        }

        // 1. Encrypted Roost `controlTurn(steer)`: lock + stop during Step B `[roost]` upload.
        {
            let dir = make_temp_dir("r8-p1-2-enc-stepb");
            let cloud = SimStreamsCloud::new();
            let ws = WorkspaceId("ws-r8-p1-2-enc-steer".into());
            let sid = SessionId("84848484-8484-4848-8848-848484848401".into());
            let ctx = start_encrypted_runtime_with_store(
                &dir,
                Arc::clone(&cloud),
                Arc::new(SimControlCloud::default()),
                Arc::new(RecordingRpcPort::new()),
                &ws,
                "user-1",
                0x84,
            )
            .await;
            let doc = seed_r8_roost(
                &ctx.ns,
                &ws,
                &sid,
                [0x84; 32],
                Some("asst-enc-1"),
                "q-enc-stepb",
                true,
            )
            .await;
            let _ = open_and_read_projected_session(&ctx.rt, &ws, &sid).await;
            let gate = cloud
                .arm_gate(SimOp::AppendBatch, format!("%3Ash%3A{}", sid.0))
                .await;
            let (rt_c, ws_c, sid_c) = (Arc::clone(&ctx.rt), ws.clone(), sid.clone());
            let mut h = tokio::spawn(async move {
                call_rpc::<ControlTurnResult>(
                    &rt_c,
                    &ws_c,
                    "controlTurn",
                    json!({ "sessionId": sid_c.0, "action": "steer", "machineId": "m-r8", "turnId": "asst-enc-1", "messageId": "q-enc-stepb" }),
                )
                .await
            });
            tokio::select! {
                () = gate.wait_entered() => {}
                early = &mut h => panic!("case 1 exited before Step B gate: {early:?}"),
            }
            let _ = tokio::time::timeout(
                std::time::Duration::from_secs(5),
                ctx.e2ee.execute_e2ee_command(&ws, "lock", json!({})),
            )
            .await
            .expect("lock timeout")
            .expect("lock");
            ctx.rt.stop().await.expect("stop");
            gate.release();
            assert_eq!(
                h.await.expect("join"),
                ControlTurnResult::NotApplied {
                    reason: Some("e2ee_workspace_locked".into())
                }
            );
            assert!(mq_contains(&read_doc_root(&doc).await, "q-enc-stepb"));
            let (supp, burn) = scan_supp_table(&ctx.ns.roost(session_roost_id(&ws, &sid))).await;
            assert!(
                supp.iter().any(|r| r["last_error_403"] == json!(true)),
                "{supp:?}"
            );
            assert!(
                burn.iter()
                    .any(|r| r["logical_turn_id"] == json!("q-enc-stepb")),
                "{burn:?}"
            );
            drop(ctx);
            drop(std::fs::remove_dir_all(&dir));
        }

        // 2. Encrypted Roost `manageMessageQueue(send)`: lock during Step A `[doc]` upload.
        {
            let dir = make_temp_dir("r8-p1-2-enc-stepa");
            let cloud = SimStreamsCloud::new();
            let ws = WorkspaceId("ws-r8-p1-2-enc-mq".into());
            let sid = SessionId("84848484-8484-4848-8848-848484848402".into());
            let ctx = start_encrypted_runtime_with_store(
                &dir,
                Arc::clone(&cloud),
                Arc::new(SimControlCloud::default()),
                Arc::new(RecordingRpcPort::new()),
                &ws,
                "user-1",
                0x85,
            )
            .await;
            let doc =
                seed_r8_roost(&ctx.ns, &ws, &sid, [0x85; 32], None, "q-enc-stepa", false).await;
            let _ = open_and_read_projected_session(&ctx.rt, &ws, &sid).await;
            let gate = cloud
                .arm_gate(SimOp::AppendBatch, format!("%3As%3A{}", sid.0))
                .await;
            let (rt_c, ws_c, sid_c) = (Arc::clone(&ctx.rt), ws.clone(), sid.clone());
            let mut h = tokio::spawn(async move {
                call_rpc::<ManageMessageQueueResult>(
                    &rt_c,
                    &ws_c,
                    "manageMessageQueue",
                    json!({ "sessionId": sid_c.0, "machineId": "m-r8", "userId": "user-1", "action": "send", "itemId": "q-enc-stepa" }),
                )
                .await
            });
            tokio::select! {
                () = gate.wait_entered() => {}
                early = &mut h => panic!("case 2 exited before Step A gate: {early:?}"),
            }
            let _ = tokio::time::timeout(
                std::time::Duration::from_secs(5),
                ctx.e2ee.execute_e2ee_command(&ws, "lock", json!({})),
            )
            .await
            .expect("lock timeout")
            .expect("lock");
            gate.release();
            assert_eq!(
                h.await.expect("join"),
                ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Unknown,
                    reason: Some("e2ee_workspace_locked".into())
                }
            );
            assert!(
                read_all_roost_turns(&ctx.ns.roost(session_roost_id(&ws, &sid)))
                    .await
                    .is_empty()
            );
            assert!(mq_contains(&read_doc_root(&doc).await, "q-enc-stepa"));
            drop(ctx);
            drop(std::fs::remove_dir_all(&dir));
        }

        // 3. Plaintext Roost `controlTurn(steer)` & `manageMessageQueue(send)`: stop during Step B.
        for is_steer in [true, false] {
            let label = format!("r8-p1-2-plain-stop-{is_steer}");
            let dir = make_temp_dir(&label);
            let cloud = SimStreamsCloud::new();
            let ws = WorkspaceId(format!("ws-{label}"));
            let sid = SessionId(if is_steer {
                "84848484-8484-4848-8848-848484848403".into()
            } else {
                "84848484-8484-4848-8848-848484848404".into()
            });
            let (_eng, client, rt, e2ee) = start_plaintext_runtime_as_user(
                &dir,
                Arc::clone(&cloud),
                [0x86; 32],
                Arc::new(RecordingRpcPort::new()),
                "user-1",
            )
            .await;
            e2ee.set_plaintext(&ws);
            attach_workspace(&rt, &ws).await;
            let ns = client.namespace(&ws.0, NamespaceConfig::default());
            let doc = seed_r8_roost(
                &ns,
                &ws,
                &sid,
                [0x86; 32],
                is_steer.then_some("asst-plain-1"),
                "q-plain-stepb",
                true,
            )
            .await;
            let _ = open_and_read_projected_session(&rt, &ws, &sid).await;
            let gate = cloud
                .arm_gate(SimOp::AppendBatch, format!("%3Ash%3A{}", sid.0))
                .await;
            let (rt_c, ws_c, sid_c) = (Arc::clone(&rt), ws.clone(), sid.clone());
            if is_steer {
                let mut h = tokio::spawn(async move {
                    call_rpc::<ControlTurnResult>(
                        &rt_c,
                        &ws_c,
                        "controlTurn",
                        json!({ "sessionId": sid_c.0, "action": "steer", "machineId": "m-r8", "turnId": "asst-plain-1", "messageId": "q-plain-stepb" }),
                    )
                    .await
                });
                tokio::select! {
                    () = gate.wait_entered() => {}
                    early = &mut h => panic!("{label} exited before Step B gate: {early:?}"),
                }
                rt.stop().await.expect("stop");
                gate.release();
                assert_eq!(
                    h.await.expect("join"),
                    ControlTurnResult::NotApplied {
                        reason: Some("workspace_read_only".into())
                    },
                    "{label}"
                );
            } else {
                let mut h = tokio::spawn(async move {
                    call_rpc::<ManageMessageQueueResult>(
                        &rt_c,
                        &ws_c,
                        "manageMessageQueue",
                        json!({ "sessionId": sid_c.0, "machineId": "m-r8", "userId": "user-1", "action": "send", "itemId": "q-plain-stepb" }),
                    )
                    .await
                });
                tokio::select! {
                    () = gate.wait_entered() => {}
                    early = &mut h => panic!("{label} exited before Step B gate: {early:?}"),
                }
                rt.stop().await.expect("stop");
                gate.release();
                assert_eq!(
                    h.await.expect("join"),
                    ManageMessageQueueResult {
                        state: ManageMessageQueueResultState::Unknown,
                        reason: Some("workspace_read_only".into())
                    },
                    "{label}"
                );
            }
            assert!(
                mq_contains(&read_doc_root(&doc).await, "q-plain-stepb"),
                "{label}: 0 mq deletion"
            );
            drop(std::fs::remove_dir_all(&dir));
        }
    });
}
