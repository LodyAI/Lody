//! Real-`RepoEngine` + deterministic `SimStreamsCloud` + real `LoroE2eeRuntimeEngine`
//! integration tests for Fix PR-3B (`REQ-WRITE-01..11` and `INV-5` Traps `#1..#9`).
//!
//! Zero mock E2EE signers (`REQ-GATE-03`): encrypted workspace tests use genuine
//! `LoroE2eeRuntimeEngine` + `SqliteE2eeStore` + `SimControlCloud` + `LodyKeyringProtector`.

#![forbid(unsafe_code)]

#[allow(dead_code)]
mod pr3b_support;

use std::sync::Arc;

use lody_client::LodyClientPort;
use lody_mobile_projection::{
    ControlTurnResult, CreateSessionResult, ManageMessageQueueResult,
    ManageMessageQueueResultState, SendTurnResult,
};
use lody_ports::{PortError, PortErrorKind, SessionId, WorkspaceId};
use loro_e2ee::SimControlCloud;
use loro_repo_client::NamespaceConfig;
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_client::loro_repo_types::{FlockOp, RoomKey, RoomKind};
use loro_repo_engine::{SimFault, SimOp, SimStreamsCloud};
use pr3b_support::*;
use serde_json::{Value, json};

// ===========================================================================
// Test 1: REQ-WRITE-01 — Cold `guide=true` Fail-Closed Hydration (Roost & Loro)
// ===========================================================================

#[test]
fn req_write_01_cold_guide_fail_closed_hydration_roost_and_loro() {
    run_async_test(async {
        let dir_seed = make_temp_dir("rw01-seed");
        let dir_cold = make_temp_dir("rw01-cold");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-rw01".into());
        let sid_roost = SessionId("11111111-1111-4111-8111-111111111101".into());
        let sid_loro = SessionId("11111111-1111-4111-8111-111111111102".into());

        // Seeder client publishes Roost (idle) & Loro (active assistant) sessions to cloud.
        let (_eng_s, client_s, rt_s, e2ee_s) = start_plaintext_runtime(
            &dir_seed,
            Arc::clone(&cloud),
            [0x11; 32],
            Arc::new(RecordingRpcPort::new()),
        )
        .await;
        e2ee_s.set_plaintext(&ws);
        attach_workspace(&rt_s, &ws).await;
        let ns_s = client_s.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns_s, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_session_meta(&ns_s, &sid_roost, "m-1", "roost", "cfg-1").await;
        seed_session_meta(&ns_s, &sid_loro, "m-1", "loro", "cfg-1").await;

        let _ = session_doc(&ns_s, &sid_roost)
            .apply_patch(
                wire_patch(
                    json!([{ "op": "set", "path": ["session", "id"], "value": sid_roost.0 }]),
                )
                .0,
                None,
            )
            .await
            .expect("seed roost doc");
        let _ = seal_roost_turn(
            &ns_s.roost(session_roost_id(&ws, &sid_roost)),
            [0x22; 32],
            "message",
            "a-done-1",
            "primary",
            json!({
                "id": "a-done-1", "role": "assistant", "status": "handled", "finished": true,
                "timestamp": "2026-12-18T00:00:01Z",
                "items": [{ "type": "text", "text": "completed assistant" }]
            }),
            Vec::new(),
        )
        .await;
        let _ = session_doc(&ns_s, &sid_loro)
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["session", "id"], "value": sid_loro.0 },
                    { "op": "set", "path": ["history"], "value": [{
                        "id": "a-loro-active", "role": "assistant", "status": "processing",
                        "finished": false, "timestamp": "2026-12-18T00:00:02Z",
                        "items": [{ "type": "text", "text": "working..." }]
                    }] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed loro active history");
        sync_rooms(
            &ns_s,
            vec![
                RoomKey::meta(),
                RoomKey::flock(machine_flock_id(&ws, "m-1")),
                RoomKey::doc(session_doc_id(&sid_roost)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_roost)),
                RoomKey::doc(session_doc_id(&sid_loro)),
            ],
        )
        .await;

        // Fresh cold client only pulls :meta + :mf: — NEVER opened either session!
        let rpc_cold = Arc::new(RecordingRpcPort::new());
        let (_eng_c, client_c, rt_c, e2ee_c) = start_plaintext_runtime(
            &dir_cold,
            Arc::clone(&cloud),
            [0x33; 32],
            Arc::clone(&rpc_cold),
        )
        .await;
        e2ee_c.set_plaintext(&ws);
        attach_workspace(&rt_c, &ws).await;
        let ns_c = client_c.namespace(&ws.0, NamespaceConfig::default());
        sync_rooms(
            &ns_c,
            vec![
                RoomKey::meta(),
                RoomKey::flock(machine_flock_id(&ws, "m-1")),
            ],
        )
        .await;

        // (a) Cold Roost 503 -> NotSent("session_not_ready") (TRAP #8), zero writes, zero RPCs.
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ash%3A", Some(SimFault::Retryable))
            .await;
        let res_503: SendTurnResult = call_rpc(
            &rt_c,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid_roost.0, "id": "u-cold-roost-503", "machineId": "m-1", "text": "cold 503", "guide": true }),
        )
        .await;
        assert_eq!(
            res_503,
            SendTurnResult::NotSent {
                id: Some("u-cold-roost-503".into()),
                reason: "session_not_ready".into()
            }
        );
        assert!(rpc_cold.take_calls().is_empty());
        assert!(
            read_all_roost_turns(&ns_c.roost(session_roost_id(&ws, &sid_roost)))
                .await
                .is_empty()
        );

        // (b) Cold Roost 403 -> canonical Forbidden NotSent (not session_not_ready), zero writes.
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ash%3A", Some(SimFault::Forbidden))
            .await;
        let res_403: SendTurnResult = call_rpc(
            &rt_c,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid_roost.0, "id": "u-cold-roost-403", "machineId": "m-1", "text": "cold 403", "guide": true }),
        )
        .await;
        assert_eq!(
            res_403,
            SendTurnResult::NotSent {
                id: Some("u-cold-roost-403".into()),
                reason: "workspace_read_only".into(),
            }
        );
        assert!(rpc_cold.take_calls().is_empty());

        // (c) Lift fault -> cold Roost hydrates, sees idle assistant, falls through to direct send.
        cloud.set_sticky_fault(SimOp::Any, "%3Ash%3A", None).await;
        let res_idle: SendTurnResult = call_rpc(
            &rt_c,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid_roost.0, "id": "u-cold-roost-idle", "machineId": "m-1", "text": "idle direct", "guide": true }),
        )
        .await;
        assert!(
            matches!(&res_idle, SendTurnResult::Accepted { id, .. } if id == "u-cold-roost-idle")
        );
        let calls_idle = rpc_cold.take_calls();
        assert!(
            calls_idle
                .iter()
                .any(|c| c.method == "session/dispatch-turn")
        );
        assert!(!calls_idle.iter().any(|c| c.method == "session/steer"));

        // (d) Cold Loro 503 -> NotSent("session_not_ready") (no silent Value::Null!).
        let loro_doc_substr = format!("%3As%3A{}", sid_loro.0);
        cloud
            .set_sticky_fault(SimOp::Any, &loro_doc_substr, Some(SimFault::Retryable))
            .await;
        let res_loro_503: SendTurnResult = call_rpc(
            &rt_c,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid_loro.0, "id": "u-cold-loro-503", "machineId": "m-1", "text": "cold loro 503", "guide": true }),
        )
        .await;
        assert_eq!(
            res_loro_503,
            SendTurnResult::NotSent {
                id: Some("u-cold-loro-503".into()),
                reason: "session_not_ready".into()
            }
        );
        assert!(rpc_cold.take_calls().is_empty());

        // (e) Lift fault -> cold Loro hydrates active assistant, sends `expectedTurnId` (TRAP #9),
        //     and accepts both `{ applied: true }` and legacy `{ accepted: true }`.
        cloud
            .set_sticky_fault(SimOp::Any, &loro_doc_substr, None)
            .await;
        rpc_cold.set_steer_reply(Ok(json!({ "ok": true, "applied": true })));
        let res_loro_applied: SendTurnResult = call_rpc(
            &rt_c,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid_loro.0, "id": "u-loro-guide-1", "machineId": "m-1", "text": "guide loro", "guide": true }),
        )
        .await;
        assert!(
            matches!(&res_loro_applied, SendTurnResult::Accepted { id, .. } if id == "u-loro-guide-1")
        );
        let calls_loro = rpc_cold.take_calls();
        let steer_call = calls_loro
            .iter()
            .find(|c| c.method == "session/steer")
            .expect("steer");
        assert_eq!(
            steer_call.params["expectedTurnId"].as_str(),
            Some("a-loro-active")
        );
        assert!(steer_call.params.get("targetTurnId").is_none());
        assert!(steer_call.e2ee_intent.is_none());

        rpc_cold.set_steer_reply(Ok(json!({ "ok": true, "accepted": true })));
        let res_loro_legacy: SendTurnResult = call_rpc(
            &rt_c,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid_loro.0, "id": "u-loro-guide-2", "machineId": "m-1", "text": "legacy", "guide": true }),
        )
        .await;
        assert!(
            matches!(&res_loro_legacy, SendTurnResult::Accepted { id, .. } if id == "u-loro-guide-2")
        );

        drop(std::fs::remove_dir_all(&dir_seed));
        drop(std::fs::remove_dir_all(&dir_cold));
    });
}

// ===========================================================================
// Test 2: REQ-WRITE-02 & REQ-WRITE-03 — Encrypted Roost `guide=true` & All 5 Branches
// ===========================================================================

#[test]
fn req_write_02_03_roost_guide_encrypted_wire_and_all_five_sub_branches() {
    run_async_test(async {
        let dir = make_temp_dir("rw02-03-enc");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let rpc = Arc::new(RecordingRpcPort::new());
        let ws = WorkspaceId("ws-rw02-enc".into());
        let sid = SessionId("22222222-2222-4222-8222-222222222201".into());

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
            "cfg-enc",
        )
        .await;
        seed_session_meta(&ns, &sid, "m-enc", "roost", "cfg-enc").await;
        let doc = session_doc(&ns, &sid);
        let _ = doc
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["session", "id"], "value": sid.0 }])).0,
                None,
            )
            .await
            .expect("seed doc");

        let daemon_seed = [0x44u8; 32];
        let roost = ns.roost(session_roost_id(&ws, &sid));
        let (_, daemon_owner_hex, _) = seal_roost_turn(
            &roost,
            daemon_seed,
            "message",
            "a-active-enc",
            "primary",
            json!({
                "id": "a-active-enc", "role": "assistant", "status": "processing", "finished": false,
                "timestamp": "2026-12-18T00:00:01Z",
                "items": [{ "type": "text", "text": "active assistant" }]
            }),
            Vec::new(),
        )
        .await;
        sync_rooms(
            &ns,
            vec![
                RoomKey::meta(),
                RoomKey::flock(machine_flock_id(&ws, "m-enc")),
                RoomKey::doc(session_doc_id(&sid)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid)),
            ],
        )
        .await;
        let roost_sub = format!("%3Ash%3A{}", sid.0);

        // --- Branch (a) Confirmed + wire envelope invariants ---
        rpc.set_steer_reply(Ok(json!({ "ok": true, "applied": true })));
        let res_a_ok: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-guide-a-ok", "machineId": "m-enc", "text": "branch a ok", "guide": true }),
        )
        .await;
        assert!(
            matches!(&res_a_ok, SendTurnResult::Accepted { id, rpc_accepted: Some(true) } if id == "u-guide-a-ok")
        );
        let calls_a = rpc.take_calls();
        let steer_a = calls_a
            .iter()
            .find(|c| c.method == "session/steer")
            .expect("steer");
        assert_eq!(
            steer_a.params["expectedTurnId"].as_str(),
            Some("a-active-enc")
        );
        assert_eq!(steer_a.params["userTurnId"].as_str(), Some("u-guide-a-ok"));
        assert!(steer_a.params.get("e2eeIntent").is_none());
        assert!(steer_a.e2ee_intent.is_none());
        assert_eq!(
            steer_a.params["inputConfig"]["cliType"].as_str(),
            Some("builtin")
        );
        assert_eq!(
            steer_a.params["inputConfig"]["agentType"].as_str(),
            Some("claude-code")
        );

        let turns_a = read_all_roost_turns(&roost).await;
        let primary_a = turns_a
            .iter()
            .find(|t| t.envelope["lodyHistory"]["businessId"].as_str() == Some("u-guide-a-ok"))
            .expect("primary u-guide-a-ok");
        assert_eq!(
            primary_a.envelope["content"]["status"].as_str(),
            Some("pending_apply")
        );
        assert_eq!(primary_a.envelope["content"]["read"], json!(false));
        assert!(
            primary_a.envelope["content"]
                .get("_lodyDeliveryKind")
                .is_none()
        );
        assert!(
            primary_a.envelope["content"]["e2eeIntent"]
                .as_str()
                .is_some_and(|s| !s.is_empty()),
            "real cryptographic e2eeIntent signed by LoroE2eeRuntimeEngine"
        );
        assert!(
            primary_a.envelope["content"]["inputConfig"]
                .get("e2eeIntent")
                .is_none()
        );

        let root_a = read_doc_root(&doc).await;
        assert_eq!(
            root_a["humanInputReceipts"]["u-guide-a-ok"]["userId"].as_str(),
            Some("user-1")
        );
        assert_eq!(
            root_a["lodySteerLinks"]["u-guide-a-ok"]["targetId"].as_str(),
            Some("a-active-enc")
        );
        assert_eq!(
            root_a["lodySteerLinks"]["u-guide-a-ok"]["mode"].as_str(),
            Some("native")
        );
        assert!(
            !load_session_meta_fields(&ns, &sid)
                .await
                .expect("meta")
                .contains_key("steerTurnStatuses")
        );
        assert!(scan_supp_table(&roost).await.0.is_empty());

        // --- Branch (a) OfflineOrTimeout (503) -> Accepted, supp retained ---
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_sub, Some(SimFault::Retryable))
            .await;
        let res_a_503: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-guide-a-503", "machineId": "m-enc", "text": "branch a 503", "guide": true }),
        )
        .await;
        assert!(matches!(&res_a_503, SendTurnResult::Accepted { id, .. } if id == "u-guide-a-503"));
        assert!(
            scan_supp_table(&roost)
                .await
                .0
                .iter()
                .any(|r| r["business_id"].as_str() == Some("u-guide-a-503"))
        );
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_sub, None)
            .await;
        sync_roost(&ns, &ws, &sid).await;

        // --- Branch (b) recoveryOwned: true (Confirmed / 403 / 503) ---
        rpc.set_steer_reply(Ok(
            json!({ "ok": true, "applied": false, "disposition": "busy", "recoveryOwned": true }),
        ));
        let res_b_ok: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-guide-b-ok", "machineId": "m-enc", "text": "branch b ok", "guide": true }),
        )
        .await;
        assert_eq!(
            res_b_ok,
            SendTurnResult::Uploaded {
                id: "u-guide-b-ok".into(),
                reason: Some("busy".into()),
                awaiting_guide: Some(true)
            }
        );

        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_sub, Some(SimFault::Forbidden))
            .await;
        let res_b_403: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-guide-b-403", "machineId": "m-enc", "text": "branch b 403", "guide": true }),
        )
        .await;
        assert!(matches!(&res_b_403, SendTurnResult::Unknown { id, .. } if id == "u-guide-b-403"));
        assert!(
            scan_supp_table(&roost)
                .await
                .0
                .iter()
                .any(|r| r["business_id"].as_str() == Some("u-guide-b-403")
                    && r["last_error_403"] == json!(true))
        );
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_sub, None)
            .await;
        sync_roost(&ns, &ws, &sid).await;

        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_sub, Some(SimFault::Retryable))
            .await;
        let res_b_503: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-guide-b-503", "machineId": "m-enc", "text": "branch b 503", "guide": true }),
        )
        .await;
        assert_eq!(
            res_b_503,
            SendTurnResult::Unknown {
                id: "u-guide-b-503".into(),
                reason: Some("roost_upload_unconfirmed".into())
            }
        );
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_sub, None)
            .await;
        sync_roost(&ns, &ws, &sid).await;

        // --- Branch (c1) !applied && !recoveryOwned && Roost 403 -> Unknown (NEVER NotSent), hidden ---
        rpc.set_steer_reply(Ok(
            json!({ "ok": true, "applied": false, "disposition": "no-active-turn", "recoveryOwned": false }),
        ));
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_sub, Some(SimFault::Forbidden))
            .await;
        let res_c1: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-guide-c1-403", "machineId": "m-enc", "text": "GHOST_C1_403_SHOULD_BE_HIDDEN", "guide": true }),
        )
        .await;
        assert!(matches!(&res_c1, SendTurnResult::Unknown { id, .. } if id == "u-guide-c1-403"));
        assert!(
            scan_supp_table(&roost)
                .await
                .0
                .iter()
                .any(|r| r["business_id"].as_str() == Some("u-guide-c1-403")
                    && r["last_error_403"] == json!(true))
        );
        assert_ne!(
            load_session_meta_fields(&ns, &sid)
                .await
                .expect("meta")
                .get("latestUserMsgId")
                .and_then(Value::as_str),
            Some("u-guide-c1-403")
        );
        let snap_c1 = open_and_read_projected_session(&rt, &ws, &sid).await;
        assert!(
            !snap_c1
                .to_string()
                .contains("GHOST_C1_403_SHOULD_BE_HIDDEN"),
            "Branch (c1) suppressed turn MUST NOT appear as a ghost in projection"
        );
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_sub, None)
            .await;
        sync_roost(&ns, &ws, &sid).await;

        // --- Branch (c2) Safe Promotion (`busy` + Confirmed -> state: pending + :meta + dispatch) ---
        let _ = rpc.take_calls();
        let res_c2_busy: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-guide-c2-busy", "machineId": "m-enc", "text": "c2 busy", "guide": true }),
        )
        .await;
        assert!(
            matches!(&res_c2_busy, SendTurnResult::Accepted { id, .. } if id == "u-guide-c2-busy")
        );
        assert!(
            rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/dispatch-turn")
        );
        let has_state_pending = read_all_roost_turns(&roost).await.iter().any(|t| {
            t.envelope["lodyHistory"]["businessId"].as_str() == Some("u-guide-c2-busy")
                && t.envelope["lodyHistory"]["segmentId"]
                    .as_str()
                    .is_some_and(|s| s.starts_with("state:"))
                && t.envelope["content"]["format"].as_str() == Some("lody-message-state")
                && t.envelope["content"]["patches"]
                    .as_array()
                    .is_some_and(|ps| {
                        ps.iter().any(|p| {
                            p["path"][0]["key"].as_str() == Some("status")
                                && p["contentJson"].as_str() == Some("\"pending\"")
                        })
                    })
        });
        assert!(
            has_state_pending,
            "Branch (c2) MUST emit same-owner state: patch with status=pending"
        );
        assert_eq!(
            load_session_meta_fields(&ns, &sid)
                .await
                .expect("meta")
                .get("latestUserMsgId")
                .and_then(Value::as_str),
            Some("u-guide-c2-busy")
        );

        // --- Branch (c2) pre-send `rpc_pre_send_timeout` -> safe promotion (TRAP #3) ---
        rpc.set_steer_reply(Err(PortError::new(
            PortErrorKind::Timeout,
            "rpc_pre_send_timeout",
        )));
        let res_c2_presend: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-guide-c2-presend", "machineId": "m-enc", "text": "pre-send", "guide": true }),
        )
        .await;
        assert!(
            matches!(&res_c2_presend, SendTurnResult::Accepted { id, .. } if id == "u-guide-c2-presend")
        );

        // --- Branch (c2) Daemon already moved to `processing` -> obey remote (no extra patch) ---
        rpc.set_steer_hook(daemon_state_patch_hook(
            roost.clone(),
            ns.clone(),
            ws.clone(),
            sid.clone(),
            daemon_seed,
            daemon_owner_hex.clone(),
            "processing",
        ));
        let res_c2_proc: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-guide-c2-daemon-proc", "machineId": "m-enc", "text": "daemon proc", "guide": true }),
        )
        .await;
        assert!(
            matches!(&res_c2_proc, SendTurnResult::Accepted { id, .. } if id == "u-guide-c2-daemon-proc")
        );
        let client_pending_patches = read_all_roost_turns(&roost)
            .await
            .iter()
            .filter(|t| {
                t.envelope["lodyHistory"]["businessId"].as_str() == Some("u-guide-c2-daemon-proc")
                    && t.envelope["content"]["patches"]
                        .as_array()
                        .is_some_and(|ps| {
                            ps.iter()
                                .any(|p| p["contentJson"].as_str() == Some("\"pending\""))
                        })
            })
            .count();
        assert_eq!(client_pending_patches, 0);

        // --- Branch (c2) Daemon already moved to terminal `canceled` -> NEVER promote ---
        rpc.set_steer_hook(daemon_state_patch_hook(
            roost.clone(),
            ns.clone(),
            ws.clone(),
            sid.clone(),
            daemon_seed,
            daemon_owner_hex,
            "canceled",
        ));
        let res_c2_canceled: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-guide-c2-canceled", "machineId": "m-enc", "text": "daemon canceled", "guide": true }),
        )
        .await;
        assert!(
            matches!(&res_c2_canceled, SendTurnResult::Unknown { id, .. } if id == "u-guide-c2-canceled")
        );
        assert_ne!(
            load_session_meta_fields(&ns, &sid)
                .await
                .expect("meta")
                .get("latestUserMsgId")
                .and_then(Value::as_str),
            Some("u-guide-c2-canceled")
        );
        rpc.clear_steer_hook();

        // --- Branch (c2) OfflineOrTimeout (503) -> NEVER promote -> Unknown ---
        rpc.set_steer_reply(Ok(
            json!({ "ok": true, "applied": false, "disposition": "no-active-turn", "recoveryOwned": false }),
        ));
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_sub, Some(SimFault::Retryable))
            .await;
        let res_c2_503: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-guide-c2-503", "machineId": "m-enc", "text": "c2 503", "guide": true }),
        )
        .await;
        assert!(
            matches!(&res_c2_503, SendTurnResult::Unknown { id, .. } if id == "u-guide-c2-503")
        );
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_sub, None)
            .await;
        sync_roost(&ns, &ws, &sid).await;

        // --- Branch (c3) Post-send `rpc_timeout` AND `delivery-unknown` -> FAIL CLOSED ---
        for (turn_id, reply) in [
            (
                "u-guide-c3-timeout",
                Err(PortError::new(PortErrorKind::Timeout, "rpc_timeout")),
            ),
            (
                "u-guide-c3-delivery-unk",
                Ok(
                    json!({ "ok": true, "applied": false, "disposition": "delivery-unknown", "recoveryOwned": false }),
                ),
            ),
        ] {
            let _ = rpc.take_calls();
            rpc.set_steer_reply(reply);
            let res_c3: SendTurnResult = call_rpc(
                &rt,
                &ws,
                "sendTurn",
                json!({ "sessionId": sid.0, "id": turn_id, "machineId": "m-enc", "text": "post-send unk", "guide": true }),
            )
            .await;
            assert_eq!(
                res_c3,
                SendTurnResult::Unknown {
                    id: turn_id.into(),
                    reason: Some("steer_outcome_unknown".into())
                }
            );
            assert!(
                !rpc.take_calls()
                    .iter()
                    .any(|c| c.method == "session/dispatch-turn")
            );
            assert_ne!(
                load_session_meta_fields(&ns, &sid)
                    .await
                    .expect("meta")
                    .get("latestUserMsgId")
                    .and_then(Value::as_str),
                Some(turn_id)
            );
            assert!(!read_all_roost_turns(&roost).await.iter().any(|t| {
                t.envelope["lodyHistory"]["businessId"].as_str() == Some(turn_id)
                    && t.envelope["lodyHistory"]["segmentId"]
                        .as_str()
                        .is_some_and(|s| s.starts_with("state:"))
            }));
        }

        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// Test 3: REQ-WRITE-04..07 — `controlTurn(steer)` (`interrupt=true`, Step A/B/C/D,
//         Loro steer, AND Burned 403 -> Native Sealed `supersession` across Client A & B)
// ===========================================================================

#[test]
fn req_write_04_05_06_07_control_turn_steer_interrupt_ownership_and_supersession_retirement() {
    run_async_test(async {
        // --- Part 1: Encrypted workspace REQ-WRITE-04 (`interrupt=true`) + encrypted save rotation ---
        let dir_enc = make_temp_dir("rw04-enc");
        let cloud_enc = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let rpc_enc = Arc::new(RecordingRpcPort::new());
        let ws_enc = WorkspaceId("ws-rw04-enc".into());
        let sid_enc = SessionId("33333333-3333-4333-8333-333333333301".into());

        let (_eng_e, _cli_e, rt_e, _e2ee_e, ns_e) = start_encrypted_runtime(
            &dir_enc,
            Arc::clone(&cloud_enc),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc_enc),
            &ws_enc,
        )
        .await;
        seed_machine(
            &ns_e,
            &ws_enc,
            "m-enc",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-enc",
        )
        .await;
        seed_session_meta(&ns_e, &sid_enc, "m-enc", "roost", "cfg-enc").await;
        let doc_e = session_doc(&ns_e, &sid_enc);
        let _ = doc_e
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["session", "id"], "value": sid_enc.0 },
                    { "op": "set", "path": ["mq"], "value": [
                        { "userTurnId": "q-first", "task": "first queued", "acpSessionConfig": { "prompt": "first queued" } },
                        { "userTurnId": "q-second-normal", "task": "second", "acpSessionConfig": { "prompt": "second" } },
                        {
                            "userTurnId": "q-paused-item", "task": "paused resend", "paused": true,
                            "acpSessionConfig": {
                                "prompt": "paused resend", "_lodyDeliveryKind": "steer",
                                "_lodySteerTarget": "stale", "e2eeIntent": "forged-inner"
                            }
                        }
                    ] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed mq");
        let roost_e = ns_e.roost(session_roost_id(&ws_enc, &sid_enc));
        let _ = seal_roost_turn(
            &roost_e,
            [0x44; 32],
            "message",
            "a-int-active",
            "primary",
            json!({
                "id": "a-int-active", "role": "assistant", "status": "processing", "finished": false,
                "timestamp": "2026-12-18T00:00:01Z", "items": [{ "type": "text", "text": "running" }]
            }),
            Vec::new(),
        )
        .await;
        sync_rooms(
            &ns_e,
            vec![
                RoomKey::meta(),
                RoomKey::flock(machine_flock_id(&ws_enc, "m-enc")),
                RoomKey::doc(session_doc_id(&sid_enc)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws_enc, &sid_enc)),
            ],
        )
        .await;
        let roost_count_before_int = read_all_roost_turns(&roost_e).await.len();

        // 1a. Non-first non-paused -> NotApplied("message_not_first"), zero writes, zero RPC.
        let not_first: ControlTurnResult = call_rpc(
            &rt_e,
            &ws_enc,
            "controlTurn",
            json!({ "sessionId": sid_enc.0, "machineId": "m-enc", "action": "steer", "turnId": "a-int-active", "messageId": "q-second-normal", "interrupt": true }),
        )
        .await;
        assert_eq!(
            not_first,
            ControlTurnResult::NotApplied {
                reason: Some("message_not_first".into())
            }
        );
        assert!(rpc_enc.take_calls().is_empty());

        // 1b. Paused item with [doc] 503 -> NotApplied, zero session/cancel RPCs.
        let doc_e_sub = format!("%3As%3A{}", sid_enc.0);
        cloud_enc
            .set_sticky_fault(SimOp::AppendBatch, &doc_e_sub, Some(SimFault::Retryable))
            .await;
        let int_503: ControlTurnResult = call_rpc(
            &rt_e,
            &ws_enc,
            "controlTurn",
            json!({ "sessionId": sid_enc.0, "machineId": "m-enc", "action": "steer", "turnId": "a-int-active", "messageId": "q-paused-item", "interrupt": true }),
        )
        .await;
        assert!(matches!(int_503, ControlTurnResult::NotApplied { .. }));
        assert!(rpc_enc.take_calls().is_empty());

        // 1c. Lift 503 -> mq[0], single `queue-resend:` prefix (no double prefix!), re-signed outer e2eeIntent,
        //     humanInputReceipts, 0 Roost writes, session/cancel { pauseInbox: false }, no cancelRequest/lastCanceledTurn.
        cloud_enc
            .set_sticky_fault(SimOp::AppendBatch, &doc_e_sub, None)
            .await;
        sync_doc(&ns_e, &sid_enc).await;
        let int_ok: ControlTurnResult = call_rpc(
            &rt_e,
            &ws_enc,
            "controlTurn",
            json!({ "sessionId": sid_enc.0, "machineId": "m-enc", "action": "steer", "turnId": "a-int-active", "messageId": "queue-resend:q-paused-item", "interrupt": true }),
        )
        .await;
        assert_eq!(int_ok, ControlTurnResult::Applied);
        assert_eq!(
            read_all_roost_turns(&roost_e).await.len(),
            roost_count_before_int
        );
        let root_e = read_doc_root(&doc_e).await;
        let mq0 = &root_e["mq"][0];
        assert_eq!(
            mq0["userTurnId"].as_str(),
            Some("queue-resend:q-paused-item")
        );
        assert!(mq0.get("paused").is_none() || mq0["paused"] == json!(false));
        assert!(
            mq0["e2eeIntent"]
                .as_str()
                .is_some_and(|s| !s.is_empty() && s != "forged-inner")
        );
        assert!(mq0["acpSessionConfig"].get("_lodyDeliveryKind").is_none());
        assert!(mq0["acpSessionConfig"].get("e2eeIntent").is_none());
        assert_eq!(mq0["acpSessionConfig"]["cliType"].as_str(), Some("builtin"));
        assert_eq!(
            root_e["humanInputReceipts"]["queue-resend:q-paused-item"]["userId"].as_str(),
            Some("user-1")
        );
        assert!(
            root_e["cancelRequest"]
                .as_object()
                .is_none_or(|m| m.is_empty())
        );
        assert!(
            !load_session_meta_fields(&ns_e, &sid_enc)
                .await
                .expect("meta")
                .contains_key("lastCanceledTurn")
        );
        let cancel_calls = rpc_enc.take_calls();
        let cancel_call = cancel_calls
            .iter()
            .find(|c| c.method == "session/cancel")
            .expect("cancel RPC");
        assert_eq!(cancel_call.params["turnId"].as_str(), Some("a-int-active"));
        assert_eq!(cancel_call.params["pauseInbox"], json!(false));

        // 1d. Real encrypted burned-primary `save` -> supersession + UUID v4 rotation + re-sign (TRAP #9).
        let roost_e_sub = format!("%3Ash%3A{}", sid_enc.0);
        cloud_enc
            .set_sticky_fault(SimOp::AppendBatch, &roost_e_sub, Some(SimFault::Forbidden))
            .await;
        let burn_enc: ManageMessageQueueResult = call_rpc(
            &rt_e,
            &ws_enc,
            "manageMessageQueue",
            json!({ "sessionId": sid_enc.0, "machineId": "m-enc", "userId": "user-1", "action": "send", "itemId": "q-first" }),
        )
        .await;
        assert_eq!(burn_enc.state, ManageMessageQueueResultState::Unknown);
        assert_eq!(scan_supp_table(&roost_e).await.1.len(), 1);
        cloud_enc
            .set_sticky_fault(SimOp::AppendBatch, &roost_e_sub, None)
            .await;
        let save_enc: ManageMessageQueueResult = call_rpc(
            &rt_e,
            &ws_enc,
            "manageMessageQueue",
            json!({ "sessionId": sid_enc.0, "action": "save", "itemId": "q-first", "userId": "user-1", "text": "edited after burn" }),
        )
        .await;
        assert_eq!(save_enc.state, ManageMessageQueueResultState::Ok);
        let root_e_after = read_doc_root(&doc_e).await;
        let edited = root_e_after["mq"]
            .as_array()
            .expect("mq")
            .iter()
            .find(|it| it["task"].as_str() == Some("edited after burn"))
            .expect("saved rotated item");
        let rotated_id = edited["userTurnId"].as_str().expect("rotated uuid");
        assert_ne!(rotated_id, "q-first");
        assert!(edited["e2eeIntent"].as_str().is_some_and(|s| !s.is_empty()));
        assert_eq!(
            root_e_after["humanInputReceipts"][rotated_id]["userId"].as_str(),
            Some("user-1")
        );
        assert!(scan_supp_table(&roost_e).await.1.is_empty());
        drop(std::fs::remove_dir_all(&dir_enc));

        // --- Part 2: Client A + Client B (shared SimStreamsCloud) for REQ-WRITE-05, 06, 07 ---
        let dir_a = make_temp_dir("rw05-07-a");
        let dir_b = make_temp_dir("rw05-07-b");
        let cloud = SimStreamsCloud::new();
        let rpc_a = Arc::new(RecordingRpcPort::new());
        let ws = WorkspaceId("ws-rw05-07".into());
        let sid_roost = SessionId("33333333-3333-4333-8333-333333333310".into());
        let sid_loro = SessionId("33333333-3333-4333-8333-333333333320".into());

        let (_eng_a, cli_a, rt_a, e2ee_a) =
            start_plaintext_runtime(&dir_a, Arc::clone(&cloud), [0x51; 32], Arc::clone(&rpc_a))
                .await;
        e2ee_a.set_plaintext(&ws);
        attach_workspace(&rt_a, &ws).await;
        let ns_a = cli_a.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns_a, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_session_meta(&ns_a, &sid_roost, "m-1", "roost", "cfg-1").await;
        seed_session_meta(&ns_a, &sid_loro, "m-1", "loro", "cfg-1").await;

        let doc_a = session_doc(&ns_a, &sid_roost);
        let _ = doc_a
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["session", "id"], "value": sid_roost.0 },
                    { "op": "set", "path": ["mq"], "value": [
                        { "userTurnId": "q-step-a-403", "task": "step a 403", "acpSessionConfig": { "prompt": "step a 403" } },
                        { "userTurnId": "q-step-b-503", "task": "step b 503", "acpSessionConfig": { "prompt": "step b 503" } },
                        { "userTurnId": "q-step-c-order", "task": "step c order", "acpSessionConfig": { "prompt": "step c order" } },
                        { "userTurnId": "q-burn-remove", "task": "BURN_GHOST_REMOVE", "acpSessionConfig": { "prompt": "BURN_GHOST_REMOVE" } },
                        { "userTurnId": "q-burn-send-paused", "task": "BURN_GHOST_SEND_PAUSED", "paused": true, "acpSessionConfig": { "prompt": "BURN_GHOST_SEND_PAUSED" } },
                        { "userTurnId": "q-burn-steer", "task": "BURN_GHOST_STEER", "acpSessionConfig": { "prompt": "BURN_GHOST_STEER" } }
                    ] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed roost mq");
        let roost_a = ns_a.roost(session_roost_id(&ws, &sid_roost));
        let _ = seal_roost_turn(
            &roost_a,
            [0x66; 32],
            "message",
            "a-roost-active",
            "primary",
            json!({
                "id": "a-roost-active", "role": "assistant", "status": "processing", "finished": false,
                "timestamp": "2026-12-18T00:00:01Z", "items": [{ "type": "text", "text": "active" }]
            }),
            Vec::new(),
        )
        .await;
        let doc_loro = session_doc(&ns_a, &sid_loro);
        let _ = doc_loro
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["session", "id"], "value": sid_loro.0 },
                    { "op": "set", "path": ["history"], "value": [{
                        "id": "a-loro-run", "role": "assistant", "status": "processing", "finished": false,
                        "timestamp": "2026-12-18T00:00:01Z", "items": [{ "type": "text", "text": "running" }]
                    }] },
                    { "op": "set", "path": ["mq"], "value": [
                        { "userTurnId": "q-loro-int", "task": "loro int", "acpSessionConfig": { "prompt": "loro int" } },
                        { "userTurnId": "q-loro-paused", "task": "loro paused", "paused": true, "acpSessionConfig": { "prompt": "loro paused" } },
                        { "userTurnId": "q-loro-recov", "task": "loro recov", "acpSessionConfig": { "prompt": "loro recov" } }
                    ] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed loro doc");
        sync_rooms(
            &ns_a,
            vec![
                RoomKey::meta(),
                RoomKey::flock(machine_flock_id(&ws, "m-1")),
                RoomKey::doc(session_doc_id(&sid_roost)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_roost)),
                RoomKey::doc(session_doc_id(&sid_loro)),
            ],
        )
        .await;

        let roost_sub = format!("%3Ash%3A{}", sid_roost.0);
        let doc_sub = format!("%3As%3A{}", sid_roost.0);

        // 2a. REQ-WRITE-05 Step A: [doc] 403 -> ZERO Roost writes, mq kept, NotApplied.
        let count_before_a = read_all_roost_turns(&roost_a).await.len();
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &doc_sub, Some(SimFault::Forbidden))
            .await;
        let step_a: ControlTurnResult = call_rpc(
            &rt_a,
            &ws,
            "controlTurn",
            json!({ "sessionId": sid_roost.0, "machineId": "m-1", "action": "steer", "turnId": "a-roost-active", "messageId": "q-step-a-403" }),
        )
        .await;
        assert!(matches!(step_a, ControlTurnResult::NotApplied { .. }));
        assert_eq!(read_all_roost_turns(&roost_a).await.len(), count_before_a);
        assert!(rpc_a.take_calls().is_empty());
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &doc_sub, None)
            .await;
        sync_doc(&ns_a, &sid_roost).await;

        // 2b. REQ-WRITE-05 Step B: Roost-only 503 -> immediately CAS-removes mq, keeps UnconfirmedUpload, 0 steer RPCs.
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_sub, Some(SimFault::Retryable))
            .await;
        let step_b: ControlTurnResult = call_rpc(
            &rt_a,
            &ws,
            "controlTurn",
            json!({ "sessionId": sid_roost.0, "machineId": "m-1", "action": "steer", "turnId": "a-roost-active", "messageId": "q-step-b-503" }),
        )
        .await;
        assert!(matches!(step_b, ControlTurnResult::NotApplied { .. }));
        assert!(rpc_a.take_calls().is_empty());
        assert!(
            !read_doc_root(&doc_a).await["mq"]
                .as_array()
                .expect("mq")
                .iter()
                .any(|m| m["userTurnId"].as_str() == Some("q-step-b-503"))
        );
        assert!(
            scan_supp_table(&roost_a)
                .await
                .0
                .iter()
                .any(|r| r["business_id"].as_str() == Some("q-step-b-503"))
        );
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_sub, None)
            .await;
        sync_roost(&ns_a, &ws, &sid_roost).await;

        // 2c. REQ-WRITE-05 Step C -> D ordering: mq MUST be removed BEFORE session/steer fires!
        let doc_for_c = doc_a.clone();
        rpc_a.set_steer_hook(Arc::new(move |_| {
            let d = doc_for_c.clone();
            Box::pin(async move {
                let still_in_mq = read_doc_root(&d).await["mq"]
                    .as_array()
                    .unwrap_or(&Vec::new())
                    .iter()
                    .any(|m| m["userTurnId"].as_str() == Some("q-step-c-order"));
                assert!(
                    !still_in_mq,
                    "Step C MUST CAS-remove mq BEFORE session/steer RPC fires"
                );
                Ok(json!({ "ok": true, "applied": true }))
            })
        }));
        let step_c: ControlTurnResult = call_rpc(
            &rt_a,
            &ws,
            "controlTurn",
            json!({ "sessionId": sid_roost.0, "machineId": "m-1", "action": "steer", "turnId": "a-roost-active", "messageId": "q-step-c-order" }),
        )
        .await;
        assert_eq!(step_c, ControlTurnResult::Applied);
        rpc_a.clear_steer_hook();

        // 2d. REQ-WRITE-07: Burn & retire ALL 3 paths (`remove`, `send` paused TRAP #6, `steer`)!
        // Cycle 1: Burn `q-burn-remove` via Roost-only 403 -> lift -> `remove` retires T_old!
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_sub, Some(SimFault::Forbidden))
            .await;
        let burn_1: ManageMessageQueueResult = call_rpc(
            &rt_a,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid_roost.0, "machineId": "m-1", "userId": "user-1", "action": "send", "itemId": "q-burn-remove" }),
        )
        .await;
        assert_eq!(burn_1.state, ManageMessageQueueResultState::Unknown);
        assert_eq!(scan_supp_table(&roost_a).await.1.len(), 1);
        assert!(
            read_doc_root(&doc_a).await["mq"]
                .as_array()
                .expect("mq")
                .iter()
                .any(|m| m["userTurnId"].as_str() == Some("q-burn-remove"))
        );
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_sub, None)
            .await;
        let rem_res: ManageMessageQueueResult = call_rpc(
            &rt_a,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid_roost.0, "action": "remove", "itemId": "q-burn-remove" }),
        )
        .await;
        assert_eq!(rem_res.state, ManageMessageQueueResultState::Ok);
        assert!(scan_supp_table(&roost_a).await.1.is_empty());

        // Cycle 2: Burn `q-burn-send-paused` (paused=true -> TRAP #6!) -> lift -> `send` retry retires + rotates (TRAP #1)!
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_sub, Some(SimFault::Forbidden))
            .await;
        let burn_2: ManageMessageQueueResult = call_rpc(
            &rt_a,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid_roost.0, "machineId": "m-1", "userId": "user-1", "action": "send", "itemId": "q-burn-send-paused" }),
        )
        .await;
        assert_eq!(burn_2.state, ManageMessageQueueResultState::Unknown);
        let (_, burns_2) = scan_supp_table(&roost_a).await;
        assert_eq!(burns_2.len(), 1);
        assert_eq!(
            burns_2[0]["logical_turn_id"].as_str(),
            Some("q-burn-send-paused")
        );
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_sub, None)
            .await;
        let send_retry: ManageMessageQueueResult = call_rpc(
            &rt_a,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid_roost.0, "machineId": "m-1", "userId": "user-1", "action": "send", "itemId": "q-burn-send-paused" }),
        )
        .await;
        assert_eq!(send_retry.state, ManageMessageQueueResultState::Ok);

        // Cycle 3: Burn `q-burn-steer` -> lift -> `steer` retry retires + rotates (TRAP #1)!
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_sub, Some(SimFault::Forbidden))
            .await;
        let burn_3: ControlTurnResult = call_rpc(
            &rt_a,
            &ws,
            "controlTurn",
            json!({ "sessionId": sid_roost.0, "machineId": "m-1", "action": "steer", "turnId": "a-roost-active", "messageId": "q-burn-steer" }),
        )
        .await;
        assert!(matches!(burn_3, ControlTurnResult::NotApplied { .. }));
        assert_eq!(scan_supp_table(&roost_a).await.1.len(), 1);
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_sub, None)
            .await;
        rpc_a.set_steer_reply(Ok(json!({ "ok": true, "applied": true })));
        let steer_retry: ControlTurnResult = call_rpc(
            &rt_a,
            &ws,
            "controlTurn",
            json!({ "sessionId": sid_roost.0, "machineId": "m-1", "action": "steer", "turnId": "a-roost-active", "messageId": "q-burn-steer" }),
        )
        .await;
        assert_eq!(steer_retry, ControlTurnResult::Applied);

        // Verify 3 canonical `supersession` turns (TRAP #1 envelope + parents + NO e2eeIntent + TRAP #2 NOT in supp)!
        let (supp_after, burns_after) = scan_supp_table(&roost_a).await;
        assert!(burns_after.is_empty());
        let all_turns_a = read_all_roost_turns(&roost_a).await;
        let sup_turns: Vec<&InspectableRoostTurn> = all_turns_a
            .iter()
            .filter(|t| t.envelope["lodyHistory"]["kind"].as_str() == Some("supersession"))
            .collect();
        assert_eq!(sup_turns.len(), 3);
        for sup in &sup_turns {
            assert_eq!(sup.envelope["lodyHistory"]["version"].as_str(), Some("1"));
            assert_eq!(
                sup.envelope["lodyHistory"]["segmentId"].as_str(),
                Some("supersession")
            );
            assert!(
                sup.envelope["lodyHistory"]["businessId"]
                    .as_str()
                    .is_some_and(|b| b.starts_with("retire:"))
            );
            assert!(sup.envelope.get("e2eeIntent").is_none());
            let target_phys = sup.envelope["content"]["supersedes"][0]
                .as_str()
                .expect("supersedes[0]");
            let parents = sup.header["parents"].as_array().expect("sup parents");
            assert_eq!(parents.len(), 1);
            assert_eq!(parents[0]["id"].as_str(), Some(target_phys));
            let sup_phys = sup.header["turn_id"]
                .as_str()
                .expect("sup turn_id")
                .to_ascii_lowercase();
            assert!(
                !supp_after
                    .iter()
                    .any(|r| r["physical_turn_id"].as_str() == Some(sup_phys.as_str()))
            );
        }

        // Client A & independent Client B BOTH see 0 burned `BURN_GHOST_REMOVE` and exactly 1 live rotated retry each!
        sync_rooms(
            &ns_a,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_roost)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_roost)),
            ],
        )
        .await;
        let (_eng_b, _cli_b, rt_b, e2ee_b) = start_plaintext_runtime(
            &dir_b,
            Arc::clone(&cloud),
            [0x52; 32],
            Arc::new(RecordingRpcPort::new()),
        )
        .await;
        e2ee_b.set_plaintext(&ws);
        attach_workspace(&rt_b, &ws).await;
        let snap_a = open_and_read_projected_session(&rt_a, &ws, &sid_roost).await;
        let snap_b = open_and_read_projected_session(&rt_b, &ws, &sid_roost).await;
        for (label, snap) in [("Client A", &snap_a), ("Client B", &snap_b)] {
            assert!(
                !snap.to_string().contains("BURN_GHOST_REMOVE"),
                "{label}: removed burned turn must be hidden"
            );
            let entries = snap["entries"].as_array().expect("entries");
            assert_eq!(
                entries
                    .iter()
                    .filter(|m| m.to_string().contains("BURN_GHOST_SEND_PAUSED"))
                    .count(),
                1,
                "{label}"
            );
            assert_eq!(
                entries
                    .iter()
                    .filter(|m| m.to_string().contains("BURN_GHOST_STEER"))
                    .count(),
                1,
                "{label}"
            );
        }

        // 2e. REQ-WRITE-04 (Loro interrupt=true) & REQ-WRITE-06 (Loro steer paused + recoveryOwned).
        let _ = rpc_a.take_calls();
        let loro_int: ControlTurnResult = call_rpc(
            &rt_a,
            &ws,
            "controlTurn",
            json!({ "sessionId": sid_loro.0, "machineId": "m-1", "action": "steer", "turnId": "a-loro-run", "messageId": "q-loro-int", "interrupt": true }),
        )
        .await;
        assert_eq!(loro_int, ControlTurnResult::Applied);
        assert!(
            rpc_a
                .take_calls()
                .iter()
                .any(|c| c.method == "session/cancel" && c.params["pauseInbox"] == json!(false))
        );
        assert!(
            read_doc_root(&doc_loro).await["mq"]
                .as_array()
                .expect("mq")
                .iter()
                .any(|m| m["userTurnId"].as_str() == Some("q-loro-int"))
        );

        rpc_a.set_steer_reply(Ok(json!({ "ok": true, "applied": true })));
        let loro_paused: ControlTurnResult = call_rpc(
            &rt_a,
            &ws,
            "controlTurn",
            json!({ "sessionId": sid_loro.0, "machineId": "m-1", "action": "steer", "turnId": "a-loro-run", "messageId": "q-loro-paused" }),
        )
        .await;
        assert_eq!(loro_paused, ControlTurnResult::Applied);
        let root_l2 = read_doc_root(&doc_loro).await;
        assert!(
            !root_l2["mq"]
                .as_array()
                .expect("mq")
                .iter()
                .any(|m| m["userTurnId"].as_str() == Some("q-loro-paused"))
        );
        assert!(
            root_l2["history"]
                .as_array()
                .expect("history")
                .iter()
                .any(|h| h["id"].as_str() == Some("queue-resend:q-loro-paused"))
        );

        rpc_a.set_steer_reply(Ok(json!({ "ok": true, "applied": false, "disposition": "no-active-turn", "recoveryOwned": true })));
        let loro_recov: ControlTurnResult = call_rpc(
            &rt_a,
            &ws,
            "controlTurn",
            json!({ "sessionId": sid_loro.0, "machineId": "m-1", "action": "steer", "turnId": "a-loro-run", "messageId": "q-loro-recov" }),
        )
        .await;
        assert!(matches!(loro_recov, ControlTurnResult::NotApplied { .. }));
        let root_l3 = read_doc_root(&doc_loro).await;
        assert!(
            root_l3["history"]
                .as_array()
                .expect("history")
                .iter()
                .any(|h| h["id"].as_str() == Some("q-loro-recov"))
        );
        assert!(
            !root_l3["mq"]
                .as_array()
                .expect("mq")
                .iter()
                .any(|m| m["userTurnId"].as_str() == Some("q-loro-recov"))
        );

        drop(std::fs::remove_dir_all(&dir_a));
        drop(std::fs::remove_dir_all(&dir_b));
    });
}

// ===========================================================================
// Test 4: REQ-WRITE-08..11 — Direct & Queued `sendTurn`, `manageMessageQueue` Full
//         Contract (roles/memory/kept:{i}/caps/503), and `createSession`/`createTab`
// ===========================================================================

#[test]
fn req_write_08_09_10_11_direct_queued_mq_save_and_create_session_contracts() {
    run_async_test(async {
        let dir = make_temp_dir("rw08-11-enc");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let rpc = Arc::new(RecordingRpcPort::new());
        let ws = WorkspaceId("ws-rw08-11".into());
        let sid_roost = SessionId("44444444-4444-4444-8444-444444444401".into());
        let sid_loro = SessionId("44444444-4444-4444-8444-444444444402".into());

        let (_eng, _cli, rt, _e2ee, ns) = start_encrypted_runtime(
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
            "cfg-enc",
        )
        .await;
        seed_machine(
            &ns,
            &ws,
            "m-loro-only",
            json!({ "sessionHistory": 5 }),
            "cfg-loro",
        )
        .await;
        seed_session_meta(&ns, &sid_roost, "m-enc", "roost", "cfg-enc").await;
        seed_session_meta(&ns, &sid_loro, "m-loro-only", "loro", "cfg-loro").await;

        ns.flock(workspace_flock_id(&ws))
            .batch(
                vec![
                    FlockOp::Put {
                        key: flock_key(&["agentRole", "role-v1"]),
                        value: wire_val(&json!({
                            "v": 1, "id": "role-v1", "name": "Reviewer V1", "revision": 3,
                            "visibility": "workspace", "ownerUserId": "user-1",
                            "machineId": "m-enc", "agentConfigId": "cfg-enc",
                            "runConfig": { "memory": { "providerId": "mem-p1", "memoryId": "mem-1" } }
                        })),
                    },
                    FlockOp::Put {
                        key: flock_key(&["agentRole", "role-v2"]),
                        value: wire_val(&json!({
                            "v": 2, "id": "role-v2", "name": "Builder V2", "emoji": "🚀", "revision": 7,
                            "visibility": "workspace", "ownerUserId": "user-1",
                            "targets": [
                                { "machineId": "m-other", "agentConfigId": "cfg-other" },
                                { "machineId": "m-enc", "agentConfigId": "cfg-enc" }
                            ]
                        })),
                    },
                    FlockOp::Put {
                        key: flock_key(&["agentRole", "role-wrong-target"]),
                        value: wire_val(&json!({
                            "v": 1, "id": "role-wrong-target", "name": "Wrong", "revision": 1,
                            "visibility": "workspace", "ownerUserId": "user-1",
                            "machineId": "m-loro-only", "agentConfigId": "cfg-loro"
                        })),
                    },
                    FlockOp::Put {
                        key: flock_key(&["agentRole", "role-private-other"]),
                        value: wire_val(&json!({
                            "v": 1, "id": "role-private-other", "name": "Secret", "revision": 1,
                            "visibility": "private", "ownerUserId": "someone-else",
                            "machineId": "m-enc", "agentConfigId": "cfg-enc"
                        })),
                    },
                ],
                None,
            )
            .await
            .expect("seed roles");

        let doc_r = session_doc(&ns, &sid_roost);
        let _ = doc_r
            .apply_patch(
                wire_patch(
                    json!([{ "op": "set", "path": ["session", "id"], "value": sid_roost.0 }]),
                )
                .0,
                None,
            )
            .await
            .expect("seed roost doc");
        let _ = session_doc(&ns, &sid_loro)
            .apply_patch(
                wire_patch(
                    json!([{ "op": "set", "path": ["session", "id"], "value": sid_loro.0 }]),
                )
                .0,
                None,
            )
            .await
            .expect("seed loro doc");
        sync_rooms(
            &ns,
            vec![
                RoomKey::meta(),
                RoomKey::flock(workspace_flock_id(&ws)),
                RoomKey::flock(machine_flock_id(&ws, "m-enc")),
                RoomKey::flock(machine_flock_id(&ws, "m-loro-only")),
                RoomKey::doc(session_doc_id(&sid_roost)),
                RoomKey::doc(session_doc_id(&sid_loro)),
            ],
        )
        .await;

        let roost_r = ns.roost(session_roost_id(&ws, &sid_roost));
        let roost_r_sub = format!("%3Ash%3A{}", sid_roost.0);
        let doc_r_sub = format!("%3As%3A{}", sid_roost.0);

        // --- REQ-WRITE-08: Direct Roost sendTurn 403 & 503 (TRAP #4) -> Unknown, healthy -> Accepted ---
        let _ = rpc.take_calls();
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_r_sub, Some(SimFault::Forbidden))
            .await;
        let dir_403: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid_roost.0, "id": "u-dir-403", "machineId": "m-enc", "text": "direct 403" }),
        )
        .await;
        assert!(matches!(&dir_403, SendTurnResult::Unknown { id, .. } if id == "u-dir-403"));
        assert!(rpc.take_calls().is_empty());
        assert!(
            scan_supp_table(&roost_r)
                .await
                .0
                .iter()
                .any(|r| r["business_id"].as_str() == Some("u-dir-403")
                    && r["last_error_403"] == json!(true))
        );
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_r_sub, None)
            .await;
        sync_roost(&ns, &ws, &sid_roost).await;

        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_r_sub, Some(SimFault::Retryable))
            .await;
        let dir_503: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid_roost.0, "id": "u-dir-503", "machineId": "m-enc", "text": "direct 503" }),
        )
        .await;
        assert!(matches!(&dir_503, SendTurnResult::Unknown { id, .. } if id == "u-dir-503"));
        assert!(rpc.take_calls().is_empty());
        assert!(
            !load_session_meta_fields(&ns, &sid_roost)
                .await
                .expect("meta")
                .contains_key("latestUserMsgId")
        );

        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_r_sub, None)
            .await;
        let dir_ok: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid_roost.0, "id": "u-dir-ok", "machineId": "m-enc", "text": "direct ok" }),
        )
        .await;
        assert!(matches!(&dir_ok, SendTurnResult::Accepted { id, .. } if id == "u-dir-ok"));
        assert!(
            rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/dispatch-turn")
        );
        assert!(scan_supp_table(&roost_r).await.0.is_empty());

        // --- REQ-WRITE-09: Queued sendTurn normalized + outer e2eeIntent + humanInputReceipts + [doc] 503 ---
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &doc_r_sub, Some(SimFault::Retryable))
            .await;
        let q_503: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid_roost.0, "id": "u-q-503", "machineId": "m-enc", "text": "q 503", "queue": true }),
        )
        .await;
        assert!(matches!(&q_503, SendTurnResult::Unknown { id, .. } if id == "u-q-503"));
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &doc_r_sub, None)
            .await;
        sync_doc(&ns, &sid_roost).await;

        let q_ok: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_roost.0, "id": "u-q-ok", "machineId": "m-enc", "text": "queued ok", "queue": true,
                "attachmentBlocks": [
                    { "type": "image", "imageId": "img-q-0", "mimeType": "image/png", "sizeBytes": 128 },
                    {
                        "type": "file", "fileId": "file-q-1", "fileName": "a.txt", "mimeType": "text/plain",
                        "sizeBytes": 64, "sha256": "abc", "textPreview": true, "transport": "r2", "uploadedAt": 1_700_000_000
                    }
                ]
            }),
        )
        .await;
        assert_eq!(
            q_ok,
            SendTurnResult::Queued {
                id: "u-q-ok".into()
            }
        );
        let root_q = read_doc_root(&doc_r).await;
        let q_item = root_q["mq"]
            .as_array()
            .expect("mq")
            .iter()
            .find(|m| m["userTurnId"].as_str() == Some("u-q-ok"))
            .expect("u-q-ok");
        assert_eq!(
            q_item["acpSessionConfig"]["cliType"].as_str(),
            Some("builtin")
        );
        assert_eq!(
            q_item["acpSessionConfig"]["agentType"].as_str(),
            Some("claude-code")
        );
        assert!(q_item["e2eeIntent"].as_str().is_some_and(|s| !s.is_empty()));
        assert_eq!(
            root_q["humanInputReceipts"]["u-q-ok"]["userId"].as_str(),
            Some("user-1")
        );

        // --- REQ-WRITE-10: manageMessageQueue(save/lock/unlock/send) ---
        let _ = doc_r
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["mq", 1, "isEditing"], "value": true },
                    { "op": "set", "path": ["mq", 1, "editingStartedAt"], "value": 12345 },
                    { "op": "set", "path": ["mq", 1, "derivedFrom"], "value": "old-turn" }
                ]))
                .0,
                None,
            )
            .await
            .expect("mark editing/derivedFrom");

        let save_v1: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({
                "sessionId": sid_roost.0, "action": "save", "itemId": "u-q-ok", "userId": "user-1",
                "text": "saved v1", "retainedIds": ["original:0", "kept:1"], "agentRoleId": "role-v1"
            }),
        )
        .await;
        assert_eq!(save_v1.state, ManageMessageQueueResultState::Ok);
        let root_v1 = read_doc_root(&doc_r).await;
        let saved_v1 = root_v1["mq"]
            .as_array()
            .expect("mq")
            .iter()
            .find(|m| m["userTurnId"].as_str() == Some("u-q-ok"))
            .expect("saved v1");
        assert_eq!(
            saved_v1["acpSessionConfig"]["agentRoleId"].as_str(),
            Some("role-v1")
        );
        assert_eq!(saved_v1["acpSessionConfig"]["agentRoleRevision"], json!(3));
        assert_eq!(
            saved_v1["acpSessionConfig"]["agentRoleSnapshot"]["emoji"].as_str(),
            Some("🪼")
        );
        assert!(saved_v1["acpSessionConfig"]["memory"].is_object());
        assert_eq!(
            saved_v1["acpSessionConfig"]["inputBlocks"]
                .as_array()
                .expect("inputBlocks")
                .iter()
                .filter(|b| b["type"].as_str() != Some("text"))
                .count(),
            2
        );
        assert_eq!(saved_v1["isEditing"], json!(false));
        assert!(saved_v1.get("editingStartedAt").is_none());
        assert!(saved_v1.get("derivedFrom").is_none());

        let save_v2: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid_roost.0, "action": "save", "itemId": "u-q-ok", "userId": "user-1", "text": "saved v2", "agentRoleId": "role-v2" }),
        )
        .await;
        assert_eq!(save_v2.state, ManageMessageQueueResultState::Ok);
        assert_eq!(
            read_doc_root(&doc_r).await["mq"]
                .as_array()
                .expect("mq")
                .iter()
                .find(|m| m["userTurnId"].as_str() == Some("u-q-ok"))
                .expect("v2")["acpSessionConfig"]["agentRoleSnapshot"]["emoji"]
                .as_str(),
            Some("🚀")
        );

        let save_clr: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid_roost.0, "action": "save", "itemId": "u-q-ok", "userId": "user-1", "text": "cleared", "agentRoleId": { "value": null } }),
        )
        .await;
        assert_eq!(save_clr.state, ManageMessageQueueResultState::Ok);
        let root_clr = read_doc_root(&doc_r).await;
        let saved_clr = root_clr["mq"]
            .as_array()
            .expect("mq")
            .iter()
            .find(|m| m["userTurnId"].as_str() == Some("u-q-ok"))
            .expect("clr");
        assert!(
            saved_clr["acpSessionConfig"]
                .get("agentRoleId")
                .is_none_or(Value::is_null)
        );
        assert!(
            saved_clr["acpSessionConfig"]
                .get("agentRoleRevision")
                .is_none()
        );
        assert!(
            saved_clr["acpSessionConfig"]
                .get("agentRoleSnapshot")
                .is_none()
        );
        assert!(saved_clr["acpSessionConfig"].get("memory").is_none());

        for bad_role in ["role-missing", "role-wrong-target", "role-private-other"] {
            let rej: ManageMessageQueueResult = call_rpc(
                &rt,
                &ws,
                "manageMessageQueue",
                json!({ "sessionId": sid_roost.0, "action": "save", "itemId": "u-q-ok", "userId": "user-1", "text": "bad", "agentRoleId": bad_role }),
            )
            .await;
            assert_eq!(rej.state, ManageMessageQueueResultState::Rejected);
            assert_eq!(rej.reason.as_deref(), Some("role_unavailable"));
        }

        let nine_images: Vec<Value> = (0..9)
            .map(|i| json!({ "type": "image", "imageId": format!("cap-img-{i}"), "mimeType": "image/png", "sizeBytes": 128 }))
            .collect();
        let cap_rej: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid_roost.0, "action": "save", "itemId": "u-q-ok", "userId": "user-1", "text": "9 imgs", "attachmentBlocks": nine_images }),
        )
        .await;
        assert_eq!(cap_rej.state, ManageMessageQueueResultState::Rejected);

        cloud
            .set_sticky_fault(SimOp::AppendBatch, &doc_r_sub, Some(SimFault::Retryable))
            .await;
        let lock_503: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid_roost.0, "action": "lock", "itemId": "u-q-ok" }),
        )
        .await;
        assert_eq!(lock_503.state, ManageMessageQueueResultState::Unknown);
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &doc_r_sub, None)
            .await;
        sync_doc(&ns, &sid_roost).await;
        let unlock_ok: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid_roost.0, "action": "unlock", "itemId": "u-q-ok" }),
        )
        .await;
        assert_eq!(unlock_ok.state, ManageMessageQueueResultState::Ok);

        // TRAP #7: manageMessageQueue(send) Step B Roost 503 -> immediately CAS-removes mq + Unknown!
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_r_sub, Some(SimFault::Retryable))
            .await;
        let send_b503: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid_roost.0, "machineId": "m-enc", "userId": "user-1", "action": "send", "itemId": "u-q-ok" }),
        )
        .await;
        assert_eq!(send_b503.state, ManageMessageQueueResultState::Unknown);
        assert!(
            !read_doc_root(&doc_r).await["mq"]
                .as_array()
                .expect("mq")
                .iter()
                .any(|m| m["userTurnId"].as_str() == Some("u-q-ok"))
        );
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &roost_r_sub, None)
            .await;

        // --- REQ-WRITE-11: createSession & createTab ---
        let sid_fb = SessionId("44444444-4444-4444-8444-444444444410".into());
        let create_fb: CreateSessionResult = call_rpc(
            &rt,
            &ws,
            "createSession",
            json!({
                "sessionId": sid_fb.0, "machineId": "m-loro-only", "agentConfigId": "cfg-loro",
                "preferRoost": true, "prompt": "fallback", "turnId": "t-fb-1"
            }),
        )
        .await;
        assert!(
            matches!(&create_fb, CreateSessionResult::Created { session } if session.id == sid_fb.0)
        );
        assert_eq!(
            load_session_meta_fields(&ns, &sid_fb)
                .await
                .expect("fb meta")
                .get("historyBackend")
                .and_then(Value::as_str),
            Some("loro")
        );
        assert_eq!(read_doc_root(&session_doc(&ns, &sid_fb)).await["humanInputReceipts"]["t-fb-1"]["userId"].as_str(), Some("user-1"));

        // TRAP #5: Roost createSession initial_turn_id under Roost 403 & 503 -> Unknown { session: Some(..) }!
        for (idx, fault) in [SimFault::Forbidden, SimFault::Retryable]
            .into_iter()
            .enumerate()
        {
            let sid_init = SessionId(format!("44444444-4444-4444-8444-44444444442{idx}"));
            let sub = format!("%3Ash%3A{}", sid_init.0);
            let _ = rpc.take_calls();
            cloud
                .set_sticky_fault(SimOp::AppendBatch, &sub, Some(fault))
                .await;
            let res_init: CreateSessionResult = call_rpc(
                &rt,
                &ws,
                "createSession",
                json!({
                    "sessionId": sid_init.0, "machineId": "m-enc", "agentConfigId": "cfg-enc",
                    "preferRoost": true, "prompt": "initial fault", "turnId": format!("t-init-{idx}")
                }),
            )
            .await;
            assert!(
                matches!(&res_init, CreateSessionResult::Unknown { session: Some(s) } if s.id == sid_init.0)
            );
            assert!(rpc.take_calls().is_empty());
            assert!(load_session_meta_fields(&ns, &sid_init).await.is_none());
            let (supp_init, _) = scan_supp_table(&ns.roost(session_roost_id(&ws, &sid_init))).await;
            assert_eq!(supp_init.len(), 1);
            if matches!(fault, SimFault::Forbidden) {
                assert_eq!(supp_init[0]["last_error_403"], json!(true));
            }
            cloud.set_sticky_fault(SimOp::AppendBatch, &sub, None).await;
            sync_roost(&ns, &ws, &sid_init).await;
        }

        // Loro createTab with initial_turn_id: [doc] 503 -> Unknown { session: Some(..) }, healthy -> Created!
        let sid_tab_503 = SessionId("44444444-4444-4444-8444-444444444431".into());
        let tab_doc_sub = format!("%3As%3A{}", sid_tab_503.0);
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &tab_doc_sub, Some(SimFault::Retryable))
            .await;
        let tab_503: CreateSessionResult = call_rpc(
            &rt,
            &ws,
            "createTab",
            json!({ "sessionId": sid_tab_503.0, "parentSessionId": sid_loro.0, "title": "Tab 503", "prompt": "p", "turnId": "t-tab-503" }),
        )
        .await;
        assert!(
            matches!(&tab_503, CreateSessionResult::Unknown { session: Some(s) } if s.id == sid_tab_503.0)
        );
        cloud
            .set_sticky_fault(SimOp::AppendBatch, &tab_doc_sub, None)
            .await;

        let sid_tab_ok = SessionId("44444444-4444-4444-8444-444444444432".into());
        let tab_ok: CreateSessionResult = call_rpc(
            &rt,
            &ws,
            "createTab",
            json!({ "sessionId": sid_tab_ok.0, "parentSessionId": sid_loro.0, "title": "Tab OK", "prompt": "p", "turnId": "t-tab-ok" }),
        )
        .await;
        assert!(
            matches!(&tab_ok, CreateSessionResult::Created { session } if session.id == sid_tab_ok.0)
        );
        assert_eq!(read_doc_root(&session_doc(&ns, &sid_tab_ok)).await["humanInputReceipts"]["t-tab-ok"]["userId"].as_str(), Some("user-1"));

        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// Test 12: `#626` P1-1 — Unproven `sendTurn(id)` replay of `pending_apply`
// MUST fail closed on active target assistant, canceled target assistant,
// `steerTurnStatuses[id] == "pending_apply"`, or unlinked active assistant
// across BOTH Roost and Loro with zero writes and zero RPCs.
// ===========================================================================

#[test]
fn pr3b_r7_unproven_pending_apply_replay_blocks_active_and_canceled_target_roost_and_loro() {
    run_async_test(async {
        let dir = make_temp_dir("pr3b-r7-unproven-pa-replay");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let rpc = Arc::new(RecordingRpcPort::new());
        let ws = WorkspaceId("ws-pr3b-r7-pa".into());
        let sid_roost = SessionId("44444444-4444-4444-8444-444444444701".into());
        let sid_roost_unlinked = SessionId("44444444-4444-4444-8444-444444444702".into());
        let sid_loro = SessionId("44444444-4444-4444-8444-444444444703".into());
        let sid_loro_unlinked = SessionId("44444444-4444-4444-8444-444444444704".into());

        let ctx = start_encrypted_runtime_with_store(
            &dir,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::clone(&rpc),
            &ws,
            "user-1",
            0x71,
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

        // --- (1) Roost linked `pending_apply` targeting active assistant `a1` ---
        seed_session_meta(&ctx.ns, &sid_roost, "m-1", "roost", "cfg-1").await;
        let doc_r = session_doc(&ctx.ns, &sid_roost);
        let _ = doc_r
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["history"], "value": [] },
                    { "op": "set", "path": ["mq"], "value": [] },
                    { "op": "set", "path": ["lodySteerLinks"], "value": { "u_pa": { "targetId": "a1" } } }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed roost steer link doc");
        let roost_r = ctx.ns.roost(session_roost_id(&ws, &sid_roost));
        let (a_tid, _a_hash, a_owner) = seal_roost_turn(
            &roost_r,
            [0x72u8; 32],
            "message",
            "a1",
            "primary",
            json!({
                "id": "a1",
                "role": "assistant",
                "finished": false,
                "content": "working...",
                "timestamp": "2026-12-20T00:00:01.000Z"
            }),
            vec![],
        )
        .await;
        let _ = seal_roost_turn(
            &roost_r,
            [0x71u8; 32],
            "message",
            "u_pa",
            "primary",
            json!({
                "id": "u_pa",
                "role": "user",
                "status": "pending_apply",
                "content": "steer msg",
                "timestamp": "2026-12-20T00:00:02.000Z"
            }),
            vec![],
        )
        .await;
        sync_rooms(
            &ctx.ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_roost)),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_roost)),
            ],
        )
        .await;

        let turns_before = read_all_roost_turns(&roost_r).await.len();
        let doc_before = read_doc_root(&doc_r).await;
        let _ = rpc.take_calls();
        let res_r_active: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_roost.0,
                "machineId": "m-1",
                "id": "u_pa",
                "text": "steer msg",
                "guide": false
            }),
        )
        .await;
        assert!(
            matches!(
                res_r_active,
                SendTurnResult::Unknown { ref id, ref reason }
                    if id == "u_pa" && reason.as_deref() == Some("steer_outcome_unknown")
            ),
            "Roost unproven replay while target assistant `a1` is active MUST fail closed Unknown, got {res_r_active:?}"
        );
        assert_eq!(read_all_roost_turns(&roost_r).await.len(), turns_before);
        assert_eq!(read_doc_root(&doc_r).await, doc_before);
        assert!(
            load_session_meta_fields(&ctx.ns, &sid_roost)
                .await
                .and_then(|m| m.get("latestUserMsgId").cloned())
                .is_none()
        );
        assert!(rpc.take_calls().is_empty());

        // Mark `a1` finished, but `:meta.steerTurnStatuses["u_pa"] == "pending_apply"` -> still blocked!
        seal_roost_turn_status(
            &roost_r,
            [0x72u8; 32],
            &a_owner,
            "a1",
            &a_tid,
            "completed",
            Some(true),
        )
        .await;
        ctx.ns
            .meta()
            .batch(
                vec![set_doc_meta_field(
                    session_doc_id(&sid_roost),
                    "steerTurnStatuses",
                    wire_val(&json!({ "u_pa": "pending_apply" })),
                )],
                None,
            )
            .await
            .expect("seed steerTurnStatuses pending_apply");
        sync_rooms(
            &ctx.ns,
            vec![
                RoomKey::meta(),
                RoomKey::new(RoomKind::RoostStream, session_roost_id(&ws, &sid_roost)),
            ],
        )
        .await;
        let turns_before_st = read_all_roost_turns(&roost_r).await.len();
        let res_r_status: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_roost.0,
                "machineId": "m-1",
                "id": "u_pa",
                "text": "steer msg",
                "guide": false
            }),
        )
        .await;
        assert!(
            matches!(
                res_r_status,
                SendTurnResult::Unknown { ref id, ref reason }
                    if id == "u_pa" && reason.as_deref() == Some("steer_outcome_unknown")
            ),
            "Roost unproven replay with steerTurnStatuses=pending_apply MUST fail closed, got {res_r_status:?}"
        );
        assert_eq!(read_all_roost_turns(&roost_r).await.len(), turns_before_st);
        assert_eq!(read_doc_root(&doc_r).await, doc_before);
        assert!(rpc.take_calls().is_empty());

        // Clear `steerTurnStatuses` and set `lastCanceledTurn == "a1"` -> fail closed `canceled`!
        ctx.ns
            .meta()
            .batch(
                vec![
                    set_doc_meta_field(
                        session_doc_id(&sid_roost),
                        "steerTurnStatuses",
                        wire_val(&json!({})),
                    ),
                    set_doc_meta_field(
                        session_doc_id(&sid_roost),
                        "lastCanceledTurn",
                        wire_val(&json!("a1")),
                    ),
                ],
                None,
            )
            .await
            .expect("seed lastCanceledTurn");
        sync_rooms(&ctx.ns, vec![RoomKey::meta()]).await;
        let res_r_canceled: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_roost.0,
                "machineId": "m-1",
                "id": "u_pa",
                "text": "steer msg",
                "guide": false
            }),
        )
        .await;
        assert!(
            matches!(
                res_r_canceled,
                SendTurnResult::Unknown { ref id, ref reason }
                    if id == "u_pa" && reason.as_deref() == Some("canceled")
            ),
            "Roost unproven replay with lastCanceledTurn==targetId MUST return Unknown(canceled), got {res_r_canceled:?}"
        );
        assert_eq!(read_all_roost_turns(&roost_r).await.len(), turns_before_st);
        assert_eq!(read_doc_root(&doc_r).await, doc_before);
        assert!(rpc.take_calls().is_empty());

        // --- (2) Roost unlinked `pending_apply` with active assistant -> fail closed Unknown ---
        seed_session_meta(&ctx.ns, &sid_roost_unlinked, "m-1", "roost", "cfg-1").await;
        let _ = seed_session_doc_mq(&ctx.ns, &sid_roost_unlinked, false, json!([])).await;
        let roost_u = ctx.ns.roost(session_roost_id(&ws, &sid_roost_unlinked));
        let _ = seal_roost_turn(
            &roost_u,
            [0x72u8; 32],
            "message",
            "a_run",
            "primary",
            json!({
                "id": "a_run",
                "role": "assistant",
                "finished": false,
                "content": "still running",
                "timestamp": "2026-12-20T00:00:01.000Z"
            }),
            vec![],
        )
        .await;
        let _ = seal_roost_turn(
            &roost_u,
            [0x71u8; 32],
            "message",
            "u_unlinked",
            "primary",
            json!({
                "id": "u_unlinked",
                "role": "user",
                "status": "pending_apply",
                "content": "unlinked steer",
                "timestamp": "2026-12-20T00:00:02.000Z"
            }),
            vec![],
        )
        .await;
        sync_rooms(
            &ctx.ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_roost_unlinked)),
                RoomKey::new(
                    RoomKind::RoostStream,
                    session_roost_id(&ws, &sid_roost_unlinked),
                ),
            ],
        )
        .await;
        let turns_u_before = read_all_roost_turns(&roost_u).await.len();
        let res_r_unlinked: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_roost_unlinked.0,
                "machineId": "m-1",
                "id": "u_unlinked",
                "text": "unlinked steer",
                "guide": false
            }),
        )
        .await;
        assert!(
            matches!(
                res_r_unlinked,
                SendTurnResult::Unknown { ref id, ref reason }
                    if id == "u_unlinked" && reason.as_deref() == Some("steer_outcome_unknown")
            ),
            "Roost unlinked pending_apply with active assistant MUST fail closed, got {res_r_unlinked:?}"
        );
        assert_eq!(read_all_roost_turns(&roost_u).await.len(), turns_u_before);
        assert!(rpc.take_calls().is_empty());

        // --- (3) Loro linked `pending_apply` (active target, steerTurnStatuses=pending_apply, lastCanceledTurn) ---
        seed_session_meta(&ctx.ns, &sid_loro, "m-1", "loro", "cfg-1").await;
        let doc_l = session_doc(&ctx.ns, &sid_loro);
        let _ = doc_l
            .apply_patch(
                wire_patch(json!([
                    {
                        "op": "set",
                        "path": ["history"],
                        "value": [
                            { "id": "a1", "role": "assistant", "finished": false, "content": "working" },
                            { "id": "u_pa", "role": "user", "status": "pending_apply", "content": "steer msg" }
                        ]
                    },
                    { "op": "set", "path": ["mq"], "value": [] },
                    { "op": "set", "path": ["lodySteerLinks"], "value": { "u_pa": { "targetId": "a1" } } }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed loro active steer doc");
        sync_rooms(
            &ctx.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_loro))],
        )
        .await;
        let loro_before = read_doc_root(&doc_l).await;
        let res_l_active: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_loro.0,
                "machineId": "m-1",
                "id": "u_pa",
                "text": "steer msg",
                "guide": false
            }),
        )
        .await;
        assert!(
            matches!(
                res_l_active,
                SendTurnResult::Unknown { ref id, ref reason }
                    if id == "u_pa" && reason.as_deref() == Some("steer_outcome_unknown")
            ),
            "Loro unproven replay while target assistant `a1` is active MUST fail closed Unknown, got {res_l_active:?}"
        );
        assert_eq!(read_doc_root(&doc_l).await, loro_before);
        assert!(rpc.take_calls().is_empty());

        // Mark `a1` finished in Loro + set `steerTurnStatuses["u_pa"] == "pending_apply"` -> blocked!
        let _ = doc_l
            .apply_patch(
                wire_patch(
                    json!([{ "op": "set", "path": ["history", 0, "finished"], "value": true }]),
                )
                .0,
                None,
            )
            .await
            .expect("finish loro a1");
        ctx.ns
            .meta()
            .batch(
                vec![set_doc_meta_field(
                    session_doc_id(&sid_loro),
                    "steerTurnStatuses",
                    wire_val(&json!({ "u_pa": "pending_apply" })),
                )],
                None,
            )
            .await
            .expect("seed loro steerTurnStatuses pending_apply");
        sync_rooms(
            &ctx.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_loro))],
        )
        .await;
        let loro_after_finish = read_doc_root(&doc_l).await;
        let res_l_status: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_loro.0,
                "machineId": "m-1",
                "id": "u_pa",
                "text": "steer msg",
                "guide": false
            }),
        )
        .await;
        assert!(
            matches!(
                res_l_status,
                SendTurnResult::Unknown { ref id, ref reason }
                    if id == "u_pa" && reason.as_deref() == Some("steer_outcome_unknown")
            ),
            "Loro unproven replay with steerTurnStatuses=pending_apply MUST fail closed, got {res_l_status:?}"
        );
        assert_eq!(read_doc_root(&doc_l).await, loro_after_finish);
        assert!(rpc.take_calls().is_empty());

        // Clear `steerTurnStatuses` and set `lastCanceledTurn == "a1"` -> `Unknown("canceled")`, 0 writes.
        ctx.ns
            .meta()
            .batch(
                vec![
                    set_doc_meta_field(
                        session_doc_id(&sid_loro),
                        "steerTurnStatuses",
                        wire_val(&json!({})),
                    ),
                    set_doc_meta_field(
                        session_doc_id(&sid_loro),
                        "lastCanceledTurn",
                        wire_val(&json!("a1")),
                    ),
                ],
                None,
            )
            .await
            .expect("seed loro lastCanceledTurn");
        sync_rooms(&ctx.ns, vec![RoomKey::meta()]).await;
        let res_l_canceled: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_loro.0,
                "machineId": "m-1",
                "id": "u_pa",
                "text": "steer msg",
                "guide": false
            }),
        )
        .await;
        assert!(
            matches!(
                res_l_canceled,
                SendTurnResult::Unknown { ref id, ref reason }
                    if id == "u_pa" && reason.as_deref() == Some("canceled")
            ),
            "Loro unproven replay with lastCanceledTurn==targetId MUST return Unknown(canceled), got {res_l_canceled:?}"
        );
        assert_eq!(read_doc_root(&doc_l).await, loro_after_finish);
        assert!(rpc.take_calls().is_empty());

        // --- (4) Loro unlinked `pending_apply` with active assistant -> fail closed Unknown ---
        seed_session_meta(&ctx.ns, &sid_loro_unlinked, "m-1", "loro", "cfg-1").await;
        let doc_lu = session_doc(&ctx.ns, &sid_loro_unlinked);
        let _ = doc_lu
            .apply_patch(
                wire_patch(json!([
                    {
                        "op": "set",
                        "path": ["history"],
                        "value": [
                            { "id": "a_run", "role": "assistant", "finished": false, "content": "working" },
                            { "id": "u_unlinked", "role": "user", "status": "pending_apply", "content": "unlinked" }
                        ]
                    },
                    { "op": "set", "path": ["mq"], "value": [] }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed loro unlinked doc");
        sync_rooms(
            &ctx.ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_loro_unlinked)),
            ],
        )
        .await;
        let lu_before = read_doc_root(&doc_lu).await;
        let res_lu: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_loro_unlinked.0,
                "machineId": "m-1",
                "id": "u_unlinked",
                "text": "unlinked",
                "guide": false
            }),
        )
        .await;
        assert!(
            matches!(
                res_lu,
                SendTurnResult::Unknown { ref id, ref reason }
                    if id == "u_unlinked" && reason.as_deref() == Some("steer_outcome_unknown")
            ),
            "Loro unlinked pending_apply with active assistant MUST fail closed, got {res_lu:?}"
        );
        assert_eq!(read_doc_root(&doc_lu).await, lu_before);
        assert!(rpc.take_calls().is_empty());

        // --- (5) Modern Stop (`cancel-request:<id>` + `:s:<sid>.cancelRequest`, and TS cleared
        //     `lastCanceledTurn` with `cancelRequest` retained) blocks unproven replay on Roost & Loro ---
        let _ = doc_r
            .apply_patch(
                wire_patch(json!([{
                    "op": "set",
                    "path": ["cancelRequest"],
                    "value": { "id": "stop-r1", "turnId": "a1", "pauseInbox": true }
                }]))
                .0,
                None,
            )
            .await
            .expect("seed roost modern cancelRequest");
        ctx.ns
            .meta()
            .batch(
                vec![set_doc_meta_field(
                    session_doc_id(&sid_roost),
                    "lastCanceledTurn",
                    wire_val(&json!("cancel-request:stop-r1")),
                )],
                None,
            )
            .await
            .expect("seed roost cancel-request marker");
        sync_rooms(
            &ctx.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_roost))],
        )
        .await;
        let doc_r_modern = read_doc_root(&doc_r).await;
        let res_r_modern_stop: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_roost.0,
                "machineId": "m-1",
                "id": "u_pa",
                "text": "steer msg",
                "guide": false
            }),
        )
        .await;
        assert!(
            matches!(
                res_r_modern_stop,
                SendTurnResult::Unknown { ref id, ref reason }
                    if id == "u_pa" && reason.as_deref() == Some("canceled")
            ),
            "Roost modern Stop (cancel-request:<id> + cancelRequest) MUST block replay with canceled, got {res_r_modern_stop:?}"
        );
        assert_eq!(read_all_roost_turns(&roost_r).await.len(), turns_before_st);
        assert_eq!(read_doc_root(&doc_r).await, doc_r_modern);
        assert!(rpc.take_calls().is_empty());

        // Simulate TS daemon clearing `:meta.lastCanceledTurn` on Stop finalization while leaving
        // `:s:<sid>.cancelRequest` intact on Loro.
        let _ = doc_l
            .apply_patch(
                wire_patch(json!([{
                    "op": "set",
                    "path": ["cancelRequest"],
                    "value": { "id": "stop-l1", "turnId": "a1", "pauseInbox": true }
                }]))
                .0,
                None,
            )
            .await
            .expect("seed loro modern cancelRequest");
        ctx.ns
            .meta()
            .batch(
                vec![set_doc_meta_field(
                    session_doc_id(&sid_loro),
                    "lastCanceledTurn",
                    wire_val(&json!(null)),
                )],
                None,
            )
            .await
            .expect("clear loro lastCanceledTurn");
        sync_rooms(
            &ctx.ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_loro))],
        )
        .await;
        let doc_l_modern = read_doc_root(&doc_l).await;
        let res_l_ts_stop: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_loro.0,
                "machineId": "m-1",
                "id": "u_pa",
                "text": "steer msg",
                "guide": false
            }),
        )
        .await;
        assert!(
            matches!(
                res_l_ts_stop,
                SendTurnResult::Unknown { ref id, ref reason }
                    if id == "u_pa" && reason.as_deref() == Some("canceled")
            ),
            "Loro TS-finalized Stop (cleared lastCanceledTurn + cancelRequest) MUST block replay with canceled, got {res_l_ts_stop:?}"
        );
        assert_eq!(read_doc_root(&doc_l).await, doc_l_modern);
        assert!(rpc.take_calls().is_empty());

        // --- (6) Warm Roost `pending_apply` with remote authoritative assistant reply `a2`
        //     MUST obey remote `has_assistant_reply` -> `Accepted { rpc_accepted: Some(true) }`
        //     with 0 promotion writes and 0 RPCs (even when `u_pa` status is still `pending_apply`). ---
        let sid_roost_reply = SessionId("44444444-4444-4444-8444-444444444705".into());
        let peer_dir = make_temp_dir("pr3b-r7-reply-peer");
        let peer = pair_encrypted_peer_runtime(
            &peer_dir,
            Arc::clone(&cloud),
            Arc::clone(&e2ee_cloud),
            Arc::new(RecordingRpcPort::new()),
            &ws,
            &ctx.e2ee,
            "user-1",
            0x71,
        )
        .await;
        seed_session_meta(&ctx.ns, &sid_roost_reply, "m-1", "roost", "cfg-1").await;
        let doc_rr = session_doc(&ctx.ns, &sid_roost_reply);
        let _ = doc_rr
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["history"], "value": [] },
                    { "op": "set", "path": ["mq"], "value": [] },
                    { "op": "set", "path": ["lodySteerLinks"], "value": { "u_pa": { "targetId": "a1" } } }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed roost reply doc");
        let roost_rr = ctx.ns.roost(session_roost_id(&ws, &sid_roost_reply));
        let _ = seal_roost_turn(
            &roost_rr,
            [0x72u8; 32],
            "message",
            "a1",
            "primary",
            json!({
                "id": "a1",
                "role": "assistant",
                "finished": true,
                "content": "done",
                "timestamp": "2026-12-20T00:00:01.000Z"
            }),
            vec![],
        )
        .await;
        let _ = seal_roost_turn(
            &roost_rr,
            [0x71u8; 32],
            "message",
            "u_pa",
            "primary",
            json!({
                "id": "u_pa",
                "role": "user",
                "status": "pending_apply",
                "content": "steer already answered remotely",
                "timestamp": "2026-12-20T00:00:02.000Z"
            }),
            vec![],
        )
        .await;
        sync_rooms(
            &ctx.ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_roost_reply)),
                RoomKey::new(
                    RoomKind::RoostStream,
                    session_roost_id(&ws, &sid_roost_reply),
                ),
            ],
        )
        .await;
        // Warm `ctx` session cache BEFORE peer writes authoritative reply `a2` for `u_pa`.
        let _ = open_and_read_projected_session(&ctx.rt, &ws, &sid_roost_reply).await;
        let peer_roost = peer.ns.roost(session_roost_id(&ws, &sid_roost_reply));
        sync_roost(&peer.ns, &ws, &sid_roost_reply).await;
        let _ = seal_roost_turn(
            &peer_roost,
            [0x79u8; 32],
            "message",
            "a2",
            "primary",
            json!({
                "id": "a2",
                "role": "assistant",
                "userTurnId": "u_pa",
                "finished": false,
                "content": "answering u_pa",
                "timestamp": "2026-12-20T00:00:03.000Z"
            }),
            vec![],
        )
        .await;
        sync_roost(&peer.ns, &ws, &sid_roost_reply).await;

        let _ = rpc.take_calls();
        let res_rr: SendTurnResult = call_rpc(
            &ctx.rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_roost_reply.0,
                "machineId": "m-1",
                "id": "u_pa",
                "text": "steer already answered remotely",
                "guide": false
            }),
        )
        .await;
        assert!(
            matches!(
                res_rr,
                SendTurnResult::Accepted { ref id, rpc_accepted: Some(true) } if id == "u_pa"
            ),
            "Warm Roost pending_apply with remote assistant reply `a2` MUST return Accepted(rpc_accepted=true), got {res_rr:?}"
        );
        let rr_turns = read_all_roost_turns(&roost_rr).await;
        assert!(
            !rr_turns.iter().any(|t| {
                t.envelope["lodyHistory"]["businessId"].as_str() == Some("u_pa")
                    && t.envelope["lodyHistory"]["segmentId"]
                        .as_str()
                        .is_some_and(|s| s.starts_with("state:"))
            }),
            "Roost reply-bearing pending_apply MUST NOT seal any state: promotion patch"
        );
        assert!(rpc.take_calls().is_empty());

        drop(peer.rt.stop().await);
        drop(std::fs::remove_dir_all(&peer_dir));
        drop(ctx.rt.stop().await);
        drop(std::fs::remove_dir_all(&dir));
    });
}
