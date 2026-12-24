//! GitHub credentials and non-owner isolation for an agent launch.

use super::*;

impl LoroSessionRunner {
    pub(crate) fn with_git_identity_cache(
        mut self,
        cache: Arc<crate::git_identity::GitIdentityCache>,
    ) -> Self {
        self.git_identity_cache = cache;
        self
    }

    pub(crate) fn with_git_cred_brokers(
        mut self,
        brokers: Arc<crate::git_credential_broker::WorkspaceBrokerRegistry>,
    ) -> Self {
        self.git_cred_brokers = brokers;
        self
    }

    pub(super) async fn prepare_github_cred_launch(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        meta: &LoroMetaSessionInfo,
        requester_user_id: Option<&str>,
    ) -> Option<crate::gh_shim::GithubSessionEnvLaunch> {
        let backend = Arc::clone(self.deps.backend.as_ref()?);
        let data_dir = self.data_dir.clone()?;
        let is_gitlab = meta.project_kind.as_deref() == Some("gitlab");
        let is_github = !is_gitlab
            && (meta.project_kind.as_deref() == Some("github") || meta.repo_full_name.is_some());
        let session_owner = meta
            .owner_user_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| requester_user_id.map(str::trim).filter(|s| !s.is_empty()));
        let cached_owner = backend.control_plane().cached_authenticated_user_id();
        self.git_cred_brokers
            .evict_if_owner_mismatch(workspace_id, cached_owner.as_ref().map(|u| u.0.as_str()));
        let is_owner = if workspace_id.0 == "local" {
            true
        } else {
            matches!(
                (&cached_owner, session_owner),
                (Some(owner), Some(req)) if owner.0.trim() == req
            )
        };
        let shell_env = lody_env::GitHubShellEnv::from_process();
        let login_path = lody_agent::login_shell_env::get_cached_login_shell_env()
            .and_then(|env| env.get("PATH").cloned());
        let bundled_node = if lody_agent::node_runtime::EMBEDDED {
            lody_agent::node_runtime::find_installed(&data_dir.join("agent-binaries"))
        } else {
            None
        };
        let crate::gh_shim::GithubTooling {
            node_exe,
            real_gh,
            real_git,
        } = crate::gh_shim::resolve_github_tooling(
            &data_dir,
            shell_env.path.as_deref(),
            login_path.as_deref(),
            bundled_node.as_deref(),
        );

        // Non-GitHub owner session: keep native env, but bind the owner ID so an
        // ownership transfer still retires the warm agent before a non-owner continues.
        if is_owner && !is_github {
            return Some(crate::gh_shim::GithubSessionEnvLaunch {
                data_dir,
                node_exe: None,
                real_gh: None,
                lease: None,
                github_repo: None,
                non_owner_isolation: false,
                bound_owner_user_id: cached_owner
                    .map(|u| u.0)
                    .or_else(|| session_owner.map(ToOwned::to_owned)),
            });
        }

        let non_owner_fallback = |data_dir: PathBuf,
                                  node_exe: Option<PathBuf>,
                                  real_gh: Option<PathBuf>,
                                  owner: Option<&str>| {
            crate::gh_shim::GithubSessionEnvLaunch {
                data_dir,
                node_exe,
                real_gh,
                lease: None,
                github_repo: None,
                non_owner_isolation: true,
                bound_owner_user_id: owner.map(ToOwned::to_owned),
            }
        };

        // Non-owner or unknown caller on non-GitHub/GitLab, or without Node: isolate
        // with unavailable-broker.json so owner credentials and dotfiles are unreachable.
        let enroll_broker = is_github && session_owner.is_some() && node_exe.is_some();
        if !enroll_broker {
            if is_owner {
                return None;
            }
            return Some(non_owner_fallback(
                data_dir,
                node_exe,
                real_gh,
                session_owner,
            ));
        }

        let Some(requester) = session_owner else {
            return Some(non_owner_fallback(data_dir, node_exe, real_gh, None));
        };
        let node_exe_path = node_exe.clone()?;
        let provider =
            Arc::new(crate::git_credential_broker::BackendCredentialProvider::new(backend));
        let broker_res = self
            .git_cred_brokers
            .get_or_start(
                &data_dir,
                workspace_id,
                cached_owner.as_ref().map(|u| u.0.clone()),
                provider,
                Arc::clone(&self.deps.clock),
                None,
            )
            .await;
        let Ok(broker) = broker_res else {
            return (!is_owner)
                .then(|| non_owner_fallback(data_dir, node_exe, real_gh, Some(requester)));
        };
        let Ok(raw_lease) =
            broker.acquire_context(crate::git_credential_broker::GitCredentialSessionContext {
                session_id: session_id.to_string(),
                requester_user_id: requester.to_string(),
                machine_id: self.deps.machine_id.0.clone(),
                native_repositories: Vec::new(),
            })
        else {
            return (!is_owner)
                .then(|| non_owner_fallback(data_dir, node_exe, real_gh, Some(requester)));
        };
        let lease = Arc::new(raw_lease);
        let data_dir_shim = data_dir.clone();
        let state_path = broker.state_file_path.clone();
        let node_for_shim = node_exe_path;
        let real_gh_for_shim = real_gh.clone();
        let shim_ok = tokio::task::spawn_blocking(move || {
            crate::gh_shim::ensure_gh_shim_and_git_transport(
                &data_dir_shim,
                &state_path,
                &node_for_shim,
                real_gh_for_shim.as_deref(),
                real_git.as_deref(),
            )
        })
        .await
        .ok()
        .is_some_and(|r| r.is_ok());
        if !shim_ok {
            lody_telemetry::tracing::warn!(
                workspace_id = %workspace_id.0,
                session_id,
                "failed to prepare the gh shim and Git transport for this session"
            );
            lease.revoke();
            return (!is_owner)
                .then(|| non_owner_fallback(data_dir, node_exe, real_gh, Some(requester)));
        }
        Some(crate::gh_shim::GithubSessionEnvLaunch {
            data_dir,
            node_exe,
            real_gh,
            lease: Some(lease),
            github_repo: meta.repo_full_name.clone(),
            non_owner_isolation: !is_owner,
            bound_owner_user_id: Some(requester.to_string()),
        })
    }
}
