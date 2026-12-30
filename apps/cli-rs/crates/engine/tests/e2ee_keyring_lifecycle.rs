use lody_engine::e2ee_keyring::{
    HubKeyringAdapter, HubKeyringSigner, HubKeyringState, KeyringOwner,
};
use lody_engine::{LoroEngineHub, WorkspaceE2eeState};
use lody_ports::{
    EpochKeyMaterial, MACHINE_WRITER_ID, MachineId, PortErrorKind, PortResult, PrivateFrame,
    PrivateFrameError, PrivateRoomKeys, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_engine::crypto::{
    pack_sealed_upload, prepare_seal_request, unpack_open_request, unwrap_opened_plaintext,
};
use loro_repo_engine::{
    ClientRequest, ContentProtector, EncryptionPolicy, PayloadKind, ProtectFailureKind, RepoError,
    RoomKey, RoomKind,
};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

fn seal_wire_frame(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    room: &RoomKey,
    payload: &[u8],
) -> Result<Vec<u8>, RepoError> {
    let seal_req = prepare_seal_request(&ws.0, room, PayloadKind::UpdateBatch, None, payload)?;
    let seal_out = hub.keyring().seal(&seal_req)?;
    pack_sealed_upload(room.kind, PayloadKind::UpdateBatch, None, &seal_out)
}

fn open_wire_frame(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    room: &RoomKey,
    wire: &[u8],
) -> Result<(u32, Vec<Vec<u8>>), RepoError> {
    let (open_req, meta) = unpack_open_request(&ws.0, room, None, wire)?;
    let opened = hub.keyring().open(&open_req)?;
    let items = unwrap_opened_plaintext(PayloadKind::UpdateBatch, &opened)?;
    Ok((meta.epoch, items))
}

#[test]
fn red_line_2_epoch_switch_and_sealing_held_blocks_writes_while_reads_stay_open() {
    let hub = LoroEngineHub::in_memory(MachineId("m-rl2".to_string()));
    let ws = WorkspaceId("ws-rl2".to_string());
    let room = RoomKey::new(RoomKind::LoroDoc, "doc-rl2");

    let genesis = [0x42u8; 32];
    let seed = [0x17u8; 32];
    let pk = hub
        .configure_workspace_e2ee(&ws, genesis, seed, &[])
        .expect("configure e2ee");
    hub.install_epoch_keys(
        &ws,
        &[
            EpochKeyMaterial {
                epoch: 0,
                key_bytes: vec![0xA0u8; 32],
            },
            EpochKeyMaterial {
                epoch: 1,
                key_bytes: vec![0xA1u8; 32],
            },
        ],
    )
    .expect("install epochs 0 and 1");

    // Pin active write epoch to 0 and seal a frame.
    hub.set_workspace_sealing_state(&ws, Some(0), false)
        .expect("pin epoch 0");
    let wire_ep0 = seal_wire_frame(&hub, &ws, &room, b"delta-epoch-0").expect("seal at epoch 0");
    let (ep, items) = open_wire_frame(&hub, &ws, &room, &wire_ep0).expect("open epoch 0");
    assert_eq!(ep, 0);
    assert_eq!(items, vec![b"delta-epoch-0".to_vec()]);

    // Switch active write epoch to 1 and seal a frame.
    hub.set_workspace_sealing_state(&ws, Some(1), false)
        .expect("switch to epoch 1");
    let wire_ep1 = seal_wire_frame(&hub, &ws, &room, b"delta-epoch-1").expect("seal at epoch 1");
    let (ep, items) = open_wire_frame(&hub, &ws, &room, &wire_ep1).expect("open epoch 1");
    assert_eq!(ep, 1);
    assert_eq!(items, vec![b"delta-epoch-1".to_vec()]);

    // Persist a local encrypted flock value to verify local reads also remain available under sealing hold.
    hub.flock_put(&ws, &RoomKey::flock("notes"), &["k1"], &json!("v1"))
        .expect("write local flock before sealing_held");

    // Red Line 2: write grace expired -> sealing_held = true.
    hub.set_workspace_sealing_state(&ws, Some(1), true)
        .expect("hold sealing");
    let diag = hub.workspace_e2ee_lifecycle_state(&ws);
    assert_eq!(
        diag.mode,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: hex::encode(genesis),
        }
    );
    assert_eq!(diag.active_write_epoch, Some(1));
    assert_eq!(diag.installed_epochs, BTreeSet::from([0, 1]));
    assert!(diag.sealing_held);
    assert!(!diag.receiving_held);
    assert_eq!(diag.admitted_writer_count, 1);
    let e2ee_state: WorkspaceE2eeState = hub.workspace_e2ee_state(&ws).expect("e2ee state");
    assert_eq!(e2ee_state.signing_pubkey, pk);

    // New outbound sealing must be explicitly rejected.
    let seal_err = seal_wire_frame(&hub, &ws, &room, b"blocked-while-held")
        .expect_err("sealing_held must reject new sealed writes");
    assert!(
        matches!(
            seal_err,
            RepoError::ProtectionBlocked {
                kind: ProtectFailureKind::Unauthorized,
                ..
            }
        ),
        "expected ProtectionBlocked(Unauthorized), got {seal_err:?}"
    );

    // Existing ciphertext reads across both epochs and local reads remain operational.
    assert_eq!(
        open_wire_frame(&hub, &ws, &room, &wire_ep0).expect("read ep0 during sealing_held"),
        (0, vec![b"delta-epoch-0".to_vec()])
    );
    assert_eq!(
        open_wire_frame(&hub, &ws, &room, &wire_ep1).expect("read ep1 during sealing_held"),
        (1, vec![b"delta-epoch-1".to_vec()])
    );
    assert_eq!(
        hub.flock_get_optional(&ws, &RoomKey::flock("notes"), &["k1"])
            .expect("local flock read during sealing_held"),
        Some(json!("v1"))
    );

    // Release sealing hold -> sealing resumes on active epoch 1.
    hub.set_workspace_sealing_state(&ws, Some(1), false)
        .expect("release sealing");
    let diag_resumed = hub.workspace_e2ee_lifecycle_state(&ws);
    assert!(!diag_resumed.sealing_held);
    let wire_resumed =
        seal_wire_frame(&hub, &ws, &room, b"delta-resumed").expect("seal after release");
    let (ep, items) = open_wire_frame(&hub, &ws, &room, &wire_resumed).expect("open resumed");
    assert_eq!(ep, 1);
    assert_eq!(items, vec![b"delta-resumed".to_vec()]);
}

#[test]
fn red_line_3_upgrade_required_receive_hold_evicts_keys_and_recovers_cleanly() {
    let hub = LoroEngineHub::in_memory(MachineId("m-rl3".to_string()));
    let ws = WorkspaceId("ws-rl3".to_string());
    let room = RoomKey::new(RoomKind::LoroDoc, "doc-rl3");

    let genesis = [0x51u8; 32];
    let seed = [0x21u8; 32];
    hub.configure_workspace_e2ee(&ws, genesis, seed, &[])
        .expect("configure e2ee");
    hub.install_epoch_keys(
        &ws,
        &[EpochKeyMaterial {
            epoch: 0,
            key_bytes: vec![0xB0u8; 32],
        }],
    )
    .expect("install epoch 0");

    let old_wire = seal_wire_frame(&hub, &ws, &room, b"before-upgrade-halt").expect("seal before");
    assert_eq!(
        open_wire_frame(&hub, &ws, &room, &old_wire).expect("open before"),
        (0, vec![b"before-upgrade-halt".to_vec()])
    );

    // Red Line 3: activate receive_holds and atomically evict in-memory keys.
    hub.clear_workspace_keyring_under_hold(&ws, true)
        .expect("evict keyring under receive hold");

    let halted = hub.workspace_e2ee_lifecycle_state(&ws);
    assert!(halted.receiving_held);
    assert!(halted.sealing_held);
    assert!(halted.installed_epochs.is_empty());
    assert_eq!(halted.active_write_epoch, None);
    assert_eq!(halted.admitted_writer_count, 0);
    // Must never downgrade encrypted workspace to plaintext during halt.
    assert_eq!(
        halted.mode,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: hex::encode(genesis),
        }
    );
    assert_eq!(hub.encryption_policy(&ws), EncryptionPolicy::Encrypted);
    assert!(hub.engine().keyring_is_receiving_held(&ws.0));
    assert!(hub.keyring().is_receiving_held(&ws.0));

    // Both inbound opens and outbound seals fail closed while halted.
    assert!(
        open_wire_frame(&hub, &ws, &room, &old_wire).is_err(),
        "open must fail under receive_holds + evicted keys"
    );
    assert!(
        seal_wire_frame(&hub, &ws, &room, b"while-halted").is_err(),
        "seal must fail while keys are evicted"
    );

    // Recover: reinstall workspace keys with new epoch 2 via HubKeyringAdapter and release hold.
    let adapter = HubKeyringAdapter::new(Arc::clone(&hub));
    let recovery_state = HubKeyringState {
        genesis,
        content_version: 0,
        admitted_writers: BTreeSet::new(),
        admitted_devices: Vec::new(),
        epoch_keys: vec![(2, [0xB2u8; 32])],
        seal_epoch: Some(2),
        local_signer: Some(HubKeyringSigner {
            writer: String::new(),
            device_id: [0u8; 32],
            signing_key: seed.to_vec(),
        }),
        sealing_held: false,
        receiving_held: false,
    };
    adapter
        .apply_state(&ws, &recovery_state)
        .expect("recover keyring after upgrade");

    let recovered = hub.workspace_e2ee_lifecycle_state(&ws);
    assert!(!recovered.receiving_held);
    assert!(!recovered.sealing_held);
    assert_eq!(recovered.installed_epochs, BTreeSet::from([2]));
    assert_eq!(recovered.active_write_epoch, Some(2));
    assert_eq!(recovered.admitted_writer_count, 1);
    assert!(!hub.engine().keyring_is_receiving_held(&ws.0));

    let wire_ep2 = seal_wire_frame(&hub, &ws, &room, b"after-recovery").expect("seal epoch 2");
    assert_eq!(
        open_wire_frame(&hub, &ws, &room, &wire_ep2).expect("open epoch 2"),
        (2, vec![b"after-recovery".to_vec()])
    );
}

#[test]
fn writer_pubkey_revocation_reduces_admitted_count_and_rejects_revoked_frames() {
    let hub_a = LoroEngineHub::in_memory(MachineId("m-writer-a".to_string()));
    let hub_b = LoroEngineHub::in_memory(MachineId("m-writer-b".to_string()));
    let ws = WorkspaceId("ws-revoke".to_string());
    let room = RoomKey::new(RoomKind::LoroDoc, "doc-revoke");

    let genesis = [0x61u8; 32];
    let seed_a = [0x31u8; 32];
    let seed_b = [0x32u8; 32];
    let epoch_0 = EpochKeyMaterial {
        epoch: 0,
        key_bytes: vec![0xC0u8; 32],
    };

    let pk_b = hub_b
        .configure_workspace_e2ee(&ws, genesis, seed_b, &[])
        .expect("configure hub_b");
    hub_b
        .install_epoch_keys(&ws, std::slice::from_ref(&epoch_0))
        .expect("install epoch on hub_b");

    let pk_a = hub_a
        .configure_workspace_e2ee(&ws, genesis, seed_a, &[pk_b])
        .expect("configure hub_a with pk_b admitted");
    hub_a
        .install_epoch_keys(&ws, &[epoch_0])
        .expect("install epoch on hub_a");
    assert_ne!(pk_a, pk_b);

    let before = hub_a.workspace_e2ee_lifecycle_state(&ws);
    assert_eq!(before.admitted_writer_count, 2);

    // Before revocation, writer B's sealed frame opens cleanly on hub_a.
    let wire_b1 = seal_wire_frame(&hub_b, &ws, &room, b"from-b-admitted").expect("seal b1");
    assert_eq!(
        open_wire_frame(&hub_a, &ws, &room, &wire_b1).expect("open b1 before revoke"),
        (0, vec![b"from-b-admitted".to_vec()])
    );

    // Revoke writer B's pubkey on hub_a.
    hub_a
        .sync_workspace_admitted_writers(&ws, BTreeSet::from([pk_a]))
        .expect("revoke pk_b");
    let after = hub_a.workspace_e2ee_lifecycle_state(&ws);
    assert_eq!(after.admitted_writer_count, 1);
    assert!(!hub_a.keyring().is_writer_admitted(&ws.0, &pk_b));

    // New frame sealed by revoked writer B must be rejected by hub_a.
    let wire_b2 = seal_wire_frame(&hub_b, &ws, &room, b"from-b-revoked").expect("seal b2");
    let open_err = open_wire_frame(&hub_a, &ws, &room, &wire_b2)
        .expect_err("hub_a must reject frame from revoked writer B");
    assert!(
        matches!(
            open_err,
            RepoError::ProtectionBlocked {
                kind: ProtectFailureKind::Unauthorized,
                ..
            }
        ),
        "expected ProtectionBlocked(Unauthorized), got {open_err:?}"
    );

    // Writer A's own frames still open cleanly.
    let wire_a = seal_wire_frame(&hub_a, &ws, &room, b"from-a-still-valid").expect("seal a");
    assert_eq!(
        open_wire_frame(&hub_a, &ws, &room, &wire_a).expect("open a"),
        (0, vec![b"from-a-still-valid".to_vec()])
    );
}

#[tokio::test]
async fn red_line_5_drop_workspace_fail_closed_scrubs_memory_disk_and_propagates_errors() {
    let dir = tempfile::tempdir().expect("tempdir");
    let ws = WorkspaceId("ws-wipe-rl5".to_string());
    let room = RoomKey::new(RoomKind::LoroDoc, "doc-wipe");
    let flock_room = RoomKey::flock("secret-notes");
    let genesis = [0x71u8; 32];
    let seed = [0x41u8; 32];

    let hub =
        LoroEngineHub::open_dir(dir.path(), MachineId("m-rl5".to_string())).expect("open dir");
    hub.configure_workspace_e2ee(&ws, genesis, seed, &[])
        .expect("configure e2ee");
    hub.install_epoch_keys(
        &ws,
        &[EpochKeyMaterial {
            epoch: 0,
            key_bytes: vec![0xD0u8; 32],
        }],
    )
    .expect("install epoch 0");

    hub.flock_put(&ws, &flock_room, &["secret"], &json!("top-secret"))
        .expect("persist flock data");
    let wire_before = seal_wire_frame(&hub, &ws, &room, b"persisted-secret").expect("seal frame");
    assert!(hub.has_namespace_loaded_or_on_disk(&ws));
    let ns_db_path = dir
        .path()
        .join("loro")
        .join("namespaces")
        .join(format!("ns_{}.sqlite3", hex::encode(ws.0.as_bytes())));
    assert!(
        ns_db_path.is_file(),
        "namespace sqlite db must exist before drop"
    );

    // Error propagation check: suspend storage on an auxiliary hub and ensure DropNamespace error
    // is propagated (not swallowed) while in-memory E2EE state is still scrubbed immediately.
    let err_dir = tempfile::tempdir().expect("err tempdir");
    let hub_err =
        LoroEngineHub::open_dir(err_dir.path(), MachineId("m-rl5-err".to_string())).expect("open");
    hub_err
        .configure_workspace_e2ee(&ws, genesis, seed, &[])
        .expect("configure err hub");
    hub_err.suspend_storage().await.expect("suspend storage");
    let drop_err = hub_err
        .drop_workspace_fail_closed(&ws)
        .expect_err("suspended engine must propagate DropNamespace error");
    assert_eq!(drop_err.kind, PortErrorKind::Unavailable);
    assert!(
        hub_err.workspace_e2ee_state(&ws).is_none(),
        "memory state must still be scrubbed fail-closed even when DropNamespace fails"
    );
    assert!(!hub_err.keyring().has_namespace(&ws.0));

    // Active hub: full fail-closed wipe clears memory, keyring, and on-disk namespace DB.
    hub.drop_workspace_fail_closed(&ws)
        .expect("drop_workspace_fail_closed succeeds");

    assert!(hub.workspace_e2ee_state(&ws).is_none());
    assert!(!hub.keyring().has_namespace(&ws.0));
    assert!(!hub.has_namespace_loaded_or_on_disk(&ws));
    assert!(!ns_db_path.exists(), "namespace sqlite db must be deleted");
    assert!(
        open_wire_frame(&hub, &ws, &room, &wire_before).is_err(),
        "old sealed frame must be unreadable after drop"
    );
    let post_drop_diag = hub.workspace_e2ee_lifecycle_state(&ws);
    assert_eq!(post_drop_diag.mode, WorkspaceSecurityMode::Plaintext);
    assert!(post_drop_diag.installed_epochs.is_empty());
    assert_eq!(post_drop_diag.admitted_writer_count, 0);
    assert!(
        !ns_db_path.exists(),
        "diagnostic read after drop must not recreate namespace db"
    );

    drop(hub);

    // Cold reopen: neither old encrypted room data nor old keyring exists.
    let reopened =
        LoroEngineHub::open_dir(dir.path(), MachineId("m-rl5-reopen".to_string())).expect("reopen");
    assert!(!reopened.has_namespace_loaded_or_on_disk(&ws));
    assert_eq!(
        reopened
            .flock_get_optional(&ws, &flock_room, &["secret"])
            .expect("flock lookup after drop"),
        None
    );
    assert!(
        open_wire_frame(&reopened, &ws, &room, &wire_before).is_err(),
        "old encrypted wire must remain unreadable after reopen"
    );
}

#[test]
fn hub_keyring_adapter_apply_state_is_idempotent_and_enforces_conflict_rejection() {
    let hub = LoroEngineHub::in_memory(MachineId("m-idem".to_string()));
    let adapter = HubKeyringAdapter::new(Arc::clone(&hub));
    let ws = WorkspaceId("ws-idem".to_string());
    let room = RoomKey::new(RoomKind::LoroDoc, "doc-idem");

    let genesis = [0x81u8; 32];
    let seed = [0x51u8; 32];
    let state = HubKeyringState {
        genesis,
        content_version: 0,
        admitted_writers: BTreeSet::new(),
        admitted_devices: Vec::new(),
        epoch_keys: vec![(0, [0xE0u8; 32]), (1, [0xE1u8; 32])],
        seal_epoch: Some(1),
        local_signer: Some(HubKeyringSigner {
            writer: "writer-main".to_string(),
            device_id: [0u8; 32],
            signing_key: seed.to_vec(),
        }),
        sealing_held: false,
        receiving_held: false,
    };

    adapter.apply_state(&ws, &state).expect("first apply");
    let snap1 = adapter.lifecycle_state(&ws);
    assert_eq!(snap1.installed_epochs, BTreeSet::from([0, 1]));
    assert_eq!(snap1.active_write_epoch, Some(1));
    assert!(!snap1.sealing_held);
    assert!(!snap1.receiving_held);
    assert_eq!(snap1.admitted_writer_count, 1);

    // Repeat identical apply_state calls must produce identical state and zero side effects.
    adapter.apply_state(&ws, &state).expect("second apply");
    adapter.apply_state(&ws, &state).expect("third apply");
    let snap3 = adapter.lifecycle_state(&ws);
    assert_eq!(snap1, snap3);
    assert!(adapter.has_cached_namespace(&ws));

    // Named writer sealing and opening still work identically.
    let mut seal_req = prepare_seal_request(
        &ws.0,
        &room,
        PayloadKind::UpdateBatch,
        None,
        b"idem-payload",
    )
    .expect("prepare seal");
    seal_req.writer = Some("writer-main".to_string());
    let seal_out = hub.keyring().seal(&seal_req).expect("seal named writer");
    let wire = pack_sealed_upload(room.kind, PayloadKind::UpdateBatch, None, &seal_out)
        .expect("pack wire");
    assert_eq!(
        open_wire_frame(&hub, &ws, &room, &wire).expect("open named writer frame"),
        (1, vec![b"idem-payload".to_vec()])
    );

    // Conflicting genesis must be rejected fail-closed.
    let mut conflicting_state = state.clone();
    conflicting_state.genesis = [0x99u8; 32];
    let conflict_err = adapter
        .apply_state(&ws, &conflicting_state)
        .expect_err("conflicting genesis must fail closed");
    assert_eq!(conflict_err.kind, PortErrorKind::Forbidden);

    // Repeated upgrade_required hold+evict apply_state must also be idempotent.
    let halted_state = HubKeyringState {
        genesis,
        content_version: 0,
        admitted_writers: BTreeSet::new(),
        admitted_devices: Vec::new(),
        epoch_keys: Vec::new(),
        seal_epoch: None,
        local_signer: None,
        sealing_held: true,
        receiving_held: true,
    };
    adapter
        .apply_state(&ws, &halted_state)
        .expect("first halt apply");
    let halted_snap1 = adapter.lifecycle_state(&ws);
    adapter
        .apply_state(&ws, &halted_state)
        .expect("second halt apply");
    let halted_snap2 = adapter.lifecycle_state(&ws);
    assert_eq!(halted_snap1, halted_snap2);
    assert!(halted_snap2.receiving_held);
    assert!(halted_snap2.sealing_held);
    assert!(halted_snap2.installed_epochs.is_empty());

    // Red Line 5 clear + drop via adapter.
    adapter.clear_namespace(&ws).expect("clear namespace");
    assert!(!adapter.has_cached_namespace(&ws));
    assert!(!hub.keyring().has_namespace(&ws.0));
    adapter.drop_namespace(&ws).expect("drop namespace");
    assert!(hub.workspace_e2ee_state(&ws).is_none());
}

#[path = "support/legacy_namespace.rs"]
mod legacy_namespace;

#[test]
fn encrypted_namespace_migrates_once_and_reopens_without_storage_keys() {
    use legacy_namespace::{schema, seal_legacy};
    use lody_engine::hub::AtRestKey;

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("loro");
    let ws = WorkspaceId("ws-upgrade".into());
    let notes = RoomKey::flock("notes");
    let machine = MachineId("device".into());
    let key = [0x5a; 32];
    let read = |hub: &LoroEngineHub| hub.flock_get_optional(&ws, &notes, &["k"]);
    let hub = LoroEngineHub::open_dir(dir.path(), machine.clone()).unwrap();
    hub.install_workspace_at_rest_key(&ws, AtRestKey::from_bytes(key))
        .unwrap();
    hub.configure_workspace_e2ee(&ws, [0x19; 32], [0x91; 32], &[])
        .unwrap();
    hub.install_epoch_keys(
        &ws,
        &[EpochKeyMaterial {
            epoch: 0,
            key_bytes: vec![0xe0; 32],
        }],
    )
    .unwrap();
    hub.flock_put(&ws, &notes, &["k"], &json!("unsynced"))
        .unwrap();
    assert_eq!(schema(&root, &ws.0), 1);
    drop(hub);

    seal_legacy(&root, &ws.0, AtRestKey::from_bytes(key));
    let hub = LoroEngineHub::open_dir(dir.path(), machine.clone()).unwrap();
    assert_eq!(read(&hub).unwrap_err().kind, PortErrorKind::Unavailable);
    assert_eq!(
        hub.install_workspace_at_rest_key(&ws, AtRestKey::from_bytes([0x11; 32]))
            .unwrap_err()
            .kind,
        PortErrorKind::Forbidden
    );
    assert_eq!(read(&hub).unwrap_err().kind, PortErrorKind::Unavailable);
    assert_eq!(schema(&root, &ws.0), 2);
    drop(hub);

    let hub = LoroEngineHub::open_dir_with_migration_provider(
        dir.path(),
        machine.clone(),
        Arc::new(move |ns: &str| Ok((ns == "ws-upgrade").then(|| AtRestKey::from_bytes(key)))),
    )
    .unwrap();
    assert_eq!(read(&hub).unwrap(), Some(json!("unsynced")));
    assert_eq!(schema(&root, &ws.0), 1);
    drop(hub);
    let hub = LoroEngineHub::open_dir(dir.path(), machine).unwrap();
    assert_eq!(read(&hub).unwrap(), Some(json!("unsynced")));
}

#[test]
fn receive_hold_defers_opening_legacy_namespace_until_hold_clears() {
    use legacy_namespace::{schema, seal_legacy};
    use lody_engine::hub::AtRestKey;
    use std::sync::atomic::{AtomicBool, Ordering};

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("loro");
    let ws = WorkspaceId("ws-hold-v2".into());
    let notes = RoomKey::flock("notes");
    let machine = MachineId("device-hold".into());
    let key = [0x6b; 32];

    let hub = LoroEngineHub::open_dir(dir.path(), machine.clone()).unwrap();
    hub.configure_workspace_e2ee(&ws, [0x21; 32], [0x92; 32], &[])
        .unwrap();
    hub.install_epoch_keys(
        &ws,
        &[EpochKeyMaterial {
            epoch: 0,
            key_bytes: vec![0xe1; 32],
        }],
    )
    .unwrap();
    hub.flock_put(&ws, &notes, &["k"], &json!("held-data"))
        .unwrap();
    drop(hub);

    seal_legacy(&root, &ws.0, AtRestKey::from_bytes(key));
    let key_available = Arc::new(AtomicBool::new(false));
    let key_flag = Arc::clone(&key_available);
    let hub = LoroEngineHub::open_dir_with_migration_provider(
        dir.path(),
        machine,
        Arc::new(move |ns: &str| {
            Ok((ns == "ws-hold-v2" && key_flag.load(Ordering::SeqCst))
                .then(|| AtRestKey::from_bytes(key)))
        }),
    )
    .unwrap();
    let adapter = HubKeyringAdapter::for_owner(Arc::clone(&hub), KeyringOwner::Personal);
    let held_state = HubKeyringState {
        genesis: [0x21; 32],
        content_version: 0,
        admitted_writers: BTreeSet::new(),
        admitted_devices: Vec::new(),
        epoch_keys: vec![(0, [0xe1; 32])],
        seal_epoch: None,
        local_signer: None,
        sealing_held: true,
        receiving_held: true,
    };
    adapter
        .apply_state(&ws, &held_state)
        .expect("receive-held apply must not open sealed schema_version = 2 namespace");
    assert_eq!(schema(&root, &ws.0), 2);
    assert!(adapter.lifecycle_state(&ws).receiving_held);

    key_available.store(true, Ordering::SeqCst);
    let mut active_state = held_state;
    active_state.sealing_held = false;
    active_state.receiving_held = false;
    adapter
        .apply_state(&ws, &active_state)
        .expect("clearing receive hold must encrypt machine room and migrate schema_version = 2");
    assert_eq!(schema(&root, &ws.0), 1);
    assert_eq!(
        hub.flock_get_optional(&ws, &notes, &["k"]).unwrap(),
        Some(json!("held-data"))
    );
}

fn derive_p384_pubkey(scalar: [u8; 48]) -> [u8; 97] {
    let tmp = loro_repo_engine::LodyKeyringProtector::new();
    tmp.configure_namespace_v1("tmp", [0x01; 32])
        .expect("configure v1");
    tmp.configure_writer_device_signer("tmp", "w", [0x01; 32], &scalar)
        .expect("derive p384 pubkey")
}

fn seal_via_hub_protector(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    room: &RoomKey,
    writer: Option<&str>,
    payload: &[u8],
) -> Result<Vec<u8>, RepoError> {
    let mut seal_req = prepare_seal_request(&ws.0, room, PayloadKind::UpdateBatch, None, payload)?;
    seal_req.writer = writer.map(ToOwned::to_owned);
    let seal_out = hub.content_protector().seal(&seal_req)?;
    pack_sealed_upload(room.kind, PayloadKind::UpdateBatch, None, &seal_out)
}

struct OpenedFrame {
    epoch: u32,
    signer_device_id: [u8; 32],
    items: Vec<Vec<u8>>,
}

fn open_via_hub_protector(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    room: &RoomKey,
    wire: &[u8],
) -> Result<OpenedFrame, RepoError> {
    let (open_req, meta) = unpack_open_request(&ws.0, room, None, wire)?;
    let opened = hub.content_protector().open(&open_req)?;
    let items = unwrap_opened_plaintext(PayloadKind::UpdateBatch, &opened)?;
    Ok(OpenedFrame {
        epoch: meta.epoch,
        signer_device_id: meta.signer_pubkey,
        items,
    })
}

#[test]
fn two_owners_seal_under_own_devices_and_survive_clearing_either_owner() {
    let hub = LoroEngineHub::in_memory(MachineId("m-two".to_string()));
    let ws = WorkspaceId("ws-two".to_string());
    let room = RoomKey::new(RoomKind::LoroDoc, "doc-two");

    let genesis = [0x33u8; 32];
    let ep0 = (0u32, [0xA0u8; 32]);
    let ep1 = (1u32, [0xA1u8; 32]);
    let personal_dev = [0x11u8; 32];
    let personal_sk = [0x21u8; 48];
    let personal_pk = derive_p384_pubkey(personal_sk);
    let machine_dev = [0x12u8; 32];
    let machine_sk = [0x22u8; 48];
    let machine_pk = derive_p384_pubkey(machine_sk);

    let admitted = vec![(personal_dev, personal_pk), (machine_dev, machine_pk)];
    let personal_state = HubKeyringState {
        genesis,
        content_version: 1,
        admitted_writers: BTreeSet::new(),
        admitted_devices: admitted.clone(),
        epoch_keys: vec![ep0],
        seal_epoch: Some(0),
        local_signer: Some(HubKeyringSigner {
            writer: "default".to_string(),
            device_id: personal_dev,
            signing_key: personal_sk.to_vec(),
        }),
        sealing_held: false,
        receiving_held: false,
    };
    let machine_state = HubKeyringState {
        genesis,
        content_version: 1,
        admitted_writers: BTreeSet::new(),
        admitted_devices: admitted,
        epoch_keys: vec![ep0, ep1],
        seal_epoch: Some(1),
        local_signer: Some(HubKeyringSigner {
            writer: MACHINE_WRITER_ID.to_string(),
            device_id: machine_dev,
            signing_key: machine_sk.to_vec(),
        }),
        sealing_held: false,
        receiving_held: false,
    };

    let personal_adapter = HubKeyringAdapter::for_owner(Arc::clone(&hub), KeyringOwner::Personal);
    let machine_adapter = HubKeyringAdapter::for_owner(Arc::clone(&hub), KeyringOwner::Machine);
    personal_adapter
        .apply_state(&ws, &personal_state)
        .expect("apply personal");
    machine_adapter
        .apply_state(&ws, &machine_state)
        .expect("apply machine");

    // 1. Both owners installed: each seals under its own device, and unnamed writes use machine.
    let personal_wire = seal_via_hub_protector(&hub, &ws, &room, Some("default"), b"from-personal")
        .expect("personal seals");
    let opened = open_via_hub_protector(&hub, &ws, &room, &personal_wire).expect("open personal");
    assert_eq!(opened.epoch, 1);
    assert_eq!(opened.signer_device_id, personal_dev);
    assert_eq!(opened.items, vec![b"from-personal".to_vec()]);

    let machine_wire =
        seal_via_hub_protector(&hub, &ws, &room, Some(MACHINE_WRITER_ID), b"from-machine")
            .expect("machine seals");
    let opened = open_via_hub_protector(&hub, &ws, &room, &machine_wire).expect("open machine");
    assert_eq!(opened.epoch, 1);
    assert_eq!(opened.signer_device_id, machine_dev);
    assert_eq!(opened.items, vec![b"from-machine".to_vec()]);

    let unnamed_wire = seal_via_hub_protector(&hub, &ws, &room, None, b"from-daemon-none")
        .expect("writer: None must seal via machine");
    let opened = open_via_hub_protector(&hub, &ws, &room, &unnamed_wire).expect("open unnamed");
    assert_eq!(opened.epoch, 1);
    assert_eq!(opened.signer_device_id, machine_dev);
    assert_eq!(opened.items, vec![b"from-daemon-none".to_vec()]);

    // Genesis mismatch from either owner stays a Forbidden error.
    let mut bad_genesis = machine_state.clone();
    bad_genesis.genesis = [0x99u8; 32];
    let err = machine_adapter
        .apply_state(&ws, &bad_genesis)
        .expect_err("genesis mismatch must fail closed");
    assert_eq!(err.kind, PortErrorKind::Forbidden);

    // 2. Clearing machine leaves personal able to open and seal, removes machine signer and ep1.
    let personal_ep0_wire = {
        machine_adapter.clear_namespace(&ws).expect("clear machine");
        assert!(personal_adapter.has_cached_namespace(&ws));
        let snap = hub.workspace_e2ee_lifecycle_state(&ws);
        assert_eq!(snap.installed_epochs, BTreeSet::from([0]));
        assert_eq!(snap.active_write_epoch, Some(0));
        assert!(!snap.receiving_held);
        assert!(!snap.sealing_held);

        assert!(
            seal_via_hub_protector(&hub, &ws, &room, Some(MACHINE_WRITER_ID), b"no-machine")
                .is_err(),
            "cleared machine signer must not seal"
        );
        assert!(
            seal_via_hub_protector(&hub, &ws, &room, None, b"no-machine-none").is_err(),
            "writer: None must not seal after machine is cleared"
        );
        let wire = seal_via_hub_protector(&hub, &ws, &room, Some("default"), b"personal-solo")
            .expect("personal still seals after machine clear");
        let opened = open_via_hub_protector(&hub, &ws, &room, &wire).expect("open personal solo");
        assert_eq!(opened.epoch, 0);
        assert_eq!(opened.signer_device_id, personal_dev);
        assert_eq!(opened.items, vec![b"personal-solo".to_vec()]);
        wire
    };

    // 3. Reinstall machine, then clear personal: machine stays able to open and seal.
    machine_adapter
        .apply_state(&ws, &machine_state)
        .expect("reinstall machine");
    personal_adapter
        .clear_namespace(&ws)
        .expect("clear personal");
    assert!(machine_adapter.has_cached_namespace(&ws));
    assert!(
        seal_via_hub_protector(&hub, &ws, &room, Some("default"), b"no-personal").is_err(),
        "cleared personal signer must not seal"
    );
    assert_eq!(
        open_via_hub_protector(&hub, &ws, &room, &personal_ep0_wire)
            .expect("machine opens personal historical frame")
            .signer_device_id,
        personal_dev
    );
    let machine_solo = seal_via_hub_protector(&hub, &ws, &room, None, b"machine-solo")
        .expect("machine still seals after personal clear");
    let opened =
        open_via_hub_protector(&hub, &ws, &room, &machine_solo).expect("open machine solo");
    assert_eq!(opened.epoch, 1);
    assert_eq!(opened.signer_device_id, machine_dev);
    assert_eq!(opened.items, vec![b"machine-solo".to_vec()]);
}

#[test]
fn revoking_or_holding_one_owner_removes_only_its_signer_and_keeps_other_owner_active() {
    let hub = LoroEngineHub::in_memory(MachineId("m-revoke-two".to_string()));
    let ws = WorkspaceId("ws-revoke-two".to_string());
    let room = RoomKey::new(RoomKind::LoroDoc, "doc-revoke-two");

    let genesis = [0x44u8; 32];
    let ep0 = (0u32, [0xB0u8; 32]);
    let personal_dev = [0x31u8; 32];
    let personal_sk = [0x41u8; 48];
    let personal_pk = derive_p384_pubkey(personal_sk);
    let machine_dev = [0x32u8; 32];
    let machine_sk = [0x42u8; 48];
    let machine_pk = derive_p384_pubkey(machine_sk);

    let admitted = vec![(personal_dev, personal_pk), (machine_dev, machine_pk)];
    let personal_state = HubKeyringState {
        genesis,
        content_version: 1,
        admitted_writers: BTreeSet::new(),
        admitted_devices: admitted.clone(),
        epoch_keys: vec![ep0],
        seal_epoch: Some(0),
        local_signer: Some(HubKeyringSigner {
            writer: "default".to_string(),
            device_id: personal_dev,
            signing_key: personal_sk.to_vec(),
        }),
        sealing_held: false,
        receiving_held: false,
    };
    let machine_state = HubKeyringState {
        genesis,
        content_version: 1,
        admitted_writers: BTreeSet::new(),
        admitted_devices: admitted.clone(),
        epoch_keys: vec![ep0],
        seal_epoch: Some(0),
        local_signer: Some(HubKeyringSigner {
            writer: MACHINE_WRITER_ID.to_string(),
            device_id: machine_dev,
            signing_key: machine_sk.to_vec(),
        }),
        sealing_held: false,
        receiving_held: false,
    };

    let personal = HubKeyringAdapter::for_owner(Arc::clone(&hub), KeyringOwner::Personal);
    let machine = HubKeyringAdapter::for_owner(Arc::clone(&hub), KeyringOwner::Machine);
    personal
        .apply_state(&ws, &personal_state)
        .expect("apply personal");
    machine
        .apply_state(&ws, &machine_state)
        .expect("apply machine");

    let machine_before_revoke =
        seal_via_hub_protector(&hub, &ws, &room, None, b"machine-before-revoke")
            .expect("machine seals before revoke");

    // Revoking machine removes its signer at once while keeping personal able to open & seal.
    let revoked_machine = HubKeyringState {
        genesis,
        content_version: 1,
        admitted_writers: BTreeSet::new(),
        admitted_devices: admitted,
        epoch_keys: Vec::new(),
        seal_epoch: None,
        local_signer: None,
        sealing_held: true,
        receiving_held: true,
    };
    machine
        .apply_state(&ws, &revoked_machine)
        .expect("apply revoked machine");

    assert!(
        seal_via_hub_protector(&hub, &ws, &room, Some(MACHINE_WRITER_ID), b"blocked").is_err(),
        "revoked machine signer must be removed at once"
    );
    assert!(
        seal_via_hub_protector(&hub, &ws, &room, None, b"blocked-none").is_err(),
        "unnamed write must fail once machine signer is removed"
    );
    assert_eq!(
        open_via_hub_protector(&hub, &ws, &room, &machine_before_revoke)
            .expect("historical machine frame remains readable")
            .signer_device_id,
        machine_dev
    );
    let personal_after =
        seal_via_hub_protector(&hub, &ws, &room, Some("default"), b"personal-after-revoke")
            .expect("personal still seals after machine revoke");
    assert_eq!(
        open_via_hub_protector(&hub, &ws, &room, &personal_after)
            .expect("open personal after machine revoke")
            .signer_device_id,
        personal_dev
    );

    // When both owners hold receiving and sealing, the namespace holds both.
    let mut held_personal = personal_state.clone();
    held_personal.local_signer = None;
    held_personal.sealing_held = true;
    held_personal.receiving_held = true;
    personal
        .apply_state(&ws, &held_personal)
        .expect("hold personal");
    let snap = hub.workspace_e2ee_lifecycle_state(&ws);
    assert!(snap.receiving_held);
    assert!(snap.sealing_held);
    assert!(
        open_via_hub_protector(&hub, &ws, &room, &personal_after).is_err(),
        "receiving_held when no owner may receive"
    );
    assert!(
        seal_via_hub_protector(&hub, &ws, &room, Some("default"), b"held").is_err(),
        "sealing_held when no owner may seal"
    );
}

/// Revoking this computer's Agent must not delete the workspace data the signed-in person still
/// uses, which may hold edits that were never uploaded. The last owner to leave deletes it.
#[tokio::test(flavor = "multi_thread")]
async fn dropping_one_owner_keeps_the_data_until_the_last_owner_leaves() {
    let hub = LoroEngineHub::in_memory(MachineId("m-drop".to_string()));
    let ws = WorkspaceId("ws-drop".to_string());
    let owner_state = |writer: &str, device: u8| {
        let signing_key = [device; 48];
        HubKeyringState {
            genesis: [0x33u8; 32],
            content_version: 1,
            admitted_writers: BTreeSet::new(),
            admitted_devices: vec![([device; 32], derive_p384_pubkey(signing_key))],
            epoch_keys: vec![(0, [0xA0u8; 32])],
            seal_epoch: Some(0),
            local_signer: Some(HubKeyringSigner {
                writer: writer.to_string(),
                device_id: [device; 32],
                signing_key: signing_key.to_vec(),
            }),
            sealing_held: false,
            receiving_held: false,
        }
    };
    let personal = HubKeyringAdapter::for_owner(Arc::clone(&hub), KeyringOwner::Personal);
    let machine = HubKeyringAdapter::for_owner(Arc::clone(&hub), KeyringOwner::Machine);
    personal
        .apply_state(&ws, &owner_state("default", 0x11))
        .expect("apply personal");
    machine
        .apply_state(&ws, &owner_state(MACHINE_WRITER_ID, 0x12))
        .expect("apply machine");
    let notes = RoomKey::flock("notes");
    let note = || {
        hub.flock_get_optional(&ws, &notes, &["note"])
            .expect("read note")
    };
    hub.flock_put(&ws, &notes, &["note"], &json!("not uploaded yet"))
        .expect("write note");

    machine
        .drop_namespace_async(&ws)
        .await
        .expect("drop machine");
    assert!(note().is_some(), "the person's data must survive");
    assert!(hub.workspace_e2ee_state(&ws).is_some());

    personal
        .drop_namespace_async(&ws)
        .await
        .expect("drop personal");
    assert!(note().is_none(), "the last owner deletes the data");
}

/// Stands in for one device's private keys. They arrive only through `load`.
struct FakePrivateKeys {
    pad: u8,
    loads: AtomicUsize,
}

impl PrivateRoomKeys for FakePrivateKeys {
    fn seal(
        &self,
        _frame: &PrivateFrame<'_>,
        plaintext: &[u8],
    ) -> Result<Vec<u8>, PrivateFrameError> {
        if self.loads.load(Ordering::SeqCst) == 0 {
            return Err(PrivateFrameError::MissingKey);
        }
        let mut sealed = vec![self.pad];
        sealed.extend(plaintext.iter().map(|byte| byte ^ self.pad));
        Ok(sealed)
    }

    fn open(
        &self,
        _frame: &PrivateFrame<'_>,
        _author: &[u8; 32],
        sealed: &[u8],
    ) -> Result<Vec<u8>, PrivateFrameError> {
        match sealed.split_first() {
            Some((pad, body)) if *pad == self.pad => Ok(body.iter().map(|b| b ^ pad).collect()),
            _ => Err(PrivateFrameError::Rejected),
        }
    }

    fn load<'a>(
        &'a self,
        _workspace_id: &'a WorkspaceId,
        _session_id: &'a str,
    ) -> Pin<Box<dyn Future<Output = PortResult<()>> + Send + 'a>> {
        self.loads.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(()) })
    }
}

/// Domain assumption: every member holds the workspace key, so a private conversation must never
/// leave a device under that key alone, and a member without its keys must not read it.
#[tokio::test]
async fn private_conversation_stays_sealed_until_its_own_keys_arrive() {
    let ws = WorkspaceId("ws-private".to_string());
    let device = [0x51u8; 32];
    let signing_key = [0x61u8; 48];
    let state = HubKeyringState {
        genesis: [0x71u8; 32],
        content_version: 1,
        admitted_writers: BTreeSet::new(),
        admitted_devices: vec![(device, derive_p384_pubkey(signing_key))],
        epoch_keys: vec![(3, [0x81u8; 32])],
        seal_epoch: Some(3),
        local_signer: Some(HubKeyringSigner {
            writer: "default".to_string(),
            device_id: device,
            signing_key: signing_key.to_vec(),
        }),
        sealing_held: false,
        receiving_held: false,
    };
    let member = || {
        let hub = LoroEngineHub::in_memory(MachineId("m-private".to_string()));
        HubKeyringAdapter::for_owner(Arc::clone(&hub), KeyringOwner::Personal)
            .apply_state(&ws, &state)
            .expect("apply workspace keys");
        hub
    };
    let keys = |pad| {
        Arc::new(FakePrivateKeys {
            pad,
            loads: AtomicUsize::new(0),
        })
    };
    let owner = member();
    let owner_keys = keys(7);
    let as_port = Arc::clone(&owner_keys) as Arc<dyn PrivateRoomKeys>;
    let colleague = member();

    for room in [
        RoomKey::new(RoomKind::LoroDoc, "session-ps1_mine"),
        RoomKey::new(RoomKind::RoostStream, "ws-private:sh:ps1_mine"),
    ] {
        let seal = || seal_via_hub_protector(&owner, &ws, &room, Some("default"), b"secret");
        owner_keys.loads.store(0, Ordering::SeqCst);
        assert!(seal().is_err(), "no private key: the write waits");
        owner.set_private_room_keys(KeyringOwner::Personal, &as_port);
        assert!(seal().is_err(), "a missing key is not replaced");
        while owner_keys.loads.load(Ordering::SeqCst) == 0 {
            tokio::task::yield_now().await;
        }
        let wire = seal().expect("the key arrived");
        let opened = open_via_hub_protector(&owner, &ws, &room, &wire).expect("owner reads");
        assert_eq!(opened.items, vec![b"secret".to_vec()]);
        assert!(open_via_hub_protector(&colleague, &ws, &room, &wire).is_err());
        if room.kind == RoomKind::RoostStream {
            let shared = RoomKey::new(RoomKind::RoostStream, "ws-private:sh:shared");
            let public = seal_via_hub_protector(&owner, &ws, &shared, Some("default"), b"hello")
                .expect("shared frame");
            let requests = [
                unpack_open_request(&ws.0, &shared, None, &public)
                    .expect("shared")
                    .0,
                unpack_open_request(&ws.0, &room, None, &wire)
                    .expect("private")
                    .0,
            ];
            let reader = colleague.content_protector();
            assert!(reader.open_batch(&requests[1..]).is_none());
            assert!(reader.open_batch(&requests).is_none());
            assert!(reader.open(&requests[0]).is_ok());
            assert!(reader.open(&requests[1]).is_err());
        }
    }

    let public = RoomKey::new(RoomKind::LoroDoc, "session-shared");
    let wire = seal_via_hub_protector(&owner, &ws, &public, Some("default"), b"hello").unwrap();
    assert!(open_via_hub_protector(&colleague, &ws, &public, &wire).is_ok());
}

#[test]
fn machine_room_written_before_the_keys_becomes_encrypted_and_keeps_its_rows() {
    let hub = LoroEngineHub::in_memory(MachineId("m-early".to_string()));
    let ws = WorkspaceId("ws-early".to_string());
    let room = RoomKey::flock("ws-early:mf:m-early");
    let path = serde_json::json!("/home/lody");
    hub.flock_put(&ws, &room, &["dotlodyPath"], &path)
        .expect("write before pairing");

    let state = HubKeyringState {
        genesis: [0x81u8; 32],
        content_version: 0,
        admitted_writers: BTreeSet::new(),
        admitted_devices: Vec::new(),
        epoch_keys: vec![(1, [0xE1u8; 32])],
        seal_epoch: Some(1),
        local_signer: Some(HubKeyringSigner {
            writer: String::new(),
            device_id: [0u8; 32],
            signing_key: vec![0x51u8; 32],
        }),
        sealing_held: false,
        receiving_held: false,
    };
    HubKeyringAdapter::new(Arc::clone(&hub))
        .apply_state(&ws, &state)
        .expect("install keys");

    let as_plaintext = hub.engine().execute(ClientRequest::CreateRoom {
        namespace: ws.0.clone(),
        room: room.clone(),
        encryption: EncryptionPolicy::Plaintext,
        root_containers: BTreeMap::new(),
        doc_schema: None,
    });
    assert!(matches!(
        as_plaintext,
        Err(RepoError::EncryptionPolicyMismatch(_))
    ));
    let kept = hub.flock_get_optional(&ws, &room, &["dotlodyPath"]);
    assert_eq!(kept.expect("read"), Some(path));
}

fn personal_unlock() -> HubKeyringState {
    let seed = [0x22; 48];
    let device_id = [0x11; 32];
    HubKeyringState {
        genesis: [0x33; 32],
        content_version: 1,
        admitted_writers: BTreeSet::new(),
        admitted_devices: vec![(device_id, derive_p384_pubkey(seed))],
        epoch_keys: vec![(0, [0x55; 32])],
        seal_epoch: Some(0),
        local_signer: Some(HubKeyringSigner {
            writer: "default".into(),
            device_id,
            signing_key: seed.to_vec(),
        }),
        sealing_held: false,
        receiving_held: false,
    }
}

fn bind_encrypted_rooms(hub: &LoroEngineHub, ws: &WorkspaceId) -> PortResult<()> {
    // Paused still enforces the policy of every routed room, including machine-* documents.
    hub.execute(ClientRequest::ConfigureRemote {
        namespace: ws.0.clone(),
        remote: serde_json::from_value(json!({
            "remote_id": "default", "base_url": "https://example.invalid", "paused": true,
            "encrypted": true, "bucket": "lody-ec", "aad_domain": format!("lody-e2ee:{}", hex::encode([0x33; 32])),
            "routes": [
                {"kind": "meta", "stream_id": format!("{}:meta", ws.0)},
                {"kind": "loro_doc", "stream_id": "{id}"},
                {"kind": "flock", "stream_id": "{id}"}
            ]
        })).unwrap(),
    })?;
    Ok(())
}

#[test]
fn personal_unlock_recovers_pre_pairing_machine_restore_across_restarts() {
    use lody_ports::DataPlaneSyncPort;
    use loro_repo_engine::RpcResult;
    let dir = tempfile::tempdir().unwrap();
    let ws = WorkspaceId("ws-upgrade".into());
    let open = || LoroEngineHub::open_dir(dir.path(), MachineId("reader".into())).unwrap();
    let state = personal_unlock();
    let meta = RoomKey::meta();
    let marker = ["e", "machine-reader"];
    let notes = RoomKey::flock("notes");
    let original_clock;
    let mut pending = state.clone();
    pending.epoch_keys.clear();
    pending.seal_epoch = None;
    pending.sealing_held = true;
    {
        let old = open();
        assert!(old.restore_machine_document(&ws, "reader").unwrap());
        let RpcResult::FlockRegisters { registers, .. } = old
            .execute(ClientRequest::FlockReadRegisters {
                namespace: ws.0.clone(),
                room: meta.clone(),
            })
            .unwrap()
        else {
            panic!("expected Meta registers")
        };
        original_clock = registers[0].clock_encoded.clone();
        // An earlier failed unlock can have created other encrypted rooms.
        HubKeyringAdapter::for_owner(Arc::clone(&old), KeyringOwner::Personal)
            .apply_state(&ws, &pending)
            .unwrap();
        assert_eq!(
            old.flock_get_optional(&ws, &meta, &marker).unwrap(),
            Some(json!(true))
        );
        old.flock_put(&ws, &notes, &["local"], &json!("unsent"))
            .unwrap();
        assert_eq!(
            bind_encrypted_rooms(&old, &ws).unwrap_err().kind,
            PortErrorKind::Forbidden
        );
    }
    {
        let hub = open();
        let adapter = HubKeyringAdapter::for_owner(Arc::clone(&hub), KeyringOwner::Personal);
        adapter.apply_state(&ws, &pending).unwrap();
        let mut invalid = state.clone();
        invalid.local_signer.as_mut().unwrap().signing_key = vec![0x23; 48];
        assert!(adapter.apply_state(&ws, &invalid).is_err());
        assert_eq!(
            hub.flock_get_optional(&ws, &meta, &marker).unwrap(),
            Some(json!(true))
        );
        assert_eq!(
            bind_encrypted_rooms(&hub, &ws).unwrap_err().kind,
            PortErrorKind::Forbidden
        );
        adapter.apply_state(&ws, &state).unwrap();
        bind_encrypted_rooms(&hub, &ws).expect("both old plaintext rooms must stop blocking sync");
        assert_eq!(hub.flock_get_optional(&ws, &meta, &marker).unwrap(), None);
        assert_eq!(
            hub.flock_get_optional(&ws, &notes, &["local"]).unwrap(),
            Some(json!("unsent"))
        );
        assert!(hub.restore_machine_document(&ws, "reader").unwrap());
        hub.flock_put(&ws, &meta, &["e", "session-kept"], &json!(true))
            .unwrap();
    }
    let hub = open();
    HubKeyringAdapter::for_owner(Arc::clone(&hub), KeyringOwner::Personal)
        .apply_state(&ws, &state)
        .unwrap();
    bind_encrypted_rooms(&hub, &ws).unwrap();
    assert_eq!(
        hub.flock_get_optional(&ws, &meta, &["e", "session-kept"])
            .unwrap(),
        Some(json!(true))
    );
    assert_eq!(
        hub.flock_get_optional(&ws, &notes, &["local"]).unwrap(),
        Some(json!("unsent"))
    );
    let archives: Vec<_> = std::fs::read_dir(dir.path().join("loro"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "flock"))
        .collect();
    assert_eq!(archives.len(), 1);
    let bytes = std::fs::read(&archives[0]).unwrap();
    let mut archived = flock::Flock::strict_from_file(bytes.into(), "inspector").unwrap();
    let rows = archived.try_scan(Default::default()).unwrap();
    assert_eq!(rows[0].key, [json!("e"), json!("machine-reader")]);
    assert_eq!(rows[0].value, Some(json!(true)));
    assert_eq!(rows[0].raw.c, original_clock);
}

#[test]
fn personal_unlock_never_adopts_plaintext_workspace_or_edited_machine_data() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use lody_ports::DataPlaneSyncPort;
    use loro_repo_engine::RpcResult;
    for edited_doc in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let ws = WorkspaceId("ws-conflict".into());
        let open = || LoroEngineHub::open_dir(dir.path(), MachineId("reader".into())).unwrap();
        let doc = RoomKey::doc("machine-reader");
        let old = open();
        old.restore_machine_document(&ws, "reader").unwrap();
        if edited_doc {
            let peer = loro::LoroDoc::new();
            peer.get_text("notes").insert(0, "unsent").unwrap();
            old.execute(ClientRequest::LoroImportRaw {
                namespace: ws.0.clone(),
                room: doc.clone(),
                writer: None,
                bytes_b64: STANDARD.encode(peer.export(loro::ExportMode::all_updates()).unwrap()),
            })
            .unwrap();
        } else {
            old.flock_put(&ws, &RoomKey::meta(), &["e", "session-local"], &json!(true))
                .unwrap();
        }
        drop(old);
        let hub = open();
        let adapter = HubKeyringAdapter::for_owner(Arc::clone(&hub), KeyringOwner::Personal);
        assert_eq!(
            adapter
                .apply_state(&ws, &personal_unlock())
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        assert!(!adapter.has_cached_namespace(&ws));
        assert_eq!(
            bind_encrypted_rooms(&hub, &ws).unwrap_err().kind,
            PortErrorKind::Forbidden
        );
        assert_eq!(
            hub.flock_get_optional(&ws, &RoomKey::meta(), &["e", "machine-reader"])
                .unwrap(),
            Some(json!(true))
        );
        if edited_doc {
            let RpcResult::RawBytes { bytes_b64, .. } = hub
                .execute(ClientRequest::LoroExportRaw {
                    namespace: ws.0.clone(),
                    room: doc,
                })
                .unwrap()
            else {
                panic!("expected machine snapshot")
            };
            let preserved = loro::LoroDoc::new();
            preserved
                .import(&STANDARD.decode(bytes_b64).unwrap())
                .unwrap();
            assert_eq!(preserved.get_text("notes").to_string(), "unsent");
        } else {
            assert_eq!(
                hub.flock_get_optional(&ws, &RoomKey::meta(), &["e", "session-local"])
                    .unwrap(),
                Some(json!(true))
            );
        }
    }
}
