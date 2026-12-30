use super::*;
use lody_ports::{PortResult, SessionForkDisposition, SessionForkErrorCode, UserId};
use parking_lot::Mutex;
use std::collections::HashMap;

struct MockForkPort {
    calls: Arc<Mutex<Vec<SessionForkSpec>>>,
    dirty_conflict: bool,
}

impl SessionForkPort for MockForkPort {
    fn fork_session(
        &self,
        _caller: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        spec: &SessionForkSpec,
    ) -> PortResult<SessionForkResponse> {
        self.calls.lock().push(spec.clone());
        if self.dirty_conflict {
            let mut resp = SessionForkResponse::failure(
                &spec.source_session_id,
                &spec.target_session_id,
                SessionForkErrorCode::SourceWorktreeDirty,
                "dirty worktree",
            );
            resp.disposition = Some(SessionForkDisposition::ConfirmationRequired);
            resp.reason = Some("SOURCE_WORKTREE_DIRTY".to_string());
            return Ok(resp);
        }
        Ok(SessionForkResponse::completed(
            &spec.source_session_id,
            &spec.target_session_id,
            Vec::new(),
        ))
    }
}

#[test]
fn fork_spec_rejects_forged_owner_invalid_target_private_and_bad_placement() {
    let valid_target = SessionId("550e8400-e29b-41d4-a716-446655440000".to_string());
    let src = SessionId("s-source".to_string());

    // Forged `requestedByUserId` rejected by `deny_unknown_fields`.
    assert!(
        serde_json::from_value::<BranchRequest>(json!({
            "op": "fork",
            "sourceSessionId": "s-source",
            "sourceTurnId": "t-1",
            "targetSessionId": valid_target.0,
            "requestedByUserId": "attacker"
        }))
        .is_err()
    );

    // Non-UUIDv4 target, self-fork, private session, and side-panel+new-worktree all rejected.
    assert_eq!(
        build_fork_spec(
            &src,
            "t-1",
            &SessionId("not-uuid".into()),
            "local:u",
            None,
            None
        ),
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        build_fork_spec(&valid_target, "t-1", &valid_target, "local:u", None, None),
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        build_fork_spec(
            &SessionId("ps1_secret".into()),
            "t-1",
            &valid_target,
            "local:u",
            None,
            None
        ),
        Err(Error::Unauthorized)
    );
    assert_eq!(
        build_fork_spec(
            &src,
            "t-1",
            &valid_target,
            "local:u",
            Some(TargetContextInput::NewWorktree {
                acknowledge_dirty_source: false
            }),
            Some("side-panel")
        ),
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        build_fork_spec(
            &src,
            "t-1",
            &valid_target,
            "local:u",
            Some(TargetContextInput::NewSession),
            Some("side-panel")
        ),
        Err(Error::InvalidRequest)
    );

    let spec = build_fork_spec(
        &src,
        "t-1",
        &valid_target,
        "local:owner",
        Some(TargetContextInput::Shared),
        Some("side-panel"),
    )
    .expect("valid fork spec");
    assert_eq!(spec.requested_by_user_id, "local:owner");
    assert!(spec.side_panel_placement);
}

#[tokio::test]
async fn execute_fork_enters_handle_and_preserves_confirmation_required_response() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let fork: Arc<dyn SessionForkPort> = Arc::new(MockForkPort {
        calls: Arc::clone(&calls),
        dirty_conflict: true,
    });
    let spec = build_fork_spec(
        &SessionId("s-src".into()),
        "turn-1",
        &SessionId("550e8400-e29b-41d4-a716-446655440000".into()),
        "local:owner",
        Some(TargetContextInput::NewWorktree {
            acknowledge_dirty_source: false,
        }),
        None,
    )
    .expect("spec");
    let handle = tokio::runtime::Handle::current();
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId("local:owner".to_string())),
    };
    let resp = tokio::task::spawn_blocking(move || {
        execute_fork(fork, handle, caller, WorkspaceId("lw_1".into()), spec)
    })
    .await
    .expect("join")
    .expect("fork response");

    assert!(!resp.success);
    assert_eq!(
        resp.disposition,
        Some(SessionForkDisposition::ConfirmationRequired)
    );
    assert_eq!(resp.reason.as_deref(), Some("SOURCE_WORKTREE_DIRTY"));
    assert_eq!(calls.lock().len(), 1);
    assert_eq!(calls.lock()[0].requested_by_user_id, "local:owner");
}

#[test]
fn relations_hide_foreign_titles_and_report_children_unavailable() {
    let mut store: HashMap<String, Map<String, Value>> = HashMap::new();
    store.insert(
        "s-child".to_string(),
        json!({
            "userId": "local:owner",
            "parentSessionId": "s-parent",
            "openedBySessionId": "s-foreign",
            "openedByRootSessionId": "s-deleted"
        })
        .as_object()
        .expect("obj")
        .clone(),
    );
    store.insert(
        "s-parent".to_string(),
        json!({ "userId": "local:owner", "title": "Root Title", "isArchived": false })
            .as_object()
            .expect("obj")
            .clone(),
    );
    store.insert(
        "s-foreign".to_string(),
        json!({ "userId": "local:other", "title": "Secret Title", "isArchived": false })
            .as_object()
            .expect("obj")
            .clone(),
    );

    let out = project_relations(
        "s-child",
        store.get("s-child").expect("child"),
        |id| Ok(store.get(id).cloned()),
        |_, m| m.get("userId").and_then(Value::as_str) == Some("local:owner"),
    )
    .expect("relations");

    assert_eq!(out["parentSessionId"]["title"], "Root Title");
    assert_eq!(out["parentSessionId"]["accessible"], true);
    assert_eq!(out["openedBySessionId"]["exists"], true);
    assert_eq!(out["openedBySessionId"]["accessible"], false);
    assert!(out["openedBySessionId"].get("title").is_none());
    assert_eq!(out["openedByRootSessionId"]["exists"], false);
    assert_eq!(out["childrenAvailable"], false);
    assert!(out["children"].is_null());
}

#[test]
fn set_parent_normalizes_child_tab_rejects_cycles_and_allows_detach() {
    let mut store: HashMap<String, Map<String, Value>> = HashMap::new();
    let put = |map: &mut HashMap<String, Map<String, Value>>, id: &str, val: Value| {
        map.insert(id.to_string(), val.as_object().expect("obj").clone());
    };
    put(&mut store, "a", json!({ "userId": "local:owner" }));
    put(
        &mut store,
        "a-tab",
        json!({ "userId": "local:owner", "parentSessionId": "a" }),
    );
    put(
        &mut store,
        "b",
        json!({ "userId": "local:owner", "parentConversationId": "a" }),
    );
    put(
        &mut store,
        "arch",
        json!({ "userId": "local:owner", "isArchived": true }),
    );

    let lookup = |id: &str| Ok(store.get(id).cloned());
    let visible = |_: &str, m: &Map<String, Value>| {
        m.get("userId").and_then(Value::as_str) == Some("local:owner")
    };

    // Child tab target normalizes to its root `a`.
    assert_eq!(
        resolve_set_parent_target(
            "b",
            &store["b"],
            Some(&SessionId("a-tab".into())),
            lookup,
            visible
        ),
        Ok(Some("a".to_string()))
    );
    // Self-parent, cycle (`a -> b -> a`), child-tab source, and archived target all rejected.
    assert_eq!(
        resolve_set_parent_target(
            "a",
            &store["a"],
            Some(&SessionId("a".into())),
            lookup,
            visible
        ),
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        resolve_set_parent_target(
            "a",
            &store["a"],
            Some(&SessionId("b".into())),
            lookup,
            visible
        ),
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        resolve_set_parent_target(
            "a-tab",
            &store["a-tab"],
            Some(&SessionId("b".into())),
            lookup,
            visible
        ),
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        resolve_set_parent_target(
            "b",
            &store["b"],
            Some(&SessionId("arch".into())),
            lookup,
            visible
        ),
        Err(Error::InvalidRequest)
    );
    // Explicit detach (`null`) returns `Ok(None)`.
    assert_eq!(
        resolve_set_parent_target("b", &store["b"], None, lookup, visible),
        Ok(None)
    );
}
