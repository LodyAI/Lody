#[cfg(test)]
mod cases {
    use super::super::LocalWorkspaceBundleService;
    use super::super::manifest::{BundleSource, BundleWriter};
    use super::super::tests::setup_service;
    use crate::roost_history::RoostHistoryService;
    use flock::{Flock, FormatConfig};
    use lody_ports::{
        DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, DataPlaneSyncResult, PortError,
        PortErrorKind, PortResult, SessionHistoryRpcPort, SessionId, VirtualClock,
        WorkspaceBundleApplyRoomRequest, WorkspaceBundleEngineExport, WorkspaceBundleGap,
        WorkspaceBundleImportPlanRequest, WorkspaceBundleImportPlanResult, WorkspaceBundlePort,
        WorkspaceBundleRoomModel, WorkspaceId, WorkspaceSecurityMode,
    };
    use loro::{ExportMode, LoroDoc, LoroMap};
    use serde_json::{Value, json};
    use std::fs;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tempfile::TempDir;

    struct FailOnceRoostDp {
        inner: Arc<dyn DataPlaneSyncPort>,
        target_roost_room_id: String,
        fail_next: AtomicBool,
    }

    impl DataPlaneSyncPort for FailOnceRoostDp {
        fn export_room_delta(
            &self,
            workspace_id: &WorkspaceId,
            room: &DataPlaneRoom,
            have_version: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            self.inner
                .export_room_delta(workspace_id, room, have_version)
        }

        fn import_room_delta(
            &self,
            workspace_id: &WorkspaceId,
            room: &DataPlaneRoom,
            payload: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            self.inner.import_room_delta(workspace_id, room, payload)
        }

        fn workspace_bundle_security_mode(
            &self,
            workspace_id: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            self.inner.workspace_bundle_security_mode(workspace_id)
        }

        fn export_workspace_bundle_rooms(
            &self,
            workspace_id: &WorkspaceId,
        ) -> PortResult<WorkspaceBundleEngineExport> {
            self.inner.export_workspace_bundle_rooms(workspace_id)
        }

        fn plan_workspace_bundle_import(
            &self,
            workspace_id: &WorkspaceId,
            request: &WorkspaceBundleImportPlanRequest,
        ) -> PortResult<WorkspaceBundleImportPlanResult> {
            self.inner
                .plan_workspace_bundle_import(workspace_id, request)
        }

        fn apply_workspace_bundle_room(
            &self,
            workspace_id: &WorkspaceId,
            request: &WorkspaceBundleApplyRoomRequest<'_>,
        ) -> PortResult<()> {
            if request.model == WorkspaceBundleRoomModel::Roost
                && request.source_room_id == self.target_roost_room_id
                && self.fail_next.swap(false, Ordering::SeqCst)
            {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "injected roost apply failure after meta write",
                ));
            }
            self.inner
                .apply_workspace_bundle_room(workspace_id, request)
        }

        fn write_workspace_bundle_receipt(
            &self,
            workspace_id: &WorkspaceId,
            source_workspace_id: &str,
            digest: &str,
            actor_user_id: &str,
            imported_at: &str,
        ) -> PortResult<()> {
            self.inner.write_workspace_bundle_receipt(
                workspace_id,
                source_workspace_id,
                digest,
                actor_user_id,
                imported_at,
            )
        }
    }

    fn build_meta_bytes(entries: &[(&[&str], Value)], deleted: &[&[&str]]) -> Vec<u8> {
        let mut meta = Flock::create(FormatConfig::v1(), "ts-meta-peer").expect("flock");
        for (idx, (key, val)) in entries.iter().enumerate() {
            let key_vals = key
                .iter()
                .map(|s| Value::String((*s).to_string()))
                .collect();
            meta.put(key_vals, val.clone(), Some(1_000 + idx as i64))
                .expect("put meta");
        }
        for (idx, key) in deleted.iter().enumerate() {
            let key_vals: Vec<Value> = key
                .iter()
                .map(|s| Value::String((*s).to_string()))
                .collect();
            meta.put(key_vals.clone(), json!(true), Some(500 + idx as i64))
                .expect("seed before delete");
            meta.delete(key_vals, Some(2_000 + idx as i64))
                .expect("delete meta");
        }
        meta.export_file_bytes().expect("export meta")
    }

    #[test]
    fn ts_roost_bundle_imports_multipage_roles_attachments_gaps_and_idempotency() {
        let dst_dir = TempDir::new().expect("dst");
        let out_dir = TempDir::new().expect("out");
        let (dst_hub, dst_svc) = setup_service(dst_dir.path(), "m-dst");
        let ws_src = "ws_ts";
        let ws_dst = WorkspaceId("ws_rust".to_string());
        let dp: &dyn DataPlaneSyncPort = dst_hub.as_ref();

        // Pre-seed target workspace:
        // - existing agentRole owned by other-user (so bundle's unauthorized catalog edit skips wf:workspace cleanly)
        // - deleted session-deleted-target with newer HLC so bundle cannot resurrect it
        // - existing file blob at a different path to verify non-overwrite for existing files
        let wf_dst = DataPlaneRoom::FlockDoc {
            flock_doc_id: "ws_rust:wf:workspace".to_string(),
        };
        let mut dst_wf = Flock::create(FormatConfig::v1(), "dst-wf").expect("wf");
        dst_wf
            .put(
                vec![
                    Value::String("agentRole".into()),
                    Value::String("role-1".into()),
                ],
                json!({"name": "Original Role", "ownerUserId": "other-user"}),
                Some(1_000),
            )
            .expect("put role");
        dp.flock_put_batch(
            &ws_dst,
            &DataPlaneRoom::Meta,
            &[(&["ef", "ws_rust:wf:workspace"], &json!(true))],
        )
        .expect("ef dst wf");
        dp.import_room_delta(
            &ws_dst,
            &wf_dst,
            DataPlaneDelta::FlockJson {
                bundle: serde_json::to_value(dst_wf.export_json(None, None, None)).expect("json"),
            },
        )
        .expect("seed dst wf");

        let mut dst_del = Flock::create(FormatConfig::v1(), "dst-del").expect("del");
        dst_del
            .put(
                vec![
                    Value::String("e".into()),
                    Value::String("session-del".into()),
                ],
                json!(false),
                Some(9_999_999_999_999),
            )
            .expect("put deleted");
        dp.import_room_delta(
            &ws_dst,
            &DataPlaneRoom::Meta,
            DataPlaneDelta::FlockJson {
                bundle: serde_json::to_value(dst_del.export_json(None, None, None)).expect("json"),
            },
        )
        .expect("seed deleted session");

        // Pre-existing attachment file must never be overwritten on restore.
        let existing_blob_path = dst_dir
            .path()
            .join("session-files")
            .join("ws_rust")
            .join("roost-multi")
            .join("att-keep");
        fs::create_dir_all(existing_blob_path.parent().expect("parent")).expect("mkdir");
        fs::write(&existing_blob_path, b"keep-existing-bytes").expect("write existing");

        // Build a TS-contract bundle with:
        // - session-roost-multi (session/v1 shell + roost:session-roost-multi with 265 turns, edits, 3 roles, agentRole)
        // - roost:session-roost-only (roost-turns/v1 without session/v1, plus a session-file blob)
        // - roost:session-del (deleted in target -> deleted-in-target)
        // - ws_ts:wf:workspace with unauthorized agentRole change -> skipped unauthorized
        // - manifest gaps preserved
        let meta_bytes = build_meta_bytes(
            &[
                (&["e", "session-roost-multi"], json!(true)),
                (
                    &["m", "session-roost-multi", "title"],
                    json!("TS Multipage Roost"),
                ),
                (
                    &["m", "session-roost-multi", "historyBackend"],
                    json!("roost"),
                ),
                (
                    &["m", "session-roost-multi", "latestUserMsgId"],
                    json!("turn-0264"),
                ),
                (&["e", "session-roost-only"], json!(true)),
                (&["m", "session-roost-only", "title"], json!("Roost Only")),
                (
                    &["m", "session-roost-only", "historyBackend"],
                    json!("roost"),
                ),
                (&["e", "session-del"], json!(true)),
                (&["m", "session-del", "historyBackend"], json!("roost")),
                (&["ef", "ws_ts:wf:workspace"], json!(true)),
            ],
            &[],
        );

        let session_doc = LoroDoc::new();
        session_doc
            .get_map("session")
            .insert("id", "roost-multi")
            .expect("session id");
        let queued = session_doc
            .get_movable_list("mq")
            .insert_container(0, LoroMap::new())
            .expect("mq");
        queued
            .insert("userTurnId", "q-pending")
            .expect("userTurnId");
        queued.insert("task", "queued follow-up").expect("task");
        session_doc.commit();
        let session_doc_bytes = session_doc
            .export(ExportMode::Snapshot)
            .expect("export session doc");

        let mut turns = Vec::with_capacity(265);
        for i in 0..265usize {
            if i == 2 {
                turns.push(json!({
                "id": "turn-0002",
                "role": "system",
                "userTurnId": "turn-0000",
                "timestamp": "2026-11-19T00:00:02.000Z",
                "items": [{ "type": "system_notice", "name": "task_proposal", "meta": { "proposalId": "prop-1" } }]
            }));
            } else if i % 2 == 0 {
                let role_val = if i == 0 { json!("role-1") } else { Value::Null };
                turns.push(json!({
                    "id": format!("turn-{i:04}"),
                    "role": "user",
                    "timestamp": "2026-11-19T00:00:00.000Z",
                    "status": if i == 264 { "pending" } else { "handled" },
                    "userId": "ts-user",
                    "items": [{ "type": "text", "text": format!("prompt {i}") }],
                    "inputConfig": {
                        "prompt": format!("prompt {i}"),
                        "agentRoleId": role_val,
                        "agentRoleRevision": 3,
                        "agentRoleSnapshot": { "name": "Reviewer" }
                    }
                }));
            } else {
                turns.push(json!({
                "id": format!("turn-{i:04}"),
                "role": "assistant",
                "userTurnId": format!("turn-{:04}", i - 1),
                "timestamp": "2026-11-19T00:00:01.000Z",
                "finished": true,
                "items": [
                    { "type": "thought", "text": format!("thought {i}") },
                    { "type": "text", "text": if i == 5 { "edited answer 5".to_string() } else { format!("answer {i}") } }
                ]
            }));
            }
        }
        let multi_roost_bytes = serde_json::to_vec(&turns).expect("roost turns json");
        let only_roost_bytes = serde_json::to_vec(&json!([
            {
                "id": "u-only-1",
                "role": "user",
                "timestamp": "2026-11-19T00:00:00.000Z",
                "status": "handled",
                "items": [
                    { "type": "text", "text": "with attachment" },
                    { "type": "file", "transport": "local", "fileId": "att-only" }
                ]
            }
        ]))
        .expect("only roost json");
        let del_roost_bytes =
            br#"[{"id":"u-del","role":"user","timestamp":"2026-11-19T00:00:00.000Z"}]"#;

        let mut src_wf = Flock::create(FormatConfig::v1(), "src-wf").expect("wf");
        src_wf
            .put(
                vec![
                    Value::String("agentRole".into()),
                    Value::String("role-1".into()),
                ],
                json!({"name": "Hijacked Role", "ownerUserId": "other-user"}),
                Some(5_000),
            )
            .expect("put hijacked role");
        let wf_bytes = src_wf.export_file_bytes().expect("wf bytes");

        let blob_keep = b"bundle-keep-bytes";
        let blob_only = b"roost-only-attachment-bytes";
        let blob_del = b"deleted-session-attachment-must-not-restore";

        let bundle_path = out_dir.path().join("ts-roost-full.lodybundle");
        {
            let mut w = BundleWriter::create(&bundle_path).expect("writer");
            w.add_gap(WorkspaceBundleGap {
                id: "session-missing-in-src".to_string(),
                kind: "roost".to_string(),
                reason: "Roost stream missing on source".to_string(),
            });
            w.add_room(
                "meta",
                WorkspaceBundleRoomModel::Meta,
                "meta/v1",
                "flock-file/v1",
                &meta_bytes,
            )
            .expect("meta");
            w.add_room(
                "session-roost-multi",
                WorkspaceBundleRoomModel::Loro,
                "session/v1",
                "loro-snapshot/v1",
                &session_doc_bytes,
            )
            .expect("session-roost-multi");
            w.add_room(
                "roost:session-roost-multi",
                WorkspaceBundleRoomModel::Roost,
                "roost-turns/v1",
                "json/v1",
                &multi_roost_bytes,
            )
            .expect("roost-multi");
            w.add_room(
                "roost:session-roost-only",
                WorkspaceBundleRoomModel::Roost,
                "roost-turns/v1",
                "json/v1",
                &only_roost_bytes,
            )
            .expect("roost-only");
            w.add_room(
                "roost:session-del",
                WorkspaceBundleRoomModel::Roost,
                "roost-turns/v1",
                "json/v1",
                del_roost_bytes,
            )
            .expect("roost-del");
            w.add_room(
                "ws_ts:wf:workspace",
                WorkspaceBundleRoomModel::Flock,
                "workspace-catalog/v1",
                "flock-file/v1",
                &wf_bytes,
            )
            .expect("wf");
            w.add_blob(
                "session-file",
                Some("keep.txt".to_string()),
                Some("text/plain".to_string()),
                vec!["session-file:roost-multi/att-keep".to_string()],
                blob_keep,
            )
            .expect("blob keep");
            w.add_blob(
                "session-file",
                Some("only.txt".to_string()),
                Some("text/plain".to_string()),
                vec!["session-file:roost-only/att-only".to_string()],
                blob_only,
            )
            .expect("blob only");
            w.add_blob(
                "session-file",
                Some("del.txt".to_string()),
                Some("text/plain".to_string()),
                vec!["session-file:del/att-del".to_string()],
                blob_del,
            )
            .expect("blob del");
            w.finish(BundleSource {
                workspace_id: ws_src.to_string(),
                exporter_user_id: "ts-owner".to_string(),
                exporter_machine_id: "ts-machine".to_string(),
                lody_version: "0.118.0".to_string(),
                started_at: "2026-11-19T00:00:00.000Z".to_string(),
                finished_at: "2026-11-19T00:00:05.000Z".to_string(),
            })
            .expect("finish");
        }

        // Preflight without data_dir must refuse restorable blobs for roost-only session too.
        let no_dir_svc = LocalWorkspaceBundleService::new(
            "m-nodir".to_string(),
            Arc::new(VirtualClock::default()),
            Arc::new(parking_lot::RwLock::new(None)),
        );
        no_dir_svc.attach_data_plane(Arc::clone(&dst_hub) as Arc<dyn DataPlaneSyncPort>);
        let nodir_err = no_dir_svc
            .import_bundle_with_actor(&ws_dst, &bundle_path, true, "local-oss")
            .expect_err("dryRun without data_dir must refuse restorable blobs");
        assert_eq!(nodir_err.kind, PortErrorKind::Unavailable);

        // Dry run succeeds, preserves gaps, resolves labels, and leaves target untouched.
        let dry = dst_svc
            .import_bundle_with_actor(&ws_dst, &bundle_path, true, "local-oss")
            .expect("dryRun");
        assert!(dry.result.is_none());
        assert!(
            dry.plan
                .gaps
                .iter()
                .any(|g| g.id == "session-missing-in-src" && g.kind == "roost")
        );
        assert_eq!(
            dry.plan
                .rooms
                .iter()
                .find(|r| r.id == "roost:session-roost-multi")
                .expect("roost multi plan")
                .label
                .as_deref(),
            Some("TS Multipage Roost")
        );
        assert_eq!(
            dry.plan
                .rooms
                .iter()
                .find(|r| r.id == "roost:session-del")
                .expect("roost del plan")
                .reason
                .as_deref(),
            Some("deleted-in-target")
        );
        assert_eq!(
            dry.plan
                .rooms
                .iter()
                .find(|r| r.id == "ws_ts:wf:workspace")
                .expect("wf plan")
                .reason
                .as_deref(),
            Some("unauthorized")
        );
        assert!(
            dp.read_session_meta_entry(&ws_dst, "roost-multi")
                .expect("read meta")
                .is_none()
        );

        // Real import applies turns, switches backend to loro, sets cross-workspace fence, restores allowed blobs.
        let outcome = dst_svc
            .import_bundle_with_actor(&ws_dst, &bundle_path, false, "local-oss")
            .expect("real import");
        let counts = outcome.result.expect("counts");
        assert_eq!(counts.imported, 4); // session-roost-multi, meta, roost:session-roost-multi, roost:session-roost-only
        assert_eq!(counts.skipped, 2); // roost:session-del, ws_ts:wf:workspace

        // Verify 265 turns via RoostHistoryService (reading Loro backend) and data plane.
        let history_rpc = RoostHistoryService::new();
        history_rpc.attach_data_plane(Arc::clone(&dst_hub) as Arc<dyn DataPlaneSyncPort>);
        let count_res = history_rpc
            .read_history(
                &ws_dst,
                &SessionId("roost-multi".to_string()),
                &json!({ "kind": "count" }),
            )
            .expect("count history");
        assert_eq!(count_res.result, json!(265));
        let page_res = history_rpc
            .read_history(
                &ws_dst,
                &SessionId("roost-multi".to_string()),
                &json!({ "kind": "readRange", "from": 0, "to": 265 }),
            )
            .expect("readRange");
        let read_turns = page_res.result.as_array().expect("turns array");
        assert_eq!(read_turns.len(), 265);
        for idx in [0usize, 2, 4, 5, 264] {
            assert_eq!(read_turns[idx]["state"], json!("ready"));
        }
        assert_eq!(read_turns[0]["turn"]["id"], "turn-0000");
        assert_eq!(
            read_turns[0]["turn"]["inputConfig"]["agentRoleId"],
            "role-1"
        );
        assert_eq!(read_turns[2]["turn"]["role"], "system");
        assert_eq!(read_turns[2]["turn"]["id"], "turn-0002");
        assert_eq!(
            read_turns[4]["turn"]["inputConfig"]["agentRoleId"],
            Value::Null
        );
        assert_eq!(read_turns[5]["turn"]["items"][1]["text"], "edited answer 5");
        assert_eq!(read_turns[264]["turn"]["id"], "turn-0264");

        // Verify pending turn admission respects importFence (pending turn-0264 and mq q-pending must NOT dispatch).
        let pending = dp
            .read_pending_loro_session_turns(&ws_dst, "roost-multi")
            .expect("pending turns");
        assert!(
            pending.is_empty(),
            "imported Roost turns must be fenced in target workspace"
        );

        // Verify Roost-only session converted to Loro and restored its attachment blob.
        let only_meta = dp
            .read_session_meta_entry(&ws_dst, "roost-only")
            .expect("only meta")
            .expect("present");
        assert_eq!(only_meta.history_backend.as_deref(), Some("loro"));
        assert_eq!(
            dp.read_loro_session_history_entries(&ws_dst, "roost-only")
                .expect("only history")
                .len(),
            1
        );
        let restored_only_blob = dst_dir
            .path()
            .join("session-files")
            .join("ws_rust")
            .join("roost-only")
            .join("att-only");
        assert_eq!(
            fs::read(&restored_only_blob).expect("read only blob"),
            blob_only
        );

        // Existing file must NOT be overwritten; deleted session blob must NOT be restored.
        assert_eq!(
            fs::read(&existing_blob_path).expect("read kept blob"),
            b"keep-existing-bytes"
        );
        assert!(
            !dst_dir
                .path()
                .join("session-files")
                .join("ws_rust")
                .join("del")
                .join("att-del")
                .exists()
        );

        // Deleted session must not be resurrected; unauthorized agentRole must remain Original Role.
        assert!(
            dp.read_session_meta_entry(&ws_dst, "del")
                .expect("del meta")
                .is_none()
        );
        assert_eq!(
            dp.flock_get_value(&ws_dst, &DataPlaneRoom::Meta, &["e", "session-del"])
                .expect("del tombstone"),
            Some(json!(false))
        );
        assert_eq!(
            dp.flock_get_value(&ws_dst, &wf_dst, &["agentRole", "role-1"])
                .expect("role")
                .and_then(|v| v.get("name").cloned()),
            Some(json!("Original Role"))
        );

        // Re-importing the exact same bundle is idempotent: dryRun shows roost-exists, real import changes nothing.
        let dry_again = dst_svc
            .import_bundle_with_actor(&ws_dst, &bundle_path, true, "local-oss")
            .expect("reimport dryRun");
        for roost_id in ["roost:session-roost-multi", "roost:session-roost-only"] {
            let plan_room = dry_again
                .plan
                .rooms
                .iter()
                .find(|r| r.id == roost_id)
                .expect("roost room");
            assert_eq!(plan_room.action, "skip");
            assert_eq!(plan_room.reason.as_deref(), Some("roost-exists"));
        }
        let reimport = dst_svc
            .import_bundle_with_actor(&ws_dst, &bundle_path, false, "local-oss")
            .expect("reimport");
        let re_counts = reimport.result.expect("counts");
        assert_eq!(re_counts.imported, 0);
        assert_eq!(
            dp.read_loro_session_history_entries(&ws_dst, "roost-multi")
                .expect("re-read history")
                .len(),
            265
        );
    }

    #[test]
    fn malformed_roost_in_multi_room_bundle_aborts_before_any_mutation() {
        let dst_dir = TempDir::new().expect("dst");
        let out_dir = TempDir::new().expect("out");
        let (dst_hub, dst_svc) = setup_service(dst_dir.path(), "m-dst");
        let ws = WorkspaceId("ws_abort".to_string());
        let dp: &dyn DataPlaneSyncPort = dst_hub.as_ref();

        // Seed an existing session in target that must remain intact on rejection.
        dp.flock_put_batch(
            &ws,
            &DataPlaneRoom::Meta,
            &[
                (&["e", "session-existing"], &json!(true)),
                (&["m", "session-existing", "title"], &json!("Existing")),
                (&["m", "session-existing", "historyBackend"], &json!("loro")),
            ],
        )
        .expect("seed existing");

        let meta_bytes = build_meta_bytes(
            &[
                (&["e", "session-good"], json!(true)),
                (&["m", "session-good", "title"], json!("Good")),
                (&["e", "session-bad-roost"], json!(true)),
                (
                    &["m", "session-bad-roost", "historyBackend"],
                    json!("roost"),
                ),
            ],
            &[],
        );
        let good_doc = LoroDoc::new();
        good_doc
            .get_map("session")
            .insert("id", "good")
            .expect("id");
        good_doc.commit();
        let good_bytes = good_doc.export(ExportMode::Snapshot).expect("snapshot");

        let bad_bundle_path = out_dir.path().join("multi-bad-roost.lodybundle");
        {
            let mut w = BundleWriter::create(&bad_bundle_path).expect("writer");
            w.add_room(
                "meta",
                WorkspaceBundleRoomModel::Meta,
                "meta/v1",
                "flock-file/v1",
                &meta_bytes,
            )
            .expect("meta");
            w.add_room(
                "session-good",
                WorkspaceBundleRoomModel::Loro,
                "session/v1",
                "loro-snapshot/v1",
                &good_bytes,
            )
            .expect("good");
            w.add_room(
                "roost:session-bad-roost",
                WorkspaceBundleRoomModel::Roost,
                "roost-turns/v1",
                "json/v1",
                br#"[{"id":"u1","role":"user","items":[{"type":"text","text":"no timestamp"}]}]"#,
            )
            .expect("bad roost");
            w.finish(BundleSource {
                workspace_id: "ws_abort".to_string(),
                exporter_user_id: "local-oss".to_string(),
                exporter_machine_id: "m-src".to_string(),
                lody_version: "0.118.0".to_string(),
                started_at: "2026-11-19T00:00:00.000Z".to_string(),
                finished_at: "2026-11-19T00:00:01.000Z".to_string(),
            })
            .expect("finish");
        }

        let dry_err = dst_svc
            .import_bundle(&ws, &bad_bundle_path, true)
            .expect_err("dryRun must reject malformed roost");
        assert_eq!(dry_err.kind, PortErrorKind::InvalidInput);
        let real_err = dst_svc
            .import_bundle(&ws, &bad_bundle_path, false)
            .expect_err("real import must reject malformed roost");
        assert_eq!(real_err.kind, PortErrorKind::InvalidInput);

        // Neither session-good nor session-bad-roost was written, and session-existing is intact.
        assert!(
            dp.read_session_meta_entry(&ws, "good")
                .expect("read good")
                .is_none()
        );
        assert!(
            dp.read_session_meta_entry(&ws, "bad-roost")
                .expect("read bad")
                .is_none()
        );
        assert_eq!(
            dp.flock_get_value(
                &ws,
                &DataPlaneRoom::Meta,
                &["m", "session-existing", "title"]
            )
            .expect("existing title"),
            Some(json!("Existing"))
        );
    }

    #[test]
    fn rejects_bundle_when_session_loro_doc_has_history_alongside_roost_on_initial_and_retry() {
        let dst_dir = TempDir::new().expect("dst");
        let out_dir = TempDir::new().expect("out");
        let (dst_hub, dst_svc) = setup_service(dst_dir.path(), "m-dst");
        let ws = WorkspaceId("ws_dual_dst".to_string());
        let dp: &dyn DataPlaneSyncPort = dst_hub.as_ref();

        let meta_bytes = build_meta_bytes(
            &[
                (&["e", "session-dual"], json!(true)),
                (&["m", "session-dual", "title"], json!("Dual History")),
                (&["m", "session-dual", "historyBackend"], json!("roost")),
            ],
            &[],
        );

        let dual_doc = LoroDoc::new();
        dual_doc
            .get_map("session")
            .insert("id", "dual")
            .expect("id");
        let turn_map = dual_doc
            .get_list("history")
            .push_container(LoroMap::new())
            .expect("push turn");
        turn_map.insert("id", "loro-turn-1").expect("turn id");
        turn_map.insert("role", "user").expect("role");
        turn_map
            .insert("timestamp", "2026-11-19T00:00:00.000Z")
            .expect("ts");
        dual_doc.commit();
        let dual_bytes = dual_doc.export(ExportMode::Snapshot).expect("snapshot");

        let bundle_path = out_dir.path().join("dual-history.lodybundle");
        {
            let mut w = BundleWriter::create(&bundle_path).expect("writer");
            w.add_room(
                "meta",
                WorkspaceBundleRoomModel::Meta,
                "meta/v1",
                "flock-file/v1",
                &meta_bytes,
            )
            .expect("meta");
            w.add_room(
                "session-dual",
                WorkspaceBundleRoomModel::Loro,
                "session/v1",
                "loro-snapshot/v1",
                &dual_bytes,
            )
            .expect("loro doc");
            w.add_room(
            "roost:session-dual",
            WorkspaceBundleRoomModel::Roost,
            "roost-turns/v1",
            "json/v1",
            br#"[{"id":"roost-turn-1","role":"user","timestamp":"2026-11-19T00:00:01.000Z","items":[{"type":"text","text":"hi"}]}]"#,
        )
        .expect("roost");
            w.finish(BundleSource {
                workspace_id: "ws_dual_src".to_string(),
                exporter_user_id: "local-oss".to_string(),
                exporter_machine_id: "m-src".to_string(),
                lody_version: "0.118.0".to_string(),
                started_at: "2026-11-19T00:00:00.000Z".to_string(),
                finished_at: "2026-11-19T00:00:01.000Z".to_string(),
            })
            .expect("finish");
        }

        let dry_err = dst_svc
            .import_bundle(&ws, &bundle_path, true)
            .expect_err("dryRun must reject bundle with both Loro history and roost room");
        assert_eq!(dry_err.kind, PortErrorKind::Conflict);

        let first_err = dst_svc
            .import_bundle(&ws, &bundle_path, false)
            .expect_err("first import must reject before mutating target");
        assert_eq!(first_err.kind, PortErrorKind::Conflict);

        // Retry must still fail with Conflict rather than skipping roost as existing.
        let retry_err = dst_svc
            .import_bundle(&ws, &bundle_path, false)
            .expect_err("retry import must continue rejecting with Conflict");
        assert_eq!(retry_err.kind, PortErrorKind::Conflict);

        assert!(
            dp.read_session_meta_entry(&ws, "dual")
                .expect("read dual meta")
                .is_none()
        );
        assert!(
            dp.flock_get_value(&ws, &DataPlaneRoom::Meta, &["e", "session-dual"])
                .expect("read dual existence")
                .is_none()
        );
        assert!(
            dp.flock_get_value(
                &ws,
                &DataPlaneRoom::Meta,
                &["m", "session-dual", "historyBackend"]
            )
            .expect("read dual backend")
            .is_none()
        );
    }

    #[test]
    fn resumes_roost_after_meta_failure_without_overwriting_existing_or_running_pending() {
        let dst_dir = TempDir::new().expect("dst");
        let out_dir = TempDir::new().expect("out");
        let (dst_hub, _) = setup_service(dst_dir.path(), "m-dst");
        let dp: &dyn DataPlaneSyncPort = dst_hub.as_ref();
        let ws_dst = WorkspaceId("ws_resume_dst".to_string());

        // Pre-existing session in target must stay skipped as roost-exists across both attempts.
        dp.flock_put_batch(
            &ws_dst,
            &DataPlaneRoom::Meta,
            &[
                (&["e", "session-existing"], &json!(true)),
                (
                    &["m", "session-existing", "title"],
                    &json!("Existing Before Import"),
                ),
                (
                    &["m", "session-existing", "historyBackend"],
                    &json!("roost"),
                ),
            ],
        )
        .expect("seed existing");

        let meta_bytes = build_meta_bytes(
            &[
                (&["e", "session-existing"], json!(true)),
                (
                    &["m", "session-existing", "title"],
                    json!("Bundle Overwrite Attempt"),
                ),
                (&["m", "session-existing", "historyBackend"], json!("roost")),
                (&["e", "session-crash"], json!(true)),
                (&["m", "session-crash", "title"], json!("Crash Session")),
                (&["m", "session-crash", "historyBackend"], json!("roost")),
                (
                    &["m", "session-crash", "latestUserMsgId"],
                    json!("u-latest"),
                ),
            ],
            &[],
        );

        let existing_roost =
            br#"[{"id":"pre-1","role":"user","timestamp":"2026-11-19T00:00:00.000Z"}]"#;
        let crash_roost = serde_json::to_vec(&json!([
            {
                "id": "u-earlier-pending",
                "role": "user",
                "timestamp": "2026-11-19T00:00:01.000Z",
                "status": "pending",
                "items": [{ "type": "text", "text": "earlier pending prompt" }]
            },
            {
                "id": "a1",
                "role": "assistant",
                "userTurnId": "u-earlier-pending",
                "timestamp": "2026-11-19T00:00:02.000Z",
                "finished": true,
                "items": [{ "type": "text", "text": "reply" }]
            },
            {
                "id": "u-latest",
                "role": "user",
                "timestamp": "2026-11-19T00:00:03.000Z",
                "status": "prepared",
                "items": [
                    { "type": "text", "text": "latest prompt" },
                    { "type": "file", "transport": "local", "fileId": "att-crash" }
                ]
            }
        ]))
        .expect("crash roost json");

        let crash_doc = LoroDoc::new();
        crash_doc
            .get_map("session")
            .insert("id", "crash")
            .expect("id");
        crash_doc.commit();
        let crash_doc_bytes = crash_doc.export(ExportMode::Snapshot).expect("snapshot");
        let blob_bytes = b"crash-attachment-bytes";

        let bundle_path = out_dir.path().join("crash-recovery.lodybundle");
        {
            let mut w = BundleWriter::create(&bundle_path).expect("writer");
            w.add_room(
                "meta",
                WorkspaceBundleRoomModel::Meta,
                "meta/v1",
                "flock-file/v1",
                &meta_bytes,
            )
            .expect("meta");
            w.add_room(
                "session-crash",
                WorkspaceBundleRoomModel::Loro,
                "session/v1",
                "loro-snapshot/v1",
                &crash_doc_bytes,
            )
            .expect("crash doc");
            w.add_room(
                "roost:session-existing",
                WorkspaceBundleRoomModel::Roost,
                "roost-turns/v1",
                "json/v1",
                existing_roost,
            )
            .expect("existing roost");
            w.add_room(
                "roost:session-crash",
                WorkspaceBundleRoomModel::Roost,
                "roost-turns/v1",
                "json/v1",
                &crash_roost,
            )
            .expect("crash roost");
            w.add_blob(
                "session-file",
                Some("crash.txt".to_string()),
                Some("text/plain".to_string()),
                vec!["session-file:crash/att-crash".to_string()],
                blob_bytes,
            )
            .expect("blob");
            w.finish(BundleSource {
                workspace_id: "ws_resume_src".to_string(),
                exporter_user_id: "local-oss".to_string(),
                exporter_machine_id: "m-src".to_string(),
                lody_version: "0.118.0".to_string(),
                started_at: "2026-11-19T00:00:00.000Z".to_string(),
                finished_at: "2026-11-19T00:00:01.000Z".to_string(),
            })
            .expect("finish");
        }

        let failing_dp = Arc::new(FailOnceRoostDp {
            inner: dst_hub.clone(),
            target_roost_room_id: "roost:session-crash".to_string(),
            fail_next: AtomicBool::new(true),
        });
        let svc = LocalWorkspaceBundleService::new(
            "m-dst".to_string(),
            Arc::new(VirtualClock::default()),
            Arc::new(parking_lot::RwLock::new(None)),
        );
        svc.attach_data_plane(failing_dp);
        svc.set_data_dir(dst_dir.path().to_path_buf());

        // Attempt 1 writes session-crash + meta, then fails on roost:session-crash.
        let err = svc
            .import_bundle(&ws_dst, &bundle_path, false)
            .expect_err("attempt 1 must fail at roost:session-crash");
        assert_eq!(err.kind, PortErrorKind::Unavailable);
        assert_eq!(
            dp.flock_get_value(
                &ws_dst,
                &DataPlaneRoom::Meta,
                &["m", "session-crash", "historyBackend"]
            )
            .expect("mid backend"),
            Some(json!("roost"))
        );

        // Dry-run re-plan must still see roost:session-crash as merge and roost:session-existing as skip.
        let dry = svc
            .import_bundle(&ws_dst, &bundle_path, true)
            .expect("dryRun on partial journal");
        let crash_dry = dry
            .plan
            .rooms
            .iter()
            .find(|r| r.id == "roost:session-crash")
            .expect("crash room in dryRun");
        assert_eq!(crash_dry.action, "merge");
        let existing_dry = dry
            .plan
            .rooms
            .iter()
            .find(|r| r.id == "roost:session-existing")
            .expect("existing room in dryRun");
        assert_eq!(existing_dry.action, "skip");
        assert_eq!(existing_dry.reason.as_deref(), Some("roost-exists"));

        // Retry completes through runtime re-plan without touching pre-existing data or un-fencing pending turns.
        let retry = svc
            .import_bundle(&ws_dst, &bundle_path, false)
            .expect("retry completes roost rewrite");
        let counts = retry.result.expect("counts");
        assert!(counts.resumed >= 2);
        assert_eq!(counts.imported, 1);

        assert_eq!(
            dp.flock_get_value(
                &ws_dst,
                &DataPlaneRoom::Meta,
                &["m", "session-crash", "historyBackend"]
            )
            .expect("final backend"),
            Some(json!("loro"))
        );
        let history = dp
            .read_loro_session_history_entries(&ws_dst, "crash")
            .expect("history");
        assert_eq!(history.len(), 3);

        let fence = dp
            .flock_get_value(
                &ws_dst,
                &DataPlaneRoom::Meta,
                &["m", "session-crash", "importFence"],
            )
            .expect("fence")
            .expect("fence present");
        let fence_ids = fence["turnIds"].as_array().expect("turnIds");
        assert!(fence_ids.iter().any(|v| v == "u-earlier-pending"));
        assert!(fence_ids.iter().any(|v| v == "u-latest"));
        assert!(
            dp.read_pending_loro_session_turns(&ws_dst, "crash")
                .expect("pending after retry")
                .is_empty()
        );

        let restored_blob = dst_dir
            .path()
            .join("session-files")
            .join("ws_resume_dst")
            .join("crash")
            .join("att-crash");
        assert_eq!(fs::read(restored_blob).expect("blob"), blob_bytes);

        assert_eq!(
            dp.flock_get_value(
                &ws_dst,
                &DataPlaneRoom::Meta,
                &["m", "session-existing", "title"]
            )
            .expect("existing title"),
            Some(json!("Existing Before Import"))
        );
        assert_eq!(
            dp.flock_get_value(
                &ws_dst,
                &DataPlaneRoom::Meta,
                &["m", "session-existing", "historyBackend"]
            )
            .expect("existing backend"),
            Some(json!("roost"))
        );

        // Subsequent import after journal completion now skips roost:session-crash as roost-exists.
        let third = svc
            .import_bundle(&ws_dst, &bundle_path, false)
            .expect("completed import re-run");
        assert_eq!(third.result.expect("counts").imported, 0);
    }

    #[test]
    fn resumed_roost_after_meta_failure_detects_local_conflict_instead_of_skipping() {
        let dst_dir = TempDir::new().expect("dst");
        let out_dir = TempDir::new().expect("out");
        let (dst_hub, _) = setup_service(dst_dir.path(), "m-dst");
        let dp: &dyn DataPlaneSyncPort = dst_hub.as_ref();
        let ws = WorkspaceId("ws_resume_conflict".to_string());

        let meta_bytes = build_meta_bytes(
            &[
                (&["e", "session-c1"], json!(true)),
                (&["m", "session-c1", "title"], json!("Conflict Session")),
                (&["m", "session-c1", "historyBackend"], json!("roost")),
            ],
            &[],
        );
        let c1_doc = LoroDoc::new();
        c1_doc.get_map("session").insert("id", "c1").expect("id");
        c1_doc.commit();
        let c1_bytes = c1_doc.export(ExportMode::Snapshot).expect("snapshot");

        let bundle_path = out_dir.path().join("resume-conflict.lodybundle");
        {
            let mut w = BundleWriter::create(&bundle_path).expect("writer");
            w.add_room(
                "meta",
                WorkspaceBundleRoomModel::Meta,
                "meta/v1",
                "flock-file/v1",
                &meta_bytes,
            )
            .expect("meta");
            w.add_room(
                "session-c1",
                WorkspaceBundleRoomModel::Loro,
                "session/v1",
                "loro-snapshot/v1",
                &c1_bytes,
            )
            .expect("doc");
            w.add_room(
                "roost:session-c1",
                WorkspaceBundleRoomModel::Roost,
                "roost-turns/v1",
                "json/v1",
                br#"[{"id":"roost-u1","role":"user","timestamp":"2026-11-19T00:00:00.000Z","items":[{"type":"text","text":"from roost"}]}]"#,
            )
            .expect("roost");
            w.finish(BundleSource {
                workspace_id: "ws_conflict_src".to_string(),
                exporter_user_id: "local-oss".to_string(),
                exporter_machine_id: "m-src".to_string(),
                lody_version: "0.118.0".to_string(),
                started_at: "2026-11-19T00:00:00.000Z".to_string(),
                finished_at: "2026-11-19T00:00:01.000Z".to_string(),
            })
            .expect("finish");
        }

        let failing_dp = Arc::new(FailOnceRoostDp {
            inner: dst_hub.clone(),
            target_roost_room_id: "roost:session-c1".to_string(),
            fail_next: AtomicBool::new(true),
        });
        let svc = LocalWorkspaceBundleService::new(
            "m-dst".to_string(),
            Arc::new(VirtualClock::default()),
            Arc::new(parking_lot::RwLock::new(None)),
        );
        svc.attach_data_plane(failing_dp);
        svc.set_data_dir(dst_dir.path().to_path_buf());

        let err = svc
            .import_bundle(&ws, &bundle_path, false)
            .expect_err("attempt 1 fails at roost");
        assert_eq!(err.kind, PortErrorKind::Unavailable);

        // Local conflicting Loro turn appears before retry.
        let local_doc = LoroDoc::new();
        let t = local_doc
            .get_list("history")
            .push_container(LoroMap::new())
            .expect("push");
        t.insert("id", "local-turn-1").expect("id");
        t.insert("role", "user").expect("role");
        local_doc.commit();
        dp.import_room_delta(
            &ws,
            &DataPlaneRoom::Doc {
                doc_id: "session-c1".to_string(),
            },
            DataPlaneDelta::DocUpdate {
                data_base64: base64::Engine::encode(
                    &base64::engine::general_purpose::STANDARD,
                    local_doc.export(ExportMode::Snapshot).expect("snapshot"),
                ),
            },
        )
        .expect("inject local turn");

        // Retry must not skip roost:session-c1 as roost-exists and must reject with Conflict.
        let retry_err = svc
            .import_bundle(&ws, &bundle_path, false)
            .expect_err("retry must detect Loro conflict");
        assert_eq!(retry_err.kind, PortErrorKind::Conflict);
        assert_eq!(
            dp.flock_get_value(
                &ws,
                &DataPlaneRoom::Meta,
                &["m", "session-c1", "historyBackend"]
            )
            .expect("backend stays roost"),
            Some(json!("roost"))
        );
        let history = dp
            .read_loro_session_history_entries(&ws, "c1")
            .expect("local turn preserved");
        assert_eq!(history.len(), 1);
        assert_eq!(history[0]["id"], "local-turn-1");
    }

    #[test]
    fn resumed_roost_after_meta_failure_rejects_when_target_gains_roost_turn() {
        let dst_dir = TempDir::new().expect("dst");
        let out_dir = TempDir::new().expect("out");
        let (dst_hub, _) = setup_service(dst_dir.path(), "m-dst");
        let dp: &dyn DataPlaneSyncPort = dst_hub.as_ref();
        let ws = WorkspaceId("ws_resume_roost_turn".to_string());

        let meta_bytes = build_meta_bytes(
            &[
                (&["e", "session-m1"], json!(true)),
                (&["m", "session-m1", "title"], json!("Mid-Retry Roost")),
                (&["m", "session-m1", "historyBackend"], json!("roost")),
            ],
            &[],
        );
        let m1_doc = LoroDoc::new();
        m1_doc.get_map("session").insert("id", "m1").expect("id");
        m1_doc.commit();
        let m1_bytes = m1_doc.export(ExportMode::Snapshot).expect("snapshot");

        let bundle_path = out_dir.path().join("resume-mid-roost-turn.lodybundle");
        {
            let mut w = BundleWriter::create(&bundle_path).expect("writer");
            w.add_room(
                "meta",
                WorkspaceBundleRoomModel::Meta,
                "meta/v1",
                "flock-file/v1",
                &meta_bytes,
            )
            .expect("meta");
            w.add_room(
                "session-m1",
                WorkspaceBundleRoomModel::Loro,
                "session/v1",
                "loro-snapshot/v1",
                &m1_bytes,
            )
            .expect("doc");
            w.add_room(
                "roost:session-m1",
                WorkspaceBundleRoomModel::Roost,
                "roost-turns/v1",
                "json/v1",
                br#"[{"id":"bundle-u1","role":"user","timestamp":"2026-11-19T00:00:00.000Z","items":[{"type":"text","text":"from bundle"}]}]"#,
            )
            .expect("roost");
            w.finish(BundleSource {
                workspace_id: "ws_mid_roost_src".to_string(),
                exporter_user_id: "local-oss".to_string(),
                exporter_machine_id: "m-src".to_string(),
                lody_version: "0.118.0".to_string(),
                started_at: "2026-11-19T00:00:00.000Z".to_string(),
                finished_at: "2026-11-19T00:00:01.000Z".to_string(),
            })
            .expect("finish");
        }

        let failing_dp = Arc::new(FailOnceRoostDp {
            inner: dst_hub.clone(),
            target_roost_room_id: "roost:session-m1".to_string(),
            fail_next: AtomicBool::new(true),
        });
        let svc = LocalWorkspaceBundleService::new(
            "m-dst".to_string(),
            Arc::new(VirtualClock::default()),
            Arc::new(parking_lot::RwLock::new(None)),
        );
        svc.attach_data_plane(failing_dp);
        svc.set_data_dir(dst_dir.path().to_path_buf());

        let err = svc
            .import_bundle(&ws, &bundle_path, false)
            .expect_err("attempt 1 fails at roost");
        assert_eq!(err.kind, PortErrorKind::Unavailable);

        // User writes a new Roost turn while session-m1 is exposed on the roost backend mid-interruption.
        let history_rpc = RoostHistoryService::new();
        history_rpc.attach_data_plane(Arc::clone(&dst_hub) as Arc<dyn DataPlaneSyncPort>);
        let sid = SessionId("m1".to_string());
        history_rpc
            .write_history(
                &ws,
                &sid,
                "append",
                &json!({
                    "entry": {
                        "id": "mid-user-1",
                        "role": "user",
                        "timestamp": "2026-11-19T00:05:00.000Z",
                        "items": [{ "type": "text", "text": "sent during interruption" }]
                    }
                }),
            )
            .expect("append roost turn during interruption");

        // Retry must detect target Roost turns and return Conflict rather than hiding them behind historyBackend="loro".
        let retry_err = svc
            .import_bundle(&ws, &bundle_path, false)
            .expect_err("retry must protect mid-interruption Roost turns with Conflict");
        assert_eq!(retry_err.kind, PortErrorKind::Conflict);
        assert_eq!(
            dp.flock_get_value(
                &ws,
                &DataPlaneRoom::Meta,
                &["m", "session-m1", "historyBackend"]
            )
            .expect("backend stays roost"),
            Some(json!("roost"))
        );
        let visible = history_rpc
            .read_history(
                &ws,
                &sid,
                &json!({ "kind": "readRange", "from": 0, "to": 10 }),
            )
            .expect("read visible roost history");
        let entries = visible.result.as_array().expect("roost entries");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["state"], json!("ready"));
        assert_eq!(entries[0]["turn"]["id"], "mid-user-1");
    }
}
