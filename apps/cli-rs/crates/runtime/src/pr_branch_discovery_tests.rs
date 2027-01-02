#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::{
    ApplyDiscoveryOutcome, DiscoveredPr, DiscoveryTarget, apply_discovery_results,
    discover_github_branches, discover_gitlab_branches, discovery_target_key,
};
use crate::app_service::git_hosts::store::GitHostStore;
use crate::app_service::git_hosts::types::{GitHostAuthMode, GitHostKind, GitHostUpsertInput};
use crate::github_poller::HttpGithubPollerClient;
use crate::{DaemonDependencies, DaemonRuntime};
use lody_app::{LocalProjectRecord, MachineId, PortResult, SessionId, WorkspaceId};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    AutomationStorePort, ClockPort, DataPlaneSyncPort, GithubPollError, GithubPollerClientPort,
    GithubPullRequestSnapshot, GithubWorkflowRunsSnapshot, LocalProjectGitSummary, LocalProjectId,
    PrPollerStorePort, ProjectStorePort, SequentialIdGenerator, UserId, VirtualClock,
};
use lody_sqlite::{SqliteAutomationStore, SqliteDataLayout, SqlitePrPollerStore};
use lody_worktree::GitWorktreeManager;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[derive(Clone, Default)]
struct MemProjects(Arc<Mutex<BTreeMap<LocalProjectId, LocalProjectRecord>>>);

impl ProjectStorePort for MemProjects {
    fn for_workspace(&self, _ws: &WorkspaceId) -> Option<Box<dyn ProjectStorePort>> {
        Some(Box::new(self.clone()))
    }
    fn register_project(&self, name: &str, root: &Path) -> PortResult<LocalProjectRecord> {
        let rec = LocalProjectRecord {
            project_id: LocalProjectId(name.to_owned()),
            name: name.to_owned(),
            root_path: root.to_path_buf(),
            git_summary: None,
        };
        self.0.lock().insert(rec.project_id.clone(), rec.clone());
        Ok(rec)
    }
    fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
        Ok(self.0.lock().values().cloned().collect())
    }
    fn get_project(&self, id: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
        Ok(self.0.lock().get(id).cloned())
    }
    fn sync_project_git_summary(
        &self,
        id: &LocalProjectId,
        summary: &LocalProjectGitSummary,
    ) -> PortResult<bool> {
        let mut g = self.0.lock();
        let Some(rec) = g.get_mut(id) else {
            return Ok(false);
        };
        rec.git_summary = Some(summary.clone());
        Ok(true)
    }
}

struct StubGithubClient {
    seen_queries: Arc<Mutex<Vec<(String, String)>>>,
    results: Arc<Mutex<Vec<GithubPullRequestSnapshot>>>,
    on_call: Option<Arc<dyn Fn() + Send + Sync>>,
}

impl GithubPollerClientPort for StubGithubClient {
    fn fetch_pull_request(
        &self,
        _repo: &str,
        _pr_number: u64,
        _token: Option<&str>,
    ) -> Result<GithubPullRequestSnapshot, GithubPollError> {
        Err(GithubPollError {
            kind: "not_found".to_owned(),
            retry_after_ms: None,
            message: "unused".to_owned(),
        })
    }
    fn fetch_workflow_runs(
        &self,
        _repo: &str,
        _head_sha: &str,
        _token: Option<&str>,
    ) -> Result<GithubWorkflowRunsSnapshot, GithubPollError> {
        Err(GithubPollError {
            kind: "not_found".to_owned(),
            retry_after_ms: None,
            message: "unused".to_owned(),
        })
    }
    fn discover_pull_requests_by_branch(
        &self,
        repository: &str,
        branch: &str,
        _token: Option<&str>,
    ) -> Result<Vec<GithubPullRequestSnapshot>, GithubPollError> {
        self.seen_queries
            .lock()
            .push((repository.to_owned(), branch.to_owned()));
        if let Some(ref cb) = self.on_call {
            cb();
        }
        Ok(self.results.lock().clone())
    }
}

fn make_runtime(
    tmp: &TempDir,
    gh_client: Arc<dyn GithubPollerClientPort>,
) -> (DaemonRuntime, Arc<LoroEngineHub>, Arc<SqlitePrPollerStore>) {
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir).unwrap();
    let mid = MachineId("mach_disc".to_owned());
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
        projects: Arc::new(MemProjects::default()),
        worktree: Arc::new(GitWorktreeManager::new(tmp.path().join("wt"))),
        clock,
        ids: Arc::new(SequentialIdGenerator::new(1)),
        automation_store: Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
        pr_poller_store: Arc::clone(&poller_store) as Arc<dyn PrPollerStorePort>,
        github_poller: gh_client,
        ..crate::test_support::noop_deps(mid.clone())
    };
    let mut runtime =
        DaemonRuntime::new(deps).with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
    runtime.project_catalog_data_dir = Some(data_dir);
    (runtime, hub, poller_store)
}

fn seed_session(hub: &Arc<LoroEngineHub>, ws: &WorkspaceId, sid: &str, fields: Value) {
    use lody_ports::{EnginePort, SessionMetaSnapshot, SessionRunStatus};
    let engine = RepoEngineClient::new(Arc::clone(hub));
    let archived = fields
        .get("isArchived")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    engine
        .upsert_session_meta(&SessionMetaSnapshot {
            workspace_id: ws.clone(),
            session_id: SessionId(sid.to_owned()),
            root_session_id: SessionId(sid.to_owned()),
            owner_user_id: UserId("u1".to_owned()),
            owner_machine_id: MachineId("mach_disc".to_owned()),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: None,
            status: if archived {
                SessionRunStatus::Archived
            } else {
                SessionRunStatus::Idle
            },
            queue_paused: false,
            queued_count: 0,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        })
        .unwrap();
    let mut map = BTreeMap::new();
    for (k, v) in fields.as_object().unwrap() {
        map.insert(k.clone(), v.clone());
    }
    hub.update_loro_session_meta_fields(ws, sid, &map).unwrap();
}

async fn spawn_http_mock(
    handler: impl Fn(&str, &str, &str) -> (u16, String) + Send + Sync + 'static,
) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handler = Arc::new(handler);
    let task = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let h = Arc::clone(&handler);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 16_384];
                let Ok(n) = stream.read(&mut buf).await else {
                    return;
                };
                if n == 0 {
                    return;
                }
                let raw = String::from_utf8_lossy(&buf[..n]);
                let first = raw.lines().next().unwrap_or("");
                let mut parts = first.split_whitespace();
                let method = parts.next().unwrap_or("GET");
                let path = parts.next().unwrap_or("/");
                let body = raw.split_once("\r\n\r\n").map_or("", |(_, b)| b);
                let (status, resp_body) = h(method, path, body);
                let resp = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                    resp_body.len()
                );
                drop(stream.write_all(resp.as_bytes()).await);
            });
        }
    });
    (format!("http://{addr}"), task)
}

#[tokio::test]
async fn github_branch_discovery_queries_branch_name_links_pr_and_never_queries_base_branch() {
    let tmp = TempDir::new().unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let snap = GithubPullRequestSnapshot {
        url: "https://github.com/acme/widget/pull/77".to_owned(),
        repository: "acme/widget".to_owned(),
        pr_number: 77,
        state: "open".to_owned(),
        draft: false,
        merged: false,
        head_sha: "abc123".to_owned(),
        branch: Some("feat/new-pr".to_owned()),
        head_repository: Some("acme/widget".to_owned()),
        updated_at_ms: 1_700_000_005_000,
        ci_state: Some("s".to_owned()),
        ci_state_unknown: false,
        head_ci_state: None,
        merge_state: Some("c".to_owned()),
        merge_queue_enabled: false,
        queued_for_merge: false,
        merge_queue_failure: None,
    };
    let client = Arc::new(StubGithubClient {
        seen_queries: Arc::clone(&seen),
        results: Arc::new(Mutex::new(vec![snap])),
        on_call: None,
    });
    let (rt, hub, poller_store) = make_runtime(&tmp, client);
    let ws = WorkspaceId("ws-gh-disc".to_owned());
    seed_session(
        &hub,
        &ws,
        "s-gh",
        json!({
            "machineId": "mach_disc",
            "userId": "u1",
            "branchName": "feat/new-pr",
            "baseBranch": "main",
            "project": { "kind": "github", "repoFullName": "acme/widget" }
        }),
    );
    seed_session(
        &hub,
        &ws,
        "s-base-only",
        json!({
            "machineId": "mach_disc",
            "userId": "u1",
            "baseBranch": "main",
            "project": { "kind": "github", "repoFullName": "acme/widget" }
        }),
    );

    let summary = discover_github_branches(&rt, &ws, 1_700_000_010_000)
        .await
        .unwrap();
    assert_eq!(summary.polled, 1);
    assert_eq!(
        *seen.lock(),
        vec![("acme/widget".to_owned(), "feat/new-pr".to_owned())]
    );
    let fields = hub
        .read_session_meta_fields_map(&ws, "s-gh")
        .unwrap()
        .unwrap();
    assert_eq!(
        fields.get("pullRequests"),
        Some(&json!([{ "url": "https://github.com/acme/widget/pull/77", "status": "open" }]))
    );
    let t_key = discovery_target_key(&DiscoveryTarget {
        workspace_id: ws.clone(),
        session_id: SessionId("s-gh".to_owned()),
        owner_user_id: UserId("u1".to_owned()),
        member_id: None,
        provider: "github".to_owned(),
        base_url: "https://github.com".to_owned(),
        repo_path: "acme/widget".to_owned(),
        branch: "feat/new-pr".to_owned(),
        local_project_id: None,
        last_message_at_ms: None,
        is_high_lane: false,
        has_terminal_current_pr: false,
        native_credentials: false,
    });
    assert_eq!(
        poller_store.read_target_last_success(&t_key).unwrap(),
        Some(1_700_000_010_000)
    );
}

#[tokio::test]
async fn github_discovery_drops_stale_result_on_inflight_branch_switch_without_stamping_success() {
    let tmp = TempDir::new().unwrap();
    let ws = WorkspaceId("ws-stale".to_owned());
    let snap = GithubPullRequestSnapshot {
        url: "https://github.com/acme/widget/pull/88".to_owned(),
        repository: "acme/widget".to_owned(),
        pr_number: 88,
        state: "open".to_owned(),
        draft: false,
        merged: false,
        head_sha: "def456".to_owned(),
        branch: Some("feat/old".to_owned()),
        head_repository: Some("acme/widget".to_owned()),
        updated_at_ms: 1_700_000_005_000,
        ci_state: None,
        ci_state_unknown: false,
        head_ci_state: None,
        merge_state: None,
        merge_queue_enabled: false,
        queued_for_merge: false,
        merge_queue_failure: None,
    };
    let hub_holder: Arc<Mutex<Option<Arc<LoroEngineHub>>>> = Arc::new(Mutex::new(None));
    let hub_cb = Arc::clone(&hub_holder);
    let ws_cb = ws.clone();
    let client = Arc::new(StubGithubClient {
        seen_queries: Arc::new(Mutex::new(Vec::new())),
        results: Arc::new(Mutex::new(vec![snap])),
        on_call: Some(Arc::new(move || {
            if let Some(ref h) = *hub_cb.lock() {
                let mut patch = BTreeMap::new();
                patch.insert("branchName".to_owned(), json!("feat/switched"));
                h.update_loro_session_meta_fields(&ws_cb, "s-switch", &patch)
                    .unwrap();
            }
        })),
    });
    let (rt, hub, poller_store) = make_runtime(&tmp, client);
    *hub_holder.lock() = Some(Arc::clone(&hub));
    seed_session(
        &hub,
        &ws,
        "s-switch",
        json!({
            "machineId": "mach_disc",
            "userId": "u1",
            "branchName": "feat/old",
            "project": { "kind": "github", "repoFullName": "acme/widget" }
        }),
    );

    discover_github_branches(&rt, &ws, 1_700_000_020_000)
        .await
        .unwrap();
    let fields = hub
        .read_session_meta_fields_map(&ws, "s-switch")
        .unwrap()
        .unwrap();
    assert!(
        fields
            .get("pullRequests")
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty),
        "stale PR from old branch must be dropped"
    );
    let old_key = discovery_target_key(&DiscoveryTarget {
        workspace_id: ws.clone(),
        session_id: SessionId("s-switch".to_owned()),
        owner_user_id: UserId("u1".to_owned()),
        member_id: None,
        provider: "github".to_owned(),
        base_url: "https://github.com".to_owned(),
        repo_path: "acme/widget".to_owned(),
        branch: "feat/old".to_owned(),
        local_project_id: None,
        last_message_at_ms: None,
        is_high_lane: false,
        has_terminal_current_pr: false,
        native_credentials: false,
    });
    assert_eq!(
        poller_store.read_target_last_success(&old_key).unwrap(),
        None
    );
}

#[test]
fn apply_discovery_respects_unlink_explicit_priority_and_archive() {
    let tmp = TempDir::new().unwrap();
    let client = Arc::new(StubGithubClient {
        seen_queries: Arc::new(Mutex::new(Vec::new())),
        results: Arc::new(Mutex::new(Vec::new())),
        on_call: None,
    });
    let (rt, hub, _) = make_runtime(&tmp, client);
    let ws = WorkspaceId("ws-rules".to_owned());

    // 1. Unlinked URL must never be re-added.
    let unlinked_key = "https://github.com/acme/widget/pull/10";
    seed_session(
        &hub,
        &ws,
        "s-unlink",
        json!({
            "machineId": "mach_disc",
            "userId": "u1",
            "branchName": "feat/x",
            "project": { "kind": "github", "repoFullName": "acme/widget" },
            "prLink:https://github.com/acme/widget/pull/10": { "k": "u" }
        }),
    );
    let t_unlink = DiscoveryTarget {
        workspace_id: ws.clone(),
        session_id: SessionId("s-unlink".to_owned()),
        owner_user_id: UserId("u1".to_owned()),
        member_id: None,
        provider: "github".to_owned(),
        base_url: "https://github.com".to_owned(),
        repo_path: "acme/widget".to_owned(),
        branch: "feat/x".to_owned(),
        local_project_id: None,
        last_message_at_ms: None,
        is_high_lane: false,
        has_terminal_current_pr: false,
        native_credentials: false,
    };
    let out = apply_discovery_results(
        &rt,
        &t_unlink,
        &[DiscoveredPr {
            key: unlinked_key.to_owned(),
            canonical_url: "https://github.com/acme/widget/pull/10".to_owned(),
            pr_number: 10,
            status: "open".to_owned(),
            head_ref_name: "feat/x".to_owned(),
            updated_at_ms: 1000,
        }],
        None,
        &[],
    );
    assert_eq!(out, ApplyDiscoveryOutcome::NoChange);
    assert!(
        hub.read_session_meta_fields_map(&ws, "s-unlink")
            .unwrap()
            .unwrap()
            .get("pullRequests")
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty)
    );

    // 2. Open explicitly linked current PR stays last even when another PR matches branch.
    seed_session(
        &hub,
        &ws,
        "s-explicit",
        json!({
            "machineId": "mach_disc",
            "userId": "u1",
            "branchName": "feat/y",
            "project": { "kind": "github", "repoFullName": "acme/widget" },
            "pullRequests": [
                { "url": "https://github.com/acme/widget/pull/20", "status": "open" },
                { "url": "https://github.com/acme/widget/pull/21", "status": "open" }
            ],
            "prLink:https://github.com/acme/widget/pull/21": { "k": "l" }
        }),
    );
    let t_exp = DiscoveryTarget {
        session_id: SessionId("s-explicit".to_owned()),
        branch: "feat/y".to_owned(),
        ..t_unlink.clone()
    };
    let _ = apply_discovery_results(
        &rt,
        &t_exp,
        &[DiscoveredPr {
            key: "https://github.com/acme/widget/pull/20".to_owned(),
            canonical_url: "https://github.com/acme/widget/pull/20".to_owned(),
            pr_number: 20,
            status: "open".to_owned(),
            head_ref_name: "feat/y".to_owned(),
            updated_at_ms: 2000,
        }],
        None,
        &[],
    );
    let prs = hub
        .read_session_meta_fields_map(&ws, "s-explicit")
        .unwrap()
        .unwrap()
        .get("pullRequests")
        .cloned()
        .unwrap();
    assert_eq!(
        prs.as_array().unwrap().last().unwrap()["url"],
        json!("https://github.com/acme/widget/pull/21"),
        "open explicitly linked PR must stay current"
    );

    // 3. Archived session gets no writes.
    seed_session(
        &hub,
        &ws,
        "s-arch",
        json!({
            "machineId": "mach_disc",
            "userId": "u1",
            "isArchived": true,
            "branchName": "feat/z",
            "project": { "kind": "github", "repoFullName": "acme/widget" }
        }),
    );
    let t_arch = DiscoveryTarget {
        session_id: SessionId("s-arch".to_owned()),
        branch: "feat/z".to_owned(),
        ..t_unlink
    };
    assert_eq!(
        apply_discovery_results(
            &rt,
            &t_arch,
            &[DiscoveredPr {
                key: "https://github.com/acme/widget/pull/30".to_owned(),
                canonical_url: "https://github.com/acme/widget/pull/30".to_owned(),
                pr_number: 30,
                status: "open".to_owned(),
                head_ref_name: "feat/z".to_owned(),
                updated_at_ms: 3000,
            }],
            None,
            &[],
        ),
        ApplyDiscoveryOutcome::DroppedStale
    );
}

#[tokio::test]
async fn gitlab_branch_discovery_uses_graphql_and_skips_host_without_token() {
    let tmp = TempDir::new().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_h = Arc::clone(&calls);
    let (base_url, server) = spawn_http_mock(move |method, path, body| {
        calls_h.fetch_add(1, Ordering::SeqCst);
        if method == "POST" && path == "/api/graphql" && body.contains("sourceBranches") {
            return (
                200,
                json!({
                    "data": {
                        "project": {
                            "id": "gid://gitlab/Project/42",
                            "fullPath": "grp/app",
                            "dOpen": {
                                "nodes": [{
                                    "iid": "9",
                                    "webUrl": "http://placeholder/grp/app/-/merge_requests/9",
                                    "state": "opened",
                                    "draft": false,
                                    "sourceBranch": "feat/gl-mr",
                                    "sourceProject": { "fullPath": "grp/app" },
                                    "updatedAt": "2026-12-01T00:00:00Z",
                                    "diffHeadSha": "abc",
                                    "conflicts": false,
                                    "detailedMergeStatus": "mergeable"
                                }]
                            },
                            "dMerged": { "nodes": [] },
                            "dClosed": { "nodes": [] }
                        }
                    }
                })
                .to_string(),
            );
        }
        (404, "{}".to_owned())
    })
    .await;

    let gh_client = Arc::new(StubGithubClient {
        seen_queries: Arc::new(Mutex::new(Vec::new())),
        results: Arc::new(Mutex::new(Vec::new())),
        on_call: None,
    });
    let (rt, hub, _) = make_runtime(&tmp, gh_client);
    let data_dir = rt.project_catalog_data_dir.clone().unwrap();
    let store = GitHostStore::new(
        data_dir.clone(),
        Arc::new(VirtualClock::new(1_700_000_000_000)),
    )
    .with_overrides(BTreeMap::new(), data_dir, true);

    // First register host WITHOUT token and confirm zero HTTP requests.
    store
        .upsert_instance(&GitHostUpsertInput {
            id: None,
            kind: Some(GitHostKind::Gitlab),
            base_url: base_url.clone(),
            display_name: None,
            ssh_hosts: None,
            auth_mode: Some(GitHostAuthMode::Auto),
            env_var: None,
            token: None,
            tls: None,
        })
        .unwrap();
    let ws = WorkspaceId("ws-gl-disc".to_owned());
    seed_session(
        &hub,
        &ws,
        "s-gl",
        json!({
            "machineId": "mach_disc",
            "userId": "u1",
            "branchName": "feat/gl-mr",
            "project": {
                "kind": "gitlab",
                "remoteRepo": {
                    "provider": "gitlab",
                    "baseUrl": base_url,
                    "repoPath": "grp/app"
                }
            }
        }),
    );

    discover_gitlab_branches(&rt, &ws, 1_700_000_000_000)
        .await
        .unwrap();
    assert_eq!(
        calls.load(Ordering::SeqCst),
        0,
        "must not call GitLab without a token"
    );

    // Now configure PAT and confirm MR !9 is discovered and linked.
    store
        .upsert_instance(&GitHostUpsertInput {
            id: None,
            kind: Some(GitHostKind::Gitlab),
            base_url: base_url.clone(),
            display_name: None,
            ssh_hosts: None,
            auth_mode: Some(GitHostAuthMode::Pat),
            env_var: None,
            token: Some(Some("glpat-test-token".to_owned())),
            tls: None,
        })
        .unwrap();
    discover_gitlab_branches(&rt, &ws, 1_700_000_010_000)
        .await
        .unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    let fields = hub
        .read_session_meta_fields_map(&ws, "s-gl")
        .unwrap()
        .unwrap();
    assert_eq!(
        fields.get("pullRequests"),
        Some(&json!([{
            "url": format!("{base_url}/grp/app/-/merge_requests/9"),
            "status": "open"
        }]))
    );
    server.abort();
}

#[tokio::test]
async fn http_github_client_discovery_falls_back_to_rest_and_filters_fork_prs() {
    let (base_url, server) = spawn_http_mock(move |method, path, _body| {
        if method == "POST" && path == "/graphql" {
            return (404, "{}".to_owned());
        }
        if method == "GET" && path.starts_with("/repos/acme/widget/pulls?") {
            assert!(path.contains("head=acme%3Afeat%2Fbranch"));
            return (
                200,
                json!([
                    {
                        "number": 5,
                        "html_url": "https://github.com/acme/widget/pull/5",
                        "state": "open",
                        "draft": false,
                        "updated_at": "2026-12-01T00:00:00Z",
                        "head": {
                            "ref": "feat/branch",
                            "sha": "111",
                            "repo": { "full_name": "forker/widget" }
                        }
                    },
                    {
                        "number": 6,
                        "html_url": "https://github.com/acme/widget/pull/6",
                        "state": "open",
                        "draft": false,
                        "updated_at": "2026-12-01T01:00:00Z",
                        "head": {
                            "ref": "feat/branch",
                            "sha": "222",
                            "repo": { "full_name": "acme/widget" }
                        }
                    }
                ])
                .to_string(),
            );
        }
        (404, "{}".to_owned())
    })
    .await;

    let client = HttpGithubPollerClient::new(base_url);
    let found = tokio::task::spawn_blocking(move || {
        client.discover_pull_requests_by_branch("acme/widget", "feat/branch", Some("tok"))
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].pr_number, 6);
    server.abort();
}

#[tokio::test]
async fn gitlab_bg_poller_starts_immediately_when_new_mr_link_appears() {
    let tmp = TempDir::new().unwrap();
    let seen_bodies = Arc::new(Mutex::new(Vec::<String>::new()));
    let seen_h = Arc::clone(&seen_bodies);
    let (base_url, server) = spawn_http_mock(move |method, path, body| {
        if method == "POST" && path == "/api/graphql" {
            seen_h.lock().push(body.to_owned());
            return (
                200,
                json!({
                    "data": {
                        "project": {
                            "id": "gid://gitlab/Project/7",
                            "fullPath": "grp/app",
                            "statusMrs": { "nodes": [] }
                        }
                    }
                })
                .to_string(),
            );
        }
        (404, "{}".to_owned())
    })
    .await;

    let gh_client = Arc::new(StubGithubClient {
        seen_queries: Arc::new(Mutex::new(Vec::new())),
        results: Arc::new(Mutex::new(Vec::new())),
        on_call: None,
    });
    let (rt, hub, _) = make_runtime(&tmp, gh_client);
    let data_dir = rt.project_catalog_data_dir.clone().unwrap();
    let store = GitHostStore::new(
        data_dir.clone(),
        Arc::new(VirtualClock::new(1_700_000_000_000)),
    )
    .with_overrides(BTreeMap::new(), data_dir, true);
    store
        .upsert_instance(&GitHostUpsertInput {
            id: None,
            kind: Some(GitHostKind::Gitlab),
            base_url: base_url.clone(),
            display_name: None,
            ssh_hosts: None,
            auth_mode: Some(GitHostAuthMode::Pat),
            env_var: None,
            token: Some(Some("glpat-test".to_owned())),
            tls: None,
        })
        .unwrap();

    let ws = WorkspaceId("ws-gl-wake".to_owned());
    let mr1 = format!("{base_url}/grp/app/-/merge_requests/1");
    let mr2 = format!("{base_url}/grp/app/-/merge_requests/2");
    seed_session(
        &hub,
        &ws,
        "s-mr",
        json!({
            "machineId": "mach_disc",
            "userId": "u1",
            "pullRequests": [{ "url": mr1, "status": "open" }]
        }),
    );

    let bg = crate::pr_poller_runner::PrPollBgRunner::default();
    let scope = crate::TaskScope::root("gl-bg-wake-test");
    let spawner = scope.spawner();
    let wake = Arc::new(tokio::sync::Notify::new());
    let now_ms = 1_700_000_000_000;

    // 1. Initial pass polls MR !1.
    assert_eq!(
        bg.maybe_start(&rt, &ws, &spawner, &wake, now_ms).await,
        None
    );
    tokio::time::timeout(std::time::Duration::from_secs(5), wake.notified())
        .await
        .expect("initial pass finishes");
    assert_eq!(seen_bodies.lock().len(), 1);
    assert!(seen_bodies.lock()[0].contains("\"1\""));

    // 2. No target change before due time returns future due without starting a new pass.
    let due = bg
        .maybe_start(&rt, &ws, &spawner, &wake, now_ms + 1_000)
        .await;
    assert!(due.is_some_and(|d| d > now_ms + 1_000));
    assert_eq!(seen_bodies.lock().len(), 1);

    // 3. Linking a new MR (!2) before due time starts a pass immediately.
    let mut patch = BTreeMap::new();
    patch.insert(
        "pullRequests".to_owned(),
        json!([
            { "url": mr1, "status": "open" },
            { "url": mr2, "status": "open" }
        ]),
    );
    hub.update_loro_session_meta_fields(&ws, "s-mr", &patch)
        .unwrap();
    assert_eq!(
        bg.maybe_start(&rt, &ws, &spawner, &wake, now_ms + 2_000)
            .await,
        None
    );
    tokio::time::timeout(std::time::Duration::from_secs(5), wake.notified())
        .await
        .expect("new MR pass finishes");
    assert_eq!(seen_bodies.lock().len(), 2);
    assert!(seen_bodies.lock()[1].contains("\"2\""));

    scope.shutdown(std::time::Duration::from_secs(2)).await;
    server.abort();
}

#[tokio::test]
async fn idle_old_and_terminal_sessions_back_off_and_pause_until_activity_moves() {
    let tmp = TempDir::new().unwrap();
    let seen = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
    let client = Arc::new(StubGithubClient {
        seen_queries: Arc::clone(&seen),
        results: Arc::new(Mutex::new(Vec::new())),
        on_call: None,
    });
    let (rt, hub, _) = make_runtime(&tmp, client);
    let ws = WorkspaceId("ws-pacing".to_owned());
    let now = 1_700_000_000_000i64;
    let two_days_ago = now - 2 * 24 * 60 * 60_000;
    let ten_days_ago = now - 10 * 24 * 60 * 60_000;

    seed_session(
        &hub,
        &ws,
        "s-backoff",
        json!({
            "machineId": "mach_disc",
            "userId": "u1",
            "branchName": "feat/backoff",
            "lastMessageAt": two_days_ago,
            "project": { "kind": "github", "repoFullName": "acme/widget" }
        }),
    );
    seed_session(
        &hub,
        &ws,
        "s-stop",
        json!({
            "machineId": "mach_disc",
            "userId": "u1",
            "branchName": "feat/stop",
            "lastMessageAt": ten_days_ago,
            "project": { "kind": "github", "repoFullName": "acme/widget" }
        }),
    );
    seed_session(
        &hub,
        &ws,
        "s-terminal",
        json!({
            "machineId": "mach_disc",
            "userId": "u1",
            "branchName": "feat/merged",
            "lastMessageAt": two_days_ago,
            "project": { "kind": "github", "repoFullName": "acme/widget" },
            "pullRequests": [{ "url": "https://github.com/acme/widget/pull/1", "status": "merged" }]
        }),
    );

    // First pass confirms all three once.
    let s1 = discover_github_branches(&rt, &ws, now).await.unwrap();
    assert_eq!(s1.polled, 3);
    seen.lock().clear();

    // 30 minutes later: none of them should be queried (24h->4h backoff, 7d pause, terminal pause).
    let s2 = discover_github_branches(&rt, &ws, now + 30 * 60_000)
        .await
        .unwrap();
    assert_eq!(s2.polled, 0);
    assert!(seen.lock().is_empty());

    // After 4h: only s-backoff runs; s-stop (7d+) and s-terminal stay paused.
    let s3 = discover_github_branches(&rt, &ws, now + 4 * 60 * 60_000)
        .await
        .unwrap();
    assert_eq!(s3.polled, 1);
    assert_eq!(
        *seen.lock(),
        vec![("acme/widget".to_owned(), "feat/backoff".to_owned())]
    );
    seen.lock().clear();

    // New conversation activity (lastMessageAt moves) wakes s-terminal immediately.
    let mut patch = BTreeMap::new();
    patch.insert("lastMessageAt".to_owned(), json!(now + 4 * 60 * 60_000 + 1));
    hub.update_loro_session_meta_fields(&ws, "s-terminal", &patch)
        .unwrap();
    let s4 = discover_github_branches(&rt, &ws, now + 4 * 60 * 60_000 + 1_000)
        .await
        .unwrap();
    assert_eq!(s4.polled, 1);
    assert_eq!(
        *seen.lock(),
        vec![("acme/widget".to_owned(), "feat/merged".to_owned())]
    );
}

type BatchCallLog = Arc<Mutex<Vec<(String, Vec<String>)>>>;

struct BatchCountingGithubClient {
    batch_calls: BatchCallLog,
}

impl GithubPollerClientPort for BatchCountingGithubClient {
    fn fetch_pull_request(
        &self,
        _repo: &str,
        _pr_number: u64,
        _token: Option<&str>,
    ) -> Result<GithubPullRequestSnapshot, GithubPollError> {
        Err(GithubPollError {
            kind: "not_found".to_owned(),
            retry_after_ms: None,
            message: "unused".to_owned(),
        })
    }
    fn fetch_workflow_runs(
        &self,
        _repo: &str,
        _head_sha: &str,
        _token: Option<&str>,
    ) -> Result<GithubWorkflowRunsSnapshot, GithubPollError> {
        Err(GithubPollError {
            kind: "not_found".to_owned(),
            retry_after_ms: None,
            message: "unused".to_owned(),
        })
    }
    fn discover_pull_requests_by_branches(
        &self,
        repository: &str,
        branches: &[String],
        _token: Option<&str>,
    ) -> Result<std::collections::HashMap<String, Vec<GithubPullRequestSnapshot>>, GithubPollError>
    {
        self.batch_calls
            .lock()
            .push((repository.to_owned(), branches.to_vec()));
        let mut out = std::collections::HashMap::new();
        for b in branches {
            out.insert(
                b.clone(),
                vec![GithubPullRequestSnapshot {
                    url: format!("https://github.com/{repository}/pull/55"),
                    repository: repository.to_owned(),
                    pr_number: 55,
                    state: "open".to_owned(),
                    draft: false,
                    merged: false,
                    head_sha: "abc".to_owned(),
                    branch: Some(b.clone()),
                    head_repository: Some(repository.to_owned()),
                    updated_at_ms: 1_700_000_005_000,
                    ci_state: None,
                    ci_state_unknown: false,
                    head_ci_state: None,
                    merge_state: None,
                    merge_queue_enabled: false,
                    queued_for_merge: false,
                    merge_queue_failure: None,
                }],
            );
        }
        Ok(out)
    }
}

#[tokio::test]
async fn github_discovery_batches_two_sessions_on_one_repo_into_one_query() {
    let tmp = TempDir::new().unwrap();
    let batch_calls = Arc::new(Mutex::new(Vec::new()));
    let client = Arc::new(BatchCountingGithubClient {
        batch_calls: Arc::clone(&batch_calls),
    });
    let (rt, hub, _) = make_runtime(&tmp, client);
    let ws = WorkspaceId("ws-batch".to_owned());
    for (sid, branch) in [("s-1", "feat/a"), ("s-2", "feat/b"), ("s-3", "feat/a")] {
        seed_session(
            &hub,
            &ws,
            sid,
            json!({
                "machineId": "mach_disc",
                "userId": "u1",
                "branchName": branch,
                "project": { "kind": "github", "repoFullName": "acme/widget" }
            }),
        );
    }

    let summary = discover_github_branches(&rt, &ws, 1_700_000_010_000)
        .await
        .unwrap();
    assert_eq!(summary.polled, 3);
    let calls = batch_calls.lock().clone();
    assert_eq!(calls.len(), 1, "expected one batched query for the repo");
    assert_eq!(calls[0].0, "acme/widget");
    assert_eq!(calls[0].1.len(), 2, "expected deduplicated branches");
    assert!(calls[0].1.contains(&"feat/a".to_owned()));
    assert!(calls[0].1.contains(&"feat/b".to_owned()));
}

struct HangingGithubClient {
    entered_tx: tokio::sync::watch::Sender<bool>,
    release_rx: tokio::sync::watch::Receiver<bool>,
}

impl GithubPollerClientPort for HangingGithubClient {
    fn fetch_pull_request(
        &self,
        _repo: &str,
        _pr_number: u64,
        _token: Option<&str>,
    ) -> Result<GithubPullRequestSnapshot, GithubPollError> {
        self.entered_tx.send_replace(true);
        let mut rx = self.release_rx.clone();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        drop(rt.block_on(rx.wait_for(|&released| released)));
        Err(GithubPollError {
            kind: "network".to_owned(),
            retry_after_ms: None,
            message: "released".to_owned(),
        })
    }
    fn fetch_workflow_runs(
        &self,
        _repo: &str,
        _head_sha: &str,
        _token: Option<&str>,
    ) -> Result<GithubWorkflowRunsSnapshot, GithubPollError> {
        Err(GithubPollError {
            kind: "not_found".to_owned(),
            retry_after_ms: None,
            message: "unused".to_owned(),
        })
    }
    fn discover_pull_requests_by_branches(
        &self,
        _repository: &str,
        _branches: &[String],
        _token: Option<&str>,
    ) -> Result<std::collections::HashMap<String, Vec<GithubPullRequestSnapshot>>, GithubPollError>
    {
        self.entered_tx.send_replace(true);
        let mut rx = self.release_rx.clone();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        drop(rt.block_on(rx.wait_for(|&released| released)));
        Err(GithubPollError {
            kind: "network".to_owned(),
            retry_after_ms: None,
            message: "released".to_owned(),
        })
    }
}

#[tokio::test]
async fn supervisor_loop_does_not_block_on_hanging_github_poller() {
    let tmp = TempDir::new().unwrap();
    let (entered_tx, mut entered_rx) = tokio::sync::watch::channel(false);
    let (release_tx, release_rx) = tokio::sync::watch::channel(false);
    let client = Arc::new(HangingGithubClient {
        entered_tx,
        release_rx,
    });
    let (rt, hub, _) = make_runtime(&tmp, client);
    let ws = WorkspaceId("ws-gh-hang".to_owned());
    seed_session(
        &hub,
        &ws,
        "s-gh-hang",
        json!({
            "machineId": "mach_disc",
            "userId": "u1",
            "branchName": "feat/hang",
            "project": { "kind": "github", "repoFullName": "acme/widget" }
        }),
    );

    let bg = crate::pr_poller_runner::PrPollBgRunner::default();
    let scope = crate::TaskScope::root("gh-hang-test");
    let spawner = scope.spawner();
    let wake = Arc::new(tokio::sync::Notify::new());
    let now_ms = 1_700_000_000_000;

    // First maybe_start spawns GitHub discovery in background and returns immediately.
    let first = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        bg.maybe_start(&rt, &ws, &spawner, &wake, now_ms),
    )
    .await
    .expect("maybe_start must not wait on hanging GitHub");
    assert_eq!(first, None);
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        entered_rx.wait_for(|&v| v),
    )
    .await
    .expect("background task entered GitHub client")
    .expect("watch open");

    // A second supervisor tick while GitHub is still hung returns immediately.
    let second = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        bg.maybe_start(&rt, &ws, &spawner, &wake, now_ms + 1_000),
    )
    .await
    .expect("second tick must not block while GitHub hangs");
    assert_eq!(second, None);

    release_tx.send_replace(true);
    scope.shutdown(std::time::Duration::from_secs(2)).await;
}

#[tokio::test]
async fn idle_workspace_runs_one_pass_and_stays_quiet_until_target_appears() {
    let tmp = TempDir::new().unwrap();
    let seen = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
    let client = Arc::new(StubGithubClient {
        seen_queries: Arc::clone(&seen),
        results: Arc::new(Mutex::new(Vec::new())),
        on_call: None,
    });
    let (rt, hub, _) = make_runtime(&tmp, client);
    let ws = WorkspaceId("ws-idle-quiet".to_owned());
    let bg = crate::pr_poller_runner::PrPollBgRunner::default();
    let scope = crate::TaskScope::root("idle-quiet-test");
    let spawner = scope.spawner();
    let wake = Arc::new(tokio::sync::Notify::new());
    let now_ms = 1_700_000_000_000;

    // Initial pass runs once and schedules nothing (returns None, does NOT wake).
    assert_eq!(
        bg.maybe_start(&rt, &ws, &spawner, &wake, now_ms).await,
        None
    );
    scope.shutdown(std::time::Duration::from_secs(2)).await;

    let scope2 = crate::TaskScope::root("idle-quiet-test-2");
    let spawner2 = scope2.spawner();
    // Advance clock well past the old 10s fallback: must NOT start a second pass
    // or schedule a wakeup when there are no targets.
    assert_eq!(
        bg.maybe_start(&rt, &ws, &spawner2, &wake, now_ms + 60_000)
            .await,
        None
    );
    // Also check wake_notify was NOT triggered.
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(50), wake.notified())
            .await
            .is_err(),
        "idle pass must not wake the supervisor"
    );

    // Once a new target appears, maybe_start launches a pass immediately.
    seed_session(
        &hub,
        &ws,
        "s-appears",
        json!({
            "machineId": "mach_disc",
            "userId": "u1",
            "branchName": "feat/new",
            "project": { "kind": "github", "repoFullName": "acme/widget" }
        }),
    );
    assert_eq!(
        bg.maybe_start(&rt, &ws, &spawner2, &wake, now_ms + 61_000)
            .await,
        None
    );
    tokio::time::timeout(std::time::Duration::from_secs(5), wake.notified())
        .await
        .expect("pass runs once a target appears");
    assert_eq!(
        *seen.lock(),
        vec![("acme/widget".to_owned(), "feat/new".to_owned())]
    );
    scope2.shutdown(std::time::Duration::from_secs(2)).await;
}

#[test]
fn discovery_checkpoints_preserve_merge_queue_failure_and_skip_older_updates() {
    let tmp = TempDir::new().unwrap();
    let client = Arc::new(StubGithubClient {
        seen_queries: Arc::new(Mutex::new(Vec::new())),
        results: Arc::new(Mutex::new(Vec::new())),
        on_call: None,
    });
    let (rt, _hub, _poller_store) = make_runtime(&tmp, client);
    let ws = WorkspaceId("ws-disc-cp".to_owned());
    let sid = SessionId("s-disc-cp".to_owned());
    let target = super::DiscoveryTarget {
        workspace_id: ws.clone(),
        session_id: sid.clone(),
        owner_user_id: UserId("u1".to_owned()),
        provider: "github".to_owned(),
        base_url: "https://github.com".to_owned(),
        repo_path: "acme/widget".to_owned(),
        branch: "feat/mq".to_owned(),
        local_project_id: None,
        member_id: None,
        last_message_at_ms: None,
        is_high_lane: true,
        has_terminal_current_pr: false,
        native_credentials: false,
    };
    let snap = GithubPullRequestSnapshot {
        url: "https://github.com/acme/widget/pull/99".to_owned(),
        repository: "acme/widget".to_owned(),
        pr_number: 99,
        state: "open".to_owned(),
        draft: false,
        merged: false,
        head_sha: "abc123".to_owned(),
        branch: Some("feat/mq".to_owned()),
        head_repository: Some("acme/widget".to_owned()),
        updated_at_ms: 2_000,
        ci_state: Some("f".to_owned()),
        ci_state_unknown: false,
        head_ci_state: Some("s".to_owned()),
        merge_state: Some("c".to_owned()),
        merge_queue_enabled: true,
        queued_for_merge: false,
        merge_queue_failure: Some(lody_ports::GithubMergeQueueFailure {
            commit_sha: Some("mq-99".to_owned()),
            reason: Some("timeout".to_owned()),
        }),
    };
    super::write_github_discovery_checkpoint(&rt, &target, &snap, 3_000);
    let scope = lody_ports::AutomationWorkspaceScope {
        machine_id: rt.deps.machine_id.clone(),
        workspace_id: ws,
    };
    let cp_id = lody_kernel::pull_request_checkpoint_id(&sid.0, &snap.url);
    let stored = rt
        .deps
        .automation_store
        .read_source_checkpoint(&scope, &cp_id)
        .unwrap()
        .expect("checkpoint");
    assert_eq!(stored["data"]["mergeQueueFailure"]["commitSha"], "mq-99");
    assert_eq!(stored["data"]["mergeQueueFailure"]["reason"], "timeout");
    assert_eq!(stored["data"]["ciState"], "f");
    assert_eq!(stored["data"]["mergeState"], "c");
    assert_eq!(stored["data"]["headChecks"], "passed");

    let mut older = snap;
    older.updated_at_ms = 1_500;
    older.merge_queue_failure = None;
    older.ci_state = Some("s".to_owned());
    super::write_github_discovery_checkpoint(&rt, &target, &older, 4_000);
    let still_stored = rt
        .deps
        .automation_store
        .read_source_checkpoint(&scope, &cp_id)
        .unwrap()
        .expect("checkpoint");
    assert_eq!(
        still_stored["data"]["mergeQueueFailure"]["commitSha"],
        "mq-99"
    );
}

#[tokio::test]
async fn private_github_repo_polls_and_discovers_via_managed_token_without_ambient_gh() {
    use crate::pr_poller_runner::{collect_workspace_pr_poll_targets, poll_github_targets};
    use lody_ports::{
        AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
        ControlPlanePort, MachineAccessCheck, MachineAccessDecision, PlatformCapability, PortError,
        PortErrorKind, ProfileId, PullRequestAssociation, ScmProviderKind, ScmProviderPort,
        ScmRepoCredential, StreamsSyncToken, WellKnownDiscoveryDocument, WorkspaceSecurityMode,
    };

    const MANAGED_TOKEN: &str = "ghs_managed_private_tok_1";

    struct ManagedBackendStub {
        profile: BackendProfile,
        user_id: Mutex<Option<UserId>>,
        issued_count: AtomicUsize,
    }
    impl ControlPlanePort for ManagedBackendStub {
        fn verify_machine_access(
            &self,
            _check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        fn register_machine(&self, _ws: &WorkspaceId, _mid: &MachineId) -> PortResult<()> {
            Ok(())
        }
        fn mint_streams_sync_token(&self, _ws: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("streams"))
        }
        fn verify_session_history_read(
            &self,
            _ws: &WorkspaceId,
            _mid: &MachineId,
            _sid: &SessionId,
            _tok: &str,
        ) -> PortResult<bool> {
            Ok(true)
        }
        fn has_authenticated_session(&self) -> Option<bool> {
            Some(self.user_id.lock().is_some())
        }
        fn cached_authenticated_user_id(&self) -> Option<UserId> {
            self.user_id.lock().clone()
        }
        fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(self.user_id.lock().clone())
        }
    }
    impl ScmProviderPort for ManagedBackendStub {
        fn provider_kind(&self) -> &ScmProviderKind {
            &ScmProviderKind::GitHubCloud
        }
        fn issue_repo_write_token(
            &self,
            _ws: &WorkspaceId,
            _repo: &str,
            _requester: &UserId,
            _mid: &MachineId,
        ) -> PortResult<ScmRepoCredential> {
            self.issued_count.fetch_add(1, Ordering::SeqCst);
            Ok(ScmRepoCredential {
                provider: ScmProviderKind::GitHubCloud,
                token: MANAGED_TOKEN.to_owned(),
                source: "app".to_owned(),
            })
        }
        fn associate_pull_request(&self, _assoc: &PullRequestAssociation) -> PortResult<bool> {
            Ok(true)
        }
    }
    impl BackendPort for ManagedBackendStub {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            self
        }
        fn scm_provider(&self) -> Option<&dyn ScmProviderPort> {
            Some(self)
        }
    }

    struct PrivateRepoGithubStub {
        seen_tokens: Arc<Mutex<Vec<Option<String>>>>,
    }
    impl GithubPollerClientPort for PrivateRepoGithubStub {
        fn fetch_pull_request(
            &self,
            repository: &str,
            pr_number: u64,
            token: Option<&str>,
        ) -> Result<GithubPullRequestSnapshot, GithubPollError> {
            self.seen_tokens.lock().push(token.map(ToOwned::to_owned));
            if token != Some(MANAGED_TOKEN) {
                return Err(GithubPollError {
                    kind: "auth".to_owned(),
                    retry_after_ms: None,
                    message: "private repo requires auth".to_owned(),
                });
            }
            Ok(GithubPullRequestSnapshot {
                url: format!("https://github.com/{repository}/pull/{pr_number}"),
                repository: repository.to_owned(),
                pr_number,
                state: "open".to_owned(),
                draft: false,
                merged: false,
                head_sha: "sha_priv_1".to_owned(),
                branch: Some("feat/priv".to_owned()),
                head_repository: Some(repository.to_owned()),
                updated_at_ms: 1_700_000_010_000,
                ci_state: Some("f".to_owned()),
                ci_state_unknown: false,
                head_ci_state: None,
                merge_state: Some("c".to_owned()),
                merge_queue_enabled: false,
                queued_for_merge: false,
                merge_queue_failure: None,
            })
        }
        fn fetch_workflow_runs(
            &self,
            repository: &str,
            head_sha: &str,
            token: Option<&str>,
        ) -> Result<GithubWorkflowRunsSnapshot, GithubPollError> {
            self.seen_tokens.lock().push(token.map(ToOwned::to_owned));
            if token != Some(MANAGED_TOKEN) {
                return Err(GithubPollError {
                    kind: "auth".to_owned(),
                    retry_after_ms: None,
                    message: "private repo actions require auth".to_owned(),
                });
            }
            Ok(GithubWorkflowRunsSnapshot {
                repository: repository.to_owned(),
                head_sha: head_sha.to_owned(),
                revision: "wf-rev-1".to_owned(),
                observed_at_ms: 1_700_000_020_000,
                gap: None,
                runs: vec![lody_ports::GithubWorkflowRunItem {
                    id: 777,
                    name: "CI".to_owned(),
                    status: "completed".to_owned(),
                    conclusion: Some("failure".to_owned()),
                    head_sha: head_sha.to_owned(),
                    html_url: Some("https://github.com/acme/private-repo/actions/runs/777".into()),
                    run_attempt: Some(1),
                    updated_at_ms: Some(1_700_000_020_000),
                    head_repository: Some(repository.to_owned()),
                    branch: Some("feat/priv".to_owned()),
                    pr_numbers: vec![42],
                }],
            })
        }
        fn discover_pull_requests_by_branch(
            &self,
            repository: &str,
            branch: &str,
            token: Option<&str>,
        ) -> Result<Vec<GithubPullRequestSnapshot>, GithubPollError> {
            self.seen_tokens.lock().push(token.map(ToOwned::to_owned));
            if token != Some(MANAGED_TOKEN) {
                return Err(GithubPollError {
                    kind: "auth".to_owned(),
                    retry_after_ms: None,
                    message: "private repo discovery requires auth".to_owned(),
                });
            }
            Ok(vec![GithubPullRequestSnapshot {
                url: format!("https://github.com/{repository}/pull/42"),
                repository: repository.to_owned(),
                pr_number: 42,
                state: "open".to_owned(),
                draft: false,
                merged: false,
                head_sha: "sha_priv_1".to_owned(),
                branch: Some(branch.to_owned()),
                head_repository: Some(repository.to_owned()),
                updated_at_ms: 1_700_000_010_000,
                ci_state: Some("f".to_owned()),
                ci_state_unknown: false,
                head_ci_state: None,
                merge_state: Some("c".to_owned()),
                merge_queue_enabled: false,
                queued_for_merge: false,
                merge_queue_failure: None,
            }])
        }
    }

    let tmp = TempDir::new().unwrap();
    let seen_tokens = Arc::new(Mutex::new(Vec::new()));
    let gh_client = Arc::new(PrivateRepoGithubStub {
        seen_tokens: Arc::clone(&seen_tokens),
    });
    let backend = Arc::new(ManagedBackendStub {
        profile: BackendProfile {
            profile_id: ProfileId("lody-cloud".to_owned()),
            server_origin: "https://lody.ai".to_owned(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "lody-cloud".to_owned(),
                control_api_url: "https://convex.test".to_owned(),
                auth_issuer_url: "https://auth.test".to_owned(),
                site_origin: None,
                auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: CapabilitySet::new([
                    PlatformCapability::CloudSync,
                    PlatformCapability::ScmIntegration,
                ]),
            },
            network: BackendNetworkPolicy::default(),
        },
        user_id: Mutex::new(Some(UserId("u_cloud_1".to_owned()))),
        issued_count: AtomicUsize::new(0),
    });

    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir).unwrap();
    let mid = MachineId("mach_disc".to_owned());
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
        projects: Arc::new(MemProjects::default()),
        worktree: Arc::new(GitWorktreeManager::new(tmp.path().join("wt"))),
        clock: Arc::clone(&clock),
        ids: Arc::new(SequentialIdGenerator::new(1)),
        automation_store: Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
        pr_poller_store: Arc::clone(&poller_store) as Arc<dyn PrPollerStorePort>,
        github_poller: gh_client,
        backend: Some(Arc::clone(&backend) as Arc<dyn BackendPort>),
        ..crate::test_support::noop_deps(mid.clone())
    };
    let mut rt = DaemonRuntime::new(deps)
        .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>)
        .with_ambient_github_token_resolver(Arc::new(|| None));
    rt.project_catalog_data_dir = Some(data_dir);

    let ws = WorkspaceId("ws_plain_cloud_1".to_owned());
    // Registers the mount only and suppresses `wake_workspace_supervisor` inside discovery so a
    // background supervisor cannot poll between discovery and status assertions.
    let suppress_supervisor = {
        let cancel = rt.root_cancel.clone();
        tokio::spawn(async move {
            cancel.cancelled().await;
        })
        .abort_handle()
    };
    {
        let mut mounts = rt.workspaces.write();
        mounts
            .attach(&ws, WorkspaceSecurityMode::Plaintext, &rt.root_cancel)
            .unwrap();
        mounts
            .get_mut(&ws)
            .unwrap()
            .set_supervisor_abort(suppress_supervisor.clone());
    }
    seed_session(
        &hub,
        &ws,
        "s-priv-1",
        json!({
            "project": { "kind": "github", "repoFullName": "acme/private-repo" },
            "branchName": "feat/priv",
            "lastMessageAt": 1_700_000_000_000i64,
        }),
    );

    let disc = discover_github_branches(&rt, &ws, 1_700_000_010_000)
        .await
        .expect("discovery pass");
    assert_eq!(
        disc.polled, 1,
        "private repo PR must be discovered via managed token"
    );
    assert_eq!(disc.failed, 0);

    let targets = collect_workspace_pr_poll_targets(&rt, &ws).await;
    assert_eq!(targets.len(), 1, "discovered PR must become a poll target");
    let poll = poll_github_targets(&rt, &targets, 1_700_000_020_000)
        .await
        .expect("poll pass");
    assert_eq!(
        poll.polled,
        1,
        "private repo PR status & CI must poll via managed token: {poll:?}, targets {targets:?}, tokens {:?}",
        seen_tokens.lock()
    );
    assert_eq!(poll.failed, 0);
    assert_eq!(
        backend.issued_count.load(Ordering::SeqCst),
        1,
        "managed token should be cached across discovery + status + workflow polling"
    );
    suppress_supervisor.abort();
    let _ = PortErrorKind::Unauthorized;
}

#[tokio::test]
async fn managed_github_token_401_invalidates_and_retries_once_for_discovery_and_status() {
    use crate::pr_poller_runner::{collect_workspace_pr_poll_targets, poll_github_targets};
    use lody_ports::{
        AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
        ControlPlanePort, MachineAccessCheck, MachineAccessDecision, ManagedGithubToken,
        ManagedGithubTokenOutcome, PlatformCapability, PortError, ProfileId,
        PullRequestAssociation, ScmProviderKind, ScmProviderPort, ScmRepoCredential,
        StreamsSyncToken, WellKnownDiscoveryDocument, WorkspaceSecurityMode,
    };
    use std::collections::VecDeque;

    struct RotatingBackendStub {
        profile: BackendProfile,
        tokens: Mutex<VecDeque<ManagedGithubToken>>,
        seen_invalidated: Mutex<Vec<Option<String>>>,
    }
    impl ControlPlanePort for RotatingBackendStub {
        fn verify_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
            Ok(())
        }
        fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("streams"))
        }
        fn verify_session_history_read(
            &self,
            _: &WorkspaceId,
            _: &MachineId,
            _: &SessionId,
            _: &str,
        ) -> PortResult<bool> {
            Ok(true)
        }
        fn has_authenticated_session(&self) -> Option<bool> {
            Some(true)
        }
        fn cached_authenticated_user_id(&self) -> Option<UserId> {
            Some(UserId("u_rot".to_owned()))
        }
    }
    impl ScmProviderPort for RotatingBackendStub {
        fn provider_kind(&self) -> &ScmProviderKind {
            &ScmProviderKind::GitHubCloud
        }
        fn issue_repo_write_token(
            &self,
            _: &WorkspaceId,
            _: &str,
            _: &UserId,
            _: &MachineId,
        ) -> PortResult<ScmRepoCredential> {
            Err(PortError::capability_unavailable("unused"))
        }
        fn issue_managed_github_poll_token(
            &self,
            _: &WorkspaceId,
            _: &str,
            _: &UserId,
            _: &MachineId,
            invalidated_personal_token: Option<&str>,
        ) -> PortResult<ManagedGithubTokenOutcome> {
            self.seen_invalidated
                .lock()
                .push(invalidated_personal_token.map(ToOwned::to_owned));
            let next = self.tokens.lock().pop_front().expect("queued token");
            Ok(ManagedGithubTokenOutcome::Issued(next))
        }
        fn associate_pull_request(&self, _: &PullRequestAssociation) -> PortResult<bool> {
            Ok(true)
        }
    }
    impl BackendPort for RotatingBackendStub {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            self
        }
        fn scm_provider(&self) -> Option<&dyn ScmProviderPort> {
            Some(self)
        }
    }

    struct RejectFirstTokenGithub {
        active_token: Mutex<&'static str>,
    }
    impl GithubPollerClientPort for RejectFirstTokenGithub {
        fn fetch_pull_request(
            &self,
            repository: &str,
            pr_number: u64,
            token: Option<&str>,
        ) -> Result<GithubPullRequestSnapshot, GithubPollError> {
            if token != Some(*self.active_token.lock()) {
                return Err(GithubPollError {
                    kind: "token_invalid".to_owned(),
                    retry_after_ms: None,
                    message: "401 bad credentials".to_owned(),
                });
            }
            Ok(GithubPullRequestSnapshot {
                url: format!("https://github.com/{repository}/pull/{pr_number}"),
                repository: repository.to_owned(),
                pr_number,
                state: "open".to_owned(),
                draft: false,
                merged: false,
                head_sha: "sha_rot".to_owned(),
                branch: Some("feat/rot".to_owned()),
                head_repository: Some(repository.to_owned()),
                updated_at_ms: 1_700_000_020_000,
                ci_state: Some("s".to_owned()),
                ci_state_unknown: false,
                head_ci_state: None,
                merge_state: Some("c".to_owned()),
                merge_queue_enabled: false,
                queued_for_merge: false,
                merge_queue_failure: None,
            })
        }
        fn fetch_workflow_runs(
            &self,
            repository: &str,
            head_sha: &str,
            token: Option<&str>,
        ) -> Result<GithubWorkflowRunsSnapshot, GithubPollError> {
            if token != Some(*self.active_token.lock()) {
                return Err(GithubPollError {
                    kind: "token_invalid".to_owned(),
                    retry_after_ms: None,
                    message: "401 bad credentials".to_owned(),
                });
            }
            Ok(GithubWorkflowRunsSnapshot {
                repository: repository.to_owned(),
                head_sha: head_sha.to_owned(),
                revision: "wf-rot".to_owned(),
                observed_at_ms: 1_700_000_020_000,
                gap: None,
                runs: Vec::new(),
            })
        }
        fn discover_pull_requests_by_branch(
            &self,
            repository: &str,
            branch: &str,
            token: Option<&str>,
        ) -> Result<Vec<GithubPullRequestSnapshot>, GithubPollError> {
            if token != Some(*self.active_token.lock()) {
                return Err(GithubPollError {
                    kind: "token_invalid".to_owned(),
                    retry_after_ms: None,
                    message: "401 bad credentials".to_owned(),
                });
            }
            Ok(vec![GithubPullRequestSnapshot {
                url: format!("https://github.com/{repository}/pull/88"),
                repository: repository.to_owned(),
                pr_number: 88,
                state: "open".to_owned(),
                draft: false,
                merged: false,
                head_sha: "sha_rot".to_owned(),
                branch: Some(branch.to_owned()),
                head_repository: Some(repository.to_owned()),
                updated_at_ms: 1_700_000_010_000,
                ci_state: Some("s".to_owned()),
                ci_state_unknown: false,
                head_ci_state: None,
                merge_state: Some("c".to_owned()),
                merge_queue_enabled: false,
                queued_for_merge: false,
                merge_queue_failure: None,
            }])
        }
    }

    let tmp = TempDir::new().unwrap();
    let gh_client = Arc::new(RejectFirstTokenGithub {
        active_token: Mutex::new("ghs_app_v2"),
    });
    let backend = Arc::new(RotatingBackendStub {
        profile: BackendProfile {
            profile_id: ProfileId("lody-cloud".to_owned()),
            server_origin: "https://lody.ai".to_owned(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "lody-cloud".to_owned(),
                control_api_url: "https://convex.test".to_owned(),
                auth_issuer_url: "https://auth.test".to_owned(),
                site_origin: None,
                auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: CapabilitySet::new([
                    PlatformCapability::CloudSync,
                    PlatformCapability::ScmIntegration,
                ]),
            },
            network: BackendNetworkPolicy::default(),
        },
        tokens: Mutex::new(VecDeque::from([
            // 1. Stale personal token rejected on discovery -> invalidatedPersonalToken sent.
            ManagedGithubToken::new(
                "gho_stale_personal".to_owned(),
                None,
                "personal".to_owned(),
                Some("github:user:rot".to_owned()),
            ),
            // 2. Replacement App token succeeds on discovery retry.
            ManagedGithubToken::new(
                "ghs_app_v2".to_owned(),
                None,
                "app".to_owned(),
                Some("github:installation:2".to_owned()),
            ),
            // 3. Rotated App token succeeds on status retry after v2 expires.
            ManagedGithubToken::new(
                "ghs_app_v3".to_owned(),
                None,
                "app".to_owned(),
                Some("github:installation:2".to_owned()),
            ),
        ])),
        seen_invalidated: Mutex::new(Vec::new()),
    });

    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir).unwrap();
    let mid = MachineId("mach_disc".to_owned());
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
        projects: Arc::new(MemProjects::default()),
        worktree: Arc::new(GitWorktreeManager::new(tmp.path().join("wt"))),
        clock: Arc::clone(&clock),
        ids: Arc::new(SequentialIdGenerator::new(1)),
        automation_store: Arc::clone(&auto_store) as Arc<dyn AutomationStorePort>,
        pr_poller_store: Arc::clone(&poller_store) as Arc<dyn PrPollerStorePort>,
        github_poller: Arc::clone(&gh_client) as Arc<dyn GithubPollerClientPort>,
        backend: Some(Arc::clone(&backend) as Arc<dyn BackendPort>),
        ..crate::test_support::noop_deps(mid.clone())
    };
    let mut rt = DaemonRuntime::new(deps)
        .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>)
        .with_ambient_github_token_resolver(Arc::new(|| None));
    rt.project_catalog_data_dir = Some(data_dir);

    let ws = WorkspaceId("ws_rot_1".to_owned());
    // Registers the mount only and suppresses `wake_workspace_supervisor` inside discovery so a
    // background supervisor cannot poll between discovery and status assertions.
    let suppress_supervisor = {
        let cancel = rt.root_cancel.clone();
        tokio::spawn(async move {
            cancel.cancelled().await;
        })
        .abort_handle()
    };
    {
        let mut mounts = rt.workspaces.write();
        mounts
            .attach(&ws, WorkspaceSecurityMode::Plaintext, &rt.root_cancel)
            .unwrap();
        mounts
            .get_mut(&ws)
            .unwrap()
            .set_supervisor_abort(suppress_supervisor.clone());
    }
    seed_session(
        &hub,
        &ws,
        "s-rot-1",
        json!({
            "project": { "kind": "github", "repoFullName": "acme/rot-priv" },
            "branchName": "feat/rot",
            "lastMessageAt": 1_700_000_000_000i64,
        }),
    );

    // Discovery hits 401 on gho_stale_personal, invalidates it, sends invalidatedPersonalToken,
    // gets ghs_app_v2, and succeeds on the single retry.
    let disc = discover_github_branches(&rt, &ws, 1_700_000_010_000)
        .await
        .expect("discovery rotation");
    assert_eq!(disc.polled, 1);
    assert_eq!(disc.failed, 0);
    assert_eq!(
        *backend.seen_invalidated.lock(),
        vec![None, Some("gho_stale_personal".to_owned())]
    );

    // Now rotate server active token to ghs_app_v3 -> PR status poll hits 401 on cached v2,
    // invalidates v2, fetches v3, and succeeds on single retry!
    *gh_client.active_token.lock() = "ghs_app_v3";
    let targets = collect_workspace_pr_poll_targets(&rt, &ws).await;
    let poll = poll_github_targets(&rt, &targets, 1_700_000_020_000)
        .await
        .expect("status rotation");
    assert_eq!(poll.polled, 1);
    assert_eq!(poll.failed, 0);
    suppress_supervisor.abort();
}
