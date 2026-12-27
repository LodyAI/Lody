use super::*;
use crate::desktop_workspace::ClientReplyFilter;
use crate::e2ee::E2eeStateV2;
use crate::port::{ClientCommand, ClientReply};
use lody_ports::SessionId;

fn spawn_sync_test_repo(
    rows: Arc<RwLock<BTreeMap<String, Value>>>,
    sync_calls: Arc<AtomicUsize>,
    remote_rows_on_sync: Arc<RwLock<BTreeMap<String, Value>>>,
    hang_sync: bool,
) -> Arc<RepoClient> {
    let (client_io, server_io) = duplex(128 * 1024);
    let (mut reader, mut writer) = tokio::io::split(server_io);
    drop(tokio::spawn(async move {
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                break;
            };
            let data = match env.request {
                ClientRequest::SyncRooms { .. } => {
                    sync_calls.fetch_add(1, Ordering::SeqCst);
                    if hang_sync {
                        continue;
                    }
                    let extra = remote_rows_on_sync.read().clone();
                    let mut guard = rows.write();
                    for (k, v) in extra {
                        guard.insert(k, v);
                    }
                    RpcResult::SyncReport {
                        tx_id: TxId(2),
                        pushed_frames: 0,
                        pulled_frames: 1,
                        blocked_rooms: 0,
                        receiving_held: false,
                    }
                }
                ClientRequest::FlockScanPage { query, .. } => {
                    let all = meta_entries_from_rows(&rows.read());
                    let filtered: Vec<FlockStateEntry> = if let Some(prefix) = query.prefix {
                        all.into_iter()
                            .filter(|entry| {
                                entry.key.len() >= prefix.len()
                                    && entry.key.iter().zip(prefix.iter()).all(|(a, b)| a == b)
                            })
                            .collect()
                    } else {
                        all
                    };
                    RpcResult::FlockPage {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        page: FlockReadPage {
                            examined_rows: filtered.len(),
                            examined_bytes: 0,
                            entries: filtered,
                            cursor: None,
                            eof: true,
                        },
                    }
                }
                ClientRequest::FlockReadMany { selectors, .. } => {
                    let all = meta_entries_from_rows(&rows.read());
                    let results = selectors
                        .into_iter()
                        .map(|sel| match sel {
                            loro_repo_client::loro_repo_types::FlockReadSelector::Key { key } => {
                                all.iter().filter(|e| e.key == key).cloned().collect()
                            }
                            loro_repo_client::loro_repo_types::FlockReadSelector::Prefix {
                                prefix,
                            } => all
                                .iter()
                                .filter(|e| {
                                    e.key.len() >= prefix.len()
                                        && e.key.iter().zip(prefix.iter()).all(|(a, b)| a == b)
                                })
                                .cloned()
                                .collect(),
                        })
                        .collect();
                    RpcResult::FlockReadMany {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        results,
                        read_set: "1".to_owned(),
                    }
                }
                ClientRequest::FlockScan { .. } => RpcResult::FlockEntries {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    entries: Vec::new(),
                },
                ClientRequest::GetRemoteStatus { .. } => RpcResult::RemoteStatusSnapshot {
                    statuses: Vec::new(),
                },
                _ => RpcResult::Ack {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    receiving_held: false,
                },
            };
            let msg = ServerMessage::Ok {
                req_id: env.req_id,
                data,
            };
            if let Ok(frame) = encode_length_prefixed(&msg)
                && writer.write_all(&frame).await.is_err()
            {
                break;
            }
        }
    }));
    RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    )
}

#[tokio::test]
async fn cold_attach_syncs_meta_once_on_miss_skips_wait_on_local_hit_and_denies_missing() {
    let tmp = TestTempDir::new("cold-attach-sync");
    let ws = WorkspaceId("ws-cold-attach".to_owned());
    let bob_member = "2".repeat(32);
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));

    let rows = Arc::new(RwLock::new(BTreeMap::from([
        ("machine-bob".to_owned(), json!({ "id": "bob-m" })),
        (
            "session-local-bob".to_owned(),
            json!({ "machineId": "bob-m", "userId": "me", "title": "Already local" }),
        ),
    ])));
    let remote_rows = Arc::new(RwLock::new(BTreeMap::from([(
        "session-remote-bob".to_owned(),
        json!({ "machineId": "bob-m", "userId": "me", "title": "Remote only" }),
    )])));
    let sync_calls = Arc::new(AtomicUsize::new(0));
    let repo = spawn_sync_test_repo(
        Arc::clone(&rows),
        Arc::clone(&sync_calls),
        Arc::clone(&remote_rows),
        false,
    );

    let backend = Arc::new(MockControlBackend::cloud_with_streams_url(
        Some("me"),
        WorkspaceVisibilityFacts::default(),
        "https://streams.lody.test",
    ));
    let e2ee = Arc::new(MockE2eeEngine::new(
        &ws,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: "a".repeat(64),
        },
        DesktopEncryptedWorkspaceState {
            membership_id: Some(bob_member.clone()),
            may_write: true,
            upgrade_required: false,
            ledger_head_hex: Some("head-cold-1".to_owned()),
        },
    ));
    e2ee.set_view(DesktopEncryptedMachineSharing {
        owner_membership_id: bob_member,
        ..default_e2ee_view("bob-m")
    });

    let profile = backend.profile().clone();
    let runtime = Arc::new(LodyClientRuntime::new(
        repo,
        backend,
        Arc::new(StubHostBridge),
        e2ee,
        clock as Arc<dyn ClockPort>,
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: tmp.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");
    drop(
        runtime
            .connect_workspace(
                &ws,
                Some(WorkspaceSecurityMode::Encrypted {
                    genesis_hash: "a".repeat(64),
                }),
            )
            .await
            .expect("connect remote workspace"),
    );
    let window = DesktopWindow::new(Arc::clone(&runtime), Arc::new(|_| {}));

    // Local hit fast path performs zero network wait / SyncRooms calls.
    window
        .authorize_client_command(&ClientCommand::Session {
            action: "get".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId("local-bob".to_owned())),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("local hit must succeed");
    assert_eq!(
        sync_calls.load(Ordering::SeqCst),
        0,
        "local hit must not wait for SyncRooms"
    );

    // First miss before initial background sync pulls Meta once and allows the remote session.
    window
        .authorize_client_command(&ClientCommand::Session {
            action: "get".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId("remote-bob".to_owned())),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("remote session must succeed after cold Meta sync");
    assert_eq!(
        sync_calls.load(Ordering::SeqCst),
        1,
        "cold miss must trigger one SyncRooms pull"
    );

    // Truly missing session after cold sync does not re-pull and fails closed.
    let err = window
        .authorize_client_command(&ClientCommand::Session {
            action: "get".to_owned(),
            workspace_id: ws,
            session_id: Some(SessionId("truly-missing".to_owned())),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect_err("missing session must fail closed");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert_eq!(err.message, "native_doc_read_denied");
    assert_eq!(
        sync_calls.load(Ordering::SeqCst),
        1,
        "post-sync miss must not trigger another SyncRooms"
    );
}

#[tokio::test]
async fn client_execute_preserves_direct_e2ee_custody_errors() {
    let tmp = TestTempDir::new("e2ee-errors");
    let ws = WorkspaceId("ws-e2ee-errors".to_owned());
    let bob_member = "2".repeat(32);
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let rows = Arc::new(RwLock::new(BTreeMap::from([(
        "session-bob".to_owned(),
        json!({ "title": "Bob" }),
    )])));
    let repo = spawn_fake_meta_repo(rows);
    let backend = Arc::new(MockControlBackend::cloud(
        Some("me"),
        WorkspaceVisibilityFacts::default(),
    ));
    let e2ee = Arc::new(MockE2eeEngine::new(
        &ws,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: "a".repeat(64),
        },
        DesktopEncryptedWorkspaceState {
            membership_id: Some(bob_member),
            may_write: true,
            upgrade_required: false,
            ledger_head_hex: Some("head-err-1".to_owned()),
        },
    ));
    let profile = backend.profile().clone();
    let runtime = Arc::new(LodyClientRuntime::new(
        repo,
        backend,
        Arc::new(StubHostBridge),
        e2ee.clone(),
        clock as Arc<dyn ClockPort>,
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: tmp.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: true,
        })
        .await
        .expect("start runtime");
    let window = DesktopWindow::new(Arc::clone(&runtime), Arc::new(|_| {}));

    let cases = [
        (
            PortError::new(
                PortErrorKind::Forbidden,
                "upgrade_required:workspace upgrade required",
            ),
            "e2ee_upgrade_required",
        ),
        (
            PortError::new(PortErrorKind::Forbidden, "e2ee_upgrade-required"),
            "e2ee_upgrade_required",
        ),
        (
            PortError::new(
                PortErrorKind::Unavailable,
                "e2ee workspace is locked; unlock before accessing device credential",
            ),
            "e2ee_workspace_locked",
        ),
        (
            PortError::new(PortErrorKind::Forbidden, "e2ee_workspace_locked"),
            "e2ee_workspace_locked",
        ),
        (
            PortError::new(PortErrorKind::Forbidden, "revoked:device_removed"),
            "e2ee_device_revoked",
        ),
        (
            PortError::new(PortErrorKind::Forbidden, "e2ee_device_revoked"),
            "e2ee_device_revoked",
        ),
    ];

    for (injected, expected) in cases {
        e2ee.set_workspace_state_err(Some(injected));
        for cmd in [
            ClientCommand::Session {
                action: "get".to_owned(),
                workspace_id: ws.clone(),
                session_id: Some(SessionId("bob".to_owned())),
                turn_id: None,
                payload: json!({}),
            },
            ClientCommand::Session {
                action: "list".to_owned(),
                workspace_id: ws.clone(),
                session_id: None,
                turn_id: None,
                payload: json!({}),
            },
            ClientCommand::Session {
                action: "create".to_owned(),
                workspace_id: ws.clone(),
                session_id: Some(SessionId("bob-new".to_owned())),
                turn_id: None,
                payload: json!({}),
            },
            ClientCommand::Session {
                action: "send_message".to_owned(),
                workspace_id: ws.clone(),
                session_id: Some(SessionId("bob".to_owned())),
                turn_id: None,
                payload: json!({}),
            },
            ClientCommand::Workspace {
                action: "set_pin_section".to_owned(),
                workspace_id: Some(ws.clone()),
                payload: json!({ "sectionId": "s1" }),
            },
        ] {
            let err = window
                .authorize_client_command(&cmd)
                .await
                .expect_err("direct E2EE error must deny");
            assert_eq!(err.kind, PortErrorKind::Forbidden);
            assert_eq!(err.message, expected);
        }
    }

    // state_v2 UpgradeRequired also surfaces canonical code before desktop_encrypted_workspace_state.
    e2ee.set_workspace_state_err(None);
    e2ee.set_state_v2_override(Some(Ok(Some(E2eeStateV2::UpgradeRequired {
        workspace_id: ws.clone(),
        upgrade_required: "new_epoch".to_owned(),
    }))));
    let err = window
        .authorize_client_command(&ClientCommand::Session {
            action: "get".to_owned(),
            workspace_id: ws,
            session_id: Some(SessionId("bob".to_owned())),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect_err("state_v2 UpgradeRequired must preserve code");
    assert_eq!(err.message, "e2ee_upgrade_required");
}

#[tokio::test]
async fn restore_sessions_filters_mixed_batch_without_aborting_valid_sessions() {
    let tmp = TestTempDir::new("restore-filter");
    let ws = WorkspaceId("ws-restore-filter".to_owned());
    let alice_member = "1".repeat(32);
    let bob_member = "2".repeat(32);
    let private_alice = format!("ps1_{alice_member}-secret");
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let rows = Arc::new(RwLock::new(BTreeMap::from([
        ("machine-shared".to_owned(), json!({ "id": "shared" })),
        ("machine-alice".to_owned(), json!({ "id": "alice-m" })),
        (
            "session-bob-shared".to_owned(),
            json!({ "machineId": "shared", "userId": "me", "title": "Shared" }),
        ),
        (
            "session-alice-hidden".to_owned(),
            json!({ "machineId": "alice-m", "userId": "alice", "title": "Hidden" }),
        ),
        (
            format!("session-{private_alice}"),
            json!({ "machineId": "alice-m", "userId": "alice", "title": "Private" }),
        ),
    ])));
    let repo = spawn_fake_meta_repo(rows);
    let backend = Arc::new(MockControlBackend::cloud(
        Some("me"),
        WorkspaceVisibilityFacts::default(),
    ));
    let e2ee = Arc::new(MockE2eeEngine::new(
        &ws,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: "a".repeat(64),
        },
        DesktopEncryptedWorkspaceState {
            membership_id: Some(bob_member),
            may_write: true,
            upgrade_required: false,
            ledger_head_hex: Some("head-res-1".to_owned()),
        },
    ));
    e2ee.set_view(DesktopEncryptedMachineSharing {
        owner_membership_id: alice_member.clone(),
        shared_with_team: true,
        ..default_e2ee_view("shared")
    });
    e2ee.set_view(DesktopEncryptedMachineSharing {
        owner_membership_id: alice_member,
        shared_with_team: false,
        ..default_e2ee_view("alice-m")
    });
    let profile = backend.profile().clone();
    let runtime = Arc::new(LodyClientRuntime::new(
        repo,
        backend,
        Arc::new(StubHostBridge),
        e2ee.clone(),
        clock as Arc<dyn ClockPort>,
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: tmp.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: true,
        })
        .await
        .expect("start runtime");
    let window = DesktopWindow::new(Arc::clone(&runtime), Arc::new(|_| {}));

    let filtered = window
        .filter_restore_sessions_payload(
            &ws,
            &json!({
                "workspaceId": ws.0,
                "ids": ["bob-shared", "alice-hidden", "deleted-none", private_alice],
                "reserved": ["bob-shared", "alice-hidden"],
                "current": "alice-hidden",
            }),
        )
        .await
        .expect("mixed batch must succeed");
    assert_eq!(filtered["ids"], json!(["bob-shared"]));
    assert_eq!(filtered["reserved"], json!(["bob-shared"]));
    assert!(filtered["current"].is_null());

    let keep_current = window
        .filter_restore_sessions_payload(
            &ws,
            &json!({
                "workspaceId": ws.0,
                "ids": ["bob-shared"],
                "current": "bob-shared",
            }),
        )
        .await
        .expect("valid current must be preserved");
    assert_eq!(keep_current["current"], json!("bob-shared"));

    // Workspace-level E2EE errors still abort the call with the canonical code.
    e2ee.set_workspace_state_err(Some(PortError::new(
        PortErrorKind::Forbidden,
        "e2ee_workspace_locked",
    )));
    let err = window
        .filter_restore_sessions_payload(
            &ws,
            &json!({
                "workspaceId": ws.0,
                "ids": ["bob-shared"],
            }),
        )
        .await
        .expect_err("workspace E2EE error must propagate");
    assert_eq!(err.message, "e2ee_workspace_locked");
}

#[tokio::test]
async fn meta_sync_timeout_surfaces_unavailable_not_permission_denied() {
    let tmp = TestTempDir::new("meta-sync-timeout");
    let ws = WorkspaceId("ws-sync-timeout".to_owned());
    let bob_member = "2".repeat(32);
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));

    let rows = Arc::new(RwLock::new(BTreeMap::from([
        ("machine-bob".to_owned(), json!({ "id": "bob-m" })),
        (
            "session-bob".to_owned(),
            json!({ "machineId": "bob-m", "userId": "me", "title": "Bob" }),
        ),
    ])));
    let sync_calls = Arc::new(AtomicUsize::new(0));
    let repo = spawn_sync_test_repo(
        rows,
        sync_calls,
        Arc::new(RwLock::new(BTreeMap::new())),
        true,
    );
    let backend = Arc::new(MockControlBackend::cloud_with_streams_url(
        Some("me"),
        WorkspaceVisibilityFacts::default(),
        "https://streams.lody.test",
    ));
    let e2ee = Arc::new(MockE2eeEngine::new(
        &ws,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: "a".repeat(64),
        },
        DesktopEncryptedWorkspaceState {
            membership_id: Some(bob_member.clone()),
            may_write: true,
            upgrade_required: false,
            ledger_head_hex: Some("head-to-1".to_owned()),
        },
    ));
    e2ee.set_view(DesktopEncryptedMachineSharing {
        owner_membership_id: bob_member,
        ..default_e2ee_view("bob-m")
    });
    let profile = backend.profile().clone();
    let runtime = Arc::new(LodyClientRuntime::new(
        repo,
        backend,
        Arc::new(StubHostBridge),
        e2ee,
        clock as Arc<dyn ClockPort>,
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: tmp.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");
    drop(
        runtime
            .connect_workspace(
                &ws,
                Some(WorkspaceSecurityMode::Encrypted {
                    genesis_hash: "a".repeat(64),
                }),
            )
            .await
            .expect("connect workspace"),
    );
    let window = DesktopWindow::new(Arc::clone(&runtime), Arc::new(|_| {}));
    window.set_meta_sync_timeout_for_test(Some(std::time::Duration::from_millis(1)));

    // statusViewCommand calls read_live_meta_and_workspace_rows -> sync_meta_room_if_remote.
    let err = window
        .authorize_client_command(&ClientCommand::Extended {
            namespace: "runtime".to_owned(),
            action: "statusViewCommand".to_owned(),
            schema_version: 1,
            payload: json!({
                "workspaceId": ws.0,
                "command": { "type": "setPinned", "sessionId": "bob", "pinned": true },
            }),
        })
        .await
        .expect_err("sync timeout must fail with Unavailable");
    assert_eq!(err.kind, PortErrorKind::Unavailable);

    // Cold-miss session/get also surfaces Unavailable instead of native_doc_read_denied.
    let err = window
        .authorize_client_command(&ClientCommand::Session {
            action: "get".to_owned(),
            workspace_id: ws,
            session_id: Some(SessionId("missing-remote".to_owned())),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect_err("cold-miss sync timeout must fail with Unavailable");
    assert_eq!(err.kind, PortErrorKind::Unavailable);
}

#[tokio::test]
async fn workspace_status_sets_stale_true_when_readable_session_count_fails() {
    let tmp = TestTempDir::new("ws-status-stale");
    let ws = WorkspaceId("ws-status-stale".to_owned());
    let bob_member = "2".repeat(32);
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let rows = Arc::new(RwLock::new(BTreeMap::new()));
    let repo = spawn_fake_meta_repo(rows);
    let backend = Arc::new(MockControlBackend::cloud(
        Some("me"),
        WorkspaceVisibilityFacts::default(),
    ));
    let e2ee = Arc::new(MockE2eeEngine::new(
        &ws,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: "a".repeat(64),
        },
        DesktopEncryptedWorkspaceState {
            membership_id: Some(bob_member),
            may_write: true,
            upgrade_required: false,
            ledger_head_hex: Some("head-st-1".to_owned()),
        },
    ));
    e2ee.set_workspace_state_err(Some(PortError::new(
        PortErrorKind::Forbidden,
        "e2ee_workspace_locked",
    )));
    let profile = backend.profile().clone();
    let runtime = Arc::new(LodyClientRuntime::new(
        repo,
        backend,
        Arc::new(StubHostBridge),
        e2ee,
        clock as Arc<dyn ClockPort>,
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: tmp.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: true,
        })
        .await
        .expect("start runtime");
    let window = DesktopWindow::new(Arc::clone(&runtime), Arc::new(|_| {}));

    let filtered = window
        .filter_client_reply(
            ClientReplyFilter::FilterWorkspaceStatus,
            ClientReply::Json {
                schema_version: 1,
                data: json!({
                    "workspaceId": ws.0,
                    "stale": false,
                    "sessionCount": 3,
                }),
            },
        )
        .await
        .expect("filter workspace status");
    let ClientReply::Json { data, .. } = filtered else {
        panic!("expected json reply");
    };
    assert_eq!(data["sessionCount"], json!(0));
    assert_eq!(data["stale"], json!(true));
}
