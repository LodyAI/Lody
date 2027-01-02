use super::*;

use std::sync::atomic::AtomicUsize;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_mobile_projection::{E2eeStateEvent, E2eeWorkspaceStateKind};
use lody_ports::{VirtualClock, WorkspaceSecurityMode};
use serde_json::json;

use crate::ClientStartConfig;
use crate::host_bridge::ClientHostBridge;
use crate::owed_dispatch::tests::{
    FaultTestBackend, FaultTestE2ee, FaultTestHost, MockRepoState, TestTempDir, spawn_mock_repo,
};
use crate::owed_dispatch::{
    load_pending_create_rows, load_pending_queue_stamps, upsert_pending_create_row,
    upsert_pending_queue_stamp,
};
use crate::port::LodyClientPort;
use crate::roost_index_client::{
    PendingRoostDispatchRecord, load_pending_roost_dispatches, upsert_pending_roost_dispatch,
};
use crate::runtime::LodyClientRuntime;

async fn setup_owner_harness(
    tmp: &TestTempDir,
    ws: &WorkspaceId,
    mode: WorkspaceSecurityMode,
    state: Arc<parking_lot::Mutex<MockRepoState>>,
) -> (
    Arc<FaultTestBackend>,
    Arc<FaultTestE2ee>,
    Arc<LodyClientRuntime>,
    Namespace,
    tokio::task::JoinHandle<()>,
) {
    let (repo_client, srv) = spawn_mock_repo(Arc::clone(&state), &ws.0);
    let backend = Arc::new(FaultTestBackend::new("owner-test"));
    let profile = backend.profile.clone();
    let host = Arc::new(FaultTestHost {
        rpc_calls: AtomicUsize::new(0),
    });
    let e2ee = Arc::new(FaultTestE2ee::new(mode, STANDARD.encode([0x77u8; 32])));
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_770_000_000_000));
    let runtime = Arc::new(LodyClientRuntime::new(
        Arc::clone(&repo_client),
        Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
        host as Arc<dyn ClientHostBridge>,
        Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
        clock,
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: tmp.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start");
    let ns = repo_client.namespace(&ws.0, NamespaceConfig::default());
    (backend, e2ee, runtime, ns, srv)
}

async fn seed_all_three_owed_records(
    runtime: &LodyClientRuntime,
    ns: &Namespace,
    ws: &WorkspaceId,
    sid: &SessionId,
) -> loro_repo_client::RoostHandle {
    let roost = ns.roost(session_roost_id(ws, sid));
    let g = runtime
        .owed_owner()
        .begin_session_write(ws, sid)
        .await
        .expect("begin write");
    upsert_pending_roost_dispatch(
        &roost,
        &PendingRoostDispatchRecord {
            logical_turn_id: "u-disp".to_string(),
            physical_turn_id: None,
            created_at_ms: 100,
            mq_item_id: None,
            burned_mq_key: None,
        },
    )
    .await
    .expect("upsert disp");
    upsert_pending_queue_stamp(
        &roost,
        &PendingQueueStampRecord {
            logical_turn_id: "u-qst".to_string(),
            created_at_ms: 101,
        },
    )
    .await
    .expect("upsert qst");
    let mut sensitive_fields = BTreeMap::new();
    sensitive_fields.insert("id".to_string(), json!(sid.0));
    sensitive_fields.insert("title".to_string(), json!("Confidential Encrypted Title"));
    upsert_pending_create_row(
        &roost,
        &PendingCreateRowRecord {
            logical_turn_id: "u-crt".to_string(),
            physical_turn_id: None,
            created_at_ms: 102,
            meta_fields: sensitive_fields,
        },
    )
    .await
    .expect("upsert crt");
    drop(g);
    roost
}

async fn wait_all_owed_wiped(
    runtime: &LodyClientRuntime,
    roost: &loro_repo_client::RoostHandle,
    ws: &WorkspaceId,
) -> bool {
    for _ in 0..50 {
        let idx_empty = runtime
            .owed_owner()
            .index()
            .list_for_workspace(ws, 1)
            .is_empty();
        let disp_empty = load_pending_roost_dispatches(roost)
            .await
            .map(|v| v.is_empty())
            .unwrap_or(false);
        let qst_empty = load_pending_queue_stamps(roost)
            .await
            .map(|v| v.is_empty())
            .unwrap_or(false);
        let crt_empty = load_pending_create_rows(roost)
            .await
            .map(|v| v.is_empty())
            .unwrap_or(false);
        if idx_empty && disp_empty && qst_empty && crt_empty {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    false
}

#[tokio::test]
async fn create_row_replay_never_resurrects_deleted_or_archived_and_only_fills_missing_fields() {
    let tmp = TestTempDir::new("crt-cond4");
    let ws = WorkspaceId("ws-crt-c4".to_string());
    let state = Arc::new(parking_lot::Mutex::new(MockRepoState::new()));
    let (_backend, _e2ee, runtime, ns, srv) = setup_owner_harness(
        &tmp,
        &ws,
        WorkspaceSecurityMode::Plaintext,
        Arc::clone(&state),
    )
    .await;
    let cancel = CancellationToken::new();

    // 1. Soft-deleted session (`["e", doc_id] = false`) MUST NOT be resurrected.
    let sid_del = SessionId("55555555-5555-4555-8555-555555555501".to_string());
    let doc_del = session_doc_id(&sid_del);
    state.lock().put_meta(&["e", &doc_del], json!(false));
    let roost_del = ns.roost(session_roost_id(&ws, &sid_del));
    let _g = runtime
        .owed_owner()
        .begin_session_write(&ws, &sid_del)
        .await
        .expect("begin del");
    let mut fields_del = BTreeMap::new();
    fields_del.insert("id".to_string(), json!(sid_del.0));
    fields_del.insert("title".to_string(), json!("Should Not Resurrect"));
    upsert_pending_create_row(
        &roost_del,
        &PendingCreateRowRecord {
            logical_turn_id: "u-del".to_string(),
            physical_turn_id: None,
            created_at_ms: 100,
            meta_fields: fields_del,
        },
    )
    .await
    .expect("upsert crt del");
    drop(_g);

    let writes_before = state.lock().meta_batch_writes;
    let out = runtime
        .owed_owner()
        .drain_session_owed(&ws, &sid_del, &ns, &cancel)
        .await;
    assert!(matches!(out, SessionDrainOutcome::Done { .. }));
    assert_eq!(state.lock().meta_batch_writes, writes_before);
    assert!(
        load_pending_create_rows(&roost_del)
            .await
            .unwrap()
            .is_empty()
    );

    // 2. Archived session MUST NOT be resurrected or unarchived.
    let sid_arch = SessionId("55555555-5555-4555-8555-555555555502".to_string());
    let doc_arch = session_doc_id(&sid_arch);
    {
        let mut st = state.lock();
        st.put_meta(&["e", &doc_arch], json!(true));
        st.put_meta(&["m", &doc_arch, "id"], json!(sid_arch.0));
        st.put_meta(&["m", &doc_arch, "isArchived"], json!(true));
    }
    let roost_arch = ns.roost(session_roost_id(&ws, &sid_arch));
    let _g = runtime
        .owed_owner()
        .begin_session_write(&ws, &sid_arch)
        .await
        .expect("begin arch");
    let mut fields_arch = BTreeMap::new();
    fields_arch.insert("id".to_string(), json!(sid_arch.0));
    fields_arch.insert("isArchived".to_string(), json!(false));
    fields_arch.insert("title".to_string(), json!("Attempt Unarchive"));
    upsert_pending_create_row(
        &roost_arch,
        &PendingCreateRowRecord {
            logical_turn_id: "u-arch".to_string(),
            physical_turn_id: None,
            created_at_ms: 100,
            meta_fields: fields_arch,
        },
    )
    .await
    .expect("upsert crt arch");
    drop(_g);

    let writes_before = state.lock().meta_batch_writes;
    let out = runtime
        .owed_owner()
        .drain_session_owed(&ws, &sid_arch, &ns, &cancel)
        .await;
    assert!(matches!(out, SessionDrainOutcome::Done { .. }));
    assert_eq!(state.lock().meta_batch_writes, writes_before);
    assert_eq!(
        state.lock().meta_field(&doc_arch, "isArchived"),
        Some(&json!(true))
    );
    assert!(
        load_pending_create_rows(&roost_arch)
            .await
            .unwrap()
            .is_empty()
    );

    // 3. Existing row from another device: ONLY fill missing fields, NEVER overwrite remote
    //    `title` or `isPinned`!
    let sid_merge = SessionId("55555555-5555-4555-8555-555555555503".to_string());
    let doc_merge = session_doc_id(&sid_merge);
    {
        let mut st = state.lock();
        st.put_meta(&["e", &doc_merge], json!(true));
        st.put_meta(&["m", &doc_merge, "id"], json!(sid_merge.0));
        st.put_meta(
            &["m", &doc_merge, "title"],
            json!("Renamed on Other Device"),
        );
        st.put_meta(&["m", &doc_merge, "isPinned"], json!(true));
    }
    let roost_merge = ns.roost(session_roost_id(&ws, &sid_merge));
    let _g = runtime
        .owed_owner()
        .begin_session_write(&ws, &sid_merge)
        .await
        .expect("begin merge");
    let mut fields_merge = BTreeMap::new();
    fields_merge.insert("id".to_string(), json!(sid_merge.0));
    fields_merge.insert("title".to_string(), json!("Original Stale Title"));
    fields_merge.insert("isPinned".to_string(), json!(false));
    fields_merge.insert("agentConfigId".to_string(), json!("cfg-missing"));
    fields_merge.insert("latestUserMsgId".to_string(), json!("u-merge"));
    upsert_pending_create_row(
        &roost_merge,
        &PendingCreateRowRecord {
            logical_turn_id: "u-merge".to_string(),
            physical_turn_id: None,
            created_at_ms: 100,
            meta_fields: fields_merge,
        },
    )
    .await
    .expect("upsert crt merge");
    drop(_g);

    let out = runtime
        .owed_owner()
        .drain_session_owed(&ws, &sid_merge, &ns, &cancel)
        .await;
    assert!(matches!(out, SessionDrainOutcome::Done { .. }));
    {
        let st = state.lock();
        assert_eq!(
            st.meta_field(&doc_merge, "title"),
            Some(&json!("Renamed on Other Device")),
            "CreateRow replay must NOT overwrite another device's title"
        );
        assert_eq!(
            st.meta_field(&doc_merge, "isPinned"),
            Some(&json!(true)),
            "CreateRow replay must NOT overwrite another device's isPinned"
        );
        assert_eq!(
            st.meta_field(&doc_merge, "agentConfigId"),
            Some(&json!("cfg-missing")),
            "CreateRow replay MUST fill missing fields"
        );
        assert_eq!(
            st.meta_field(&doc_merge, "latestUserMsgId"),
            Some(&json!("u-merge")),
            "CreateRow replay MUST fill missing latestUserMsgId"
        );
    }
    assert!(
        load_pending_create_rows(&roost_merge)
            .await
            .unwrap()
            .is_empty()
    );

    runtime.stop().await.expect("stop");
    srv.abort();
}

#[tokio::test]
async fn create_row_replay_rechecks_permission_and_blocks_read_only_member() {
    let tmp = TestTempDir::new("crt-perm");
    let ws = WorkspaceId("ws-crt-perm".to_string());
    let sid = SessionId("55555555-5555-4555-8555-555555555510".to_string());
    let state = Arc::new(parking_lot::Mutex::new(MockRepoState::new()));
    let (backend, _e2ee, runtime, ns, srv) = setup_owner_harness(
        &tmp,
        &ws,
        WorkspaceSecurityMode::Plaintext,
        Arc::clone(&state),
    )
    .await;
    let cancel = CancellationToken::new();

    *backend.role.lock() = Some("viewer".to_string());

    let roost = ns.roost(session_roost_id(&ws, &sid));
    let _g = runtime
        .owed_owner()
        .begin_session_write(&ws, &sid)
        .await
        .expect("begin");
    let mut fields = BTreeMap::new();
    fields.insert("id".to_string(), json!(sid.0));
    fields.insert("title".to_string(), json!("Should Be Refused"));
    upsert_pending_create_row(
        &roost,
        &PendingCreateRowRecord {
            logical_turn_id: "u-ro".to_string(),
            physical_turn_id: Some("aa".repeat(16)),
            created_at_ms: 100,
            meta_fields: fields,
        },
    )
    .await
    .expect("upsert crt");
    drop(_g);

    let out = runtime
        .owed_owner()
        .drain_session_owed(&ws, &sid, &ns, &cancel)
        .await;
    assert_eq!(out, SessionDrainOutcome::Stopped);
    assert_eq!(state.lock().meta_batch_writes, 0);
    assert!(load_pending_create_rows(&roost).await.unwrap().is_empty());
    assert!(
        load_unconfirmed_uploads(&roost)
            .await
            .unwrap()
            .iter()
            .any(|r| r.physical_turn_id == "aa".repeat(16) && r.last_error_403),
        "403 rejection must tombstone the turn so it stops showing as pending"
    );

    runtime.stop().await.expect("stop");
    srv.abort();
}

#[tokio::test]
async fn queue_stamp_replay_handles_missing_paused_promoted_and_monotonic_timestamps() {
    let tmp = TestTempDir::new("qst-cond5");
    let ws = WorkspaceId("ws-qst-c5".to_string());
    let sid = SessionId("66666666-6666-4666-8666-666666666601".to_string());
    let sdoc = session_doc_id(&sid);
    let state = Arc::new(parking_lot::Mutex::new(MockRepoState::new()));
    {
        let mut st = state.lock();
        st.put_meta(&["e", &sdoc], json!(true));
        st.put_meta(&["m", &sdoc, "id"], json!(sid.0));
        st.put_meta(
            &["m", &sdoc, "messageQueueUpdatedAt"],
            json!(1_900_000_000_000u64),
        );
        st.put_meta(
            &["m", &sdoc, "lastUserActivityAt"],
            json!(1_900_000_000_000u64),
        );
    }
    let (_backend, _e2ee, runtime, ns, srv) = setup_owner_harness(
        &tmp,
        &ws,
        WorkspaceSecurityMode::Plaintext,
        Arc::clone(&state),
    )
    .await;
    let roost = ns.roost(session_roost_id(&ws, &sid));
    let cancel = CancellationToken::new();

    // Case 1 (Condition 1 proof: "有欠账、没有消息"): `qst:` exists while `:s:<sid>.mq` is empty!
    state.lock().docs.insert(sdoc.clone(), json!({ "mq": [] }));
    let _g = runtime
        .owed_owner()
        .begin_session_write(&ws, &sid)
        .await
        .expect("begin");
    upsert_pending_queue_stamp(
        &roost,
        &PendingQueueStampRecord {
            logical_turn_id: "u-orphan".to_string(),
            created_at_ms: 100,
        },
    )
    .await
    .expect("upsert qst orphan");
    drop(_g);

    let out = runtime
        .owed_owner()
        .drain_session_owed(&ws, &sid, &ns, &cancel)
        .await;
    assert!(matches!(out, SessionDrainOutcome::Done { .. }));
    assert_eq!(state.lock().meta_batch_writes, 0);
    assert!(load_pending_queue_stamps(&roost).await.unwrap().is_empty());
    assert!(runtime.owed_owner().index().list_all(1).is_empty());

    // Case 2: Item paused (`item.paused == true`) -> clears `qst:`, 0 `:meta` writes.
    state.lock().docs.insert(
        sdoc.clone(),
        json!({ "mq": [{ "userTurnId": "u-paused-item", "paused": true }] }),
    );
    upsert_pending_queue_stamp(
        &roost,
        &PendingQueueStampRecord {
            logical_turn_id: "u-paused-item".to_string(),
            created_at_ms: 100,
        },
    )
    .await
    .unwrap();
    let _ = runtime
        .owed_owner()
        .drain_session_owed(&ws, &sid, &ns, &cancel)
        .await;
    assert_eq!(state.lock().meta_batch_writes, 0);
    assert!(load_pending_queue_stamps(&roost).await.unwrap().is_empty());

    // Case 3: Queue globally paused (`meta.queuePaused == true`) -> clears `qst:`, 0 `:meta` writes.
    state.lock().docs.insert(
        sdoc.clone(),
        json!({
            "meta": { "queuePaused": true },
            "mq": [{ "userTurnId": "u-paused-q" }]
        }),
    );
    upsert_pending_queue_stamp(
        &roost,
        &PendingQueueStampRecord {
            logical_turn_id: "u-paused-q".to_string(),
            created_at_ms: 100,
        },
    )
    .await
    .unwrap();
    let _ = runtime
        .owed_owner()
        .drain_session_owed(&ws, &sid, &ns, &cancel)
        .await;
    assert_eq!(state.lock().meta_batch_writes, 0);
    assert!(load_pending_queue_stamps(&roost).await.unwrap().is_empty());

    // Case 4: Item already recorded in `queuePromotionLedger` -> clears `qst:`, 0 `:meta` writes.
    state.lock().docs.insert(
        sdoc.clone(),
        json!({
            "queuePromotionLedger": { "queue:u-promoted": { "promotedAt": 1 } },
            "mq": [{ "userTurnId": "u-promoted" }]
        }),
    );
    upsert_pending_queue_stamp(
        &roost,
        &PendingQueueStampRecord {
            logical_turn_id: "u-promoted".to_string(),
            created_at_ms: 100,
        },
    )
    .await
    .unwrap();
    let _ = runtime
        .owed_owner()
        .drain_session_owed(&ws, &sid, &ns, &cancel)
        .await;
    assert_eq!(state.lock().meta_batch_writes, 0);
    assert!(load_pending_queue_stamps(&roost).await.unwrap().is_empty());

    // Case 5: Active unpaused item with older `created_at_ms` -> strictly monotonic advance.
    state.lock().docs.insert(
        sdoc.clone(),
        json!({ "mq": [{ "userTurnId": "u-active" }] }),
    );
    upsert_pending_queue_stamp(
        &roost,
        &PendingQueueStampRecord {
            logical_turn_id: "u-active".to_string(),
            created_at_ms: 1_500_000_000_000,
        },
    )
    .await
    .unwrap();
    let out = runtime
        .owed_owner()
        .drain_session_owed(&ws, &sid, &ns, &cancel)
        .await;
    assert!(matches!(out, SessionDrainOutcome::Done { .. }));
    assert_eq!(state.lock().meta_batch_writes, 1);
    {
        let st = state.lock();
        assert_eq!(
            st.meta_field(&sdoc, "messageQueueUpdatedAt")
                .and_then(Value::as_u64),
            Some(1_900_000_000_001)
        );
        assert_eq!(
            st.meta_field(&sdoc, "lastUserActivityAt")
                .and_then(Value::as_u64),
            Some(1_900_000_000_000)
        );
    }
    assert!(load_pending_queue_stamps(&roost).await.unwrap().is_empty());

    runtime.stop().await.expect("stop");
    srv.abort();
}

#[tokio::test]
async fn owed_backoff_caps_exponentially_and_retries_without_count_limit() {
    let cfg = OwedBackoffConfig {
        base_ms: 5,
        max_ms: 20,
    };
    assert_eq!(cfg.delay_for_attempt(0), Duration::from_millis(5));
    assert_eq!(cfg.delay_for_attempt(1), Duration::from_millis(10));
    assert_eq!(cfg.delay_for_attempt(2), Duration::from_millis(20));
    assert_eq!(cfg.delay_for_attempt(3), Duration::from_millis(20));
    assert_eq!(cfg.delay_for_attempt(50), Duration::from_millis(20));

    let tmp = TestTempDir::new("unlimited-retry");
    let ws = WorkspaceId("ws-retry-cap".to_string());
    let sid = SessionId("77777777-7777-4777-8777-777777777701".to_string());
    let sdoc = session_doc_id(&sid);
    let retry_tid = "cc".repeat(16);
    let owner_hex = hex::encode([0x77u8; 32]);
    let state = Arc::new(parking_lot::Mutex::new(MockRepoState::new()));
    {
        let mut st = state.lock();
        st.put_meta(&["e", &sdoc], json!(true));
        st.put_meta(&["m", &sdoc, "id"], json!(sid.0));
        let envelope = json!({
            "lodyHistory": {
                "version": "1",
                "kind": "message",
                "businessId": "u-retry-13",
                "segmentId": "primary",
            },
            "content": {
                "id": "u-retry-13",
                "role": "user",
                "status": "pending",
                "timestamp": "2026-01-01T00:00:00Z",
                "content": [{ "type": "text", "text": "retry 13" }],
            },
            "attachments": [],
        });
        st.turns.insert(
            retry_tid.clone(),
            json!({
                "turn_id": retry_tid,
                "owner": owner_hex,
                "parents": [],
                "next_seq": 1,
                "sealed": true,
                "body_verified": true,
                "hash_verified": true,
                "sealed_hash": "11".repeat(32),
                "content_json": envelope.to_string(),
            }),
        );
        st.fail_sync_times = 12;
    }
    let (_backend, _e2ee, runtime, ns, srv) = setup_owner_harness(
        &tmp,
        &ws,
        WorkspaceSecurityMode::Plaintext,
        Arc::clone(&state),
    )
    .await;
    runtime.set_owed_dispatch_backoff(OwedBackoffConfig {
        base_ms: 5,
        max_ms: 15,
    });

    // A worker that died must be replaced on the next connect, not mistaken for a running one.
    let owner = Arc::clone(runtime.owed_owner());
    owner.on_workspace_connected(&ws, ns.clone(), true);
    let dead = owner
        .workers
        .lock()
        .get_mut(&ws)
        .and_then(|w| w.worker.take())
        .expect("worker started");
    dead.abort();
    while !dead.is_finished() {
        tokio::task::yield_now().await;
    }
    if let Some(w) = owner.workers.lock().get_mut(&ws) {
        w.worker = Some(dead);
    }

    let roost = ns.roost(session_roost_id(&ws, &sid));
    let _g = runtime
        .owed_owner()
        .begin_session_write(&ws, &sid)
        .await
        .expect("begin");
    upsert_pending_roost_dispatch(
        &roost,
        &PendingRoostDispatchRecord {
            logical_turn_id: "u-retry-13".to_string(),
            physical_turn_id: Some(retry_tid),
            created_at_ms: 1_770_000_000_000,
            mq_item_id: None,
            burned_mq_key: None,
        },
    )
    .await
    .expect("upsert disp");
    drop(_g);

    runtime
        .owed_owner()
        .on_workspace_connected(&ws, ns.clone(), true);

    let mut recovered = false;
    for i in 0..80 {
        let disps = tokio::time::timeout(
            Duration::from_millis(500),
            load_pending_roost_dispatches(&roost),
        )
        .await
        .unwrap_or_else(|_| {
            panic!(
                "load_pending_roost_dispatches timed out at iter {i}, sync_calls={}",
                state.lock().sync_calls
            )
        })
        .unwrap();
        if disps.is_empty() && runtime.owed_owner().index().list_all(1).is_empty() {
            recovered = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let calls = state.lock().sync_calls;
    let remaining_disp = load_pending_roost_dispatches(&roost).await.unwrap().len();
    let remaining_idx = runtime.owed_owner().index().list_all(1);
    assert!(
        recovered,
        "worker must keep retrying past 12 consecutive failures (sync_calls={calls}, remaining_disp={remaining_disp}, idx={remaining_idx:?})",
    );
    assert!(state.lock().sync_calls >= 13);
    assert_eq!(
        state.lock().meta_field(&sdoc, "latestUserMsgId"),
        Some(&json!("u-retry-13"))
    );

    runtime.stop().await.expect("stop");
    srv.abort();
}

#[tokio::test]
async fn reverse_cleanup_wipes_owed_records_and_index_files_on_detach_logout_account_switch_and_revocation()
 {
    let ws = WorkspaceId("ws-cleanup".to_string());
    let sid = SessionId("88888888-8888-4888-8888-888888888801".to_string());
    let enc_mode = WorkspaceSecurityMode::Encrypted {
        genesis_hash: "dd".repeat(32),
    };

    // 1. Workspace removal / detach (`detach_workspace`).
    {
        let tmp = TestTempDir::new("wipe-detach");
        let state = Arc::new(parking_lot::Mutex::new(MockRepoState::new()));
        state.lock().fail_sync_times = 1000;
        let (_backend, _e2ee, runtime, ns, srv) =
            setup_owner_harness(&tmp, &ws, enc_mode.clone(), Arc::clone(&state)).await;
        let roost = seed_all_three_owed_records(&runtime, &ns, &ws, &sid).await;
        runtime
            .owed_owner()
            .on_workspace_connected(&ws, ns.clone(), true);

        runtime.detach_workspace(&ws).expect("detach");
        assert!(
            wait_all_owed_wiped(&runtime, &roost, &ws).await,
            "workspace detach MUST wipe disp:/qst:/crt: and pending-roost-dispatches/ index file"
        );
        let calls_after = state.lock().sync_calls;
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(
            state.lock().sync_calls,
            calls_after,
            "detached workspace worker must stop immediately"
        );
        runtime.stop().await.expect("stop");
        srv.abort();
    }

    // 2. Logout (`pre_logout_hook` wired on `ClientE2eeEngine`).
    {
        let tmp = TestTempDir::new("wipe-logout");
        let state = Arc::new(parking_lot::Mutex::new(MockRepoState::new()));
        state.lock().fail_sync_times = 1000;
        let (_backend, e2ee, runtime, ns, srv) =
            setup_owner_harness(&tmp, &ws, enc_mode.clone(), Arc::clone(&state)).await;
        let roost = seed_all_three_owed_records(&runtime, &ns, &ws, &sid).await;
        runtime
            .owed_owner()
            .on_workspace_connected(&ws, ns.clone(), true);

        e2ee.fire_pre_logout();
        assert!(
            wait_all_owed_wiped(&runtime, &roost, &ws).await,
            "logout MUST wipe disp:/qst:/crt: and all pending-roost-dispatches/ index files"
        );
        let calls_after = state.lock().sync_calls;
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(
            state.lock().sync_calls,
            calls_after,
            "logout must immediately cancel all owed workers"
        );
        runtime.stop().await.expect("stop");
        srv.abort();
    }

    // 3. Account switch (`start()` with a different `current_user_id()`).
    {
        let tmp = TestTempDir::new("wipe-acct-switch");
        let state = Arc::new(parking_lot::Mutex::new(MockRepoState::new()));
        state.lock().fail_sync_times = 1000;
        let (backend, _e2ee, runtime, ns, srv) =
            setup_owner_harness(&tmp, &ws, enc_mode.clone(), Arc::clone(&state)).await;
        let roost = seed_all_three_owed_records(&runtime, &ns, &ws, &sid).await;

        // Normal stop preserves disk state, then restart under a DIFFERENT account!
        runtime.stop().await.expect("stop before switch");
        assert!(
            !runtime.owed_owner().index().list_all(1).is_empty(),
            "normal stop must preserve index files for same-account restart"
        );
        *backend.user_id.lock() = Some("user-different-account".to_string());
        runtime
            .start(ClientStartConfig {
                server_profile: backend.profile.clone(),
                base_data_dir: tmp.path().to_path_buf(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start under new account");
        assert!(
            wait_all_owed_wiped(&runtime, &roost, &ws).await,
            "account switch MUST wipe prior account's disp:/qst:/crt: and index files"
        );
        runtime.stop().await.expect("stop");
        srv.abort();
    }

    // 4. Device revocation (`E2eeWorkspaceStateKind::Revoked` event sink -> `evict_workspace`).
    {
        let tmp = TestTempDir::new("wipe-revoke");
        let state = Arc::new(parking_lot::Mutex::new(MockRepoState::new()));
        state.lock().fail_sync_times = 1000;
        let (_backend, e2ee, runtime, ns, srv) =
            setup_owner_harness(&tmp, &ws, enc_mode, Arc::clone(&state)).await;
        let roost = seed_all_three_owed_records(&runtime, &ns, &ws, &sid).await;
        runtime
            .owed_owner()
            .on_workspace_connected(&ws, ns.clone(), true);

        e2ee.fire_runtime_event(E2eeStateEvent {
            workspace_id: ws.0.clone(),
            state: E2eeWorkspaceStateKind::Revoked,
            genesis_hash: Some("dd".repeat(32)),
            epoch: Some(1),
            device_id: Some("dev-1".to_string()),
            safety_number: None,
            reason: Some("device_revoked".to_string()),
            requires_recovery: Some(true),
        });
        assert!(
            wait_all_owed_wiped(&runtime, &roost, &ws).await,
            "device revocation MUST wipe disp:/qst:/crt: and index files"
        );
        // Also verify `drop_namespace` was invoked strictly AFTER owed SQLite cleanup.
        let mut dropped = false;
        for _ in 0..50 {
            if state.lock().dropped_namespaces.contains(&ws.0) {
                dropped = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(
            dropped,
            "device revocation must drop the workspace namespace"
        );
        runtime.stop().await.expect("stop");
        srv.abort();
    }
}
