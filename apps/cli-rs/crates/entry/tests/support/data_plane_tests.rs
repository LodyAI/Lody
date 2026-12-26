use super::*;

#[test]
fn remote_refresh_merges_plain_rows_without_erasing_sessions_or_e2ee_state() {
    let dir = tempfile::tempdir().expect("tempdir");
    let catalog_path = dir.path().join("workspace-catalog.json");
    let sessions = json!([{
        "sessionId": "session-1",
        "workspaceId": "ws-plain",
        "origin": "offline",
        "authorUserId": "user-1",
        "cachedAt": 123
    }]);
    let access_snapshot = json!({"ownerUserId": "owner-1", "verifiedAt": "verified-before"});
    let member_snapshots = json!([{
        "requesterUserId": "member-1",
        "ownerUserId": "owner-1",
        "machineId": "machine-1",
        "verifiedAt": "member-verified"
    }]);
    let e2ee_workspace = json!({
        "workspaceId": "ws-e2ee",
        "name": "Encrypted",
        "slug": "encrypted",
        "role": "owner",
        "contentMode": "e2ee",
        "genesisHash": "11".repeat(32),
        "state": "active",
        "cachedAt": 77,
        "machine": {"machineId": "machine-1", "machineName": "Old Mac", "cachedAt": 77},
        "customNodeField": {"keep": true}
    });
    fs::write(
        &catalog_path,
        serde_json::to_vec(&json!({
            "version": 1,
            "identity": {"userId": "user-1", "identityExtension": "keep"},
            "machine": {"machineId": "machine-1", "machineName": "Old Mac"},
            "workspaces": [
                {
                    "workspaceId": "ws-plain",
                    "name": "Old name",
                    "slug": "plain",
                    "role": "member",
                    "contentMode": "plaintext",
                    "state": "active",
                    "cachedAt": 10,
                    "machine": {"machineId": "machine-1", "machineName": "Old Mac", "cachedAt": 10},
                    "accessSnapshot": access_snapshot,
                    "memberAccessSnapshots": member_snapshots,
                    "nodeExtension": {"preserve": true}
                },
                e2ee_workspace
            ],
            "sessions": sessions,
            "nodeTopLevel": {"preserve": true}
        }))
        .expect("encode catalog"),
    )
    .expect("seed catalog");

    let bootstrap = RemoteCatalogBootstrap {
        user_id: "user-1".to_string(),
        machine_name: Some("New Mac".to_string()),
        workspaces: vec![
            lody_app::RemoteCatalogWorkspace {
                workspace_id: "ws-plain".to_string(),
                name: "Plain updated".to_string(),
                slug: "plain".to_string(),
                role: "owner".to_string(),
            },
            lody_app::RemoteCatalogWorkspace {
                workspace_id: "ws-new".to_string(),
                name: "New plain".to_string(),
                slug: "new-plain".to_string(),
                role: "member".to_string(),
            },
        ],
    };
    write_remote_workspace_catalog(&catalog_path, "machine-1", "Fallback", &bootstrap, 999);

    let written: Value = serde_json::from_slice(&fs::read(&catalog_path).expect("read catalog"))
        .expect("parse catalog");
    assert_eq!(written.get("sessions"), Some(&sessions));
    assert_eq!(
        written.get("nodeTopLevel"),
        Some(&json!({"preserve": true}))
    );
    assert_eq!(
        written.pointer("/identity/identityExtension"),
        Some(&json!("keep"))
    );
    let workspaces = written
        .get("workspaces")
        .and_then(Value::as_array)
        .expect("workspaces");
    let plain = workspaces
        .iter()
        .find(|workspace| workspace.get("workspaceId").and_then(Value::as_str) == Some("ws-plain"))
        .expect("plain workspace");
    assert_eq!(plain.get("accessSnapshot"), Some(&access_snapshot));
    assert_eq!(plain.get("memberAccessSnapshots"), Some(&member_snapshots));
    assert_eq!(plain.get("nodeExtension"), Some(&json!({"preserve": true})));
    assert_eq!(
        plain.get("name").and_then(Value::as_str),
        Some("Plain updated")
    );
    assert_eq!(
        plain.get("contentMode").and_then(Value::as_str),
        Some("plaintext")
    );
    let encrypted = workspaces
        .iter()
        .find(|workspace| workspace.get("workspaceId").and_then(Value::as_str) == Some("ws-e2ee"))
        .expect("encrypted workspace");
    assert_eq!(encrypted, &e2ee_workspace);
    let new_plain = workspaces
        .iter()
        .find(|workspace| workspace.get("workspaceId").and_then(Value::as_str) == Some("ws-new"))
        .expect("new plain workspace");
    assert!(new_plain.get("accessSnapshot").is_none());
    let cached = read_cached_remote_workspace_catalog(&catalog_path).expect("cached catalog");
    assert_eq!(
        cached
            .workspaces
            .iter()
            .map(|workspace| workspace.workspace_id.as_str())
            .collect::<Vec<_>>(),
        ["ws-new", "ws-plain"]
    );
}

#[test]
fn read_cached_remote_workspace_catalog_accepts_ts_omitted_mode_and_gates_e2ee() {
    let dir = tempfile::tempdir().expect("tempdir");
    let catalog_path = dir.path().join("workspace-catalog.json");
    let bound_dir = dir.path().join("e2ee/acc-hash/ws-bound");
    fs::create_dir_all(&bound_dir).expect("mkdir bound");
    fs::write(bound_dir.join("binding.json"), "{}").expect("write binding");
    fs::write(dir.path().join("e2ee/controller-index.json"), "{}").expect("write sibling");

    let catalog = json!({
        "version": 1,
        "identity": {"userId": "user-1"},
        "machine": {"machineId": "machine-1", "machineName": "Mac"},
        "e2ee": {"ws-map-e2ee": {"genesisHash": "aa".repeat(32)}},
        "workspaces": [
            {"workspaceId": "ws-ts-plain", "name": "TS Plain", "slug": "ts-plain", "role": "owner", "state": "active"},
            {"workspaceId": "ws-explicit", "name": "Explicit", "slug": "explicit", "role": "owner", "contentMode": "plaintext", "state": "active"},
            {"workspaceId": "ws-e2ee-mode", "name": "E2EE Mode", "slug": "e2ee-mode", "role": "owner", "contentMode": "e2ee", "state": "active"},
            {"workspaceId": "ws-unknown-mode", "name": "Unknown", "slug": "unknown", "role": "owner", "contentMode": "future_v2", "state": "active"},
            {"workspaceId": "ws-num-mode", "name": "Num", "slug": "num", "role": "owner", "contentMode": 123, "state": "active"},
            {"workspaceId": "ws-genesis", "name": "Genesis", "slug": "gen", "role": "owner", "genesisHash": "bb".repeat(32), "state": "active"},
            {"workspaceId": "ws-binding-field", "name": "Binding Field", "slug": "bf", "role": "owner", "e2eeBinding": {"v": 1}, "state": "active"},
            {"workspaceId": "ws-crypto-org", "name": "Crypto Org", "slug": "co", "role": "owner", "cryptoOrgId": "org-1", "state": "active"},
            {"workspaceId": "ws-map-e2ee", "name": "Map E2EE", "slug": "map", "role": "owner", "state": "active"},
            {"workspaceId": "ws-bound", "name": "Bound Disk", "slug": "bound", "role": "owner", "state": "active"}
        ]
    });
    fs::write(&catalog_path, serde_json::to_vec(&catalog).expect("encode")).expect("write catalog");

    let cached = read_cached_remote_workspace_catalog(&catalog_path).expect("cached catalog");
    assert_eq!(
        cached
            .workspaces
            .iter()
            .map(|w| w.workspace_id.as_str())
            .collect::<Vec<_>>(),
        ["ws-ts-plain", "ws-explicit"]
    );

    fs::write(
        dir.path().join("workspace-catalog.json.e2ee"),
        serde_json::to_vec(&json!({
            "version": 1,
            "workspaces": [{"workspaceId": "ws-ts-plain", "contentMode": "e2ee"}]
        }))
        .expect("encode e2ee sidecar"),
    )
    .expect("write e2ee sidecar");
    let cached_with_sidecar =
        read_cached_remote_workspace_catalog(&catalog_path).expect("cached with sidecar");
    assert_eq!(
        cached_with_sidecar
            .workspaces
            .iter()
            .map(|w| w.workspace_id.as_str())
            .collect::<Vec<_>>(),
        ["ws-explicit"]
    );
}

#[test]
fn read_cached_remote_workspace_catalog_separates_machine_wide_from_workspace_evidence() {
    // 1. .e2ee-invalid keeps explicit plaintext and legacy slug=local, rejects omitted cloud,
    //    and still rejects explicit plaintext listed in .e2ee or backed by binding.json.
    let dir = tempfile::tempdir().expect("tempdir");
    let catalog_path = dir.path().join("workspace-catalog.json");
    let bound_spoof = dir.path().join("e2ee/acc-hash/ws-spoof-local");
    fs::create_dir_all(&bound_spoof).expect("mkdir spoof");
    fs::write(bound_spoof.join("binding.json"), "{}").expect("write spoof binding");
    let bound_explicit = dir.path().join("e2ee/acc-hash/ws-explicit-bound");
    fs::create_dir_all(&bound_explicit).expect("mkdir explicit");
    fs::write(bound_explicit.join("binding.json"), "{}").expect("write explicit binding");
    fs::write(dir.path().join("workspace-catalog.json.e2ee-invalid"), "{}").expect("invalid");
    fs::write(
        dir.path().join("workspace-catalog.json.e2ee"),
        json!({"workspaces": [{"workspaceId": "ws-explicit-sidecar"}]}).to_string(),
    )
    .expect("sidecar");

    let write_catalog = |e2ee_field: Value| {
        let mut doc = json!({
            "version": 1,
            "identity": {"userId": "user-1"},
            "machine": {"machineId": "machine-1", "machineName": "Mac"},
            "workspaces": [
                {"workspaceId": "ws-omitted", "name": "Omitted", "slug": "omitted", "role": "owner", "state": "active"},
                {"workspaceId": "ws-explicit", "name": "Explicit", "slug": "explicit", "role": "owner", "contentMode": "plaintext", "state": "active"},
                {"workspaceId": "ws-explicit-bound", "name": "Bound", "slug": "bound", "role": "owner", "contentMode": "plaintext", "state": "active"},
                {"workspaceId": "ws-explicit-sidecar", "name": "Sidecar", "slug": "sidecar", "role": "owner", "contentMode": "plaintext", "state": "active"},
                {"workspaceId": "ws-spoof-local", "name": "Spoof", "slug": "local", "role": "owner", "state": "active"},
                {"workspaceId": "ws-encrypted-str", "name": "EncStr", "slug": "enc-str", "role": "owner", "encrypted": "true", "state": "active"},
                {"workspaceId": "ws-encrypted-num", "name": "EncNum", "slug": "enc-num", "role": "owner", "encrypted": 1, "state": "active"},
                {"workspaceId": "ws-encrypted-obj", "name": "EncObj", "slug": "enc-obj", "role": "owner", "encrypted": {}, "state": "active"}
            ]
        });
        if !e2ee_field.is_null() {
            doc["e2ee"] = e2ee_field;
        }
        fs::write(&catalog_path, serde_json::to_vec(&doc).expect("encode")).expect("write catalog");
    };

    write_catalog(Value::Null);
    let cached = read_cached_remote_workspace_catalog(&catalog_path).expect("cached");
    assert_eq!(
        cached
            .workspaces
            .iter()
            .map(|w| w.workspace_id.as_str())
            .collect::<Vec<_>>(),
        ["ws-explicit"]
    );

    // 2. Malformed .e2ee (corrupt JSON, and non-string workspaceId) keeps explicit plaintext and
    //    rejects omitted cloud rows.
    fs::remove_file(dir.path().join("workspace-catalog.json.e2ee-invalid")).expect("rm invalid");
    for bad_sidecar in [
        "{bad".to_string(),
        json!({"workspaces": [{"workspaceId": 123}]}).to_string(),
    ] {
        fs::write(dir.path().join("workspace-catalog.json.e2ee"), &bad_sidecar)
            .expect("write bad sidecar");
        let cached = read_cached_remote_workspace_catalog(&catalog_path).expect("cached");
        assert_eq!(
            cached
                .workspaces
                .iter()
                .map(|w| w.workspace_id.as_str())
                .collect::<Vec<_>>(),
            ["ws-explicit", "ws-explicit-sidecar"],
            "bad_sidecar={bad_sidecar}"
        );
    }

    // 3. Non-object top-level e2ee keeps explicit plaintext and rejects omitted cloud rows.
    fs::remove_file(dir.path().join("workspace-catalog.json.e2ee")).expect("rm sidecar");
    for corrupt_e2ee in [json!(true), json!([])] {
        write_catalog(corrupt_e2ee.clone());
        let cached = read_cached_remote_workspace_catalog(&catalog_path).expect("cached");
        assert_eq!(
            cached
                .workspaces
                .iter()
                .map(|w| w.workspace_id.as_str())
                .collect::<Vec<_>>(),
            ["ws-explicit", "ws-explicit-sidecar"],
            "corrupt_e2ee={corrupt_e2ee}"
        );
    }
}

struct StubDataPlaneSync {
    imports: Mutex<Vec<DataPlaneDelta>>,
    next_export: Mutex<Option<String>>,
    next_custom_export: Mutex<Option<lody_app::DataPlaneSyncResult>>,
    export_seq: AtomicU64,
}

impl StubDataPlaneSync {
    fn new() -> Self {
        Self {
            imports: Mutex::new(Vec::new()),
            next_export: Mutex::new(None),
            next_custom_export: Mutex::new(None),
            export_seq: AtomicU64::new(1),
        }
    }
}

impl DataPlaneSyncPort for StubDataPlaneSync {
    fn export_room_delta(
        &self,
        _workspace_id: &WorkspaceId,
        _room: &DataPlaneRoom,
        _have_version: Option<&str>,
    ) -> PortResult<lody_app::DataPlaneSyncResult> {
        if let Some(custom) = self.next_custom_export.lock().clone() {
            return Ok(custom);
        }
        let payload = self
            .next_export
            .lock()
            .as_ref()
            .map(|b64| DataPlaneDelta::DocUpdate {
                data_base64: b64.clone(),
            });
        let ver = self.export_seq.fetch_add(1, Ordering::Relaxed);
        Ok(lody_app::DataPlaneSyncResult {
            payload,
            server_version: Some(format!("v-{ver}")),
        })
    }

    fn import_room_delta(
        &self,
        _workspace_id: &WorkspaceId,
        _room: &DataPlaneRoom,
        payload: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        self.imports.lock().push(payload);
        let ver = self.export_seq.fetch_add(1, Ordering::Relaxed);
        Ok(Some(format!("v-{ver}")))
    }
}

#[cfg(unix)]
type DpStream = tokio::net::UnixStream;
#[cfg(windows)]
type DpStream = tokio::net::windows::named_pipe::NamedPipeClient;

async fn connect_and_auth_dp(
    sock_path: &Path,
    token: &str,
) -> (
    BufReader<tokio::io::ReadHalf<DpStream>>,
    tokio::io::WriteHalf<DpStream>,
) {
    #[cfg(unix)]
    let stream = tokio::net::UnixStream::connect(sock_path)
        .await
        .expect("connect dp uds");
    #[cfg(windows)]
    let stream = connect_local_loro_data_plane_pipe(&sock_path.to_string_lossy())
        .await
        .expect("connect dp named pipe");
    let (read_half, mut write_half) = tokio::io::split(stream);
    let mut reader = BufReader::new(read_half);
    let auth = format!("{}\n", json!({ "type": "authenticate", "token": token }));
    write_half
        .write_all(auth.as_bytes())
        .await
        .expect("write auth");
    let mut ack = String::new();
    reader.read_line(&mut ack).await.expect("read auth ack");
    assert!(
        ack.contains("\"authenticated\""),
        "expected auth ack: {ack}"
    );
    (reader, write_half)
}

async fn read_dp_json(reader: &mut BufReader<tokio::io::ReadHalf<DpStream>>) -> Value {
    let mut line = String::new();
    let n = tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut line))
        .await
        .expect("dp read timeout")
        .expect("dp read ok");
    assert!(n > 0, "unexpected EOF reading data-plane frame");
    serde_json::from_str(line.trim()).expect("valid dp json")
}

#[tokio::test]
async fn oversized_doc_update_chunks_and_frames_are_rejected_deterministically() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sync_port = Arc::new(StubDataPlaneSync::new());
    let shutdown = CancellationToken::new();
    let limits = DataPlaneLimits {
        max_frame_bytes: 2048,
        max_payload_bytes: 512,
        max_assembled_bytes: 1024,
        max_chunk_count: 3,
        max_chunk_assemblies_per_conn: 4,
        max_queued_frames: 32,
        max_queued_bytes: 64 * 1024,
        max_ephemeral_frames: 16,
        max_ephemeral_bytes: 16 * 1024,
    };
    let (sock_path, _broadcaster, server_task) = start_local_loro_data_plane_server_with_limits(
        dir.path(),
        "test-limits",
        "tok-dp-limits".to_string(),
        Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
        None,
        limits,
        shutdown.clone(),
    )
    .await
    .expect("start dp");

    let (mut reader, mut writer) = connect_and_auth_dp(&sock_path, "tok-dp-limits").await;
    let room = json!({ "scope": "doc", "docId": "doc-1" });

    // 1. Single chunk exceeding max_payload_bytes (600 > 512) is rejected.
    let big_chunk = json!({
        "type": "update",
        "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
        "workspaceId": "ws-1",
        "peerId": "peer-1",
        "room": room,
        "payload": {
            "kind": "doc-update-chunk",
            "transferId": "xfer-too-big-single",
            "chunkIndex": 0,
            "chunkCount": 1,
            "dataBase64": "A".repeat(600),
        }
    });
    writer
        .write_all(format!("{big_chunk}\n").as_bytes())
        .await
        .expect("write big chunk");
    let err1 = read_dp_json(&mut reader).await;
    assert_eq!(err1["type"], "error");
    assert_eq!(err1["code"], LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE);

    // 2. chunkCount exceeding max_chunk_count (4 > 3) is rejected on first chunk.
    let too_many_chunks = json!({
        "type": "update",
        "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
        "workspaceId": "ws-1",
        "peerId": "peer-1",
        "room": room,
        "payload": {
            "kind": "doc-update-chunk",
            "transferId": "xfer-too-many",
            "chunkIndex": 0,
            "chunkCount": 4,
            "dataBase64": "AAAA",
        }
    });
    writer
        .write_all(format!("{too_many_chunks}\n").as_bytes())
        .await
        .expect("write too many chunks");
    let err2 = read_dp_json(&mut reader).await;
    assert_eq!(err2["type"], "error");
    assert_eq!(err2["code"], LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE);

    // 3. Multi-chunk assembly whose cumulative size exceeds max_assembled_bytes (1200 > 1024) is rejected.
    for idx in 0..3 {
        let chunk = json!({
            "type": "update",
            "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
            "workspaceId": "ws-1",
            "peerId": "peer-1",
            "room": room,
            "payload": {
                "kind": "doc-update-chunk",
                "transferId": "xfer-assembled-overflow",
                "chunkIndex": idx,
                "chunkCount": 3,
                "dataBase64": "B".repeat(400),
            }
        });
        writer
            .write_all(format!("{chunk}\n").as_bytes())
            .await
            .expect("write assembled overflow chunk");
    }
    let err3 = read_dp_json(&mut reader).await;
    assert_eq!(err3["type"], "error");
    assert_eq!(err3["code"], LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE);
    assert!(
        sync_port.imports.lock().is_empty(),
        "rejected chunked transfers must never reach import_room_delta"
    );

    // 4. Single line exceeding max_frame_bytes (2048) is rejected without killing the connection.
    let huge_line = format!(
        "{{\"type\":\"ping\",\"protocolVersion\":{},\"pad\":\"{}\"}}\n",
        LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
        "C".repeat(2500)
    );
    writer
        .write_all(huge_line.as_bytes())
        .await
        .expect("write huge line");
    let err4 = read_dp_json(&mut reader).await;
    assert_eq!(err4["type"], "error");
    assert_eq!(err4["code"], LOCAL_LORO_DATA_PLANE_PAYLOAD_TOO_LARGE);

    // Connection remains alive for valid control frames.
    let ping = format!(
        "{}\n",
        json!({ "type": "ping", "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION })
    );
    writer.write_all(ping.as_bytes()).await.expect("write ping");
    let pong = read_dp_json(&mut reader).await;
    assert_eq!(pong["type"], "pong");

    shutdown.cancel();
    server_task.await.expect("dp server join");
}

#[tokio::test]
async fn slow_consumer_on_ordered_room_stream_is_disconnected_and_can_resync() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sync_port = Arc::new(StubDataPlaneSync::new());
    let shutdown = CancellationToken::new();
    let limits = DataPlaneLimits {
        max_frame_bytes: 64 * 1024,
        max_payload_bytes: 32 * 1024,
        max_assembled_bytes: 128 * 1024,
        max_chunk_count: 64,
        max_chunk_assemblies_per_conn: 16,
        max_queued_frames: 4,
        max_queued_bytes: 4096,
        max_ephemeral_frames: 8,
        max_ephemeral_bytes: 4096,
    };
    let (sock_path, broadcaster, server_task) = start_local_loro_data_plane_server_with_limits(
        dir.path(),
        "test-slow",
        "tok-dp-slow".to_string(),
        Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
        None,
        limits,
        shutdown.clone(),
    )
    .await
    .expect("start dp");

    let (mut reader, mut writer) = connect_and_auth_dp(&sock_path, "tok-dp-slow").await;
    let room = DataPlaneRoom::Doc {
        doc_id: "doc-slow".to_string(),
    };
    let join = json!({
        "type": "join",
        "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
        "workspaceId": "ws-slow",
        "peerId": "peer-slow",
        "requestId": "req-1",
        "room": room,
    });
    writer
        .write_all(format!("{join}\n").as_bytes())
        .await
        .expect("write join");
    let joined = read_dp_json(&mut reader).await;
    assert_eq!(joined["type"], "joined");
    let status = read_dp_json(&mut reader).await;
    assert_eq!(status["type"], "room-status");
    assert_eq!(status["status"], "joined");
    assert_eq!(broadcaster.active_connection_count(), 1);
    assert_eq!(broadcaster.room_subscriber_count("ws-slow", &room), 1);

    // Client stops reading completely while server publishes 16 KiB deltas.
    // Once socket send buffer fills, bounded queue (max 4 frames / 4096 bytes) trips and disconnects.
    *sync_port.next_export.lock() = Some("X".repeat(16 * 1024));
    let mut disconnected = false;
    for _ in 0..256 {
        broadcaster
            .notify_room_updated("ws-slow", room.clone())
            .await;
        if broadcaster.active_connection_count() == 0 {
            disconnected = true;
            break;
        }
        tokio::task::yield_now().await;
    }
    assert!(
        disconnected,
        "slow consumer must be explicitly disconnected instead of growing queue unboundedly"
    );
    assert_eq!(broadcaster.room_subscriber_count("ws-slow", &room), 0);

    // Draining the old reader hits EOF because the daemon closed the socket.
    let mut drain_buf = String::new();
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            drain_buf.clear();
            if reader.read_line(&mut drain_buf).await.expect("drain read") == 0 {
                break;
            }
        }
    })
    .await
    .expect("old slow socket did not reach EOF");
    drop(reader);
    drop(writer);

    // Reconnecting on a fresh socket catches up and resynchronizes cleanly.
    *sync_port.next_export.lock() = Some("LATEST_SNAPSHOT".to_string());
    let (mut reader2, mut writer2) = connect_and_auth_dp(&sock_path, "tok-dp-slow").await;
    let rejoin = json!({
        "type": "join",
        "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
        "workspaceId": "ws-slow",
        "peerId": "peer-slow",
        "requestId": "req-2",
        "room": room,
    });
    writer2
        .write_all(format!("{rejoin}\n").as_bytes())
        .await
        .expect("write rejoin");
    let rejoined = read_dp_json(&mut reader2).await;
    assert_eq!(rejoined["type"], "joined");
    assert_eq!(rejoined["payload"]["dataBase64"], "LATEST_SNAPSHOT");

    shutdown.cancel();
    server_task.await.expect("dp server join");
}

#[tokio::test]
async fn ephemeral_monitor_burst_is_bounded_and_preserves_ordered_room_sync() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sync_port = Arc::new(StubDataPlaneSync::new());
    let shutdown = CancellationToken::new();
    let limits = DataPlaneLimits {
        max_frame_bytes: 64 * 1024,
        max_payload_bytes: 32 * 1024,
        max_assembled_bytes: 128 * 1024,
        max_chunk_count: 64,
        max_chunk_assemblies_per_conn: 16,
        max_queued_frames: 64,
        max_queued_bytes: 64 * 1024,
        max_ephemeral_frames: 3,
        max_ephemeral_bytes: 4096,
    };
    let (sock_path, broadcaster, server_task) = start_local_loro_data_plane_server_with_limits(
        dir.path(),
        "test-ephemeral",
        "tok-dp-eph".to_string(),
        Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
        None,
        limits,
        shutdown.clone(),
    )
    .await
    .expect("start dp");

    let (mut reader, mut writer) = connect_and_auth_dp(&sock_path, "tok-dp-eph").await;
    let room = DataPlaneRoom::Doc {
        doc_id: "doc-eph".to_string(),
    };
    let join = json!({
        "type": "join",
        "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
        "workspaceId": "ws-eph",
        "peerId": "peer-eph",
        "requestId": "req-eph",
        "room": room,
    });
    writer
        .write_all(format!("{join}\n").as_bytes())
        .await
        .expect("write join");
    let _ = read_dp_json(&mut reader).await;
    let _ = read_dp_json(&mut reader).await;

    // Enqueue many ephemeral machine-monitor broadcasts while reader pauses, plus one ordered update.
    for seq in 0..20 {
        let frame = format!(
            "{}\n",
            json!({
                "type": "machine-monitor",
                "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
                "workspaceId": "ws-eph",
                "dataBase64": format!("m-{seq}"),
            })
        );
        broadcaster.hub.broadcast_raw(&frame);
    }
    *sync_port.next_export.lock() = Some("ORDERED_DELTA".to_string());
    broadcaster
        .notify_room_updated("ws-eph", room.clone())
        .await;

    // Connection stays alive (ephemeral burst evicted stale snapshots, never disconnected room).
    assert_eq!(broadcaster.active_connection_count(), 1);

    let ping = format!(
        "{}\n",
        json!({ "type": "ping", "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION })
    );
    writer.write_all(ping.as_bytes()).await.expect("write ping");

    let mut saw_ordered_update = false;
    let mut saw_pong = false;
    while !saw_pong {
        let msg = read_dp_json(&mut reader).await;
        if msg["type"] == "update" && msg["payload"]["dataBase64"] == "ORDERED_DELTA" {
            saw_ordered_update = true;
        } else if msg["type"] == "pong" {
            saw_pong = true;
        }
    }
    assert!(
        saw_ordered_update,
        "ordered room update must be delivered despite ephemeral burst"
    );

    shutdown.cancel();
    server_task.await.expect("dp server join");
}

#[tokio::test]
async fn flock_join_with_large_server_version_stays_within_max_frame_bytes() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sync_port = Arc::new(StubDataPlaneSync::new());

    let mut entries = Map::new();
    let mut version_map = Map::new();
    for idx in 0..40 {
        let peer_id = format!("ephemeral-peer-{idx:04}");
        version_map.insert(
            peer_id.clone(),
            json!({ "physicalTime": 1_700_000_000_000u64 + idx as u64, "logicalCounter": 1 }),
        );
        entries.insert(
            format!("[\"m\",\"session-{idx}\",\"title\"]"),
            json!({
                "c": format!("{},1,{peer_id}", 1_700_000_000_000u64 + idx as u64),
                "d": format!("工作区同步-{}-{}", "字".repeat(20), idx),
            }),
        );
    }
    let server_version = serde_json::to_string(&Value::Object(version_map)).expect("sv json");
    *sync_port.next_custom_export.lock() = Some(lody_app::DataPlaneSyncResult {
        payload: Some(DataPlaneDelta::FlockJson {
            bundle: json!({ "version": 0, "entries": entries }),
        }),
        server_version: Some(server_version.clone()),
    });

    let max_frame_bytes = 4096usize;
    let limits = DataPlaneLimits {
        max_frame_bytes,
        max_payload_bytes: max_frame_bytes - 256,
        max_assembled_bytes: 64 * 1024,
        max_chunk_count: 64,
        max_chunk_assemblies_per_conn: 4,
        max_queued_frames: 64,
        max_queued_bytes: 128 * 1024,
        max_ephemeral_frames: 16,
        max_ephemeral_bytes: 16 * 1024,
    };
    let shutdown = CancellationToken::new();
    let (sock_path, _broadcaster, server_task) = start_local_loro_data_plane_server_with_limits(
        dir.path(),
        "test-large-sv",
        "tok-dp-large-sv".to_string(),
        Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
        None,
        limits,
        shutdown.clone(),
    )
    .await
    .expect("start dp");

    let (mut reader, mut writer) = connect_and_auth_dp(&sock_path, "tok-dp-large-sv").await;
    let join = json!({
        "type": "join",
        "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
        "workspaceId": "ws-large-sv",
        "peerId": "peer-large-sv",
        "requestId": "req-large-sv",
        "room": { "scope": "meta" },
    });
    writer
        .write_all(format!("{join}\n").as_bytes())
        .await
        .expect("write join");

    let ping = format!(
        "{}\n",
        json!({ "type": "ping", "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION })
    );
    writer.write_all(ping.as_bytes()).await.expect("write ping");

    let mut saw_joined = false;
    let mut advertised_catch_up_chunks: Option<usize> = None;
    let mut update_chunk_count = 0usize;
    let mut collected_entries = Map::new();
    loop {
        let mut raw_line = String::new();
        let n = tokio::time::timeout(Duration::from_secs(2), reader.read_line(&mut raw_line))
            .await
            .expect("read timeout")
            .expect("read ok");
        assert!(n > 0, "unexpected EOF");
        assert!(
            raw_line.len() <= max_frame_bytes,
            "outbound frame {} bytes exceeded max_frame_bytes {}",
            raw_line.len(),
            max_frame_bytes
        );
        let msg: Value = serde_json::from_str(raw_line.trim()).expect("valid json");
        match msg["type"].as_str() {
            Some("joined") => {
                saw_joined = true;
                assert_eq!(msg["serverVersion"], server_version);
                assert!(msg.get("payload").is_none());
                advertised_catch_up_chunks = msg["catchUpChunks"].as_u64().map(|n| n as usize);
            }
            Some("update") => {
                update_chunk_count += 1;
                assert!(
                    msg.get("serverVersion").is_none(),
                    "chunked join updates should not repeat serverVersion"
                );
                assert_eq!(msg["requestId"], "req-large-sv");
                if let Some(map) = msg["payload"]["bundle"]["entries"].as_object() {
                    for (k, v) in map {
                        collected_entries.insert(k.clone(), v.clone());
                    }
                }
            }
            Some("pong") => break,
            Some("room-status") => {}
            other => panic!("unexpected data-plane message: {other:?} -> {msg}"),
        }
    }

    assert!(saw_joined, "client must receive joined reply");
    assert!(update_chunk_count > 1);
    assert_eq!(advertised_catch_up_chunks, Some(update_chunk_count));
    assert_eq!(collected_entries.len(), 40);

    shutdown.cancel();
    server_task.await.expect("dp server join");
}

#[test]
fn chunk_flock_bundle_orders_entries_by_clock_ascending_not_key() {
    // Key "a" has a NEWER clock (2000) than key "z" (1000) from the same peer.
    // Chunk 0 must carry the older clock ("z") so a mid-stream disconnect never
    // advances the client's peer frontier past an undelivered older record.
    let bundle = json!({
        "version": 0,
        "entries": {
            "[\"a\",\"newer\"]": { "c": "2000,0,peer-same", "d": "X".repeat(80) },
            "[\"z\",\"older\"]": { "c": "1000,0,peer-same", "d": "Y".repeat(80) },
        }
    });
    let chunks = chunk_flock_bundle(&bundle, 190).expect("chunkable bundle");
    assert_eq!(chunks.len(), 2);
    let chunk0_entries = chunks[0]["entries"].as_object().expect("chunk0 entries");
    let chunk1_entries = chunks[1]["entries"].as_object().expect("chunk1 entries");
    assert!(chunk0_entries.contains_key("[\"z\",\"older\"]"));
    assert!(!chunk0_entries.contains_key("[\"a\",\"newer\"]"));
    assert!(chunk1_entries.contains_key("[\"a\",\"newer\"]"));
}

#[cfg(unix)]
#[test]
fn long_path_data_plane_uds_enforces_s1_and_rejects_shared_tmp() {
    use std::os::unix::fs::PermissionsExt;

    let sandbox = tempfile::tempdir().expect("tempdir");
    let shared_tmp = sandbox.path().join("shared-tmp");
    fs::create_dir_all(&shared_tmp).expect("mkdir shared-tmp");
    fs::set_permissions(&shared_tmp, fs::Permissions::from_mode(0o777))
        .expect("chmod shared-tmp 0777");

    let private_runtime = sandbox.path().join("rt");
    fs::create_dir_all(&private_runtime).expect("mkdir runtime");
    fs::set_permissions(&private_runtime, fs::Permissions::from_mode(0o700))
        .expect("chmod runtime 0700");

    let private_home = sandbox.path().join("home");
    fs::create_dir_all(&private_home).expect("mkdir home");
    fs::set_permissions(&private_home, fs::Permissions::from_mode(0o755)).expect("chmod home 0755");

    let deep_data_dir = sandbox
        .path()
        .join("deep-e2e-directory-segment-aaaaaaaaaaaaaaaaaaaaaaaa")
        .join("nested-segment-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    fs::create_dir_all(&deep_data_dir).expect("mkdir deep_data_dir");
    assert!(
        deep_data_dir
            .join("run")
            .join("dp.sock")
            .as_os_str()
            .as_encoded_bytes()
            .len()
            > MAX_UNIX_SOCKET_PATH_BYTES,
        "test fixture data_dir must exceed sun_path limit"
    );

    // 1. Private 0700 XDG_RUNTIME_DIR is preferred over shared 0777 /tmp.
    let sock_rt = resolve_data_plane_socket_path_with_roots(
        &deep_data_dir,
        "lody-oss",
        Some(&private_runtime),
        Some(&shared_tmp),
        Some(&private_home),
    )
    .expect("resolve via private runtime_dir");
    assert!(sock_rt.starts_with(&private_runtime));
    assert!(sock_rt.as_os_str().as_encoded_bytes().len() <= MAX_UNIX_SOCKET_PATH_BYTES);
    assert!(
        fs::read_dir(&shared_tmp)
            .expect("read shared_tmp")
            .next()
            .is_none(),
        "must never touch shared world-writable tmp"
    );

    // 2. Without XDG_RUNTIME_DIR and with shared 0777 temp_dir, skips shared temp_dir and uses $HOME/.lody-run (0700).
    let sock_home = resolve_data_plane_socket_path_with_roots(
        &deep_data_dir,
        "lody-oss",
        None,
        Some(&shared_tmp),
        Some(&private_home),
    )
    .expect("resolve via private home_dir");
    assert!(sock_home.starts_with(private_home.join(".lody-run")));
    assert!(sock_home.as_os_str().as_encoded_bytes().len() <= MAX_UNIX_SOCKET_PATH_BYTES);
    assert_eq!(
        fs::metadata(private_home.join(".lody-run"))
            .expect("stat .lody-run")
            .permissions()
            .mode()
            & 0o777,
        0o700
    );

    // 3. With only shared 0777 temp_dir and no safe runtime/home dir, fails closed.
    let err = resolve_data_plane_socket_path_with_roots(
        &deep_data_dir,
        "lody-oss",
        None,
        Some(&shared_tmp),
        None,
    )
    .expect_err("must fail closed when no private short root exists");
    assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
    assert!(err.to_string().contains("local_ipc_socket_path_too_long"));
    assert!(
        fs::read_dir(&shared_tmp)
            .expect("read shared_tmp")
            .next()
            .is_none(),
        "fail-closed path must not touch shared tmp"
    );
}

#[tokio::test]
async fn window_without_a_joined_room_can_subscribe_to_workspace_updates() {
    let dir = tempfile::tempdir().expect("tempdir");
    let shutdown = CancellationToken::new();
    let (sock_path, server_task) = start_local_loro_data_plane_server(
        dir.path(),
        "test-subscribe",
        "tok-dp-sub".to_string(),
        Arc::new(StubDataPlaneSync::new()),
        shutdown.clone(),
    )
    .await
    .expect("start dp");
    let (mut reader, mut writer) = connect_and_auth_dp(&sock_path, "tok-dp-sub").await;
    for message in [
        json!({
            "type": "subscribe",
            "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
            "workspaceId": "ws-sub",
            "peerId": "peer-sub",
        }),
        json!({
            "type": "ping",
            "protocolVersion": LOCAL_LORO_DATA_PLANE_PROTOCOL_VERSION,
        }),
    ] {
        writer
            .write_all(format!("{message}\n").as_bytes())
            .await
            .expect("write message");
    }
    let reply = read_dp_json(&mut reader).await;
    assert_eq!(reply["type"], "pong", "subscribe was refused: {reply}");
    shutdown.cancel();
    server_task.await.expect("server stops");
}
