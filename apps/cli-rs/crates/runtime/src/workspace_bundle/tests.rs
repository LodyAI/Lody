use super::*;
use crate::workspace_bundle::manifest::OpenBundle;
use crate::workspace_bundle::zip::{ZipStoreReader, ZipStoreWriter};
use flock::{Flock, FormatConfig};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, EnginePort, LoroSessionDocMutation,
    MachineId, SessionId, SessionMetaSnapshot, SessionRunStatus, UserId, VirtualClock, WorkspaceId,
};
use serde_json::{Value, json};
use std::fs;
use std::sync::Arc;
use tempfile::TempDir;

pub(super) fn setup_service(
    dir: &Path,
    machine_id: &str,
) -> (Arc<LoroEngineHub>, LocalWorkspaceBundleService) {
    let hub = LoroEngineHub::open_dir(dir, MachineId(machine_id.to_string())).expect("open hub");
    let clock = Arc::new(VirtualClock::default());
    clock.set_epoch_ms(1_732_000_000_000);
    let svc = LocalWorkspaceBundleService::new(
        machine_id.to_string(),
        clock,
        Arc::new(RwLock::new(None)),
    );
    svc.attach_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    svc.set_data_dir(dir.to_path_buf());
    (hub, svc)
}

// Seed the same movable-list rows as the TS session queue. Legacy Rust
// draft records use different keys and have no userTurnId to preserve.
fn seed_queued_input(hub: &LoroEngineHub, ws: &WorkspaceId, sid: &str, turn_id: &str, task: &str) {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let doc = loro::LoroDoc::new();
    let draft = doc
        .get_movable_list("mq")
        .push_container(loro::LoroMap::new())
        .expect("queue row");
    draft.insert("userTurnId", turn_id).expect("turn id");
    draft.insert("userId", "owner-1").expect("author");
    draft.insert("task", task).expect("prompt");
    doc.commit();
    hub.import_room_delta(
        ws,
        &DataPlaneRoom::Doc {
            doc_id: format!("session-{sid}"),
        },
        DataPlaneDelta::DocUpdate {
            data_base64: STANDARD.encode(doc.export(loro::ExportMode::Snapshot).expect("snapshot")),
        },
    )
    .expect("seed session queue");
}

fn upsert_test_session(
    repo: &RepoEngineClient,
    ws: &WorkspaceId,
    session_id: &SessionId,
    owner_user_id: &str,
    owner_machine_id: &str,
    title: &str,
) {
    repo.upsert_session_meta(&SessionMetaSnapshot {
        workspace_id: ws.clone(),
        session_id: session_id.clone(),
        root_session_id: session_id.clone(),
        owner_user_id: UserId(owner_user_id.to_string()),
        owner_machine_id: MachineId(owner_machine_id.to_string()),
        deleted: false,
        local_project_id: None,
        base_branch: None,
        title: Some(title.to_string()),
        status: SessionRunStatus::Idle,
        queue_paused: false,
        queued_count: 0,
        agent_config_id: None,
        agent_config_fingerprint: None,
        latest_user_msg_id: None,
        last_handled_user_msg_id: None,
        linked_pull_requests: Vec::new(),
    })
    .expect("upsert session meta");
}

fn seed_session(hub: &Arc<LoroEngineHub>, ws: &WorkspaceId, sid: &str, title: &str, prompt: &str) {
    let repo = RepoEngineClient::new(Arc::clone(hub));
    let session_id = SessionId(sid.to_string());
    let turn_id = format!("turn-{sid}-1");
    upsert_test_session(
        &repo,
        ws,
        &session_id,
        "owner-1",
        &hub.machine_id().0,
        title,
    );
    seed_queued_input(hub, ws, sid, &turn_id, prompt);
    let dp: &dyn DataPlaneSyncPort = hub.as_ref();
    let promoted = dp
        .mutate_loro_session_doc(
            ws,
            sid,
            false,
            &LoroSessionDocMutation::PromoteFirstQueuedMessage {
                new_turn_id: turn_id.clone(),
                timestamp: "2026-11-19T00:00:00.000Z".to_string(),
                now_ms: Some(1_795_046_400_000),
                expected_user_turn_id: None,
            },
        )
        .expect("promote turn");
    assert_eq!(promoted.as_deref(), Some(turn_id.as_str()));
    dp.update_loro_session_meta_fields(
        ws,
        sid,
        &std::collections::BTreeMap::from([("lastHandledUserMsgId".into(), json!(turn_id))]),
    )
    .expect("mark promoted turn handled");
    dp.mutate_loro_session_doc(
        ws,
        sid,
        false,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: format!("asst-{sid}-1"),
            user_turn_id: turn_id,
            timestamp: "2026-11-19T00:00:01.000Z".to_string(),
            started_at: 1_732_000_001_100,
            model_info: None,
        },
    )
    .expect("ensure assistant");
    dp.mutate_loro_session_doc(
        ws,
        sid,
        false,
        &LoroSessionDocMutation::AppendAssistantText {
            assistant_id: format!("asst-{sid}-1"),
            text: format!("reply to {prompt}"),
        },
    )
    .expect("append assistant text");
}

fn seed_workspace_catalog(
    hub: &Arc<LoroEngineHub>,
    ws: &WorkspaceId,
    entries: &[(&[&str], Value)],
    deleted: &[&[&str]],
) {
    let dp: &dyn DataPlaneSyncPort = hub.as_ref();
    let wf_id = format!("{}:wf:workspace", ws.0);
    let wf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: wf_id.clone(),
    };
    let meta_room = DataPlaneRoom::Meta;
    dp.flock_put_batch(ws, &meta_room, &[(&["ef", wf_id.as_str()], &json!(true))])
        .expect("register wf in meta");
    let put_refs: Vec<(&[&str], &Value)> = entries.iter().map(|(k, v)| (*k, v)).collect();
    if !put_refs.is_empty() {
        dp.flock_put_batch(ws, &wf_room, &put_refs)
            .expect("put wf entries");
    }
    for key in deleted {
        let segs: Vec<String> = key.iter().map(|s| (*s).to_string()).collect();
        let key_json: Vec<Value> = segs.into_iter().map(Value::String).collect();
        let mut temp = Flock::create(FormatConfig::v1(), "deleter").expect("flock");
        temp.put(key_json.clone(), json!({"tmp": true}), Some(100))
            .expect("put");
        temp.delete(key_json, Some(200)).expect("delete");
        let bundle = serde_json::to_value(temp.export_json(None, None, None)).expect("json");
        dp.import_room_delta(ws, &wf_room, DataPlaneDelta::FlockJson { bundle })
            .expect("import tombstone");
    }
}

#[test]
fn zip64_roundtrip_and_canonical_json_key_ordering() {
    let val = json!({
        "z": 1,
        "a": { "d": true, "b": [3, 2, 1] },
        "m": "hello"
    });
    let canonical = manifest::canonical_json(&val).expect("canonical");
    assert_eq!(
        canonical,
        r#"{"a":{"b":[3,2,1],"d":true},"m":"hello","z":1}"#
    );

    let tmp = TempDir::new().expect("tmp");
    let zip_path = tmp.path().join("test.zip");
    {
        let file = fs::File::create(&zip_path).expect("create");
        let mut writer = ZipStoreWriter::new(file);
        writer.add("rooms/meta/0-abc.0", b"hello").expect("add 1");
        writer
            .add("manifest.json", br#"{"ok":true}"#)
            .expect("add 2");
        writer.finish().expect("finish");
    }

    let mut reader = ZipStoreReader::open(&zip_path).expect("open");
    assert_eq!(
        reader
            .read_entry("rooms/meta/0-abc.0", 1024)
            .expect("read 1"),
        b"hello"
    );
    assert_eq!(
        reader.read_entry("manifest.json", 1024).expect("read 2"),
        br#"{"ok":true}"#
    );
}

#[test]
fn export_emits_zip64_bundle_records_gaps_and_protects_existing_file() {
    let src_dir = TempDir::new().expect("src");
    let out_dir = TempDir::new().expect("out");
    let (hub, svc) = setup_service(src_dir.path(), "m-src");
    let ws = WorkspaceId("ws_a".to_string());

    seed_session(&hub, &ws, "s1", "One", "hello from rust");
    seed_workspace_catalog(
        &hub,
        &ws,
        &[(&["project", "p1"], json!({"name": "Proj 1"}))],
        &[&["project", "p2"]],
    );

    let dp: &dyn DataPlaneSyncPort = hub.as_ref();
    // Machine metadata-only entry (no Loro body -> omitted without gap)
    dp.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", "machine-m-src"], &json!(true)),
            (&["m", "machine-m-src", "name"], &json!("Dev Box")),
            // Excluded file-index room -> omitted without gap
            (&["ef", "ws_a:fi:s1"], &json!(true)),
            // Unknown doc kind -> gap
            (&["e", "mystery-1"], &json!(true)),
            // Roost session -> gap for roost body
            (&["e", "session-r1"], &json!(true)),
            (&["m", "session-r1", "historyBackend"], &json!("roost")),
            (&["m", "session-r1", "title"], &json!("Roost Session")),
        ],
    )
    .expect("seed meta entries");
    dp.mutate_loro_session_doc(
        &ws,
        "r1",
        false,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "a-r1".to_string(),
            user_turn_id: "u-r1".to_string(),
            timestamp: "2026-11-19T00:00:00.000Z".to_string(),
            started_at: 100,
            model_info: None,
        },
    )
    .expect("seed r1 shell");

    let bundle_path = out_dir.path().join("ws_a.lodybundle");
    let summary = svc
        .export_bundle_with_actor(&ws, &bundle_path, "owner-1")
        .expect("export bundle");
    assert!(bundle_path.exists());
    assert!(
        summary.rooms >= 3,
        "expected meta, session-s1, wf:workspace"
    );
    assert!(
        summary
            .gaps
            .iter()
            .any(|g| g.id == "mystery-1" && g.kind == "unknown")
    );
    assert!(
        summary
            .gaps
            .iter()
            .any(|g| g.id == "session-r1" && g.kind == "roost")
    );
    assert!(!summary.gaps.iter().any(|g| g.id == "machine-m-src"));

    let raw = fs::read(&bundle_path).expect("read bundle");
    assert!(raw.starts_with(b"PK\x03\x04"), "must be a ZIP archive");

    let opened = OpenBundle::open(&bundle_path).expect("open bundle");
    assert_eq!(opened.manifest.source.workspace_id, "ws_a");
    assert_eq!(opened.manifest.source.exporter_user_id, "owner-1");
    assert!(opened.manifest.rooms.iter().any(|r| r.id == "meta"));
    assert!(opened.manifest.rooms.iter().any(|r| r.id == "session-s1"));
    assert!(
        opened
            .manifest
            .rooms
            .iter()
            .any(|r| r.id == "ws_a:wf:workspace")
    );
    assert!(
        !opened
            .manifest
            .rooms
            .iter()
            .any(|r| r.id == "machine-m-src" || r.id == "ws_a:fi:s1")
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&bundle_path)
            .expect("stat")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }

    // Re-exporting to existing file must fail instead of overwriting.
    let err = svc
        .export_bundle(&ws, &bundle_path)
        .expect_err("must refuse overwriting existing bundle");
    assert_eq!(err.kind, lody_ports::PortErrorKind::Conflict);
}

#[test]
fn cross_workspace_dry_run_import_fences_receipt_and_idempotency() {
    let src_dir = TempDir::new().expect("src");
    let dst_dir = TempDir::new().expect("dst");
    let out_dir = TempDir::new().expect("out");
    let (src_hub, src_svc) = setup_service(src_dir.path(), "m-src");
    let (dst_hub, dst_svc) = setup_service(dst_dir.path(), "m-dst");
    let ws_a = WorkspaceId("ws_a".to_string());
    let ws_b = WorkspaceId("ws_b".to_string());

    seed_session(&src_hub, &ws_a, "s1", "Shared Conv", "hi target");
    seed_workspace_catalog(
        &src_hub,
        &ws_a,
        &[(&["project", "p1"], json!({"name": "Alpha"}))],
        &[&["project", "p2"]],
    );
    let src_dp: &dyn DataPlaneSyncPort = src_hub.as_ref();
    let mf_a = "ws_a:mf:m-src".to_string();
    src_dp
        .flock_put_batch(
            &ws_a,
            &DataPlaneRoom::Meta,
            &[(&["ef", mf_a.as_str()], &json!(true))],
        )
        .expect("register mf");
    src_dp
        .flock_put_batch(
            &ws_a,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: mf_a.clone(),
            },
            &[(&["localProject", "lp1"], &json!({"rootPath": "/tmp/a"}))],
        )
        .expect("put mf");

    let bundle_path = out_dir.path().join("cross.lodybundle");
    src_svc
        .export_bundle_with_actor(&ws_a, &bundle_path, "owner-1")
        .expect("export");

    // Dry run must leave target completely untouched.
    let dry = dst_svc
        .import_bundle_with_actor(&ws_b, &bundle_path, true, "admin-1")
        .expect("dryRun");
    assert!(dry.result.is_none());
    assert_eq!(dry.plan.source_workspace_id, "ws_a");
    assert_eq!(dry.plan.target_workspace_id, "ws_b");
    let s1_plan = dry
        .plan
        .rooms
        .iter()
        .find(|r| r.id == "session-s1")
        .expect("s1 in plan");
    assert_eq!(s1_plan.action, "merge");
    assert_eq!(s1_plan.state.as_deref(), Some("new"));
    assert_eq!(s1_plan.label.as_deref(), Some("Shared Conv"));
    let mf_plan = dry
        .plan
        .rooms
        .iter()
        .find(|r| r.id == mf_a)
        .expect("mf in plan");
    assert_eq!(mf_plan.action, "skip");
    assert_eq!(mf_plan.reason.as_deref(), Some("machine-room"));

    let dst_dp: &dyn DataPlaneSyncPort = dst_hub.as_ref();
    assert!(
        dst_dp
            .read_session_meta_entry(&ws_b, "s1")
            .expect("read meta")
            .is_none(),
        "dryRun must not write session metadata"
    );

    // Real import writes sessions, catalogs, meta, fences, and receipt.
    let applied = dst_svc
        .import_bundle_with_actor(&ws_b, &bundle_path, false, "admin-1")
        .expect("real import");
    let counts = applied.result.expect("counts");
    assert_eq!(counts.imported, 3);
    assert_eq!(counts.skipped, 1);
    assert_eq!(counts.resumed, 0);

    let history = dst_dp
        .read_loro_session_history_entries(&ws_b, "s1")
        .expect("history");
    assert_eq!(history.len(), 2);
    assert_eq!(history[0]["id"], "turn-s1-1");
    assert_eq!(history[0]["userId"], "owner-1");
    assert_eq!(history[0]["items"][0]["text"], "hi target");

    let fence = dst_dp
        .flock_get_value(
            &ws_b,
            &DataPlaneRoom::Meta,
            &["m", "session-s1", "importFence"],
        )
        .expect("get fence")
        .expect("importFence present");
    assert_eq!(fence["workspaceId"], "ws_b");
    assert_eq!(fence["importedBy"], "admin-1");
    assert!(
        fence["turnIds"]
            .as_array()
            .expect("turnIds")
            .iter()
            .any(|v| v == "turn-s1-1")
    );

    let wf_b = DataPlaneRoom::FlockDoc {
        flock_doc_id: "ws_b:wf:workspace".to_string(),
    };
    assert_eq!(
        dst_dp
            .flock_get_value(&ws_b, &wf_b, &["project", "p1"])
            .expect("get p1"),
        Some(json!({"name": "Alpha"}))
    );
    assert!(
        dst_dp
            .flock_get_value(&ws_b, &wf_b, &["importReceipt", &applied.plan.digest])
            .expect("get receipt")
            .is_some()
    );
    // Machine room must stay excluded from target.
    assert!(
        dst_dp
            .flock_get_value(&ws_b, &DataPlaneRoom::Meta, &["ef", "ws_b:mf:m-src"])
            .expect("get ef")
            .is_none()
    );

    // Re-running dryRun sees unchanged; re-running real import resumes from journal.
    let dry_again = dst_svc
        .import_bundle_with_actor(&ws_b, &bundle_path, true, "admin-1")
        .expect("dryRun again");
    assert!(
        dry_again
            .plan
            .rooms
            .iter()
            .filter(|r| r.action == "merge")
            .all(|r| r.state.as_deref() == Some("unchanged"))
    );
    let resumed = dst_svc
        .import_bundle_with_actor(&ws_b, &bundle_path, false, "admin-1")
        .expect("resumed import");
    let r_counts = resumed.result.expect("counts");
    assert_eq!(r_counts.imported, 0);
    assert_eq!(r_counts.resumed, 3);
}

#[test]
fn protects_unrelated_same_id_deletions_and_unauthorized_role_changes() {
    let src_dir = TempDir::new().expect("src");
    let dst_dir = TempDir::new().expect("dst");
    let out_dir = TempDir::new().expect("out");
    let (src_hub, src_svc) = setup_service(src_dir.path(), "m-src");
    let (dst_hub, dst_svc) = setup_service(dst_dir.path(), "m-dst");
    let ws = WorkspaceId("ws_same".to_string());

    seed_session(&src_hub, &ws, "s1", "Bundle S1", "bundle prompt");
    seed_session(&src_hub, &ws, "s2", "Bundle S2", "second session");

    // Target has unrelated s1, deleted s2, and existing r1 owned by other-user (at deterministic HLC 1000).
    seed_session(&dst_hub, &ws, "s1", "Target S1", "target prompt");
    let dst_dp: &dyn DataPlaneSyncPort = dst_hub.as_ref();
    let src_dp: &dyn DataPlaneSyncPort = src_hub.as_ref();
    let wf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: "ws_same:wf:workspace".to_string(),
    };
    let mut dst_wf = Flock::create(FormatConfig::v1(), "dst-role").expect("flock");
    dst_wf
        .put(
            vec![
                Value::String("agentRole".into()),
                Value::String("r1".into()),
            ],
            json!({"name": "Original", "ownerUserId": "other-user"}),
            Some(1_000),
        )
        .expect("put");
    dst_dp
        .flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[(&["ef", "ws_same:wf:workspace"], &json!(true))],
        )
        .expect("ef dst");
    dst_dp
        .import_room_delta(
            &ws,
            &wf_room,
            DataPlaneDelta::FlockJson {
                bundle: serde_json::to_value(dst_wf.export_json(None, None, None)).expect("json"),
            },
        )
        .expect("seed dst role");

    // Source updates agentRole/r1 at a strictly newer deterministic HLC (2000) so merge would overwrite it.
    let mut src_wf = Flock::create(FormatConfig::v1(), "src-role").expect("flock");
    src_wf
        .put(
            vec![
                Value::String("agentRole".into()),
                Value::String("r1".into()),
            ],
            json!({"name": "Hijacked", "ownerUserId": "other-user"}),
            Some(2_000),
        )
        .expect("put");
    src_dp
        .flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[(&["ef", "ws_same:wf:workspace"], &json!(true))],
        )
        .expect("ef src");
    src_dp
        .import_room_delta(
            &ws,
            &wf_room,
            DataPlaneDelta::FlockJson {
                bundle: serde_json::to_value(src_wf.export_json(None, None, None)).expect("json"),
            },
        )
        .expect("seed src role");
    dst_dp
        .flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[(&["e", "s2_placeholder"], &json!(false))],
        )
        .expect("noop");
    // Delete session-s2 in target Meta with a newer timestamp.
    let mut del_meta = Flock::create(FormatConfig::v1(), "dst-deleter").expect("flock");
    del_meta
        .put(
            vec![
                Value::String("e".into()),
                Value::String("session-s2".into()),
            ],
            json!(false),
            Some(9_999_999_999_999),
        )
        .expect("put false");
    let del_bundle = serde_json::to_value(del_meta.export_json(None, None, None)).expect("json");
    dst_dp
        .import_room_delta(
            &ws,
            &DataPlaneRoom::Meta,
            DataPlaneDelta::FlockJson { bundle: del_bundle },
        )
        .expect("mark s2 deleted");

    let bundle_path = out_dir.path().join("protect.lodybundle");
    src_svc
        .export_bundle_with_actor(&ws, &bundle_path, "owner-1")
        .expect("export");

    let outcome = dst_svc
        .import_bundle_with_actor(&ws, &bundle_path, false, "admin-1")
        .expect("import");

    let s1 = outcome
        .plan
        .rooms
        .iter()
        .find(|r| r.id == "session-s1")
        .expect("s1");
    assert_eq!(s1.action, "skip");
    assert_eq!(s1.reason.as_deref(), Some("unrelated-same-id"));
    assert_eq!(s1.label.as_deref(), Some("Bundle S1"));

    let s2 = outcome
        .plan
        .rooms
        .iter()
        .find(|r| r.id == "session-s2")
        .expect("s2");
    assert_eq!(s2.action, "skip");
    assert_eq!(s2.reason.as_deref(), Some("deleted-in-target"));

    let wf = outcome
        .plan
        .rooms
        .iter()
        .find(|r| r.id == "ws_same:wf:workspace")
        .expect("wf");
    assert_eq!(wf.action, "skip");
    assert_eq!(wf.reason.as_deref(), Some("unauthorized"));

    // Verify target s1 and r1 are completely intact and s2 was not resurrected.
    let target_s1_meta = dst_dp
        .read_session_meta_entry(&ws, "s1")
        .expect("meta s1")
        .expect("present");
    assert_eq!(target_s1_meta.session_id, "s1");
    assert_eq!(
        dst_dp
            .flock_get_value(&ws, &DataPlaneRoom::Meta, &["m", "session-s1", "title"])
            .expect("title"),
        Some(json!("Target S1"))
    );
    assert!(
        dst_dp
            .read_session_meta_entry(&ws, "s2")
            .expect("meta s2")
            .is_none(),
        "deleted session-s2 must not be resurrected"
    );
    let role = dst_dp
        .flock_get_value(
            &ws,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: "ws_same:wf:workspace".to_string(),
            },
            &["agentRole", "r1"],
        )
        .expect("role");
    assert_eq!(
        role.as_ref().and_then(|v| v.get("name")),
        Some(&json!("Original"))
    );
}

#[test]
fn rejects_corrupt_bundle_unknown_codec_and_encrypted_workspace() {
    let src_dir = TempDir::new().expect("src");
    let dst_dir = TempDir::new().expect("dst");
    let out_dir = TempDir::new().expect("out");
    let (src_hub, src_svc) = setup_service(src_dir.path(), "m-src");
    let (dst_hub, dst_svc) = setup_service(dst_dir.path(), "m-dst");
    let ws = WorkspaceId("ws_sec".to_string());

    seed_session(&src_hub, &ws, "s1", "One", "hello");
    let bundle_path = out_dir.path().join("good.lodybundle");
    src_svc.export_bundle(&ws, &bundle_path).expect("export");

    // Corrupt a byte inside the zip -> must fail verification.
    let corrupt_path = out_dir.path().join("corrupt.lodybundle");
    let mut corrupted = fs::read(&bundle_path).expect("read");
    let len = corrupted.len();
    corrupted[len / 3] ^= 0xff;
    fs::write(&corrupt_path, &corrupted).expect("write corrupt");
    assert!(
        dst_svc.import_bundle(&ws, &corrupt_path, true).is_err(),
        "corrupt bundle must fail preflight"
    );

    // Unknown codec bundle -> must fail before touching target.
    let odd_path = out_dir.path().join("odd.lodybundle");
    {
        let mut w = BundleWriter::create(&odd_path).expect("writer");
        w.add_room(
            "odd-1",
            WorkspaceBundleRoomModel::Loro,
            "odd/v99",
            "loro-snapshot/v1",
            b"abc",
        )
        .expect("add odd");
        w.finish(BundleSource {
            workspace_id: "ws_sec".to_string(),
            exporter_user_id: "u".to_string(),
            exporter_machine_id: "m".to_string(),
            lody_version: "0.1.0".to_string(),
            started_at: "2026-11-19T00:00:00.000Z".to_string(),
            finished_at: "2026-11-19T00:00:01.000Z".to_string(),
        })
        .expect("finish");
    }
    let odd_err = dst_svc
        .import_bundle(&ws, &odd_path, true)
        .expect_err("unknown codec rejected");
    assert!(odd_err.message().contains("odd/v99"));

    // Encrypted workspace -> conservative refusal.
    let enc_ws = WorkspaceId("ws_enc".to_string());
    dst_hub
        .configure_workspace_e2ee(&enc_ws, [7u8; 32], [9u8; 32], &[])
        .expect("configure e2ee");
    let enc_err = dst_svc
        .import_bundle(&enc_ws, &bundle_path, true)
        .expect_err("encrypted workspace rejected");
    assert_eq!(enc_err.kind, lody_ports::PortErrorKind::Forbidden);
}

#[test]
fn rejects_non_zip_input_and_malformed_roost_turns() {
    let dir = TempDir::new().expect("dir");
    let out_dir = TempDir::new().expect("out");
    let (hub, svc) = setup_service(dir.path(), "m-1");
    let ws = WorkspaceId("ws_leg".to_string());
    let dp: &dyn DataPlaneSyncPort = hub.as_ref();

    // 1. Plain JSON is not a Lody workspace bundle.
    let json_path = out_dir.path().join("not-a-bundle.json");
    fs::write(&json_path, br#"{"formatVersion":1,"rooms":[]}"#).expect("write json");
    let json_err = svc
        .import_bundle(&ws, &json_path, true)
        .expect_err("json input rejected");
    assert_eq!(json_err.kind, lody_ports::PortErrorKind::InvalidInput);

    // 2. Malformed roost-turns/v1 must fail preflight in both dryRun and real import without mutating target.
    let bad_roost_path = out_dir.path().join("bad-roost.lodybundle");
    let mut meta_flock = Flock::create(FormatConfig::v1(), "p-roost").expect("flock");
    meta_flock
        .put(
            vec![
                Value::String("e".into()),
                Value::String("session-r99".into()),
            ],
            json!(true),
            Some(1000),
        )
        .expect("put");
    meta_flock
        .put(
            vec![
                Value::String("m".into()),
                Value::String("session-r99".into()),
                Value::String("title".into()),
            ],
            json!("Roost 99"),
            Some(1001),
        )
        .expect("put title");
    meta_flock
        .put(
            vec![
                Value::String("m".into()),
                Value::String("session-r99".into()),
                Value::String("historyBackend".into()),
            ],
            json!("roost"),
            Some(1002),
        )
        .expect("put backend");
    let meta_bytes = meta_flock.export_file_bytes().expect("export");
    {
        let mut w = BundleWriter::create(&bad_roost_path).expect("writer");
        w.add_room(
            "meta",
            WorkspaceBundleRoomModel::Meta,
            "meta/v1",
            "flock-file/v1",
            &meta_bytes,
        )
        .expect("add meta");
        w.add_room(
            "roost:session-r99",
            WorkspaceBundleRoomModel::Roost,
            "roost-turns/v1",
            "json/v1",
            br#"[{"id":"u1","role":"user"}]"#,
        )
        .expect("add bad roost");
        w.finish(BundleSource {
            workspace_id: "ws_leg".to_string(),
            exporter_user_id: "u".to_string(),
            exporter_machine_id: "m".to_string(),
            lody_version: "0.1.0".to_string(),
            started_at: "2026-11-19T00:00:00.000Z".to_string(),
            finished_at: "2026-11-19T00:00:01.000Z".to_string(),
        })
        .expect("finish");
    }
    let dry_bad = svc
        .import_bundle(&ws, &bad_roost_path, true)
        .expect_err("malformed roost dryRun must fail preflight");
    assert_eq!(dry_bad.kind, lody_ports::PortErrorKind::InvalidInput);
    let real_bad = svc
        .import_bundle(&ws, &bad_roost_path, false)
        .expect_err("malformed roost real import must fail preflight");
    assert_eq!(real_bad.kind, lody_ports::PortErrorKind::InvalidInput);
    assert!(
        dp.read_session_meta_entry(&ws, "r99")
            .expect("read r99")
            .is_none(),
        "preflight refusal must leave target untouched"
    );

    // 3. Valid roost-turns/v1 bundle: when target already has session-r99, skip as roost-exists.
    let roost_path = out_dir.path().join("roost.lodybundle");
    {
        let mut w = BundleWriter::create(&roost_path).expect("writer");
        w.add_room(
            "meta",
            WorkspaceBundleRoomModel::Meta,
            "meta/v1",
            "flock-file/v1",
            &meta_bytes,
        )
        .expect("add meta");
        w.add_room(
            "roost:session-r99",
            WorkspaceBundleRoomModel::Roost,
            "roost-turns/v1",
            "json/v1",
            br#"[{"id":"u1","role":"user","timestamp":"2026-11-19T00:00:00.000Z","items":[{"type":"text","text":"hi"}]}]"#,
        )
        .expect("add roost");
        w.finish(BundleSource {
            workspace_id: "ws_leg".to_string(),
            exporter_user_id: "u".to_string(),
            exporter_machine_id: "m".to_string(),
            lody_version: "0.1.0".to_string(),
            started_at: "2026-11-19T00:00:00.000Z".to_string(),
            finished_at: "2026-11-19T00:00:01.000Z".to_string(),
        })
        .expect("finish");
    }

    let mut existing_r99 = Flock::create(FormatConfig::v1(), "dst-roost").expect("flock");
    existing_r99
        .put(
            vec![
                Value::String("e".into()),
                Value::String("session-r99".into()),
            ],
            json!(true),
            Some(2000),
        )
        .expect("put");
    dp.import_room_delta(
        &ws,
        &DataPlaneRoom::Meta,
        DataPlaneDelta::FlockJson {
            bundle: serde_json::to_value(existing_r99.export_json(None, None, None)).expect("json"),
        },
    )
    .expect("seed existing r99");
    let dry_existing = svc
        .import_bundle(&ws, &roost_path, true)
        .expect("dryRun succeeds when roost already exists");
    let roost_room = dry_existing
        .plan
        .rooms
        .iter()
        .find(|r| r.id == "roost:session-r99")
        .expect("roost room");
    assert_eq!(roost_room.action, "skip");
    assert_eq!(roost_room.reason.as_deref(), Some("roost-exists"));
    let real_existing = svc
        .import_bundle(&ws, &roost_path, false)
        .expect("real import succeeds when roost already exists");
    assert_eq!(real_existing.result.expect("counts").skipped, 1);

    // 4. Into a fresh workspace, valid roost-turns/v1 rewrites into Loro history.
    let ws_fresh = WorkspaceId("ws_leg_fresh".to_string());
    let dry_fresh = svc
        .import_bundle(&ws_fresh, &roost_path, true)
        .expect("fresh dryRun succeeds");
    assert_eq!(
        dry_fresh
            .plan
            .rooms
            .iter()
            .find(|r| r.id == "roost:session-r99")
            .expect("roost")
            .state
            .as_deref(),
        Some("new")
    );
    let real_fresh = svc
        .import_bundle(&ws_fresh, &roost_path, false)
        .expect("fresh real import succeeds");
    assert_eq!(real_fresh.result.expect("counts").imported, 2);
    let r99_meta = dp
        .read_session_meta_entry(&ws_fresh, "r99")
        .expect("meta")
        .expect("present");
    assert_eq!(r99_meta.history_backend.as_deref(), Some("loro"));
    let r99_history = dp
        .read_loro_session_history_entries(&ws_fresh, "r99")
        .expect("history");
    assert_eq!(r99_history.len(), 1);
    assert_eq!(r99_history[0]["id"], "u1");
}

#[test]
fn exports_and_restores_local_session_file_blobs() {
    let src_dir = TempDir::new().expect("src");
    let dst_dir = TempDir::new().expect("dst");
    let out_dir = TempDir::new().expect("out");
    let (src_hub, _src_svc) = setup_service(src_dir.path(), "m-src");
    let (_dst_hub, dst_svc) = setup_service(dst_dir.path(), "m-dst");
    let ws_a = WorkspaceId("ws_a".to_string());
    let ws_b = WorkspaceId("ws_b".to_string());

    let blob_bytes = b"hello attachment bytes\n";
    let blob_sha = sha256_hex(blob_bytes);
    let blob_file = src_dir
        .path()
        .join("session-files")
        .join("ws_a")
        .join("s-blob")
        .join("file_1");
    fs::create_dir_all(blob_file.parent().expect("parent")).expect("mkdir");
    fs::write(&blob_file, blob_bytes).expect("write blob");

    let repo = RepoEngineClient::new(Arc::clone(&src_hub));
    let sid = SessionId("s-blob".to_string());
    upsert_test_session(&repo, &ws_a, &sid, "owner-1", "m-src", "With Blob");
    seed_queued_input(&src_hub, &ws_a, "s-blob", "u-file-1", "see file");
    let dp: &dyn DataPlaneSyncPort = src_hub.as_ref();
    dp.mutate_loro_session_doc(
        &ws_a,
        "s-blob",
        false,
        &LoroSessionDocMutation::PromoteFirstQueuedMessage {
            new_turn_id: "u-file-1".to_string(),
            timestamp: "2026-11-19T00:00:00.000Z".to_string(),
            now_ms: Some(1_795_046_400_000),
            expected_user_turn_id: None,
        },
    )
    .expect("promote");

    let bundle_path = out_dir.path().join("blobs.lodybundle");
    let exported = dp
        .export_workspace_bundle_rooms(&ws_a)
        .expect("export rooms");
    let mut writer = BundleWriter::create(&bundle_path).expect("writer");
    for room in exported.rooms {
        writer
            .add_room(
                &room.id,
                room.model,
                &room.codec,
                &room.encoding,
                &room.bytes,
            )
            .expect("add room");
        if room.id == "session-s-blob" {
            export_session_blobs(
                Some(src_dir.path()),
                &ws_a.0,
                &room.id,
                &[
                    WorkspaceBundleAttachmentRef::File {
                        transport: "local".to_string(),
                        file_id: "file_1".to_string(),
                        storage_session_id: "s-blob".to_string(),
                        sha256: Some(blob_sha.clone()),
                        file_name: Some("note.txt".to_string()),
                        mime_type: Some("text/plain".to_string()),
                    },
                    WorkspaceBundleAttachmentRef::File {
                        transport: "r2".to_string(),
                        file_id: "file_r2".to_string(),
                        storage_session_id: "s-blob".to_string(),
                        sha256: None,
                        file_name: None,
                        mime_type: None,
                    },
                    WorkspaceBundleAttachmentRef::Image,
                ],
                &mut writer,
            )
            .expect("export blobs");
        }
    }
    let manifest = writer
        .finish(BundleSource {
            workspace_id: "ws_a".to_string(),
            exporter_user_id: "owner-1".to_string(),
            exporter_machine_id: "m-src".to_string(),
            lody_version: "0.1.0".to_string(),
            started_at: "2026-11-19T00:00:00.000Z".to_string(),
            finished_at: "2026-11-19T00:00:01.000Z".to_string(),
        })
        .expect("finish");
    assert_eq!(manifest.blobs.len(), 1);
    assert!(
        manifest
            .gaps
            .iter()
            .any(|g| g.kind == "attachment" && g.id == "session-file:s-blob/file_r2")
    );
    assert!(
        manifest
            .gaps
            .iter()
            .any(|g| g.kind == "images" && g.id == "session-s-blob")
    );

    // Without data_dir configured, both dryRun and real import must consistently refuse
    // when blobs need restoring.
    let no_dir_svc = LocalWorkspaceBundleService::new(
        "m-nodir".to_string(),
        Arc::new(VirtualClock::default()),
        Arc::new(RwLock::new(None)),
    );
    no_dir_svc.attach_data_plane(Arc::clone(&_dst_hub) as Arc<dyn DataPlaneSyncPort>);
    let dry_nodir = no_dir_svc
        .import_bundle(&ws_b, &bundle_path, true)
        .expect_err("dryRun without data_dir must match real import refusal");
    assert_eq!(dry_nodir.kind, lody_ports::PortErrorKind::Unavailable);
    let err_nodir = no_dir_svc
        .import_bundle(&ws_b, &bundle_path, false)
        .expect_err("real import without data_dir must refuse blobs");
    assert_eq!(err_nodir.kind, lody_ports::PortErrorKind::Unavailable);

    // With data_dir configured, real import restores blob and preserves existing files.
    let outcome = dst_svc
        .import_bundle(&ws_b, &bundle_path, false)
        .expect("import");
    assert!(outcome.result.expect("counts").imported >= 2);
    let restored = dst_dir
        .path()
        .join("session-files")
        .join("ws_b")
        .join("s-blob")
        .join("file_1");
    assert_eq!(fs::read(&restored).expect("read restored"), blob_bytes);
}

#[test]
fn exports_valid_plaintext_rust_roost_history_bundle_for_ts_import() {
    use crate::roost_history::RoostHistoryService;
    use lody_ports::SessionHistoryRpcPort;

    let src_dir = TempDir::new().expect("src");
    let dst_dir = TempDir::new().expect("dst");
    let out_dir = TempDir::new().expect("out");
    let (src_hub, src_svc) = setup_service(src_dir.path(), "m-roost-src");
    let (dst_hub, dst_svc) = setup_service(dst_dir.path(), "m-roost-dst");
    let ws_a = WorkspaceId("ws_roost_a".to_string());
    let ws_b = WorkspaceId("ws_roost_b".to_string());

    let repo = RepoEngineClient::new(Arc::clone(&src_hub));
    let sid = "roost-export-1";
    let session_id = SessionId(sid.to_string());
    upsert_test_session(
        &repo,
        &ws_a,
        &session_id,
        "owner-roost",
        "m-roost-src",
        "Rust Roost Session",
    );

    let dp: &dyn DataPlaneSyncPort = src_hub.as_ref();
    dp.update_loro_session_meta_fields(
        &ws_a,
        sid,
        &std::collections::BTreeMap::from([("historyBackend".into(), json!("roost"))]),
    )
    .expect("set historyBackend=roost");

    let roost_rpc = RoostHistoryService::new();
    roost_rpc.attach_data_plane(Arc::clone(&src_hub) as Arc<dyn DataPlaneSyncPort>);
    roost_rpc
        .write_history(
            &ws_a,
            &session_id,
            "append",
            &json!({
                "entry": {
                    "id": "u-roost-1",
                    "role": "user",
                    "timestamp": "2026-11-19T00:00:00.000Z",
                    "userId": "owner-roost",
                    "status": "handled",
                    "items": [{ "type": "text", "text": "hello roost" }]
                }
            }),
        )
        .expect("append user roost turn");
    dp.mutate_loro_session_doc(
        &ws_a,
        sid,
        true,
        &LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "a-roost-1".to_string(),
            user_turn_id: "u-roost-1".to_string(),
            timestamp: "2026-11-19T00:00:01.000Z".to_string(),
            started_at: 1_732_000_001_000,
            model_info: None,
        },
    )
    .expect("ensure assistant roost turn");
    dp.mutate_loro_session_doc(
        &ws_a,
        sid,
        true,
        &LoroSessionDocMutation::AppendAssistantText {
            assistant_id: "a-roost-1".to_string(),
            text: "reply from rust roost".to_string(),
        },
    )
    .expect("append assistant text");
    dp.mutate_loro_session_doc(
        &ws_a,
        sid,
        true,
        &LoroSessionDocMutation::FinishAssistantTurn {
            assistant_id: "a-roost-1".to_string(),
            ended_at: 1_732_000_002_000,
            error_text: None,
        },
    )
    .expect("finish assistant turn");

    let bundle_path = out_dir.path().join("rust-roost.lodybundle");
    let summary = src_svc
        .export_bundle_with_actor(&ws_a, &bundle_path, "owner-roost")
        .expect("export bundle");
    assert!(
        !summary.gaps.iter().any(|g| g.kind == "roost"),
        "unexpected roost gaps: {:?}",
        summary.gaps
    );

    let mut opened = OpenBundle::open(&bundle_path).expect("open bundle");
    let verified_rooms = opened.verify_all().expect("verify bundle hashes");
    assert_eq!(opened.manifest.source.workspace_id, "ws_roost_a");
    assert_eq!(opened.manifest.source.exporter_user_id, "owner-roost");
    assert_eq!(opened.manifest.source.exporter_machine_id, "m-roost-src");

    let roost_idx = opened
        .manifest
        .rooms
        .iter()
        .position(|r| r.id == "roost:session-roost-export-1")
        .expect("roost room in manifest");
    let roost_entry = &opened.manifest.rooms[roost_idx];
    assert_eq!(roost_entry.model, WorkspaceBundleRoomModel::Roost);
    assert_eq!(roost_entry.codec, "roost-turns/v1");
    assert_eq!(roost_entry.encoding, "json/v1");
    assert!(bundle_room_matches_id(
        &roost_entry.id,
        roost_entry.model,
        &roost_entry.codec,
        &roost_entry.encoding,
        "ws_roost_a",
    ));

    let turns: Vec<Value> =
        serde_json::from_slice(&verified_rooms[roost_idx]).expect("parse roost turns JSON");
    assert_eq!(turns.len(), 2);
    assert_eq!(turns[0]["id"], "u-roost-1");
    assert_eq!(turns[0]["role"], "user");
    assert_eq!(turns[0]["userId"], "owner-roost");
    assert_eq!(turns[0]["items"][0]["text"], "hello roost");
    assert_eq!(turns[1]["id"], "a-roost-1");
    assert_eq!(turns[1]["role"], "assistant");
    assert_eq!(turns[1]["userTurnId"], "u-roost-1");
    assert_eq!(turns[1]["finished"], true);
    assert_eq!(turns[1]["items"][0]["text"], "reply from rust roost");
    assert!(turns[0].get("rawEntry").is_none());
    assert!(turns[0].get("sealed_hash").is_none());

    // Reverse import into Rust rewrites Roost turns into Loro history, switches backend to loro, and fences ws_roost_b.
    let imported = dst_svc
        .import_bundle_with_actor(&ws_b, &bundle_path, false, "admin-1")
        .expect("rust reverse import of roost-turns/v1 must succeed");
    assert!(imported.result.expect("counts").imported >= 2);
    let dst_dp: &dyn DataPlaneSyncPort = dst_hub.as_ref();
    let dst_meta = dst_dp
        .read_session_meta_entry(&ws_b, sid)
        .expect("read dst meta")
        .expect("dst meta present");
    assert_eq!(dst_meta.history_backend.as_deref(), Some("loro"));
    let dst_turns = dst_dp
        .read_loro_session_history_entries(&ws_b, sid)
        .expect("read dst loro history");
    assert_eq!(dst_turns.len(), 2);
    assert_eq!(dst_turns[0]["id"], "u-roost-1");
    assert_eq!(dst_turns[1]["id"], "a-roost-1");
    assert_eq!(dst_turns[1]["items"][0]["text"], "reply from rust roost");
    let fence = dst_dp
        .flock_get_value(
            &ws_b,
            &DataPlaneRoom::Meta,
            &["m", "session-roost-export-1", "importFence"],
        )
        .expect("fence")
        .expect("fence present");
    assert_eq!(fence["workspaceId"], "ws_roost_b");
    assert_eq!(fence["importedBy"], "admin-1");
    let reimport = dst_svc
        .import_bundle_with_actor(&ws_b, &bundle_path, true, "admin-1")
        .expect("reimport dryRun");
    let reimport_roost = reimport
        .plan
        .rooms
        .iter()
        .find(|r| r.id == "roost:session-roost-export-1")
        .expect("roost plan");
    assert_eq!(reimport_roost.action, "skip");
    assert_eq!(reimport_roost.reason.as_deref(), Some("roost-exists"));
}

#[test]
fn exports_roost_attachment_boundaries() {
    let src_dir = TempDir::new().expect("src");
    let out_dir = TempDir::new().expect("out");
    let (src_hub, src_svc) = setup_service(src_dir.path(), "m-roost-att");
    let ws = WorkspaceId("ws_roost_att".to_string());
    let dp: &dyn DataPlaneSyncPort = src_hub.as_ref();
    let repo = RepoEngineClient::new(Arc::clone(&src_hub));

    let create_roost_session = |sid: &str, title: &str| {
        let session_id = SessionId(sid.to_string());
        upsert_test_session(&repo, &ws, &session_id, "owner-1", "m-roost-att", title);
        dp.update_loro_session_meta_fields(
            &ws,
            sid,
            &std::collections::BTreeMap::from([("historyBackend".into(), json!("roost"))]),
        )
        .expect("set historyBackend");
    };

    let roost_rpc = crate::roost_history::RoostHistoryService::new();
    roost_rpc.attach_data_plane(Arc::clone(&src_hub) as Arc<dyn DataPlaneSyncPort>);
    use lody_ports::SessionHistoryRpcPort;
    // Roost session WITH session/v1 LoroDoc + local blob + missing local + r2 + image.
    create_roost_session("att-doc", "With Doc And Blobs");
    let ok_bytes = b"roost attachment bytes\n";
    let ok_sha = sha256_hex(ok_bytes);
    let ok_path = src_dir
        .path()
        .join("session-files")
        .join(&ws.0)
        .join("att-doc")
        .join("f-ok");
    fs::create_dir_all(ok_path.parent().expect("parent")).expect("mkdir");
    fs::write(&ok_path, ok_bytes).expect("write ok blob");

    let doc = loro::LoroDoc::new();
    doc.get_map("session")
        .insert("id", "att-doc")
        .expect("insert id");
    doc.commit();
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    dp.import_room_delta(
        &ws,
        &DataPlaneRoom::Doc {
            doc_id: "session-att-doc".to_string(),
        },
        DataPlaneDelta::DocUpdate {
            data_base64: STANDARD.encode(
                doc.export(loro::ExportMode::Snapshot)
                    .expect("export snapshot"),
            ),
        },
    )
    .expect("seed session-att-doc");
    roost_rpc
        .write_history(
            &ws,
            &SessionId("att-doc".to_string()),
            "append",
            &json!({
                "entry": {
                    "id": "u-doc-att",
                    "role": "user",
                    "timestamp": "2026-11-19T00:00:00.000Z",
                    "items": [
                        { "type": "file", "transport": "local", "fileId": "f-ok", "sha256": ok_sha, "fileName": "ok.txt", "mimeType": "text/plain" },
                        { "type": "file", "transport": "local", "fileId": "f-missing" },
                        { "type": "file", "transport": "r2", "fileId": "f-r2" },
                        { "type": "image" }
                    ]
                }
            }),
        )
        .expect("append att-doc");

    // Roost-only session (no session/v1 LoroDoc) with local blob on disk -> records gap, does not pack un-restorable blob.
    create_roost_session("att-nodoc", "No Doc");
    let nodoc_path = src_dir
        .path()
        .join("session-files")
        .join(&ws.0)
        .join("att-nodoc")
        .join("f-nodoc");
    fs::create_dir_all(nodoc_path.parent().expect("parent")).expect("mkdir");
    fs::write(&nodoc_path, b"cannot restore without session/v1").expect("write nodoc blob");
    roost_rpc
        .write_history(
            &ws,
            &SessionId("att-nodoc".to_string()),
            "append",
            &json!({
                "entry": {
                    "id": "u-nodoc-att",
                    "role": "user",
                    "timestamp": "2026-11-19T00:00:00.000Z",
                    "items": [
                        { "type": "file", "transport": "local", "fileId": "f-nodoc" },
                        { "type": "file", "transport": "r2", "fileId": "f-nodoc-r2" },
                        { "type": "image" }
                    ]
                }
            }),
        )
        .expect("append att-nodoc");

    let bundle_path = out_dir.path().join("roost-att.lodybundle");
    src_svc
        .export_bundle_with_actor(&ws, &bundle_path, "owner-1")
        .expect("export bundle");

    let mut opened = OpenBundle::open(&bundle_path).expect("open");
    drop(opened.verify_all().expect("verify"));
    assert!(
        opened
            .manifest
            .rooms
            .iter()
            .any(|r| r.id == "roost:session-att-doc")
    );
    assert_eq!(opened.manifest.blobs.len(), 1);
    assert_eq!(
        opened.manifest.blobs[0].refs.as_deref(),
        Some(&["session-file:att-doc/f-ok".to_string()][..])
    );
    for missing_ref in [
        "session-file:att-doc/f-missing",
        "session-file:att-doc/f-r2",
        "session-file:att-nodoc/f-nodoc",
        "session-file:att-nodoc/f-nodoc-r2",
    ] {
        assert!(
            opened
                .manifest
                .gaps
                .iter()
                .any(|g| g.id == missing_ref && g.kind == "attachment"),
            "expected attachment gap for {missing_ref}: {:?}",
            opened.manifest.gaps
        );
    }
    assert!(
        opened
            .manifest
            .gaps
            .iter()
            .any(|g| g.id == "session-att-doc" && g.kind == "images")
    );
    assert!(
        opened
            .manifest
            .gaps
            .iter()
            .any(|g| g.id == "session-att-nodoc" && g.kind == "images")
    );
}

#[test]
fn pre_export_sync_gaps_offline_push_upload_pending_and_no_auto_dispatch() {
    use base64::Engine as _;
    use loro::LoroDoc;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct RecordingPushSink {
        synced: Mutex<Vec<DataPlaneRoom>>,
        pushed: Mutex<Vec<DataPlaneRoom>>,
        fail_sync_doc: Option<String>,
        fail_push_doc: Option<String>,
        active_sync: AtomicUsize,
        max_sync_concurrency: AtomicUsize,
    }

    impl DataPlanePushSink for RecordingPushSink {
        fn notify_room_updated(&self, _ws: &str, _room: DataPlaneRoom) {}
        fn push_session_presence(&self, _ws: &str, _sid: &str, _status: Option<Value>) {}

        fn sync_bundle_room_for_read_blocking(
            &self,
            _ws: &str,
            room: DataPlaneRoom,
            _timeout_ms: u64,
        ) -> PortResult<()> {
            let cur = self.active_sync.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_sync_concurrency.fetch_max(cur, Ordering::SeqCst);
            self.synced.lock().unwrap().push(room.clone());
            self.active_sync.fetch_sub(1, Ordering::SeqCst);
            if let DataPlaneRoom::Doc { doc_id } = &room
                && self.fail_sync_doc.as_deref() == Some(doc_id.as_str())
            {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "sync failed for test",
                ));
            }
            Ok(())
        }

        fn push_room_blocking(
            &self,
            _ws: &str,
            room: DataPlaneRoom,
            _timeout_ms: u64,
        ) -> PortResult<()> {
            self.pushed.lock().unwrap().push(room.clone());
            if let DataPlaneRoom::Doc { doc_id } = &room
                && self.fail_push_doc.as_deref() == Some(doc_id.as_str())
            {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "upload failed for test",
                ));
            }
            Ok(())
        }
    }

    let src_dir = tempfile::tempdir().unwrap();
    let dst_dir = tempfile::tempdir().unwrap();
    let ws_src = WorkspaceId("ws_src_pr1".to_string());
    let ws_dst = WorkspaceId("ws_dst_pr1".to_string());
    let src_hub = LoroEngineHub::open_dir(src_dir.path(), MachineId("m-src".into())).unwrap();
    let dst_hub = LoroEngineHub::open_dir(dst_dir.path(), MachineId("m-dst".into())).unwrap();
    let dp_src: &dyn DataPlaneSyncPort = src_hub.as_ref();

    // Seed two sessions: one ok with unhandled latestUserMsgId != lastHandledUserMsgId + queued mq entry,
    // and one whose pre-export sync fails.
    let s_ok = LoroDoc::new();
    let hist = s_ok.get_list("history");
    let turn = hist.push_container(loro::LoroMap::new()).unwrap();
    turn.insert("id", "u-unhandled").unwrap();
    turn.insert("role", "user").unwrap();
    turn.insert("status", "pending").unwrap();
    let mq = s_ok.get_movable_list("mq");
    let q = mq.insert_container(0, loro::LoroMap::new()).unwrap();
    q.insert("userTurnId", "q-1").unwrap();
    s_ok.commit();
    let s_ok_b64 = base64::engine::general_purpose::STANDARD
        .encode(s_ok.export(loro::ExportMode::Snapshot).unwrap());
    dp_src
        .import_room_delta(
            &ws_src,
            &DataPlaneRoom::Doc {
                doc_id: "session-ok".into(),
            },
            lody_ports::DataPlaneDelta::DocUpdate {
                data_base64: s_ok_b64.clone(),
            },
        )
        .unwrap();
    dp_src
        .import_room_delta(
            &ws_src,
            &DataPlaneRoom::Doc {
                doc_id: "session-bad-sync".into(),
            },
            lody_ports::DataPlaneDelta::DocUpdate {
                data_base64: s_ok_b64,
            },
        )
        .unwrap();
    dp_src
        .flock_put_batch(
            &ws_src,
            &DataPlaneRoom::Meta,
            &[
                (&["e", "session-ok"], &serde_json::json!(true)),
                (
                    &["m", "session-ok", "machineId"],
                    &serde_json::json!("m-src"),
                ),
                (
                    &["m", "session-ok", "latestUserMsgId"],
                    &serde_json::json!("u-unhandled"),
                ),
                (
                    &["m", "session-ok", "lastHandledUserMsgId"],
                    &serde_json::json!("u-old"),
                ),
                (&["e", "session-bad-sync"], &serde_json::json!(true)),
                (
                    &["m", "session-bad-sync", "machineId"],
                    &serde_json::json!("m-src"),
                ),
            ],
        )
        .unwrap();

    let sink = Arc::new(RecordingPushSink {
        synced: Mutex::new(Vec::new()),
        pushed: Mutex::new(Vec::new()),
        fail_sync_doc: Some("session-bad-sync".into()),
        fail_push_doc: Some("session-ok".into()),
        active_sync: AtomicUsize::new(0),
        max_sync_concurrency: AtomicUsize::new(0),
    });
    let sink_slot: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>> = Arc::new(RwLock::new(Some(
        Arc::clone(&sink) as Arc<dyn DataPlanePushSink>,
    )));

    let src_svc = LocalWorkspaceBundleService::new(
        "m-src".into(),
        Arc::new(VirtualClock::default()),
        Arc::clone(&sink_slot),
    );
    src_svc.attach_data_plane(Arc::clone(&src_hub) as Arc<dyn DataPlaneSyncPort>);
    src_svc.set_data_dir(src_dir.path().to_path_buf());

    // 1. Export with sync: Meta synced first, session-bad-sync becomes unreadable gap.
    let out_sync = src_dir.path().join("synced.lodybundle");
    let summary = src_svc
        .export_bundle_with_options(&ws_src, &out_sync, "owner-1", false)
        .unwrap();
    assert!(
        summary
            .gaps
            .iter()
            .any(|g| g.id == "session-bad-sync" && g.kind == "unreadable"),
        "sync failure must be recorded as unreadable gap: {:?}",
        summary.gaps
    );
    assert!(sink.max_sync_concurrency.load(Ordering::SeqCst) <= BUNDLE_SYNC_CONCURRENCY);
    {
        let synced = sink.synced.lock().unwrap();
        assert_eq!(synced.first(), Some(&DataPlaneRoom::Meta));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&out_sync).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "bundle file must be created 0600");
    }

    // 2. Offline export skips remote sync completely.
    sink.synced.lock().unwrap().clear();
    let out_offline = src_dir.path().join("offline.lodybundle");
    let offline_summary = src_svc
        .export_bundle_with_options(&ws_src, &out_offline, "owner-1", true)
        .unwrap();
    assert!(sink.synced.lock().unwrap().is_empty());
    assert_eq!(offline_summary.gaps.len(), 0);

    // 3. Import into ws_dst notifies push sink, reports failed upload in upload_pending,
    //    and fences unhandled message + queued item so no agent starts.
    let dst_svc = LocalWorkspaceBundleService::new(
        "m-dst".into(),
        Arc::new(VirtualClock::default()),
        Arc::clone(&sink_slot),
    );
    dst_svc.attach_data_plane(Arc::clone(&dst_hub) as Arc<dyn DataPlaneSyncPort>);
    dst_svc.set_data_dir(dst_dir.path().to_path_buf());
    let outcome = dst_svc
        .import_bundle_with_actor(&ws_dst, &out_sync, false, "owner-1")
        .unwrap();
    assert!(
        outcome.upload_pending.iter().any(|id| id == "session-ok"),
        "failed upload must appear in uploadPending: {:?}",
        outcome.upload_pending
    );
    assert!(
        sink.pushed
            .lock()
            .unwrap()
            .iter()
            .any(|r| matches!(r, DataPlaneRoom::Doc { doc_id } if doc_id == "session-ok"))
    );
    let fence = dst_hub
        .flock_get_value(
            &ws_dst,
            &DataPlaneRoom::Meta,
            &["m", "session-ok", "importFence"],
        )
        .unwrap()
        .expect("importFence must be written on cross-workspace import");
    assert_eq!(fence["workspaceId"], "ws_dst_pr1");
    assert!(
        fence["turnIds"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "u-unhandled")
    );
    assert!(
        fence["turnIds"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "q-1")
    );
    assert!(
        !fence["queueItemIds"].as_array().unwrap().is_empty(),
        "queueItemIds must fence the imported mq container id"
    );
    // Dispatch admission must skip the fenced unhandled turn and queued item.
    let meta_entry = dst_hub
        .read_session_meta_entry(&ws_dst, "ok")
        .unwrap()
        .unwrap();
    assert_eq!(meta_entry.machine_id, "m-src");
    assert!(
        !dst_hub
            .list_machine_sessions_needing_dispatch(&ws_dst, "m-dst")
            .unwrap()
            .iter()
            .any(|s| s.session_id == "ok"),
        "imported session must never dispatch on target machine"
    );
    assert!(
        dst_hub
            .read_pending_loro_session_turns(&ws_dst, "ok")
            .unwrap()
            .is_empty(),
        "imported unhandled turn and queued item must be fenced and never admitted"
    );

    // 4. Unknown security mode refuses before creating output file.
    struct UnknownModeDp(Arc<dyn DataPlaneSyncPort>);
    impl DataPlaneSyncPort for UnknownModeDp {
        fn export_room_delta(
            &self,
            ws: &WorkspaceId,
            room: &DataPlaneRoom,
            have: Option<&str>,
        ) -> PortResult<lody_ports::DataPlaneSyncResult> {
            self.0.export_room_delta(ws, room, have)
        }
        fn import_room_delta(
            &self,
            ws: &WorkspaceId,
            room: &DataPlaneRoom,
            delta: lody_ports::DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            self.0.import_room_delta(ws, room, delta)
        }
        fn workspace_bundle_security_mode(
            &self,
            _ws: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            Ok(WorkspaceSecurityMode::Unknown)
        }
    }
    let refused_path = src_dir.path().join("must-not-exist.lodybundle");
    let unknown_svc = LocalWorkspaceBundleService::new(
        "m-src".into(),
        Arc::new(VirtualClock::default()),
        Arc::new(RwLock::new(None)),
    );
    unknown_svc.attach_data_plane(Arc::new(UnknownModeDp(
        Arc::clone(&src_hub) as Arc<dyn DataPlaneSyncPort>
    )));
    let err = unknown_svc
        .export_bundle_with_options(&ws_src, &refused_path, "owner-1", true)
        .expect_err("unknown security mode must refuse export");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert!(!refused_path.exists(), "refused export must create no file");
}

#[test]
fn encrypted_workspace_role_check_uses_verified_ledger_and_fails_closed() {
    use crate::e2ee_gateway::{
        E2eeLedgerDeviceRecord, E2eeWorkspaceTrustPort, E2eeWorkspaceTrustState,
    };
    use async_trait::async_trait;
    use lody_core::e2ee::ledger_authority::LedgerAuthority;
    use lody_core::{MachineSharingReadHeadReply, MachineSharingScope, MachineSharingV4};
    use std::collections::HashMap;
    use zeroize::Zeroizing;

    struct FakeRoleTrust(HashMap<String, String>);
    #[async_trait]
    impl E2eeWorkspaceTrustPort for FakeRoleTrust {
        fn workspace_trust(
            &self,
            _ws: &WorkspaceId,
        ) -> PortResult<Option<E2eeWorkspaceTrustState>> {
            Ok(None)
        }
        fn resolve_device(
            &self,
            _ws: &WorkspaceId,
            _id: &[u8; 32],
        ) -> PortResult<Option<E2eeLedgerDeviceRecord>> {
            Ok(None)
        }
        fn verify_ledger_position(
            &self,
            _ws: &WorkspaceId,
            _pos: u64,
            _head: &[u8; 32],
        ) -> PortResult<bool> {
            Ok(false)
        }
        fn rpc_secret_seed_for_key(
            &self,
            _ws: &WorkspaceId,
            _kid: &str,
        ) -> PortResult<Option<Zeroizing<[u8; 32]>>> {
            Ok(None)
        }
        async fn read_machine_sharing_head(
            &self,
            _scope: &MachineSharingScope,
        ) -> PortResult<MachineSharingReadHeadReply> {
            Err(PortError::capability_unavailable("unused"))
        }
        async fn read_machine_sharing_version(
            &self,
            _scope: &MachineSharingScope,
            _rev: u64,
        ) -> PortResult<MachineSharingV4> {
            Err(PortError::capability_unavailable("unused"))
        }
        fn resolve_member_role(
            &self,
            _ws: &WorkspaceId,
            account_user_id: &str,
        ) -> PortResult<Option<String>> {
            Ok(self.0.get(account_user_id).cloned())
        }
        fn ledger_authority(&self) -> Option<Arc<LedgerAuthority>> {
            None
        }
        async fn read_latest_ledger(&self, _ws: &WorkspaceId) {}
    }

    let dir = TempDir::new().unwrap();
    let ws_plain = WorkspaceId("ws_plain_role".into());
    let ws_enc = WorkspaceId("ws_enc_role".into());
    let (hub, svc) = setup_service(dir.path(), "m-role");
    hub.configure_workspace_e2ee(&ws_enc, [0x11u8; 32], [0x22u8; 32], &[])
        .unwrap();

    // Plaintext delegates to catalog check (returns Ok(false)).
    assert!(
        !svc.verify_bundle_role(&ws_plain, "u-anyone", "export")
            .unwrap()
    );
    // Encrypted with no trust port fails closed.
    for op in ["export", "import"] {
        assert_eq!(
            svc.verify_bundle_role(&ws_enc, "u-owner", op)
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
    }

    let roles = HashMap::from([
        ("u-owner".to_string(), "owner".to_string()),
        ("u-admin".to_string(), "admin".to_string()),
        ("u-member".to_string(), "member".to_string()),
        ("u-guest".to_string(), "guest".to_string()),
    ]);
    svc.set_trust_port(Arc::new(FakeRoleTrust(roles)));

    for op in ["export", "import"] {
        assert!(svc.verify_bundle_role(&ws_enc, "u-owner", op).unwrap());
        assert!(svc.verify_bundle_role(&ws_enc, "u-admin", op).unwrap());
        assert_eq!(
            svc.verify_bundle_role(&ws_enc, "u-member", op)
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        assert_eq!(
            svc.verify_bundle_role(&ws_enc, "u-guest", op)
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        assert_eq!(
            svc.verify_bundle_role(&ws_enc, "u-unknown", op)
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
    }
}

#[test]
fn encrypted_export_requires_unlocked_keys_and_writes_plaintext_bundle() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use lody_ports::EpochKeyMaterial;

    let src_dir = TempDir::new().expect("src");
    let dst_dir = TempDir::new().expect("dst");
    let ws_enc = WorkspaceId("ws_enc_export".into());
    let ws_dst = WorkspaceId("ws_plain_dst".into());
    let (hub, svc) = setup_service(src_dir.path(), "m-enc-src");

    hub.configure_workspace_e2ee(&ws_enc, [7u8; 32], [9u8; 32], &[])
        .expect("configure e2ee");

    // 1. Locked (no epoch keys): refused before creating any output file.
    let locked_out = src_dir.path().join("locked.lodybundle");
    let err = svc
        .export_bundle_with_options(&ws_enc, &locked_out, "owner-1", true)
        .expect_err("locked encrypted workspace must refuse export");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert!(err.message().contains("locked"), "err: {}", err.message());
    assert!(!locked_out.exists(), "locked export must create no file");

    // 2. Key installed but receiving held: refused before creating any output file.
    hub.install_epoch_keys(
        &ws_enc,
        &[EpochKeyMaterial {
            epoch: 1,
            key_bytes: vec![0x42u8; 32],
        }],
    )
    .expect("install epoch key");
    hub.set_workspace_receive_hold(&ws_enc, true)
        .expect("hold receiving");
    let held_out = src_dir.path().join("held.lodybundle");
    let err = svc
        .export_bundle_with_options(&ws_enc, &held_out, "owner-1", true)
        .expect_err("receive-held encrypted workspace must refuse export");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert!(!held_out.exists(), "held export must create no file");

    // 3. Unlocked: seed decrypted room data, export succeeds with 0600 plaintext bundle.
    hub.set_workspace_receive_hold(&ws_enc, false)
        .expect("release receive hold");
    let doc = loro::LoroDoc::new();
    let history = doc.get_list("history");
    let turn = history.push_container(loro::LoroMap::new()).expect("turn");
    turn.insert("role", "user").expect("role");
    turn.insert("id", "u-enc-1").expect("id");
    turn.insert("text", "secret encrypted text").expect("text");
    doc.commit();
    hub.import_room_delta(
        &ws_enc,
        &DataPlaneRoom::Doc {
            doc_id: "session-enc1".into(),
        },
        DataPlaneDelta::DocUpdate {
            data_base64: STANDARD.encode(doc.export(loro::ExportMode::Snapshot).expect("snap")),
        },
    )
    .expect("seed session");
    let meta_ops: [(&[&str], &Value); 4] = [
        (&["e", "session-enc1"], &json!(true)),
        (&["m", "session-enc1", "id"], &json!("enc1")),
        (&["m", "session-enc1", "title"], &json!("Encrypted Chat")),
        (&["m", "session-enc1", "machineId"], &json!("m-enc-src")),
    ];
    hub.flock_put_batch(&ws_enc, &DataPlaneRoom::Meta, &meta_ops)
        .expect("seed meta");

    let ok_out = src_dir.path().join("unlocked.lodybundle");
    let summary = svc
        .export_bundle_with_options(&ws_enc, &ok_out, "owner-1", true)
        .expect("unlocked encrypted export must succeed");
    assert_eq!(summary.rooms, 2);
    assert!(summary.gaps.is_empty(), "gaps: {:?}", summary.gaps);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&ok_out).expect("stat").permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "exported bundle must be 0600");
    }

    // Plaintext target imports the bundle cleanly and reads the decrypted text.
    let (dst_hub, dst_svc) = setup_service(dst_dir.path(), "m-plain-dst");
    let outcome = dst_svc
        .import_bundle_with_actor(&ws_dst, &ok_out, false, "owner-1")
        .expect("import unlocked encrypted bundle into plaintext workspace");
    assert!(outcome.result.expect("result").imported >= 2);
    assert_eq!(
        dst_hub.workspace_security_mode(&ws_dst),
        WorkspaceSecurityMode::Plaintext,
        "importing an encrypted workspace bundle must never flip target securityMode"
    );
    let title = dst_hub
        .flock_get_value(
            &ws_dst,
            &DataPlaneRoom::Meta,
            &["m", "session-enc1", "title"],
        )
        .expect("read title");
    assert_eq!(title, Some(json!("Encrypted Chat")));
    let entries = dst_hub
        .read_loro_session_history_entries(&ws_dst, "enc1")
        .expect("read history");
    assert!(
        entries
            .iter()
            .any(|e| { e["id"] == "u-enc-1" && e["text"] == "secret encrypted text" }),
        "decrypted text missing: {entries:?}"
    );
}

#[test]
fn encrypted_import_gates_locks_reruns_idempotently_and_fences_dispatch() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use lody_ports::EpochKeyMaterial;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicBool, Ordering};

    let src_dir = TempDir::new().expect("src");
    let dst_dir = TempDir::new().expect("dst");
    let ws_src = WorkspaceId("ws_src_enc_imp".into());
    let ws_dst = WorkspaceId("ws_dst_enc_imp".into());
    let (src_hub, src_svc) = setup_service(src_dir.path(), "m-src");

    // Configure source as an encrypted workspace with a DIFFERENT genesis hash to verify target keeps its own.
    src_hub
        .configure_workspace_e2ee(&ws_src, [0xAAu8; 32], [0x11u8; 32], &[])
        .expect("configure src e2ee");
    src_hub
        .install_epoch_keys(
            &ws_src,
            &[EpochKeyMaterial {
                epoch: 1,
                key_bytes: vec![0x33u8; 32],
            }],
        )
        .expect("install src epoch");
    src_hub
        .set_workspace_receive_hold(&ws_src, false)
        .expect("release src recv hold");

    let doc = loro::LoroDoc::new();
    let history = doc.get_list("history");
    let turn = history.push_container(loro::LoroMap::new()).expect("turn");
    turn.insert("role", "user").expect("role");
    turn.insert("id", "u-imp-1").expect("id");
    turn.insert("status", "pending").expect("status");
    turn.insert("text", "secret encrypted import")
        .expect("text");
    let mq = doc.get_movable_list("mq");
    let draft = mq.push_container(loro::LoroMap::new()).expect("mq");
    draft.insert("userTurnId", "q-imp-1").expect("turn id");
    draft.insert("userId", "owner-1").expect("userId");
    draft.insert("task", "queued imported").expect("task");
    draft.insert("paused", false).expect("paused");
    doc.commit();
    src_hub
        .import_room_delta(
            &ws_src,
            &DataPlaneRoom::Doc {
                doc_id: "session-imp1".into(),
            },
            DataPlaneDelta::DocUpdate {
                data_base64: STANDARD.encode(doc.export(loro::ExportMode::Snapshot).expect("snap")),
            },
        )
        .expect("seed src doc");
    let src_wf = format!("{}:wf:workspace", ws_src.0);
    src_hub
        .flock_put_batch(
            &ws_src,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: src_wf.clone(),
            },
            &[(
                &["agentRole", "role-imp"],
                &json!({ "id": "role-imp", "name": "Imported Role", "ownerUserId": "owner-1" }),
            )],
        )
        .expect("seed src wf");
    let meta_ops: [(&[&str], &Value); 6] = [
        (&["e", "session-imp1"], &json!(true)),
        (&["m", "session-imp1", "id"], &json!("imp1")),
        (&["m", "session-imp1", "title"], &json!("Imported Chat")),
        (&["m", "session-imp1", "machineId"], &json!("m-src")),
        (&["m", "session-imp1", "latestUserMsgId"], &json!("u-imp-1")),
        (&["ef", &src_wf], &json!(true)),
    ];
    src_hub
        .flock_put_batch(&ws_src, &DataPlaneRoom::Meta, &meta_ops)
        .expect("seed src meta");
    let bundle_path = src_dir.path().join("src-enc.lodybundle");
    src_svc
        .export_bundle_with_options(&ws_src, &bundle_path, "owner-1", true)
        .expect("export src bundle");

    // Configure target encrypted workspace with its own genesis hash.
    let (dst_hub, dst_svc) = setup_service(dst_dir.path(), "m-dst");
    let target_genesis = [0xBBu8; 32];
    let target_genesis_hex = hex::encode(target_genesis);
    dst_hub
        .configure_workspace_e2ee(&ws_dst, target_genesis, [0x22u8; 32], &[])
        .expect("configure dst e2ee");

    // 1. Locked (no epoch keys): refused with zero rooms written.
    let err = dst_svc
        .import_bundle_with_actor(&ws_dst, &bundle_path, false, "owner-1")
        .expect_err("locked encrypted import must fail");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert!(
        dst_hub
            .flock_get_value(&ws_dst, &DataPlaneRoom::Meta, &["e", "session-imp1"])
            .expect("meta")
            .is_none()
    );

    // 2. Read-only unlocked (epoch key installed, active_write_epoch = None): refused.
    dst_hub
        .install_epoch_keys(
            &ws_dst,
            &[EpochKeyMaterial {
                epoch: 1,
                key_bytes: vec![0x44u8; 32],
            }],
        )
        .expect("install dst epoch");
    dst_hub
        .set_workspace_receive_hold(&ws_dst, false)
        .expect("release dst recv");
    dst_hub
        .set_workspace_sealing_state(&ws_dst, None, false)
        .expect("clear active write epoch");
    let err = dst_svc
        .import_bundle_with_actor(&ws_dst, &bundle_path, false, "owner-1")
        .expect_err("missing active_write_epoch must fail import");
    assert_eq!(err.kind, PortErrorKind::Forbidden);

    // 3. sealing_held = true: refused.
    dst_hub
        .set_workspace_sealing_state(&ws_dst, Some(1), true)
        .expect("hold sealing");
    let err = dst_svc
        .import_bundle_with_actor(&ws_dst, &bundle_path, false, "owner-1")
        .expect_err("sealing_held must fail import");
    assert_eq!(err.kind, PortErrorKind::Forbidden);

    // 4. receiving_held = true: refused.
    dst_hub
        .set_workspace_sealing_state(&ws_dst, Some(1), false)
        .expect("release sealing");
    dst_hub
        .set_workspace_receive_hold(&ws_dst, true)
        .expect("hold receiving");
    let err = dst_svc
        .import_bundle_with_actor(&ws_dst, &bundle_path, false, "owner-1")
        .expect_err("receiving_held must fail import");
    assert_eq!(err.kind, PortErrorKind::Forbidden);

    // 5. Unlocked & writable: fail halfway once, then rerun idempotently.
    dst_hub
        .set_workspace_receive_hold(&ws_dst, false)
        .expect("release receiving");
    struct FailOnceRoomDp {
        inner: Arc<LoroEngineHub>,
        fail_next_flock: AtomicBool,
    }
    impl DataPlaneSyncPort for FailOnceRoomDp {
        fn export_room_delta(
            &self,
            ws: &WorkspaceId,
            room: &DataPlaneRoom,
            have: Option<&str>,
        ) -> PortResult<lody_ports::DataPlaneSyncResult> {
            self.inner.export_room_delta(ws, room, have)
        }
        fn import_room_delta(
            &self,
            ws: &WorkspaceId,
            room: &DataPlaneRoom,
            delta: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            self.inner.import_room_delta(ws, room, delta)
        }
        fn workspace_bundle_security_mode(
            &self,
            ws: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            self.inner.workspace_bundle_security_mode(ws)
        }
        fn check_workspace_bundle_import_ready(&self, ws: &WorkspaceId) -> PortResult<()> {
            self.inner.check_workspace_bundle_import_ready(ws)
        }
        fn plan_workspace_bundle_import(
            &self,
            ws: &WorkspaceId,
            req: &lody_ports::WorkspaceBundleImportPlanRequest,
        ) -> PortResult<lody_ports::WorkspaceBundleImportPlanResult> {
            self.inner.plan_workspace_bundle_import(ws, req)
        }
        fn apply_workspace_bundle_room(
            &self,
            ws: &WorkspaceId,
            req: &WorkspaceBundleApplyRoomRequest<'_>,
        ) -> PortResult<()> {
            if req.model == WorkspaceBundleRoomModel::Flock
                && self.fail_next_flock.swap(false, Ordering::SeqCst)
            {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "injected mid-import failure",
                ));
            }
            self.inner.apply_workspace_bundle_room(ws, req)
        }
        fn write_workspace_bundle_receipt(
            &self,
            ws: &WorkspaceId,
            src: &str,
            digest: &str,
            actor: &str,
            at: &str,
        ) -> PortResult<()> {
            self.inner
                .write_workspace_bundle_receipt(ws, src, digest, actor, at)
        }
    }
    struct RecordingPushSink(Mutex<Vec<DataPlaneRoom>>);
    impl DataPlanePushSink for RecordingPushSink {
        fn notify_room_updated(&self, _ws: &str, room: DataPlaneRoom) {
            self.0.lock().expect("lock").push(room);
        }
        fn push_session_presence(&self, _ws: &str, _sid: &str, _status: Option<Value>) {}
    }
    let sink = Arc::new(RecordingPushSink(Mutex::new(Vec::new())));
    dst_hub.set_push_sink(Arc::clone(&sink) as Arc<dyn DataPlanePushSink>);
    let retry_svc = LocalWorkspaceBundleService::new(
        "m-dst".into(),
        Arc::new(VirtualClock::default()),
        Arc::new(RwLock::new(Some(
            Arc::clone(&sink) as Arc<dyn DataPlanePushSink>
        ))),
    );
    retry_svc.attach_data_plane(Arc::new(FailOnceRoomDp {
        inner: Arc::clone(&dst_hub),
        fail_next_flock: AtomicBool::new(true),
    }));
    retry_svc.set_data_dir(dst_dir.path().to_path_buf());

    let first_err = retry_svc
        .import_bundle_with_actor(&ws_dst, &bundle_path, false, "owner-1")
        .expect_err("first import must fail halfway");
    assert_eq!(first_err.kind, PortErrorKind::Unavailable);

    // Rerun completes cleanly and reaches the exact same final state.
    let outcome = retry_svc
        .import_bundle_with_actor(&ws_dst, &bundle_path, false, "owner-1")
        .expect("retry import must succeed");
    assert!(outcome.result.expect("result").imported >= 2);
    let pushed = sink.0.lock().expect("lock");
    assert!(pushed.iter().any(|r| matches!(r, DataPlaneRoom::Meta)));
    assert!(
        pushed
            .iter()
            .any(|r| matches!(r, DataPlaneRoom::Doc { doc_id } if doc_id == "session-imp1"))
    );
    assert_eq!(
        dst_hub.workspace_security_mode(&ws_dst),
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: target_genesis_hex,
        },
        "encrypted target must retain its own genesis hash"
    );
    assert!(
        dst_hub
            .read_pending_loro_session_turns(&ws_dst, "imp1")
            .expect("pending")
            .is_empty(),
        "imported session must be fenced and never auto-dispatch"
    );
}
