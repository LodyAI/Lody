#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::{
    collect_workspace_gitlab_mr_poll_targets, parse_gitlab_mr_url, parse_graphql_mr_node,
    parse_rest_mr_item, poll_gitlab_targets,
};
use crate::app_service::git_hosts::store::GitHostStore;
use crate::app_service::git_hosts::types::{
    GitHostAuthMode, GitHostKind, GitHostUpsertInput, GitLabInstanceConfig,
};
use crate::{DaemonDependencies, DaemonRuntime, WorkspaceSecurityMode};
use lody_app::{LocalProjectRecord, MachineId, PortResult, SessionId, WorkspaceId};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_kernel::pull_request_checkpoint_id;
use lody_ports::{
    AutomationStorePort, AutomationWorkspaceScope, ClockPort, DataPlaneSyncPort,
    LocalProjectGitSummary, LocalProjectId, PrPollerStorePort, ProjectStorePort, RemoteRepoRef,
    SequentialIdGenerator, VirtualClock,
};
use lody_sqlite::{SqliteAutomationStore, SqliteDataLayout, SqlitePrPollerStore};
use lody_worktree::GitWorktreeManager;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[derive(Clone)]
struct SyncTrackingProjects {
    records: Arc<Mutex<BTreeMap<LocalProjectId, LocalProjectRecord>>>,
    sync_calls: Arc<AtomicUsize>,
    synced_tx: Arc<tokio::sync::watch::Sender<usize>>,
}

impl SyncTrackingProjects {
    fn new() -> Self {
        let (synced_tx, _) = tokio::sync::watch::channel(0usize);
        Self {
            records: Arc::new(Mutex::new(BTreeMap::new())),
            sync_calls: Arc::new(AtomicUsize::new(0)),
            synced_tx: Arc::new(synced_tx),
        }
    }
}

impl ProjectStorePort for SyncTrackingProjects {
    fn for_workspace(&self, _workspace_id: &WorkspaceId) -> Option<Box<dyn ProjectStorePort>> {
        Some(Box::new(self.clone()))
    }
    fn register_project(&self, name: &str, root: &Path) -> PortResult<LocalProjectRecord> {
        let rec = LocalProjectRecord {
            project_id: LocalProjectId(name.to_owned()),
            name: name.to_owned(),
            root_path: root.to_path_buf(),
            git_summary: None,
        };
        self.records
            .lock()
            .insert(rec.project_id.clone(), rec.clone());
        Ok(rec)
    }
    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(self.records.lock().values().cloned().collect())
    }
    fn get_project(&self, id: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(self.records.lock().get(id).cloned())
    }
    fn sync_project_git_summary(
        &self,
        project_id: &LocalProjectId,
        summary: &LocalProjectGitSummary,
    ) -> PortResult<bool> {
        let count = self.sync_calls.fetch_add(1, Ordering::SeqCst) + 1;
        let changed = {
            let mut guard = self.records.lock();
            match guard.get_mut(project_id) {
                Some(rec) if rec.git_summary.as_ref() != Some(summary) => {
                    rec.git_summary = Some(summary.clone());
                    true
                }
                _ => false,
            }
        };
        self.synced_tx.send_replace(count);
        Ok(changed)
    }
}

async fn spawn_fake_server(
    handler: impl Fn(&str, &str, Option<&str>) -> (u16, Vec<(&'static str, String)>, String)
    + Send
    + Sync
    + 'static,
) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let handler = Arc::new(handler);
    let task = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let h = Arc::clone(&handler);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let Ok(n) = stream.read(&mut buf).await else {
                    return;
                };
                if n == 0 {
                    return;
                }
                let raw = String::from_utf8_lossy(&buf[..n]);
                let mut lines = raw.lines();
                let first = lines.next().unwrap_or("");
                let mut parts = first.split_whitespace();
                let method = parts.next().unwrap_or("GET");
                let path = parts.next().unwrap_or("/");
                let mut auth_header = None;
                for line in lines {
                    if line.is_empty() {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':')
                        && k.trim().eq_ignore_ascii_case("authorization")
                    {
                        auth_header = Some(v.trim().to_owned());
                    }
                }
                let (status, headers, body) = h(method, path, auth_header.as_deref());
                let mut resp = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
                    body.len()
                );
                for (k, v) in headers {
                    resp.push_str(&format!("{k}: {v}\r\n"));
                }
                resp.push_str("\r\n");
                resp.push_str(&body);
                drop(stream.write_all(resp.as_bytes()).await);
            });
        }
    });
    (format!("http://{addr}"), task)
}

async fn spawn_delayed_429_server() -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let task = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                drop(stream.read(&mut buf).await);
                tokio::time::sleep(Duration::from_millis(250)).await;
                let body = r#"{"message":"rate limited"}"#;
                let resp = format!(
                    "HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nRetry-After: 300\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                drop(stream.write_all(resp.as_bytes()).await);
            });
        }
    });
    (format!("http://{addr}"), task)
}

fn make_runtime(
    tmp: &TempDir,
    projects: Arc<SyncTrackingProjects>,
) -> (
    DaemonRuntime,
    Arc<LoroEngineHub>,
    Arc<SqliteAutomationStore>,
    Arc<SqlitePrPollerStore>,
) {
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir).unwrap();
    let mid = MachineId("mach_gl".to_owned());
    let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_700_000_000_000));
    let auto_store = Arc::new(SqliteAutomationStore::new(SqliteDataLayout::new(
        tmp.path().join("auto"),
    )));
    let poller_store =
        Arc::new(SqlitePrPollerStore::open(tmp.path().join("pr-poller.sqlite")).unwrap());
    let deps = DaemonDependencies {
        default_cwd: tmp.path().to_path_buf(),
        engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
        projects,
        worktree: Arc::new(GitWorktreeManager::new(tmp.path().join("wt"))),
        clock,
        ids: Arc::new(SequentialIdGenerator::new(1)),
        automation_store: Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
        pr_poller_store: Arc::clone(&poller_store) as Arc<dyn PrPollerStorePort>,
        ..crate::test_support::noop_deps(mid.clone())
    };
    let mut runtime =
        DaemonRuntime::new(deps).with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    runtime.project_catalog_data_dir = Some(data_dir);
    (runtime, hub, auto_store, poller_store)
}

fn upsert_gitlab_host(data_dir: &Path, base_url: &str, token: Option<&str>) {
    let store = GitHostStore::new(
        data_dir.to_path_buf(),
        Arc::new(VirtualClock::new(1_700_000_000_000)),
    )
    .with_overrides(BTreeMap::new(), data_dir.to_path_buf(), true);
    store
        .upsert_instance(&GitHostUpsertInput {
            id: None,
            kind: Some(GitHostKind::Gitlab),
            base_url: base_url.to_owned(),
            display_name: None,
            ssh_hosts: None,
            auth_mode: Some(if token.is_some() {
                GitHostAuthMode::Pat
            } else {
                GitHostAuthMode::Auto
            }),
            env_var: None,
            token: token.map(|t| Some(t.to_owned())),
            tls: None,
        })
        .expect("upsert host");
}

#[test]
fn parse_url_and_observation_mapping_match_ts_rules() {
    let instances = vec![GitLabInstanceConfig {
        id: "gitlab:corp".to_owned(),
        kind: GitHostKind::Gitlab,
        display_name: None,
        base_url: "https://git.corp.internal/gitlab".to_owned(),
        ssh_hosts: None,
        auth_mode: GitHostAuthMode::Auto,
        env_var: None,
        tls: None,
    }];
    let nested = parse_gitlab_mr_url(
        "https://git.corp.internal/gitlab/team/sub/repo/-/merge_requests/42/diffs",
        &instances,
    )
    .expect("subpath nested MR");
    assert_eq!(nested.base_url, "https://git.corp.internal/gitlab");
    assert_eq!(nested.repo_path, "team/sub/repo");
    assert_eq!(nested.iid, 42);
    assert_eq!(
        nested.canonical_url,
        "https://git.corp.internal/gitlab/team/sub/repo/-/merge_requests/42"
    );
    assert!(parse_gitlab_mr_url("https://github.com/org/repo/-/merge_requests/1", &[]).is_none());
    assert!(parse_gitlab_mr_url("https://gitlab.com/org/repo/-/issues/1", &[]).is_none());
    assert!(
        parse_gitlab_mr_url("https://gitlab.com/org/../repo/-/merge_requests/1", &[]).is_none()
    );

    // GraphQL: detailedMergeStatus beats hasConflicts; stale branch pipeline ignored; merged_result kept.
    let gql_stale = parse_graphql_mr_node(&json!({
        "iid": "7",
        "webUrl": "https://gitlab.com/g/r/-/merge_requests/7",
        "state": "opened",
        "draft": false,
        "sourceBranch": "feat",
        "updatedAt": "2026-12-01T00:00:00Z",
        "diffHeadSha": "aaaa",
        "conflicts": true,
        "autoMergeEnabled": true,
        "mergeStatus": "cannot_be_merged",
        "detailedMergeStatus": "mergeable",
        "headPipeline": { "status": "failed", "sha": "bbbb", "ref": "feat" }
    }))
    .unwrap();
    assert_eq!(gql_stale.status, "open");
    assert_eq!(gql_stale.ci_state, None);
    assert_eq!(gql_stale.merge_state.as_deref(), Some("c"));
    assert!(gql_stale.queued_for_merge);

    let gql_train = parse_graphql_mr_node(&json!({
        "iid": "8",
        "webUrl": "https://gitlab.com/g/r/-/merge_requests/8",
        "state": "opened",
        "draft": false,
        "sourceBranch": "feat",
        "updatedAt": "2026-12-01T00:00:00Z",
        "diffHeadSha": "aaaa",
        "detailedMergeStatus": "mergeable",
        "headPipeline": {
            "status": "failed",
            "sha": "merge-commit",
            "ref": "refs/merge-requests/8/merge",
            "mergeRequestEventType": "merged_result"
        },
        "autoMergeEnabled": true
    }))
    .unwrap();
    assert_eq!(gql_train.ci_state.as_deref(), Some("f"));
    assert!(!gql_train.queued_for_merge);

    // REST: manual head pipeline promotes mergeable/none to blocked.
    let rest_manual = parse_rest_mr_item(&json!({
        "iid": 9,
        "web_url": "https://gitlab.com/g/r/-/merge_requests/9",
        "state": "opened",
        "draft": false,
        "source_branch": "feat",
        "updated_at": "2026-12-01T00:00:00Z",
        "sha": "cccc",
        "merge_status": "can_be_merged",
        "head_pipeline": { "status": "manual", "sha": "cccc", "ref": "feat" }
    }))
    .unwrap();
    assert_eq!(rest_manual.ci_state, None);
    assert_eq!(rest_manual.merge_state.as_deref(), Some("b"));
}

#[tokio::test]
async fn poller_skips_host_without_token_and_falls_back_from_graphql_to_rest() {
    let tmp = TempDir::new().unwrap();
    let projects = Arc::new(SyncTrackingProjects::new());
    let (runtime, hub, auto_store, _poller_store) = make_runtime(&tmp, projects);

    let no_tok_hits = Arc::new(AtomicUsize::new(0));
    let no_tok_hits_c = Arc::clone(&no_tok_hits);
    let (no_tok_url, _no_tok_srv) = spawn_fake_server(move |_m, _p, _a| {
        no_tok_hits_c.fetch_add(1, Ordering::SeqCst);
        (200, vec![], "{}".to_owned())
    })
    .await;

    let gql_hits = Arc::new(AtomicUsize::new(0));
    let gql_hits_c = Arc::clone(&gql_hits);
    let detail_hits = Arc::new(AtomicUsize::new(0));
    let detail_hits_c = Arc::clone(&detail_hits);
    let recheck_hits = Arc::new(AtomicUsize::new(0));
    let recheck_hits_c = Arc::clone(&recheck_hits);
    let rest_url_holder: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
    let rest_url_c = Arc::clone(&rest_url_holder);
    let (rest_url, _rest_srv) = spawn_fake_server(move |method, path, auth| {
        assert_eq!(auth, Some("Bearer glpat-test-token"));
        if method == "POST" && path == "/api/graphql" {
            gql_hits_c.fetch_add(1, Ordering::SeqCst);
            return (404, vec![], "{}".to_owned());
        }
        let base = rest_url_c.lock().clone();
        if path.contains("/merge_requests/12") {
            let is_recheck = path.contains("with_merge_status_recheck=true");
            if is_recheck {
                recheck_hits_c.fetch_add(1, Ordering::SeqCst);
            } else {
                detail_hits_c.fetch_add(1, Ordering::SeqCst);
            }
            return (
                200,
                vec![],
                json!({
                    "iid": 12,
                    "project_id": 77,
                    "web_url": format!("{base}/team/repo/-/merge_requests/12"),
                    "state": "opened",
                    "draft": false,
                    "source_branch": "feat-rest",
                    "updated_at": "2026-12-10T00:00:01Z",
                    "sha": "deadbeef",
                    "detailed_merge_status": if is_recheck { "mergeable" } else { "unchecked" },
                    "head_pipeline": { "status": "success", "sha": "deadbeef", "ref": "feat-rest" }
                })
                .to_string(),
            );
        }
        if path.starts_with("/api/v4/projects/") && path.contains("/merge_requests?") {
            return (
                200,
                vec![],
                json!([{
                    "iid": 12,
                    "project_id": 77,
                    "web_url": format!("{base}/team/repo/-/merge_requests/12"),
                    "state": "opened",
                    "draft": false,
                    "source_branch": "feat-rest",
                    "updated_at": "2026-12-10T00:00:00Z",
                    "sha": "deadbeef",
                    "detailed_merge_status": "unchecked"
                }])
                .to_string(),
            );
        }
        (404, vec![], "{}".to_owned())
    })
    .await;
    *rest_url_holder.lock() = rest_url.clone();

    let data_dir = tmp.path().join("data");
    upsert_gitlab_host(&data_dir, &no_tok_url, None);
    upsert_gitlab_host(&data_dir, &rest_url, Some("glpat-test-token"));

    let ws = WorkspaceId("ws_gl".to_owned());
    let sid = SessionId("sess_gl".to_owned());
    hub.create_loro_session_meta(
        &ws,
        &sid.0,
        &BTreeMap::from([
            ("machineId".to_owned(), json!("mach_gl")),
            ("userId".to_owned(), json!("usr_1")),
            ("isArchived".to_owned(), json!(false)),
            ("isDeleted".to_owned(), json!(false)),
            (
                "pullRequests".to_owned(),
                json!([
                    { "url": format!("{no_tok_url}/a/b/-/merge_requests/1"), "status": "open" },
                    { "url": format!("{rest_url}/team/repo/-/merge_requests/12"), "status": "open" }
                ]),
            ),
        ]),
    )
    .unwrap();

    let targets = collect_workspace_gitlab_mr_poll_targets(&runtime, &ws).await;
    assert_eq!(targets.len(), 2);
    let summary = poll_gitlab_targets(&runtime, &targets, 1_700_000_000_000)
        .await
        .expect("poll ok");
    assert_eq!(
        no_tok_hits.load(Ordering::SeqCst),
        0,
        "no API call without token"
    );
    assert_eq!(gql_hits.load(Ordering::SeqCst), 1, "tried GraphQL first");
    assert_eq!(detail_hits.load(Ordering::SeqCst), 1, "fetched REST detail");
    assert_eq!(
        recheck_hits.load(Ordering::SeqCst),
        1,
        "nudged unchecked MR"
    );
    assert_eq!(summary.polled, 1);

    let auto_scope = AutomationWorkspaceScope {
        machine_id: runtime.deps.machine_id.clone(),
        workspace_id: ws.clone(),
    };
    let cp_key =
        pull_request_checkpoint_id(&sid.0, &format!("{rest_url}/team/repo/-/merge_requests/12"));
    let cp: Value = auto_store
        .read_source_checkpoint(&auto_scope, &cp_key)
        .unwrap()
        .expect("checkpoint written");
    assert_eq!(cp["data"]["provider"], "gitlab");
    assert_eq!(cp["data"]["checks"], "passed");
    assert_eq!(cp["data"]["mergeability"], "clean");

    // Second pass skips GraphQL (remembered REST fallback for this instance).
    let _ = poll_gitlab_targets(&runtime, &targets, 1_700_000_120_000)
        .await
        .expect("second poll ok");
    assert_eq!(
        gql_hits.load(Ordering::SeqCst),
        1,
        "stayed on REST fallback"
    );
}

#[tokio::test]
async fn slow_or_rate_limited_gitlab_host_does_not_block_or_freeze_another_host() {
    let tmp = TempDir::new().unwrap();
    let projects = Arc::new(SyncTrackingProjects::new());
    let (runtime, hub, auto_store, poller_store) = make_runtime(&tmp, projects);

    let (slow_url, _slow_srv) = spawn_delayed_429_server().await;
    let fast_url_holder: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
    let fast_url_c = Arc::clone(&fast_url_holder);
    let (fast_url, _fast_srv) = spawn_fake_server(move |method, path, _auth| {
        if method == "POST" && path == "/api/graphql" {
            let base = fast_url_c.lock().clone();
            return (
                200,
                vec![],
                json!({
                    "data": {
                        "project": {
                            "id": "gid://gitlab/Project/9",
                            "fullPath": "org/app",
                            "statusMrs": {
                                "nodes": [{
                                    "iid": "5",
                                    "webUrl": format!("{base}/org/app/-/merge_requests/5"),
                                    "state": "merged",
                                    "draft": false,
                                    "sourceBranch": "fix",
                                    "updatedAt": "2026-12-12T00:00:00Z",
                                    "diffHeadSha": "cafebabe"
                                }]
                            }
                        }
                    }
                })
                .to_string(),
            );
        }
        (404, vec![], "{}".to_owned())
    })
    .await;
    *fast_url_holder.lock() = fast_url.clone();

    let data_dir = tmp.path().join("data");
    upsert_gitlab_host(&data_dir, &slow_url, Some("tok-slow"));
    upsert_gitlab_host(&data_dir, &fast_url, Some("tok-fast"));

    let ws = WorkspaceId("ws_multi".to_owned());
    let sid = SessionId("sess_multi".to_owned());
    hub.create_loro_session_meta(
        &ws,
        &sid.0,
        &BTreeMap::from([
            ("machineId".to_owned(), json!("mach_gl")),
            ("userId".to_owned(), json!("usr_1")),
            ("isArchived".to_owned(), json!(false)),
            ("isDeleted".to_owned(), json!(false)),
            (
                "pullRequests".to_owned(),
                json!([
                    { "url": format!("{slow_url}/org/slow/-/merge_requests/1"), "status": "open" },
                    { "url": format!("{fast_url}/org/app/-/merge_requests/5"), "status": "open" }
                ]),
            ),
        ]),
    )
    .unwrap();

    let targets = collect_workspace_gitlab_mr_poll_targets(&runtime, &ws).await;
    let summary = poll_gitlab_targets(&runtime, &targets, 1_700_000_000_000)
        .await
        .expect("multi-host poll ok");
    assert_eq!(summary.polled, 1);
    assert_eq!(summary.failed, 1);

    let auto_scope = AutomationWorkspaceScope {
        machine_id: runtime.deps.machine_id.clone(),
        workspace_id: ws.clone(),
    };
    let fast_cp_key =
        pull_request_checkpoint_id(&sid.0, &format!("{fast_url}/org/app/-/merge_requests/5"));
    let fast_cp: Value = auto_store
        .read_source_checkpoint(&auto_scope, &fast_cp_key)
        .unwrap()
        .expect("fast checkpoint");
    assert_eq!(fast_cp["data"]["status"], "merged");

    // Slow host's scope is frozen; fast host's scope and GitHub's scope are NOT.
    let slow_target = targets.iter().find(|t| t.base_url == slow_url).unwrap();
    let fast_target = targets.iter().find(|t| t.base_url == fast_url).unwrap();
    let slow_scope = poller_store
        .read_scope(&slow_target.scope_key)
        .unwrap()
        .expect("slow scope");
    assert!(slow_scope.frozen_until_ms.is_some());
    let fast_scope = poller_store.read_scope(&fast_target.scope_key).unwrap();
    assert!(fast_scope.and_then(|s| s.frozen_until_ms).is_none());
    let gh_scope = poller_store.read_scope("ws_multi:usr_1").unwrap();
    assert!(gh_scope.and_then(|s| s.frozen_until_ms).is_none());
}

#[tokio::test]
async fn mount_refreshes_workspace_local_project_git_metadata_once_in_background() {
    let tmp = TempDir::new().unwrap();
    let repo_dir = tmp.path().join("gl-repo");
    fs::create_dir_all(&repo_dir).unwrap();
    let git = |args: &[&str]| {
        let out = Command::new("git")
            .arg("-C")
            .arg(&repo_dir)
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    };
    git(&["init", "-b", "main"]);
    git(&[
        "remote",
        "add",
        "origin",
        "https://gitlab.com/acme/widget.git",
    ]);

    let projects = Arc::new(SyncTrackingProjects::new());
    let proj = projects.register_project("gl-repo", &repo_dir).unwrap();
    let (runtime, _hub, _auto, _poller) = make_runtime(&tmp, Arc::clone(&projects));

    let ws = WorkspaceId("ws_cloud".to_owned());
    let mut rx = projects.synced_tx.subscribe();
    runtime
        .attach_workspace(&ws, Some(WorkspaceSecurityMode::Plaintext))
        .expect("attach workspace");

    tokio::time::timeout(Duration::from_secs(3), rx.wait_for(|c| *c >= 1))
        .await
        .expect("background git metadata refresh timed out")
        .expect("watch channel open");
    assert_eq!(projects.sync_calls.load(Ordering::SeqCst), 1);
    let refreshed = projects.get_project(&proj.project_id).unwrap().unwrap();
    assert_eq!(
        refreshed
            .git_summary
            .as_ref()
            .and_then(|s| s.remote_repo.as_ref()),
        Some(&RemoteRepoRef {
            provider: "gitlab".to_owned(),
            base_url: "https://gitlab.com".to_owned(),
            repo_path: "acme/widget".to_owned(),
        })
    );

    // Re-attaching the same workspace does NOT trigger another refresh.
    runtime
        .attach_workspace(&ws, Some(WorkspaceSecurityMode::Plaintext))
        .expect("re-attach workspace");
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(projects.sync_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn dead_gitlab_host_stops_remaining_repo_groups_after_first_network_error() {
    let tmp = TempDir::new().unwrap();
    let projects = Arc::new(SyncTrackingProjects::new());
    let (runtime, hub, _auto, poller_store) = make_runtime(&tmp, projects);

    let hits = Arc::new(AtomicUsize::new(0));
    let hits_c = Arc::clone(&hits);
    let (dead_url, _srv) = spawn_fake_server(move |_m, _p, _a| {
        hits_c.fetch_add(1, Ordering::SeqCst);
        (500, vec![], r#"{"message":"boom"}"#.to_owned())
    })
    .await;
    upsert_gitlab_host(&tmp.path().join("data"), &dead_url, Some("tok-dead"));

    let ws = WorkspaceId("ws_dead".to_owned());
    let sid = SessionId("sess_dead".to_owned());
    hub.create_loro_session_meta(
        &ws,
        &sid.0,
        &BTreeMap::from([
            ("machineId".to_owned(), json!("mach_gl")),
            ("userId".to_owned(), json!("usr_1")),
            ("isArchived".to_owned(), json!(false)),
            ("isDeleted".to_owned(), json!(false)),
            (
                "pullRequests".to_owned(),
                json!([
                    { "url": format!("{dead_url}/org/repo-a/-/merge_requests/1"), "status": "open" },
                    { "url": format!("{dead_url}/org/repo-b/-/merge_requests/2"), "status": "open" }
                ]),
            ),
        ]),
    )
    .unwrap();

    let targets = collect_workspace_gitlab_mr_poll_targets(&runtime, &ws).await;
    assert_eq!(targets.len(), 2);
    let now_ms = 1_700_000_000_000;
    let summary = poll_gitlab_targets(&runtime, &targets, now_ms)
        .await
        .expect("poll ok");
    assert_eq!(
        hits.load(Ordering::SeqCst),
        1,
        "must stop after first network error on a dead host"
    );
    assert_eq!(summary.failed, 2);
    assert!(
        summary
            .next_due_at_ms
            .is_some_and(|due| due >= now_ms + 10_000),
        "next_due_at_ms must prevent spinning: {summary:?}"
    );
    // The second repo group was not cooled down so it remains due on recovery.
    let lane_b = format!("{}:org/repo-b", targets[1].scope_key);
    assert!(poller_store.read_repo_cooldown(&lane_b).unwrap().is_none());
}

struct CountingClock {
    inner: VirtualClock,
    ticks: AtomicUsize,
    tx: tokio::sync::watch::Sender<usize>,
}

impl ClockPort for CountingClock {
    fn now_epoch_ms(&self) -> lody_ports::EpochMs {
        let next = self.ticks.fetch_add(1, Ordering::SeqCst) + 1;
        self.tx.send_replace(next);
        self.inner.now_epoch_ms()
    }
    fn now_monotonic_ms(&self) -> lody_ports::MonotonicMs {
        self.inner.now_monotonic_ms()
    }
    fn now_iso_utc(&self) -> String {
        self.inner.now_iso_utc()
    }
}

#[tokio::test]
async fn supervisor_loop_does_not_block_on_hanging_gitlab_host() {
    let tmp = TempDir::new().unwrap();
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir).unwrap();
    let mid = MachineId("mach_gl".to_owned());
    let hub = LoroEngineHub::open_dir(&data_dir, mid.clone()).unwrap();
    let (tick_tx, mut tick_rx) = tokio::sync::watch::channel(0usize);
    let clock: Arc<dyn ClockPort> = Arc::new(CountingClock {
        inner: VirtualClock::new(1_700_000_000_000),
        ticks: AtomicUsize::new(0),
        tx: tick_tx,
    });
    let auto_store = Arc::new(SqliteAutomationStore::new(SqliteDataLayout::new(
        tmp.path().join("auto"),
    )));
    let poller_store =
        Arc::new(SqlitePrPollerStore::open(tmp.path().join("pr-poller.sqlite")).unwrap());
    let deps = DaemonDependencies {
        default_cwd: tmp.path().to_path_buf(),
        engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
        projects: Arc::new(SyncTrackingProjects::new()),
        worktree: Arc::new(GitWorktreeManager::new(tmp.path().join("wt"))),
        clock,
        ids: Arc::new(SequentialIdGenerator::new(1)),
        automation_store: auto_store as Arc<dyn AutomationStorePort>,
        pr_poller_store: poller_store as Arc<dyn PrPollerStorePort>,
        ..crate::test_support::noop_deps(mid.clone())
    };
    let mut runtime =
        DaemonRuntime::new(deps).with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    runtime.project_catalog_data_dir = Some(data_dir.clone());

    let (arrived_tx, mut arrived_rx) = tokio::sync::watch::channel(false);
    let (release_tx, release_rx) = tokio::sync::watch::channel(false);
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let hang_url = format!("http://{}", listener.local_addr().expect("addr"));
    let srv = tokio::spawn(async move {
        if let Ok((mut stream, _)) = listener.accept().await {
            let mut buf = vec![0u8; 4096];
            let _read = stream.read(&mut buf).await;
            arrived_tx.send_replace(true);
            let mut rx = release_rx;
            if rx.wait_for(|v| *v).await.is_ok() {}
        }
    });
    upsert_gitlab_host(&data_dir, &hang_url, Some("tok-hang"));

    let ws = WorkspaceId("ws_hang".to_owned());
    let sid = SessionId("sess_hang".to_owned());
    hub.create_loro_session_meta(
        &ws,
        &sid.0,
        &BTreeMap::from([
            ("machineId".to_owned(), json!("mach_gl")),
            ("userId".to_owned(), json!("usr_1")),
            ("isArchived".to_owned(), json!(false)),
            ("isDeleted".to_owned(), json!(false)),
            (
                "pullRequests".to_owned(),
                json!([
                    { "url": format!("{hang_url}/org/hang/-/merge_requests/1"), "status": "open" }
                ]),
            ),
        ]),
    )
    .unwrap();

    runtime
        .attach_workspace(&ws, Some(WorkspaceSecurityMode::Plaintext))
        .expect("attach workspace");

    // Wait explicitly until the hanging GitLab request is in flight.
    tokio::time::timeout(Duration::from_secs(3), arrived_rx.wait_for(|v| *v))
        .await
        .expect("hanging GitLab request started")
        .expect("arrived channel open");

    let ticks_before = *tick_rx.borrow();
    runtime.wake_workspace_supervisor(&ws);
    // Supervisor must advance immediately even though GitLab has never replied.
    tokio::time::timeout(
        Duration::from_secs(2),
        tick_rx.wait_for(|t| *t >= ticks_before + 2),
    )
    .await
    .expect("supervisor loop must not stall on hanging GitLab host")
    .expect("tick channel open");

    // Request is still held open (not answered yet); cancel scope cleanly.
    assert!(!*release_tx.borrow());
    runtime
        .detach_workspace(&ws, false)
        .await
        .expect("detach workspace");
    release_tx.send_replace(true);
    srv.abort();
}

#[test]
fn projects_gitlab_merge_train_failures_merge_errors_and_synthesizes_unregistered_hosts() {
    let failed_train = parse_graphql_mr_node(&json!({
        "iid": "27",
        "webUrl": "https://gitlab.com/org/app/-/merge_requests/27",
        "state": "opened",
        "draft": false,
        "sourceBranch": "feat/train-fail",
        "updatedAt": "2026-12-01T00:00:00Z",
        "diffHeadSha": "bbb",
        "conflicts": false,
        "autoMergeEnabled": true,
        "autoMergeStrategy": "merge_train",
        "detailedMergeStatus": "mergeable",
        "headPipeline": {
            "status": "FAILED",
            "sha": "train-sha",
            "ref": "refs/merge-requests/27/train",
            "mergeRequestEventType": "merge_train"
        }
    }))
    .unwrap();
    assert_eq!(failed_train.ci_state.as_deref(), Some("f"));
    assert_eq!(failed_train.head_ci_state.as_deref(), Some("p"));
    assert!(!failed_train.queued_for_merge);
    assert_eq!(
        failed_train
            .merge_queue_failure
            .as_ref()
            .and_then(|f| f.commit_sha.as_deref()),
        Some("train-sha")
    );
    let cp = super::build_gitlab_pr_checkpoint("org/app", &failed_train, 123);
    assert_eq!(cp["data"]["checks"], "failed");
    assert_eq!(cp["data"]["headChecks"], "pending");
    assert_eq!(cp["data"]["mergeQueueFailure"]["commitSha"], "train-sha");

    let disabled_train = parse_graphql_mr_node(&json!({
        "iid": "27",
        "webUrl": "https://gitlab.com/org/app/-/merge_requests/27",
        "state": "opened",
        "draft": false,
        "sourceBranch": "feat/train-off",
        "updatedAt": "2026-12-01T00:00:00Z",
        "diffHeadSha": "bbb2",
        "conflicts": false,
        "autoMergeEnabled": false,
        "autoMergeStrategy": "merge_train",
        "detailedMergeStatus": "mergeable",
        "headPipeline": { "status": "SUCCESS", "sha": "bbb2", "ref": "feat/train-off" }
    }))
    .unwrap();
    assert!(!disabled_train.queued_for_merge);

    let merge_err = parse_graphql_mr_node(&json!({
        "iid": "28",
        "webUrl": "https://gitlab.com/org/app/-/merge_requests/28",
        "state": "opened",
        "draft": false,
        "sourceBranch": "feat/err",
        "updatedAt": "2026-12-01T00:00:00Z",
        "diffHeadSha": "ccc",
        "conflicts": false,
        "autoMergeEnabled": true,
        "mergeError": "Pipeline failed in merge train",
        "detailedMergeStatus": "mergeable",
        "headPipeline": { "status": "SUCCESS", "sha": "ccc", "ref": "feat/err" }
    }))
    .unwrap();
    assert_eq!(merge_err.ci_state.as_deref(), Some("f"));
    assert_eq!(merge_err.head_ci_state.as_deref(), Some("s"));
    assert!(!merge_err.queued_for_merge);
    assert_eq!(
        merge_err
            .merge_queue_failure
            .as_ref()
            .and_then(|f| f.reason.as_deref()),
        Some("Pipeline failed in merge train")
    );

    let conflict_err = parse_graphql_mr_node(&json!({
        "iid": "29",
        "webUrl": "https://gitlab.com/org/app/-/merge_requests/29",
        "state": "opened",
        "draft": false,
        "sourceBranch": "feat/conflict",
        "updatedAt": "2026-12-01T00:00:00Z",
        "diffHeadSha": "ddd",
        "conflicts": false,
        "autoMergeEnabled": true,
        "mergeError": "Merge conflict detected",
        "detailedMergeStatus": "mergeable",
        "headPipeline": { "status": "SUCCESS", "sha": "ddd", "ref": "feat/conflict" }
    }))
    .unwrap();
    assert_eq!(conflict_err.merge_state.as_deref(), Some("d"));
    assert!(!conflict_err.queued_for_merge);

    let synthesized = super::resolve_gitlab_instance("https://git.internal.example/gitlab", &[])
        .expect("synthesized self-hosted gitlab instance");
    assert_eq!(synthesized.base_url, "https://git.internal.example/gitlab");
    assert_eq!(synthesized.auth_mode, GitHostAuthMode::Auto);
}

#[tokio::test]
async fn polls_unregistered_self_hosted_gitlab_target_using_matching_env_token() {
    let tmp = TempDir::new().unwrap();
    let projects = Arc::new(SyncTrackingProjects::new());
    let (runtime, hub, auto_store, _poller_store) = make_runtime(&tmp, projects);

    let url_holder: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
    let url_c = Arc::clone(&url_holder);
    let (server_url, _srv) = spawn_fake_server(move |method, path, auth| {
        if method == "POST" && path == "/api/graphql" && auth == Some("Bearer tok-unreg") {
            let base = url_c.lock().clone();
            return (
                200,
                vec![],
                json!({
                    "data": {
                        "project": {
                            "id": "gid://gitlab/Project/12",
                            "fullPath": "team/internal",
                            "statusMrs": {
                                "nodes": [{
                                    "iid": "9",
                                    "webUrl": format!("{base}/team/internal/-/merge_requests/9"),
                                    "state": "opened",
                                    "draft": false,
                                    "sourceBranch": "feat/unreg",
                                    "updatedAt": "2026-12-15T00:00:00Z",
                                    "diffHeadSha": "abc123",
                                    "detailedMergeStatus": "mergeable",
                                    "headPipeline": { "status": "SUCCESS", "sha": "abc123", "ref": "feat/unreg" }
                                }]
                            }
                        }
                    }
                })
                .to_string(),
            );
        }
        (401, vec![], "{}".to_owned())
    })
    .await;
    *url_holder.lock() = server_url.clone();

    let ws = WorkspaceId("ws_unreg".to_owned());
    let sid = SessionId("sess_unreg".to_owned());
    let mr_url = format!("{server_url}/team/internal/-/merge_requests/9");
    hub.create_loro_session_meta(
        &ws,
        &sid.0,
        &BTreeMap::from([
            ("machineId".to_owned(), json!("mach_gl")),
            ("userId".to_owned(), json!("usr_1")),
            ("isArchived".to_owned(), json!(false)),
            ("isDeleted".to_owned(), json!(false)),
            (
                "pullRequests".to_owned(),
                json!([{ "url": mr_url, "status": "open" }]),
            ),
        ]),
    )
    .unwrap();

    // Do NOT register server_url in GitHostStore; only provide matching host-scoped env vars.
    let targets = collect_workspace_gitlab_mr_poll_targets(&runtime, &ws).await;
    assert_eq!(targets.len(), 1);
    let data_dir = tmp.path().join("data");
    let store = Arc::new(
        GitHostStore::new(data_dir, Arc::clone(&runtime.deps.clock)).with_overrides(
            BTreeMap::from([
                ("GITLAB_HOST".to_owned(), server_url.clone()),
                ("GITLAB_TOKEN".to_owned(), "tok-unreg".to_owned()),
            ]),
            tmp.path().join("empty-home"),
            true,
        ),
    );
    let summary =
        super::poll_gitlab_targets_with_store(&runtime, store, &targets, 1_700_000_000_000)
            .await
            .expect("unregistered host poll ok");
    assert_eq!(summary.polled, 1);
    let auto_scope = AutomationWorkspaceScope {
        machine_id: runtime.deps.machine_id.clone(),
        workspace_id: ws,
    };
    let cp_key = pull_request_checkpoint_id(&sid.0, &mr_url);
    let cp: Value = auto_store
        .read_source_checkpoint(&auto_scope, &cp_key)
        .unwrap()
        .expect("unregistered host checkpoint");
    assert_eq!(cp["data"]["status"], "open");
    assert_eq!(cp["data"]["checks"], "passed");
}
