use super::*;
use lody_ports::MachineId;

#[test]
fn meta_snapshot_replay_checks_each_key_and_preserves_tombstones_and_local_writes() {
    let hub = LoroEngineHub::in_memory(MachineId("writer".into()));
    let ws = WorkspaceId("replay".into());
    let room = RoomKey::meta();
    let mut remote = Flock::create(FormatConfig::v1(), "server").unwrap();
    let mut rng = 83u64;
    for i in 0..1024 {
        let payload: String = (0..512)
            .map(|_| {
                rng = rng.wrapping_mul(6364136223846793005).wrapping_add(1);
                (b'a' + ((rng >> 32) % 26) as u8) as char
            })
            .collect();
        remote
            .put(
                vec![json!("m"), json!(format!("session-{i}")), json!("title")],
                json!(payload),
                Some(10_000 + i),
            )
            .unwrap();
    }
    let apply = |remote: &mut Flock| {
        let bytes = remote.export_file_v2_bytes().unwrap();
        assert!(bytes.len() > 256 * 1024);
        hub.import_room_delta_and_merge_version(
            &ws,
            &DataPlaneRoom::Meta,
            None,
            DataPlaneDelta::FlockBinary {
                data_base64: STANDARD.encode(bytes),
            },
        )
        .unwrap()
    };
    apply(&mut remote);
    let before = hub.probe_flock_room_tx(&ws, &room).unwrap();
    assert!(
        hub.reduce_meta_snapshot(&ws, &mut remote)
            .unwrap()
            .unwrap()
            .1
            .entries
            .is_empty()
    );
    apply(&mut remote);
    assert_eq!(before, hub.probe_flock_room_tx(&ws, &room).unwrap());
    hub.flock_put(&ws, &room, &["m", "session-5", "title"], &json!("local"))
        .unwrap();
    remote
        .delete(
            vec![json!("m"), json!("session-7"), json!("title")],
            Some(30000),
        )
        .unwrap();
    remote
        .put(
            vec![json!("m"), json!("session-8"), json!("title")],
            json!("remote"),
            Some(30001),
        )
        .unwrap();
    assert_eq!(
        hub.reduce_meta_snapshot(&ws, &mut remote)
            .unwrap()
            .unwrap()
            .1
            .entries
            .len(),
        2
    );
    let version = apply(&mut remote);
    let read = |id: &str| {
        hub.flock_get_optional(&ws, &room, &["m", id, "title"])
            .unwrap()
    };
    assert_eq!(read("session-5"), Some(json!("local")));
    assert_eq!(read("session-7"), None);
    assert_eq!(read("session-8"), Some(json!("remote")));
    assert_eq!(version, apply(&mut remote));
}

#[test]
fn build_flock_import_request_uses_compact_delta_without_snapshot() {
    let mut peer = Flock::create(FormatConfig::v1(), "peer-inc").expect("flock");
    peer.put(vec![json!("k1")], json!({"v": 1}), Some(1_000))
        .expect("put");
    let bundle = peer.export_json(None, None, None);
    let room = RoomKey::flock("mf-test".to_string());
    let (req, vv, compact_len) =
        build_flock_import_request("ws-1", &room, bundle).expect("build request");
    match req {
        ClientRequest::ImportRoomState {
            snapshot_b64,
            updates_b64,
            enqueue_outbox,
            ..
        } => {
            assert!(snapshot_b64.is_none());
            assert_eq!(updates_b64.len(), 1);
            assert!(enqueue_outbox);
            let raw = STANDARD.decode(&updates_b64[0]).expect("decode b64");
            assert_eq!(raw.len(), compact_len);
            assert!(raw.starts_with(b"FLKD"), "expected FLKD compact delta");
        }
        other => panic!("expected ImportRoomState, got {other:?}"),
    }
    assert_eq!(
        vv.get("peer-inc")
            .map(|h| (h.physical_time, h.logical_counter)),
        Some((1_000, 0))
    );
}

#[test]
fn merge_imported_delta_versions_merges_flock_hlcs_without_temp_flock() {
    let hub = LoroEngineHub::in_memory(MachineId("m-vv".to_string()));
    let room = RoomKey::meta();
    let dp_room = DataPlaneRoom::Meta;

    let mut peer_a = Flock::create(FormatConfig::v1(), "peer-a").expect("peer_a");
    peer_a
        .put(vec![json!("a1")], json!("one"), Some(1_000))
        .expect("put a1");
    peer_a
        .put(vec![json!("a2")], json!("two"), Some(1_000))
        .expect("put a2");
    let bundle_a = serde_json::to_value(peer_a.export_json(None, None, None)).expect("json");

    let mut peer_b = Flock::create(FormatConfig::v1(), "peer-b").expect("peer_b");
    peer_b
        .put(vec![json!("b1")], json!("three"), Some(2_000))
        .expect("put b1");
    let bundle_b = serde_json::to_value(peer_b.export_json(None, None, None)).expect("json");

    let mut have = FlockVersionVector::new();
    have.insert(
        "peer-a".to_string(),
        Hlc {
            physical_time: 900,
            logical_counter: 5,
        },
    );
    have.insert(
        "peer-existing".to_string(),
        Hlc {
            physical_time: 5_000,
            logical_counter: 2,
        },
    );
    let have_str = encode_flock_vv(&have).expect("encode have");

    let merged_str = hub
        .merge_imported_delta_versions(
            &dp_room,
            Some(&have_str),
            &[
                DataPlaneDelta::FlockJson { bundle: bundle_a },
                DataPlaneDelta::FlockJson { bundle: bundle_b },
            ],
        )
        .expect("merge")
        .expect("some version");
    let merged = decode_flock_vv(Some(&merged_str)).expect("decode merged");
    assert_eq!(merged.len(), 3);
    let hlc_pair = |k: &str| merged.get(k).map(|h| (h.physical_time, h.logical_counter));
    assert_eq!(hlc_pair("peer-a"), Some((1_000, 1)));
    assert_eq!(hlc_pair("peer-b"), Some((2_000, 0)));
    assert_eq!(hlc_pair("peer-existing"), Some((5_000, 2)));
    let _ = room;
}

#[test]
fn machine_protocol_capabilities_advertise_served_session_rpcs() {
    let caps = default_machine_protocol_capabilities();
    assert_eq!(caps["sessionAgentSwitch"], 1);
    assert_eq!(caps["sessionTitleRegeneration"], 1);
    assert_eq!(caps.get("e2eeSessionEditAndResend"), None);
    assert_eq!(
        encrypted_machine_protocol_capabilities()["e2eeSessionEditAndResend"],
        1
    );
    // Never advertise capabilities that the Rust daemon does not serve.
    assert_eq!(caps["machineIdentityRestore"], 1);
    assert_eq!(caps.get("managedDaemonUpdates"), None);
    assert_eq!(caps.get("acpAuthenticationInteractions"), None);
    assert_eq!(caps["projectRepositoryMembers"], 1);
    assert_eq!(caps["bugReportClientLog"], 1);
    assert_eq!(caps["piExtensions"], 1);
}
