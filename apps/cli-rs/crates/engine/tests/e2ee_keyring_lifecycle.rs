use lody_engine::e2ee_keyring::{HubKeyringAdapter, HubKeyringSigner, HubKeyringState};
use lody_engine::{LoroEngineHub, WorkspaceE2eeState};
use lody_ports::{EpochKeyMaterial, MachineId, PortErrorKind, WorkspaceId, WorkspaceSecurityMode};
use loro_repo_engine::crypto::{
    pack_sealed_upload, prepare_seal_request, unpack_open_request, unwrap_opened_plaintext,
};
use loro_repo_engine::{
    ContentProtector, EncryptionPolicy, PayloadKind, ProtectFailureKind, RepoError, RoomKey,
    RoomKind,
};
use serde_json::json;
use std::collections::BTreeSet;
use std::sync::Arc;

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

fn files_containing(dir: &std::path::Path, prefix: &str, needle: &[u8]) -> Vec<String> {
    let mut hits = Vec::new();
    for entry in std::fs::read_dir(dir)
        .expect("read namespaces dir")
        .flatten()
    {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with(prefix) {
            continue;
        }
        let bytes = std::fs::read(entry.path()).expect("read namespace file");
        if bytes.windows(needle.len()).any(|w| w == needle) {
            hits.push(name);
        }
    }
    hits
}

/// R19: an encrypted workspace whose at-rest key is installed before its namespace opens
/// never writes content plaintext to `ns_<hex>.sqlite3` or its WAL, and the file fails
/// closed when reopened without the key.
#[test]
fn r19_encrypted_workspace_namespace_files_hold_no_plaintext_and_fail_closed_without_key() {
    let dir = tempfile::tempdir().expect("tempdir");
    let ns_dir = dir.path().join("loro").join("namespaces");
    let enc_ws = WorkspaceId("ws-r19-enc".to_string());
    let plain_ws = WorkspaceId("ws-r19-plain".to_string());
    let notes = RoomKey::flock("notes");
    let canary = "lodyr19canarysecretbody";
    let plain_canary = "lodyr19canaryplainbody";
    let at_rest_key = [0x5Au8; 32];
    let enc_prefix = format!("ns_{}.", hex::encode(enc_ws.0.as_bytes()));
    let plain_prefix = format!("ns_{}.", hex::encode(plain_ws.0.as_bytes()));

    let hub = LoroEngineHub::open_dir(dir.path(), MachineId("m-r19".to_string())).expect("open");
    hub.install_workspace_at_rest_key(&enc_ws, at_rest_key);
    hub.configure_workspace_e2ee(&enc_ws, [0x19u8; 32], [0x91u8; 32], &[])
        .expect("configure e2ee");
    hub.install_epoch_keys(
        &enc_ws,
        &[EpochKeyMaterial {
            epoch: 0,
            key_bytes: vec![0xE0u8; 32],
        }],
    )
    .expect("install epoch 0");
    hub.flock_put(&enc_ws, &notes, &["k"], &json!(canary))
        .expect("write encrypted workspace");
    hub.flock_put(&plain_ws, &notes, &["k"], &json!(plain_canary))
        .expect("write plaintext workspace");

    let wal = ns_dir.join(format!("{enc_prefix}sqlite3-wal"));
    assert!(
        std::fs::metadata(&wal).map(|m| m.len()).unwrap_or(0) > 0,
        "the scan must cover a live WAL"
    );
    assert_eq!(
        files_containing(&ns_dir, &enc_prefix, canary.as_bytes()),
        Vec::<String>::new()
    );
    assert!(
        !files_containing(&ns_dir, &plain_prefix, plain_canary.as_bytes()).is_empty(),
        "control: plaintext workspace content reaches its namespace files"
    );
    drop(hub);
    assert_eq!(
        files_containing(&ns_dir, &enc_prefix, canary.as_bytes()),
        Vec::<String>::new()
    );

    let hub = LoroEngineHub::open_dir(dir.path(), MachineId("m-r19".to_string())).expect("reopen");
    let err = hub
        .flock_get_optional(&enc_ws, &notes, &["k"])
        .expect_err("sealed namespace without its key must fail closed");
    assert_eq!(err.kind, PortErrorKind::Unavailable, "{err:?}");
    assert_eq!(
        hub.flock_get_optional(&plain_ws, &notes, &["k"])
            .expect("plaintext workspace stays readable"),
        Some(json!(plain_canary))
    );
    drop(hub);

    let hub = LoroEngineHub::open_dir(dir.path(), MachineId("m-r19".to_string())).expect("reopen");
    hub.install_workspace_at_rest_key(&enc_ws, at_rest_key);
    assert_eq!(
        hub.flock_get_optional(&enc_ws, &notes, &["k"])
            .expect("read with key"),
        Some(json!(canary))
    );
}

/// R19 through the composition root: a hub opened with an external key provider (the E2EE
/// engine's unlocked-workspace key ring in `lody-app-server` and mobile) seals the encrypted
/// workspace's namespace, leaves workspaces without a key plaintext, and fails closed once
/// the provider forgets the key (workspace locked) on the next open.
#[test]
fn r19_external_provider_seals_unlocked_workspaces_and_fails_closed_once_forgotten() {
    use lody_engine::hub::{AtRestKey, AtRestKeyProvider};
    use parking_lot::RwLock;
    use std::collections::BTreeMap;

    let dir = tempfile::tempdir().expect("tempdir");
    let ns_dir = dir.path().join("loro").join("namespaces");
    let enc_ws = WorkspaceId("ws-r19-ring".to_string());
    let plain_ws = WorkspaceId("ws-r19-ring-plain".to_string());
    let notes = RoomKey::flock("notes");
    let canary = "lodyr19ringcanarysecret";
    let plain_canary = "lodyr19ringcanaryplain";
    let enc_prefix = format!("ns_{}.", hex::encode(enc_ws.0.as_bytes()));
    let plain_prefix = format!("ns_{}.", hex::encode(plain_ws.0.as_bytes()));

    let ring: Arc<RwLock<BTreeMap<String, [u8; 32]>>> = Arc::default();
    let open = || {
        let ring = Arc::clone(&ring);
        let provider: Arc<dyn AtRestKeyProvider> = Arc::new(move |namespace: &str| {
            Ok(ring
                .read()
                .get(namespace)
                .copied()
                .map(AtRestKey::from_bytes))
        });
        LoroEngineHub::open_dir_with_at_rest_provider(
            dir.path(),
            MachineId("m-r19-ring".to_string()),
            provider,
        )
        .expect("open hub")
    };

    ring.write().insert(enc_ws.0.clone(), [0x6Bu8; 32]);
    let hub = open();
    hub.flock_put(&enc_ws, &notes, &["k"], &json!(canary))
        .expect("write unlocked encrypted workspace");
    hub.flock_put(&plain_ws, &notes, &["k"], &json!(plain_canary))
        .expect("write plaintext workspace");
    assert_eq!(
        files_containing(&ns_dir, &enc_prefix, canary.as_bytes()),
        Vec::<String>::new()
    );
    assert!(
        !files_containing(&ns_dir, &plain_prefix, plain_canary.as_bytes()).is_empty(),
        "control: a workspace without a key stays plaintext"
    );
    drop(hub);

    ring.write().remove(&enc_ws.0);
    let hub = open();
    let err = hub
        .flock_get_optional(&enc_ws, &notes, &["k"])
        .expect_err("a forgotten key must not reopen the sealed namespace");
    assert_eq!(err.kind, PortErrorKind::Unavailable, "{err:?}");
    drop(hub);

    ring.write().insert(enc_ws.0.clone(), [0x6Bu8; 32]);
    assert_eq!(
        open()
            .flock_get_optional(&enc_ws, &notes, &["k"])
            .expect("read after unlock"),
        Some(json!(canary))
    );
}
