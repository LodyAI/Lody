#[cfg(test)]
mod cases {
    use super::super::super::*;
    use lody_ports::MachineId;

    #[test]
    fn meta_session_info_parses_local_worktree_branch_and_routing_fields() {
        let mut fields = serde_json::Map::new();
        fields.insert("machineId".into(), json!("m1"));
        fields.insert("userId".into(), json!("user-1"));
        fields.insert(
            "project".into(),
            json!({
                "kind": "local",
                "localProjectId": "local-project-abc123",
                "path": "/tmp/proj",
                "useWorktree": true,
                "branch": "main",
            }),
        );
        fields.insert("isWorktree".into(), json!(true));
        fields.insert("baseBranch".into(), json!("main"));
        fields.insert("branchName".into(), json!("session/s-wt-1"));
        fields.insert("parentSessionId".into(), json!("s-parent"));
        fields.insert("repoFullName".into(), json!("LodyAI/Lody"));
        fields.insert("deleted".into(), json!(true));

        let parsed = parse_meta_session_info("s-wt-1", &fields);
        assert_eq!(parsed.project_kind.as_deref(), Some("local"));
        assert_eq!(
            parsed.local_project_id.as_deref(),
            Some("local-project-abc123")
        );
        assert_eq!(parsed.local_project_path.as_deref(), Some("/tmp/proj"));
        assert!(parsed.use_worktree);
        assert!(parsed.is_worktree);
        assert_eq!(parsed.project_branch.as_deref(), Some("main"));
        assert_eq!(parsed.base_branch.as_deref(), Some("main"));
        assert_eq!(parsed.branch_name.as_deref(), Some("session/s-wt-1"));
        assert_eq!(parsed.parent_session_id.as_deref(), Some("s-parent"));
        assert_eq!(parsed.repo_full_name.as_deref(), Some("LodyAI/Lody"));
        assert!(parsed.is_deleted);

        let mut legacy = serde_json::Map::new();
        legacy.insert(
            "project".into(),
            json!({
                "type": "local",
                "id": "legacy-pid",
                "rootPath": " /tmp/legacy ",
            }),
        );
        let parsed_legacy = parse_meta_session_info("s-leg-1", &legacy);
        assert_eq!(parsed_legacy.project_kind.as_deref(), Some("local"));
        assert_eq!(
            parsed_legacy.local_project_id.as_deref(),
            Some("legacy-pid")
        );
        assert_eq!(
            parsed_legacy.local_project_path.as_deref(),
            Some("/tmp/legacy")
        );
        assert!(!parsed_legacy.use_worktree);
        assert!(!parsed_legacy.is_worktree);
        assert!(!parsed_legacy.is_deleted);
    }

    #[test]
    fn update_session_meta_preserves_explicit_null_for_tristate_fields_and_deletes_cleared_fields()
    {
        let hub = LoroEngineHub::in_memory(MachineId("m-tristate".into()));
        let ws = WorkspaceId("ws-tristate".into());
        let sid = "sess-standalone-null";

        write_session_meta_entry(
            &hub,
            &ws,
            sid,
            true,
            &BTreeMap::from([
                ("id".into(), json!(sid)),
                ("openedBySessionId".into(), json!("sess-opener")),
                ("parentConversationId".into(), Value::Null),
                ("unreadMessageAt".into(), Value::Null),
                ("processingUserMsgId".into(), json!("turn-1")),
            ]),
        )
        .expect("create session meta");

        let initial = read_session_meta_fields(&hub, &ws, sid)
            .expect("read initial meta")
            .expect("session meta present");
        assert_eq!(
            initial.get("parentConversationId"),
            Some(&Value::Null),
            "parentConversationId=null must persist verbatim instead of being absent"
        );
        assert_eq!(
            initial.get("unreadMessageAt"),
            Some(&Value::Null),
            "unreadMessageAt=null must persist verbatim instead of being absent"
        );
        assert_eq!(initial.get("processingUserMsgId"), Some(&json!("turn-1")));

        // Clearing a non-tristate field with Value::Null still deletes the key, while
        // detaching parentConversationId with Value::Null persists explicit null.
        update_loro_session_meta_fields(
            &hub,
            &ws,
            sid,
            &BTreeMap::from([
                ("parentConversationId".into(), json!("sess-other")),
                ("processingUserMsgId".into(), Value::Null),
            ]),
        )
        .expect("reparent and clear processingUserMsgId");
        let reparented = read_session_meta_fields(&hub, &ws, sid)
            .expect("read reparented meta")
            .expect("session meta present");
        assert_eq!(
            reparented.get("parentConversationId"),
            Some(&json!("sess-other"))
        );
        assert!(!reparented.contains_key("processingUserMsgId"));

        update_loro_session_meta_fields(
            &hub,
            &ws,
            sid,
            &BTreeMap::from([("parentConversationId".into(), Value::Null)]),
        )
        .expect("detach parentConversationId to null");
        let detached = read_session_meta_fields(&hub, &ws, sid)
            .expect("read detached meta")
            .expect("session meta present");
        assert_eq!(
            detached.get("parentConversationId"),
            Some(&Value::Null),
            "detaching parentConversationId must persist explicit null rather than deleting the key"
        );
    }

    #[test]
    fn update_idle_meta_preserves_newer_last_message_at_and_respects_deleted_marker() {
        let hub = LoroEngineHub::in_memory(MachineId("m-idle-watermark".into()));
        let ws = WorkspaceId("ws-idle-watermark".into());
        let sid = "sess-idle-wm";
        let room_id = format!("session-{sid}");
        let meta_room = RoomKey::meta();

        write_session_meta_entry(
            &hub,
            &ws,
            sid,
            true,
            &BTreeMap::from([
                ("id".into(), json!(sid)),
                ("status".into(), json!({ "type": "running" })),
                ("processingUserMsgId".into(), json!("turn-1")),
                ("awaitingUserSince".into(), json!(1_900)),
                ("lastMessageAt".into(), json!(2_500)),
            ]),
        )
        .expect("seed running session with newer queued lastMessageAt");

        // Completed-turn idle update with an earlier ended_ms (2000 < 2500) must
        // preserve lastMessageAt=2500 while still applying all other idle fields.
        update_loro_session_meta_fields(
            &hub,
            &ws,
            sid,
            &BTreeMap::from([
                ("status".into(), json!({ "type": "idle" })),
                ("processingUserMsgId".into(), Value::Null),
                ("awaitingUserSince".into(), Value::Null),
                ("lastMessageAt".into(), json!(2_000)),
            ]),
        )
        .expect("apply idle update with older completion time");
        let after_older = read_session_meta_fields(&hub, &ws, sid)
            .expect("read meta")
            .expect("session meta present");
        assert_eq!(after_older.get("lastMessageAt"), Some(&json!(2_500)));
        assert_eq!(after_older.get("status"), Some(&json!({ "type": "idle" })));
        assert!(!after_older.contains_key("processingUserMsgId"));
        assert!(!after_older.contains_key("awaitingUserSince"));

        // A later completed-turn idle update (>= 2500) advances lastMessageAt.
        update_loro_session_meta_fields(
            &hub,
            &ws,
            sid,
            &BTreeMap::from([
                ("status".into(), json!({ "type": "idle" })),
                ("processingUserMsgId".into(), Value::Null),
                ("lastMessageAt".into(), json!(3_000)),
            ]),
        )
        .expect("advance idle lastMessageAt");
        let after_newer = read_session_meta_fields(&hub, &ws, sid)
            .expect("read meta")
            .expect("session meta present");
        assert_eq!(after_newer.get("lastMessageAt"), Some(&json!(3_000)));

        // Non-idle-completion updates keep existing unconditional write semantics.
        update_loro_session_meta_fields(
            &hub,
            &ws,
            sid,
            &BTreeMap::from([("lastMessageAt".into(), json!(1_500))]),
        )
        .expect("non-idle update");
        let after_other = read_session_meta_fields(&hub, &ws, sid)
            .expect("read meta")
            .expect("session meta present");
        assert_eq!(after_other.get("lastMessageAt"), Some(&json!(1_500)));

        // Deletion marker (e = false) must block completed-turn idle updates without mutating Meta.
        write_session_meta_entry(&hub, &ws, sid, false, &BTreeMap::new())
            .expect("mark session deleted");
        update_loro_session_meta_fields(
            &hub,
            &ws,
            sid,
            &BTreeMap::from([
                ("status".into(), json!({ "type": "idle" })),
                ("processingUserMsgId".into(), Value::Null),
                ("lastMessageAt".into(), json!(4_000)),
            ]),
        )
        .expect("deleted idle update is a no-op");
        assert_eq!(
            hub.flock_get_optional(&ws, &meta_room, &["e", &room_id])
                .expect("read e"),
            Some(json!(false))
        );
        assert_eq!(
            hub.flock_get_optional(&ws, &meta_room, &["m", &room_id, "lastMessageAt"])
                .expect("read lastMessageAt"),
            Some(json!(1_500))
        );
        assert!(
            read_session_meta_fields(&hub, &ws, sid)
                .expect("read deleted meta")
                .is_none()
        );
    }

    #[test]
    fn lifecycle_cache_matches_full_scan_across_delete_restore_and_owner_changes() {
        use lody_ports::{DataPlaneRoom, DataPlaneSyncPort};
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let _guard = rt.enter();
        let hub = LoroEngineHub::in_memory(MachineId("m1".into()));
        let ws = WorkspaceId("lifecycle".into());
        let room = RoomKey::meta();
        let check = || {
            let projected = meta_scan::scan_machine_session_lifecycle(&hub, &ws, "m1").unwrap();
            let full = meta_scan::scan_machine_session_lifecycle_with_after_e_hook(
                &hub,
                &ws,
                "m1",
                |_| {},
            )
            .unwrap();
            assert_eq!(projected, full);
            assert_eq!(
                meta_scan::list_machine_sessions_needing_dispatch(&hub, &ws, "m1").unwrap(),
                full.active
            );
            projected
        };
        for id in ["session-a", "session-ab", "session-b"] {
            hub.flock_put(&ws, &room, &["e", id], &json!(true)).unwrap();
            hub.flock_put(&ws, &room, &["m", id, "machineId"], &json!("m1"))
                .unwrap();
        }
        hub.export_room_delta(&ws, &DataPlaneRoom::Meta, None)
            .unwrap();
        assert_eq!(check().active.len(), 3);
        let children = || meta_scan::list_diff_children(&hub, &ws, "m1", "parent").unwrap();
        for id in ["session-a", "session-ab", "session-b"] {
            hub.flock_put(
                &ws,
                &room,
                &["m", id, "parentSessionId"],
                &json!(" parent "),
            )
            .unwrap();
        }
        hub.flock_put(
            &ws,
            &room,
            &["m", "session-ab", "pullRequests"],
            &json!([{"url":"https://github.com/sample/project/pull/12","status":"open"}]),
        )
        .unwrap();
        assert_eq!(children().len(), 3);
        // Child sessions are listed too, so they inherit PR receipts; only `ab` owns a link.
        let pr_sessions = || -> Vec<(String, usize)> {
            meta_scan::list_machine_pr_poll_sessions(&hub, &ws, "m1")
                .unwrap()
                .into_iter()
                .map(|row| (row.session_id.0, row.linked_pull_requests.len()))
                .collect()
        };
        assert_eq!(
            pr_sessions(),
            [("a".into(), 0), ("ab".into(), 1), ("b".into(), 0)]
        );
        hub.flock_delete(&ws, &room, &["e", "session-a"]).unwrap();
        assert_eq!(children().len(), 2);
        assert_eq!(check().tombstoned[0].session_id, "a");
        hub.flock_put(&ws, &room, &["e", "session-a"], &json!(true))
            .unwrap();
        hub.flock_put(&ws, &room, &["m", "session-b", "machineId"], &json!("m2"))
            .unwrap();
        hub.flock_put(&ws, &room, &["m", "session-ab", "isArchived"], &json!(true))
            .unwrap();
        let changed = check();
        assert_eq!(changed.active.len(), 2);
        assert!(changed.tombstoned.is_empty());
        assert_eq!(children().len(), 2);
        assert_eq!(pr_sessions(), [("a".into(), 0)]);
        hub.flock_put(&ws, &room, &["m", "session-a", "deletedAt"], &json!(10000))
            .unwrap();
        assert_eq!(children().len(), 1);
        assert_eq!(children()[0].0, "ab");
        assert!(changed.active[1].is_archived);
        assert_eq!(
            meta_scan::list_machine_sessions_needing_dispatch(&hub, &ws, "m2").unwrap()[0]
                .session_id,
            "b"
        );
        check();
    }

    #[test]
    fn meta_scan_handles_deletes_tombstones_and_worktree_fallbacks() {
        use std::collections::BTreeMap;
        let hub = LoroEngineHub::in_memory(MachineId("m1".into()));
        let ws = WorkspaceId("ws-meta-del".into());

        let to_btree = |val: Value| -> BTreeMap<String, Value> {
            val.as_object()
                .unwrap()
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        };

        // Soft-deleted session while `e` is still true (falls back to flat project* fields when tombstoned).
        write_session_meta_entry(
            &hub,
            &ws,
            "del-soft",
            true,
            &to_btree(json!({
                "machineId": "m1",
                "userId": "u1",
                "deleted": true,
                "projectKind": "local",
                "localProjectId": "proj-1",
                "localProjectPath": "/tmp/repo-soft",
                "useWorktree": true,
                "branchName": "lody/soft-wt",
            })),
        )
        .unwrap();

        // Hard tombstoned session: `e["session-del-tomb"] = false`, owned by m1 with nested project/worktree.
        write_session_meta_entry(
            &hub,
            &ws,
            "del-tomb",
            true,
            &to_btree(json!({
                "machineId": "m1",
                "userId": "u1",
                "project": {
                    "kind": "local",
                    "localProjectId": "proj-2",
                    "path": "/tmp/repo-tomb",
                    "useWorktree": true,
                    "repoFullName": "org/repo-tomb"
                },
                "isWorktree": true,
                "branchName": "lody/tomb-wt",
            })),
        )
        .unwrap();
        let meta_room = RoomKey::meta();
        hub.flock_put(
            &ws,
            &meta_room,
            &["e", "session-del-tomb"],
            &Value::Bool(false),
        )
        .unwrap();

        // Tombstoned session owned by m2 must NOT be returned for m1.
        write_session_meta_entry(
            &hub,
            &ws,
            "del-other",
            true,
            &to_btree(json!({
                "machineId": "m2",
                "useWorktree": true,
            })),
        )
        .unwrap();
        hub.flock_put(
            &ws,
            &meta_room,
            &["e", "session-del-other"],
            &Value::Bool(false),
        )
        .unwrap();

        let scan_before_hard_delete =
            meta_scan::scan_machine_session_lifecycle(&hub, &ws, "m1").unwrap();
        assert_eq!(scan_before_hard_delete.active.len(), 1);
        assert_eq!(scan_before_hard_delete.active[0].session_id, "del-soft");
        assert!(scan_before_hard_delete.active[0].is_deleted);
        assert_eq!(
            scan_before_hard_delete.active[0].branch_name.as_deref(),
            Some("lody/soft-wt")
        );
        assert_eq!(scan_before_hard_delete.tombstoned.len(), 1);
        assert_eq!(scan_before_hard_delete.tombstoned[0].session_id, "del-tomb");
        assert!(scan_before_hard_delete.tombstoned[0].is_deleted);
        assert!(scan_before_hard_delete.tombstoned[0].use_worktree);
        assert!(scan_before_hard_delete.tombstoned[0].is_worktree);
        assert_eq!(
            scan_before_hard_delete.tombstoned[0]
                .repo_full_name
                .as_deref(),
            Some("org/repo-tomb")
        );

        // With 0 active `e` entries, tombstoned sessions still reconcile (with flat fallbacks).
        hub.flock_delete(&ws, &meta_room, &["e", "session-del-soft"])
            .unwrap();
        let scan_no_active_e = meta_scan::scan_machine_session_lifecycle(&hub, &ws, "m1").unwrap();
        assert!(scan_no_active_e.active.is_empty());
        let tomb_ids: Vec<&str> = scan_no_active_e
            .tombstoned
            .iter()
            .map(|s| s.session_id.as_str())
            .collect();
        assert_eq!(tomb_ids, vec!["del-soft", "del-tomb"]);
        let soft = &scan_no_active_e.tombstoned[0];
        assert!(soft.use_worktree);
        assert_eq!(soft.project_kind.as_deref(), Some("local"));
        assert_eq!(soft.local_project_id.as_deref(), Some("proj-1"));
        assert_eq!(soft.local_project_path.as_deref(), Some("/tmp/repo-soft"));
        assert!(
            meta_scan::list_active_session_meta_fields_paged(&hub, &ws)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn meta_scan_and_control_cover_machine_switch_archive_cancel_and_queue() {
        use std::collections::BTreeMap;
        let hub = LoroEngineHub::in_memory(MachineId("m1".into()));
        let ws = WorkspaceId("ws-meta-state".into());
        let sid_switch = "switch-1";
        let meta_room = RoomKey::meta();

        let to_btree = |val: Value| -> BTreeMap<String, Value> {
            val.as_object()
                .unwrap()
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        };

        // Legacy len-2 map owns m1 initially, then len-3 field moves ownership to m2.
        hub.flock_put(
            &ws,
            &meta_room,
            &["e", "session-switch-1"],
            &Value::Bool(true),
        )
        .unwrap();
        hub.flock_put(
            &ws,
            &meta_room,
            &["m", "session-switch-1"],
            &json!({
                "machineId": "m1",
                "userId": "user-switch",
                "status": "archived",
                "isArchived": false,
                "messageQueueUpdatedAt": 1700000000.0,
                "lastCanceledTurn": "t-cancel-1",
            }),
        )
        .unwrap();
        hub.flock_put(
            &ws,
            &meta_room,
            &["m", "session-switch-1", "machineId"],
            &json!("m2"),
        )
        .unwrap();

        assert!(
            meta_scan::list_machine_sessions_needing_dispatch(&hub, &ws, "m1")
                .unwrap()
                .is_empty(),
            "len-3 machineId=m2 must override legacy len-2 m1"
        );
        let m2_active = meta_scan::list_machine_sessions_needing_dispatch(&hub, &ws, "m2").unwrap();
        assert_eq!(m2_active.len(), 1);
        let info = &m2_active[0];
        assert!(
            !info.is_archived,
            "explicit isArchived=false overrides status=archived"
        );
        assert_eq!(info.message_queue_updated_at, Some(1_700_000_000));
        assert_eq!(info.last_canceled_turn.as_deref(), Some("t-cancel-1"));

        // Archived via status="archived" when isArchived is omitted -> snapshot status is Archived
        // and PR poller excludes it; explicit isArchived=true sets LoroMetaSessionInfo::is_archived.
        write_session_meta_entry(
        &hub,
        &ws,
        "arch-status",
        true,
        &to_btree(json!({
            "machineId": "m1",
            "status": { "type": "archived" },
            "pullRequests": [{ "url": "https://github.com/org/repo/pull/99", "status": "open" }],
        })),
    )
    .unwrap();
        write_session_meta_entry(
            &hub,
            &ws,
            "arch-flag",
            true,
            &to_btree(json!({
                "machineId": "m1",
                "isArchived": true,
            })),
        )
        .unwrap();
        let m1_active = meta_scan::list_machine_sessions_needing_dispatch(&hub, &ws, "m1").unwrap();
        assert_eq!(m1_active.len(), 2);
        assert!(
            !m1_active
                .iter()
                .find(|s| s.session_id == "arch-status")
                .unwrap()
                .is_archived
        );
        assert!(
            m1_active
                .iter()
                .find(|s| s.session_id == "arch-flag")
                .unwrap()
                .is_archived
        );
        assert!(
            meta_scan::list_machine_pr_poll_sessions(&hub, &ws, "m1")
                .unwrap()
                .is_empty(),
            "status=archived excludes session from PR poller"
        );
        let snaps = meta_scan::list_session_meta_snapshots_paged(&hub, &ws).unwrap();
        assert_eq!(snaps.len(), 3);
        let arch_status_snap = snaps
            .iter()
            .find(|s| s.session_id.0 == "arch-status")
            .unwrap();
        assert_eq!(
            arch_status_snap.status,
            lody_ports::SessionRunStatus::Archived
        );
        let switch_snap = snaps.iter().find(|s| s.session_id.0 == sid_switch).unwrap();
        assert_ne!(switch_snap.status, lody_ports::SessionRunStatus::Archived);

        // read_loro_session_control & has_ready_mq_entry must NOT materialize missing session doc room.
        let sid_missing = "never-materialized";
        let missing_room = RoomKey::doc(format!("session-{sid_missing}"));
        assert!(hub.doc_version(&ws, &missing_room).is_err());
        let ctrl_missing = read_loro_session_control(&hub, &ws, sid_missing).unwrap();
        assert_eq!(ctrl_missing.cancel_request_id, None);
        assert_eq!(ctrl_missing.cancel_turn_id, None);
        assert!(!ctrl_missing.has_queued_drafts);
        assert!(!has_ready_mq_entry(&hub, &ws, sid_missing).unwrap());
        assert!(
            hub.doc_version(&ws, &missing_room).is_err(),
            "reading control/mq of missing session must not create the room"
        );

        // With cancelRequest + ready mq entry in session doc, control reader sees both without loading full history.
        let (switch_room, doc) = load_session_doc(&hub, &ws, sid_switch).unwrap();
        let before = doc.oplog_vv();
        let cancel_map = doc.get_map("cancelRequest");
        cancel_map.insert("id", "req-cancel-1").unwrap();
        cancel_map.insert("turnId", "t-cancel-live").unwrap();
        cancel_map.insert("pauseInbox", false).unwrap();
        commit_session_doc_delta(&hub, &ws, &switch_room, &doc, &before).unwrap();
        mutate_loro_session_doc(
            &hub,
            &ws,
            sid_switch,
            false,
            &LoroSessionDocMutation::EnqueueMqMessage {
                item: json!({
                    "userTurnId": "u-q1",
                    "operationId": "op-q1",
                    "task": "queued work",
                }),
            },
            None,
        )
        .unwrap();
        let ctrl_live = read_loro_session_control(&hub, &ws, sid_switch).unwrap();
        assert_eq!(ctrl_live.cancel_request_id.as_deref(), Some("req-cancel-1"));
        assert_eq!(ctrl_live.cancel_turn_id.as_deref(), Some("t-cancel-live"));
        assert!(ctrl_live.has_queued_drafts);
        assert_eq!(ctrl_live.queued_count, 1);
        assert!(has_ready_mq_entry(&hub, &ws, sid_switch).unwrap());
    }

    #[test]
    fn meta_scan_legacy_format_e_only_non_session_keys_and_pr_poll_projection() {
        use std::collections::BTreeMap;
        let hub = LoroEngineHub::in_memory(MachineId("m1".into()));
        let ws = WorkspaceId("ws-meta-legacy".into());
        let meta_room = RoomKey::meta();

        let to_btree = |val: Value| -> BTreeMap<String, Value> {
            val.as_object()
                .unwrap()
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        };

        // Non-session rooms and giant unprojected fields must be ignored.
        hub.flock_put(&ws, &meta_room, &["e", "agent-001"], &Value::Bool(true))
            .unwrap();
        hub.flock_put(
            &ws,
            &meta_room,
            &["m", "agent-001", "machineId"],
            &json!("m1"),
        )
        .unwrap();
        hub.flock_put(
            &ws,
            &meta_room,
            &["e", "session-e-only"],
            &Value::Bool(true),
        )
        .unwrap();

        // Session with PR links, lifecycle override, unlinked tombstones, and large unprojected fields.
        write_session_meta_entry(
        &hub,
        &ws,
        "pr-active",
        true,
        &to_btree(json!({
            "machineId": "m1",
            "userId": "u-pr",
            "diffStats": { "big": "x".repeat(32 * 1024) },
            "summary": "y".repeat(16 * 1024),
            "pullRequests": [
                { "url": "https://github.com/org/repo/pull/10", "status": "open" },
                { "url": "https://github.com/org/repo/pull/11", "status": "open" }
            ],
            "prLink:https://github.com/org/repo/pull/10": { "k": "u", "o": "u", "t": 100.0 },
            "prLink:https://github.com/org/repo/pull/11": { "k": "l", "o": "s", "t": 101.0 },
            "prLifecycle:webhook:https://github.com/org/repo/pull/11": { "s": "merged", "u": 200 },
        })),
    )
    .unwrap();

        // Archived session owned by m1 with a PR must NOT appear in PR poll projection.
        write_session_meta_entry(
        &hub,
        &ws,
        "pr-archived",
        true,
        &to_btree(json!({
            "machineId": "m1",
            "isArchived": true,
            "linkedPullRequests": [{ "url": "https://github.com/org/repo/pull/12", "status": "open" }],
        })),
    )
    .unwrap();

        let active_maps = meta_scan::list_active_session_meta_fields_paged(&hub, &ws).unwrap();
        let active_ids: Vec<&str> = active_maps.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(active_ids, vec!["e-only", "pr-active", "pr-archived"]);

        let pr_sessions = meta_scan::list_machine_pr_poll_sessions(&hub, &ws, "m1").unwrap();
        assert_eq!(pr_sessions.len(), 1);
        let pr = &pr_sessions[0];
        assert_eq!(pr.session_id.0, "pr-active");
        assert_eq!(pr.owner_user_id.0, "u-pr");
        assert!(
            pr.unlinked_pr_keys
                .contains("https://github.com/org/repo/pull/10")
        );
        assert!(
            pr.pr_link_raw_keys
                .contains(&"https://github.com/org/repo/pull/11".to_string())
        );
        assert_eq!(
            pr.linked_pull_requests.len(),
            1,
            "unlinked PR #10 must be filtered"
        );
        let pr11 = pr
            .linked_pull_requests
            .iter()
            .find(|link| link.url == "https://github.com/org/repo/pull/11")
            .expect("pr 11 resolved");
        assert_eq!(pr11.status, "merged");
    }

    #[test]
    fn meta_scan_multipage_concurrent_writer_retries_without_dropping_sessions() {
        use std::collections::BTreeMap;
        use std::sync::Arc;
        let hub = Arc::new(LoroEngineHub::in_memory(MachineId("m1".into())));
        let ws = WorkspaceId("ws-meta-conc".into());

        // Seed 650 sessions (exceeds DEFAULT_FLOCK_PAGE_BUDGET of 512 rows).
        for idx in 0..650 {
            let sid = format!("bulk-{idx:04}");
            let mut fields = BTreeMap::new();
            fields.insert(
                "machineId".into(),
                json!(if idx % 2 == 0 { "m1" } else { "m2" }),
            );
            fields.insert("userId".into(), json!("u-bulk"));
            fields.insert("messageQueueUpdatedAt".into(), json!(1000 + idx as i64));
            write_session_meta_entry(&hub, &ws, &sid, true, &fields).unwrap();
        }

        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let writer_hub = Arc::clone(&hub);
        let writer_ws = ws.clone();
        let writer_stop = Arc::clone(&stop);
        let writer = std::thread::spawn(move || {
            let mut n = 0usize;
            while !writer_stop.load(std::sync::atomic::Ordering::Relaxed) && n < 40 {
                let mut fields = BTreeMap::new();
                fields.insert("machineId".into(), json!("m1"));
                fields.insert("userId".into(), json!("u-hot"));
                fields.insert("messageQueueUpdatedAt".into(), json!(9000 + n as i64));
                write_session_meta_entry(&writer_hub, &writer_ws, "bulk-hot", true, &fields)
                    .expect("concurrent writer update");
                n += 1;
                std::thread::yield_now();
            }
        });

        let mut ok_count = 0usize;
        for _ in 0..6 {
            match meta_scan::scan_machine_session_lifecycle(&hub, &ws, "m1") {
                Ok(scan) => {
                    ok_count += 1;
                    let owned_count = scan
                        .active
                        .iter()
                        .filter(|s| s.session_id.starts_with("bulk-") && s.session_id != "bulk-hot")
                        .count();
                    assert_eq!(
                        owned_count, 325,
                        "concurrent writes must never drop sessions"
                    );
                }
                Err(err) => {
                    assert_eq!(
                        err.kind,
                        lody_ports::PortErrorKind::Unavailable,
                        "retry-exhausted scan must fail closed as Unavailable, never return partial data"
                    );
                }
            }
        }
        assert!(ok_count >= 1, "expected at least one clean concurrent scan");

        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        writer.join().expect("writer thread");
    }

    #[test]
    fn meta_scan_concurrent_create_between_e_and_m_retries_and_never_tombstones_or_falls_back_to_torn_snapshot()
     {
        use std::collections::BTreeMap;
        let hub = LoroEngineHub::in_memory(MachineId("m1".into()));
        let ws = WorkspaceId("ws-meta-em-race".into());

        let mut baseline_fields = BTreeMap::new();
        baseline_fields.insert("machineId".into(), json!("m1"));
        baseline_fields.insert("userId".into(), json!("u1"));
        write_session_meta_entry(&hub, &ws, "s-base", true, &baseline_fields).unwrap();

        // Case A: Concurrent session create/restore committed right after `e` scan on attempt 0
        // (m_tx != e_tx). Attempt 1 must re-scan `e` and `m`, placing `s-restored` in `active`
        // and NEVER in `tombstoned`.
        let mut injected = false;
        let recovered = meta_scan::scan_machine_session_lifecycle_with_after_e_hook(
            &hub,
            &ws,
            "m1",
            |attempt| {
                if attempt == 0 && !injected {
                    injected = true;
                    let mut restored = BTreeMap::new();
                    restored.insert("machineId".into(), json!("m1"));
                    restored.insert("userId".into(), json!("u1"));
                    restored.insert(
                        "project".into(),
                        json!({
                            "kind": "local",
                            "localProjectId": "proj-live",
                            "path": "/tmp/live-repo",
                            "useWorktree": true,
                        }),
                    );
                    write_session_meta_entry(&hub, &ws, "s-restored", true, &restored)
                        .expect("inject restored session between e and m");
                }
            },
        )
        .expect("retry after transient e/m mismatch succeeds");
        assert!(injected);
        let active_ids: Vec<&str> = recovered
            .active
            .iter()
            .map(|s| s.session_id.as_str())
            .collect();
        assert_eq!(active_ids, vec!["s-base", "s-restored"]);
        assert!(
            recovered.tombstoned.is_empty(),
            "restored session created between e and m must never appear in tombstoned"
        );

        // Case B: Persistent commit between `e` and `m` on EVERY attempt must fail closed with
        // `Err(Unavailable)` rather than returning a torn final-attempt snapshot.
        let err = meta_scan::scan_machine_session_lifecycle_with_after_e_hook(
            &hub,
            &ws,
            "m1",
            |attempt| {
                let mut f = BTreeMap::new();
                f.insert("machineId".into(), json!("m1"));
                f.insert("userId".into(), json!("u1"));
                f.insert("messageQueueUpdatedAt".into(), json!(5000 + attempt as i64));
                write_session_meta_entry(&hub, &ws, &format!("s-storm-{attempt}"), true, &f)
                    .expect("inject commit on every attempt between e and m");
            },
        )
        .expect_err("persistent e/m mismatch must return Err(Unavailable), not torn snapshot");
        assert_eq!(err.kind, lody_ports::PortErrorKind::Unavailable);
    }

    #[test]
    fn hub_paged_scan_exhausting_page_conflicts_returns_unavailable_without_full_flock_scan() {
        use std::collections::BTreeMap;
        let hub = LoroEngineHub::in_memory(MachineId("m1".into()));
        let ws = WorkspaceId("ws-page-conflict".into());
        let meta_room = RoomKey::meta();

        for idx in 0..40 {
            let mut f = BTreeMap::new();
            f.insert("machineId".into(), json!("m1"));
            f.insert("userId".into(), json!("u1"));
            write_session_meta_entry(&hub, &ws, &format!("pg-{idx:02}"), true, &f).unwrap();
        }

        let mut seen = Vec::new();
        let mut mutation_seq = 0usize;
        let err = hub
            .flock_scan_range_raw_paged_with_budget(
                &ws,
                &meta_room,
                crate::hub::session_meta_range_query("m"),
                loro_repo_types::FlockReadBudget {
                    max_rows: 16,
                    max_bytes: 64 * 1024,
                },
                3,
                &mut seen,
                |rows| rows.clear(),
                |rows, entry| {
                    rows.push(entry.key);
                    Ok(())
                },
                || {
                    mutation_seq += 1;
                    hub.flock_put(
                        &ws,
                        &meta_room,
                        &["m", "session-pg-00", "messageQueueUpdatedAt"],
                        &json!(mutation_seq),
                    )
                    .expect("mutate between pages");
                },
            )
            .expect_err("exhausted page retries must fail closed without unbounded FlockScan");
        assert_eq!(err.kind, lody_ports::PortErrorKind::Unavailable);
        assert!(
            seen.is_empty(),
            "failed scan must reset partial buffer so no torn entries leak"
        );
    }

    #[test]
    fn parse_meta_session_info_extracts_gitlab_remote_without_setting_github_repo_full_name() {
        let fields: serde_json::Map<String, Value> = [
            ("machineId".to_string(), json!("m1")),
            ("repoFullName".to_string(), json!("group/sub/app")),
            (
                "project".to_string(),
                json!({
                    "kind": "gitlab",
                    "repoFullName": "group/sub/app",
                    "remoteRepo": {
                        "baseUrl": " https://gitlab.example.com:8443/ ",
                        "repoPath": " group/sub/app "
                    }
                }),
            ),
        ]
        .into_iter()
        .collect();
        let info = parse_meta_session_info("s-gl-1", &fields);
        assert_eq!(info.project_kind.as_deref(), Some("gitlab"));
        assert_eq!(info.repo_full_name, None);
        assert_eq!(
            info.gitlab_base_url.as_deref(),
            Some("https://gitlab.example.com:8443/")
        );
        assert_eq!(info.gitlab_repo_path.as_deref(), Some("group/sub/app"));
    }
}
