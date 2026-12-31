use super::*;
use crate::next::source::Cursors;
use lody_app::McpStructuredError;
use lody_app_protocol::next::{SessionFilter, SessionGroup, SessionSort};
use std::collections::BTreeMap;

fn base_session(title: &str) -> Map<String, Value> {
    json!({
        "title": title,
        "status": { "type": "idle" },
        "isArchived": false,
        "userId": "local:owner",
        "machineId": "m-1",
        "historyBackend": "roost",
    })
    .as_object()
    .unwrap()
    .clone()
}

fn empty_children() -> Value {
    json!({ "coverage": "complete", "items": [] })
}

fn map_lookup(
    sessions: &BTreeMap<String, Map<String, Value>>,
) -> impl Fn(&str) -> Result<Map<String, Value>, Error> + '_ {
    move |id| sessions.get(id).cloned().ok_or(Error::Unauthorized)
}

fn empty_filter() -> SessionFilter {
    SessionFilter {
        search: String::new(),
        archived: false,
        project_id: None,
        machine_id: None,
        status: None,
        unread_only: false,
    }
}

fn project_visible(id: &str, meta: &Map<String, Value>) -> Option<list::ProjectedRow> {
    if !list::visible(id, meta, "local:owner", "m-1") {
        return None;
    }
    list::ProjectedRow::from_meta(id, meta)
}

#[test]
fn request_validation_rejects_mutations_forged_scope_and_bad_bounds() {
    let ok = |v: Value| parse::<RelationsRequest>(v).and_then(RelationsRequest::validate);
    assert!(ok(json!({ "op": "get", "sessionId": "s-1" })).is_ok());
    assert!(
        ok(json!({ "op": "children", "sessionId": "s-1", "limit": 20, "cursor": "tok" })).is_ok()
    );
    assert!(
        ok(json!({
            "op": "delegations",
            "sessionId": "s-1",
            "state": "active",
            "limit": 20,
            "cursor": "cur-1"
        }))
        .is_ok()
    );

    for bad in [
        json!({ "op": "setParent", "sessionId": "s-1", "parentId": "s-2" }),
        json!({ "op": "listChildren", "sessionId": "s-1" }),
        json!({ "op": "get", "sessionId": "s-1", "workspaceId": "lw_other" }),
        json!({ "op": "children", "sessionId": "s-1", "machineId": "m-other" }),
        json!({ "op": "children", "sessionId": "s-1", "limit": 0 }),
        json!({ "op": "children", "sessionId": "s-1", "limit": 21 }),
        json!({ "op": "children", "sessionId": "s-1", "cursor": " bad " }),
        json!({ "op": "delegations", "sessionId": "s-1", "batchId": "b-1" }),
        json!({ "op": "get", "sessionId": " s-1 " }),
        json!({ "op": "get", "sessionId": "s\n1" }),
        json!({ "op": "delegations", "sessionId": "s-1", "limit": 0 }),
        json!({ "op": "delegations", "sessionId": "s-1", "limit": 21 }),
        json!({ "op": "delegations", "sessionId": "s-1", "state": "pending" }),
        json!({
            "op": "delegations",
            "sessionId": "s-1",
            "cursor": "x".repeat(MAX_CURSOR_BYTES + 1)
        }),
    ] {
        assert!(
            matches!(ok(bad.clone()), Err(Error::InvalidRequest)),
            "{bad}"
        );
    }
}

#[test]
fn resolves_physical_explicit_detached_and_provenance_without_leaking_missing_nodes() {
    let mut sessions = BTreeMap::new();
    let mut root = base_session("Root");
    root.insert("collaborationStopped".to_owned(), json!(true));
    sessions.insert("root".to_owned(), root);

    let mut explicit = base_session("Explicit Child");
    explicit.insert("parentConversationId".to_owned(), json!("root"));
    explicit.insert("openedBySessionId".to_owned(), json!("deleted-opener"));
    explicit.insert("openedByRootSessionId".to_owned(), json!("root"));
    let view =
        build_relations_view("exp", 9, &explicit, empty_children(), map_lookup(&sessions)).unwrap();
    assert_eq!(view["parentSource"], json!("explicit"));
    assert_eq!(view["parentConversation"]["id"], json!("root"));
    assert_eq!(view["parentConversation"]["navigable"], json!(true));
    assert_eq!(
        view["openedBy"],
        json!({ "status": "unavailable", "navigable": false })
    );
    assert_eq!(view["openedByNavigable"], json!(false));
    assert_eq!(view["openedByRoot"]["id"], json!("root"));
    assert_eq!(
        view["runnable"]["effectiveCollaborationStopped"],
        json!(true)
    );
    assert_eq!(
        view["runnable"]["collaborationStoppedCoverage"],
        json!("complete")
    );
    assert_eq!(view["runnable"]["canSend"], json!(false));
    assert_eq!(view["runnable"]["canSetParent"], json!(true));
    assert_eq!(view["children"]["coverage"], json!("complete"));

    // Detached preserves provenance check, and missing root disables openedBy navigation.
    let mut detached = base_session("Detached");
    detached.insert("parentConversationId".to_owned(), Value::Null);
    detached.insert("openedBySessionId".to_owned(), json!("root"));
    detached.insert("openedByRootSessionId".to_owned(), json!("missing-root"));
    let d_view = build_relations_view(
        "det",
        10,
        &detached,
        empty_children(),
        map_lookup(&sessions),
    )
    .unwrap();
    assert_eq!(d_view["parentSource"], json!("detached"));
    assert!(d_view.get("parentConversation").is_none());
    assert_eq!(d_view["openedBy"]["status"], json!("available"));
    assert_eq!(d_view["openedBy"]["navigable"], json!(false));
    assert_eq!(
        d_view["openedByRoot"],
        json!({ "status": "unavailable", "navigable": false })
    );
    assert_eq!(d_view["openedByNavigable"], json!(false));
    assert_eq!(
        d_view["runnable"]["effectiveCollaborationStopped"],
        json!(false)
    );

    // Contained tab takes precedence over logical parent and cannot archive or reparent.
    let mut tab = base_session("Tab");
    tab.insert("parentSessionId".to_owned(), json!("root"));
    tab.insert("parentConversationId".to_owned(), json!("other"));
    let t_view =
        build_relations_view("tab", 11, &tab, empty_children(), map_lookup(&sessions)).unwrap();
    assert_eq!(t_view["parentSource"], json!("physical"));
    assert_eq!(t_view["parentSession"]["id"], json!("root"));
    assert_eq!(t_view["runnable"]["isRoot"], json!(false));
    assert_eq!(t_view["runnable"]["canArchive"], json!(false));
    assert_eq!(t_view["runnable"]["canSetParent"], json!(false));
}

#[test]
fn detects_cycles_bounds_depth_and_marks_partial_stopped_coverage() {
    let mut sessions = BTreeMap::new();
    let mut a = base_session("A");
    a.insert("parentConversationId".to_owned(), json!("b"));
    let mut b = base_session("B");
    b.insert("parentConversationId".to_owned(), json!("a"));
    sessions.insert("a".to_owned(), a.clone());
    sessions.insert("b".to_owned(), b);
    let cyc = build_relations_view("a", 1, &a, empty_children(), map_lookup(&sessions)).unwrap();
    assert_eq!(cyc["cycleDetected"], json!(true));
    assert_eq!(cyc["ancestors"].as_array().unwrap().len(), 1);

    let mut hidden_parent = base_session("Child");
    hidden_parent.insert("parentConversationId".to_owned(), json!("secret-other"));
    let h_view = build_relations_view(
        "c",
        2,
        &hidden_parent,
        empty_children(),
        map_lookup(&sessions),
    )
    .unwrap();
    assert_eq!(
        h_view["ancestors"][0],
        json!({ "status": "unavailable", "navigable": false })
    );
    assert_eq!(
        h_view["runnable"]["collaborationStoppedCoverage"],
        json!("partial")
    );

    let mut chain = BTreeMap::new();
    for i in 0..=20 {
        let mut s = base_session(&format!("S{i}"));
        if i > 0 {
            s.insert(
                "parentConversationId".to_owned(),
                json!(format!("n{}", i - 1)),
            );
        }
        chain.insert(format!("n{i}"), s);
    }
    let deep = build_relations_view(
        "n20",
        3,
        &chain["n20"],
        empty_children(),
        map_lookup(&chain),
    )
    .unwrap();
    assert_eq!(deep["ancestorsTruncated"], json!(true));
    assert_eq!(
        deep["ancestors"].as_array().unwrap().len(),
        MAX_ANCESTOR_DEPTH
    );
    assert_eq!(
        deep["runnable"]["collaborationStoppedCoverage"],
        json!("partial")
    );
}

#[test]
fn delegations_redact_unauthorized_targets_strip_payloads_and_preserve_unknown_states() {
    let mut sessions = BTreeMap::new();
    sessions.insert("s-visible".to_owned(), base_session("Visible Target"));

    let raw = json!({
        "operations": [
            {
                "id": "op-1",
                "kind": "session_chat",
                "state": "future_state_v7",
                "createdAt": "2026-12-30T00:00:00.000Z",
                "items": [
                    {
                        "status": "awaiting_v2",
                        "target": { "sessionId": "s-visible", "userTurnId": "t-1" },
                        "output": { "text": "SECRET_PAYLOAD" },
                        "error": { "message": "SECRET_ERROR" }
                    },
                    {
                        "status": "accepted",
                        "target": { "sessionId": "s-foreign-machine" },
                        "output": { "text": "NEVER_EXPOSE" }
                    }
                ]
            }
        ],
        "nextCursor": "cur-2"
    });
    let out = project_delegations_response(
        "s-1",
        AppResponse::McpOrchestration(McpOrchestrationOutcome::Json { payload: raw }),
        map_lookup(&sessions),
    )
    .unwrap();
    let encoded = out.to_string();
    assert!(!encoded.contains("SECRET_PAYLOAD"));
    assert!(!encoded.contains("SECRET_ERROR"));
    assert!(!encoded.contains("NEVER_EXPOSE"));
    assert!(!encoded.contains("s-foreign-machine"));
    assert_eq!(out["ok"], json!(true));
    assert_eq!(out["nextCursor"], json!("cur-2"));
    assert_eq!(out["delegations"][0]["state"], json!("future_state_v7"));
    let targets = out["delegations"][0]["targets"].as_array().unwrap();
    assert_eq!(targets[0]["accessible"], json!(true));
    assert_eq!(targets[0]["sessionId"], json!("s-visible"));
    assert_eq!(targets[0]["status"], json!("awaiting_v2"));
    assert_eq!(
        targets[1],
        json!({
            "status": "accepted",
            "accessible": false,
            "navigable": false,
        })
    );

    let err_out = project_delegations_response(
        "s-1",
        AppResponse::McpOrchestration(McpOrchestrationOutcome::Error {
            error: McpStructuredError::new("DENIED", format!("bad\n{}", "e".repeat(400)), false),
        }),
        map_lookup(&sessions),
    )
    .unwrap();
    assert_eq!(err_out["ok"], json!(false));
    assert!(err_out["error"].as_str().unwrap().len() <= MAX_ERROR_BYTES);
    assert!(!err_out["error"].as_str().unwrap().contains('\n'));
}

#[test]
fn runnable_reflects_pending_work_stop_archive_and_restore_rules() {
    let sessions = BTreeMap::new();
    let mut active = base_session("Working");
    active.insert("processingUserMsgId".to_owned(), json!("turn-1"));
    let view =
        build_relations_view("w", 4, &active, empty_children(), map_lookup(&sessions)).unwrap();
    assert_eq!(view["session"]["activeTurnId"], json!("turn-1"));
    assert_eq!(view["runnable"]["hasPendingWork"], json!(true));
    assert_eq!(view["runnable"]["canStop"], json!(true));
    assert_eq!(view["runnable"]["canArchive"], json!(false));
    assert_eq!(view["runnable"]["canRestore"], json!(false));

    let mut arch = base_session("Archived");
    arch.insert("isArchived".to_owned(), json!(true));
    let a_view =
        build_relations_view("ar", 5, &arch, empty_children(), map_lookup(&sessions)).unwrap();
    assert_eq!(a_view["runnable"]["canSend"], json!(false));
    assert_eq!(a_view["runnable"]["canArchive"], json!(false));
    assert_eq!(a_view["runnable"]["canRestore"], json!(true));
    assert_eq!(a_view["runnable"]["canSetParent"], json!(false));
}

#[test]
fn children_index_excludes_top_level_tracks_moves_deletes_and_filters_foreign_sessions() {
    let mut catalog = list::Catalog::default();
    let root_a = base_session("Parent A");
    let root_b = base_session("Parent B");

    let mut tab_1 = base_session("Tab 1");
    tab_1.insert("parentSessionId".to_owned(), json!("p-a"));
    tab_1.insert("parentConversationId".to_owned(), json!("p-b")); // physical wins

    let mut log_2 = base_session("Logical 2");
    log_2.insert("parentConversationId".to_owned(), json!("p-a"));

    let mut foreign_machine = base_session("Foreign Machine");
    foreign_machine.insert("parentSessionId".to_owned(), json!("p-a"));
    foreign_machine.insert("machineId".to_owned(), json!("m-other"));

    let mut foreign_owner = base_session("Foreign Owner");
    foreign_owner.insert("parentConversationId".to_owned(), json!("p-a"));
    foreign_owner.insert("userId".to_owned(), json!("local:other"));

    let mut self_loop = base_session("Self Loop");
    self_loop.insert("parentConversationId".to_owned(), json!("c-self"));

    catalog.advance_with_children(
        1,
        vec![
            ("p-a".into(), project_visible("p-a", &root_a)),
            ("p-b".into(), project_visible("p-b", &root_b)),
            ("c-1".into(), project_visible("c-1", &tab_1)),
            ("c-2".into(), project_visible("c-2", &log_2)),
            ("c-fm".into(), project_visible("c-fm", &foreign_machine)),
            ("c-fo".into(), project_visible("c-fo", &foreign_owner)),
            ("c-self".into(), project_visible("c-self", &self_loop)),
        ],
    );

    // Top-level list contains ONLY p-a and p-b.
    let (top, _) = catalog
        .select(empty_filter(), SessionSort::Title, SessionGroup::None)
        .unwrap();
    assert_eq!(top.rows.len(), 2);

    // First page with limit=1 paginates cleanly and ignores foreign/self-loop entries.
    let (rev1, page1, more1) = catalog.children_page("p-a", None, 1).unwrap();
    assert_eq!(rev1, 1);
    assert!(more1);
    assert_eq!(page1.len(), 1);
    assert_eq!(page1[0].id, "c-1");
    assert_eq!(page1[0].kind, list::ChildKind::Physical);

    // Unrelated update to p-b does NOT invalidate p-a's child cursor.
    let mut b_edit = root_b.clone();
    b_edit.insert("title".to_owned(), json!("Parent B2"));
    catalog.advance_with_children(2, vec![("p-b".into(), project_visible("p-b", &b_edit))]);
    let (rev2, page2, more2) = catalog
        .children_page("p-a", Some((rev1, "c-1")), 1)
        .unwrap();
    assert_eq!(rev2, 1);
    assert!(!more2);
    assert_eq!(page2.len(), 1);
    assert_eq!(page2[0].id, "c-2");
    assert_eq!(page2[0].kind, list::ChildKind::Logical);

    // Moving c-1 from p-a -> p-b invalidates p-a's old cursor and populates p-b.
    let mut moved = tab_1.clone();
    moved.insert("parentSessionId".to_owned(), json!("p-b"));
    catalog.advance_with_children(3, vec![("c-1".into(), project_visible("c-1", &moved))]);
    assert!(matches!(
        catalog.children_page("p-a", Some((rev1, "c-1")), 1),
        Err(Error::Stale)
    ));
    let (rev_b, pb_items, _) = catalog.children_page("p-b", None, 10).unwrap();
    assert_eq!(rev_b, 3);
    assert_eq!(pb_items.len(), 1);
    assert_eq!(pb_items[0].id, "c-1");

    // Revoking (deleting) c-2 empties p-a and invalidates any prior cursor.
    catalog.advance_with_children(4, vec![("c-2".into(), None)]);
    let (_, pa_empty, pa_more) = catalog.children_page("p-a", None, 10).unwrap();
    assert!(pa_empty.is_empty());
    assert!(!pa_more);
    assert!(matches!(
        catalog.children_page("p-a", Some((rev1, "c-2")), 1),
        Err(Error::Stale)
    ));

    // Detaching c-1 restores it to top-level and removes it from p-b.
    let mut detached = base_session("Detached Tab");
    detached.insert("parentConversationId".to_owned(), Value::Null);
    catalog.advance_with_children(5, vec![("c-1".into(), project_visible("c-1", &detached))]);
    assert!(catalog.children_page("p-b", None, 10).unwrap().1.is_empty());
    let (top2, _) = catalog
        .select(empty_filter(), SessionSort::Title, SessionGroup::None)
        .unwrap();
    assert_eq!(top2.rows.len(), 3);
}

#[test]
fn child_cursors_are_opaque_scoped_and_live_verification_fails_closed() {
    let mut cursors = Cursors::default();
    let tok_a = cursors.remember_child_with("p-a", 7, "c-1", || {
        uuid::Uuid::new_v4().simple().to_string()
    });
    assert_ne!(tok_a, "c-1"); // never exposes raw child ID in cursor token
    assert_eq!(
        cursors.remember_child_with("p-a", 7, "c-1", || {
            uuid::Uuid::new_v4().simple().to_string()
        }),
        tok_a
    );
    assert_eq!(cursors.seek_child("p-a", &tok_a), Ok((7, "c-1".to_owned())));
    // Guessing a child ID or replaying across parents fails closed with Stale.
    assert_eq!(cursors.seek_child("p-a", "c-1"), Err(Error::Stale));
    assert_eq!(cursors.seek_child("p-b", &tok_a), Err(Error::Stale));
    cursors.clear();
    assert_eq!(cursors.seek_child("p-a", &tok_a), Err(Error::Stale));

    let raw_entry = list::ChildEntry {
        id: "c-1".to_owned(),
        parent_id: "p-a".to_owned(),
        kind: list::ChildKind::Physical,
        title: "Tab 1".to_owned(),
        status: "idle".to_owned(),
        archived: false,
        is_tab_closed: false,
        collaboration_stopped: false,
    };
    let mut sessions = BTreeMap::new();
    let mut child = base_session("Tab 1");
    child.insert("parentSessionId".to_owned(), json!("p-a"));
    sessions.insert("c-1".to_owned(), child.clone());
    let ok = verify_live_children("p-a", vec![raw_entry.clone()], &map_lookup(&sessions)).unwrap();
    assert_eq!(ok[0]["id"], json!("c-1"));
    assert_eq!(ok[0]["kind"], json!("physical"));

    // Moved child fails live verification with Stale (no leaked metadata).
    child.insert("parentSessionId".to_owned(), json!("p-b"));
    sessions.insert("c-1".to_owned(), child);
    assert_eq!(
        verify_live_children("p-a", vec![raw_entry.clone()], &map_lookup(&sessions)),
        Err(Error::Stale)
    );

    // Revoked / deleted / foreign child fails live verification with Stale.
    sessions.clear();
    assert_eq!(
        verify_live_children("p-a", vec![raw_entry], &map_lookup(&sessions)),
        Err(Error::Stale)
    );
}
