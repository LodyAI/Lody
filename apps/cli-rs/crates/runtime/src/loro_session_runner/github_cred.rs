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
        let workspace_owner = crate::local_owner::resolve_workspace_machine_owner(
            workspace_id,
            &self.deps.machine_id.0,
            cached_owner.as_ref().map(|u| u.0.as_str()),
            Some(data_dir.as_path()),
        );
        let effective_broker_owner = workspace_owner.github_broker_owner();
        self.git_cred_brokers
            .evict_if_owner_mismatch(workspace_id, effective_broker_owner.as_deref());
        let is_owner = workspace_owner.is_github_cred_owner(session_owner);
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
                bound_owner_user_id: effective_broker_owner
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
                effective_broker_owner,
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{NoopControlPlane, StaticBackend, noop_deps};
    use lody_ports::{
        BackendNetworkPolicy, BackendProfile, CapabilitySet, ControlPlanePort, DataPlaneSyncPort,
        MachineAccessCheck, MachineAccessDecision, MachineId, ProfileId, StreamsSyncToken, UserId,
        WellKnownDiscoveryDocument,
    };
    use serde_json::json;

    struct AuthControlPlane(Option<UserId>);
    impl ControlPlanePort for AuthControlPlane {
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
            NoopControlPlane.mint_streams_sync_token(&WorkspaceId("unused".into()))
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
        fn cached_authenticated_user_id(&self) -> Option<UserId> {
            self.0.clone()
        }
    }

    fn build_runner(data_dir: &Path, cached_user: Option<&str>) -> LoroSessionRunner {
        let mut deps = noop_deps(MachineId("m-1".to_string()));
        deps.backend = Some(Arc::new(StaticBackend {
            profile: BackendProfile {
                profile_id: ProfileId("cloud".into()),
                server_origin: "https://mock.lody.local".into(),
                discovery: WellKnownDiscoveryDocument {
                    schema_version: 1,
                    instance_id: "inst-gh-cred".into(),
                    control_api_url: "https://mock.lody.local".into(),
                    auth_issuer_url: "https://mock.lody.local".into(),
                    site_origin: None,
                    auth_methods: Vec::new(),
                    streams_sync_url: None,
                    blob_service_url: None,
                    artifact_mirror_url: None,
                    preview_tunnel_url: None,
                    iroh_relays: None,
                    capabilities: CapabilitySet::local_only(),
                },
                network: BackendNetworkPolicy::default(),
            },
            control: Arc::new(AuthControlPlane(cached_user.map(|u| UserId(u.to_string())))),
        }));
        let dp = lody_engine::LoroEngineHub::open_dir(data_dir, MachineId("m-1".to_string()))
            .expect("open hub") as Arc<dyn DataPlaneSyncPort>;
        let attachments: Arc<dyn SessionAttachmentPort> =
            Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
                "m-1".to_string(),
                data_dir.join("attachments"),
                Arc::clone(&deps.clock),
                Arc::clone(&deps.ids),
            ));
        LoroSessionRunner::new(
            Arc::new(deps),
            dp,
            attachments,
            Arc::new(RwLock::new(None)),
            None,
            Duration::from_millis(100),
            Duration::from_secs(60),
            Duration::from_millis(100),
        )
        .with_data_dir(Some(data_dir.to_path_buf()))
    }

    fn plain_meta(owner_user_id: Option<&str>) -> LoroMetaSessionInfo {
        LoroMetaSessionInfo {
            session_id: "sess-1".to_string(),
            machine_id: "m-1".to_string(),
            owner_user_id: owner_user_id.map(ToOwned::to_owned),
            agent_config_id: None,
            cli_type: "builtin".to_string(),
            agent_type: "claude".to_string(),
            project_kind: Some("local".to_string()),
            local_project_id: Some("p-1".to_string()),
            local_project_path: None,
            use_worktree: false,
            is_worktree: false,
            project_branch: None,
            project_new_branch: None,
            base_branch: None,
            branch_name: None,
            parent_session_id: None,
            repo_full_name: None,
            gitlab_base_url: None,
            gitlab_repo_path: None,
            acp_session_id: None,
            history_backend: Some("roost".to_string()),
            message_queue_updated_at: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            processing_user_msg_id: None,
            last_canceled_turn: None,
            is_archived: false,
            is_deleted: false,
        }
    }

    #[tokio::test]
    async fn lw_local_workspace_owner_matrix_for_github_cred_isolation() {
        let dir = tempfile::tempdir().expect("tempdir");

        // 1. lw_* + matching local:<me> with valid catalog (signed-in & signed-out) -> owner (not isolated).
        let data_valid = dir.path().join("valid");
        std::fs::create_dir_all(&data_valid).expect("mkdir");
        std::fs::write(
            data_valid.join("local-identity.json"),
            r#"{"userId":"local:me"}"#,
        )
        .expect("write");
        std::fs::write(
            data_valid.join("workspace-catalog.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "identity": { "userId": "local:me" },
                "machine": { "machineId": "m-1" },
                "workspaces": [{ "workspaceId": "lw_gh_1", "role": "owner", "state": "active" }]
            }))
            .unwrap(),
        )
        .expect("write");

        for cached in [None, Some("cloud-owner-1")] {
            let runner = build_runner(&data_valid, cached);
            let launch = runner
                .prepare_github_cred_launch(
                    &WorkspaceId("lw_gh_1".into()),
                    "sess-1",
                    &plain_meta(Some("local:me")),
                    Some("local:me"),
                )
                .await
                .expect("launch expected");
            assert!(
                !launch.non_owner_isolation,
                "lw_* + matching local:<me> (cached={cached:?}) must NOT be isolated as non-owner"
            );
            assert_eq!(launch.bound_owner_user_id.as_deref(), Some("local:me"));
        }

        // 2. lw_* + missing catalog + matching local:<me> -> owner (matches machine_agent_config).
        let data_no_cat = dir.path().join("no-cat");
        std::fs::create_dir_all(&data_no_cat).expect("mkdir");
        std::fs::write(
            data_no_cat.join("local-identity.json"),
            r#"{"userId":"local:me"}"#,
        )
        .expect("write");
        let launch_no_cat = build_runner(&data_no_cat, Some("cloud-owner-1"))
            .prepare_github_cred_launch(
                &WorkspaceId("lw_gh_1".into()),
                "sess-1",
                &plain_meta(Some("local:me")),
                Some("local:me"),
            )
            .await
            .expect("launch");
        assert!(!launch_no_cat.non_owner_isolation);
        assert_eq!(
            launch_no_cat.bound_owner_user_id.as_deref(),
            Some("local:me")
        );

        // 3. lw_* fail-closed cases -> non_owner_isolation == true.
        for (label, owner) in [
            ("local:other", Some("local:other")),
            ("local-host", Some("local-host")),
            ("none owner", None),
        ] {
            let launch = build_runner(&data_valid, None)
                .prepare_github_cred_launch(
                    &WorkspaceId("lw_gh_1".into()),
                    "sess-1",
                    &plain_meta(owner),
                    owner,
                )
                .await
                .expect("isolated launch");
            assert!(launch.non_owner_isolation, "{label} must be isolated");
        }

        let data_no_id = dir.path().join("no-id");
        std::fs::create_dir_all(&data_no_id).expect("mkdir");
        assert!(
            build_runner(&data_no_id, None)
                .prepare_github_cred_launch(
                    &WorkspaceId("lw_gh_1".into()),
                    "sess-1",
                    &plain_meta(Some("local:me")),
                    Some("local:me"),
                )
                .await
                .expect("launch")
                .non_owner_isolation,
            "missing local-identity.json must isolate"
        );

        let data_corrupt_cat = dir.path().join("corrupt-cat");
        std::fs::create_dir_all(&data_corrupt_cat).expect("mkdir");
        std::fs::write(
            data_corrupt_cat.join("local-identity.json"),
            r#"{"userId":"local:me"}"#,
        )
        .expect("write");
        std::fs::write(data_corrupt_cat.join("workspace-catalog.json"), "{bad").expect("write");
        assert!(
            build_runner(&data_corrupt_cat, None)
                .prepare_github_cred_launch(
                    &WorkspaceId("lw_gh_1".into()),
                    "sess-1",
                    &plain_meta(Some("local:me")),
                    Some("local:me"),
                )
                .await
                .expect("launch")
                .non_owner_isolation,
            "corrupt workspace-catalog.json must isolate"
        );

        let data_shared_cat = dir.path().join("shared-cat");
        std::fs::create_dir_all(&data_shared_cat).expect("mkdir");
        std::fs::write(
            data_shared_cat.join("local-identity.json"),
            r#"{"userId":"local:me"}"#,
        )
        .expect("write");
        std::fs::write(
            data_shared_cat.join("workspace-catalog.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "identity": { "userId": "local:me" },
                "workspaces": [{ "workspaceId": "lw_gh_1", "role": "member", "state": "active" }]
            }))
            .unwrap(),
        )
        .expect("write");
        assert!(
            build_runner(&data_shared_cat, None)
                .prepare_github_cred_launch(
                    &WorkspaceId("lw_gh_1".into()),
                    "sess-1",
                    &plain_meta(Some("local:me")),
                    Some("local:me"),
                )
                .await
                .expect("launch")
                .non_owner_isolation,
            "shared catalog must isolate"
        );

        // 4. Cloud workspace encountering local:<me> or local-host MUST isolate (even if cached matches).
        for (label, cached, owner) in [
            (
                "cloud + local:<me> signed in",
                Some("cloud-owner-1"),
                "local:me",
            ),
            (
                "cloud + local:<me> forged cached",
                Some("local:me"),
                "local:me",
            ),
            (
                "cloud + local-host forged cached",
                Some("local-host"),
                "local-host",
            ),
        ] {
            let launch = build_runner(&data_valid, cached)
                .prepare_github_cred_launch(
                    &WorkspaceId("ws-cloud".into()),
                    "sess-1",
                    &plain_meta(Some(owner)),
                    Some(owner),
                )
                .await
                .expect("launch");
            assert!(
                launch.non_owner_isolation,
                "{label} must isolate on cloud workspace"
            );
        }

        // 5. Legacy "local" workspace stays compatible without local-identity.json.
        let legacy = build_runner(&data_no_id, None)
            .prepare_github_cred_launch(
                &WorkspaceId("local".into()),
                "sess-1",
                &plain_meta(Some("local-host")),
                Some("local-host"),
            )
            .await
            .expect("legacy local launch");
        assert!(!legacy.non_owner_isolation);
    }
}
