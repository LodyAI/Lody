//! Focused real-`RepoEngine` + deterministic `SimStreamsCloud` regression tests for the
//! 5 Round-1 blind audit findings on Fix PR-3B:
//! 1. P0 burn retirement phasing across `manageMessageQueue(save|remove|send)` and `controlTurn(steer)`.
//! 2. P1 unconditional `mq` removal once `[roost]` is `Confirmed` even if `[:meta]` upload fails.
//! 3. P1 Loro `controlTurn(steer)` fail-closed preservation on post-send timeout / `delivery-unknown`.
//! 4. P1 Branch (c2) remote `:meta` inspection obeying daemon settlement, ledger, and steer statuses.
//! 5. P1 canonical HTTP 403 / `Forbidden` error codes (zero raw `loro-repo` protocol strings).

#![forbid(unsafe_code)]

#[allow(dead_code)]
mod pr3b_support;

use std::sync::Arc;

use lody_mobile_projection::{
    ControlTurnResult, ManageMessageQueueResult, ManageMessageQueueResultState, SendTurnResult,
};
use lody_ports::{PortError, PortErrorKind, SessionId, WorkspaceId};
use loro_repo_client::NamespaceConfig;
use loro_repo_client::loro_repo_types::RoomKey;
use loro_repo_client::loro_repo_types::repo_meta::set_doc_meta_field;
use loro_repo_engine::{SimFault, SimOp, SimStreamsCloud};
use pr3b_support::*;
use serde_json::{Value, json};

fn count_supersessions(turns: &[InspectableRoostTurn]) -> usize {
    turns
        .iter()
        .filter(|t| t.envelope["lodyHistory"]["kind"].as_str() == Some("supersession"))
        .count()
}

fn count_state_patches_for(turns: &[InspectableRoostTurn], business_id: &str) -> usize {
    turns
        .iter()
        .filter(|t| {
            t.envelope["lodyHistory"]["businessId"].as_str() == Some(business_id)
                && t.envelope["lodyHistory"]["segmentId"]
                    .as_str()
                    .is_some_and(|seg| seg.starts_with("state:"))
        })
        .count()
}

// ===========================================================================
// Regression 1: P0 Finding #1A — Burned `q1` -> rejected `save` preserves
// burn & performs 0 Roost writes -> valid `save` + `send` rotates UUID v4
// ===========================================================================

#[test]
fn p0_burn_save_rejected_preserves_burn_and_zero_roost_writes_then_valid_save_and_send_succeeds() {
    run_async_test(async {
        let dir = make_temp_dir("reg-p0-save-reject");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-reg-p0-save".into());
        let sid = SessionId("91111111-1111-4111-8111-111111111101".into());
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_eng, client, rt, e2ee) =
            start_plaintext_runtime(&dir, Arc::clone(&cloud), [0x41; 32], Arc::clone(&rpc)).await;
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_session_meta(&ns, &sid, "m-1", "roost", "cfg-1").await;

        let doc = session_doc(&ns, &sid);
        let _ = doc
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["session", "id"], "value": sid.0 },
                    { "op": "set", "path": ["mq"], "value": [{
                        "userTurnId": "q1",
                        "operationId": "queue:q1",
                        "userId": "user-1",
                        "task": "initial queued text",
                        "acpSessionConfig": {
                            "prompt": "initial queued text",
                            "inputBlocks": [{ "type": "text", "text": "initial queued text" }],
                            "cliType": "builtin",
                            "agentType": "claude-code"
                        }
                    }]}
                ]))
                .0,
                None,
            )
            .await
            .expect("seed mq");
        sync_rooms(
            &ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
        )
        .await;

        // 1. Roost-only 403 burns primary `T_old` under `q1` while keeping `mq[0]`.
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ash%3A", Some(SimFault::Forbidden))
            .await;
        let send_403: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid.0, "machineId": "m-1", "userId": "user-1", "action": "send", "itemId": "q1" }),
        )
        .await;
        assert_eq!(send_403.state, ManageMessageQueueResultState::Unknown);
        assert_eq!(send_403.reason.as_deref(), Some("workspace_read_only"));

        let roost = ns.roost(session_roost_id(&ws, &sid));
        let turns_after_burn = read_all_roost_turns(&roost).await;
        assert_eq!(turns_after_burn.len(), 1);
        assert_eq!(count_supersessions(&turns_after_burn), 0);
        let old_phys = turns_after_burn[0].header["turn_id"]
            .as_str()
            .expect("old phys")
            .to_ascii_lowercase();
        let (_, burn_after_403) = scan_supp_table(&roost).await;
        assert_eq!(burn_after_403.len(), 1);
        assert_eq!(burn_after_403[0]["logical_turn_id"], "q1");

        // 2. Lift fault so any eager supersession write would succeed, then call invalid `save`.
        cloud.set_sticky_fault(SimOp::Any, "%3Ash%3A", None).await;
        let save_rejected: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "action": "save",
                "itemId": "q1",
                "userId": "user-1",
                "text": "   "
            }),
        )
        .await;
        assert_eq!(save_rejected.state, ManageMessageQueueResultState::Rejected);
        assert_eq!(save_rejected.reason.as_deref(), Some("empty_message"));

        // Rejected save MUST write 0 supersessions and keep `burn["q1"]` + `mq[0].userTurnId = "q1"`.
        let turns_after_reject = read_all_roost_turns(&roost).await;
        assert_eq!(
            count_supersessions(&turns_after_reject),
            0,
            "rejected save must NOT write Roost supersession: {turns_after_reject:?}"
        );
        assert_eq!(turns_after_reject.len(), 1);
        let (_, burn_after_reject) = scan_supp_table(&roost).await;
        assert_eq!(
            burn_after_reject.len(),
            1,
            "rejected save must NOT consume burn record: {burn_after_reject:?}"
        );
        let doc_after_reject = read_doc_root(&doc).await;
        assert_eq!(doc_after_reject["mq"][0]["userTurnId"], "q1");

        // 3. Valid `save` writes supersession retiring `T_old`, rotates `userTurnId` to UUID v4,
        //    and clears `burn["q1"]` after `:s:<sid>` CAS succeeds.
        let save_ok: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({
                "sessionId": sid.0,
                "machineId": "m-1",
                "action": "save",
                "itemId": "q1",
                "userId": "user-1",
                "text": "fixed message"
            }),
        )
        .await;
        assert_eq!(save_ok.state, ManageMessageQueueResultState::Ok);

        let doc_after_save = read_doc_root(&doc).await;
        let rotated_id = doc_after_save["mq"][0]["userTurnId"]
            .as_str()
            .expect("rotated turn id")
            .to_string();
        assert_ne!(
            rotated_id, "q1",
            "valid save after rejected save must still rotate UUID v4"
        );
        let turns_after_save = read_all_roost_turns(&roost).await;
        assert_eq!(count_supersessions(&turns_after_save), 1);
        let sup = turns_after_save
            .iter()
            .find(|t| t.envelope["lodyHistory"]["kind"].as_str() == Some("supersession"))
            .expect("supersession turn");
        assert_eq!(sup.envelope["content"]["supersedes"], json!([old_phys]));
        let (_, burn_after_save) = scan_supp_table(&roost).await;
        assert!(
            burn_after_save.is_empty(),
            "burn must be cleared once save CAS succeeds"
        );

        // 4. `send` on the rotated item writes fresh `T_new`, publishes `:meta`, removes `mq`,
        //    and projection displays `"fixed message"` with `T_old` hidden (zero silent loss).
        let send_ok: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid.0, "machineId": "m-1", "userId": "user-1", "action": "send", "itemId": rotated_id }),
        )
        .await;
        assert_eq!(send_ok.state, ManageMessageQueueResultState::Ok);

        let doc_final = read_doc_root(&doc).await;
        assert_eq!(doc_final["mq"].as_array().map(Vec::len), Some(0));
        let meta_final = load_session_meta_fields(&ns, &sid).await.expect("meta");
        assert_eq!(
            meta_final.get("latestUserMsgId"),
            Some(&Value::String(rotated_id.clone()))
        );

        let snap = open_and_read_projected_session(&rt, &ws, &sid).await;
        let entries = snap["entries"].as_array().expect("projected entries");
        assert_eq!(
            entries.len(),
            1,
            "only T_new should be visible: {entries:?}"
        );
        assert_eq!(entries[0]["id"], rotated_id);
        assert_eq!(entries[0]["items"][0]["text"], "fixed message");
    });
}

// ===========================================================================
// Regression 2: P0 Finding #1B — Burned `q` + Step A `[doc]` 403/503 failure
// on BOTH `manageMessageQueue(send)` and `controlTurn(steer)` -> 0 supersessions
// & burn preserved -> retry after recovery retires `T_old` and delivers `T_new`
// ===========================================================================

#[test]
fn p0_burn_step_a_doc_403_and_503_zero_supersession_and_preserves_burn_across_send_and_steer() {
    run_async_test(async {
        let dir_send = make_temp_dir("reg-p0-step-a-send");
        let dir_steer = make_temp_dir("reg-p0-step-a-steer");
        let cloud_send = SimStreamsCloud::new();
        let cloud_steer = SimStreamsCloud::new();
        let ws_send = WorkspaceId("ws-reg-p0-step-a-send".into());
        let ws_steer = WorkspaceId("ws-reg-p0-step-a-steer".into());
        let sid_send = SessionId("92222222-2222-4222-8222-222222222201".into());
        let sid_steer = SessionId("92222222-2222-4222-8222-222222222202".into());
        let rpc_send = Arc::new(RecordingRpcPort::new());
        let rpc_steer = Arc::new(RecordingRpcPort::new());

        let (_eng1, client_send, rt_send, e2ee_send) = start_plaintext_runtime(
            &dir_send,
            Arc::clone(&cloud_send),
            [0x42; 32],
            Arc::clone(&rpc_send),
        )
        .await;
        e2ee_send.set_plaintext(&ws_send);
        attach_workspace(&rt_send, &ws_send).await;
        let ns_send = client_send.namespace(&ws_send.0, NamespaceConfig::default());
        seed_machine(
            &ns_send,
            &ws_send,
            "m-1",
            json!({ "sessionHistory": 5 }),
            "cfg-1",
        )
        .await;
        seed_session_meta(&ns_send, &sid_send, "m-1", "roost", "cfg-1").await;

        let doc_send = session_doc(&ns_send, &sid_send);
        let _ = doc_send
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["session", "id"], "value": sid_send.0 },
                    { "op": "set", "path": ["mq"], "value": [{
                        "userTurnId": "q-send",
                        "operationId": "queue:q-send",
                        "userId": "user-1",
                        "task": "send after step-a recovery",
                        "acpSessionConfig": {
                            "prompt": "send after step-a recovery",
                            "inputBlocks": [{ "type": "text", "text": "send after step-a recovery" }],
                            "cliType": "builtin",
                            "agentType": "claude-code"
                        }
                    }]}
                ]))
                .0,
                None,
            )
            .await
            .expect("seed send doc");
        sync_rooms(
            &ns_send,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_send))],
        )
        .await;

        let (_eng2, client_steer, rt_steer, e2ee_steer) = start_plaintext_runtime(
            &dir_steer,
            Arc::clone(&cloud_steer),
            [0x45; 32],
            Arc::clone(&rpc_steer),
        )
        .await;
        e2ee_steer.set_plaintext(&ws_steer);
        attach_workspace(&rt_steer, &ws_steer).await;
        let ns_steer = client_steer.namespace(&ws_steer.0, NamespaceConfig::default());
        seed_machine(
            &ns_steer,
            &ws_steer,
            "m-1",
            json!({ "sessionHistory": 5 }),
            "cfg-1",
        )
        .await;
        seed_session_meta(&ns_steer, &sid_steer, "m-1", "roost", "cfg-1").await;

        let doc_steer = session_doc(&ns_steer, &sid_steer);
        let _ = doc_steer
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["session", "id"], "value": sid_steer.0 },
                    { "op": "set", "path": ["mq"], "value": [{
                        "userTurnId": "q-steer",
                        "operationId": "queue:q-steer",
                        "userId": "user-1",
                        "task": "steer after step-a recovery",
                        "acpSessionConfig": {
                            "prompt": "steer after step-a recovery",
                            "inputBlocks": [{ "type": "text", "text": "steer after step-a recovery" }],
                            "cliType": "builtin",
                            "agentType": "claude-code"
                        }
                    }]}
                ]))
                .0,
                None,
            )
            .await
            .expect("seed steer doc");

        let roost_steer = ns_steer.roost(session_roost_id(&ws_steer, &sid_steer));
        let _ = seal_roost_turn(
            &roost_steer,
            [0x99; 32],
            "message",
            "asst-active",
            "primary",
            json!({
                "id": "asst-active",
                "role": "assistant",
                "userTurnId": "u-0",
                "timestamp": "2026-12-19T00:00:00Z",
                "items": [{ "type": "text", "text": "working..." }],
                "finished": false
            }),
            Vec::new(),
        )
        .await;
        sync_rooms(
            &ns_steer,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_steer))],
        )
        .await;
        sync_roost(&ns_steer, &ws_steer, &sid_steer).await;

        // 1. Roost-only 403 on write (`AppendBatch`) burns `q-send` and `q-steer` in Step B.
        cloud_send
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", Some(SimFault::Forbidden))
            .await;
        cloud_steer
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", Some(SimFault::Forbidden))
            .await;

        let burn_send: ManageMessageQueueResult = call_rpc(
            &rt_send,
            &ws_send,
            "manageMessageQueue",
            json!({ "sessionId": sid_send.0, "machineId": "m-1", "userId": "user-1", "action": "send", "itemId": "q-send" }),
        )
        .await;
        assert_eq!(burn_send.state, ManageMessageQueueResultState::Unknown);
        assert_eq!(burn_send.reason.as_deref(), Some("workspace_read_only"));

        let burn_steer: ControlTurnResult = call_rpc(
            &rt_steer,
            &ws_steer,
            "controlTurn",
            json!({
                "sessionId": sid_steer.0,
                "action": "steer",
                "machineId": "m-1",
                "turnId": "asst-active",
                "messageId": "q-steer"
            }),
        )
        .await;
        assert_eq!(
            burn_steer,
            ControlTurnResult::NotApplied {
                reason: Some("workspace_read_only".into()),
            }
        );

        let roost_send = ns_send.roost(session_roost_id(&ws_send, &sid_send));
        let send_old_phys = read_all_roost_turns(&roost_send).await[0].header["turn_id"]
            .as_str()
            .expect("send old phys")
            .to_ascii_lowercase();
        let steer_old_phys = read_all_roost_turns(&roost_steer)
            .await
            .iter()
            .find(|t| t.envelope["lodyHistory"]["businessId"].as_str() == Some("q-steer"))
            .expect("burned q-steer")
            .header["turn_id"]
            .as_str()
            .expect("steer old phys")
            .to_ascii_lowercase();

        // 2. Lift Roost 403 and fault ONLY Step A `[doc]` with 503 then 403.
        cloud_send
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", None)
            .await;
        cloud_steer
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", None)
            .await;
        for (label, fault, expected_403) in [
            ("doc-503", SimFault::Retryable, false),
            ("doc-403", SimFault::Forbidden, true),
        ] {
            cloud_send
                .set_sticky_fault(SimOp::AppendBatch, "%3As%3A", Some(fault))
                .await;
            cloud_steer
                .set_sticky_fault(SimOp::AppendBatch, "%3As%3A", Some(fault))
                .await;

            let retry_send: ManageMessageQueueResult = call_rpc(
                &rt_send,
                &ws_send,
                "manageMessageQueue",
                json!({ "sessionId": sid_send.0, "machineId": "m-1", "userId": "user-1", "action": "send", "itemId": "q-send" }),
            )
            .await;
            assert_eq!(
                retry_send.state,
                ManageMessageQueueResultState::Unknown,
                "{label}: send Step A must return Unknown"
            );
            if expected_403 {
                assert_eq!(retry_send.reason.as_deref(), Some("workspace_read_only"));
            }

            let retry_steer: ControlTurnResult = call_rpc(
                &rt_steer,
                &ws_steer,
                "controlTurn",
                json!({
                    "sessionId": sid_steer.0,
                    "action": "steer",
                    "machineId": "m-1",
                    "turnId": "asst-active",
                    "messageId": "q-steer"
                }),
            )
            .await;
            assert!(
                matches!(retry_steer, ControlTurnResult::NotApplied { .. }),
                "{label}: steer Step A must return NotApplied, got {retry_steer:?}"
            );
            if expected_403 {
                assert_eq!(
                    retry_steer,
                    ControlTurnResult::NotApplied {
                        reason: Some("workspace_read_only".into()),
                    }
                );
            }

            // ZERO supersession turns written to Roost and burn records STILL intact!
            assert_eq!(
                count_supersessions(&read_all_roost_turns(&roost_send).await),
                0,
                "{label}: send Step A failure must write 0 Roost supersessions"
            );
            assert_eq!(
                count_supersessions(&read_all_roost_turns(&roost_steer).await),
                0,
                "{label}: steer Step A failure must write 0 Roost supersessions"
            );
            assert_eq!(
                scan_supp_table(&roost_send).await.1.len(),
                1,
                "{label}: send burn must remain intact"
            );
            assert_eq!(
                scan_supp_table(&roost_steer).await.1.len(),
                1,
                "{label}: steer burn must remain intact"
            );
        }

        // 3. Lift Step A `[doc]` fault and retry both: each MUST retire `T_old` with `T_sup`,
        //    deliver rotated `T_new`, remove `mq`, and clear `burn`.
        cloud_send
            .set_sticky_fault(SimOp::AppendBatch, "%3As%3A", None)
            .await;
        cloud_steer
            .set_sticky_fault(SimOp::AppendBatch, "%3As%3A", None)
            .await;
        rpc_steer.set_steer_reply(Ok(json!({ "ok": true, "applied": true })));

        let recovered_send: ManageMessageQueueResult = call_rpc(
            &rt_send,
            &ws_send,
            "manageMessageQueue",
            json!({ "sessionId": sid_send.0, "machineId": "m-1", "userId": "user-1", "action": "send", "itemId": "q-send" }),
        )
        .await;
        assert_eq!(recovered_send.state, ManageMessageQueueResultState::Ok);

        let send_turns = read_all_roost_turns(&roost_send).await;
        assert_eq!(count_supersessions(&send_turns), 1);
        assert!(send_turns.iter().any(|t| {
            t.envelope["lodyHistory"]["kind"].as_str() == Some("supersession")
                && t.envelope["content"]["supersedes"] == json!([send_old_phys])
        }));
        assert!(send_turns.iter().any(|t| {
            t.envelope["lodyHistory"]["kind"].as_str() == Some("message")
                && t.envelope["lodyHistory"]["businessId"].as_str() != Some("q-send")
                && t.envelope["content"]["inputConfig"]["prompt"].as_str()
                    == Some("send after step-a recovery")
        }));
        assert!(scan_supp_table(&roost_send).await.1.is_empty());
        assert_eq!(
            read_doc_root(&doc_send).await["mq"]
                .as_array()
                .map(Vec::len),
            Some(0)
        );

        let recovered_steer: ControlTurnResult = call_rpc(
            &rt_steer,
            &ws_steer,
            "controlTurn",
            json!({
                "sessionId": sid_steer.0,
                "action": "steer",
                "machineId": "m-1",
                "turnId": "asst-active",
                "messageId": "q-steer"
            }),
        )
        .await;
        assert_eq!(recovered_steer, ControlTurnResult::Applied);

        let steer_turns = read_all_roost_turns(&roost_steer).await;
        assert_eq!(count_supersessions(&steer_turns), 1);
        assert!(steer_turns.iter().any(|t| {
            t.envelope["lodyHistory"]["kind"].as_str() == Some("supersession")
                && t.envelope["content"]["supersedes"] == json!([steer_old_phys])
        }));
        assert!(steer_turns.iter().any(|t| {
            t.envelope["lodyHistory"]["kind"].as_str() == Some("message")
                && t.envelope["lodyHistory"]["businessId"].as_str() != Some("q-steer")
                && t.envelope["lodyHistory"]["businessId"].as_str() != Some("asst-active")
                && t.envelope["content"]["inputConfig"]["prompt"].as_str()
                    == Some("steer after step-a recovery")
        }));
        assert!(scan_supp_table(&roost_steer).await.1.is_empty());
        assert_eq!(
            read_doc_root(&doc_steer).await["mq"]
                .as_array()
                .map(Vec::len),
            Some(0)
        );
    });
}

// ===========================================================================
// Regression 3: P1 Finding #2 — `[roost]` Confirmed + `[:meta]` 503 on
// `manageMessageQueue(send)` (including `paused: true` item) MUST remove `mq`,
// return `Unknown`, and NOT call `session/dispatch-turn`
// ===========================================================================

#[test]
fn p1_promote_mq_removes_paused_item_and_skips_dispatch_when_roost_confirmed_but_meta_503() {
    run_async_test(async {
        let dir = make_temp_dir("reg-p1-meta-503");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-reg-p1-meta503".into());
        let sid = SessionId("93333333-3333-4333-8333-333333333301".into());
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_eng, client, rt, e2ee) =
            start_plaintext_runtime(&dir, Arc::clone(&cloud), [0x43; 32], Arc::clone(&rpc)).await;
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_session_meta(&ns, &sid, "m-1", "roost", "cfg-1").await;

        let doc = session_doc(&ns, &sid);
        let _ = doc
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["session", "id"], "value": sid.0 },
                    { "op": "set", "path": ["meta", "queuePaused"], "value": true },
                    { "op": "set", "path": ["mq"], "value": [{
                        "userTurnId": "q-paused",
                        "operationId": "queue:q-paused",
                        "paused": true,
                        "userId": "user-1",
                        "task": "paused work",
                        "acpSessionConfig": {
                            "prompt": "paused work",
                            "inputBlocks": [{ "type": "text", "text": "paused work" }],
                            "cliType": "builtin",
                            "agentType": "claude-code"
                        }
                    }]}
                ]))
                .0,
                None,
            )
            .await
            .expect("seed paused mq");
        sync_rooms(
            &ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
        )
        .await;

        // Fault ONLY `:meta` appends with 503 while `[roost]` and `[doc]` stay healthy.
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
            .await;
        rpc.take_calls();

        let res: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid.0, "machineId": "m-1", "userId": "user-1", "action": "send", "itemId": "q-paused" }),
        )
        .await;
        assert_eq!(res.state, ManageMessageQueueResultState::Unknown);

        // `[roost]` confirmed `queue-resend:q-paused`.
        let roost = ns.roost(session_roost_id(&ws, &sid));
        let turns = read_all_roost_turns(&roost).await;
        assert!(turns.iter().any(|t| {
            t.envelope["lodyHistory"]["businessId"].as_str() == Some("queue-resend:q-paused")
                && t.envelope["content"]["status"].as_str() == Some("pending")
        }));

        // `mq` MUST be REMOVED to prevent double execution once `:meta` catches up!
        let doc_after = read_doc_root(&doc).await;
        assert_eq!(
            doc_after["mq"].as_array().map(Vec::len),
            Some(0),
            "mq MUST be removed once [roost] is Confirmed even if [:meta] upload fails: {doc_after:?}"
        );
        assert_eq!(doc_after["meta"]["queuePaused"], json!(false));

        // `session/dispatch-turn` MUST NOT fire when `:meta` upload did not confirm.
        let calls = rpc.take_calls();
        assert!(
            !calls.iter().any(|c| c.method == "session/dispatch-turn"),
            "dispatch-turn must be skipped when :meta upload failed: {calls:?}"
        );

        // Verify via a SECOND client pulling `:s:<sid>` from `SimStreamsCloud` WHILE `:meta` 503
        // is STILL active: cloud `mq` MUST already be empty (zero HoL blocking behind `:meta`)!
        let dir_peer = make_temp_dir("reg-p1-meta-503-peer");
        let (_eng_p, client_p, rt_p, e2ee_p) = start_plaintext_runtime(
            &dir_peer,
            Arc::clone(&cloud),
            [0x46; 32],
            Arc::new(RecordingRpcPort::new()),
        )
        .await;
        e2ee_p.set_plaintext(&ws);
        attach_workspace(&rt_p, &ws).await;
        let ns_p = client_p.namespace(&ws.0, NamespaceConfig::default());
        let peer_doc = session_doc(&ns_p, &sid);
        drop(
            peer_doc
                .read(Vec::new(), loro_repo_client::ReadMode::LocalOnly)
                .await,
        );
        ns_p.sync_rooms(
            vec![RoomKey::doc(session_doc_id(&sid))],
            Some("default"),
            true,
        )
        .await
        .expect("peer pull :s:<sid> while :meta is still 503");
        let cloud_doc = read_doc_root(&peer_doc).await;
        assert_eq!(
            cloud_doc["mq"].as_array().map(Vec::len),
            Some(0),
            "cloud :s:<sid> MUST already have mq deleted even while :meta is 503: {cloud_doc:?}"
        );
        assert_eq!(cloud_doc["meta"]["queuePaused"], json!(false));

        // Subcase B (exact burned non-paused repro): Roost-only 403 burns non-paused `q-burned`,
        // lift Roost 403, inject `:meta`-only 503, call `manageMessageQueue(send)` -> cloud
        // `{ws}:sh:{sid}` has `T_sup` + rotated `T_new`, `burn` cleared, AND cloud `:s:<sid>`
        // `mq.len() == 0` while `:meta` is still 503 (preventing daemon double execution!).
        cloud.clear_faults().await;
        let sid_burned = SessionId("93333333-3333-4333-8333-333333333302".into());
        seed_session_meta(&ns, &sid_burned, "m-1", "roost", "cfg-1").await;
        let doc_burned = session_doc(&ns, &sid_burned);
        let _ = doc_burned
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["session", "id"], "value": sid_burned.0 },
                    { "op": "set", "path": ["mq"], "value": [{
                        "userTurnId": "q-burned-meta503",
                        "operationId": "queue:q-burned-meta503",
                        "paused": false,
                        "userId": "user-1",
                        "task": "burned non-paused work",
                        "acpSessionConfig": {
                            "prompt": "burned non-paused work",
                            "inputBlocks": [{ "type": "text", "text": "burned non-paused work" }],
                            "cliType": "builtin",
                            "agentType": "claude-code"
                        }
                    }]}
                ]))
                .0,
                None,
            )
            .await
            .expect("seed burned non-paused mq");
        sync_rooms(
            &ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_burned))],
        )
        .await;

        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", Some(SimFault::Forbidden))
            .await;
        let burn_res: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid_burned.0, "machineId": "m-1", "userId": "user-1", "action": "send", "itemId": "q-burned-meta503" }),
        )
        .await;
        assert_eq!(burn_res.state, ManageMessageQueueResultState::Unknown);
        assert_eq!(burn_res.reason.as_deref(), Some("workspace_read_only"));

        // Lift Roost 403, inject `:meta`-only 503, and retry `manageMessageQueue(send)`.
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", None)
            .await;
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ameta", Some(SimFault::Retryable))
            .await;
        rpc.take_calls();
        let promote_res: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid_burned.0, "machineId": "m-1", "userId": "user-1", "action": "send", "itemId": "q-burned-meta503" }),
        )
        .await;
        assert_eq!(promote_res.state, ManageMessageQueueResultState::Unknown);
        assert!(
            !rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/dispatch-turn"),
            "dispatch-turn must be skipped on :meta 503"
        );
        let roost_burned = ns.roost(session_roost_id(&ws, &sid_burned));
        let burned_turns = read_all_roost_turns(&roost_burned).await;
        assert_eq!(count_supersessions(&burned_turns), 1);
        assert!(burned_turns.iter().any(|t| {
            t.envelope["lodyHistory"]["kind"].as_str() == Some("message")
                && t.envelope["lodyHistory"]["businessId"].as_str() != Some("q-burned-meta503")
                && t.envelope["content"]["status"].as_str() == Some("pending")
        }));
        assert!(scan_supp_table(&roost_burned).await.1.is_empty());

        let peer_doc_burned = session_doc(&ns_p, &sid_burned);
        drop(
            peer_doc_burned
                .read(Vec::new(), loro_repo_client::ReadMode::LocalOnly)
                .await,
        );
        ns_p.sync_rooms(
            vec![RoomKey::doc(session_doc_id(&sid_burned))],
            Some("default"),
            true,
        )
        .await
        .expect("peer pull burned :s:<sid> while :meta is still 503");
        let cloud_burned_doc = read_doc_root(&peer_doc_burned).await;
        assert_eq!(
            cloud_burned_doc["mq"].as_array().map(Vec::len),
            Some(0),
            "cloud :s:<sid> MUST have burned non-paused mq removed even while :meta is 503: {cloud_burned_doc:?}"
        );
    });
}

// ===========================================================================
// Regression 4: P1 Finding #3 — Loro `controlTurn(action=steer)` post-send
// timeout & `delivery-unknown` fail closed (preserve history, links, receipts,
// receipt="unknown", return NotApplied("steer_outcome_unknown")); deterministic
// `"stale-turn"` and `PreSend` still roll back cleanly
// ===========================================================================

#[test]
fn p1_loro_control_turn_steer_fail_closed_on_post_send_timeout_and_delivery_unknown() {
    run_async_test(async {
        let dir = make_temp_dir("reg-p1-loro-steer");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-reg-p1-loro".into());
        let sid = SessionId("94444444-4444-4444-8444-444444444401".into());
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_eng, client, rt, e2ee) =
            start_plaintext_runtime(&dir, Arc::clone(&cloud), [0x44; 32], Arc::clone(&rpc)).await;
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns, &ws, "m-1", json!({}), "cfg-1").await;
        seed_session_meta(&ns, &sid, "m-1", "loro", "cfg-1").await;

        let mk_mq = |id: &str, text: &str| {
            json!({
                "userTurnId": id,
                "operationId": format!("queue:{id}"),
                "userId": "user-1",
                "task": text,
                "acpSessionConfig": {
                    "prompt": text,
                    "inputBlocks": [{ "type": "text", "text": text }],
                    "cliType": "builtin",
                    "agentType": "claude-code"
                }
            })
        };
        let doc = session_doc(&ns, &sid);
        let _ = doc
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["session", "id"], "value": sid.0 },
                    { "op": "set", "path": ["history"], "value": [{
                        "id": "asst-loro-1",
                        "role": "assistant",
                        "userTurnId": "u-0",
                        "timestamp": "2026-12-19T00:00:00Z",
                        "items": [{ "type": "text", "text": "running" }],
                        "finished": false
                    }]},
                    { "op": "set", "path": ["mq"], "value": [
                        mk_mq("q-timeout", "post-send timeout steer"),
                        mk_mq("q-deliv-unk", "delivery unknown steer"),
                        mk_mq("q-term-ref", "terminal refusal steer"),
                        mk_mq("q-rec-owned", "recovery owned steer"),
                        mk_mq("q-stale", "stale turn steer"),
                        mk_mq("q-presend", "pre-send timeout steer"),
                        mk_mq("q-applied", "applied steer")
                    ]}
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
        // Second client used to verify cloud `:s:<sid>` state directly from `SimStreamsCloud`.
        let dir_peer = make_temp_dir("reg-p1-loro-steer-peer");
        let (_eng_p, client_p, rt_p, e2ee_p) = start_plaintext_runtime(
            &dir_peer,
            Arc::clone(&cloud),
            [0x47; 32],
            Arc::new(RecordingRpcPort::new()),
        )
        .await;
        e2ee_p.set_plaintext(&ws);
        attach_workspace(&rt_p, &ws).await;
        let ns_p = client_p.namespace(&ws.0, NamespaceConfig::default());
        let peer_doc = session_doc(&ns_p, &sid);
        let pull_cloud_doc = || {
            let n = ns_p.clone();
            let d = peer_doc.clone();
            let sid_c = sid.clone();
            async move {
                drop(
                    d.read(Vec::new(), loro_repo_client::ReadMode::LocalOnly)
                        .await,
                );
                n.sync_rooms(
                    vec![RoomKey::doc(session_doc_id(&sid_c))],
                    Some("default"),
                    true,
                )
                .await
                .expect("peer pull loro doc");
                read_doc_root(&d).await
            }
        };
        let mq_contains = |root: &Value, id: &str| {
            root["mq"]
                .as_array()
                .is_some_and(|arr| arr.iter().any(|item| item["userTurnId"] == id))
        };
        // Open session first (matching mobile UI lifecycle) so steer receipts & uncertain inputs
        // are tracked on the active projected session state.
        let _ = open_and_read_projected_session(&rt, &ws, &sid).await;

        // (a) Post-send RPC timeout -> NO rollback, history + links + receipts preserved,
        //     original `mq` item REMOVED locally AND on cloud (no duplicate `mq` + `pending_apply`!),
        //     steer receipt "unknown", returns NotApplied("steer_outcome_unknown").
        rpc.set_steer_reply(Err(PortError::new(PortErrorKind::Timeout, "rpc_timeout")));
        let res_timeout: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "action": "steer",
                "machineId": "m-1",
                "turnId": "asst-loro-1",
                "messageId": "q-timeout"
            }),
        )
        .await;
        assert_eq!(
            res_timeout,
            ControlTurnResult::NotApplied {
                reason: Some("steer_outcome_unknown".into()),
            }
        );
        let doc_a = read_doc_root(&doc).await;
        assert!(
            doc_a["history"]
                .as_array()
                .expect("history")
                .iter()
                .any(|e| e["id"] == "q-timeout" && e["role"] == "user"),
            "post-send timeout MUST NOT roll back Loro history: {doc_a:?}"
        );
        assert!(
            !mq_contains(&doc_a, "q-timeout"),
            "post-send timeout MUST remove original mq item locally: {doc_a:?}"
        );
        assert!(doc_a["lodySteerLinks"].get("q-timeout").is_some());
        assert!(doc_a["humanInputReceipts"].get("q-timeout").is_some());
        let cloud_a = pull_cloud_doc().await;
        assert!(
            !mq_contains(&cloud_a, "q-timeout"),
            "post-send timeout MUST confirm [doc] mq removal on cloud: {cloud_a:?}"
        );

        let snap_a = open_and_read_projected_session(&rt, &ws, &sid).await;
        let entry_a = snap_a["entries"]
            .as_array()
            .expect("entries")
            .iter()
            .find(|e| e["id"] == "q-timeout")
            .expect("q-timeout entry in projection");
        assert_eq!(
            entry_a["delivery"].as_str(),
            Some("unknown"),
            "post-send timeout must expose steer delivery receipt 'unknown': entry={entry_a:?}"
        );

        // (b) `delivery-unknown` reply (`recoveryOwned: false`) -> NO rollback, history + links +
        //     receipts preserved, `mq` REMOVED locally AND on cloud, returns NotApplied("steer_outcome_unknown").
        rpc.set_steer_reply(Ok(json!({
            "ok": true,
            "applied": false,
            "recoveryOwned": false,
            "disposition": "delivery-unknown"
        })));
        let res_unk: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "action": "steer",
                "machineId": "m-1",
                "turnId": "asst-loro-1",
                "messageId": "q-deliv-unk"
            }),
        )
        .await;
        assert_eq!(
            res_unk,
            ControlTurnResult::NotApplied {
                reason: Some("steer_outcome_unknown".into()),
            }
        );
        let doc_b = read_doc_root(&doc).await;
        assert!(
            doc_b["history"]
                .as_array()
                .expect("history")
                .iter()
                .any(|e| e["id"] == "q-deliv-unk" && e["role"] == "user"),
            "delivery-unknown MUST NOT roll back Loro history: {doc_b:?}"
        );
        assert!(
            !mq_contains(&doc_b, "q-deliv-unk"),
            "delivery-unknown MUST remove original mq item locally: {doc_b:?}"
        );
        assert!(doc_b["lodySteerLinks"].get("q-deliv-unk").is_some());
        assert!(doc_b["humanInputReceipts"].get("q-deliv-unk").is_some());
        let cloud_b = pull_cloud_doc().await;
        assert!(
            !mq_contains(&cloud_b, "q-deliv-unk"),
            "delivery-unknown MUST confirm [doc] mq removal on cloud: {cloud_b:?}"
        );
        let snap_b = open_and_read_projected_session(&rt, &ws, &sid).await;
        let entry_b = snap_b["entries"]
            .as_array()
            .expect("entries")
            .iter()
            .find(|e| e["id"] == "q-deliv-unk")
            .expect("q-deliv-unk entry in projection");
        assert_eq!(
            entry_b["delivery"].as_str(),
            Some("unknown"),
            "delivery-unknown must expose steer delivery receipt 'unknown': entry={entry_b:?}"
        );

        // (b2) `TerminalRefusal` -> keeps history(pending_apply) AND removes mq locally + on cloud.
        rpc.set_steer_reply(Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_rpc_denied",
        )));
        let res_term: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "action": "steer",
                "machineId": "m-1",
                "turnId": "asst-loro-1",
                "messageId": "q-term-ref"
            }),
        )
        .await;
        assert_eq!(
            res_term,
            ControlTurnResult::NotApplied {
                reason: Some("e2ee_rpc_denied".into()),
            }
        );
        let cloud_term = pull_cloud_doc().await;
        assert!(
            !mq_contains(&cloud_term, "q-term-ref"),
            "TerminalRefusal MUST confirm [doc] mq removal on cloud: {cloud_term:?}"
        );

        // (b3) `RecoveryOwned` -> keeps history(pending_apply) AND confirms [doc] mq removal on cloud.
        rpc.set_steer_reply(Ok(json!({
            "ok": true,
            "applied": false,
            "recoveryOwned": true,
            "disposition": "busy"
        })));
        let res_rec: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "action": "steer",
                "machineId": "m-1",
                "turnId": "asst-loro-1",
                "messageId": "q-rec-owned"
            }),
        )
        .await;
        assert_eq!(
            res_rec,
            ControlTurnResult::NotApplied {
                reason: Some("busy".into()),
            }
        );
        let cloud_rec = pull_cloud_doc().await;
        assert!(
            !mq_contains(&cloud_rec, "q-rec-owned"),
            "RecoveryOwned MUST confirm [doc] mq removal on cloud: {cloud_rec:?}"
        );

        // (c) Deterministic `"stale-turn"` (`INV-6` P0-1): because `mq` was already atomically
        //     removed pre-RPC, NEVER delete `history`; instead promote `pending_apply -> pending`,
        //     publish `:meta.latestUserMsgId`, and fire `session/dispatch-turn` (Roost parity).
        let _ = rpc.take_calls();
        rpc.set_steer_reply(Ok(json!({
            "ok": true,
            "applied": false,
            "recoveryOwned": false,
            "disposition": "stale-turn"
        })));
        let res_stale: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "action": "steer",
                "machineId": "m-1",
                "turnId": "asst-loro-1",
                "messageId": "q-stale"
            }),
        )
        .await;
        assert_eq!(
            res_stale,
            ControlTurnResult::NotApplied {
                reason: Some("stale-turn".into()),
            }
        );
        let doc_c = read_doc_root(&doc).await;
        let stale_row = doc_c["history"]
            .as_array()
            .expect("history")
            .iter()
            .find(|e| e["id"] == "q-stale")
            .expect("stale-turn must promote Loro history to pending without deleting user prompt");
        assert_eq!(stale_row["status"], json!("pending"));
        assert!(
            !mq_contains(&doc_c, "q-stale"),
            "stale-turn must NOT keep q-stale in mq (atomically removed pre-RPC): {doc_c:?}"
        );
        assert!(doc_c["lodySteerLinks"].get("q-stale").is_some());
        assert!(doc_c["humanInputReceipts"].get("q-stale").is_some());
        let stale_calls = rpc.take_calls();
        assert!(
            stale_calls
                .iter()
                .any(|c| c.method == "session/dispatch-turn" && c.params["userTurnId"] == "q-stale"),
            "stale-turn promotion must fire session/dispatch-turn: {stale_calls:?}"
        );

        // (d) Provable `PreSend` error (`rpc_pre_send_timeout`, `INV-6` P0-1) -> mirrors Roost
        //     Branch c2: promotes `pending_apply -> pending`, publishes `:meta`, fires
        //     `session/dispatch-turn`, and returns `NotApplied("rpc_pre_send_timeout")`.
        rpc.set_steer_reply(Err(PortError::new(
            PortErrorKind::Unavailable,
            "rpc_pre_send_timeout",
        )));
        let res_presend: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "action": "steer",
                "machineId": "m-1",
                "turnId": "asst-loro-1",
                "messageId": "q-presend"
            }),
        )
        .await;
        assert_eq!(
            res_presend,
            ControlTurnResult::NotApplied {
                reason: Some("rpc_pre_send_timeout".into()),
            }
        );
        let doc_d = read_doc_root(&doc).await;
        let presend_row = doc_d["history"]
            .as_array()
            .expect("history")
            .iter()
            .find(|e| e["id"] == "q-presend")
            .expect("PreSend failure must promote Loro history to pending (zero prompt loss)");
        assert_eq!(presend_row["status"], json!("pending"));
        assert!(
            !mq_contains(&doc_d, "q-presend"),
            "PreSend promotion must NOT leave q-presend in mq: {doc_d:?}"
        );
        assert!(doc_d["lodySteerLinks"].get("q-presend").is_some());
        assert!(doc_d["humanInputReceipts"].get("q-presend").is_some());
        let presend_calls = rpc.take_calls();
        assert!(
            presend_calls
                .iter()
                .any(|c| c.method == "session/dispatch-turn"
                    && c.params["userTurnId"] == "q-presend"),
            "PreSend promotion must fire session/dispatch-turn: {presend_calls:?}"
        );

        // (e) `Applied` -> commits processing + `_lodyDeliveryKind: "steer"`, removes mq, AND confirms [doc] on cloud.
        rpc.set_steer_reply(Ok(json!({ "ok": true, "applied": true })));
        let res_applied: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid.0,
                "action": "steer",
                "machineId": "m-1",
                "turnId": "asst-loro-1",
                "messageId": "q-applied"
            }),
        )
        .await;
        assert_eq!(res_applied, ControlTurnResult::Applied);
        let cloud_applied = pull_cloud_doc().await;
        assert!(!mq_contains(&cloud_applied, "q-applied"));
        let applied_row = cloud_applied["history"]
            .as_array()
            .expect("cloud history")
            .iter()
            .find(|e| e["id"] == "q-applied")
            .expect("cloud applied steer row");
        assert_eq!(applied_row["status"], json!("processing"));
        assert_eq!(applied_row["read"], json!(true));
        assert_eq!(
            applied_row["inputConfig"]["_lodyDeliveryKind"],
            json!("steer")
        );
    });
}

// ===========================================================================
// Regression 5: P1 Finding #4 — Branch (c2) `inspect_remote_before_branch_c2_promotion`
// obeys `:meta` `steerTurnStatuses`, `steerOperationLedger`, `lastHandledUserMsgId`,
// and `missingHistoryUserMsgIds` without promoting Roost `pending_apply -> pending`
// ===========================================================================

#[test]
fn p1_branch_c2_inspect_obeys_meta_steer_and_settlement_state_without_promoting() {
    run_async_test(async {
        let dir_cli = make_temp_dir("reg-p1-c2-cli");
        let dir_daemon = make_temp_dir("reg-p1-c2-daemon");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-reg-p1-c2".into());
        let sid = SessionId("95555555-5555-4555-8555-555555555501".into());
        let rpc = Arc::new(RecordingRpcPort::new());

        let (_eng_d, client_d, rt_d, e2ee_d) = start_plaintext_runtime(
            &dir_daemon,
            Arc::clone(&cloud),
            [0x55; 32],
            Arc::new(RecordingRpcPort::new()),
        )
        .await;
        e2ee_d.set_plaintext(&ws);
        attach_workspace(&rt_d, &ws).await;
        let ns_d = client_d.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns_d, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_session_meta(&ns_d, &sid, "m-1", "roost", "cfg-1").await;
        let _ = session_doc(&ns_d, &sid)
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["session", "id"], "value": sid.0 }])).0,
                None,
            )
            .await
            .expect("seed doc");
        let _ = seal_roost_turn(
            &ns_d.roost(session_roost_id(&ws, &sid)),
            [0x55; 32],
            "message",
            "asst-c2",
            "primary",
            json!({
                "id": "asst-c2",
                "role": "assistant",
                "userTurnId": "u-0",
                "timestamp": "2026-12-19T00:00:00Z",
                "items": [{ "type": "text", "text": "active" }],
                "finished": false
            }),
            Vec::new(),
        )
        .await;
        sync_rooms(
            &ns_d,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
        )
        .await;
        sync_roost(&ns_d, &ws, &sid).await;

        let (_eng_c, client_c, rt_c, e2ee_c) =
            start_plaintext_runtime(&dir_cli, Arc::clone(&cloud), [0x66; 32], Arc::clone(&rpc))
                .await;
        e2ee_c.set_plaintext(&ws);
        attach_workspace(&rt_c, &ws).await;
        let ns_c = client_c.namespace(&ws.0, NamespaceConfig::default());
        let roost_c = ns_c.roost(session_roost_id(&ws, &sid));
        let _ = open_and_read_projected_session(&rt_c, &ws, &sid).await;

        let meta_hook = |field_updates: Vec<(&'static str, Value)>| -> SteerHook {
            let ns_daemon = ns_d.clone();
            let doc_id = session_doc_id(&sid);
            Arc::new(move |_params: Value| {
                let n = ns_daemon.clone();
                let did = doc_id.clone();
                let updates = field_updates.clone();
                Box::pin(async move {
                    let ops = updates
                        .into_iter()
                        .map(|(k, v)| set_doc_meta_field(&did, k, wire_val(&v)))
                        .collect();
                    n.meta().batch(ops, None).await.expect("daemon meta batch");
                    sync_rooms(&n, vec![RoomKey::meta()]).await;
                    Ok(json!({
                        "ok": true,
                        "applied": false,
                        "recoveryOwned": false,
                        "disposition": "no-active-turn"
                    }))
                })
            })
        };

        // 5a: `:meta.steerTurnStatuses[u] = "delivery_unknown"` + ledger `delivery: "unknown"`
        rpc.set_steer_hook(meta_hook(vec![
            (
                "steerTurnStatuses",
                json!({ "u-c2-unk": "delivery_unknown" }),
            ),
            (
                "steerOperationLedger",
                json!({
                    "steer:u-c2-unk": {
                        "phase": "dispatched",
                        "delivery": "unknown",
                        "cancellationPolicy": "promote",
                        "status": "delivery_unknown"
                    }
                }),
            ),
        ]));
        rpc.take_calls();
        let res_a: SendTurnResult = call_rpc(
            &rt_c,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-c2-unk", "machineId": "m-1", "text": "c2 unk", "guide": true }),
        )
        .await;
        assert_eq!(
            res_a,
            SendTurnResult::Unknown {
                id: "u-c2-unk".into(),
                reason: Some("steer_outcome_unknown".into()),
            }
        );
        assert_eq!(
            count_state_patches_for(&read_all_roost_turns(&roost_c).await, "u-c2-unk"),
            0
        );
        assert!(
            !rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/dispatch-turn")
        );

        // 5b: `:meta.steerOperationLedger["steer:u-c2-pres"]` has `cancellationPolicy: "preserve"`
        rpc.set_steer_hook(meta_hook(vec![(
            "steerOperationLedger",
            json!({
                "steer:u-c2-pres": {
                    "phase": "settled",
                    "delivery": "not_applied",
                    "cancellationPolicy": "preserve",
                    "status": "pending"
                }
            }),
        )]));
        rpc.take_calls();
        let res_b: SendTurnResult = call_rpc(
            &rt_c,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-c2-pres", "machineId": "m-1", "text": "c2 pres", "guide": true }),
        )
        .await;
        assert_eq!(
            res_b,
            SendTurnResult::Unknown {
                id: "u-c2-pres".into(),
                reason: Some("canceled".into()),
            }
        );
        assert_eq!(
            count_state_patches_for(&read_all_roost_turns(&roost_c).await, "u-c2-pres"),
            0
        );
        assert!(
            !rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/dispatch-turn")
        );

        // 5c: `:meta.lastHandledUserMsgId == "u-c2-handled"` -> Accepted (already settled), 0 promote
        rpc.set_steer_hook(meta_hook(vec![(
            "lastHandledUserMsgId",
            json!("u-c2-handled"),
        )]));
        rpc.take_calls();
        let res_c: SendTurnResult = call_rpc(
            &rt_c,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-c2-handled", "machineId": "m-1", "text": "c2 handled", "guide": true }),
        )
        .await;
        assert_eq!(
            res_c,
            SendTurnResult::Accepted {
                id: "u-c2-handled".into(),
                rpc_accepted: Some(true),
            }
        );
        assert_eq!(
            count_state_patches_for(&read_all_roost_turns(&roost_c).await, "u-c2-handled"),
            0
        );
        assert!(
            !rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/dispatch-turn")
        );

        // 5d: `:meta.missingHistoryUserMsgIds["u-c2-missing"] == true` -> terminal Unknown, 0 promote
        rpc.set_steer_hook(meta_hook(vec![(
            "missingHistoryUserMsgIds",
            json!({ "u-c2-missing": true }),
        )]));
        rpc.take_calls();
        let res_d: SendTurnResult = call_rpc(
            &rt_c,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-c2-missing", "machineId": "m-1", "text": "c2 missing", "guide": true }),
        )
        .await;
        assert_eq!(
            res_d,
            SendTurnResult::Unknown {
                id: "u-c2-missing".into(),
                reason: Some("missing_history".into()),
            }
        );
        assert_eq!(
            count_state_patches_for(&read_all_roost_turns(&roost_c).await, "u-c2-missing"),
            0
        );
        assert!(
            !rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/dispatch-turn")
        );
    });
}

// ===========================================================================
// Regression 6: Round-2 P1-1 — Cold/transient `:meta` 503 & 403 during
// `handle_send_turn` (`load_session_meta_for_write` AND `assert_roost_write_allowed`)
// map to retryable `NotSent("session_not_ready")` / canonical `NotSent("workspace_read_only")`
// ===========================================================================

#[test]
fn r2_p1_1_cold_meta_503_and_403_in_send_turn_map_to_canonical_not_sent() {
    run_async_test(async {
        let dir_seed = make_temp_dir("reg-r2-p1-1-seed");
        let dir_cold = make_temp_dir("reg-r2-p1-1-cold");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-reg-r2-p1-1".into());
        let sid = SessionId("96666666-6666-4666-8666-666666666601".into());

        // Seed remote Roost session via peer runtime.
        let (_eng_s, client_s, rt_s, e2ee_s) = start_plaintext_runtime(
            &dir_seed,
            Arc::clone(&cloud),
            [0x61; 32],
            Arc::new(RecordingRpcPort::new()),
        )
        .await;
        e2ee_s.set_plaintext(&ws);
        attach_workspace(&rt_s, &ws).await;
        let ns_s = client_s.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns_s, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_session_meta(&ns_s, &sid, "m-1", "roost", "cfg-1").await;
        let _ = session_doc(&ns_s, &sid)
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["session", "id"], "value": sid.0 }])).0,
                None,
            )
            .await
            .expect("seed doc");
        sync_rooms(
            &ns_s,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid))],
        )
        .await;

        // Cold client has NO local `:meta` yet.
        let rpc_cold = Arc::new(RecordingRpcPort::new());
        let (_eng_c, client_c, rt_c, e2ee_c) = start_plaintext_runtime(
            &dir_cold,
            Arc::clone(&cloud),
            [0x62; 32],
            Arc::clone(&rpc_cold),
        )
        .await;
        e2ee_c.set_plaintext(&ws);
        attach_workspace(&rt_c, &ws).await;
        let ns_c = client_c.namespace(&ws.0, NamespaceConfig::default());

        // Path A (`load_session_meta_for_write`): `:meta` 503 -> `NotSent { reason: "session_not_ready" }`.
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Retryable))
            .await;
        let cold_503: SendTurnResult = call_rpc(
            &rt_c,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-meta-cold-503", "machineId": "m-1", "text": "cold meta 503" }),
        )
        .await;
        assert_eq!(
            cold_503,
            SendTurnResult::NotSent {
                id: Some("u-meta-cold-503".into()),
                reason: "session_not_ready".into(),
            }
        );

        // Path A (`load_session_meta_for_write`): `:meta` 403 -> `NotSent { reason: "workspace_read_only" }`.
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Forbidden))
            .await;
        let cold_403: SendTurnResult = call_rpc(
            &rt_c,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-meta-cold-403", "machineId": "m-1", "text": "cold meta 403" }),
        )
        .await;
        assert_eq!(
            cold_403,
            SendTurnResult::NotSent {
                id: Some("u-meta-cold-403".into()),
                reason: "workspace_read_only".into(),
            }
        );

        // Hydrate `:meta` cleanly so client enters `assert_roost_write_allowed` (Path B).
        cloud.set_sticky_fault(SimOp::Any, "%3Ameta", None).await;
        drop(
            ns_c.meta()
                .read(loro_repo_client::ReadMode::LocalOnly)
                .await,
        );
        sync_rooms(&ns_c, vec![RoomKey::meta()]).await;

        // Path B (`assert_roost_write_allowed`): `:meta` 503 -> `NotSent { reason: "session_not_ready" }`.
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Retryable))
            .await;
        let warm_503: SendTurnResult = call_rpc(
            &rt_c,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-meta-warm-503", "machineId": "m-1", "text": "warm meta 503", "guide": true }),
        )
        .await;
        assert_eq!(
            warm_503,
            SendTurnResult::NotSent {
                id: Some("u-meta-warm-503".into()),
                reason: "session_not_ready".into(),
            }
        );

        // Path B (`assert_roost_write_allowed`): `:meta` 403 -> `NotSent { reason: "workspace_read_only" }`.
        cloud
            .set_sticky_fault(SimOp::Any, "%3Ameta", Some(SimFault::Forbidden))
            .await;
        let warm_403: SendTurnResult = call_rpc(
            &rt_c,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-meta-warm-403", "machineId": "m-1", "text": "warm meta 403", "guide": true }),
        )
        .await;
        assert_eq!(
            warm_403,
            SendTurnResult::NotSent {
                id: Some("u-meta-warm-403".into()),
                reason: "workspace_read_only".into(),
            }
        );
        assert!(rpc_cold.take_calls().is_empty());
        assert!(
            read_all_roost_turns(&ns_c.roost(session_roost_id(&ws, &sid)))
                .await
                .is_empty()
        );
    });
}

// ===========================================================================
// Regression 7: Round-2 P1-2 — Loro `sendTurn(guide=true)` NEVER writes
// `:meta.steerTurnStatuses`, promotes `pending_apply -> processing` +
// `_lodyDeliveryKind: "steer"` on `applied == true`, promotes to `pending` on
// proven non-execution, and returns `Unknown` (NOT `Uploaded(awaiting_guide=true)`)
// with receipt `"unknown"` on post-send timeout / `delivery-unknown`
// ===========================================================================

#[test]
fn r2_p1_2_loro_send_turn_guide_never_writes_meta_steer_statuses_and_classifies_rpc_outcomes() {
    run_async_test(async {
        let dir = make_temp_dir("reg-r2-p1-2-loro-guide");
        let dir_peer = make_temp_dir("reg-r2-p1-2-loro-peer");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-reg-r2-p1-2".into());
        let sid = SessionId("97777777-7777-4777-8777-777777777701".into());
        let rpc = Arc::new(RecordingRpcPort::new());

        let (_eng, client, rt, e2ee) =
            start_plaintext_runtime(&dir, Arc::clone(&cloud), [0x63; 32], Arc::clone(&rpc)).await;
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns, &ws, "m-1", json!({}), "cfg-1").await;
        seed_session_meta(&ns, &sid, "m-1", "loro", "cfg-1").await;

        let doc = session_doc(&ns, &sid);
        let _ = doc
            .apply_patch(
                wire_patch(json!([
                    { "op": "set", "path": ["session", "id"], "value": sid.0 },
                    { "op": "set", "path": ["history"], "value": [{
                        "id": "asst-loro-guide",
                        "role": "assistant",
                        "userTurnId": "u-0",
                        "timestamp": "2026-12-19T00:00:00Z",
                        "items": [{ "type": "text", "text": "running" }],
                        "finished": false
                    }]}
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

        let (_eng_p, client_p, rt_p, e2ee_p) = start_plaintext_runtime(
            &dir_peer,
            Arc::clone(&cloud),
            [0x64; 32],
            Arc::new(RecordingRpcPort::new()),
        )
        .await;
        e2ee_p.set_plaintext(&ws);
        attach_workspace(&rt_p, &ws).await;
        let ns_p = client_p.namespace(&ws.0, NamespaceConfig::default());
        let peer_doc = session_doc(&ns_p, &sid);

        // (a) `applied == true` -> promotes `history` `pending_apply -> processing` + `read: true`
        //     + `inputConfig._lodyDeliveryKind = "steer"` on cloud AND NEVER writes `:meta.steerTurnStatuses`.
        rpc.set_steer_reply(Ok(json!({ "ok": true, "applied": true })));
        let res_applied: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-lg-applied", "machineId": "m-1", "text": "steer applied", "guide": true }),
        )
        .await;
        assert_eq!(
            res_applied,
            SendTurnResult::Accepted {
                id: "u-lg-applied".into(),
                rpc_accepted: Some(true),
            }
        );
        let meta_after_a = load_session_meta_fields(&ns, &sid).await.expect("meta");
        assert!(
            !meta_after_a.contains_key("steerTurnStatuses"),
            "Loro sendTurn(guide=true) must NEVER write daemon-owned :meta.steerTurnStatuses: {meta_after_a:?}"
        );
        drop(
            peer_doc
                .read(Vec::new(), loro_repo_client::ReadMode::LocalOnly)
                .await,
        );
        ns_p.sync_rooms(
            vec![RoomKey::doc(session_doc_id(&sid))],
            Some("default"),
            true,
        )
        .await
        .expect("peer pull doc");
        let cloud_after_a = read_doc_root(&peer_doc).await;
        let applied_row = cloud_after_a["history"]
            .as_array()
            .expect("cloud history")
            .iter()
            .find(|e| e["id"] == "u-lg-applied")
            .expect("u-lg-applied row on cloud");
        assert_eq!(applied_row["status"], json!("processing"));
        assert_eq!(applied_row["read"], json!(true));
        assert_eq!(
            applied_row["inputConfig"]["_lodyDeliveryKind"],
            json!("steer")
        );

        // (b) Post-send timeout -> returns `SendTurnResult::Unknown` (NOT `Uploaded(awaiting_guide=true)`),
        //     receipt `"unknown"`, NEVER writes `:meta.steerTurnStatuses`.
        rpc.set_steer_reply(Err(PortError::new(PortErrorKind::Timeout, "rpc_timeout")));
        let res_timeout: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-lg-timeout", "machineId": "m-1", "text": "steer timeout", "guide": true }),
        )
        .await;
        assert_eq!(
            res_timeout,
            SendTurnResult::Unknown {
                id: "u-lg-timeout".into(),
                reason: Some("steer_outcome_unknown".into()),
            }
        );
        assert!(
            !load_session_meta_fields(&ns, &sid)
                .await
                .expect("meta")
                .contains_key("steerTurnStatuses")
        );
        let snap_timeout = open_and_read_projected_session(&rt, &ws, &sid).await;
        let entry_timeout = snap_timeout["entries"]
            .as_array()
            .expect("entries")
            .iter()
            .find(|e| e["id"] == "u-lg-timeout")
            .expect("timeout entry");
        assert_eq!(entry_timeout["delivery"].as_str(), Some("unknown"));

        // (c) `delivery-unknown` (`recoveryOwned: false`) -> returns `SendTurnResult::Unknown`, receipt `"unknown"`.
        rpc.set_steer_reply(Ok(json!({
            "ok": true,
            "applied": false,
            "recoveryOwned": false,
            "disposition": "delivery-unknown"
        })));
        let res_unk: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-lg-deliv-unk", "machineId": "m-1", "text": "steer unk", "guide": true }),
        )
        .await;
        assert_eq!(
            res_unk,
            SendTurnResult::Unknown {
                id: "u-lg-deliv-unk".into(),
                reason: Some("steer_outcome_unknown".into()),
            }
        );
        let snap_unk = open_and_read_projected_session(&rt, &ws, &sid).await;
        let entry_unk = snap_unk["entries"]
            .as_array()
            .expect("entries")
            .iter()
            .find(|e| e["id"] == "u-lg-deliv-unk")
            .expect("deliv-unk entry");
        assert_eq!(entry_unk["delivery"].as_str(), Some("unknown"));

        // (d) `recoveryOwned: true, disposition: "busy"` -> `Uploaded { awaiting_guide: Some(true) }`,
        //     receipt `"waiting"`, NO `:meta.steerTurnStatuses`.
        rpc.set_steer_reply(Ok(json!({
            "ok": true,
            "applied": false,
            "recoveryOwned": true,
            "disposition": "busy"
        })));
        let res_rec: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-lg-rec-owned", "machineId": "m-1", "text": "steer rec", "guide": true }),
        )
        .await;
        assert_eq!(
            res_rec,
            SendTurnResult::Uploaded {
                id: "u-lg-rec-owned".into(),
                reason: Some("busy".into()),
                awaiting_guide: Some(true),
            }
        );
        assert!(
            !load_session_meta_fields(&ns, &sid)
                .await
                .expect("meta")
                .contains_key("steerTurnStatuses")
        );

        // (e) Proven non-execution (`recoveryOwned: false, disposition: "stale-turn"`):
        //     promotes `history` `pending_apply -> pending` (`read: false`, strips `_lodyDeliveryKind`),
        //     updates `:meta.latestUserMsgId`, fires `session/dispatch-turn`, STILL zero `steerTurnStatuses`.
        rpc.set_steer_reply(Ok(json!({
            "ok": true,
            "applied": false,
            "recoveryOwned": false,
            "disposition": "stale-turn"
        })));
        rpc.take_calls();
        let res_promo: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "u-lg-promote", "machineId": "m-1", "text": "steer promote", "guide": true }),
        )
        .await;
        assert_eq!(
            res_promo,
            SendTurnResult::Accepted {
                id: "u-lg-promote".into(),
                rpc_accepted: Some(true),
            }
        );
        let calls_promo = rpc.take_calls();
        assert!(
            calls_promo
                .iter()
                .any(|c| c.method == "session/dispatch-turn"),
            "proven non-execution promotion must trigger dispatch-turn: {calls_promo:?}"
        );
        let doc_promo = read_doc_root(&doc).await;
        let promo_row = doc_promo["history"]
            .as_array()
            .expect("history")
            .iter()
            .find(|e| e["id"] == "u-lg-promote")
            .expect("promoted row");
        assert_eq!(promo_row["status"], json!("pending"));
        assert_eq!(promo_row["read"], json!(false));
        assert!(
            promo_row["inputConfig"].get("_lodyDeliveryKind").is_none(),
            "promoted row must not carry _lodyDeliveryKind: {promo_row:?}"
        );
        let meta_promo = load_session_meta_fields(&ns, &sid).await.expect("meta");
        assert_eq!(
            meta_promo.get("latestUserMsgId"),
            Some(&Value::String("u-lg-promote".into()))
        );
        assert!(!meta_promo.contains_key("steerTurnStatuses"));
    });
}

// ===========================================================================
// Regression 8: Round-3 P1-1 — Real-daemon `recoveryOwned: true` with
// `delivery-unknown` / `promotion-failed` / `error` across Roost & Loro
// `sendTurn(guide=true)` and `controlTurn(steer)`
// ===========================================================================

#[test]
fn r3_p1_1_recovery_owned_true_dispositions_across_roost_and_loro_guide_and_steer() {
    run_async_test(async {
        let dir = make_temp_dir("reg-r3-p1-1-steer-disp");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-reg-r3-p1-1".into());
        let sid_roost = SessionId("98888888-8888-4888-8888-888888888801".into());
        let sid_loro = SessionId("98888888-8888-4888-8888-888888888802".into());
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_eng, client, rt, e2ee) =
            start_plaintext_runtime(&dir, Arc::clone(&cloud), [0x51; 32], Arc::clone(&rpc)).await;
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;

        // -------------------------------------------------------------------
        // Part A: Roost `sendTurn(guide=true)` & `controlTurn(steer)`
        // -------------------------------------------------------------------
        seed_session_meta(&ns, &sid_roost, "m-1", "roost", "cfg-1").await;
        let roost = ns.roost(session_roost_id(&ws, &sid_roost));
        let _ = seal_roost_turn(
            &roost,
            [0x61; 32],
            "message",
            "asst-r-active",
            "primary",
            json!({
                "id": "asst-r-active",
                "role": "assistant",
                "status": "processing",
                "finished": false,
                "items": []
            }),
            Vec::new(),
        )
        .await;
        let doc_roost = session_doc(&ns, &sid_roost);
        let mq_item = |id: &str, text: &str| {
            json!({
                "userTurnId": id, "userId": "user-1", "task": text,
                "acpSessionConfig": { "prompt": text, "cliType": "builtin", "agentType": "claude-code" }
            })
        };
        let mq_contains = |root: &Value, id: &str| {
            root["mq"]
                .as_array()
                .is_some_and(|a| a.iter().any(|m| m["userTurnId"].as_str() == Some(id)))
        };
        let _ = doc_roost
            .apply_patch(
                wire_patch(json!([{
                    "op": "set", "path": ["mq"],
                    "value": [mq_item("q-r-du", "roost steer du"), mq_item("q-r-err", "roost steer err"), mq_item("q-r-pf", "roost steer pf")]
                }]))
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
                RoomKey::new(
                    loro_repo_client::loro_repo_types::RoomKind::RoostStream,
                    session_roost_id(&ws, &sid_roost),
                ),
            ],
        )
        .await;
        let _ = open_and_read_projected_session(&rt, &ws, &sid_roost).await;

        // A1. Roost `sendTurn(guide=true)` with real-daemon `recoveryOwned: true` + `delivery-unknown` / `error`:
        // MUST fail closed to `SendTurnResult::Unknown("steer_outcome_unknown")`, NOT `Uploaded(awaiting_guide=true)`!
        for (turn_id, disp) in [
            ("u-r-guide-du", "delivery-unknown"),
            ("u-r-guide-err", "error"),
        ] {
            rpc.take_calls();
            rpc.set_steer_reply(Ok(json!({
                "ok": true,
                "applied": false,
                "recoveryOwned": true,
                "disposition": disp
            })));
            let res: SendTurnResult = call_rpc(
                &rt,
                &ws,
                "sendTurn",
                json!({
                    "sessionId": sid_roost.0,
                    "id": turn_id,
                    "machineId": "m-1",
                    "text": format!("roost guide {disp}"),
                    "guide": true
                }),
            )
            .await;
            assert_eq!(
                res,
                SendTurnResult::Unknown {
                    id: turn_id.into(),
                    reason: Some("steer_outcome_unknown".into()),
                },
                "Roost guide with recoveryOwned:true + {disp} must return Unknown, not Uploaded"
            );
            assert!(
                !rpc.take_calls()
                    .iter()
                    .any(|c| c.method == "session/dispatch-turn"),
                "Roost guide {disp} must NOT dispatch-turn"
            );
            let turns = read_all_roost_turns(&roost).await;
            assert_eq!(
                count_state_patches_for(&turns, turn_id),
                0,
                "Roost guide {disp} must NOT write Branch (c2) promotion state patch"
            );
            let snap = open_and_read_projected_session(&rt, &ws, &sid_roost).await;
            let entry = snap["entries"]
                .as_array()
                .expect("entries")
                .iter()
                .find(|e| e["id"] == turn_id)
                .expect("projected guide entry");
            assert_eq!(entry["delivery"].as_str(), Some("unknown"));
        }

        // A2. Roost `sendTurn(guide=true)` with real-daemon `recoveryOwned: true` + `promotion-failed`:
        // MUST execute Branch (c2) promotion (`state: pending_apply -> pending`, `:meta`, `dispatch-turn`)!
        rpc.take_calls();
        rpc.set_steer_reply(Ok(json!({
            "ok": true,
            "applied": false,
            "recoveryOwned": true,
            "disposition": "promotion-failed"
        })));
        let res_r_pf: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_roost.0,
                "id": "u-r-guide-pf",
                "machineId": "m-1",
                "text": "roost guide pf",
                "guide": true
            }),
        )
        .await;
        assert_eq!(
            res_r_pf,
            SendTurnResult::Accepted {
                id: "u-r-guide-pf".into(),
                rpc_accepted: Some(true),
            },
            "Roost guide with recoveryOwned:true + promotion-failed must promote via Branch (c2)"
        );
        assert!(
            rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/dispatch-turn"),
            "Roost guide promotion-failed must dispatch-turn after Branch (c2) promotion"
        );
        let turns_r_pf = read_all_roost_turns(&roost).await;
        assert_eq!(count_state_patches_for(&turns_r_pf, "u-r-guide-pf"), 1);
        assert_eq!(
            load_session_meta_fields(&ns, &sid_roost)
                .await
                .expect("meta")
                .get("latestUserMsgId"),
            Some(&Value::String("u-r-guide-pf".into()))
        );

        // A3. Roost `controlTurn(steer)` with `recoveryOwned: true` + `delivery-unknown` / `error` / `promotion-failed`:
        for (mq_id, disp) in [("q-r-du", "delivery-unknown"), ("q-r-err", "error")] {
            rpc.take_calls();
            rpc.set_steer_reply(Ok(json!({
                "ok": true,
                "applied": false,
                "recoveryOwned": true,
                "disposition": disp
            })));
            let res: ControlTurnResult = call_rpc(
                &rt,
                &ws,
                "controlTurn",
                json!({
                    "sessionId": sid_roost.0,
                    "machineId": "m-1",
                    "action": "steer",
                    "turnId": "asst-r-active",
                    "messageId": mq_id
                }),
            )
            .await;
            assert_eq!(
                res,
                ControlTurnResult::NotApplied {
                    reason: Some("steer_outcome_unknown".into()),
                },
                "Roost controlTurn(steer) recoveryOwned:true + {disp} must return steer_outcome_unknown"
            );
            assert!(
                !rpc.take_calls()
                    .iter()
                    .any(|c| c.method == "session/dispatch-turn")
            );
            let turns = read_all_roost_turns(&roost).await;
            assert_eq!(count_state_patches_for(&turns, mq_id), 0);
        }

        rpc.take_calls();
        rpc.set_steer_reply(Ok(json!({
            "ok": true,
            "applied": false,
            "recoveryOwned": true,
            "disposition": "promotion-failed"
        })));
        let res_r_ctrl_pf: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid_roost.0,
                "machineId": "m-1",
                "action": "steer",
                "turnId": "asst-r-active",
                "messageId": "q-r-pf"
            }),
        )
        .await;
        assert_eq!(
            res_r_ctrl_pf,
            ControlTurnResult::NotApplied {
                reason: Some("promotion-failed".into()),
            }
        );
        assert!(
            rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/dispatch-turn"),
            "Roost controlTurn(steer) recoveryOwned:true + promotion-failed must promote & dispatch-turn"
        );
        let turns_r_ctrl_pf = read_all_roost_turns(&roost).await;
        assert_eq!(count_state_patches_for(&turns_r_ctrl_pf, "q-r-pf"), 1);
        assert_eq!(
            load_session_meta_fields(&ns, &sid_roost)
                .await
                .expect("meta")
                .get("latestUserMsgId"),
            Some(&Value::String("q-r-pf".into()))
        );

        // -------------------------------------------------------------------
        // Part B: Loro `sendTurn(guide=true)` & `controlTurn(steer)`
        // -------------------------------------------------------------------
        seed_session_meta(&ns, &sid_loro, "m-1", "loro", "cfg-1").await;
        let doc_loro = session_doc(&ns, &sid_loro);
        let _ = doc_loro
            .apply_patch(
                wire_patch(json!([
                    {
                        "op": "set", "path": ["history"],
                        "value": [{ "id": "asst-l-active", "role": "assistant", "status": "processing", "finished": false, "items": [] }]
                    },
                    {
                        "op": "set", "path": ["mq"],
                        "value": [mq_item("q-l-du", "loro steer du"), mq_item("q-l-err", "loro steer err"), mq_item("q-l-pf", "loro steer pf")]
                    }
                ]))
                .0,
                None,
            )
            .await
            .expect("seed loro doc");
        sync_rooms(
            &ns,
            vec![RoomKey::meta(), RoomKey::doc(session_doc_id(&sid_loro))],
        )
        .await;
        let _ = open_and_read_projected_session(&rt, &ws, &sid_loro).await;

        // B1. Loro `sendTurn(guide=true)` with `recoveryOwned: true` + `delivery-unknown` / `error`:
        for (turn_id, disp) in [
            ("u-l-guide-du", "delivery-unknown"),
            ("u-l-guide-err", "error"),
        ] {
            rpc.take_calls();
            rpc.set_steer_reply(Ok(json!({
                "ok": true,
                "applied": false,
                "recoveryOwned": true,
                "disposition": disp
            })));
            let res: SendTurnResult = call_rpc(
                &rt,
                &ws,
                "sendTurn",
                json!({
                    "sessionId": sid_loro.0,
                    "id": turn_id,
                    "machineId": "m-1",
                    "text": format!("loro guide {disp}"),
                    "guide": true
                }),
            )
            .await;
            assert_eq!(
                res,
                SendTurnResult::Unknown {
                    id: turn_id.into(),
                    reason: Some("steer_outcome_unknown".into()),
                },
                "Loro guide with recoveryOwned:true + {disp} must return Unknown, not Uploaded"
            );
            assert!(
                !rpc.take_calls()
                    .iter()
                    .any(|c| c.method == "session/dispatch-turn")
            );
            let snap = open_and_read_projected_session(&rt, &ws, &sid_loro).await;
            let entry = snap["entries"]
                .as_array()
                .expect("entries")
                .iter()
                .find(|e| e["id"] == turn_id)
                .expect("projected loro guide entry");
            assert_eq!(entry["delivery"].as_str(), Some("unknown"));
        }

        // B2. Loro `sendTurn(guide=true)` with `recoveryOwned: true` + `promotion-failed`:
        rpc.take_calls();
        rpc.set_steer_reply(Ok(json!({
            "ok": true,
            "applied": false,
            "recoveryOwned": true,
            "disposition": "promotion-failed"
        })));
        let res_l_pf: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_loro.0,
                "id": "u-l-guide-pf",
                "machineId": "m-1",
                "text": "loro guide pf",
                "guide": true
            }),
        )
        .await;
        assert_eq!(
            res_l_pf,
            SendTurnResult::Accepted {
                id: "u-l-guide-pf".into(),
                rpc_accepted: Some(true),
            },
            "Loro guide with recoveryOwned:true + promotion-failed must promote to pending & dispatch"
        );
        assert!(
            rpc.take_calls()
                .iter()
                .any(|c| c.method == "session/dispatch-turn")
        );
        let doc_l_pf = read_doc_root(&doc_loro).await;
        let row_l_pf = doc_l_pf["history"]
            .as_array()
            .expect("history")
            .iter()
            .find(|e| e["id"] == "u-l-guide-pf")
            .expect("promoted loro row");
        assert_eq!(row_l_pf["status"], json!("pending"));
        assert_eq!(
            load_session_meta_fields(&ns, &sid_loro)
                .await
                .expect("meta")
                .get("latestUserMsgId"),
            Some(&Value::String("u-l-guide-pf".into()))
        );

        // B3. Loro `controlTurn(steer)` with `recoveryOwned: true` + `delivery-unknown` / `error`:
        // MUST preserve history + remove `mq` + return `NotApplied("steer_outcome_unknown")`.
        for (mq_id, disp) in [("q-l-du", "delivery-unknown"), ("q-l-err", "error")] {
            rpc.set_steer_reply(Ok(json!({
                "ok": true,
                "applied": false,
                "recoveryOwned": true,
                "disposition": disp
            })));
            let res: ControlTurnResult = call_rpc(
                &rt,
                &ws,
                "controlTurn",
                json!({
                    "sessionId": sid_loro.0,
                    "machineId": "m-1",
                    "action": "steer",
                    "turnId": "asst-l-active",
                    "messageId": mq_id
                }),
            )
            .await;
            assert_eq!(
                res,
                ControlTurnResult::NotApplied {
                    reason: Some("steer_outcome_unknown".into()),
                }
            );
            let root = read_doc_root(&doc_loro).await;
            assert!(
                root["history"]
                    .as_array()
                    .expect("history")
                    .iter()
                    .any(|e| e["id"] == mq_id),
                "Loro controlTurn(steer) recoveryOwned:true + {disp} must preserve history"
            );
            assert!(
                !mq_contains(&root, mq_id),
                "Loro controlTurn(steer) recoveryOwned:true + {disp} must remove mq"
            );
        }

        // B4. Loro `controlTurn(steer)` with `recoveryOwned: true` + `promotion-failed`:
        // MUST NEVER roll back `promotion-failed` or coexist `mq`+`history` — removes `q-l-pf`
        // from `mq`, promotes `history` to `"pending"`, repairs `:meta.latestUserMsgId`, and fires
        // `session/dispatch-turn` (`#479` P1-2).
        let _ = rpc.take_calls();
        rpc.set_steer_reply(Ok(json!({
            "ok": true,
            "applied": false,
            "recoveryOwned": true,
            "disposition": "promotion-failed"
        })));
        let res_l_ctrl_pf: ControlTurnResult = call_rpc(
            &rt,
            &ws,
            "controlTurn",
            json!({
                "sessionId": sid_loro.0,
                "machineId": "m-1",
                "action": "steer",
                "turnId": "asst-l-active",
                "messageId": "q-l-pf"
            }),
        )
        .await;
        assert_eq!(
            res_l_ctrl_pf,
            ControlTurnResult::NotApplied {
                reason: Some("promotion-failed".into()),
            }
        );
        let root_after_pf = read_doc_root(&doc_loro).await;
        assert!(
            root_after_pf["history"]
                .as_array()
                .expect("history")
                .iter()
                .any(|e| e["id"] == "q-l-pf" && e["status"] == "pending"),
            "Loro controlTurn(steer) promotion-failed must promote history to pending"
        );
        assert!(
            !mq_contains(&root_after_pf, "q-l-pf"),
            "Loro controlTurn(steer) promotion-failed must remove mq item (0 mq+history coexistence)"
        );
        let pf_calls = rpc.take_calls();
        assert!(
            pf_calls
                .iter()
                .any(|c| c.method == "session/dispatch-turn" && c.params["userTurnId"] == "q-l-pf"),
            "Loro controlTurn(steer) promotion-failed must fire session/dispatch-turn: {pf_calls:?}"
        );

        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// Regression 9: Round-3 P1-3 — Real `LoroE2eeRuntimeEngine` pre-write signing:
//   (a) cold encrypted Loro `Unavailable("e2ee_intent_ledger_unverified: ...")`
//       -> `SendTurnResult::NotSent { reason: "session_not_ready" }`
//   (b) Roost `InvalidInput("e2ee_member_input_unsignable")`
//       -> `Err(InvalidInput)` (NOT retryable `"session_not_ready"`)
// ===========================================================================

#[test]
fn r3_p1_3_encrypted_send_turn_signing_loro_unverified_not_sent_and_roost_unsignable_invalid_input()
{
    run_async_test(async {
        use lody_client::e2ee::{ClientE2eeEngine, E2eeStateV2, VerifiedNamespaceEncryption};
        use lody_client::host_bridge::ClientHostBridge;
        use lody_client::{
            ClientStartConfig, LodyClientPort, LodyClientRuntime, LoroE2eeRuntimeEngine,
        };
        use lody_core::{LodyControlBackend, ServerId};
        use lody_ports::{ClockPort, VirtualClock, WorkspaceSecurityMode};
        use loro_e2ee::{
            CustodyScope, E2eeBackend, E2eeStore as _, SimControlCloud, SqliteE2eeStore,
        };
        use loro_repo_client::ClientOptions;
        use loro_repo_engine::{
            ContentProtector, LodyKeyringProtector, RepoEngine, StreamsBackend,
        };

        let dir = make_temp_dir("reg-r3-p1-3-sign");
        let cloud = SimStreamsCloud::new();
        let e2ee_cloud = Arc::new(SimControlCloud::default());
        let ws = WorkspaceId("ws-reg-r3-p1-3".into());
        let sid_roost = SessionId("99999999-9999-4999-8999-999999999901".into());
        let sid_loro = SessionId("99999999-9999-4999-8999-999999999902".into());
        let rpc = Arc::new(RecordingRpcPort::new());
        let kek = Arc::new(MemKekPort::default());

        let protector: Arc<dyn ContentProtector> = Arc::new(LodyKeyringProtector::new());
        let engine = RepoEngine::open_dir_with_streams_backend(
            &dir,
            Some(protector),
            Arc::clone(&cloud) as Arc<dyn StreamsBackend>,
        )
        .expect("open encrypted RepoEngine");
        let client = engine.connect_in_process(ClientOptions::default());
        let profile = test_profile(Some("https://sim.streams.local".into()));
        let backend = Arc::new(TestBackend {
            profile: profile.clone(),
            user_id: "user-1".into(),
        });
        let bridge = Arc::new(TestHostBridge {
            rpc: Arc::clone(&rpc),
            kek: Arc::clone(&kek),
        });
        let store_path = dir.join("e2ee.sqlite3");
        let store = Arc::new(SqliteE2eeStore::open(&store_path).expect("open SqliteE2eeStore"));
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
        let e2ee = Arc::new(
            LoroE2eeRuntimeEngine::new(
                client.clone(),
                Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
                Arc::clone(&bridge) as Arc<dyn ClientHostBridge>,
                Arc::clone(&store) as Arc<dyn loro_e2ee::E2eeStore>,
                Arc::clone(&clock),
            )
            .with_blind_backend(Arc::clone(&e2ee_cloud) as Arc<dyn E2eeBackend>),
        );
        let rt = Arc::new(LodyClientRuntime::new(
            client.clone(),
            Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
            Arc::clone(&bridge) as Arc<dyn ClientHostBridge>,
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            Arc::clone(&clock),
        ));
        rt.start(ClientStartConfig {
            server_profile: profile.clone(),
            base_data_dir: dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start encrypted runtime");
        let _ = e2ee
            .execute_e2ee_command(
                &ws,
                "create_group",
                json!({ "userId": "user-1", "membershipId": hex::encode([0x88u8; 16]) }),
            )
            .await
            .expect("create real E2EE group");
        attach_workspace(&rt, &ws).await;

        let mode = e2ee.workspace_security_mode(&ws);
        let WorkspaceSecurityMode::Encrypted { ref genesis_hash } = mode else {
            panic!("expected Encrypted workspace mode: {mode:?}");
        };
        let ns_cfg = VerifiedNamespaceEncryption::from_security_mode(&ws, &mode)
            .expect("verified encryption config")
            .into_namespace_config(None);
        let ns = client.namespace(&ws.0, ns_cfg);

        seed_machine(
            &ns,
            &ws,
            "m-enc",
            json!({ "sessionHistory": 5, "e2eeRoostStreams": 1 }),
            "cfg-1",
        )
        .await;

        // Part A: Roost `InvalidInput("e2ee_member_input_unsignable")` -> propagates `Err(InvalidInput)`
        // (NOT mapped to retryable `SendTurnResult::NotSent { reason: "session_not_ready" }`).
        let roost_doc_id = session_doc_id(&sid_roost);
        ns.meta()
            .batch(
                vec![
                    loro_repo_client::loro_repo_types::FlockOp::Put {
                        key: flock_key(&["e", &roost_doc_id]),
                        value: wire_val(&json!(true)),
                    },
                    set_doc_meta_field(&roost_doc_id, "id", wire_val(&json!(sid_roost.0))),
                    set_doc_meta_field(&roost_doc_id, "machineId", wire_val(&json!("m-enc"))),
                    set_doc_meta_field(&roost_doc_id, "historyBackend", wire_val(&json!("roost"))),
                    // Invalid `cliType` makes `lody_core::is_member_signable_input` return `false`,
                    // causing real `LoroE2eeRuntimeEngine::internal_sign_turn` to return
                    // `PortErrorKind::InvalidInput("e2ee_member_input_unsignable")`.
                    set_doc_meta_field(
                        &roost_doc_id,
                        "cliType",
                        wire_val(&json!("unsupported-cli")),
                    ),
                ],
                None,
            )
            .await
            .expect("seed unsignable roost session meta");
        let doc_roost = session_doc(&ns, &sid_roost);
        let _ = doc_roost
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["mq"], "value": [] }])).0,
                None,
            )
            .await
            .expect("init roost doc");

        // Part B setup: valid encrypted Loro session (`historyBackend: "loro"`).
        seed_session_meta(&ns, &sid_loro, "m-enc", "loro", "cfg-1").await;
        let doc_loro = session_doc(&ns, &sid_loro);
        let _ = doc_loro
            .apply_patch(
                wire_patch(json!([{ "op": "set", "path": ["history"], "value": [] }])).0,
                None,
            )
            .await
            .expect("init loro doc");
        sync_rooms(
            &ns,
            vec![
                RoomKey::meta(),
                RoomKey::doc(session_doc_id(&sid_roost)),
                RoomKey::doc(session_doc_id(&sid_loro)),
            ],
        )
        .await;

        let unsignable_err = rt
            .runtime_call(
                Some(&ws),
                "sendTurn",
                json!({
                    "sessionId": sid_roost.0,
                    "id": "u-roost-unsignable",
                    "machineId": "m-enc",
                    "text": "cannot be member signed"
                }),
            )
            .await
            .expect_err("Roost e2ee_member_input_unsignable MUST return Err(InvalidInput)");
        assert_eq!(unsignable_err.kind, PortErrorKind::InvalidInput);
        assert_eq!(unsignable_err.message, "e2ee_member_input_unsignable");

        // Part B: Simulate cold encrypted Loro session before ledger tip verification completes:
        // clear `ledger_checkpoint_cbor` in real `SqliteE2eeStore` while runtime remains Unlocked
        // (`unseal_workspace_custody` reads `store.load(&scope)` fresh on every `sign_member_turn`).
        let mut group_id = [0u8; 32];
        let decoded = hex::decode(genesis_hash).expect("decode genesis_hash");
        group_id.copy_from_slice(&decoded);
        let scope = CustodyScope {
            server_id: ServerId::official_cloud().as_str().to_string(),
            group_id,
        };
        let mut stored = store
            .load(&scope)
            .await
            .expect("load stored custody")
            .expect("stored custody present");
        let prev_rev = stored.rev;
        stored.rev = prev_rev.saturating_add(1);
        stored.ledger_checkpoint_cbor.clear();
        let saved_rev = store
            .save_atomic(&scope, Some(prev_rev), &stored)
            .await
            .expect("clear checkpoint in SqliteE2eeStore");
        assert!(saved_rev > prev_rev, "checkpoint clear must advance rev");

        assert!(
            matches!(
                e2ee.state_v2(&ws).await.expect("state_v2"),
                Some(E2eeStateV2::Unlocked {
                    can_seal_writes: true,
                    ..
                })
            ),
            "engine without ledger checkpoint must still pass Unlocked write gate so sign_member_turn is hit"
        );
        // Prove real `LoroE2eeRuntimeEngine` returns `Unavailable("e2ee_intent_ledger_unverified: ...")`.
        let direct_sign_err = e2ee
            .execute_s5_rpc(
                "lodyInternal/signMemberTurn",
                json!({
                    "workspaceId": ws.0,
                    "targetMachineId": "m-enc",
                    "sessionId": sid_loro.0,
                    "messageId": "u-loro-probe",
                    "inputConfig": { "prompt": "probe", "cliType": "builtin", "agentType": "claude-code" }
                }),
            )
            .await
            .expect_err("real LoroE2eeRuntimeEngine must return e2ee_intent_ledger_unverified");
        assert_eq!(direct_sign_err.kind, PortErrorKind::Unavailable);
        assert!(
            direct_sign_err
                .message
                .starts_with("e2ee_intent_ledger_unverified"),
            "unexpected sign error: {direct_sign_err:?}"
        );

        let cold_res: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({
                "sessionId": sid_loro.0,
                "id": "u-loro-unverified",
                "machineId": "m-enc",
                "text": "hello encrypted loro before ledger verify"
            }),
        )
        .await;
        assert_eq!(
            cold_res,
            SendTurnResult::NotSent {
                reason: "session_not_ready".into(),
                id: Some("u-loro-unverified".into()),
            },
            "cold encrypted Loro e2ee_intent_ledger_unverified must return retryable NotSent(session_not_ready)"
        );
        let loro_root_after = read_doc_root(&doc_loro).await;
        assert!(
            !loro_root_after["history"]
                .as_array()
                .expect("history")
                .iter()
                .any(|e| e["id"] == "u-loro-unverified"),
            "failed pre-write Loro signing must write 0 history rows"
        );

        drop(std::fs::remove_dir_all(&dir));
    });
}

// ===========================================================================
// Regression 10: Round-3 P1-1 (#474) — `manageMessageQueue(remove|save)`
// retiring a burned item clears `lody_mc_supp_v1` `supp:*` on `Confirmed`
// AND immediately reveals a sibling 403-suppressed user turn on Client A
// ===========================================================================

#[test]
fn r3_p1_1_mq_burn_retire_clears_roost_unconfirmed_uploads_and_reveals_sibling_turn() {
    run_async_test(async {
        use lody_client::{ClientEventKind, LodyClientPort};

        let dir = make_temp_dir("reg-r3-mq-clear-supp");
        let cloud = SimStreamsCloud::new();
        let ws = WorkspaceId("ws-reg-r3-mq-supp".into());
        let sid = SessionId("9aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01".into());
        let rpc = Arc::new(RecordingRpcPort::new());
        let (_eng, client, rt, e2ee) =
            start_plaintext_runtime(&dir, Arc::clone(&cloud), [0x52; 32], Arc::clone(&rpc)).await;
        e2ee.set_plaintext(&ws);
        attach_workspace(&rt, &ws).await;
        let ns = client.namespace(&ws.0, NamespaceConfig::default());
        seed_machine(&ns, &ws, "m-1", json!({ "sessionHistory": 5 }), "cfg-1").await;
        seed_session_meta(&ns, &sid, "m-1", "roost", "cfg-1").await;

        let doc = session_doc(&ns, &sid);
        let _ = doc
            .apply_patch(
                wire_patch(json!([{
                    "op": "set", "path": ["mq"],
                    "value": [
                        {
                            "userTurnId": "q1-rm", "userId": "user-1", "task": "queued to remove",
                            "acpSessionConfig": { "prompt": "queued to remove", "cliType": "builtin", "agentType": "claude-code" }
                        },
                        {
                            "userTurnId": "q2-save", "userId": "user-1", "task": "queued to save",
                            "acpSessionConfig": { "prompt": "queued to save", "cliType": "builtin", "agentType": "claude-code" }
                        }
                    ]
                }]))
                .0,
                None,
            )
            .await
            .expect("seed mq");
        let roost = ns.roost(session_roost_id(&ws, &sid));
        let _ = seal_roost_turn(
            &roost,
            [0x62; 32],
            "message",
            "asst-active-0",
            "primary",
            json!({
                "id": "asst-active-0",
                "role": "assistant",
                "status": "processing",
                "finished": false,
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
                RoomKey::new(
                    loro_repo_client::loro_repo_types::RoomKind::RoostStream,
                    session_roost_id(&ws, &sid),
                ),
            ],
        )
        .await;

        // Open session so Client A is live (`tracked_synced = true`).
        let initial_snap = open_and_read_projected_session(&rt, &ws, &sid).await;
        assert!(
            initial_snap["entries"]
                .as_array()
                .expect("entries")
                .iter()
                .any(|e| e["id"] == "asst-active-0")
        );

        let drain_latest_session_snap = |mut rx: tokio::sync::broadcast::Receiver<
            lody_client::ClientEvent,
        >,
                                         sid_str: String| async move {
            let mut latest: Option<Value> = None;
            while let Ok(ev) = rx.try_recv() {
                if let ClientEventKind::Runtime { event_json } = ev.kind {
                    let parsed: Value = serde_json::from_str(&event_json).expect("event json");
                    if parsed["method"] == "session"
                        && parsed["payload"]["sessionId"].as_str() == Some(sid_str.as_str())
                        && let Some(s) = parsed["payload"]["session"].as_str()
                    {
                        let snap: Value = serde_json::from_str(s).expect("session json");
                        if snap["status"].as_str() == Some("live") {
                            latest = Some(snap);
                        }
                    }
                }
            }
            if let Some(snap) = latest {
                return snap;
            }
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                loop {
                    let ev = rx.recv().await.expect("broadcast event");
                    if let ClientEventKind::Runtime { event_json } = ev.kind {
                        let parsed: Value = serde_json::from_str(&event_json).expect("event json");
                        if parsed["method"] == "session"
                            && parsed["payload"]["sessionId"].as_str() == Some(sid_str.as_str())
                            && let Some(s) = parsed["payload"]["session"].as_str()
                        {
                            let snap: Value = serde_json::from_str(s).expect("session json");
                            if snap["status"].as_str() == Some("live") {
                                return snap;
                            }
                        }
                    }
                }
            })
            .await
            .expect("timed out waiting for live session update after manageMessageQueue")
        };

        // -------------------------------------------------------------------
        // Case 1: `manageMessageQueue(remove)` retiring burned `q1-rm` clears
        // `supp:*` and immediately reveals sibling 403-suppressed user turn `m1`.
        // -------------------------------------------------------------------
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", Some(SimFault::Forbidden))
            .await;
        let burn_q1: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid.0, "machineId": "m-1", "userId": "user-1", "action": "send", "itemId": "q1-rm" }),
        )
        .await;
        assert_eq!(burn_q1.state, ManageMessageQueueResultState::Unknown);

        rpc.set_steer_reply(Ok(json!({
            "ok": true, "applied": false, "recoveryOwned": false, "disposition": "busy"
        })));
        let m1_res: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "m1-sibling-rm", "machineId": "m-1", "text": "sibling turn 1", "guide": true }),
        )
        .await;
        assert!(
            matches!(m1_res, SendTurnResult::Unknown { .. }),
            "Roost guide sendTurn under Roost 403 must return Unknown: {m1_res:?}"
        );

        let (supp_before_rm, burn_before_rm) = scan_supp_table(&roost).await;
        assert!(
            supp_before_rm
                .iter()
                .any(|r| r["business_id"].as_str() == Some("m1-sibling-rm")),
            "m1-sibling-rm must be suppressed before burn retirement: {supp_before_rm:?}"
        );
        assert!(
            burn_before_rm
                .iter()
                .any(|r| r["logical_turn_id"].as_str() == Some("q1-rm")),
            "q1-rm must have a burn record: {burn_before_rm:?}"
        );

        // Lift Roost-only 403 fault and subscribe to live session events BEFORE calling `remove`.
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", None)
            .await;
        let rx_rm = rt.subscribe_events().await.expect("subscribe");
        let rm_res: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid.0, "machineId": "m-1", "userId": "user-1", "action": "remove", "itemId": "q1-rm" }),
        )
        .await;
        assert_eq!(rm_res.state, ManageMessageQueueResultState::Ok);

        let (supp_after_rm, burn_after_rm) = scan_supp_table(&roost).await;
        assert!(
            supp_after_rm.is_empty(),
            "manageMessageQueue(remove) retiring burned item must clear lody_mc_supp_v1 supp:*: {supp_after_rm:?}"
        );
        assert!(
            burn_after_rm.is_empty(),
            "manageMessageQueue(remove) must clear retired burn record: {burn_after_rm:?}"
        );
        let live_after_rm = drain_latest_session_snap(rx_rm, sid.0.clone()).await;
        assert!(
            live_after_rm["entries"]
                .as_array()
                .expect("entries")
                .iter()
                .any(|e| e["id"] == "m1-sibling-rm"),
            "sibling 403-suppressed user turn m1-sibling-rm must immediately become visible on Client A without pull_once=true: {live_after_rm:?}"
        );

        // -------------------------------------------------------------------
        // Case 2: `manageMessageQueue(save)` retiring burned `q2-save` clears
        // `supp:*` and immediately reveals sibling 403-suppressed user turn `m2`.
        // -------------------------------------------------------------------
        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", Some(SimFault::Forbidden))
            .await;
        let burn_q2: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid.0, "machineId": "m-1", "userId": "user-1", "action": "send", "itemId": "q2-save" }),
        )
        .await;
        assert_eq!(burn_q2.state, ManageMessageQueueResultState::Unknown);

        let m2_res: SendTurnResult = call_rpc(
            &rt,
            &ws,
            "sendTurn",
            json!({ "sessionId": sid.0, "id": "m2-sibling-save", "machineId": "m-1", "text": "sibling turn 2", "guide": true }),
        )
        .await;
        assert!(
            matches!(m2_res, SendTurnResult::Unknown { .. }),
            "Roost guide sendTurn m2 under Roost 403 must return Unknown: {m2_res:?}"
        );
        let (supp_before_save, burn_before_save) = scan_supp_table(&roost).await;
        assert!(
            supp_before_save
                .iter()
                .any(|r| r["business_id"].as_str() == Some("m2-sibling-save"))
        );
        assert!(
            burn_before_save
                .iter()
                .any(|r| r["logical_turn_id"].as_str() == Some("q2-save"))
        );

        cloud
            .set_sticky_fault(SimOp::AppendBatch, "%3Ash%3A", None)
            .await;
        let rx_save = rt.subscribe_events().await.expect("subscribe");
        let save_res: ManageMessageQueueResult = call_rpc(
            &rt,
            &ws,
            "manageMessageQueue",
            json!({ "sessionId": sid.0, "machineId": "m-1", "userId": "user-1", "action": "save", "itemId": "q2-save", "text": "edited queued message" }),
        )
        .await;
        assert_eq!(save_res.state, ManageMessageQueueResultState::Ok);

        let (supp_after_save, burn_after_save) = scan_supp_table(&roost).await;
        assert!(
            supp_after_save.is_empty(),
            "manageMessageQueue(save) retiring burned item must clear lody_mc_supp_v1 supp:*: {supp_after_save:?}"
        );
        assert!(
            burn_after_save.is_empty(),
            "manageMessageQueue(save) must clear retired burn record: {burn_after_save:?}"
        );
        let live_after_save = drain_latest_session_snap(rx_save, sid.0.clone()).await;
        assert!(
            live_after_save["entries"]
                .as_array()
                .expect("entries")
                .iter()
                .any(|e| e["id"] == "m2-sibling-save"),
            "sibling 403-suppressed user turn m2-sibling-save must immediately become visible on Client A without pull_once=true: {live_after_save:?}"
        );

        drop(std::fs::remove_dir_all(&dir));
    });
}
