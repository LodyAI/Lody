#![forbid(unsafe_code)]

//! Hosted GitHub PR webhook association gate matching TS `createCloudPrAssociationPort`.
//!
//! Strictly plaintext-hosted GitHub only: encrypted (`e2ee`), unknown-mode, local-only,
//! and GitLab targets never call the hosted backend endpoint.

use crate::DaemonRuntime;
use crate::invocation_context::effective_workspace_security_mode;
use lody_app::{PortError, PortErrorKind};
use lody_ports::{PullRequestAssociation, WorkspaceSecurityMode};
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

const RETRY_BASE_MS: i64 = 60_000;
const RETRY_MAX_MS: i64 = 15 * 60_000;
const MAX_FAILURES: usize = 256;
const MAX_ATTEMPTS: u32 = 6;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AssociationOutcome {
    /// Hosted association is not applicable (local-only, e2ee, unknown mode, or GitLab).
    Disabled,
    /// Hosted webhook linkage is confirmed for this session and PR URL.
    Confirmed,
    /// Hosted association failed, is in cooldown, exhausted, or hit capacity.
    Unconfirmed,
}

#[derive(Debug, Clone)]
struct FailureState {
    attempts: u32,
    delay_ms: i64,
    retry_at_ms: i64,
}

#[derive(Default)]
struct GateInner {
    confirmed: HashMap<(String, String), HashSet<String>>,
    failures: HashMap<(String, String), FailureState>,
    unconfirmed_attempted_at: HashMap<String, i64>,
    capacity_reported: bool,
}

/// Shared retry/backoff and confirmation gate for `github:associatePullRequestForCli`.
#[derive(Clone, Default)]
pub(crate) struct PrAssociationGate {
    inner: Arc<Mutex<GateInner>>,
}

impl PrAssociationGate {
    pub(crate) fn last_unconfirmed_attempt(&self, target_key: &str) -> Option<i64> {
        self.inner
            .lock()
            .unconfirmed_attempted_at
            .get(target_key)
            .copied()
    }

    pub(crate) fn record_unconfirmed_attempt(&self, target_key: &str, now_ms: i64) {
        self.inner
            .lock()
            .unconfirmed_attempted_at
            .insert(target_key.to_owned(), now_ms);
    }

    pub(crate) fn clear_unconfirmed_attempt(&self, target_key: &str) {
        self.inner
            .lock()
            .unconfirmed_attempted_at
            .remove(target_key);
    }

    /// Returns `AssociationOutcome::Confirmed` immediately if already confirmed,
    /// `Disabled` when the runtime/workspace is not eligible for hosted GitHub
    /// webhook linkage, or runs the backend call under bounded backoff.
    pub(crate) async fn associate_github_pr(
        &self,
        runtime: &DaemonRuntime,
        association: PullRequestAssociation,
        canonical_key: &str,
        now_ms: i64,
    ) -> AssociationOutcome {
        if !matches!(
            effective_workspace_security_mode(runtime, &association.workspace_id),
            WorkspaceSecurityMode::Plaintext
        ) {
            return AssociationOutcome::Disabled;
        }
        let Some(backend) = runtime.deps.backend.clone() else {
            return AssociationOutcome::Disabled;
        };
        if !runtime
            .deps
            .backend
            .as_ref()
            .and_then(|b| b.scm_provider())
            .is_some_and(|scm| {
                matches!(
                    scm.provider_kind(),
                    lody_ports::ScmProviderKind::GitHubCloud
                )
            })
        {
            return AssociationOutcome::Disabled;
        }
        let session_key = (
            association.workspace_id.0.clone(),
            association.session_id.0.clone(),
        );
        let repo_key = (
            association.workspace_id.0.clone(),
            association.repo_full_name.trim().to_ascii_lowercase(),
        );
        let (attempts, prev_delay) = {
            let mut guard = self.inner.lock();
            if guard
                .confirmed
                .get(&session_key)
                .is_some_and(|set| set.contains(canonical_key))
            {
                return AssociationOutcome::Confirmed;
            }
            if let Some(prev) = guard.failures.get(&repo_key) {
                if prev.attempts >= MAX_ATTEMPTS || now_ms < prev.retry_at_ms {
                    return AssociationOutcome::Unconfirmed;
                }
                let next_attempts = prev.attempts + 1;
                let prev_delay = prev.delay_ms;
                guard.failures.insert(
                    repo_key.clone(),
                    FailureState {
                        attempts: next_attempts,
                        delay_ms: prev_delay,
                        // Reserve slot while in flight so concurrent calls do not stampede.
                        retry_at_ms: i64::MAX,
                    },
                );
                (next_attempts, Some(prev_delay))
            } else {
                if guard.failures.len() >= MAX_FAILURES {
                    if !guard.capacity_reported {
                        guard.capacity_reported = true;
                        lody_telemetry::tracing::error!(
                            "[PR association] Retry tracking is full ({MAX_FAILURES} repos). New repository associations are paused until failed GitHub connections are resolved and the daemon restarts."
                        );
                    }
                    return AssociationOutcome::Unconfirmed;
                }
                guard.failures.insert(
                    repo_key.clone(),
                    FailureState {
                        attempts: 1,
                        delay_ms: 0,
                        retry_at_ms: i64::MAX,
                    },
                );
                (1, None)
            }
        };

        let assoc_for_call = association.clone();
        let result = tokio::task::spawn_blocking(move || -> Result<bool, PortError> {
            let Some(scm) = backend.scm_provider() else {
                return Ok(false);
            };
            scm.associate_pull_request(&assoc_for_call)
        })
        .await;

        let err_opt = match result {
            Ok(Ok(true)) => {
                let mut guard = self.inner.lock();
                guard.failures.remove(&repo_key);
                guard
                    .confirmed
                    .entry(session_key)
                    .or_default()
                    .insert(canonical_key.to_owned());
                return AssociationOutcome::Confirmed;
            }
            Ok(Ok(false)) => None,
            Ok(Err(err)) => Some(err),
            Err(join_err) => Some(PortError::new(
                PortErrorKind::Internal,
                join_err.to_string(),
            )),
        };

        let immediate_max = err_opt.as_ref().is_some_and(|e| {
            matches!(
                e.kind,
                PortErrorKind::Unauthorized | PortErrorKind::Forbidden
            )
        });
        let delay_ms = if immediate_max {
            RETRY_MAX_MS
        } else {
            prev_delay
                .map(|d| d.saturating_mul(2))
                .unwrap_or(RETRY_BASE_MS)
                .clamp(RETRY_BASE_MS, RETRY_MAX_MS)
        };
        self.inner.lock().failures.insert(
            repo_key,
            FailureState {
                attempts,
                delay_ms,
                retry_at_ms: now_ms.saturating_add(delay_ms),
            },
        );
        if attempts == MAX_ATTEMPTS {
            let reason = err_opt
                .as_ref()
                .map_or_else(|| "rejected".to_owned(), |e| format!("{:?}", e.kind));
            lody_telemetry::tracing::error!(
                workspace_id = %association.workspace_id.0,
                repository = %association.repo_full_name,
                reason = %reason,
                "[PR association] Automatic association retries stopped after {MAX_ATTEMPTS} failed attempts. GitHub PR observation continues independently."
            );
        } else if let Some(err) = err_opt {
            lody_telemetry::tracing::debug!(
                workspace_id = %association.workspace_id.0,
                repository = %association.repo_full_name,
                pr_url = %association.pr_url,
                error_kind = ?err.kind,
                "webhook PR association failed; will back off"
            );
        }
        AssociationOutcome::Unconfirmed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{NoopAcp, NoopArtifacts, NoopDiff, NoopHistory, NoopInbox};
    use crate::{DaemonDependencies, WorkspaceSecurityMode};
    use lody_app::{LocalProjectRecord, MachineId, PortResult, SessionId, WorkspaceId};
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_ports::{
        BackendPort, BackendProfile, ControlPlanePort, DataPlaneSyncPort, LocalProjectGitSummary,
        LocalProjectId, ManagedArtifactSource, ProjectStorePort, ScmProviderKind, ScmProviderPort,
        ScmRepoCredential, SequentialIdGenerator, StaticMachineIdentity, StorageLeaseMode,
        UnavailableAutomationSandbox, UnavailableGithubPollerClient, UnavailablePtyPort,
        UnavailableScheduleLedger, UnavailableScheduleRepo, UserId, VirtualClock,
    };
    use lody_sqlite::{SqliteAutomationStore, SqliteDataLayout, SqlitePrPollerStore};
    use lody_worktree::GitWorktreeManager;
    use std::collections::BTreeMap;
    use std::path::Path;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::TempDir;

    #[derive(Default)]
    struct NoopProjects;
    impl ProjectStorePort for NoopProjects {
        fn for_workspace(&self, _: &WorkspaceId) -> Option<Box<dyn ProjectStorePort>> {
            None
        }
        fn register_project(&self, _: &str, _: &Path) -> PortResult<LocalProjectRecord> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn list_projects(&self) -> PortResult<Vec<LocalProjectRecord>> {
            Ok(Vec::new())
        }
        fn get_project(&self, _: &LocalProjectId) -> PortResult<Option<LocalProjectRecord>> {
            Ok(None)
        }
        fn sync_project_git_summary(
            &self,
            _: &LocalProjectId,
            _: &LocalProjectGitSummary,
        ) -> PortResult<bool> {
            Ok(false)
        }
    }

    struct StubControlPlane;
    impl ControlPlanePort for StubControlPlane {
        fn verify_machine_access(
            &self,
            _: &lody_ports::MachineAccessCheck,
        ) -> PortResult<lody_ports::MachineAccessDecision> {
            Ok(lody_ports::MachineAccessDecision::Allowed)
        }
        fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
            Ok(())
        }
        fn mint_streams_sync_token(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<lody_ports::StreamsSyncToken> {
            Err(PortError::capability_unavailable("stub"))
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
    }

    struct StubScm {
        calls: Arc<AtomicUsize>,
        next_error: Arc<Mutex<Option<PortError>>>,
    }
    impl ScmProviderPort for StubScm {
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
        fn associate_pull_request(&self, _: &PullRequestAssociation) -> PortResult<bool> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if let Some(err) = self.next_error.lock().clone() {
                return Err(err);
            }
            Ok(true)
        }
    }

    struct StubBackend {
        profile: BackendProfile,
        cp: StubControlPlane,
        scm: StubScm,
    }
    impl BackendPort for StubBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            &self.cp
        }
        fn scm_provider(&self) -> Option<&dyn ScmProviderPort> {
            Some(&self.scm)
        }
    }

    fn make_rt(
        tmp: &TempDir,
        ws_id: &str,
        mode: WorkspaceSecurityMode,
        calls: Arc<AtomicUsize>,
        next_error: Arc<Mutex<Option<PortError>>>,
    ) -> DaemonRuntime {
        let mid = MachineId("m-assoc".to_owned());
        let hub = LoroEngineHub::open_dir(tmp.path(), mid.clone()).unwrap();
        let auto_store = Arc::new(SqliteAutomationStore::new(SqliteDataLayout::new(
            tmp.path().join("auto"),
        )));
        let poller_store =
            Arc::new(SqlitePrPollerStore::open(tmp.path().join("poller.sqlite")).unwrap());
        let backend = Arc::new(StubBackend {
            profile: BackendProfile {
                profile_id: lody_ports::ProfileId("prof-assoc".to_owned()),
                server_origin: "https://mock.lody.local".to_owned(),
                discovery: lody_ports::WellKnownDiscoveryDocument {
                    schema_version: 1,
                    instance_id: "inst-assoc".to_owned(),
                    control_api_url: "https://mock.lody.local".to_owned(),
                    auth_issuer_url: "https://mock.lody.local".to_owned(),
                    site_origin: None,
                    auth_methods: Vec::new(),
                    streams_sync_url: None,
                    blob_service_url: None,
                    artifact_mirror_url: None,
                    preview_tunnel_url: None,
                    iroh_relays: None,
                    capabilities: lody_ports::CapabilitySet::local_only(),
                },
                network: lody_ports::BackendNetworkPolicy::default(),
            },
            cp: StubControlPlane,
            scm: StubScm { calls, next_error },
        });
        let deps = DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid)),
            default_cwd: tmp.path().to_path_buf(),
            shell_command: ("/bin/sh".to_owned(), vec![]),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
            inbox: Arc::new(NoopInbox),
            history: Arc::new(NoopHistory),
            projects: Arc::new(NoopProjects),
            worktree: Arc::new(GitWorktreeManager::new(tmp.path().join("wt"))),
            diff_store: Arc::new(NoopDiff),
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(NoopAcp),
            pty: Arc::new(UnavailablePtyPort),
            backend: Some(backend),
            clock: Arc::new(VirtualClock::new(1_700_000_000_000)),
            ids: Arc::new(SequentialIdGenerator::new(1)),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: auto_store,
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: poller_store,
            github_poller: Arc::new(UnavailableGithubPollerClient),
            storage_lease: None,
        };
        let rt = DaemonRuntime::new(deps)
            .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
        let root_token = tokio_util::sync::CancellationToken::new();
        rt.workspaces
            .write()
            .attach(&WorkspaceId(ws_id.to_owned()), mode, &root_token)
            .expect("attach workspace");
        rt
    }

    fn sample_assoc(ws: &str, repo: &str, pr_num: u64) -> PullRequestAssociation {
        PullRequestAssociation {
            workspace_id: WorkspaceId(ws.to_owned()),
            session_id: SessionId("s-1".to_owned()),
            repo_full_name: repo.to_owned(),
            pr_number: pr_num,
            pr_url: format!("https://github.com/{repo}/pull/{pr_num}"),
            branch: "feat/x".to_owned(),
            status: "open".to_owned(),
        }
    }

    #[tokio::test]
    async fn disabled_for_encrypted_and_unknown_workspaces() {
        let tmp_e2ee = TempDir::new().unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let err = Arc::new(Mutex::new(None));
        let rt_e2ee = make_rt(
            &tmp_e2ee,
            "ws-1",
            WorkspaceSecurityMode::Encrypted {
                genesis_hash: "abc".to_owned(),
            },
            Arc::clone(&calls),
            Arc::clone(&err),
        );
        let gate = PrAssociationGate::default();
        assert_eq!(
            gate.associate_github_pr(
                &rt_e2ee,
                sample_assoc("ws-1", "acme/app", 1),
                "https://github.com/acme/app/pull/1",
                1000,
            )
            .await,
            AssociationOutcome::Disabled
        );
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        let tmp_unk = TempDir::new().unwrap();
        let rt_unk = make_rt(
            &tmp_unk,
            "ws-1",
            WorkspaceSecurityMode::Unknown,
            Arc::clone(&calls),
            err,
        );
        assert_eq!(
            gate.associate_github_pr(
                &rt_unk,
                sample_assoc("ws-1", "acme/app", 1),
                "https://github.com/acme/app/pull/1",
                1000,
            )
            .await,
            AssociationOutcome::Disabled
        );
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn backoff_forbidden_cooldown_exhaustion_and_confirmation_cache() {
        let tmp = TempDir::new().unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let err = Arc::new(Mutex::new(Some(PortError::new(
            PortErrorKind::NotFound,
            "repository_not_linked",
        ))));
        let rt = make_rt(
            &tmp,
            "ws-p",
            WorkspaceSecurityMode::Plaintext,
            Arc::clone(&calls),
            Arc::clone(&err),
        );
        let gate = PrAssociationGate::default();
        let key = "https://github.com/acme/app/pull/7";
        let assoc = sample_assoc("ws-p", "acme/app", 7);

        // Attempt 1 fails -> 60s backoff.
        assert_eq!(
            gate.associate_github_pr(&rt, assoc.clone(), key, 0).await,
            AssociationOutcome::Unconfirmed
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        // Inside 60s window -> skipped with no network call.
        assert_eq!(
            gate.associate_github_pr(&rt, assoc.clone(), key, 30_000)
                .await,
            AssociationOutcome::Unconfirmed
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Success clears failure budget and caches confirmation.
        *err.lock() = None;
        assert_eq!(
            gate.associate_github_pr(&rt, assoc.clone(), key, 60_000)
                .await,
            AssociationOutcome::Confirmed
        );
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        // Confirmed PR never calls backend again.
        assert_eq!(
            gate.associate_github_pr(&rt, assoc.clone(), key, 120_000)
                .await,
            AssociationOutcome::Confirmed
        );
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // 403 takes full 15m cooldown immediately on a new repo.
        *err.lock() = Some(PortError::new(PortErrorKind::Forbidden, "denied"));
        let assoc2 = sample_assoc("ws-p", "acme/denied", 9);
        let key2 = "https://github.com/acme/denied/pull/9";
        assert_eq!(
            gate.associate_github_pr(&rt, assoc2.clone(), key2, 0).await,
            AssociationOutcome::Unconfirmed
        );
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        assert_eq!(
            gate.associate_github_pr(&rt, assoc2.clone(), key2, RETRY_MAX_MS - 1)
                .await,
            AssociationOutcome::Unconfirmed
        );
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        // Exhaust remaining 5 attempts at 15m intervals, then stop permanently.
        let mut t = RETRY_MAX_MS;
        for _ in 0..5 {
            assert_eq!(
                gate.associate_github_pr(&rt, assoc2.clone(), key2, t).await,
                AssociationOutcome::Unconfirmed
            );
            t += RETRY_MAX_MS;
        }
        assert_eq!(calls.load(Ordering::SeqCst), 8);
        assert_eq!(
            gate.associate_github_pr(&rt, assoc2, key2, t + RETRY_MAX_MS)
                .await,
            AssociationOutcome::Unconfirmed
        );
        assert_eq!(calls.load(Ordering::SeqCst), 8);
    }

    #[tokio::test]
    async fn unlinked_app_repo_backs_off_instead_of_querying_every_pass() {
        use lody_ports::{
            EnginePort, GithubPollError, GithubPollerClientPort, GithubPullRequestSnapshot,
            GithubWorkflowRunsSnapshot, SessionMetaSnapshot, SessionRunStatus,
        };

        struct CountingDiscoveryClient(Arc<AtomicUsize>);
        impl GithubPollerClientPort for CountingDiscoveryClient {
            fn fetch_pull_request(
                &self,
                _: &str,
                _: u64,
                _: Option<&str>,
            ) -> Result<GithubPullRequestSnapshot, GithubPollError> {
                Err(GithubPollError {
                    kind: "not_found".to_owned(),
                    retry_after_ms: None,
                    message: "unused".to_owned(),
                })
            }
            fn fetch_workflow_runs(
                &self,
                _: &str,
                _: &str,
                _: Option<&str>,
            ) -> Result<GithubWorkflowRunsSnapshot, GithubPollError> {
                Err(GithubPollError {
                    kind: "not_found".to_owned(),
                    retry_after_ms: None,
                    message: "unused".to_owned(),
                })
            }
            fn discover_pull_requests_by_branches(
                &self,
                repo: &str,
                branches: &[String],
                _: Option<&str>,
            ) -> Result<HashMap<String, Vec<GithubPullRequestSnapshot>>, GithubPollError>
            {
                self.0.fetch_add(1, Ordering::SeqCst);
                let mut out = HashMap::new();
                for b in branches {
                    out.insert(
                        b.clone(),
                        vec![GithubPullRequestSnapshot {
                            url: format!("https://github.com/{repo}/pull/42"),
                            repository: repo.to_owned(),
                            pr_number: 42,
                            state: "open".to_owned(),
                            draft: false,
                            merged: false,
                            head_sha: "abc".to_owned(),
                            branch: Some(b.clone()),
                            head_repository: Some(repo.to_owned()),
                            updated_at_ms: 1_700_000_000_000,
                            ci_state: None,
                            merge_state: None,
                            queued_for_merge: false,
                            merge_queue_failure: None,
                        }],
                    );
                }
                Ok(out)
            }
        }

        let tmp = TempDir::new().unwrap();
        let assoc_calls = Arc::new(AtomicUsize::new(0));
        let gh_calls = Arc::new(AtomicUsize::new(0));
        let err = Arc::new(Mutex::new(Some(PortError::new(
            PortErrorKind::NotFound,
            "repository_not_linked",
        ))));
        let mid = MachineId("m-assoc".to_owned());
        let hub = LoroEngineHub::open_dir(tmp.path(), mid.clone()).unwrap();
        let auto_store = Arc::new(SqliteAutomationStore::new(SqliteDataLayout::new(
            tmp.path().join("auto"),
        )));
        let poller_store =
            Arc::new(SqlitePrPollerStore::open(tmp.path().join("poller.sqlite")).unwrap());
        let backend = Arc::new(StubBackend {
            profile: BackendProfile {
                profile_id: lody_ports::ProfileId("prof-assoc".to_owned()),
                server_origin: "https://mock.lody.local".to_owned(),
                discovery: lody_ports::WellKnownDiscoveryDocument {
                    schema_version: 1,
                    instance_id: "inst-assoc".to_owned(),
                    control_api_url: "https://mock.lody.local".to_owned(),
                    auth_issuer_url: "https://mock.lody.local".to_owned(),
                    site_origin: None,
                    auth_methods: Vec::new(),
                    streams_sync_url: None,
                    blob_service_url: None,
                    artifact_mirror_url: None,
                    preview_tunnel_url: None,
                    iroh_relays: None,
                    capabilities: lody_ports::CapabilitySet::local_only(),
                },
                network: lody_ports::BackendNetworkPolicy::default(),
            },
            cp: StubControlPlane,
            scm: StubScm {
                calls: Arc::clone(&assoc_calls),
                next_error: err,
            },
        });
        let deps = DaemonDependencies {
            machine_id: mid.clone(),
            identity: Arc::new(StaticMachineIdentity(mid.clone())),
            default_cwd: tmp.path().to_path_buf(),
            shell_command: ("/bin/sh".to_owned(), vec![]),
            agent_env_builder: Arc::new(|_| BTreeMap::new()),
            terminal_env_builder: Arc::new(|_| BTreeMap::new()),
            storage_lease_mode: StorageLeaseMode::OnlineHost,
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
            inbox: Arc::new(NoopInbox),
            history: Arc::new(NoopHistory),
            projects: Arc::new(NoopProjects),
            worktree: Arc::new(GitWorktreeManager::new(tmp.path().join("wt"))),
            diff_store: Arc::new(NoopDiff),
            artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
            acp: Arc::new(NoopAcp),
            pty: Arc::new(UnavailablePtyPort),
            backend: Some(backend),
            clock: Arc::new(VirtualClock::new(1_700_000_000_000)),
            ids: Arc::new(SequentialIdGenerator::new(1)),
            schedule_repo: Arc::new(UnavailableScheduleRepo),
            schedule_ledger: Arc::new(UnavailableScheduleLedger),
            automation_store: auto_store,
            automation_sandbox: Arc::new(UnavailableAutomationSandbox),
            pr_poller_store: poller_store,
            github_poller: Arc::new(CountingDiscoveryClient(Arc::clone(&gh_calls))),
            storage_lease: None,
        };
        let rt = DaemonRuntime::new(deps)
            .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>);
        let ws = WorkspaceId("ws-unlinked".to_owned());
        let root_token = tokio_util::sync::CancellationToken::new();
        rt.workspaces
            .write()
            .attach(&ws, WorkspaceSecurityMode::Plaintext, &root_token)
            .unwrap();

        let now = 1_700_000_000_000i64;
        let two_days_ago = now - 2 * 24 * 60 * 60_000;
        let engine = RepoEngineClient::new(Arc::clone(&hub));
        engine
            .upsert_session_meta(&SessionMetaSnapshot {
                workspace_id: ws.clone(),
                session_id: SessionId("s-u".to_owned()),
                root_session_id: SessionId("s-u".to_owned()),
                owner_user_id: UserId("u1".to_owned()),
                owner_machine_id: mid,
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
                linked_pull_requests: Vec::new(),
            })
            .unwrap();
        let mut fields = BTreeMap::new();
        fields.insert("machineId".to_owned(), serde_json::json!("m-assoc"));
        fields.insert("userId".to_owned(), serde_json::json!("u1"));
        fields.insert("branchName".to_owned(), serde_json::json!("feat/no-app"));
        fields.insert("lastMessageAt".to_owned(), serde_json::json!(two_days_ago));
        fields.insert(
            "project".to_owned(),
            serde_json::json!({ "kind": "github", "repoFullName": "acme/unlinked" }),
        );
        hub.update_loro_session_meta_fields(&ws, "s-u", &fields)
            .unwrap();

        let gate = PrAssociationGate::default();
        let discover = |at: i64| {
            crate::pr_poller_runner::pr_branch_discovery::discover_github_branches_with_association(
                &rt,
                &ws,
                at,
                Some(&gate),
            )
        };

        // Pass 1 discovers PR #42 and attempts association once.
        discover(now).await.unwrap();
        assert_eq!(gh_calls.load(Ordering::SeqCst), 1);
        assert_eq!(assoc_calls.load(Ordering::SeqCst), 1);
        let prs = hub
            .read_session_meta_fields_map(&ws, "s-u")
            .unwrap()
            .unwrap()
            .get("pullRequests")
            .cloned()
            .unwrap();
        assert_eq!(
            prs,
            serde_json::json!([{ "url": "https://github.com/acme/unlinked/pull/42", "status": "open" }])
        );

        // Passes well inside the 4h idle backoff window must NOT re-query GitHub.
        discover(now + 60_000).await.unwrap();
        discover(now + 30 * 60_000).await.unwrap();
        assert_eq!(gh_calls.load(Ordering::SeqCst), 1);

        // At +4h, discovery runs once and association retries; continue until 6 attempts exhaust.
        for step in 1..=7i64 {
            discover(now + step * 4 * 60 * 60_000).await.unwrap();
        }
        // Pass 1 + 7 four-hour passes = 8 GitHub queries (matches TS 4h idle backoff).
        assert_eq!(gh_calls.load(Ordering::SeqCst), 8);
        // Association stops permanently after MAX_ATTEMPTS (6).
        assert_eq!(assoc_calls.load(Ordering::SeqCst), 6);
        // PR remains visible in the session throughout.
        let prs_after = hub
            .read_session_meta_fields_map(&ws, "s-u")
            .unwrap()
            .unwrap()
            .get("pullRequests")
            .cloned()
            .unwrap();
        assert_eq!(
            prs_after,
            serde_json::json!([{ "url": "https://github.com/acme/unlinked/pull/42", "status": "open" }])
        );
    }
}
