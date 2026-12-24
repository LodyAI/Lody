use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    DataPlaneSyncPort, EnginePort, MachineId, SessionId, SessionMetaSnapshot,
    SessionPullRequestLink, SessionRunStatus, UserId, WorkspaceId,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn snapshot(
    ws: &WorkspaceId,
    session_id: &SessionId,
    machine_id: &MachineId,
    user_id: &UserId,
    linked_pull_requests: Vec<SessionPullRequestLink>,
) -> SessionMetaSnapshot {
    SessionMetaSnapshot {
        workspace_id: ws.clone(),
        session_id: session_id.clone(),
        root_session_id: session_id.clone(),
        owner_user_id: user_id.clone(),
        owner_machine_id: machine_id.clone(),
        deleted: false,
        local_project_id: None,
        base_branch: None,
        title: None,
        status: SessionRunStatus::Idle,
        queue_paused: false,
        queued_count: 0,
        agent_config_id: None,
        agent_config_fingerprint: None,
        latest_user_msg_id: None,
        last_handled_user_msg_id: None,
        linked_pull_requests,
    }
}

#[test]
fn child_tabs_inherit_owner_pr_linkage_without_writing_it_to_child_meta() {
    let hub = LoroEngineHub::in_memory(MachineId("m_child_pr".into()));
    let ws = WorkspaceId("ws_child_pr".into());
    let machine_id = MachineId("m_child_pr".into());
    let user_id = UserId("u1".into());
    let owner_sid = SessionId("owner".into());
    let child_sid = SessionId("child".into());
    let pr_a = "https://github.com/org/repo/pull/7";
    let pr_b = "https://github.com/org/repo/pull/8";
    let engine = RepoEngineClient::new(hub.clone());
    engine
        .upsert_session_meta(&snapshot(
            &ws,
            &owner_sid,
            &machine_id,
            &user_id,
            vec![SessionPullRequestLink {
                url: pr_a.to_string(),
                status: "open".to_string(),
            }],
        ))
        .unwrap();
    engine
        .upsert_session_meta(&snapshot(
            &ws,
            &child_sid,
            &machine_id,
            &user_id,
            Vec::new(),
        ))
        .unwrap();
    let mut child_patch = BTreeMap::new();
    child_patch.insert(
        "parentSessionId".to_string(),
        Value::String(owner_sid.0.clone()),
    );
    DataPlaneSyncPort::update_loro_session_meta_fields(&*hub, &ws, &child_sid.0, &child_patch)
        .unwrap();

    let poll_sessions = DataPlaneSyncPort::list_machine_pr_poll_sessions(&*hub, &ws, &machine_id.0)
        .unwrap()
        .expect("machine PR poll projection");
    assert_eq!(poll_sessions.len(), 2);
    let child_poll = poll_sessions
        .iter()
        .find(|session| session.session_id == child_sid)
        .expect("child PR poll entry");
    assert_eq!(child_poll.parent_session_id.as_deref(), Some("owner"));
    assert!(child_poll.linked_pull_requests.is_empty());

    let expected_a = vec![SessionPullRequestLink {
        url: pr_a.to_string(),
        status: "open".to_string(),
    }];
    let child_snapshot = engine
        .list_session_metas(&ws)
        .unwrap()
        .into_iter()
        .find(|session| session.session_id == child_sid)
        .expect("child snapshot");
    assert!(child_snapshot.linked_pull_requests.is_empty());

    let child_meta = engine
        .read_session_meta(&ws, &child_sid)
        .unwrap()
        .expect("child meta");
    assert!(child_meta.linked_pull_requests.is_empty());
    assert_eq!(
        engine
            .read_effective_linked_pull_requests(&ws, &child_sid)
            .unwrap(),
        Some(expected_a)
    );

    // A read-modify-write round trip must not copy the owner's links into the child's writable meta.
    let mut round_trip = child_meta;
    round_trip.queue_paused = true;
    engine.upsert_session_meta(&round_trip).unwrap();

    let mut owner_meta = engine
        .read_session_meta(&ws, &owner_sid)
        .unwrap()
        .expect("owner meta");
    owner_meta.linked_pull_requests = vec![SessionPullRequestLink {
        url: pr_b.to_string(),
        status: "open".to_string(),
    }];
    engine.upsert_session_meta(&owner_meta).unwrap();

    let expected_b = vec![SessionPullRequestLink {
        url: pr_b.to_string(),
        status: "open".to_string(),
    }];
    assert_eq!(
        engine
            .read_effective_linked_pull_requests(&ws, &child_sid)
            .unwrap(),
        Some(expected_b)
    );
    assert!(
        engine
            .read_session_meta(&ws, &child_sid)
            .unwrap()
            .expect("child meta")
            .linked_pull_requests
            .is_empty()
    );
    let child_fields = DataPlaneSyncPort::read_session_meta_fields_map(&*hub, &ws, &child_sid.0)
        .unwrap()
        .expect("child fields");
    assert_eq!(child_fields.get("pullRequests"), Some(&json!([])));
}

#[test]
fn pr_poll_projection_keeps_discovery_sessions_and_ignores_base_branch_only() {
    let mid = MachineId("m1".into());
    let uid = UserId("u1".into());
    let hub = LoroEngineHub::in_memory(mid.clone());
    let engine = RepoEngineClient::new(hub.clone());
    let ws = WorkspaceId("ws-pr-discover".into());
    let seed = |sid: &str, val: Value| {
        engine
            .upsert_session_meta(&snapshot(
                &ws,
                &SessionId(sid.into()),
                &mid,
                &uid,
                Vec::new(),
            ))
            .unwrap();
        let map: BTreeMap<String, Value> = val
            .as_object()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        DataPlaneSyncPort::update_loro_session_meta_fields(&*hub, &ws, sid, &map).unwrap();
    };

    seed(
        "gh-branch-only",
        json!({
            "machineId": "m1",
            "userId": "u1",
            "branchName": "feat/discover-gh",
            "baseBranch": "main",
            "project": { "kind": "github", "repoFullName": "acme/widget" }
        }),
    );
    seed(
        "proj-group",
        json!({
            "machineId": "m1",
            "userId": "u1",
            "baseBranch": "main",
            "projectRun": {
                "members": {
                    "api": {
                        "branch": "feat/api-mr",
                        "remoteRepo": {
                            "provider": "gitlab",
                            "baseUrl": "https://gitlab.example.com/",
                            "repoPath": "grp/api"
                        }
                    },
                    "web": {
                        "branch": "feat/web-pr",
                        "src": { "kind": "github", "repoFullName": "acme/web" }
                    },
                    "no-branch": {
                        "baseBranch": "main",
                        "src": { "kind": "github", "repoFullName": "acme/skip" }
                    }
                }
            }
        }),
    );
    seed(
        "base-only",
        json!({
            "machineId": "m1",
            "userId": "u1",
            "baseBranch": "main",
            "project": { "kind": "github", "repoFullName": "acme/widget" }
        }),
    );
    seed(
        "local-branch",
        json!({
            "machineId": "m1",
            "userId": "u1",
            "branchName": "feat/local-mr",
            "project": { "kind": "local", "localProjectId": "lp-1" }
        }),
    );

    let rows = DataPlaneSyncPort::list_machine_pr_poll_sessions(&*hub, &ws, "m1")
        .unwrap()
        .expect("projection");
    let ids: Vec<&str> = rows.iter().map(|r| r.session_id.0.as_str()).collect();
    assert_eq!(ids, vec!["gh-branch-only", "local-branch", "proj-group"]);

    let gh = rows
        .iter()
        .find(|r| r.session_id.0 == "gh-branch-only")
        .unwrap();
    assert_eq!(gh.discovery_repos.len(), 1);
    assert_eq!(gh.discovery_repos[0].provider, "github");
    assert_eq!(gh.discovery_repos[0].repo_path, "acme/widget");
    assert_eq!(gh.discovery_repos[0].branch, "feat/discover-gh");

    let grp = rows
        .iter()
        .find(|r| r.session_id.0 == "proj-group")
        .unwrap();
    assert_eq!(grp.discovery_repos.len(), 2);
    let api = grp
        .discovery_repos
        .iter()
        .find(|r| r.member_id.as_deref() == Some("api"))
        .unwrap();
    assert_eq!(api.provider, "gitlab");
    assert_eq!(api.base_url, "https://gitlab.example.com");
    assert_eq!(api.repo_path, "grp/api");
    assert_eq!(api.branch, "feat/api-mr");

    let local = rows
        .iter()
        .find(|r| r.session_id.0 == "local-branch")
        .unwrap();
    assert_eq!(local.local_project_id.as_deref(), Some("lp-1"));
    assert_eq!(local.discovery_branch.as_deref(), Some("feat/local-mr"));
}
