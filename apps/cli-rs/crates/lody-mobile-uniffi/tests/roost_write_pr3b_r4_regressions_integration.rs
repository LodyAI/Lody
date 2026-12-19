//! Focused real-`RepoEngine` + deterministic `SimStreamsCloud` + real `LoroE2eeRuntimeEngine`
//! regression tests for all 5 Round-4 blind audit P1 findings (`#479` P1-1..P1-3, `#480` P1-1..P1-2):
//!
//! 1. `#479` P1-1: Real-daemon `promotion-failed` where daemon already flipped Roost or Loro
//!    history to `"pending"` leaving `:meta` untouched -> client repairs `:meta.latestUserMsgId`,
//!    confirms `[:meta]`, clears `uncertain_input`, and fires `session/dispatch-turn`.
//! 2. `#479` P1-2: Loro `controlTurn(action=steer)` on `EligibleForPromotion`:
//!    - `promotion-failed` (including paused `queue-resend:` split-ID) pulls remote, removes `mq`
//!      (0 `mq`+`history` coexistence!), repairs `:meta`, and fires `session/dispatch-turn`.
//!    - non-`promotion-failed` `busy` (`recoveryOwned: false`) with untouched `pending_apply`
//!      cleanly rolls back `history` after remote pull and confirms `[doc]`.
//!    - strict pull failure fails closed (removes `mq`, preserves `history`, returns
//!      `NotApplied("steer_outcome_unknown")`).
//! 3. `#479` P1-3: Mid-send E2EE custody transitions (`PendingWipe`, `UpgradeRequired`, `Locked`)
//!    between `pregate_workspace_write` and `sign_member_turn` on real `LoroE2eeRuntimeEngine`
//!    return canonical `"e2ee_device_revoked"` / `"e2ee_upgrade_required"` /
//!    `"e2ee_workspace_locked"` (never `"forbidden"` or retryable `"session_not_ready"`).
//! 4. `#480` P1-1: Pre-existing `last_error_403: true` suppression in `lody_mc_supp_v1` survives
//!    a `!remote_configured` (local-only / degraded) Roost write while the new local write renders
//!    cleanly without self-suppression.
//! 5. `#480` P1-2: Roost `controlTurn(action=steer, interrupt=true)` on a 403-burned `mq[0]`
//!    (both unpaused and paused) writes `supersession` retiring `T_old`, rotates `mq[0].userTurnId`
//!    to a fresh UUID v4 + re-signs real `e2eeIntent`, clears `burn`, confirms `[doc, roost]`, and
//!    calls `session/cancel { pauseInbox: false }` (while failing Roost upload skips cancel, and
//!    non-burned `interrupt=true` still performs 0 Roost writes).

#![forbid(unsafe_code)]

#[allow(dead_code)]
mod pr3b_support;

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use lody_client::e2ee::{ClientE2eeEngine, VerifiedNamespaceEncryption};
use lody_client::host_bridge::ClientHostBridge;
use lody_client::{ClientStartConfig, LodyClientPort, LodyClientRuntime, LoroE2eeRuntimeEngine};
use lody_core::{
    AuthAndAccessPort, E2eeControlPort, LodyControlBackend, ServerId, ServerProfile,
    StreamsTokenPort,
};
use lody_mobile_projection::{
    ControlTurnResult, ManageMessageQueueResult, ManageMessageQueueResultState, SendTurnResult,
};
use lody_ports::{
    ClockPort, IrohRelaySet, MachineAccessCheck, MachineAccessDecision, MachineId, PortResult,
    SessionId, StreamsSyncToken, UserId, VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_e2ee::{
    CustodyScope, E2eeBackend, E2eeStore as _, SimControlCloud, SqliteE2eeStore, WipeReason,
};
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{RoomKey, RoomKind};
use loro_repo_client::{ClientOptions, NamespaceConfig};
use loro_repo_engine::{
    ContentProtector, LodyKeyringProtector, RepoEngine, SimFault, SimOp, SimStreamsCloud,
    StreamsBackend,
};
use pr3b_support::{
    InspectableRoostTurn, MemKekPort, PlaintextE2eeEngine, RecordingRpcPort, TestBackend,
    TestHostBridge, attach_workspace, call_rpc, load_session_meta_fields, make_temp_dir,
    open_and_read_projected_session, read_all_roost_turns, read_doc_root, run_async_test,
    scan_supp_table, seal_roost_turn, seed_machine, seed_session_meta, session_doc, session_doc_id,
    session_roost_id, start_encrypted_runtime, start_plaintext_runtime, sync_doc, sync_rooms,
    sync_roost, test_profile, wire_patch, wire_val,
};
use serde_json::{Value, json};

fn mq_contains(root: &Value, id: &str) -> bool {
    root["mq"]
        .as_array()
        .is_some_and(|arr| arr.iter().any(|item| item["userTurnId"] == id))
}

fn count_supersessions(turns: &[InspectableRoostTurn]) -> usize {
    turns
        .iter()
        .filter(|t| t.envelope["lodyHistory"]["kind"] == "supersession")
        .count()
}

fn is_uuid_v4_like(s: &str) -> bool {
    let parts: Vec<&str> = s.split('-').collect();
    parts.len() == 5
        && parts[0].len() == 8
        && parts[1].len() == 4
        && parts[2].len() == 4
        && parts[2].starts_with('4')
        && parts[3].len() == 4
        && parts[4].len() == 12
        && parts
            .iter()
            .all(|p| p.bytes().all(|b| b.is_ascii_hexdigit()))
}

// ===========================================================================
// Regression 1 (`#479` P1-1): Real-daemon `promotion-failed` where daemon
// already flipped Roost or Loro history to `"pending"` leaving `:meta`
// untouched -> client repairs `:meta.latestUserMsgId`, confirms `[:meta]`,
// clears `uncertain_input`, and fires `session/dispatch-turn`.
// ===========================================================================

#[test]
fn r4_p1_1_real_daemon_promotion_failed_history_already_pending_repairs_meta_and_dispatches_roost_and_loro()
 {
    run_async_test(async {
        let dir = make_temp_dir("r4-p1-1-client");
        let dir_daemon = make_temp_dir("r4-p1-1-daemon");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-r4-p1-1".into());
        let sid_roost = SessionId("41414141-4141-4414-8414-414141414101".into());
        let sid_loro = SessionId("41414141-4141-4414-8414-414141414102".into());
        let rpc = Arc::new(RecordingRpcPort::new());

        let (_eng, client, rt, e2ee) =
            start_plaintext_runtime(&dir, Arc::clone(&cloud), [0x11u8; 32], Arc::clone(&rpc)).await;
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());

        // Separate peer runtime acting as the real daemon writing directly to SimStreamsCloud.
        let daemon_seed = [0x99u8; 32];
        let (_daemon_eng, daemon_client, _daemon_rt, daemon_e2ee) = start_plaintext_runtime(
            &dir_daemon,
            Arc::clone(&cloud),
            daemon_seed,
            Arc::new(RecordingRpcPort::new()),
        )
        .await;
        daemon_e2ee.set_plaintext(&ws);
        attach_workspace(&_daemon_rt, &ws).await;
        let ns_daemon = daemon_client.namespace(&ws.0, NamespaceConfig::default());

        seed_machine(
            &ns,
            &ws,
            "m-1",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;
        seed_session_meta(&ns, &sid_roost, "m-1", "roost", "cfg-1").await;
        seed_session_meta(&ns, &sid_loro, "m-1", "loro", "cfg-1").await;

        // Seed `:meta.latestUserMsgId` to previous turns (real state during an active turn).
        ns.meta()
            .batch(
                vec![
                    set_doc_meta_field(
                        session_doc_id(&sid_roost),
                        "latestUserMsgId",
                        wire_val(&json!("u-r-prev")),
                    ),
                    set_doc_meta_field(
                        session_doc_id(&sid_loro),
                        "latestUserMsgId",
                        wire_val(&json!("u-l-prev")),
                    ),
                ],
                None,
            )
            .await
            .expect("seed previous latestUserMsgId");

        // Seed active assistant turn on Roost + queued item `q-r-ctrl-pf`.
        let roost_c = ns.roost(session_roost_id(&ws, &sid_roost));
        let (_, daemon_owner, _) = seal_roost_turn(
            &roost_c,
            daemon_seed,
            "message",
            "asst-r-active",
            "primary",
            json!({
                "id": "asst-r-active",
                "role": "assistant",
                "userTurnId": "u-r-prev",
                "status": "processing",
                "finished": false,
                "timestamp": "2026-12-19T00:00:00.000Z",
                "items": []
            }),
            Vec::new(),
        )
        .await;
        let doc_roost = session_doc(&ns, &sid_roost);
        let _ = doc_roost
            .apply_patch(
                wire_patch(json!([{
                    "op": "set",
                    "path": ["mq"],
                    "value": [{
                        "userTurnId": "q-r-ctrl-pf",
                        "operationId": "queue:q-r-ctrl-pf",
                        "task": "queued roost steer promotion-failed",
                        "userId": "user-1",
                        "timestamp": "2026-12-19T00:00:01.000Z",
                        "acpSessionConfig": {
                            "prompt": "queued roost steer promotion-failed",
                            "inputBlocks": [{ "type": "text", "text": "queued roost steer promotion-failed" }],
                            "cliType": "builtin",
                            "agentType": "claude-code",
                            "chainDepth": 0
                        }
                    }]
                }]))
                .0,
                None,
            )
            .await
            .expect("seed roost doc");

        // Seed active assistant turn on Loro.
        let doc_loro = session_doc(&ns, &sid_loro);
        let _ = doc_loro
            .apply_patch(
                wire_patch(json!([{
                    "op": "set",
                    "path": ["history"],
                    "value": [
                        { "id": "u-l-prev", "role": "user", "status": "processing", "timestamp": "2026-12-19T00:00:00.000Z", "items": [{ "type": "text", "text": "prev" }] },
                        { "id": "asst-l-active", "role": "assistant", "userTurnId": "u-l-prev", "status": "processing", "finished": false, "timestamp": "2026-12-19T00:00:00.500Z", "items": [] }
                    ]
                }]))
                .0,
                None,
            )
            .await
            .expect("seed loro doc");

        sync_rooms(
            &ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_roost)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_roost)),
                RoomKey::doc(session_doc_id(&sid_loro)),
            ],
        )
        .await;

        // Open both sessions so warm snapshots exist, and register rooms on peer `ns_daemon`.
        let _ = open_and_read_projected_session(&rt, &ws, &sid_roost).await;
        let _ = open_and_read_projected_session(&rt, &ws, &sid_loro).await;
        let _ = read_all_roost_turns(&ns_daemon.roost(session_roost_id(&ws, &sid_roost))).await;
        let _ = read_doc_root(&session_doc(&ns_daemon, &sid_loro)).await;
        sync_rooms(
            &ns_daemon,
            vec![
                RoomKey::meta(),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_roost)),
                RoomKey::doc(session_doc_id(&sid_loro)),
            ],
        )
        .await;

        // --- Part A1: Roost `sendTurn(guide=true)` real-daemon `promotion-failed` ---
        // Daemon pulls client's pending_apply primary from cloud, writes a daemon `state:` patch
        // flipping `status = "pending"`, pushes `{ws}:sh:{sid}` to cloud, leaves `:meta` UNTOUCHED,
        // and returns `{ applied: false, recoveryOwned: true, disposition: "promotion-failed" }`.
        {
            let ns_c = ns.clone();
            let ns_d = ns_daemon.clone();
            let ws_d = ws.clone();
            let sid_d = sid_roost.clone();
            let owner_d = daemon_owner.clone();
            rpc.set_steer_hook(Arc::new(move |params: Value| {
                let (ns_c, ns_d, ws_d, sid_d, owner_d) = (
                    ns_c.clone(),
                    ns_d.clone(),
                    ws_d.clone(),
                    sid_d.clone(),
                    owner_d.clone(),
                );
                Box::pin(async move {
                    let utid = params["userTurnId"].as_str().unwrap_or("").to_string();
                    sync_roost(&ns_c, &ws_d, &sid_d).await;
                    sync_roost(&ns_d, &ws_d, &sid_d).await;
                    let r = ns_d.roost(session_roost_id(&ws_d, &sid_d));
                    let turns = read_all_roost_turns(&r).await;
                    let primary = turns
                        .iter()
                        .find(|t| {
                            t.envelope["lodyHistory"]["businessId"].as_str() == Some(utid.as_str())
                                && t.envelope["lodyHistory"]["segmentId"].as_str()
                                    == Some("primary")
                        })
                        .expect("daemon sees uploaded client primary on cloud");
                    let phys_id = primary.header["turn_id"]
                        .as_str()
                        .expect("phys")
                        .to_ascii_lowercase();
                    let _ = seal_roost_turn(
                        &r,
                        daemon_seed,
                        "message",
                        &utid,
                        &format!("state:{phys_id}:{owner_d}:daemon"),
                        json!({
                            "format": "lody-message-state",
                            "version": 1,
                            "primaryTurnId": phys_id,
                            "patches": [
                                { "kind": "set", "path": [{ "key": "status" }], "contentJson": "\"pending\"" },
                                { "kind": "set", "path": [{ "key": "read" }], "contentJson": "false" }
                            ]
                        }),
                        Vec::new(),
                    )
                    .await;
                    sync_roost(&ns_d, &ws_d, &sid_d).await;
                    Ok(json!({
                        "ok": true,
                        "applied": false,
                        "recoveryOwned": true,
                        "disposition": "promotion-failed"
                    }))
                })
            }));
        }

        let _ = rpc.take_calls();
        let res_r_guide: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_roost.0,
                "id": "u-r-guide-pf",
                "machineId": "m-1",
                "text": "roost guide real daemon promotion-failed",
                "guide": true
            }),
        )
        .await;
        assert_eq!(
            res_r_guide,
            SendTurnResult::Accepted {
                id: "u-r-guide-pf".into(),
                rpc_accepted: Some(true),
            },
            "Roost guide promotion-failed with already-pending history must repair :meta and dispatch"
        );
        // Verify daemon peer sees repaired `:meta.latestUserMsgId == "u-r-guide-pf"` on cloud!
        sync_rooms(&ns_daemon, vec![RoomKey::meta()]).await;
        let meta_r1 = load_session_meta_fields(&ns_daemon, &sid_roost)
            .await
            .expect("roost meta");
        assert_eq!(
            meta_r1.get("latestUserMsgId"),
            Some(&json!("u-r-guide-pf")),
            "Roost guide promotion-failed must publish and confirm :meta.latestUserMsgId"
        );
        // Verify client skipped redundant `state:` patch (only daemon's state patch exists!).
        let turns_r1 = read_all_roost_turns(&roost_c).await;
        let state_patches_r1: Vec<&InspectableRoostTurn> = turns_r1
            .iter()
            .filter(|t| {
                t.envelope["lodyHistory"]["businessId"] == "u-r-guide-pf"
                    && t.envelope["lodyHistory"]["segmentId"]
                        .as_str()
                        .is_some_and(|s| s.starts_with("state:"))
            })
            .collect();
        assert_eq!(
            state_patches_r1.len(),
            1,
            "client must skip redundant state: patch when daemon already flipped status=pending"
        );
        let calls_r1 = rpc.take_calls();
        assert!(
            calls_r1.iter().any(|c| {
                c.method == "session/dispatch-turn" && c.params["userTurnId"] == "u-r-guide-pf"
            }),
            "Roost guide must fire session/dispatch-turn: {calls_r1:?}"
        );
        // Verify `uncertain_input` was cleared on projected session.
        let snap_r1 = open_and_read_projected_session(&rt, &ws, &sid_roost).await;
        let projected_r1 = snap_r1["entries"]
            .as_array()
            .expect("projected entries")
            .iter()
            .find(|e| e["id"] == "u-r-guide-pf")
            .expect("u-r-guide-pf projected");
        assert_ne!(
            projected_r1.get("uncertain"),
            Some(&json!(true)),
            "uncertain_input must be cleared after :meta confirm"
        );

        // --- Part A2: Roost `controlTurn(action=steer)` with same real-daemon `promotion-failed` ---
        let _ = rpc.take_calls();
        let res_r_ctrl: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid_roost.0,
                "machineId": "m-1",
                "action": "steer",
                "turnId": "asst-r-active",
                "messageId": "q-r-ctrl-pf"
            }),
        )
        .await;
        assert_eq!(
            res_r_ctrl,
            ControlTurnResult::NotApplied {
                reason: Some("promotion-failed".into()),
            }
        );
        sync_rooms(&ns_daemon, vec![RoomKey::meta()]).await;
        let meta_r2 = load_session_meta_fields(&ns_daemon, &sid_roost)
            .await
            .expect("roost meta 2");
        assert_eq!(
            meta_r2.get("latestUserMsgId"),
            Some(&json!("q-r-ctrl-pf")),
            "Roost controlTurn(steer) promotion-failed must repair :meta.latestUserMsgId"
        );
        assert!(
            !mq_contains(&read_doc_root(&doc_roost).await, "q-r-ctrl-pf"),
            "mq item must stay removed after Roost controlTurn(steer)"
        );
        let calls_r2 = rpc.take_calls();
        assert!(
            calls_r2.iter().any(|c| {
                c.method == "session/dispatch-turn" && c.params["userTurnId"] == "q-r-ctrl-pf"
            }),
            "Roost controlTurn(steer) must fire session/dispatch-turn: {calls_r2:?}"
        );

        // --- Part B: Loro `sendTurn(guide=true)` real-daemon `promotion-failed` ---
        {
            let ns_c = ns.clone();
            let ns_d = ns_daemon.clone();
            let sid_d = sid_loro.clone();
            rpc.set_steer_hook(Arc::new(move |params: Value| {
                let (ns_c, ns_d, sid_d) = (ns_c.clone(), ns_d.clone(), sid_d.clone());
                Box::pin(async move {
                    let utid = params["userTurnId"].as_str().unwrap_or("").to_string();
                    sync_doc(&ns_c, &sid_d).await;
                    sync_doc(&ns_d, &sid_d).await;
                    let d = session_doc(&ns_d, &sid_d);
                    let root = read_doc_root(&d).await;
                    let idx = root["history"]
                        .as_array()
                        .expect("daemon loro history")
                        .iter()
                        .rposition(|e| e["id"] == utid)
                        .expect("daemon sees client pending_apply row");
                    let _ = d
                        .apply_patch(
                            wire_patch(json!([
                                { "op": "set", "path": ["history", idx, "status"], "value": "pending" },
                                { "op": "set", "path": ["history", idx, "read"], "value": false }
                            ]))
                            .0,
                            None,
                        )
                        .await
                        .expect("daemon flip loro status=pending");
                    sync_doc(&ns_d, &sid_d).await;
                    Ok(json!({
                        "ok": true,
                        "applied": false,
                        "recoveryOwned": true,
                        "disposition": "promotion-failed"
                    }))
                })
            }));
        }

        let _ = rpc.take_calls();
        let res_l_guide: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_loro.0,
                "id": "u-l-guide-pf",
                "machineId": "m-1",
                "text": "loro guide real daemon promotion-failed",
                "guide": true
            }),
        )
        .await;
        assert_eq!(
            res_l_guide,
            SendTurnResult::Accepted {
                id: "u-l-guide-pf".into(),
                rpc_accepted: Some(true),
            },
            "Loro guide promotion-failed with already-pending history must repair :meta and dispatch"
        );
        sync_rooms(&ns_daemon, vec![RoomKey::meta()]).await;
        let meta_l = load_session_meta_fields(&ns_daemon, &sid_loro)
            .await
            .expect("loro meta");
        assert_eq!(
            meta_l.get("latestUserMsgId"),
            Some(&json!("u-l-guide-pf")),
            "Loro guide promotion-failed must publish and confirm :meta.latestUserMsgId"
        );
        let calls_l = rpc.take_calls();
        assert!(
            calls_l.iter().any(|c| {
                c.method == "session/dispatch-turn" && c.params["userTurnId"] == "u-l-guide-pf"
            }),
            "Loro guide promotion-failed must fire session/dispatch-turn: {calls_l:?}"
        );

        drop(std::fs::remove_dir_all(&dir));
        drop(std::fs::remove_dir_all(&dir_daemon));
    });
}

// ===========================================================================
// Regression 2 (`#479` P1-2): Loro `controlTurn(action=steer)` on
// `EligibleForPromotion` strictly pulls `[:meta, doc]`, repairs real-daemon
// `promotion-failed` (including paused `queue-resend:` split-ID) without ever
// coexisting `mq`+`history`, cleanly rolls back non-`promotion-failed` `busy`
// (`recoveryOwned: false`), and fails closed on pull error.
// ===========================================================================

#[test]
fn r4_p1_2_loro_control_steer_eligible_for_promotion_pulls_repairs_rolls_back_and_fails_closed() {
    run_async_test(async {
        let dir = make_temp_dir("r4-p1-2-client");
        let dir_daemon = make_temp_dir("r4-p1-2-daemon");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-r4-p1-2".into());
        let sid = SessionId("42424242-4242-4424-8424-424242424201".into());
        let rpc = Arc::new(RecordingRpcPort::new());

        let (_eng, client, rt, e2ee) =
            start_plaintext_runtime(&dir, Arc::clone(&cloud), [0x22u8; 32], Arc::clone(&rpc)).await;
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());

        let (_daemon_eng, daemon_client, _daemon_rt, daemon_e2ee) = start_plaintext_runtime(
            &dir_daemon,
            Arc::clone(&cloud),
            [0x98u8; 32],
            Arc::new(RecordingRpcPort::new()),
        )
        .await;
        daemon_e2ee.set_plaintext(&ws);
        attach_workspace(&_daemon_rt, &ws).await;
        let ns_daemon = daemon_client.namespace(&ws.0, NamespaceConfig::default());

        seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_session_meta(&ns, &sid, "m-1", "loro", "cfg-1").await;
        ns.meta()
            .batch(
                vec![set_doc_meta_field(
                    session_doc_id(&sid),
                    "latestUserMsgId",
                    wire_val(&json!("u-l-prev")),
                )],
                None,
            )
            .await
            .expect("seed latestUserMsgId");

        let mk_mq = |id: &str, paused: bool| {
            let mut item = json!({
                "userTurnId": id,
                "operationId": format!("queue:{id}"),
                "task": format!("task {id}"),
                "userId": "user-1",
                "timestamp": "2026-12-19T00:00:01.000Z",
                "acpSessionConfig": {
                    "prompt": format!("task {id}"),
                    "inputBlocks": [{ "type": "text", "text": format!("task {id}") }],
                    "cliType": "builtin",
                    "agentType": "claude-code",
                    "chainDepth": 0
                }
            });
            if paused {
                item["paused"] = json!(true);
            }
            item
        };
        let doc = session_doc(&ns, &sid);
        let _ = doc
            .apply_patch(
                wire_patch(json!([
                    {
                        "op": "set",
                        "path": ["history"],
                        "value": [
                            { "id": "u-l-prev", "role": "user", "status": "processing", "timestamp": "2026-12-19T00:00:00.000Z", "items": [{ "type": "text", "text": "prev" }] },
                            { "id": "asst-l-active", "role": "assistant", "userTurnId": "u-l-prev", "status": "processing", "finished": false, "timestamp": "2026-12-19T00:00:00.500Z", "items": [] }
                        ]
                    },
                    {
                        "op": "set",
                        "path": ["mq"],
                        "value": [
                            mk_mq("q-l-paused-pf", true),
                            mk_mq("q-l-busy", false),
                            mk_mq("q-l-pull-fail", false)
                        ]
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
        // Register doc schema in peer daemon's local room_meta before remote pulls.
        let _ = read_doc_root(&session_doc(&ns_daemon, &sid)).await;
        sync_rooms(
            &ns_daemon,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
        )
        .await;

        // --- Part A: Paused `q-l-paused-pf` -> real-daemon `promotion-failed` with history already
        // flipped to `"pending"` under `queue-resend:q-l-paused-pf` and `:meta` untouched ---
        {
            let ns_c = ns.clone();
            let ns_d = ns_daemon.clone();
            let sid_d = sid.clone();
            rpc.set_steer_hook(Arc::new(move |params: Value| {
                let (ns_c, ns_d, sid_d) = (ns_c.clone(), ns_d.clone(), sid_d.clone());
                Box::pin(async move {
                    let utid = params["userTurnId"].as_str().unwrap_or("").to_string();
                    assert_eq!(utid, "queue-resend:q-l-paused-pf");
                    // Flush client's doc push to cloud so daemon sees the pending_apply row.
                    sync_doc(&ns_c, &sid_d).await;
                    sync_doc(&ns_d, &sid_d).await;
                    let d = session_doc(&ns_d, &sid_d);
                    let root = read_doc_root(&d).await;
                    let idx = root["history"]
                        .as_array()
                        .expect("history")
                        .iter()
                        .rposition(|e| e["id"] == utid)
                        .expect("daemon sees queue-resend pending_apply");
                    let _ = d
                        .apply_patch(
                            wire_patch(json!([
                                { "op": "set", "path": ["history", idx, "status"], "value": "pending" },
                                { "op": "set", "path": ["history", idx, "read"], "value": false }
                            ]))
                            .0,
                            None,
                        )
                        .await
                        .expect("daemon sets status=pending");
                    sync_doc(&ns_d, &sid_d).await;
                    Ok(json!({
                        "ok": true,
                        "applied": false,
                        "recoveryOwned": true,
                        "disposition": "promotion-failed"
                    }))
                })
            }));
        }

        let _ = rpc.take_calls();
        let res_pf: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "action": "steer",
                "turnId": "asst-l-active",
                "messageId": "q-l-paused-pf"
            }),
        )
        .await;
        assert_eq!(
            res_pf,
            ControlTurnResult::NotApplied {
                reason: Some("promotion-failed".into()),
            }
        );
        let root_after_pf = read_doc_root(&doc).await;
        assert!(
            !mq_contains(&root_after_pf, "q-l-paused-pf"),
            "Loro promotion-failed MUST remove original paused mq item (0 mq+history coexistence)"
        );
        assert!(
            root_after_pf["history"]
                .as_array()
                .expect("history")
                .iter()
                .any(|e| e["id"] == "queue-resend:q-l-paused-pf" && e["status"] == "pending"),
            "Loro promotion-failed MUST preserve daemon-flipped pending history row"
        );
        sync_rooms(&ns_daemon, vec![RoomKey::meta()]).await;
        let meta_after_pf = load_session_meta_fields(&ns_daemon, &sid)
            .await
            .expect("meta");
        assert_eq!(
            meta_after_pf.get("latestUserMsgId"),
            Some(&json!("queue-resend:q-l-paused-pf")),
            "Loro controlTurn(steer) promotion-failed must repair :meta.latestUserMsgId"
        );
        let calls_pf = rpc.take_calls();
        assert!(
            calls_pf.iter().any(|c| {
                c.method == "session/dispatch-turn"
                    && c.params["userTurnId"] == "queue-resend:q-l-paused-pf"
            }),
            "Loro controlTurn(steer) promotion-failed must fire session/dispatch-turn: {calls_pf:?}"
        );

        // --- Part B: Non-`promotion-failed` `stale-turn` (`recoveryOwned: false`, `INV-6` P0-1)
        // with untouched remote `pending_apply` -> `mq` was already atomically removed pre-RPC, so
        // promote `pending_apply -> pending`, confirm `[doc]`, publish `:meta`, fire `dispatch-turn` ---
        let _ = rpc.take_calls();
        rpc.set_steer_reply(Ok(json!({
            "ok": true,
            "applied": false,
            "recoveryOwned": false,
            "disposition": "stale-turn"
        })));
        let res_busy: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "action": "steer",
                "turnId": "asst-l-active",
                "messageId": "q-l-busy"
            }),
        )
        .await;
        assert_eq!(
            res_busy,
            ControlTurnResult::NotApplied {
                reason: Some("stale-turn".into()),
            }
        );
        let root_after_busy = read_doc_root(&doc).await;
        let busy_row = root_after_busy["history"]
            .as_array()
            .expect("history")
            .iter()
            .find(|e| e["id"] == "q-l-busy")
            .expect("stale-turn (!recoveryOwned) must promote untouched pending_apply to pending");
        assert_eq!(busy_row["status"], json!("pending"));
        assert!(
            !mq_contains(&root_after_busy, "q-l-busy"),
            "atomic pre-RPC steer transfer must remove mq item before RPC"
        );
        // Verify promotion reached cloud (confirmed `[doc]` upload).
        sync_doc(&ns_daemon, &sid).await;
        let daemon_root_busy = read_doc_root(&session_doc(&ns_daemon, &sid)).await;
        assert!(
            daemon_root_busy["history"]
                .as_array()
                .expect("daemon history")
                .iter()
                .any(|e| e["id"] == "q-l-busy" && e["status"] == "pending"),
            "pending promotion must be uploaded and visible to peer daemon"
        );
        let calls_busy = rpc.take_calls();
        assert!(
            calls_busy.iter().any(
                |c| c.method == "session/dispatch-turn" && c.params["userTurnId"] == "q-l-busy"
            ),
            "stale-turn promotion must fire session/dispatch-turn: {calls_busy:?}"
        );

        // --- Part C: Strict pull failure on `EligibleForPromotion` -> fail closed! ---
        // Fault `:s:<sid>` pull inside the steer hook before returning `busy` (`!recoveryOwned`).
        let doc_sub = format!("%3As%3A{}", sid.0);
        {
            let cloud_f = Arc::clone(&cloud);
            let doc_sub_c = doc_sub.clone();
            rpc.set_steer_hook(Arc::new(move |_params: Value| {
                let cloud_f = Arc::clone(&cloud_f);
                let doc_sub_c = doc_sub_c.clone();
                Box::pin(async move {
                    cloud_f
                        .set_sticky_fault(SimOp::Any, &doc_sub_c, Some(SimFault::Retryable))
                        .await;
                    Ok(json!({
                        "ok": true,
                        "applied": false,
                        "recoveryOwned": false,
                        "disposition": "stale-turn"
                    }))
                })
            }));
        }
        let res_pull_fail: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "action": "steer",
                "turnId": "asst-l-active",
                "messageId": "q-l-pull-fail"
            }),
        )
        .await;
        cloud.set_sticky_fault(SimOp::Any, &doc_sub, None).await;
        assert_eq!(
            res_pull_fail,
            ControlTurnResult::NotApplied {
                reason: Some("steer_outcome_unknown".into()),
            },
            "pull failure on EligibleForPromotion must fail closed with steer_outcome_unknown"
        );
        let root_pull_fail = read_doc_root(&doc).await;
        assert!(
            root_pull_fail["history"]
                .as_array()
                .expect("history")
                .iter()
                .any(|e| e["id"] == "q-l-pull-fail"),
            "pull failure MUST NOT roll back history"
        );
        assert!(
            !mq_contains(&root_pull_fail, "q-l-pull-fail"),
            "pull failure MUST remove mq so mq and history never coexist"
        );

        drop(std::fs::remove_dir_all(&dir));
        drop(std::fs::remove_dir_all(&dir_daemon));
    });
}

// ===========================================================================
// Regression 3 (`#479` P1-3): Mid-send E2EE custody transitions on REAL
// `LoroE2eeRuntimeEngine` + `SqliteE2eeStore` between `pregate_workspace_write`
// and `sign_member_turn` -> canonical `"e2ee_device_revoked"`,
// `"e2ee_upgrade_required"`, `"e2ee_workspace_locked"` (NOT `"forbidden"` or
// retryable `"session_not_ready"`).
// ===========================================================================

type MidSendHook =
    Arc<dyn Fn() -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> + Send + Sync>;

struct MidSendHookBackend {
    profile: ServerProfile,
    user_id: String,
    hook: Mutex<Option<MidSendHook>>,
}

impl MidSendHookBackend {
    fn set_once_hook(&self, hook: MidSendHook) {
        *self.hook.lock().expect("lock") = Some(hook);
    }
}

#[async_trait]
impl AuthAndAccessPort for MidSendHookBackend {
    async fn verify_machine_access(
        &self,
        _: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }
    async fn verify_delegated_machine_access(
        &self,
        _: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }
    async fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
        Ok(())
    }
    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        let maybe_hook = self.hook.lock().expect("lock").take();
        if let Some(hook) = maybe_hook {
            hook().await;
        }
        Ok(Some(UserId(self.user_id.clone())))
    }
}

#[async_trait]
impl StreamsTokenPort for MidSendHookBackend {
    async fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Ok(StreamsSyncToken {
            token: "tok-mid-send".into(),
            sync_url: self
                .profile
                .discovery
                .streams_sync_url
                .clone()
                .unwrap_or_default(),
            expires_at_epoch_ms: 1_900_000_000_000,
        })
    }
    async fn mint_streams_sync_token_with_host_auth(
        &self,
        ws: &WorkspaceId,
        _: &str,
    ) -> PortResult<StreamsSyncToken> {
        self.mint_streams_sync_token(ws).await
    }
}

#[async_trait]
impl E2eeControlPort for MidSendHookBackend {
    async fn mint_encrypted_content_token(
        &self,
        ws: &WorkspaceId,
        _: &str,
    ) -> PortResult<StreamsSyncToken> {
        self.mint_streams_sync_token(ws).await
    }
    fn iroh_relays(&self) -> Option<&IrohRelaySet> {
        None
    }
}

impl LodyControlBackend for MidSendHookBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }
    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        self
    }
    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        self
    }
    fn e2ee_control(&self) -> Option<&dyn E2eeControlPort> {
        Some(self)
    }
}

struct MidHookEncryptedCtx {
    _engine: Arc<RepoEngine>,
    client: Arc<loro_repo_client::RepoClient>,
    rt: Arc<LodyClientRuntime>,
    e2ee: Arc<LoroE2eeRuntimeEngine>,
    backend: Arc<MidSendHookBackend>,
    store: Arc<SqliteE2eeStore>,
    ns: loro_repo_client::Namespace,
    scope: CustodyScope,
}

async fn open_mid_hook_encrypted_workspace(
    dir: &std::path::Path,
    cloud: Arc<SimStreamsCloud>,
    e2ee_cloud: Arc<SimControlCloud>,
    rpc: Arc<RecordingRpcPort>,
    ws: &WorkspaceId,
    sid: &SessionId,
    membership_seed: u8,
) -> MidHookEncryptedCtx {
    let kek = Arc::new(MemKekPort::default());
    let protector: Arc<dyn ContentProtector> = Arc::new(LodyKeyringProtector::new());
    let engine = RepoEngine::open_dir_with_streams_backend(
        dir,
        Some(protector),
        cloud as Arc<dyn StreamsBackend>,
    )
    .expect("open encrypted RepoEngine");
    let client = engine.connect_in_process(ClientOptions::default());
    let profile = test_profile(Some("https://sim.streams.local".into()));
    let backend = Arc::new(MidSendHookBackend {
        profile: profile.clone(),
        user_id: "user-1".into(),
        hook: Mutex::new(None),
    });
    let bridge = Arc::new(TestHostBridge { rpc, kek });
    let store =
        Arc::new(SqliteE2eeStore::open(dir.join("e2ee.sqlite3")).expect("open SqliteE2eeStore"));
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let e2ee = Arc::new(
        LoroE2eeRuntimeEngine::new(
            client.clone(),
            Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
            Arc::clone(&bridge) as Arc<dyn ClientHostBridge>,
            Arc::clone(&store) as Arc<dyn loro_e2ee::E2eeStore>,
            Arc::clone(&clock),
        )
        .with_blind_backend(e2ee_cloud as Arc<dyn E2eeBackend>),
    );
    let rt = Arc::new(LodyClientRuntime::new(
        client.clone(),
        Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
        Arc::clone(&bridge) as Arc<dyn ClientHostBridge>,
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        Arc::clone(&clock),
    ));
    rt.start(ClientStartConfig {
        server_profile: profile,
        base_data_dir: dir.to_path_buf(),
        initial_workspace_id: None,
        read_only_offline: false,
    })
    .await
    .expect("start encrypted runtime");
    let _ = e2ee
        .execute_e2ee_command(
            ws,
            "create_group",
            json!({ "userId": "user-1", "membershipId": hex::encode([membership_seed; 16]) }),
        )
        .await
        .expect("create real E2EE group");
    attach_workspace(&rt, ws).await;
    let mode = e2ee.workspace_security_mode(ws);
    let WorkspaceSecurityMode::Encrypted { ref genesis_hash } = mode else {
        panic!("expected Encrypted mode: {mode:?}");
    };
    let mut group_id = [0u8; 32];
    group_id.copy_from_slice(&hex::decode(genesis_hash).expect("decode genesis_hash"));
    let scope = CustodyScope {
        server_id: ServerId::official_cloud().as_str().to_string(),
        group_id,
    };
    let ns_cfg = VerifiedNamespaceEncryption::from_security_mode(ws, &mode)
        .expect("verified encryption config")
        .into_namespace_config(None);
    let ns = client.namespace(&ws.0, ns_cfg);
    seed_machine(
        &ns,
        ws,
        "m-enc",
        json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
        "cfg-1",
    )
    .await;
    seed_session_meta(&ns, sid, "m-enc", "roost", "cfg-1").await;
    MidHookEncryptedCtx {
        _engine: engine,
        client,
        rt,
        e2ee,
        backend,
        store,
        ns,
        scope,
    }
}

fn mk_mq_item(id: &str, paused: bool) -> Value {
    let mut item = json!({
        "userTurnId": id, "operationId": format!("queue:{id}"), "task": format!("task {id}"),
        "timestamp": "2026-12-19T00:00:00.000Z", "userId": "user-1",
        "acpSessionConfig": {
            "prompt": format!("task {id}"), "cliType": "builtin",
            "agentType": "claude-code", "agentConfigId": "cfg-1"
        }
    });
    if paused {
        item["paused"] = json!(true);
    }
    item
}

#[test]
fn r4_p1_3_mid_send_e2ee_custody_transition_returns_canonical_reason_not_forbidden_or_retryable() {
    run_async_test(async {
        let dir = make_temp_dir("r4-p1-3-custody");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let ws = WorkspaceId("ws-r4-p1-3".into());
        let sid = SessionId("43434343-4343-4434-8434-434343434301".into());
        let rpc = Arc::new(RecordingRpcPort::new());
        let ctx =
            open_mid_hook_encrypted_workspace(&dir, cloud, e2ee_cloud, rpc, &ws, &sid, 0x43).await;
        let (client, rt, e2ee, backend, store, ns, scope) = (
            ctx.client,
            ctx.rt,
            ctx.e2ee,
            ctx.backend,
            ctx.store,
            ctx.ns,
            ctx.scope,
        );
        let doc = session_doc(&ns, &sid);
        let _ = doc
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["mq"], "value": [] }])).0,
                None,
            )
            .await
            .expect("init doc");
        sync_rooms(
            &ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
        )
        .await;

        // Snapshot baseline healthy stored custody so we can restore between sub-cases cleanly.
        let healthy_stored = store
            .load(&scope)
            .await
            .expect("load healthy custody")
            .expect("healthy custody present");

        // --- Subcase A: Mid-send transition to `PendingWipe` (revoked) -> `"e2ee_device_revoked"` ---
        {
            let store_a = Arc::clone(&store);
            let scope_a = scope.clone();
            backend.set_once_hook(Arc::new(move || {
                let store_a = Arc::clone(&store_a);
                let scope_a = scope_a.clone();
                Box::pin(async move {
                    let mut rec = store_a
                        .load(&scope_a)
                        .await
                        .expect("load")
                        .expect("present");
                    let prev = rec.rev;
                    rec.rev = prev.saturating_add(1);
                    rec.safety_flags.wiped_reason = Some(WipeReason::DeviceRevoked);
                    let _ = store_a
                        .save_atomic(&scope_a, Some(prev), &rec)
                        .await
                        .expect("save pending_wipe");
                })
            }));
        }
        let res_revoked: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "id": "u-mid-revoked",
                "machineId": "m-enc",
                "text": "mid-send revoked",
                "mcpServerIds": []
            }),
        )
        .await;
        assert_eq!(
            res_revoked,
            SendTurnResult::NotSent {
                reason: "e2ee_device_revoked".into(),
                id: Some("u-mid-revoked".into()),
            },
            "mid-send PendingWipe during sign_member_turn must return canonical e2ee_device_revoked"
        );

        // Restore healthy custody and re-unlock in-memory runtime (which `status_snapshot`
        // scrubbed upon observing `DeviceRevoked` in Subcase A) for Subcase B.
        {
            let cur = store.load(&scope).await.expect("load").expect("present");
            let mut restored = healthy_stored.clone();
            restored.rev = cur.rev.saturating_add(1);
            let _ = store
                .save_atomic(&scope, Some(cur.rev), &restored)
                .await
                .expect("restore healthy custody");
            let _ = e2ee
                .execute_e2ee_command(&ws, "unlock", json!({}))
                .await
                .expect("re-unlock restored custody");
        }

        // --- Subcase B: Mid-send transition to `UpgradeRequired` -> `"e2ee_upgrade_required"` ---
        {
            let store_b = Arc::clone(&store);
            let scope_b = scope.clone();
            backend.set_once_hook(Arc::new(move || {
                let store_b = Arc::clone(&store_b);
                let scope_b = scope_b.clone();
                Box::pin(async move {
                    let mut rec = store_b
                        .load(&scope_b)
                        .await
                        .expect("load")
                        .expect("present");
                    let prev = rec.rev;
                    rec.rev = prev.saturating_add(1);
                    rec.upgrade_required = true;
                    let _ = store_b
                        .save_atomic(&scope_b, Some(prev), &rec)
                        .await
                        .expect("save upgrade_required");
                })
            }));
        }
        let res_upgrade: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "id": "u-mid-upgrade",
                "machineId": "m-enc",
                "text": "mid-send upgrade",
                "mcpServerIds": []
            }),
        )
        .await;
        assert_eq!(
            res_upgrade,
            SendTurnResult::NotSent {
                reason: "e2ee_upgrade_required".into(),
                id: Some("u-mid-upgrade".into()),
            },
            "mid-send UpgradeRequired must return canonical e2ee_upgrade_required (NEVER forbidden)"
        );

        // Restore healthy custody and re-unlock for Subcase C.
        {
            let cur = store.load(&scope).await.expect("load").expect("present");
            let mut restored = healthy_stored.clone();
            restored.rev = cur.rev.saturating_add(1);
            let _ = store
                .save_atomic(&scope, Some(cur.rev), &restored)
                .await
                .expect("restore healthy custody");
            let _ = e2ee
                .execute_e2ee_command(&ws, "unlock", json!({}))
                .await
                .expect("re-unlock restored custody for subcase C");
        }

        // --- Subcase C: Mid-send `lock` -> `Unavailable("e2ee workspace is locked; ...")`
        // MUST return `"e2ee_workspace_locked"` (NOT retryable `"session_not_ready"`) ---
        {
            let e2ee_c = Arc::clone(&e2ee);
            let ws_c = ws.clone();
            backend.set_once_hook(Arc::new(move || {
                let e2ee_c = Arc::clone(&e2ee_c);
                let ws_c = ws_c.clone();
                Box::pin(async move {
                    let _ = e2ee_c
                        .execute_e2ee_command(&ws_c, "lock", json!({ "reason": "manual" }))
                        .await
                        .expect("lock workspace mid-send");
                })
            }));
        }
        let res_locked: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid.0,
                "id": "u-mid-locked",
                "machineId": "m-enc",
                "text": "mid-send locked",
                "mcpServerIds": []
            }),
        )
        .await;
        assert_eq!(
            res_locked,
            SendTurnResult::NotSent {
                reason: "e2ee_workspace_locked".into(),
                id: Some("u-mid-locked".into()),
            },
            "mid-send Locked must return e2ee_workspace_locked (NEVER retryable session_not_ready)"
        );

        // --- Subcase D: Mid-send revocation triggering live `evict_workspace(..., Revoked)`
        // during pre-sign `session_mcp_selection` (when `mcpServerIds` is omitted) MUST STILL
        // preserve `"e2ee_device_revoked"` instead of downgrading to `"e2ee_workspace_locked"`! ---
        let ws_evict = WorkspaceId("ws-r4-p1-3-evict".into());
        let sid_evict = SessionId("43434343-4343-4434-8434-434343434302".into());
        let _ = e2ee
            .execute_e2ee_command(
                &ws_evict,
                "create_group",
                json!({ "userId": "user-1", "membershipId": hex::encode([0x44u8; 16]) }),
            )
            .await
            .expect("create second real E2EE group");
        attach_workspace(&rt, &ws_evict).await;
        let mode_evict = e2ee.workspace_security_mode(&ws_evict);
        let WorkspaceSecurityMode::Encrypted {
            genesis_hash: ref gh_evict,
        } = mode_evict
        else {
            panic!("expected Encrypted mode for ws_evict: {mode_evict:?}");
        };
        let mut gid_evict = [0u8; 32];
        gid_evict.copy_from_slice(&hex::decode(gh_evict).expect("decode gh_evict"));
        let scope_evict = CustodyScope {
            server_id: ServerId::official_cloud().as_str().to_string(),
            group_id: gid_evict,
        };
        let ns_evict_cfg = VerifiedNamespaceEncryption::from_security_mode(&ws_evict, &mode_evict)
            .expect("verified enc evict")
            .into_namespace_config(None);
        let ns_evict = client.namespace(&ws_evict.0, ns_evict_cfg);
        seed_machine(
            &ns_evict,
            &ws_evict,
            "m-enc",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;
        seed_session_meta(&ns_evict, &sid_evict, "m-enc", "roost", "cfg-1").await;
        let _ = session_doc(&ns_evict, &sid_evict)
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["mq"], "value": [] }])).0,
                None,
            )
            .await
            .expect("init doc evict");
        sync_rooms(
            &ns_evict,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_evict))],
        )
        .await;
        {
            let store_d = Arc::clone(&store);
            let scope_d = scope_evict.clone();
            backend.set_once_hook(Arc::new(move || {
                let store_d = Arc::clone(&store_d);
                let scope_d = scope_d.clone();
                Box::pin(async move {
                    let mut rec = store_d
                        .load(&scope_d)
                        .await
                        .expect("load")
                        .expect("present");
                    let prev = rec.rev;
                    rec.rev = prev.saturating_add(1);
                    rec.safety_flags.wiped_reason = Some(WipeReason::DeviceRevoked);
                    let _ = store_d
                        .save_atomic(&scope_d, Some(prev), &rec)
                        .await
                        .expect("save evict pending_wipe");
                })
            }));
        }
        let res_revoked_mcp: SendTurnResult = call_rpc(
            &rt,
            &ws_evict,
            "sendTurn",
            json!({
                "sessionId": sid_evict.0,
                "id": "u-mid-revoked-mcp",
                "machineId": "m-enc",
                "text": "mid-send revoked mcp"
            }),
        )
        .await;
        assert_eq!(
            res_revoked_mcp,
            SendTurnResult::NotSent {
                reason: "e2ee_device_revoked".into(),
                id: Some("u-mid-revoked-mcp".into()),
            },
            "mid-send revocation during pre-sign MCP lookup (even after live evict_workspace) must return e2ee_device_revoked"
        );

        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// Regression 4 (`#480` P1-1): Pre-existing `last_error_403: true` suppression
// in `lody_mc_supp_v1` survives a `!remote_configured` (local-only / degraded)
// Roost write while the new local write renders cleanly.
// ===========================================================================

#[test]
fn r4_p1_4_local_only_write_preserves_preexisting_403_suppression_while_rendering_new_local_turn() {
    run_async_test(async {
        let dir = make_temp_dir("r4-p1-4-supp");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-r4-p1-4".into());
        let sid = SessionId("44444444-4444-4444-8444-444444444401".into());
        let seed = [0x44u8; 32];

        // Phase 1: Online runtime hits HTTP 403 (`WriteBlocked`) on `{ws}:sh:{sid}` -> records
        // `UnconfirmedUploadRecord { last_error_403: true }` for `u-403`.
        let blocked_phys = {
            let rpc = Arc::new(RecordingRpcPort::new());
            let (eng, client, rt, e2ee) =
                start_plaintext_runtime(&dir, Arc::clone(&cloud), seed, rpc).await;
            e2ee.set_plaintext(&ws);
            attach_workspace(&rt, &ws).await;
            let ns = client.namespace(&ws.0, NamespaceConfig::default());

            seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
            seed_session_meta(&ns, &sid, "m-1", "roost", "cfg-1").await;
            let doc = session_doc(&ns, &sid);
            let _ = doc
                .apply_patch(
                    wire_patch(json!([{ "op": "set", "path": ["mq"], "value": [] }])).0,
                    None,
                )
                .await
                .expect("init doc");
            sync_rooms(
                &ns,
                vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
            )
            .await;

            cloud
                .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", Some(SimFault::Forbidden))
                .await;
            let res_403: SendTurnResult = call_rpc(
                &rt,
                &ws,
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-403",
                    "machineId": "m-1",
                    "text": "403 rejected turn"
                }),
            )
            .await;
            assert_eq!(
                res_403,
                SendTurnResult::Unknown {
                    id: "u-403".into(),
                    reason: Some("workspace_read_only".into()),
                }
            );

            let roost = ns.roost(session_roost_id(&ws, &sid));
            let (supp, _) = scan_supp_table(&roost).await;
            assert_eq!(supp.len(), 1);
            assert_eq!(supp[0]["business_id"], "u-403");
            assert_eq!(supp[0]["last_error_403"], true);
            let phys = supp[0]["physical_turn_id"]
                .as_str()
                .expect("phys")
                .to_string();

            rt.stop().await.expect("stop phase-1 runtime");
            drop(eng);
            phys
        };

        // Phase 2: Reopen SAME SQLite dir in local-only / degraded mode (`streams_sync_url: None`
        // -> `remote_configured == false`, `read_only_offline == false`) and perform a direct
        // Roost write (`u-local`). The pre-existing `u-403` suppression MUST survive untouched,
        // and `u-local` MUST render cleanly without self-suppression!
        {
            let engine = RepoEngine::open_dir_with_streams_backend(
                &dir,
                None,
                Arc::clone(&cloud) as Arc<dyn StreamsBackend>,
            )
            .expect("reopen RepoEngine");
            let client = engine.connect_in_process(ClientOptions::default());
            let e2ee = Arc::new(PlaintextE2eeEngine::new(seed));
            e2ee.set_plaintext(&ws);
            let profile = test_profile(None);
            let rpc = Arc::new(RecordingRpcPort::new());
            let rt = Arc::new(LodyClientRuntime::new(
                client.clone(),
                Arc::new(TestBackend {
                    profile: profile.clone(),
                    user_id: "user-1".into(),
                }),
                Arc::new(TestHostBridge {
                    rpc,
                    kek: Arc::new(MemKekPort::default()),
                }),
                Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
                Arc::new(VirtualClock::new(1_760_000_005_000)),
            ));
            rt.start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: dir.clone(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start local-only runtime");
            attach_workspace(&rt, &ws).await;

            let res_local: SendTurnResult = call_rpc(
                &rt,
                &ws,
                "sendTurn",
                json!({
                    "sessionId": sid.0,
                    "id": "u-local",
                    "machineId": "m-1",
                    "text": "local degraded turn"
                }),
            )
            .await;
            assert!(
                matches!(
                    res_local,
                    SendTurnResult::Accepted { ref id, .. } | SendTurnResult::Uploaded { ref id, .. }
                        if id == "u-local"
                ),
                "local-only Roost sendTurn must succeed cleanly: {res_local:?}"
            );

            let ns = client.namespace(&ws.0, NamespaceConfig::default());
            let roost = ns.roost(session_roost_id(&ws, &sid));
            let (supp_after, _) = scan_supp_table(&roost).await;
            assert_eq!(
                supp_after.len(),
                1,
                "pre-existing 403 suppression must survive !remote_configured write, and new local write must NOT self-suppress: {supp_after:?}"
            );
            assert_eq!(supp_after[0]["physical_turn_id"], blocked_phys);
            assert_eq!(supp_after[0]["business_id"], "u-403");
            assert_eq!(supp_after[0]["last_error_403"], true);

            let snap = open_and_read_projected_session(&rt, &ws, &sid).await;
            let entries = snap["entries"].as_array().expect("projected entries");
            assert!(
                entries.iter().any(|e| e["id"] == "u-local"),
                "new local turn u-local must render cleanly: {entries:?}"
            );
            assert!(
                !entries.iter().any(|e| e["id"] == "u-403"),
                "pre-existing 403-rejected turn u-403 must STAY suppressed: {entries:?}"
            );

            rt.stop().await.expect("stop phase-2 runtime");
        }

        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// Regression 5 (`#480` P1-2): Roost `controlTurn(action=steer, interrupt=true)`
// retires a 403-burned primary (`supersession` + UUID v4 rotation + real E2EE
// re-sign + `clear_roost_burned_primary` + `[doc, roost]` confirm ->
// `session/cancel { pauseInbox: false }`) for BOTH unpaused & paused `mq[0]`,
// aborts without `session/cancel` if Roost upload fails, and still performs
// ZERO Roost writes when `mq[0]` is NOT burned (`REQ-WRITE-04`).
// ===========================================================================

#[test]
fn r4_p1_5_roost_control_steer_interrupt_retires_burned_primary_and_keeps_unburned_zero_roost_writes()
 {
    run_async_test(async {
        let dir = make_temp_dir("r4-p1-5-int-burn");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let ws = WorkspaceId("ws-r4-p1-5".into());
        let sid = SessionId("45454545-4545-4454-8454-454545454501".into());
        let rpc = Arc::new(RecordingRpcPort::new());

        let (_eng, _client, rt, _e2ee, ns) = start_encrypted_runtime(
            &dir,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc),
            &ws,
        )
        .await;

        seed_machine(
            &ns,
            &ws,
            "m-enc",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;
        seed_session_meta(&ns, &sid, "m-enc", "roost", "cfg-1").await;

        let roost = ns.roost(session_roost_id(&ws, &sid));
        let _ = seal_roost_turn(
            &roost,
            [0x88u8; 32],
            "message",
            "asst-active",
            "primary",
            json!({
                "id": "asst-active",
                "role": "assistant",
                "userTurnId": "u-0",
                "status": "processing",
                "finished": false,
                "timestamp": "2026-12-19T00:00:00.000Z",
                "items": []
            }),
            Vec::new(),
        )
        .await;

        let mk_mq = |id: &str| {
            json!({
                "userTurnId": id,
                "operationId": format!("queue:{id}"),
                "task": format!("task {id}"),
                "userId": "user-1",
                "timestamp": "2026-12-19T00:00:01.000Z",
                "acpSessionConfig": {
                    "prompt": format!("task {id}"),
                    "inputBlocks": [{ "type": "text", "text": format!("task {id}") }],
                    "cliType": "builtin",
                    "agentType": "claude-code",
                    "chainDepth": 0
                }
            })
        };
        let doc = session_doc(&ns, &sid);
        let _ = doc
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["mq"], "value": [mk_mq("q-clean")] }])).0,
                None,
            )
            .await
            .expect("seed clean mq");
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

        // --- Part A: Non-burned Roost `mq[0]` + `interrupt=true` MUST perform 0 Roost writes ---
        let turns_before_clean = read_all_roost_turns(&roost).await.len();
        let _ = rpc.take_calls();
        let clean_res: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "machineId": "m-enc",
                "action": "steer",
                "turnId": "asst-active",
                "messageId": "q-clean",
                "interrupt": true
            }),
        )
        .await;
        assert_eq!(clean_res, ControlTurnResult::Applied);
        assert_eq!(
            read_all_roost_turns(&roost).await.len(),
            turns_before_clean,
            "REQ-WRITE-04: unburned interrupt=true MUST perform 0 Roost writes"
        );
        let clean_calls = rpc.take_calls();
        assert!(
            clean_calls.iter().any(|c| {
                c.method == "session/cancel" && c.params["pauseInbox"] == json!(false)
            }),
            "unburned interrupt=true must call session/cancel(pauseInbox:false): {clean_calls:?}"
        );

        // --- Part B1: Unpaused burned `mq[0]` (`#480` Path B) ---
        let _ = doc
            .apply_patch(
                wire_patch(json!([{
                    "op": "set",
                    "path": ["mq"],
                    "value": [mk_mq("q-burn-unpaused")]
                }]))
                .0,
                None,
            )
            .await
            .expect("seed q-burn-unpaused");
        sync_doc(&ns, &sid).await;

        // Burn `q-burn-unpaused` via non-interrupt `controlTurn(steer)` under Roost-only 403.
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ash%3A", Some(SimFault::Forbidden))
            .await;
        let burn_res1: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "machineId": "m-enc",
                "action": "steer",
                "turnId": "asst-active",
                "messageId": "q-burn-unpaused",
                "interrupt": false
            }),
        )
        .await;
        assert_eq!(
            burn_res1,
            ControlTurnResult::NotApplied {
                reason: Some("workspace_read_only".into()),
            }
        );
        let (supp1, burn1) = scan_supp_table(&roost).await;
        assert_eq!(supp1.len(), 1);
        assert_eq!(burn1.len(), 1);
        assert_eq!(burn1[0]["logical_turn_id"], "q-burn-unpaused");
        let old_phys_1 = burn1[0]["physical_turn_id"]
            .as_str()
            .expect("old_phys_1")
            .to_ascii_lowercase();

        // Lift Roost-only 403 and call `controlTurn(steer, interrupt=true)` on unpaused `mq[0]`.
        cloud.set_sticky_fault(SimOp::Any, "%3Ash%3A", None).await;
        let _ = rpc.take_calls();
        let int_res1: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "machineId": "m-enc",
                "action": "steer",
                "turnId": "asst-active",
                "messageId": "q-burn-unpaused",
                "interrupt": true
            }),
        )
        .await;
        assert_eq!(int_res1, ControlTurnResult::Applied);

        // Verify supersession retired `old_phys_1`, UUID rotated + real e2eeIntent re-signed,
        // burn & supp cleared, and `session/cancel { pauseInbox: false }` fired!
        let turns_after_1 = read_all_roost_turns(&roost).await;
        assert_eq!(count_supersessions(&turns_after_1), 1);
        let sup1 = turns_after_1
            .iter()
            .find(|t| t.envelope["lodyHistory"]["kind"] == "supersession")
            .expect("supersession 1");
        assert_eq!(sup1.envelope["content"]["supersedes"], json!([old_phys_1]));

        let root_after_1 = read_doc_root(&doc).await;
        let mq0_1 = &root_after_1["mq"][0];
        let rotated_id_1 = mq0_1["userTurnId"].as_str().expect("rotated userTurnId");
        assert_ne!(rotated_id_1, "q-burn-unpaused");
        assert!(
            is_uuid_v4_like(rotated_id_1),
            "unpaused burned interrupt=true must rotate userTurnId to fresh UUID v4: {rotated_id_1}"
        );
        assert_eq!(mq0_1["operationId"], format!("queue:{rotated_id_1}"));
        assert!(
            mq0_1["e2eeIntent"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty()),
            "rotated mq[0] must carry freshly signed real e2eeIntent"
        );
        assert_eq!(
            root_after_1["humanInputReceipts"][rotated_id_1]["userId"],
            json!("user-1")
        );
        let (supp_after_1, burn_after_1) = scan_supp_table(&roost).await;
        assert!(
            supp_after_1.is_empty(),
            "supp must be cleared: {supp_after_1:?}"
        );
        assert!(
            burn_after_1.is_empty(),
            "burn must be cleared: {burn_after_1:?}"
        );
        let calls_1 = rpc.take_calls();
        assert!(
            calls_1.iter().any(|c| {
                c.method == "session/cancel" && c.params["pauseInbox"] == json!(false)
            }),
            "burned unpaused interrupt=true must call session/cancel(pauseInbox:false): {calls_1:?}"
        );

        // --- Part B2: Paused burned `mq[0]` (`#480` Path A) ---
        let _ = doc
            .apply_patch(
                wire_patch(json!([{
                    "op": "set",
                    "path": ["mq"],
                    "value": [mk_mq("q-burn-paused")]
                }]))
                .0,
                None,
            )
            .await
            .expect("seed q-burn-paused");
        sync_doc(&ns, &sid).await;

        cloud
            .set_sticky_fault(SimOp::Any, "%3Ash%3A", Some(SimFault::Forbidden))
            .await;
        let send_burn2: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({
                "sessionId": sid.0,
                "machineId": "m-enc",
                "userId": "user-1",
                "action": "send",
                "itemId": "q-burn-paused"
            }),
        )
        .await;
        assert_eq!(send_burn2.state, ManageMessageQueueResultState::Unknown);
        assert_eq!(send_burn2.reason.as_deref(), Some("workspace_read_only"));
        let (_, burn2) = scan_supp_table(&roost).await;
        assert_eq!(burn2.len(), 1);
        let old_phys_2 = burn2[0]["physical_turn_id"]
            .as_str()
            .expect("old_phys_2")
            .to_ascii_lowercase();

        // Simulate Stop pausing `mq[0]`, then lift Roost 403 before interrupt=true.
        let _ = doc
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["mq", 0, "paused"], "value": true }])).0,
                None,
            )
            .await
            .expect("pause mq[0]");
        cloud.set_sticky_fault(SimOp::Any, "%3Ash%3A", None).await;

        let _ = rpc.take_calls();
        let int_res2: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "machineId": "m-enc",
                "action": "steer",
                "turnId": "asst-active",
                "messageId": "q-burn-paused",
                "interrupt": true
            }),
        )
        .await;
        assert_eq!(int_res2, ControlTurnResult::Applied);

        let turns_after_2 = read_all_roost_turns(&roost).await;
        assert_eq!(count_supersessions(&turns_after_2), 2);
        assert!(
            turns_after_2.iter().any(|t| {
                t.envelope["lodyHistory"]["kind"] == "supersession"
                    && t.envelope["content"]["supersedes"] == json!([old_phys_2])
            }),
            "paused burned interrupt=true must retire old_phys_2 via supersession"
        );
        let root_after_2 = read_doc_root(&doc).await;
        let mq0_2 = &root_after_2["mq"][0];
        assert!(
            mq0_2.get("paused").is_none()
                || mq0_2["paused"].is_null()
                || mq0_2["paused"] == json!(false),
            "paused flag must be cleared"
        );
        let rotated_id_2 = mq0_2["userTurnId"].as_str().expect("rotated_id_2");
        assert_ne!(rotated_id_2, "q-burn-paused");
        assert!(
            !rotated_id_2.starts_with("queue-resend:"),
            "burned paused item must rotate to fresh UUID v4 (not queue-resend): {rotated_id_2}"
        );
        assert!(is_uuid_v4_like(rotated_id_2));
        assert!(
            mq0_2["e2eeIntent"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty())
        );
        let (supp_after_2, burn_after_2) = scan_supp_table(&roost).await;
        assert!(supp_after_2.is_empty());
        assert!(burn_after_2.is_empty());
        let calls_2 = rpc.take_calls();
        assert!(
            calls_2.iter().any(|c| {
                c.method == "session/cancel" && c.params["pauseInbox"] == json!(false)
            }),
            "burned paused interrupt=true must call session/cancel(pauseInbox:false)"
        );

        // --- Part B3: Roost upload fails during burned `interrupt=true` -> MUST return NotApplied
        // WITHOUT calling `session/cancel`! ---
        let _ = doc
            .apply_patch(
                wire_patch(json!([{
                    "op": "set",
                    "path": ["mq"],
                    "value": [mk_mq("q-burn-roost-fail")]
                }]))
                .0,
                None,
            )
            .await
            .expect("seed q-burn-roost-fail");
        sync_doc(&ns, &sid).await;

        cloud
            .set_sticky_fault(SimOp::Any, "%3Ash%3A", Some(SimFault::Forbidden))
            .await;
        let burn_res3: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "machineId": "m-enc",
                "action": "steer",
                "turnId": "asst-active",
                "messageId": "q-burn-roost-fail",
                "interrupt": false
            }),
        )
        .await;
        assert_eq!(
            burn_res3,
            ControlTurnResult::NotApplied {
                reason: Some("workspace_read_only".into()),
            }
        );

        // Keep Roost 403 active: burned `interrupt=true` confirms `[doc, roost]`, hits 403 on
        // Roost, and MUST return `NotApplied("workspace_read_only")` with 0 `session/cancel` calls!
        let _ = rpc.take_calls();
        let int_fail: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "machineId": "m-enc",
                "action": "steer",
                "turnId": "asst-active",
                "messageId": "q-burn-roost-fail",
                "interrupt": true
            }),
        )
        .await;
        cloud.set_sticky_fault(SimOp::Any, "%3Ash%3A", None).await;
        assert_eq!(
            int_fail,
            ControlTurnResult::NotApplied {
                reason: Some("workspace_read_only".into()),
            }
        );
        let calls_3 = rpc.take_calls();
        assert!(
            !calls_3.iter().any(|c| c.method == "session/cancel"),
            "failed [doc, roost] upload confirmation MUST NOT fire session/cancel: {calls_3:?}"
        );

        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// Round-5 Regressions 1..5 (`#485` P1-1..P1-3, `#486` P1-1..P1-2)
// ===========================================================================

#[test]
fn r5_p1_1_interrupt_steer_retry_confirms_doc_upload_even_when_needs_queue_prep_false() {
    run_async_test(async {
        let (dir, dir_daemon) = (make_temp_dir("r5-p1-1-c"), make_temp_dir("r5-p1-1-d"));
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-r5-p1-1".into());
        let sid = SessionId("51515151-5151-4515-8515-515151515101".into());
        let rpc = Arc::new(RecordingRpcPort::new());

        let (_eng, client, rt, e2ee) =
            start_plaintext_runtime(&dir, Arc::clone(&cloud), [0x51u8; 32], Arc::clone(&rpc)).await;
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());

        let (_d_eng, d_client, _d_rt, d_e2ee) = start_plaintext_runtime(
            &dir_daemon,
            Arc::clone(&cloud),
            [0x91u8; 32],
            Arc::new(RecordingRpcPort::new()),
        )
        .await;
        d_e2ee.set_plaintext(&ws);
        attach_workspace(&_d_rt, &ws).await;
        let daemon_ns = d_client.namespace(&ws.0, NamespaceConfig::default());

        seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_session_meta(&ns, &sid, "m-1", "roost", "cfg-1").await;
        let roost = ns.roost(session_roost_id(&ws, &sid));
        let _ = seal_roost_turn(
            &roost,
            [0x91u8; 32],
            "message",
            "asst-active",
            "primary",
            json!({ "id": "asst-active", "role": "assistant", "status": "streaming", "finished": false, "items": [] }),
            Vec::new(),
        )
        .await;
        let doc = session_doc(&ns, &sid);
        let doc_sub = session_doc_id(&sid);
        let doc_fault = format!("%3As%3A{}", sid.0);
        let _ = doc
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["mq"], "value": [mk_mq_item("q-other", false), mk_mq_item("q-paused", true)] }])).0,
                None,
            )
            .await
            .expect("seed mq");
        sync_rooms(
            &ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(doc_sub.clone()),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid)),
            ],
        )
        .await;
        let roost_count_before = read_all_roost_turns(&roost).await.len();

        // Part A: Paused retry under `[doc]` AppendBatch 503 (`needs_queue_prep == false`).
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &doc_fault, Some(SimFault::Retryable))
            .await;
        let _ = rpc.take_calls();
        let call1: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({ "sessionId": sid.0, "machineId": "m-1", "action": "steer", "turnId": "asst-active", "messageId": "q-paused", "interrupt": true }),
        )
        .await;
        assert!(matches!(call1, ControlTurnResult::NotApplied { .. }));
        assert!(
            !rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/cancel")
        );

        // Call 2 retry (`needs_queue_prep == false`): MUST still confirm `[doc]` and abort cancel!
        let call2: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({ "sessionId": sid.0, "machineId": "m-1", "action": "steer", "turnId": "asst-active", "messageId": "queue-resend:q-paused", "interrupt": true }),
        )
        .await;
        assert!(matches!(call2, ControlTurnResult::NotApplied { .. }));
        assert!(
            !rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/cancel"),
            "retry with needs_queue_prep==false MUST NOT fire session/cancel while cloud [doc] is stale"
        );

        // Lift 503: Call 3 (`needs_queue_prep == false`) pushes `:s:<sid>` BEFORE cancel, 0 Roost writes.
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &doc_fault, None)
            .await;
        let call3: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({ "sessionId": sid.0, "machineId": "m-1", "action": "steer", "turnId": "asst-active", "messageId": "queue-resend:q-paused", "interrupt": true }),
        )
        .await;
        assert_eq!(call3, ControlTurnResult::Applied);
        assert!(
            rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/cancel" && c.params["pauseInbox"] == json!(false))
        );
        assert_eq!(read_all_roost_turns(&roost).await.len(), roost_count_before);
        // Register doc schema in peer daemon's local room_meta before remote pulls.
        let daemon_doc = session_doc(&daemon_ns, &sid);
        let _ = read_doc_root(&daemon_doc).await;
        sync_rooms(
            &daemon_ns,
            vec![RoomKey::meta(), RoomKey::doc(doc_sub.clone())],
        )
        .await;
        let cloud_doc = read_doc_root(&daemon_doc).await;
        assert_eq!(
            cloud_doc["mq"][0]["userTurnId"],
            json!("queue-resend:q-paused"),
            "cloud doc after Call 3: {cloud_doc:?}"
        );

        // Part B: Burned retry after `[doc, roost]` 403 (`needs_queue_prep == false`).
        let _ = doc
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["mq"], "value": [mk_mq_item("q-burn-r5", false)] }])).0,
                None,
            )
            .await
            .expect("seed q-burn-r5");
        sync_doc(&ns, &sid).await;
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", Some(SimFault::Forbidden))
            .await;
        let burn_res: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({ "sessionId": sid.0, "machineId": "m-1", "action": "steer", "turnId": "asst-active", "messageId": "q-burn-r5", "interrupt": false }),
        )
        .await;
        assert_eq!(
            burn_res,
            ControlTurnResult::NotApplied {
                reason: Some("workspace_read_only".into())
            }
        );

        let _ = rpc.take_calls();
        let b1: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({ "sessionId": sid.0, "machineId": "m-1", "action": "steer", "turnId": "asst-active", "messageId": "q-burn-r5", "interrupt": true }),
        )
        .await;
        assert_eq!(
            b1,
            ControlTurnResult::NotApplied {
                reason: Some("workspace_read_only".into())
            }
        );
        assert!(
            !rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/cancel")
        );
        let rotated_id = read_doc_root(&doc).await["mq"][0]["userTurnId"]
            .as_str()
            .expect("rotated id")
            .to_string();
        assert_ne!(rotated_id, "q-burn-r5");

        let b2: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({ "sessionId": sid.0, "machineId": "m-1", "action": "steer", "turnId": "asst-active", "messageId": rotated_id, "interrupt": true }),
        )
        .await;
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", None)
            .await;
        assert_eq!(
            b2,
            ControlTurnResult::NotApplied {
                reason: Some("workspace_read_only".into())
            }
        );
        assert!(
            !rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/cancel"),
            "burned retry with needs_queue_prep==false MUST NOT fire session/cancel while 403 persists"
        );
        drop(std::fs::remove_dir_all(&dir));
        drop(std::fs::remove_dir_all(&dir_daemon));
    });
}

#[test]
fn r5_p1_2_warm_roost_send_and_control_honor_suppression_and_authoritative_primary() {
    run_async_test(async {
        // Subcase A: Warm 403-suppressed local user turn -> direct `sendTurn` (NOT Queued).
        let dir_a = make_temp_dir("r5-p1-2-supp");
        let cloud_a = SimStreamsCloud::new();
        let ws_a = WorkspaceId("ws-r5-p1-2a".into());
        let sid_a = SessionId("52525252-5252-4525-8525-525252525201".into());
        let rpc_a = Arc::new(RecordingRpcPort::new());
        let (_eng_a, client_a, rt_a, e2ee_a) = start_plaintext_runtime(
            &dir_a,
            Arc::clone(&cloud_a),
            [0x52u8; 32],
            Arc::clone(&rpc_a),
        )
        .await;
        e2ee_a.set_plaintext(&ws_a);
        attach_workspace(&rt_a, &ws_a).await;
        let ns_a = client_a.namespace(&ws_a.0, NamespaceConfig::default());
        seed_machine(&ns_a, &ws_a, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_session_meta(&ns_a, &sid_a, "m-1", "roost", "cfg-1").await;
        let doc_a = session_doc(&ns_a, &sid_a);
        let _ = doc_a
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["mq"], "value": [] }])).0,
                None,
            )
            .await
            .expect("init doc_a");
        sync_rooms(
            &ns_a,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_a))],
        )
        .await;
        let _ = open_and_read_projected_session(&rt_a, &ws_a, &sid_a).await;

        cloud_a
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", Some(SimFault::Forbidden))
            .await;
        let blocked: SendTurnResult = call_rpc(
            &rt_a,
            &ws_a,
            "sendTurn",
            json!({ "sessionId": sid_a.0, "id": "u-403-warm", "machineId": "m-1", "text": "blocked", "mcpServerIds": [] }),
        )
        .await;
        assert_eq!(
            blocked,
            SendTurnResult::Unknown {
                id: "u-403-warm".into(),
                reason: Some("workspace_read_only".into())
            }
        );

        cloud_a
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", None)
            .await;
        let direct: SendTurnResult = call_rpc(
            &rt_a,
            &ws_a,
            "sendTurn",
            json!({ "sessionId": sid_a.0, "id": "u-warm-direct", "machineId": "m-1", "text": "direct", "mcpServerIds": [] }),
        )
        .await;
        assert_eq!(
            direct,
            SendTurnResult::Accepted {
                id: "u-warm-direct".into(),
                rpc_accepted: Some(true)
            },
            "warm sendTurn must ignore 403-suppressed turn and send direct, not queue"
        );
        assert!(
            read_doc_root(&doc_a).await["mq"]
                .as_array()
                .is_some_and(Vec::is_empty)
        );
        drop(std::fs::remove_dir_all(&dir_a));

        // Subcase B: Warm encrypted cross-page spoofed tail primary ignored.
        let dir_b = make_temp_dir("r5-p1-2-spoof");
        let cloud_b = SimStreamsCloud::new();
        let e2ee_cloud_b = Arc::new(SimControlCloud::default());
        let ws_b = WorkspaceId("ws-r5-p1-2b".into());
        let sid_b = SessionId("52525252-5252-4525-8525-525252525202".into());
        let rpc_b = Arc::new(RecordingRpcPort::new());
        let (_eng_b, _client_b, rt_b, _e2ee_b, ns_b) = start_encrypted_runtime(
            &dir_b,
            Arc::clone(&cloud_b),
            e2ee_cloud_b,
            Arc::clone(&rpc_b),
            &ws_b,
        )
        .await;
        seed_machine(
            &ns_b,
            &ws_b,
            "m-enc",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;
        seed_session_meta(&ns_b, &sid_b, "m-enc", "roost", "cfg-1").await;
        let doc_b = session_doc(&ns_b, &sid_b);
        let _ = doc_b
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["mq"], "value": [] }])).0,
                None,
            )
            .await
            .expect("init doc_b");

        let roost_b = ns_b.roost(session_roost_id(&ws_b, &sid_b));
        let (daemon_seed, peer_seed) = ([0x81u8; 32], [0x82u8; 32]);
        let _ = seal_roost_turn(
            &roost_b,
            daemon_seed,
            "message",
            "asst-old",
            "primary",
            json!({ "id": "asst-old", "role": "assistant", "status": "handled", "finished": true, "items": [] }),
            Vec::new(),
        )
        .await;
        for i in 0..41u32 {
            let tid = format!("asst-pad-{i:02}");
            let _ = seal_roost_turn(
                &roost_b,
                daemon_seed,
                "message",
                &tid,
                "primary",
                json!({ "id": tid, "role": "assistant", "status": "handled", "finished": true, "items": [] }),
                Vec::new(),
            )
            .await;
        }
        let _ = seal_roost_turn(
            &roost_b,
            peer_seed,
            "message",
            "asst-old",
            "primary",
            json!({ "id": "asst-old", "role": "assistant", "status": "streaming", "finished": false, "items": [] }),
            Vec::new(),
        )
        .await;
        sync_rooms(
            &ns_b,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_b)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws_b, &sid_b)),
            ],
        )
        .await;
        let _ = open_and_read_projected_session(&rt_b, &ws_b, &sid_b).await;

        let _ = doc_b
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["mq"], "value": [mk_mq_item("q-no-hijack", false)] }])).0,
                None,
            )
            .await
            .expect("seed q-no-hijack");
        sync_doc(&ns_b, &sid_b).await;
        let _ = rpc_b.take_calls();
        let ctrl_res: ControlTurnResult = call_rpc(
            &rt_b,
            &ws_b,
            "controlTurn",
            json!({ "sessionId": sid_b.0, "machineId": "m-enc", "action": "steer", "turnId": "", "messageId": "q-no-hijack" }),
        )
        .await;
        assert_eq!(
            ctrl_res,
            ControlTurnResult::NotApplied {
                reason: Some("no-active-turn".into())
            }
        );
        assert!(
            !rpc_b
                .take_calls()
                .iter()
                .any(|c| c.method == "session/steer")
        );

        let _ = doc_b
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["mq"], "value": [] }])).0,
                None,
            )
            .await
            .expect("clear mq");
        sync_doc(&ns_b, &sid_b).await;
        let _ = rpc_b.take_calls();
        let guide_res: SendTurnResult = call_rpc(
            &rt_b,
            &ws_b,
            "sendTurn",
            json!({ "sessionId": sid_b.0, "id": "u-no-hijack", "machineId": "m-enc", "text": "direct", "guide": true, "mcpServerIds": [] }),
        )
        .await;
        assert_eq!(
            guide_res,
            SendTurnResult::Accepted {
                id: "u-no-hijack".into(),
                rpc_accepted: Some(true)
            }
        );
        assert!(
            !rpc_b
                .take_calls()
                .iter()
                .any(|c| c.method == "session/steer")
        );
        assert!(
            read_doc_root(&doc_b).await["mq"]
                .as_array()
                .is_some_and(Vec::is_empty)
        );
        drop(std::fs::remove_dir_all(&dir_b));
    });
}

#[test]
fn r5_p1_3_slow_steer_rpc_never_wipes_concurrent_sibling_roost_403_suppression() {
    run_async_test(async {
        let dir = make_temp_dir("r5-p1-3-slow-steer");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-r5-p1-3".into());
        let sid = SessionId("53535353-5353-4535-8535-535353535301".into());
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_eng, client, rt, e2ee) =
            start_plaintext_runtime(&dir, Arc::clone(&cloud), [0x53u8; 32], Arc::clone(&rpc)).await;
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());

        seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_session_meta(&ns, &sid, "m-1", "roost", "cfg-1").await;
        let roost = ns.roost(session_roost_id(&ws, &sid));
        let _ = seal_roost_turn(
            &roost,
            [0x93u8; 32],
            "message",
            "asst-running",
            "primary",
            json!({ "id": "asst-running", "role": "assistant", "status": "streaming", "finished": false, "items": [] }),
            Vec::new(),
        )
        .await;
        let doc = session_doc(&ns, &sid);
        let _ = doc
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["mq"], "value": [mk_mq_item("q-sib-1", false), mk_mq_item("q-steer-2", false), mk_mq_item("q-sib-2", false)] }])).0,
                None,
            )
            .await
            .expect("seed mq");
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

        // Part A: `sendTurn(guide=true)` with slow `session/steer` RPC.
        let (entered_a, release_a) = (
            Arc::new(tokio::sync::Notify::new()),
            Arc::new(tokio::sync::Notify::new()),
        );
        {
            let (e, r) = (Arc::clone(&entered_a), Arc::clone(&release_a));
            rpc.set_steer_hook(Arc::new(move |_| {
                let (e, r) = (Arc::clone(&e), Arc::clone(&r));
                Box::pin(async move {
                    e.notify_one();
                    r.notified().await;
                    Ok(json!({ "ok": true, "applied": true }))
                })
            }));
        }
        let (rt_a, ws_a, sid_a) = (Arc::clone(&rt), ws.clone(), sid.clone());
        let guide_task = tokio::spawn(async move {
            call_rpc::<SendTurnResult>(
                &rt_a,
                &ws_a,
                "sendTurn",
                json!({ "sessionId": sid_a.0, "id": "u-guide-slow", "machineId": "m-1", "text": "guide", "guide": true, "mcpServerIds": [] }),
            )
            .await
        });
        entered_a.notified().await;
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !scan_supp_table(&roost).await.0.is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("upload_fut must confirm and clear immediately without waiting for rpc_fut");

        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", Some(SimFault::Forbidden))
            .await;
        let sib1: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid.0, "machineId": "m-1", "userId": "user-1", "action": "send", "itemId": "q-sib-1" }),
        )
        .await;
        assert_eq!(sib1.state, ManageMessageQueueResultState::Unknown);
        assert_eq!(sib1.reason.as_deref(), Some("workspace_read_only"));

        release_a.notify_one();
        assert_eq!(
            guide_task.await.expect("join guide_task"),
            SendTurnResult::Accepted {
                id: "u-guide-slow".into(),
                rpc_accepted: Some(true)
            }
        );
        let (supp_a, _) = scan_supp_table(&roost).await;
        assert!(
            supp_a
                .iter()
                .any(|r| r["business_id"] == "q-sib-1" && r["last_error_403"] == json!(true)),
            "slow guide RPC completion MUST NOT wipe sibling 403 suppression: {supp_a:?}"
        );

        // Part B: `controlTurn(action=steer)` with slow `session/steer` RPC.
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", None)
            .await;
        let (entered_b, release_b) = (
            Arc::new(tokio::sync::Notify::new()),
            Arc::new(tokio::sync::Notify::new()),
        );
        {
            let (e, r) = (Arc::clone(&entered_b), Arc::clone(&release_b));
            rpc.set_steer_hook(Arc::new(move |_| {
                let (e, r) = (Arc::clone(&e), Arc::clone(&r));
                Box::pin(async move {
                    e.notify_one();
                    r.notified().await;
                    Ok(json!({ "ok": true, "applied": false, "recoveryOwned": true, "disposition": "busy" }))
                })
            }));
        }
        let (rt_b, ws_b, sid_b) = (Arc::clone(&rt), ws.clone(), sid.clone());
        let steer_task = tokio::spawn(async move {
            call_rpc::<ControlTurnResult>(
                &rt_b,
                &ws_b,
                "controlTurn",
                json!({ "sessionId": sid_b.0, "machineId": "m-1", "action": "steer", "turnId": "asst-running", "messageId": "q-steer-2" }),
            )
            .await
        });
        entered_b.notified().await;
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", Some(SimFault::Forbidden))
            .await;
        let sib2: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid.0, "machineId": "m-1", "userId": "user-1", "action": "send", "itemId": "q-sib-2" }),
        )
        .await;
        assert_eq!(sib2.state, ManageMessageQueueResultState::Unknown);

        release_b.notify_one();
        assert_eq!(
            steer_task.await.expect("join steer_task"),
            ControlTurnResult::NotApplied {
                reason: Some("busy".into())
            }
        );
        let (supp_b, _) = scan_supp_table(&roost).await;
        assert!(
            supp_b
                .iter()
                .any(|r| r["business_id"] == "q-sib-2" && r["last_error_403"] == json!(true)),
            "slow controlTurn(steer) RPC MUST NOT wipe sibling 403 suppression: {supp_b:?}"
        );
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", None)
            .await;
        drop(std::fs::remove_dir_all(&dir));
    });
}

#[test]
fn r5_p1_4_mid_call_e2ee_custody_mq_save_and_send_return_canonical_rejected() {
    run_async_test(async {
        let dir = make_temp_dir("r5-p1-4-mq-custody");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let ws = WorkspaceId("ws-r5-p1-4".into());
        let sid = SessionId("54545454-5454-4545-8545-545454545401".into());
        let rpc = Arc::new(RecordingRpcPort::new());
        let ctx =
            open_mid_hook_encrypted_workspace(&dir, cloud, e2ee_cloud, rpc, &ws, &sid, 0x54).await;
        let (rt, e2ee, backend, store, ns, scope) =
            (ctx.rt, ctx.e2ee, ctx.backend, ctx.store, ctx.ns, ctx.scope);
        let doc = session_doc(&ns, &sid);
        let _ = doc
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["mq"], "value": [mk_mq_item("q-custody", true)] }])).0,
                None,
            )
            .await
            .expect("seed mq");
        sync_rooms(
            &ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
        )
        .await;

        let healthy = store.load(&scope).await.expect("load").expect("present");
        let restore_healthy = || {
            let (store, scope, healthy, e2ee, ws) = (
                Arc::clone(&store),
                scope.clone(),
                healthy.clone(),
                Arc::clone(&e2ee),
                ws.clone(),
            );
            async move {
                let cur = store.load(&scope).await.expect("load").expect("present");
                let mut next = healthy;
                next.rev = cur.rev.saturating_add(1);
                let _ = store
                    .save_atomic(&scope, Some(cur.rev), &next)
                    .await
                    .expect("restore");
                let _ = e2ee
                    .execute_e2ee_command(&ws, "unlock", json!({}))
                    .await
                    .expect("re-unlock after custody fault");
            }
        };

        for (action_name, params) in [
            (
                "save",
                json!({ "sessionId": sid.0, "machineId": "m-enc", "userId": "", "action": "save", "itemId": "q-custody", "text": "edited" }),
            ),
            (
                "send",
                json!({ "sessionId": sid.0, "machineId": "m-enc", "userId": "user-1", "action": "send", "itemId": "q-custody" }),
            ),
        ] {
            for (label, expected_reason, kind) in [
                ("PendingWipe", "e2ee_device_revoked", 0u8),
                ("UpgradeRequired", "e2ee_upgrade_required", 1u8),
            ] {
                let (store_h, scope_h) = (Arc::clone(&store), scope.clone());
                backend.set_once_hook(Arc::new(move || {
                    let (store_h, scope_h) = (Arc::clone(&store_h), scope_h.clone());
                    Box::pin(async move {
                        let mut rec = store_h
                            .load(&scope_h)
                            .await
                            .expect("load")
                            .expect("present");
                        let prev = rec.rev;
                        rec.rev = prev.saturating_add(1);
                        if kind == 0 {
                            rec.safety_flags.wiped_reason = Some(WipeReason::DeviceRevoked);
                        } else {
                            rec.upgrade_required = true;
                        }
                        let _ = store_h
                            .save_atomic(&scope_h, Some(prev), &rec)
                            .await
                            .expect("save");
                    })
                }));
                let res: ManageMessageQueueResult =
                    call_rpc(&rt, &ws, "manageMessageQueue", params.clone()).await;
                assert_eq!(
                    res,
                    ManageMessageQueueResult {
                        state: ManageMessageQueueResultState::Rejected,
                        reason: Some(expected_reason.into()),
                    },
                    "mid-call {label} on manageMessageQueue({action_name}) must return canonical {expected_reason}"
                );
                restore_healthy().await;
            }
        }

        // Mid-call `lock` on `save` (on `ws`) and on `send` (on fresh `ws2` since `lock` drops
        // in-memory KEK).
        {
            let (e2ee_h, ws_h) = (Arc::clone(&e2ee), ws.clone());
            backend.set_once_hook(Arc::new(move || {
                let (e2ee_h, ws_h) = (Arc::clone(&e2ee_h), ws_h.clone());
                Box::pin(async move {
                    let _ = e2ee_h
                        .execute_e2ee_command(&ws_h, "lock", json!({ "reason": "manual" }))
                        .await
                        .expect("lock ws");
                })
            }));
            let res_lock_save: ManageMessageQueueResult = call_rpc(
                &rt,
                &ws,
                "manageMessageQueue",
                json!({ "sessionId": sid.0, "machineId": "m-enc", "userId": "", "action": "save", "itemId": "q-custody", "text": "edited" }),
            )
            .await;
            assert_eq!(
                res_lock_save,
                ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Rejected,
                    reason: Some("e2ee_workspace_locked".into()),
                }
            );
        }
        {
            let dir2 = make_temp_dir("r5-p1-4-lock-send");
            let ws2 = WorkspaceId("ws-r5-p1-4-lock".into());
            let sid2 = SessionId("54545454-5454-4545-8545-545454545402".into());
            let ctx2 = open_mid_hook_encrypted_workspace(
                &dir2,
                SimStreamsCloud::new(),
                Arc::new(SimControlCloud::default()),
                Arc::new(RecordingRpcPort::new()),
                &ws2,
                &sid2,
                0x56,
            )
            .await;
            let _ = session_doc(&ctx2.ns, &sid2)
                .apply_patch(
                    wire_patch(json!([{ "op": "set", "path": ["mq"], "value": [mk_mq_item("q-custody", true)] }])).0,
                    None,
                )
                .await
                .expect("seed mq2");
            sync_rooms(
                &ctx2.ns,
                vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid2))],
            )
            .await;
            let (e2ee_h, ws_h) = (Arc::clone(&ctx2.e2ee), ws2.clone());
            ctx2.backend.set_once_hook(Arc::new(move || {
                let (e2ee_h, ws_h) = (Arc::clone(&e2ee_h), ws_h.clone());
                Box::pin(async move {
                    let _ = e2ee_h
                        .execute_e2ee_command(&ws_h, "lock", json!({ "reason": "manual" }))
                        .await
                        .expect("lock ws2");
                })
            }));
            let res_lock_send: ManageMessageQueueResult = call_rpc(
                &ctx2.rt,
                &ws2,
                "manageMessageQueue",
                json!({ "sessionId": sid2.0, "machineId": "m-enc", "userId": "user-1", "action": "send", "itemId": "q-custody" }),
            )
            .await;
            assert_eq!(
                res_lock_send,
                ManageMessageQueueResult {
                    state: ManageMessageQueueResultState::Rejected,
                    reason: Some("e2ee_workspace_locked".into()),
                }
            );
            drop(std::fs::remove_dir_all(&dir2));
        }
        drop(std::fs::remove_dir_all(&dir));
    });
}

#[test]
fn r5_p1_5_loro_control_steer_preexisting_history_resolves_coexistence() {
    run_async_test(async {
        let dir = make_temp_dir("r5-p1-5-loro-coexist");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-r5-p1-5".into());
        let sid = SessionId("55555555-5555-4555-8555-555555555501".into());
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_eng, client, rt, e2ee) =
            start_plaintext_runtime(&dir, Arc::clone(&cloud), [0x55u8; 32], Arc::clone(&rpc)).await;
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns, &ws, "m-1", json!({}), "cfg-1").await;
        seed_session_meta(&ns, &sid, "m-1", "loro", "cfg-1").await;
        let doc = session_doc(&ns, &sid);

        for (tid, reply, expected_reason) in [
            (
                "q-coexist",
                Ok(
                    json!({ "ok": true, "applied": false, "recoveryOwned": false, "disposition": "no-active-turn" }),
                ),
                "no-active-turn",
            ),
            (
                "q-presend-coexist",
                Err(lody_ports::PortError::new(
                    lody_ports::PortErrorKind::Unavailable,
                    "rpc_pre_send_timeout",
                )),
                "rpc_pre_send_timeout",
            ),
        ] {
            let _ = doc
                .apply_patch(
                    wire_patch(json!([
                        { "op": "set", "path": ["history"], "value": [
                            { "id": "asst-l-active", "role": "assistant", "status": "streaming", "finished": false, "items": [] },
                            { "id": tid, "role": "user", "status": "pending_apply", "read": false, "finished": true,
                              "inputConfig": { "prompt": tid, "cliType": "builtin", "agentType": "claude-code" } }
                        ] },
                        { "op": "set", "path": ["mq"], "value": [mk_mq_item(tid, false)] }
                    ]))
                    .0,
                    None,
                )
                .await
                .expect("seed coexisting doc");
            sync_rooms(
                &ns,
                vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
            )
            .await;
            rpc.set_steer_reply(reply);
            let _ = rpc.take_calls();
            let res: ControlTurnResult = call_rpc(
                &rt,
                &ws,
                "controlTurn",
                json!({ "sessionId": sid.0, "machineId": "m-1", "action": "steer", "turnId": "asst-l-active", "messageId": tid }),
            )
            .await;
            assert_eq!(
                res,
                ControlTurnResult::NotApplied {
                    reason: Some(expected_reason.into())
                }
            );
            let root = read_doc_root(&doc).await;
            assert!(
                !mq_contains(&root, tid),
                "coexisting mq({tid}) must be removed"
            );
            let hist = root["history"]
                .as_array()
                .expect("history")
                .iter()
                .find(|e| e["id"] == tid)
                .expect("history row");
            assert_eq!(
                hist["status"],
                json!("pending"),
                "{tid} must promote to pending"
            );
            assert_eq!(
                load_session_meta_fields(&ns, &sid)
                    .await
                    .expect("meta")
                    .get("latestUserMsgId"),
                Some(&json!(tid))
            );
            assert!(
                rpc.take_calls()
                    .iter()
                    .any(|c| c.method == "session/dispatch-turn" && c.params["userTurnId"] == tid)
            );
        }
        drop(std::fs::remove_dir_all(&dir));
    });
}
