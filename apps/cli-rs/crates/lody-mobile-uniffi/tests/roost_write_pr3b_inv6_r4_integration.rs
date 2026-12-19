//! Real-`RepoEngine` + `SimStreamsCloud` + real `LoroE2eeRuntimeEngine` integration tests for
//! Round-4 blind-audit (`#605`) `INV-6` `sendTurn` duplicate-ID replay regressions:
//! - `#605` P1-1: Unordered `latestUserMsgId != turn_id` MUST NOT strand confirmed pending turns
//!   on Roost or Loro when an earlier turn `u0` already completed; Roost confirmed `pending_apply`
//!   replays MUST steer (when `guide=true` + active target) or promote `pending_apply -> pending`
//!   via same-primary `state:` patch (when `!guide` or no active target).
//! - `#605` P1-2: Symmetric Loro duplicate-ID pre-inspection BEFORE `active_target`: settled
//!   `u1` (`guide=true`, no receipt) short-circuits with 0 `:s:<sid>`/`:meta` writes & 0 RPCs;
//!   `processing` Loro turns return `Accepted { rpc_accepted: Some(false) }` (never `Queued`);
//!   active `pending` history turns force `is_queued = false`; `pending_apply` without active
//!   target or `!guide` promotes `pending_apply -> pending` (never appends to `mq`).
//! - `#605` P1-3: Roost `PendingUpload` replay (both normal and `pending_apply`) NEVER falls
//!   through to `should_queue_roost_send_turn` / `:s:<sid>.mq` even when the session becomes busy
//!   or `queue: true` is passed.

#[allow(dead_code)]
mod pr3b_support;

use std::sync::Arc;

use lody_client::LodyClientPort;
use lody_mobile_projection::{
    ControlTurnResult, RetryPendingInputResult, RetryPendingInputState, SendTurnResult,
};
use lody_ports::{SessionId, WorkspaceId};
use loro_e2ee::SimControlCloud;
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{RoomKey, RoomKind};
use loro_repo_engine::{SimFault, SimOp, SimStreamsCloud};
use serde_json::{Value, json};

use pr3b_support::{
    RecordingRpcPort, call_rpc, load_session_meta_fields, make_temp_dir,
    pair_encrypted_peer_runtime, read_all_roost_turns, read_doc_root, run_async_test,
    scan_supp_table, seal_roost_turn, seed_machine, seed_session_doc_mq, seed_session_meta,
    session_doc, session_doc_id, session_roost_id, start_encrypted_runtime_with_store, sync_rooms,
    sync_roost, wire_patch, wire_val,
};

fn mq_contains(doc: &Value, item_id: &str) -> bool {
    doc.get("mq")
        .and_then(Value::as_array)
        .is_some_and(|mq| mq.iter().any(|e| e["userTurnId"].as_str() == Some(item_id)))
}

// ===========================================================================
// 1. `#605` P1-1 (Roost): Completed `u0` + confirmed pending `u1` retrying after
//    `:meta` 503 MUST publish `:meta.latestUserMsgId = "u1"` & dispatch `u1`,
//    NOT strand `u1` with `rpc_accepted: Some(false)`. Also covers Roost
//    confirmed `pending_apply` replay (both `guide=true` w/ active target and
//    `guide=false` / idle promotion via `state:` patch).
// ===========================================================================

#[test]
fn inv6_r4_p1_1_roost_completed_u0_then_confirmed_u1_retry_publishes_meta_and_dispatches() {
    run_async_test(async {
        let dir = make_temp_dir("r4-p1-1-roost");
        let dir_a = dir.join("peer-a");
        let dir_b = dir.join("peer-b");
        std::fs::create_dir_all(&dir_a).expect("mkdir a");
        std::fs::create_dir_all(&dir_b).expect("mkdir b");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let rpc = Arc::new(RecordingRpcPort::new());
        let rpc_b = Arc::new(RecordingRpcPort::new());
        let ws = WorkspaceId("ws-r4-p1-1-roost".into());
        let sid = SessionId("99000000-0000-4990-8990-000000000101".into());
        let sid_pa = SessionId("99000000-0000-4990-8990-000000000102".into());

        let ctx = start_encrypted_runtime_with_store(
            &dir_a,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc),
            &ws,
            "user-1",
            0x41,
        )
        .await;
        let ctx_b = pair_encrypted_peer_runtime(
            &dir_b,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc_b),
            &ws,
            &ctx.e2ee,
            "user-1",
            0x41,
        )
        .await;
        seed_machine(
            &ctx.ns,
            &ws,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;

        // --- Part (a): Direct confirmed `pending` turn `u1` after completed `u0` ---
        seed_session_meta(&ctx.ns, &sid, "m-1", "roost", "cfg-1").await;
        let _ = seed_session_doc_mq(&ctx.ns, &sid, false, json!([])).await;
        let roost = ctx.ns.roost(session_roost_id(&ws, &sid));
        // Complete earlier turn `u0` in Roost + `:meta`.
        let _ = seal_roost_turn(
            &roost,
            [0x11u8; 32],
            "message",
            "u0",
            "primary",
            json!({
                "id": "u0",
                "role": "user",
                "status": "handled",
                "content": "initial completed turn",
                "timestamp": "2026-12-20T00:00:00.000Z"
            }),
            vec![],
        )
        .await;
        ctx.ns
            .meta()
            .batch(
                vec![
                    set_doc_meta_field(
                        session_doc_id(&sid),
                        "latestUserMsgId",
                        wire_val(&json!("u0")),
                    ),
                    set_doc_meta_field(
                        session_doc_id(&sid),
                        "lastHandledUserMsgId",
                        wire_val(&json!("u0")),
                    ),
                ],
                None,
            )
            .await
            .expect("seed u0 settled meta");
        sync_rooms(
            &ctx.ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid)),
            ],
        )
        .await;

        // Inject transient 503 on `:meta` AppendBatch ONLY so Peer A seals & confirms `u1` in
        // `[roost, doc]`, clears `lody_mc_supp_v1`, then fails `:meta` upload and returns `Unknown`.
        // Remote `:meta` remains at `latestUserMsgId == lastHandledUserMsgId == "u0"`.
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
            .await;
        let _ = rpc.take_calls();
        let first: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "id": "u1",
                "text": "follow up after u0"
            }),
        )
        .await;
        assert!(
            matches!(first, SendTurnResult::Unknown { ref id, .. } if id == "u1"),
            "first sendTurn with :meta 503 must return Unknown, got {first:?}"
        );
        let (supp_after_first, _) = scan_supp_table(&roost).await;
        assert!(supp_after_first.is_empty(), "u1 primary already confirmed");

        // Clear `:meta` 503. Peer B observes remote `:meta.latestUserMsgId == "u0"` (settled)
        // AND confirmed `u1` (`status: "pending"`) in Roost. Retrying `sendTurn(id = "u1")`
        // MUST advance `:meta.latestUserMsgId = "u1"` & dispatch `u1`, NOT strand it!
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", None)
            .await;
        sync_rooms(
            &ctx_b.ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid)),
            ],
        )
        .await;
        let meta_before_retry = load_session_meta_fields(&ctx_b.ns, &sid)
            .await
            .expect("peer B meta");
        assert_eq!(meta_before_retry["latestUserMsgId"], json!("u0"));
        assert_eq!(meta_before_retry["lastHandledUserMsgId"], json!("u0"));

        let _ = rpc_b.take_calls();
        let retry: SendTurnResult = call_rpc(
            &ctx_b.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "id": "u1",
                "text": "follow up after u0"
            }),
        )
        .await;
        assert!(
            matches!(retry, SendTurnResult::Accepted { ref id, rpc_accepted: Some(true) } if id == "u1"),
            "retry of confirmed pending u1 after completed u0 MUST dispatch (not strand), got {retry:?}"
        );
        let meta_after_retry = load_session_meta_fields(&ctx_b.ns, &sid)
            .await
            .expect("peer B meta after");
        assert_eq!(
            meta_after_retry["latestUserMsgId"],
            json!("u1"),
            ":meta.latestUserMsgId MUST advance from u0 to u1"
        );
        let calls = rpc_b.take_calls();
        assert!(
            calls
                .iter()
                .any(|c| c.method == "session/dispatch-turn"
                    && c.params["userTurnId"] == json!("u1")),
            "session/dispatch-turn MUST fire for u1, got {calls:?}"
        );
        let u1_primaries: Vec<_> =
            read_all_roost_turns(&ctx_b.ns.roost(session_roost_id(&ws, &sid)))
                .await
                .into_iter()
                .filter(|t| {
                    t.envelope["lodyHistory"]["businessId"].as_str() == Some("u1")
                        && t.envelope["lodyHistory"]["segmentId"].as_str() == Some("primary")
                })
                .collect();
        assert_eq!(
            u1_primaries.len(),
            1,
            "retry MUST reuse existing confirmed u1 primary (never seal duplicate)"
        );

        // --- Part (b): Roost confirmed `pending_apply` replay: steer w/ active target AND
        //     promote `pending_apply -> pending` via `state:` patch when `!guide` / no target ---
        seed_session_meta(&ctx.ns, &sid_pa, "m-1", "roost", "cfg-1").await;
        let _ = seed_session_doc_mq(&ctx.ns, &sid_pa, false, json!([])).await;
        let roost_pa = ctx.ns.roost(session_roost_id(&ws, &sid_pa));
        let _ = seal_roost_turn(
            &roost_pa,
            [0x12u8; 32],
            "message",
            "u0",
            "primary",
            json!({
                "id": "u0",
                "role": "user",
                "status": "handled",
                "content": "completed turn",
                "timestamp": "2026-12-20T00:00:00.000Z"
            }),
            vec![],
        )
        .await;
        let _ = seal_roost_turn(
            &roost_pa,
            [0x12u8; 32],
            "message",
            "u-pa-promote",
            "primary",
            json!({
                "id": "u-pa-promote",
                "role": "user",
                "status": "pending_apply",
                "read": false,
                "content": "promote me",
                "timestamp": "2026-12-20T00:00:01.000Z"
            }),
            vec![],
        )
        .await;
        ctx.ns
            .meta()
            .batch(
                vec![
                    set_doc_meta_field(
                        session_doc_id(&sid_pa),
                        "latestUserMsgId",
                        wire_val(&json!("u0")),
                    ),
                    set_doc_meta_field(
                        session_doc_id(&sid_pa),
                        "lastHandledUserMsgId",
                        wire_val(&json!("u0")),
                    ),
                ],
                None,
            )
            .await
            .expect("seed sid_pa meta");
        sync_rooms(
            &ctx.ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_pa)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_pa)),
            ],
        )
        .await;

        let _ = rpc.take_calls();
        let promoted: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_pa.0,
                "machineId": "m-1",
                "id": "u-pa-promote",
                "text": "promote me",
                "guide": false
            }),
        )
        .await;
        assert!(
            matches!(promoted, SendTurnResult::Accepted { ref id, rpc_accepted: Some(true) } if id == "u-pa-promote"),
            "confirmed pending_apply replay with !guide MUST promote and dispatch, got {promoted:?}"
        );
        let pa_turns = read_all_roost_turns(&roost_pa).await;
        let has_promote_state_patch = pa_turns.iter().any(|t| {
            t.envelope["lodyHistory"]["businessId"].as_str() == Some("u-pa-promote")
                && t.envelope["lodyHistory"]["segmentId"]
                    .as_str()
                    .is_some_and(|s| s.starts_with("state:"))
                && t.envelope["content"]["format"].as_str() == Some("lody-message-state")
                && t.envelope["content"]["patches"]
                    .as_array()
                    .is_some_and(|ps| ps.iter().any(|p| p["contentJson"] == json!("\"pending\"")))
        });
        assert!(
            has_promote_state_patch,
            "replaying confirmed pending_apply with !guide MUST seal a same-primary state: patch to status=\"pending\""
        );
        let pa_meta = load_session_meta_fields(&ctx.ns, &sid_pa)
            .await
            .expect("pa meta");
        assert_eq!(pa_meta["latestUserMsgId"], json!("u-pa-promote"));
        assert!(
            !mq_contains(
                &read_doc_root(&session_doc(&ctx.ns, &sid_pa)).await,
                "u-pa-promote"
            ),
            "pending_apply promotion MUST NOT append duplicate to mq"
        );

        // Now add an active streaming assistant `a-live` + confirmed `pending_apply` `u-pa-steer`
        // and replay with `guide = true` -> MUST steer via `session/steer` reusing confirmed primary!
        let _ = seal_roost_turn(
            &roost_pa,
            [0x12u8; 32],
            "message",
            "a-live",
            "primary",
            json!({
                "id": "a-live",
                "role": "assistant",
                "userTurnId": "u-pa-promote",
                "status": "running",
                "content": "working...",
                "timestamp": "2026-12-20T00:00:02.000Z"
            }),
            vec![],
        )
        .await;
        let _ = seal_roost_turn(
            &roost_pa,
            [0x12u8; 32],
            "message",
            "u-pa-steer",
            "primary",
            json!({
                "id": "u-pa-steer",
                "role": "user",
                "status": "pending_apply",
                "read": false,
                "content": "steer me",
                "timestamp": "2026-12-20T00:00:03.000Z"
            }),
            vec![],
        )
        .await;
        sync_roost(&ctx.ns, &ws, &sid_pa).await;
        rpc.set_steer_reply(Ok(json!({ "ok": true, "applied": true })));
        let _ = rpc.take_calls();
        let steered: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_pa.0,
                "machineId": "m-1",
                "id": "u-pa-steer",
                "text": "steer me",
                "guide": true
            }),
        )
        .await;
        assert!(
            matches!(steered, SendTurnResult::Accepted { ref id, rpc_accepted: Some(true) } if id == "u-pa-steer"),
            "confirmed pending_apply replay with guide=true + active target MUST steer, got {steered:?}"
        );
        let steer_calls = rpc.take_calls();
        assert!(
            steer_calls.iter().any(|c| {
                c.method == "session/steer"
                    && c.params["expectedTurnId"] == json!("a-live")
                    && c.params["userTurnId"] == json!("u-pa-steer")
            }),
            "session/steer must target a-live for u-pa-steer, got {steer_calls:?}"
        );
        let steer_primaries: Vec<_> = read_all_roost_turns(&roost_pa)
            .await
            .into_iter()
            .filter(|t| {
                t.envelope["lodyHistory"]["businessId"].as_str() == Some("u-pa-steer")
                    && t.envelope["lodyHistory"]["segmentId"].as_str() == Some("primary")
            })
            .collect();
        assert_eq!(
            steer_primaries.len(),
            1,
            "confirmed pending_apply steer replay MUST NOT seal a duplicate primary"
        );

        drop(ctx_b.rt.stop().await);
        drop(ctx.rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// 2. `#605` P1-1 & P1-2 (Loro):
//    - Completed `u0` + `u1` (`status: "pending"`) in `history`: retry `sendTurn`
//      (even with `queue=true` / busy `:meta`) advances `:meta.latestUserMsgId = "u1"`
//      & dispatches `u1` (never stranded, never classified `Queued`).
//    - Settled `u_done` (`status: "handled"`, NO receipt) + active assistant `a2`:
//      `sendTurn(id = "u_done", guide = true)` short-circuits with 0 `:s:<sid>` writes,
//      0 `:meta` writes, 0 RPCs.
//    - Active `status: "processing"` `u_proc` with busy `:meta`: returns
//      `Accepted { rpc_accepted: Some(false) }` (never `Queued`), 0 writes, 0 RPCs.
//    - `status: "pending_apply"` `u_pa` without active target / `!guide`: promotes
//      `pending_apply -> pending`, updates `:meta`, dispatches, never appends to `mq`.
// ===========================================================================

#[test]
fn inv6_r4_p1_1_and_p1_2_loro_duplicate_id_replay_symmetry() {
    run_async_test(async {
        let dir = make_temp_dir("r4-p1-2-loro");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let rpc = Arc::new(RecordingRpcPort::new());
        let ws = WorkspaceId("ws-r4-p1-2-loro".into());
        let sid_pending = SessionId("99000000-0000-4990-8990-000000000201".into());
        let sid_settled = SessionId("99000000-0000-4990-8990-000000000202".into());
        let sid_proc = SessionId("99000000-0000-4990-8990-000000000203".into());
        let sid_pa = SessionId("99000000-0000-4990-8990-000000000204".into());

        let ctx = start_encrypted_runtime_with_store(
            &dir,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc),
            &ws,
            "user-1",
            0x42,
        )
        .await;
        seed_machine(
            &ctx.ns,
            &ws,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;

        // --- (a) Loro P1-1: `u0` completed, `u1` pending in history; retry even with `queue=true` ---
        seed_session_meta(&ctx.ns, &sid_pending, "m-1", "loro", "cfg-1").await;
        let _ = session_doc(&ctx.ns, &sid_pending)
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["meta"], "value": { "sessionId": sid_pending.0, "queuePaused": true } },
                    { "op": "set", "path": ["history"], "value": [
                        { "id": "u0", "role": "user", "status": "handled", "content": "done" },
                        { "id": "a0", "role": "assistant", "userTurnId": "u0", "status": "completed", "content": "reply" },
                        { "id": "u1", "role": "user", "status": "pending", "content": "retry me" }
                    ] },
                    { "op": "set", "path": ["humanInputReceipts"], "value": { "u1": { "userId": "user-1" } } },
                    { "op": "set", "path": ["mq"], "value": [] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed sid_pending doc");
        ctx.ns
            .meta()
            .batch(
                vec![
                    set_doc_meta_field(
                        session_doc_id(&sid_pending),
                        "latestUserMsgId",
                        wire_val(&json!("u0")),
                    ),
                    set_doc_meta_field(
                        session_doc_id(&sid_pending),
                        "lastHandledUserMsgId",
                        wire_val(&json!("u0")),
                    ),
                ],
                None,
            )
            .await
            .expect("seed sid_pending meta");
        sync_rooms(
            &ctx.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_pending))],
        )
        .await;

        let _ = rpc.take_calls();
        let res_pending: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_pending.0,
                "machineId": "m-1",
                "id": "u1",
                "text": "retry me",
                "queue": true
            }),
        )
        .await;
        assert!(
            matches!(res_pending, SendTurnResult::Accepted { ref id, rpc_accepted: Some(true) } if id == "u1"),
            "Loro pending-in-history retry must return Accepted + dispatch (never stranded or Queued), got {res_pending:?}"
        );
        let pending_meta = load_session_meta_fields(&ctx.ns, &sid_pending)
            .await
            .expect("pending meta");
        assert_eq!(pending_meta["latestUserMsgId"], json!("u1"));
        assert!(
            !mq_contains(
                &read_doc_root(&session_doc(&ctx.ns, &sid_pending)).await,
                "u1"
            ),
            "already-in-history u1 must not be appended to mq"
        );
        assert!(
            rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/dispatch-turn"
                    && c.params["userTurnId"] == json!("u1"))
        );

        // --- (b) Loro P1-2: Settled `u_done` (no receipt) + active assistant `a2`, `guide=true` -> 0 writes, 0 RPCs ---
        seed_session_meta(&ctx.ns, &sid_settled, "m-1", "loro", "cfg-1").await;
        let _ = session_doc(&ctx.ns, &sid_settled)
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["meta"], "value": { "sessionId": sid_settled.0, "queuePaused": false } },
                    { "op": "set", "path": ["history"], "value": [
                        { "id": "u_done", "role": "user", "status": "handled", "content": "already handled" },
                        { "id": "u_new", "role": "user", "status": "processing", "content": "active" },
                        { "id": "a2", "role": "assistant", "userTurnId": "u_new", "status": "running", "content": "working" }
                    ] },
                    { "op": "set", "path": ["mq"], "value": [] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed sid_settled doc");
        ctx.ns
            .meta()
            .batch(
                vec![
                    set_doc_meta_field(
                        session_doc_id(&sid_settled),
                        "latestUserMsgId",
                        wire_val(&json!("u_new")),
                    ),
                    set_doc_meta_field(
                        session_doc_id(&sid_settled),
                        "messageQueueUpdatedAt",
                        wire_val(&json!(100)),
                    ),
                ],
                None,
            )
            .await
            .expect("seed sid_settled meta");
        sync_rooms(
            &ctx.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_settled))],
        )
        .await;

        let _ = rpc.take_calls();
        let res_settled: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_settled.0,
                "machineId": "m-1",
                "id": "u_done",
                "text": "stale guide replay",
                "guide": true
            }),
        )
        .await;
        assert!(
            matches!(res_settled, SendTurnResult::Accepted { ref id, rpc_accepted: Some(false) } if id == "u_done"),
            "settled Loro guide=true replay must short-circuit with rpc_accepted=false, got {res_settled:?}"
        );
        let settled_doc = read_doc_root(&session_doc(&ctx.ns, &sid_settled)).await;
        assert!(
            settled_doc.pointer("/lodySteerLinks/u_done").is_none(),
            "settled Loro guide replay MUST NOT write lodySteerLinks"
        );
        assert!(
            settled_doc.pointer("/humanInputReceipts/u_done").is_none(),
            "settled Loro guide replay MUST NOT mutate humanInputReceipts"
        );
        let settled_meta = load_session_meta_fields(&ctx.ns, &sid_settled)
            .await
            .expect("settled meta");
        assert_eq!(settled_meta["latestUserMsgId"], json!("u_new"));
        assert_eq!(settled_meta["messageQueueUpdatedAt"], json!(100));
        assert!(
            rpc.take_calls().is_empty(),
            "settled Loro guide replay MUST fire 0 RPCs"
        );

        // --- (c) Loro P1-2: `status: "processing"` in `history` + busy `:meta` -> NOT `Queued`, 0 writes ---
        seed_session_meta(&ctx.ns, &sid_proc, "m-1", "loro", "cfg-1").await;
        let _ = session_doc(&ctx.ns, &sid_proc)
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["meta"], "value": { "sessionId": sid_proc.0, "queuePaused": false } },
                    { "op": "set", "path": ["history"], "value": [
                        { "id": "u_proc", "role": "user", "status": "processing", "content": "running" }
                    ] },
                    { "op": "set", "path": ["mq"], "value": [] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed sid_proc doc");
        ctx.ns
            .meta()
            .batch(
                vec![
                    set_doc_meta_field(
                        session_doc_id(&sid_proc),
                        "latestUserMsgId",
                        wire_val(&json!("u_proc")),
                    ),
                    set_doc_meta_field(
                        session_doc_id(&sid_proc),
                        "status",
                        wire_val(&json!({ "type": "working" })),
                    ),
                    set_doc_meta_field(
                        session_doc_id(&sid_proc),
                        "messageQueueUpdatedAt",
                        wire_val(&json!(200)),
                    ),
                ],
                None,
            )
            .await
            .expect("seed sid_proc meta");
        sync_rooms(
            &ctx.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_proc))],
        )
        .await;

        let _ = rpc.take_calls();
        let res_proc: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_proc.0,
                "machineId": "m-1",
                "id": "u_proc",
                "text": "running"
            }),
        )
        .await;
        assert!(
            matches!(res_proc, SendTurnResult::Accepted { ref id, rpc_accepted: Some(false) } if id == "u_proc"),
            "processing Loro turn replay must return Accepted(false), NEVER Queued, got {res_proc:?}"
        );
        let proc_meta = load_session_meta_fields(&ctx.ns, &sid_proc)
            .await
            .expect("proc meta");
        assert_eq!(proc_meta["messageQueueUpdatedAt"], json!(200));
        assert!(!mq_contains(
            &read_doc_root(&session_doc(&ctx.ns, &sid_proc)).await,
            "u_proc"
        ));
        assert!(rpc.take_calls().is_empty());

        // --- (d) Loro P1-2: `pending_apply` in `history` without active target -> promote `pending_apply -> pending` ---
        seed_session_meta(&ctx.ns, &sid_pa, "m-1", "loro", "cfg-1").await;
        let _ = session_doc(&ctx.ns, &sid_pa)
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["meta"], "value": { "sessionId": sid_pa.0, "queuePaused": false } },
                    { "op": "set", "path": ["history"], "value": [
                        { "id": "u_pa", "role": "user", "status": "pending_apply", "read": false, "content": "promote loro" }
                    ] },
                    { "op": "set", "path": ["humanInputReceipts"], "value": { "u_pa": { "userId": "user-1" } } },
                    { "op": "set", "path": ["mq"], "value": [] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed sid_pa doc");
        sync_rooms(
            &ctx.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_pa))],
        )
        .await;

        let _ = rpc.take_calls();
        let res_pa: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_pa.0,
                "machineId": "m-1",
                "id": "u_pa",
                "text": "promote loro",
                "guide": false
            }),
        )
        .await;
        assert!(
            matches!(res_pa, SendTurnResult::Accepted { ref id, rpc_accepted: Some(true) } if id == "u_pa"),
            "Loro pending_apply replay with !guide MUST promote and dispatch, got {res_pa:?}"
        );
        let pa_doc = read_doc_root(&session_doc(&ctx.ns, &sid_pa)).await;
        assert_eq!(
            pa_doc["history"][0]["status"],
            json!("pending"),
            "Loro pending_apply MUST be promoted to pending"
        );
        assert!(
            !mq_contains(&pa_doc, "u_pa"),
            "must never append duplicate to mq"
        );
        let pa_meta = load_session_meta_fields(&ctx.ns, &sid_pa)
            .await
            .expect("pa meta");
        assert_eq!(pa_meta["latestUserMsgId"], json!("u_pa"));
        assert!(rpc.take_calls().iter().any(
            |c| c.method == "session/dispatch-turn" && c.params["userTurnId"] == json!("u_pa")
        ));

        drop(ctx.rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// 3. `#605` P1-3 (Roost): Replaying a `PendingUpload` primary (both normal
//    `pending` and `pending_apply`) while the session becomes busy or `queue=true`
//    MUST NEVER fall through to `:s:<sid>.mq`; it MUST reuse `CreateOnce`,
//    confirm upload, clear `lody_mc_supp_v1`, promote if `pending_apply` without
//    active target/guide, update `:meta`, and dispatch.
// ===========================================================================

#[test]
fn inv6_r4_p1_3_roost_pending_upload_replay_while_busy_never_appends_to_mq() {
    run_async_test(async {
        let dir = make_temp_dir("r4-p1-3-roost");
        let dir_a = dir.join("peer-a");
        let dir_b = dir.join("peer-b");
        std::fs::create_dir_all(&dir_a).expect("mkdir a");
        std::fs::create_dir_all(&dir_b).expect("mkdir b");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let rpc = Arc::new(RecordingRpcPort::new());
        let ws = WorkspaceId("ws-r4-p1-3-roost".into());
        let sid_norm = SessionId("99000000-0000-4990-8990-000000000301".into());
        let sid_pa = SessionId("99000000-0000-4990-8990-000000000302".into());

        let ctx = start_encrypted_runtime_with_store(
            &dir_a,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc),
            &ws,
            "user-1",
            0x43,
        )
        .await;
        let ctx_b = pair_encrypted_peer_runtime(
            &dir_b,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::new(RecordingRpcPort::new()),
            &ws,
            &ctx.e2ee,
            "user-1",
            0x43,
        )
        .await;
        seed_machine(
            &ctx.ns,
            &ws,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;

        // --- (a) Normal `PendingUpload` `u1` replayed while session is busy + `queue=true` ---
        seed_session_meta(&ctx.ns, &sid_norm, "m-1", "roost", "cfg-1").await;
        let _ = seed_session_doc_mq(&ctx.ns, &sid_norm, false, json!([])).await;
        sync_rooms(
            &ctx.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_norm))],
        )
        .await;

        let roost_norm = ctx.ns.roost(session_roost_id(&ws, &sid_norm));
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", Some(SimFault::Retryable))
            .await;

        let first: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_norm.0,
                "machineId": "m-1",
                "id": "u1",
                "text": "sealed pending upload"
            }),
        )
        .await;
        assert!(
            matches!(first, SendTurnResult::Unknown { ref id, .. } if id == "u1"),
            "initial sendTurn under roost 503 must return Unknown, got {first:?}"
        );
        let (supp_before, _) = scan_supp_table(&roost_norm).await;
        assert_eq!(
            supp_before.len(),
            1,
            "u1 must be suppressed as PendingUpload"
        );

        // Peer B makes the session busy (paused queue + another queued item + working meta)
        // while Peer A's Roost outbox is still blocked with 503!
        sync_rooms(
            &ctx_b.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_norm))],
        )
        .await;
        let _ = seed_session_doc_mq(
            &ctx_b.ns,
            &sid_norm,
            true,
            json!([{
                "userTurnId": "q-other",
                "operationId": "queue:q-other",
                "userId": "user-1",
                "task": "other queued item",
                "timestamp": "2026-12-20T00:00:05.000Z",
                "acpSessionConfig": { "prompt": "other queued item" }
            }]),
        )
        .await;
        ctx_b
            .ns
            .meta()
            .batch(
                vec![set_doc_meta_field(
                    session_doc_id(&sid_norm),
                    "status",
                    wire_val(&json!({ "type": "working" })),
                )],
                None,
            )
            .await
            .expect("mark busy");
        sync_rooms(
            &ctx_b.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_norm))],
        )
        .await;

        // Retry #1 while roost is STILL returning 503 + `queue: true` -> MUST return `Unknown`
        // and MUST NOT append `"u1"` into `:s:<sid>.mq`!
        let retry_503: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_norm.0,
                "machineId": "m-1",
                "id": "u1",
                "text": "sealed pending upload",
                "queue": true
            }),
        )
        .await;
        assert!(
            matches!(retry_503, SendTurnResult::Unknown { ref id, .. } if id == "u1"),
            "PendingUpload retry under 503 must stay Unknown (never Queued), got {retry_503:?}"
        );
        assert!(
            !mq_contains(&read_doc_root(&session_doc(&ctx.ns, &sid_norm)).await, "u1"),
            "PendingUpload retry MUST NEVER append u1 into :s:<sid>.mq"
        );

        // Clear 503 and retry #2 with `queue: true` while still busy -> confirms upload, clears
        // `lody_mc_supp_v1`, updates `:meta`, dispatches, and STILL NEVER appends to `mq`!
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", None)
            .await;
        let _ = rpc.take_calls();
        let retry_ok: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_norm.0,
                "machineId": "m-1",
                "id": "u1",
                "text": "sealed pending upload",
                "queue": true
            }),
        )
        .await;
        assert!(
            matches!(retry_ok, SendTurnResult::Accepted { ref id, rpc_accepted: Some(true) } if id == "u1"),
            "PendingUpload recovery MUST return Accepted + dispatch, got {retry_ok:?}"
        );
        assert!(
            !mq_contains(&read_doc_root(&session_doc(&ctx.ns, &sid_norm)).await, "u1"),
            "recovered PendingUpload MUST NOT create dual mq row"
        );
        let (supp_after, _) = scan_supp_table(&roost_norm).await;
        assert!(
            supp_after.is_empty(),
            "suppression must be cleared after upload confirms"
        );
        let norm_meta = load_session_meta_fields(&ctx.ns, &sid_norm)
            .await
            .expect("norm meta");
        assert_eq!(norm_meta["latestUserMsgId"], json!("u1"));
        let u1_primaries: Vec<_> = read_all_roost_turns(&roost_norm)
            .await
            .into_iter()
            .filter(|t| {
                t.envelope["lodyHistory"]["businessId"].as_str() == Some("u1")
                    && t.envelope["lodyHistory"]["segmentId"].as_str() == Some("primary")
            })
            .collect();
        assert_eq!(
            u1_primaries.len(),
            1,
            "CreateOnce must preserve single primary"
        );

        // --- (b) `pending_apply` `PendingUpload` `u2` replayed after assistant finishes & session is busy ---
        seed_session_meta(&ctx.ns, &sid_pa, "m-1", "roost", "cfg-1").await;
        let _ = seed_session_doc_mq(&ctx.ns, &sid_pa, false, json!([])).await;
        let roost_pa = ctx.ns.roost(session_roost_id(&ws, &sid_pa));
        let (a_tid, a_owner, _) = seal_roost_turn(
            &roost_pa,
            [0x13u8; 32],
            "message",
            "a1",
            "primary",
            json!({
                "id": "a1",
                "role": "assistant",
                "userTurnId": "u0",
                "status": "running",
                "content": "streaming",
                "timestamp": "2026-12-20T00:00:00.000Z"
            }),
            vec![],
        )
        .await;
        sync_rooms(
            &ctx.ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_pa)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_pa)),
            ],
        )
        .await;

        // First guide call hits roost 503 + pre-send RPC failure -> seals `pending_apply` `u2` in
        // local outbox (`PendingUpload`) and returns `Unknown`.
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", Some(SimFault::Retryable))
            .await;
        rpc.set_steer_reply(Ok(json!({
            "ok": false,
            "applied": false,
            "disposition": "no-active-turn"
        })));
        let pa_first: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_pa.0,
                "machineId": "m-1",
                "id": "u2",
                "text": "pending_apply upload",
                "guide": true
            }),
        )
        .await;
        assert!(
            matches!(pa_first, SendTurnResult::Unknown { ref id, .. } if id == "u2"),
            "initial guide sendTurn under roost 503 must return Unknown, got {pa_first:?}"
        );

        // Assistant `a1` completes (no active target), queue becomes non-empty/paused, then 503 clears.
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", None)
            .await;
        pr3b_support::seal_roost_turn_status(
            &roost_pa,
            [0x13u8; 32],
            &a_owner,
            "a1",
            &a_tid,
            "completed",
            Some(true),
        )
        .await;
        let _ = seed_session_doc_mq(
            &ctx.ns,
            &sid_pa,
            true,
            json!([{
                "userTurnId": "q-busy",
                "operationId": "queue:q-busy",
                "userId": "user-1",
                "task": "busy queue",
                "timestamp": "2026-12-20T00:00:06.000Z",
                "acpSessionConfig": { "prompt": "busy queue" }
            }]),
        )
        .await;
        sync_rooms(
            &ctx.ns,
            vec![
                RoomKey::doc(session_doc_id(&sid_pa)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_pa)),
            ],
        )
        .await;

        let _ = rpc.take_calls();
        let pa_retry: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_pa.0,
                "machineId": "m-1",
                "id": "u2",
                "text": "pending_apply upload",
                "guide": true
            }),
        )
        .await;
        assert!(
            matches!(pa_retry, SendTurnResult::Accepted { ref id, rpc_accepted: Some(true) } if id == "u2"),
            "pending_apply PendingUpload replay with no active target MUST confirm + promote + dispatch, got {pa_retry:?}"
        );
        assert!(
            !mq_contains(&read_doc_root(&session_doc(&ctx.ns, &sid_pa)).await, "u2"),
            "pending_apply PendingUpload recovery MUST NEVER append duplicate to mq"
        );
        let pa_turns = read_all_roost_turns(&roost_pa).await;
        assert!(
            pa_turns.iter().any(|t| {
                t.envelope["lodyHistory"]["businessId"].as_str() == Some("u2")
                    && t.envelope["lodyHistory"]["segmentId"]
                        .as_str()
                        .is_some_and(|s| s.starts_with("state:"))
                    && t.envelope["content"]["patches"]
                        .as_array()
                        .is_some_and(|ps| {
                            ps.iter().any(|p| p["contentJson"] == json!("\"pending\""))
                        })
            }),
            "pending_apply PendingUpload recovery MUST seal state: patch promoting to pending"
        );
        let pa_meta = load_session_meta_fields(&ctx.ns, &sid_pa)
            .await
            .expect("pa meta");
        assert_eq!(pa_meta["latestUserMsgId"], json!("u2"));

        drop(ctx_b.rt.stop().await);
        drop(ctx.rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// 4. `#611` P1-1 (Roost + Loro): `delivery_unknown` precedence & `pending_apply`
//    replay MUST NOT be eclipsed by later turns in Roost stream or Loro history/mq.
// ===========================================================================

#[test]
fn inv6_r5_p1_1_delivery_unknown_and_pending_apply_not_eclipsed_by_later_turns() {
    run_async_test(async {
        let dir = make_temp_dir("r5-p1-1-precedence");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let rpc = Arc::new(RecordingRpcPort::new());
        let ws = WorkspaceId("ws-r5-p1-1".into());
        let sid_roost_du = SessionId("99000000-0000-4990-8990-000000000501".into());
        let sid_roost_pa = SessionId("99000000-0000-4990-8990-000000000502".into());
        let sid_loro = SessionId("99000000-0000-4990-8990-000000000503".into());

        let ctx = start_encrypted_runtime_with_store(
            &dir,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc),
            &ws,
            "user-1",
            0x51,
        )
        .await;
        seed_machine(
            &ctx.ns,
            &ws,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;

        // --- (a) Roost `delivery_unknown` followed by later primary `u2` -> fail-closed Unknown ---
        seed_session_meta(&ctx.ns, &sid_roost_du, "m-1", "roost", "cfg-1").await;
        let _ = seed_session_doc_mq(&ctx.ns, &sid_roost_du, false, json!([])).await;
        let roost_du = ctx.ns.roost(session_roost_id(&ws, &sid_roost_du));
        let _ = seal_roost_turn(
            &roost_du,
            [0x51u8; 32],
            "message",
            "u_steer",
            "primary",
            json!({
                "id": "u_steer",
                "role": "user",
                "status": "pending_apply",
                "content": "ambiguous steer",
                "timestamp": "2026-12-20T00:00:01.000Z"
            }),
            vec![],
        )
        .await;
        let _ = seal_roost_turn(
            &roost_du,
            [0x51u8; 32],
            "message",
            "u2",
            "primary",
            json!({
                "id": "u2",
                "role": "user",
                "status": "handled",
                "content": "later turn",
                "timestamp": "2026-12-20T00:00:02.000Z"
            }),
            vec![],
        )
        .await;
        ctx.ns
            .meta()
            .batch(
                vec![
                    set_doc_meta_field(
                        session_doc_id(&sid_roost_du),
                        "latestUserMsgId",
                        wire_val(&json!("u2")),
                    ),
                    set_doc_meta_field(
                        session_doc_id(&sid_roost_du),
                        "steerTurnStatuses",
                        wire_val(&json!({ "u_steer": "delivery_unknown" })),
                    ),
                ],
                None,
            )
            .await
            .expect("seed roost delivery_unknown meta");
        sync_rooms(
            &ctx.ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_roost_du)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_roost_du)),
            ],
        )
        .await;

        let _ = rpc.take_calls();
        let turns_before = read_all_roost_turns(&roost_du).await.len();
        let res_du: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_roost_du.0,
                "machineId": "m-1",
                "id": "u_steer",
                "text": "ambiguous steer"
            }),
        )
        .await;
        assert!(
            matches!(
                res_du,
                SendTurnResult::Unknown { ref id, ref reason }
                    if id == "u_steer" && reason.as_deref() == Some("steer_outcome_unknown")
            ),
            "Roost delivery_unknown followed by u2 MUST fail closed Unknown, got {res_du:?}"
        );
        assert_eq!(read_all_roost_turns(&roost_du).await.len(), turns_before);
        assert!(rpc.take_calls().is_empty());

        // --- (b) Roost confirmed `pending_apply` followed by later `u2` -> promotes `u_pa` to
        //     `pending` WITHOUT rewinding `:meta.latestUserMsgId = "u2"` or dispatching `u_pa` ---
        seed_session_meta(&ctx.ns, &sid_roost_pa, "m-1", "roost", "cfg-1").await;
        let _ = seed_session_doc_mq(&ctx.ns, &sid_roost_pa, false, json!([])).await;
        let roost_pa = ctx.ns.roost(session_roost_id(&ws, &sid_roost_pa));
        let _ = seal_roost_turn(
            &roost_pa,
            [0x51u8; 32],
            "message",
            "u_pa",
            "primary",
            json!({
                "id": "u_pa",
                "role": "user",
                "status": "pending_apply",
                "content": "stranded steer",
                "timestamp": "2026-12-20T00:00:01.000Z"
            }),
            vec![],
        )
        .await;
        let _ = seal_roost_turn(
            &roost_pa,
            [0x51u8; 32],
            "message",
            "u2",
            "primary",
            json!({
                "id": "u2",
                "role": "user",
                "status": "pending",
                "content": "later turn",
                "timestamp": "2026-12-20T00:00:02.000Z"
            }),
            vec![],
        )
        .await;
        ctx.ns
            .meta()
            .batch(
                vec![set_doc_meta_field(
                    session_doc_id(&sid_roost_pa),
                    "latestUserMsgId",
                    wire_val(&json!("u2")),
                )],
                None,
            )
            .await
            .expect("seed roost pa meta");
        sync_rooms(
            &ctx.ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_roost_pa)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_roost_pa)),
            ],
        )
        .await;

        let _ = rpc.take_calls();
        let res_pa: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_roost_pa.0,
                "machineId": "m-1",
                "id": "u_pa",
                "text": "stranded steer"
            }),
        )
        .await;
        assert!(
            matches!(res_pa, SendTurnResult::Accepted { ref id, rpc_accepted: Some(false) } if id == "u_pa"),
            "Roost pending_apply followed by u2 must promote and return Accepted(false), got {res_pa:?}"
        );
        let pa_turns = read_all_roost_turns(&roost_pa).await;
        assert!(
            pa_turns.iter().any(|t| {
                t.envelope["lodyHistory"]["businessId"].as_str() == Some("u_pa")
                    && t.envelope["lodyHistory"]["segmentId"]
                        .as_str()
                        .is_some_and(|s| s.starts_with("state:"))
                    && t.envelope["content"]["patches"]
                        .as_array()
                        .is_some_and(|ps| {
                            ps.iter().any(|p| p["contentJson"] == json!("\"pending\""))
                        })
            }),
            "Roost pending_apply replay MUST promote pending_apply -> pending even after u2"
        );
        let pa_meta = load_session_meta_fields(&ctx.ns, &sid_roost_pa)
            .await
            .expect("pa meta");
        assert_eq!(
            pa_meta["latestUserMsgId"],
            json!("u2"),
            "monotonic :meta CAS must preserve newer u2"
        );
        assert!(
            !rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/dispatch-turn"),
            "must not dispatch u_pa while newer u2 owns latestUserMsgId"
        );

        // --- (c) & (d) Loro `delivery_unknown` and `pending_apply` followed by later `u2` ---
        seed_session_meta(&ctx.ns, &sid_loro, "m-1", "loro", "cfg-1").await;
        let loro_doc = session_doc(&ctx.ns, &sid_loro);
        loro_doc
            .apply_patch(
                wire_patch(json!([
                    {
                        "op": "set",
                        "path": ["history"],
                        "value": [
                            { "id": "u_du", "role": "user", "status": "delivery_unknown", "content": "du", "timestamp": "2026-12-20T00:00:01.000Z" },
                            { "id": "u_pa", "role": "user", "status": "pending_apply", "content": "pa", "timestamp": "2026-12-20T00:00:02.000Z" },
                            { "id": "u2", "role": "user", "status": "prepared", "content": "later", "timestamp": "2026-12-20T00:00:03.000Z" }
                        ]
                    },
                    { "op": "set", "path": ["mq"], "value": [] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed loro doc");
        ctx.ns
            .meta()
            .batch(
                vec![set_doc_meta_field(
                    session_doc_id(&sid_loro),
                    "latestUserMsgId",
                    wire_val(&json!("u2")),
                )],
                None,
            )
            .await
            .expect("seed loro meta");
        sync_rooms(
            &ctx.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_loro))],
        )
        .await;

        let _ = rpc.take_calls();
        let loro_du: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_loro.0,
                "machineId": "m-1",
                "id": "u_du",
                "text": "du"
            }),
        )
        .await;
        assert!(
            matches!(
                loro_du,
                SendTurnResult::Unknown { ref id, ref reason }
                    if id == "u_du" && reason.as_deref() == Some("steer_outcome_unknown")
            ),
            "Loro delivery_unknown followed by u2 MUST fail closed Unknown, got {loro_du:?}"
        );
        assert!(rpc.take_calls().is_empty());

        let loro_pa: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_loro.0,
                "machineId": "m-1",
                "id": "u_pa",
                "text": "pa"
            }),
        )
        .await;
        assert!(
            matches!(loro_pa, SendTurnResult::Accepted { ref id, rpc_accepted: Some(false) } if id == "u_pa"),
            "Loro pending_apply followed by u2 must promote without rewinding u2, got {loro_pa:?}"
        );
        let loro_root = read_doc_root(&loro_doc).await;
        assert_eq!(
            loro_root["history"][1]["status"],
            json!("pending"),
            "Loro pending_apply replay MUST promote history entry to pending"
        );
        assert!(!mq_contains(&loro_root, "u_pa"));
        let loro_meta = load_session_meta_fields(&ctx.ns, &sid_loro)
            .await
            .expect("loro meta");
        assert_eq!(
            loro_meta["latestUserMsgId"],
            json!("u2"),
            "Loro monotonic :meta CAS MUST preserve newer u2"
        );
        assert!(
            !rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/dispatch-turn"),
            "Loro replay must not dispatch u_pa while newer u2 owns latestUserMsgId"
        );

        drop(ctx.rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// 5. `#611` P1-2 (Roost + Loro): `sendTurn(id)` replay when `id` is already in
//    `:s:<sid>.mq` MUST stay on the `mq` path (zero duplicate Roost primary or
//    Loro `history` entry, zero `session/steer` RPC).
// ===========================================================================

#[test]
fn inv6_r5_p1_2_send_turn_replay_already_in_mq_never_duplicates_into_stream_or_history() {
    run_async_test(async {
        let dir = make_temp_dir("r5-p1-2-mq-replay");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let rpc = Arc::new(RecordingRpcPort::new());
        let ws = WorkspaceId("ws-r5-p1-2".into());
        let sid_roost_idle = SessionId("99000000-0000-4990-8990-000000000511".into());
        let sid_roost_guide = SessionId("99000000-0000-4990-8990-000000000512".into());
        let sid_loro_guide = SessionId("99000000-0000-4990-8990-000000000513".into());

        let ctx = start_encrypted_runtime_with_store(
            &dir,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc),
            &ws,
            "user-1",
            0x52,
        )
        .await;
        seed_machine(
            &ctx.ns,
            &ws,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;

        let seeded_mq = json!([{
            "userTurnId": "u1",
            "operationId": "queue:u1",
            "userId": "user-1",
            "task": "queued message",
            "timestamp": "2026-12-20T00:00:01.000Z",
            "acpSessionConfig": { "prompt": "queued message", "cliType": "builtin", "agentType": "codex" }
        }]);

        // --- (a) Roost idle session with `u1` already in `mq[0]` -> non-guide replay stays Queued ---
        seed_session_meta(&ctx.ns, &sid_roost_idle, "m-1", "roost", "cfg-1").await;
        let doc_idle =
            seed_session_doc_mq(&ctx.ns, &sid_roost_idle, false, seeded_mq.clone()).await;
        sync_rooms(
            &ctx.ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_roost_idle)),
            ],
        )
        .await;

        let _ = rpc.take_calls();
        let res_idle: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_roost_idle.0,
                "machineId": "m-1",
                "id": "u1",
                "text": "queued message"
            }),
        )
        .await;
        assert!(
            matches!(res_idle, SendTurnResult::Queued { ref id } if id == "u1"),
            "Roost replay of already-queued u1 on idle session MUST stay Queued, got {res_idle:?}"
        );
        let roost_idle = ctx.ns.roost(session_roost_id(&ws, &sid_roost_idle));
        assert!(
            read_all_roost_turns(&roost_idle).await.is_empty(),
            "must seal ZERO Roost primaries while u1 remains in mq"
        );
        assert_eq!(
            read_doc_root(&doc_idle).await["mq"]
                .as_array()
                .map_or(0, Vec::len),
            1
        );
        assert!(rpc.take_calls().is_empty());

        // --- (b) Roost active assistant + `u1` in `mq[0]` -> `guide=true` replay stays Queued ---
        seed_session_meta(&ctx.ns, &sid_roost_guide, "m-1", "roost", "cfg-1").await;
        let doc_rg = seed_session_doc_mq(&ctx.ns, &sid_roost_guide, false, seeded_mq.clone()).await;
        let roost_rg = ctx.ns.roost(session_roost_id(&ws, &sid_roost_guide));
        let _ = seal_roost_turn(
            &roost_rg,
            [0x52u8; 32],
            "message",
            "a1",
            "primary",
            json!({
                "id": "a1",
                "role": "assistant",
                "userTurnId": "u0",
                "status": "running",
                "content": "streaming",
                "timestamp": "2026-12-20T00:00:00.000Z"
            }),
            vec![],
        )
        .await;
        sync_rooms(
            &ctx.ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_roost_guide)),
                RoomKey::new(
                    RoomKind::RoostStream,
                    session_roost_id(&ws, &sid_roost_guide),
                ),
            ],
        )
        .await;

        let _ = rpc.take_calls();
        let res_rg: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_roost_guide.0,
                "machineId": "m-1",
                "id": "u1",
                "text": "queued message",
                "guide": true
            }),
        )
        .await;
        assert!(
            matches!(res_rg, SendTurnResult::Queued { ref id } if id == "u1"),
            "Roost guide=true replay of already-queued u1 MUST stay Queued, got {res_rg:?}"
        );
        assert!(
            !read_all_roost_turns(&roost_rg)
                .await
                .iter()
                .any(|t| t.envelope["lodyHistory"]["businessId"].as_str() == Some("u1")),
            "must seal ZERO Roost primaries for already-queued u1 on guide=true"
        );
        assert_eq!(
            read_doc_root(&doc_rg).await["mq"]
                .as_array()
                .map_or(0, Vec::len),
            1
        );
        assert!(rpc.take_calls().is_empty());

        // --- (c) Loro active assistant + `u1` in `mq[0]` -> `guide=true` replay stays Queued ---
        seed_session_meta(&ctx.ns, &sid_loro_guide, "m-1", "loro", "cfg-1").await;
        let doc_lg = session_doc(&ctx.ns, &sid_loro_guide);
        doc_lg
            .apply_patch(
                wire_patch(json!([
                    {
                        "op": "set",
                        "path": ["history"],
                        "value": [{
                            "id": "a1",
                            "role": "assistant",
                            "userTurnId": "u0",
                            "finished": false,
                            "content": "streaming"
                        }]
                    },
                    { "op": "set", "path": ["mq"], "value": seeded_mq }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed loro active + mq");
        sync_rooms(
            &ctx.ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_loro_guide)),
            ],
        )
        .await;

        let _ = rpc.take_calls();
        let res_lg: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_loro_guide.0,
                "machineId": "m-1",
                "id": "u1",
                "text": "queued message",
                "guide": true
            }),
        )
        .await;
        assert!(
            matches!(res_lg, SendTurnResult::Queued { ref id } if id == "u1"),
            "Loro guide=true replay of already-queued u1 MUST stay Queued, got {res_lg:?}"
        );
        let lg_root = read_doc_root(&doc_lg).await;
        assert!(
            !lg_root["history"]
                .as_array()
                .is_some_and(|h| h.iter().any(|e| e["id"].as_str() == Some("u1"))),
            "Loro guide=true replay MUST NOT duplicate already-queued u1 into history"
        );
        assert_eq!(lg_root["mq"].as_array().map_or(0, Vec::len), 1);
        assert!(rpc.take_calls().is_empty());

        drop(ctx.rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// 6. `#611` P1-3 + `#612` P1-3 (Loro): Monotonic `:meta.latestUserMsgId` CAS,
//    `steer.rs` `"seen"` short-circuit, bounded `[doc]` pull when `cur_latest`
//    is missing locally, and `session/dispatch-turn` gating.
// ===========================================================================

#[test]
fn inv6_r5_p1_3_loro_monotonic_meta_seen_short_circuit_and_dispatch_gating() {
    run_async_test(async {
        let dir = make_temp_dir("r5-p1-3-loro-mono");
        let dir_a = dir.join("peer-a");
        let dir_b = dir.join("peer-b");
        std::fs::create_dir_all(&dir_a).expect("mkdir a");
        std::fs::create_dir_all(&dir_b).expect("mkdir b");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let rpc = Arc::new(RecordingRpcPort::new());
        let rpc_b = Arc::new(RecordingRpcPort::new());
        let ws = WorkspaceId("ws-r5-p1-3".into());
        let sid_seen = SessionId("99000000-0000-4990-8990-000000000521".into());
        let sid_promote = SessionId("99000000-0000-4990-8990-000000000522".into());
        let sid_pull = SessionId("99000000-0000-4990-8990-000000000523".into());

        let ctx = start_encrypted_runtime_with_store(
            &dir_a,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc),
            &ws,
            "user-1",
            0x53,
        )
        .await;
        let ctx_b = pair_encrypted_peer_runtime(
            &dir_b,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc_b),
            &ws,
            &ctx.e2ee,
            "user-1",
            0x53,
        )
        .await;
        seed_machine(
            &ctx.ns,
            &ws,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;

        // --- (a) Loro `controlTurn(steer)` `AlreadyProgressed { status: "seen" }` with newer
        //     `u2` in `:meta.latestUserMsgId` MUST short-circuit (0 `:meta` rewind, 0 dispatch) ---
        seed_session_meta(&ctx.ns, &sid_seen, "m-1", "loro", "cfg-1").await;
        let doc_seen = session_doc(&ctx.ns, &sid_seen);
        doc_seen
            .apply_patch(
                wire_patch(json!([
                    {
                        "op": "set",
                        "path": ["history"],
                        "value": [{ "id": "a1", "role": "assistant", "userTurnId": "u0", "finished": false }]
                    },
                    {
                        "op": "set",
                        "path": ["mq"],
                        "value": [{
                            "userTurnId": "u1",
                            "operationId": "queue:u1",
                            "userId": "user-1",
                            "task": "steer u1",
                            "timestamp": "2026-12-20T00:00:01.000Z",
                            "acpSessionConfig": { "prompt": "steer u1", "cliType": "builtin", "agentType": "codex" }
                        }]
                    }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed sid_seen");
        sync_rooms(
            &ctx.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_seen))],
        )
        .await;

        let ns_b_seen = ctx_b.ns.clone();
        let sid_seen_hook = sid_seen.clone();
        rpc.set_steer_hook(Arc::new(move |_| {
            let ns_b = ns_b_seen.clone();
            let sid = sid_seen_hook.clone();
            Box::pin(async move {
                let doc_b = session_doc(&ns_b, &sid);
                let _ = read_doc_root(&doc_b).await;
                sync_rooms(
                    &ns_b,
                    vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
                )
                .await;
                let root = read_doc_root(&doc_b).await;
                let history = root["history"].as_array().cloned().unwrap_or_default();
                let u1_idx = history
                    .iter()
                    .position(|e| e["id"].as_str() == Some("u1"))
                    .expect("peer b must observe synced u1 in history");
                doc_b
                    .apply_patch(
                        wire_patch(json!([
                            { "op": "set", "path": ["history", u1_idx, "status"], "value": "seen" },
                            {
                                "op": "arr_splice",
                                "path": ["history"],
                                "at": history.len(),
                                "del": 0,
                                "items": [{
                                    "id": "u2",
                                    "role": "user",
                                    "status": "prepared",
                                    "content": "later prepared",
                                    "timestamp": "2026-12-20T00:00:05.000Z"
                                }]
                            }
                        ]))
                        .0,
                        None,
                    )
                    .await
                    .expect("peer b mark seen + u2");
                ns_b.meta()
                    .batch(
                        vec![set_doc_meta_field(
                            session_doc_id(&sid),
                            "latestUserMsgId",
                            wire_val(&json!("u2")),
                        )],
                        None,
                    )
                    .await
                    .expect("peer b set latest u2");
                sync_rooms(
                    &ns_b,
                    vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
                )
                .await;
                Ok(json!({ "ok": false, "applied": false, "disposition": "no-active-turn" }))
            })
        }));

        let _ = rpc.take_calls();
        let seen_res: ControlTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid_seen.0,
                "machineId": "m-1",
                "action": "steer",
                "turnId": "a1",
                "messageId": "u1"
            }),
        )
        .await;
        assert!(
            matches!(seen_res, ControlTurnResult::NotApplied { .. }),
            "expected NotApplied after seen short-circuit, got {seen_res:?}"
        );
        let seen_meta = load_session_meta_fields(&ctx.ns, &sid_seen)
            .await
            .expect("seen meta");
        assert_eq!(
            seen_meta["latestUserMsgId"],
            json!("u2"),
            "steer.rs seen short-circuit MUST NOT rewind latestUserMsgId from u2 to u1"
        );
        assert!(
            !rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/dispatch-turn"),
            "steer.rs seen short-circuit MUST NOT re-dispatch u1"
        );

        // --- (b) Loro `controlTurn(steer)` Branch (c2) promoting `pending_apply -> pending` while
        //     concurrent `u2` owns `:meta.latestUserMsgId` preserves `u2` & skips dispatch ---
        seed_session_meta(&ctx.ns, &sid_promote, "m-1", "loro", "cfg-1").await;
        let doc_prom = session_doc(&ctx.ns, &sid_promote);
        doc_prom
            .apply_patch(
                wire_patch(json!([
                    {
                        "op": "set",
                        "path": ["history"],
                        "value": [{ "id": "a1", "role": "assistant", "userTurnId": "u0", "finished": false }]
                    },
                    {
                        "op": "set",
                        "path": ["mq"],
                        "value": [{
                            "userTurnId": "u1",
                            "operationId": "queue:u1",
                            "userId": "user-1",
                            "task": "steer u1 promote",
                            "timestamp": "2026-12-20T00:00:01.000Z",
                            "acpSessionConfig": { "prompt": "steer u1 promote", "cliType": "builtin", "agentType": "codex" }
                        }]
                    }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed sid_promote");
        sync_rooms(
            &ctx.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_promote))],
        )
        .await;

        let ns_b_prom = ctx_b.ns.clone();
        let sid_prom_hook = sid_promote.clone();
        rpc.set_steer_hook(Arc::new(move |_| {
            let ns_b = ns_b_prom.clone();
            let sid = sid_prom_hook.clone();
            Box::pin(async move {
                let doc_b = session_doc(&ns_b, &sid);
                let _ = read_doc_root(&doc_b).await;
                sync_rooms(
                    &ns_b,
                    vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
                )
                .await;
                let root = read_doc_root(&doc_b).await;
                let history = root["history"].as_array().cloned().unwrap_or_default();
                assert!(
                    history.iter().any(|e| e["id"].as_str() == Some("u1")),
                    "peer b must observe synced u1 in history"
                );
                doc_b
                    .apply_patch(
                        wire_patch(json!([{
                            "op": "arr_splice",
                            "path": ["history"],
                            "at": history.len(),
                            "del": 0,
                            "items": [{
                                "id": "u2",
                                "role": "user",
                                "status": "prepared",
                                "content": "later prepared",
                                "timestamp": "2026-12-20T00:00:06.000Z"
                            }]
                        }]))
                        .0,
                        None,
                    )
                    .await
                    .expect("peer b append u2");
                ns_b.meta()
                    .batch(
                        vec![set_doc_meta_field(
                            session_doc_id(&sid),
                            "latestUserMsgId",
                            wire_val(&json!("u2")),
                        )],
                        None,
                    )
                    .await
                    .expect("peer b set latest u2");
                sync_rooms(
                    &ns_b,
                    vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
                )
                .await;
                Ok(json!({ "ok": false, "applied": false, "disposition": "no-active-turn" }))
            })
        }));

        let _ = rpc.take_calls();
        let prom_res: ControlTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid_promote.0,
                "machineId": "m-1",
                "action": "steer",
                "turnId": "a1",
                "messageId": "u1"
            }),
        )
        .await;
        assert!(
            matches!(prom_res, ControlTurnResult::NotApplied { .. }),
            "expected NotApplied after promotion, got {prom_res:?}"
        );
        let prom_root = read_doc_root(&doc_prom).await;
        assert!(
            prom_root["history"]
                .as_array()
                .is_some_and(|h| h.iter().any(|e| {
                    e["id"].as_str() == Some("u1") && e["status"].as_str() == Some("pending")
                })),
            "Branch (c2) MUST still promote u1 pending_apply -> pending"
        );
        let prom_meta = load_session_meta_fields(&ctx.ns, &sid_promote)
            .await
            .expect("prom meta");
        assert_eq!(
            prom_meta["latestUserMsgId"],
            json!("u2"),
            "monotonic publish_send_meta_cas MUST preserve newer u2"
        );
        assert!(
            !rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/dispatch-turn"),
            "Branch (c2) MUST NOT dispatch u1 while u2 owns latestUserMsgId"
        );
        rpc.clear_steer_hook();

        // --- (c) Online bounded `[doc]` pull in `publish_send_meta_cas` when `cur_latest` (`u2`)
        //     is on cloud `:s:<sid>` but absent from Peer A's local doc ---
        seed_session_meta(&ctx.ns, &sid_pull, "m-1", "loro", "cfg-1").await;
        let doc_pull = session_doc(&ctx.ns, &sid_pull);
        doc_pull
            .apply_patch(
                wire_patch(json!([
                    {
                        "op": "set",
                        "path": ["history"],
                        "value": [{ "id": "u1", "role": "user", "status": "pending", "content": "older" }]
                    },
                    { "op": "set", "path": ["mq"], "value": [] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed sid_pull");
        sync_rooms(
            &ctx.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_pull))],
        )
        .await;

        let doc_pull_b = session_doc(&ctx_b.ns, &sid_pull);
        let _ = read_doc_root(&doc_pull_b).await;
        sync_rooms(
            &ctx_b.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_pull))],
        )
        .await;
        doc_pull_b
            .apply_patch(
                wire_patch(json!([{
                    "op": "set",
                    "path": ["mq"],
                    "value": [{ "userTurnId": "u2", "task": "newer queued" }]
                }]))
                .0,
                None,
            )
            .await
            .expect("peer b write u2 to mq");
        ctx_b
            .ns
            .meta()
            .batch(
                vec![set_doc_meta_field(
                    session_doc_id(&sid_pull),
                    "latestUserMsgId",
                    wire_val(&json!("u2")),
                )],
                None,
            )
            .await
            .expect("peer b set latest u2");
        sync_rooms(
            &ctx_b.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_pull))],
        )
        .await;
        sync_rooms(&ctx.ns, vec![RoomKey::meta()]).await;
        assert!(
            !mq_contains(&read_doc_root(&doc_pull).await, "u2"),
            "precondition: Peer A local doc does not have u2 yet"
        );

        let _ = rpc.take_calls();
        let retry_res: RetryPendingInputResult = call_rpc(
            &ctx.rt,
            &ws,
            "retryPendingInput",
            json!({ "sessionId": sid_pull.0, "inputId": "u1" }),
        )
        .await;
        assert_eq!(retry_res.state, RetryPendingInputState::Pending);
        let pull_meta = load_session_meta_fields(&ctx.ns, &sid_pull)
            .await
            .expect("pull meta");
        assert_eq!(
            pull_meta["latestUserMsgId"],
            json!("u2"),
            "publish_send_meta_cas MUST pull [doc] once, see u2 in mq, and NEVER rewind to u1"
        );
        assert!(
            !rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/dispatch-turn"),
            "retryPendingInput MUST NOT dispatch u1 while u2 owns latestUserMsgId"
        );

        drop(ctx_b.rt.stop().await);
        drop(ctx.rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// 7. `#612` P1-1: `send_roost_guide_turn` -> `finish_roost_steer_after_rpc`
//    MUST NOT suppress an already-confirmed server primary in `lody_mc_supp_v1`
//    when `:s:<sid>` upload fails with HTTP 403 across Branches (a), (b), (c1),
//    while newly sealed primaries still suppress on 403.
// ===========================================================================

#[test]
fn inv6_r5_p1_1_track_a_confirmed_roost_primary_never_suppressed_on_guide_403() {
    run_async_test(async {
        let dir = make_temp_dir("r5-a-p1-1-supp");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let rpc = Arc::new(RecordingRpcPort::new());
        let ws = WorkspaceId("ws-r5-a-p1-1".into());
        let sid = SessionId("99000000-0000-4990-8990-000000000531".into());

        let ctx = start_encrypted_runtime_with_store(
            &dir,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc),
            &ws,
            "user-1",
            0x54,
        )
        .await;
        seed_machine(
            &ctx.ns,
            &ws,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;
        seed_session_meta(&ctx.ns, &sid, "m-1", "roost", "cfg-1").await;
        let _ = seed_session_doc_mq(&ctx.ns, &sid, false, json!([])).await;

        let roost = ctx.ns.roost(session_roost_id(&ws, &sid));
        let _ = seal_roost_turn(
            &roost,
            [0x15u8; 32],
            "message",
            "a1",
            "primary",
            json!({
                "id": "a1",
                "role": "assistant",
                "userTurnId": "u0",
                "status": "running",
                "content": "streaming",
                "timestamp": "2026-12-20T00:00:00.000Z"
            }),
            vec![],
        )
        .await;
        let _ = seal_roost_turn(
            &roost,
            [0x15u8; 32],
            "message",
            "u_confirmed",
            "primary",
            json!({
                "id": "u_confirmed",
                "role": "user",
                "status": "pending_apply",
                "content": "already confirmed server primary",
                "timestamp": "2026-12-20T00:00:01.000Z"
            }),
            vec![],
        )
        .await;
        sync_rooms(
            &ctx.ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid)),
            ],
        )
        .await;
        assert!(scan_supp_table(&roost).await.0.is_empty());

        let doc_needle = format!("%3As%3A{}", sid.0);
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &doc_needle, Some(SimFault::Forbidden))
            .await;

        // Branch (a): Applied
        rpc.set_steer_reply(Ok(json!({ "ok": true, "applied": true })));
        let res_a: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "id": "u_confirmed",
                "text": "already confirmed server primary",
                "guide": true
            }),
        )
        .await;
        assert!(
            matches!(res_a, SendTurnResult::Accepted { ref id, rpc_accepted: Some(true) } if id == "u_confirmed"),
            "Branch (a) expected Accepted(true), got {res_a:?}"
        );
        assert!(
            scan_supp_table(&roost).await.0.is_empty(),
            "Branch (a) MUST NEVER suppress already-confirmed server primary P1"
        );

        // Branch (b): RecoveryOwned
        rpc.set_steer_reply(Ok(json!({
            "ok": false,
            "applied": false,
            "recoveryOwned": true,
            "disposition": "busy"
        })));
        let res_b: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "id": "u_confirmed",
                "text": "already confirmed server primary",
                "guide": true
            }),
        )
        .await;
        assert!(
            matches!(res_b, SendTurnResult::Unknown { ref id, .. } if id == "u_confirmed"),
            "Branch (b) under 403 upload expected Unknown, got {res_b:?}"
        );
        assert!(
            scan_supp_table(&roost).await.0.is_empty(),
            "Branch (b) MUST NEVER suppress already-confirmed server primary P1"
        );

        // Branch (c1): WriteBlocked
        rpc.set_steer_reply(Ok(json!({
            "ok": false,
            "applied": false,
            "disposition": "no-active-turn"
        })));
        let res_c1: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "id": "u_confirmed",
                "text": "already confirmed server primary",
                "guide": true
            }),
        )
        .await;
        assert!(
            matches!(res_c1, SendTurnResult::Unknown { ref id, .. } if id == "u_confirmed"),
            "Branch (c1) under 403 upload expected Unknown, got {res_c1:?}"
        );
        assert!(
            scan_supp_table(&roost).await.0.is_empty(),
            "Branch (c1) MUST NEVER suppress already-confirmed server primary P1"
        );

        // Contrast: a brand-new locally sealed primary `u_new` hitting 403 MUST STILL be suppressed
        // with `last_error_403 = true`!
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &doc_needle, None)
            .await;
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", Some(SimFault::Forbidden))
            .await;
        let res_new: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "id": "u_new",
                "text": "newly sealed primary hitting 403",
                "guide": true
            }),
        )
        .await;
        assert!(
            matches!(res_new, SendTurnResult::Unknown { ref id, .. } if id == "u_new"),
            "newly sealed primary hitting 403 expected Unknown, got {res_new:?}"
        );
        let (supp_after, _) = scan_supp_table(&roost).await;
        assert_eq!(
            supp_after.len(),
            1,
            "newly sealed primary hitting 403 MUST still record suppression"
        );
        assert_eq!(supp_after[0]["business_id"], json!("u_new"));
        assert_eq!(supp_after[0]["last_error_403"], json!(true));

        drop(ctx.rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// 8. `#612` P1-2: `steer_interrupt_queued_input` `caller_already_owns_unmodified_head`
//    MUST enter `needs_row_prep` to backfill `acpSessionConfig` & re-sign `e2eeIntent`,
//    repair mismatched `humanInputReceipts[id].userId`, and clear non-human `author`.
// ===========================================================================

#[test]
fn inv6_r5_p1_2_track_a_interrupt_queued_re_signs_repairs_receipt_and_clears_non_human_author() {
    run_async_test(async {
        let dir = make_temp_dir("r5-a-p1-2-interrupt");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let rpc = Arc::new(RecordingRpcPort::new());
        let ws = WorkspaceId("ws-r5-a-p1-2".into());

        let ctx = start_encrypted_runtime_with_store(
            &dir,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc),
            &ws,
            "user-1",
            0x55,
        )
        .await;
        seed_machine(
            &ctx.ns,
            &ws,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;

        let setup_session = |sid: SessionId, mq_head: Value, receipts: Option<Value>| {
            let ns = ctx.ns.clone();
            let ws_inner = ws.clone();
            async move {
                seed_session_meta(&ns, &sid, "m-1", "roost", "cfg-1").await;
                let doc = session_doc(&ns, &sid);
                let mut ops = vec![
                    json!({
                        "op": "set",
                        "path": ["history"],
                        "value": [{ "id": "running", "role": "assistant", "finished": false }]
                    }),
                    json!({ "op": "set", "path": ["mq"], "value": [mq_head] }),
                ];
                if let Some(rcpt) = receipts {
                    ops.push(json!({ "op": "set", "path": ["humanInputReceipts"], "value": rcpt }));
                }
                doc.apply_patch(wire_patch(Value::Array(ops)).0, None)
                    .await
                    .expect("seed interrupt doc");
                let roost = ns.roost(session_roost_id(&ws_inner, &sid));
                let _ = seal_roost_turn(
                    &roost,
                    [0x55u8; 32],
                    "message",
                    "running",
                    "primary",
                    json!({
                        "id": "running",
                        "role": "assistant",
                        "userTurnId": "u0",
                        "status": "running",
                        "content": "streaming",
                        "timestamp": "2026-12-20T00:00:00.000Z"
                    }),
                    vec![],
                )
                .await;
                sync_rooms(
                    &ns,
                    vec![
                        RoomKey::meta(),
                        RoomKey::doc(session_doc_id(&sid)),
                        RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws_inner, &sid)),
                    ],
                )
                .await;
                doc
            }
        };

        // --- (a) Encrypted head missing `cliType`/`agentType` -> MUST normalize & re-sign ---
        let sid_a = SessionId("99000000-0000-4990-8990-000000000541".into());
        let doc_a = setup_session(
            sid_a.clone(),
            json!({
                "userTurnId": "q-unnorm",
                "userId": "user-1",
                "e2eeIntent": "stale-unsigned-for-backfill",
                "acpSessionConfig": { "prompt": "needs backfill" }
            }),
            None,
        )
        .await;
        let res_a: ControlTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid_a.0,
                "machineId": "m-1",
                "action": "steer",
                "interrupt": true,
                "turnId": "running",
                "messageId": "q-unnorm"
            }),
        )
        .await;
        assert_eq!(res_a, ControlTurnResult::Applied);
        let root_a = read_doc_root(&doc_a).await;
        assert_eq!(
            root_a["mq"][0]["acpSessionConfig"]["cliType"],
            json!("builtin")
        );
        assert_eq!(
            root_a["mq"][0]["acpSessionConfig"]["agentType"],
            json!("claude-code")
        );
        assert_ne!(
            root_a["mq"][0]["e2eeIntent"],
            json!("stale-unsigned-for-backfill"),
            "encrypted interrupt MUST re-sign e2eeIntent when acpSessionConfig needed backfill"
        );
        assert!(
            root_a["mq"][0]["e2eeIntent"]
                .as_str()
                .is_some_and(|s| !s.is_empty())
        );
        assert_eq!(
            root_a["humanInputReceipts"]["q-unnorm"]["userId"],
            json!("user-1")
        );

        // --- (b) Mismatched `humanInputReceipts[id].userId = "user-B"` -> MUST repair to "user-1" ---
        let sid_b = SessionId("99000000-0000-4990-8990-000000000542".into());
        let doc_b = setup_session(
            sid_b.clone(),
            json!({
                "userTurnId": "q-mismatch",
                "userId": "user-1",
                "e2eeIntent": "old-sig-b",
                "acpSessionConfig": { "prompt": "mismatched receipt", "cliType": "builtin", "agentType": "claude-code" }
            }),
            Some(json!({ "q-mismatch": { "userId": "user-B" } })),
        )
        .await;
        let res_b: ControlTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid_b.0,
                "machineId": "m-1",
                "action": "steer",
                "interrupt": true,
                "turnId": "running",
                "messageId": "q-mismatch"
            }),
        )
        .await;
        assert_eq!(res_b, ControlTurnResult::Applied);
        let root_b = read_doc_root(&doc_b).await;
        assert_eq!(
            root_b["humanInputReceipts"]["q-mismatch"]["userId"],
            json!("user-1"),
            "mismatched humanInputReceipts[id].userId MUST be repaired to caller user-1"
        );
        assert_ne!(root_b["mq"][0]["e2eeIntent"], json!("old-sig-b"));

        // --- (c) Non-human `author` with `userId == caller` & no receipt -> MUST clear author & stamp receipt ---
        let sid_c = SessionId("99000000-0000-4990-8990-000000000543".into());
        let doc_c = setup_session(
            sid_c.clone(),
            json!({
                "userTurnId": "q-nonhuman",
                "userId": "user-1",
                "author": { "kind": "agent", "name": "scheduler" },
                "e2eeIntent": "old-sig-c",
                "acpSessionConfig": { "prompt": "nonhuman", "cliType": "builtin", "agentType": "claude-code" }
            }),
            None,
        )
        .await;
        let res_c: ControlTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid_c.0,
                "machineId": "m-1",
                "action": "steer",
                "interrupt": true,
                "turnId": "running",
                "messageId": "q-nonhuman"
            }),
        )
        .await;
        assert_eq!(res_c, ControlTurnResult::Applied);
        let root_c = read_doc_root(&doc_c).await;
        assert!(
            root_c["mq"][0].get("author").is_none(),
            "non-human author MUST be cleared on human interrupt takeover"
        );
        assert_eq!(
            root_c["humanInputReceipts"]["q-nonhuman"]["userId"],
            json!("user-1"),
            "humanInputReceipts MUST be stamped for caller user-1"
        );
        assert_ne!(root_c["mq"][0]["e2eeIntent"], json!("old-sig-c"));

        drop(ctx.rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// 9. `#619` P1-1: Roost `controlTurn(action="steer")` (`interrupt=true` and
//    `interrupt=false`) MUST check `{ws}:sh:{sid}` Roost history and sibling
//    `mq` rows for duplicate target IDs, rejecting with `message_not_queued`
//    with 0 `mq`/Roost writes and 0 `session/cancel`/`session/steer` RPCs.
// ===========================================================================

#[test]
fn inv6_r6_p1_1_roost_steer_interrupt_and_non_interrupt_reject_duplicate_roost_history_and_mq() {
    run_async_test(async {
        let dir = make_temp_dir("r6-a-p1-1-roost-dup-steer");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let rpc = Arc::new(RecordingRpcPort::new());
        let ws = WorkspaceId("ws-r6-a-p1-1".into());

        let ctx = start_encrypted_runtime_with_store(
            &dir,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc),
            &ws,
            "user-1",
            0x66,
        )
        .await;
        seed_machine(
            &ctx.ns,
            &ws,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;

        let setup_roost_session =
            |sid: SessionId, mq_rows: Value, existing_roost_user_id: Option<&'static str>| {
                let ns = ctx.ns.clone();
                let ws_inner = ws.clone();
                async move {
                    seed_session_meta(&ns, &sid, "m-1", "roost", "cfg-1").await;
                    let doc = session_doc(&ns, &sid);
                    doc.apply_patch(
                        wire_patch(json!([
                            { "op": "set", "path": ["history"], "value": [] },
                            { "op": "set", "path": ["mq"], "value": mq_rows }
                        ]))
                        .0,
                        None,
                    )
                    .await
                    .expect("seed roost dup doc");
                    let roost = ns.roost(session_roost_id(&ws_inner, &sid));
                    let _ = seal_roost_turn(
                        &roost,
                        [0x66u8; 32],
                        "message",
                        "running",
                        "primary",
                        json!({
                            "id": "running",
                            "role": "assistant",
                            "userTurnId": "u0",
                            "status": "running",
                            "content": "streaming",
                            "timestamp": "2026-12-20T00:00:00.000Z"
                        }),
                        vec![],
                    )
                    .await;
                    if let Some(existing_id) = existing_roost_user_id {
                        let _ = seal_roost_turn(
                            &roost,
                            [0x77u8; 32],
                            "message",
                            existing_id,
                            "primary",
                            json!({
                                "id": existing_id,
                                "role": "user",
                                "status": "pending_apply",
                                "content": "already in roost",
                                "userId": "user-1",
                                "timestamp": "2026-12-20T00:00:01.000Z"
                            }),
                            vec![],
                        )
                        .await;
                    }
                    sync_rooms(
                        &ns,
                        vec![
                            RoomKey::meta(),
                            RoomKey::doc(session_doc_id(&sid)),
                            RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws_inner, &sid)),
                        ],
                    )
                    .await;
                    doc
                }
            };

        // --- (a) `interrupt=true` paused item whose `queue-resend:u1` already exists in Roost ---
        let sid_a = SessionId("99000000-0000-4990-8990-000000000601".into());
        let doc_a = setup_roost_session(
            sid_a.clone(),
            json!([{
                "userTurnId": "u1",
                "userId": "user-1",
                "paused": true,
                "acpSessionConfig": { "prompt": "paused dup", "cliType": "builtin", "agentType": "claude-code" }
            }]),
            Some("queue-resend:u1"),
        )
        .await;
        let mq_before_a = read_doc_root(&doc_a).await["mq"].clone();
        let roost_a = ctx.ns.roost(session_roost_id(&ws, &sid_a));
        let roost_before_a = read_all_roost_turns(&roost_a).await.len();
        rpc.take_calls();
        let res_a: ControlTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid_a.0,
                "machineId": "m-1",
                "action": "steer",
                "interrupt": true,
                "turnId": "running",
                "messageId": "u1"
            }),
        )
        .await;
        assert_eq!(
            res_a,
            ControlTurnResult::NotApplied {
                reason: Some("message_not_queued".to_string())
            },
            "Roost interrupt=true MUST reject when queue-resend:u1 already exists in Roost history"
        );
        assert_eq!(read_doc_root(&doc_a).await["mq"], mq_before_a);
        assert_eq!(read_all_roost_turns(&roost_a).await.len(), roost_before_a);
        assert!(
            rpc.take_calls().is_empty(),
            "zero session/cancel RPCs allowed"
        );

        // --- (b) `interrupt=false` paused item whose `queue-resend:u2` already exists in Roost ---
        let sid_b = SessionId("99000000-0000-4990-8990-000000000602".into());
        let doc_b = setup_roost_session(
            sid_b.clone(),
            json!([{
                "userTurnId": "u2",
                "userId": "user-1",
                "paused": true,
                "acpSessionConfig": { "prompt": "paused non-interrupt dup", "cliType": "builtin", "agentType": "claude-code" }
            }]),
            Some("queue-resend:u2"),
        )
        .await;
        let mq_before_b = read_doc_root(&doc_b).await["mq"].clone();
        let roost_b = ctx.ns.roost(session_roost_id(&ws, &sid_b));
        let roost_before_b = read_all_roost_turns(&roost_b).await.len();
        rpc.take_calls();
        let res_b: ControlTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid_b.0,
                "machineId": "m-1",
                "action": "steer",
                "turnId": "running",
                "messageId": "u2"
            }),
        )
        .await;
        assert_eq!(
            res_b,
            ControlTurnResult::NotApplied {
                reason: Some("message_not_queued".to_string())
            },
            "Roost interrupt=false MUST reject when queue-resend:u2 already exists in Roost history"
        );
        assert_eq!(read_doc_root(&doc_b).await["mq"], mq_before_b);
        assert_eq!(read_all_roost_turns(&roost_b).await.len(), roost_before_b);
        assert!(
            rpc.take_calls().is_empty(),
            "zero session/steer RPCs allowed"
        );

        // --- (c) `interrupt=false` paused item colliding with sibling `mq` row `queue-resend:u3` ---
        let sid_c = SessionId("99000000-0000-4990-8990-000000000603".into());
        let doc_c = setup_roost_session(
            sid_c.clone(),
            json!([
                {
                    "userTurnId": "u3",
                    "userId": "user-1",
                    "paused": true,
                    "acpSessionConfig": { "prompt": "paused sibling dup", "cliType": "builtin", "agentType": "claude-code" }
                },
                {
                    "userTurnId": "queue-resend:u3",
                    "userId": "user-1",
                    "acpSessionConfig": { "prompt": "already in mq", "cliType": "builtin", "agentType": "claude-code" }
                }
            ]),
            None,
        )
        .await;
        let mq_before_c = read_doc_root(&doc_c).await["mq"].clone();
        let roost_c = ctx.ns.roost(session_roost_id(&ws, &sid_c));
        let roost_before_c = read_all_roost_turns(&roost_c).await.len();
        rpc.take_calls();
        let res_c: ControlTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid_c.0,
                "machineId": "m-1",
                "action": "steer",
                "turnId": "running",
                "messageId": "u3"
            }),
        )
        .await;
        assert_eq!(
            res_c,
            ControlTurnResult::NotApplied {
                reason: Some("message_not_queued".to_string())
            },
            "Roost interrupt=false MUST reject when sibling mq row already has queue-resend:u3"
        );
        assert_eq!(read_doc_root(&doc_c).await["mq"], mq_before_c);
        assert_eq!(read_all_roost_turns(&roost_c).await.len(), roost_before_c);
        assert!(
            rpc.take_calls().is_empty(),
            "zero session/steer RPCs allowed"
        );

        drop(ctx.rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}
