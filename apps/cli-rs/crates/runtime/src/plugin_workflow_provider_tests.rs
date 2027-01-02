#[cfg(test)]
mod suite {
    use super::super::*;
    use lody_ports::ManagedArtifactSource;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::mpsc;
    use std::time::Duration;

    fn test_ctx(data_dir: &Path) -> PluginLaunchContext {
        PluginLaunchContext {
            project_catalog_data_dir: Some(data_dir.to_path_buf()),
            artifact_source: ManagedArtifactSource::Disabled,
            data_plane_slot: Arc::new(RwLock::new(None)),
            data_plane: None,
        }
    }

    #[test]
    fn non_builtin_and_unavailable_worker_fail_clearly() {
        assert!(!is_plugin_workflow_provider_request(Some("cfg-1"), None));
        assert!(is_plugin_workflow_provider_request(
            Some("plugin:demo:claude"),
            None
        ));
        assert!(is_plugin_workflow_provider_request(
            None,
            Some("plugin:demo:reviewer")
        ));

        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        fs::create_dir_all(&data_dir).expect("mkdir data");
        let broken_script = dir.path().join("broken-worker.mjs");
        fs::write(&broken_script, "process.exit(1);\n").expect("write broken script");

        let sup = PluginWorkerSupervisor::default();
        sup.set_worker_override_for_test(PathBuf::from("node"), broken_script);
        let ctx = test_ctx(&data_dir);
        let ws = WorkspaceId("ws-prov".to_string());

        // Non-builtin cli_type is rejected immediately without spawning Node.
        let non_builtin = WorkflowProviderAcquireRequest {
            workspace_id: ws.clone(),
            machine_id: "m-1".to_string(),
            session_id: "sess-1".to_string(),
            daemon_account_id: Some("u-1".to_string()),
            requester_user_id: "u-1".to_string(),
            project_id: None,
            agent_role_id: None,
            agent_config_id: Some("plugin:demo:claude".to_string()),
            cli_type: "custom".to_string(),
            agent_type: "claude".to_string(),
        };
        let err = sup
            .acquire_workflow_provider(&ctx, &non_builtin, None)
            .expect_err("non-builtin must fail");
        assert_eq!(err.kind, PortErrorKind::Unavailable);
        assert!(!sup.is_alive());

        // Builtin plugin provider fails clearly when worker is unavailable.
        let builtin = WorkflowProviderAcquireRequest {
            cli_type: "builtin".to_string(),
            ..non_builtin
        };
        let err = sup
            .acquire_workflow_provider(&ctx, &builtin, None)
            .expect_err("unavailable worker must fail");
        assert_eq!(err.kind, PortErrorKind::Unavailable);
    }

    #[test]
    fn worker_grants_lease_releases_and_revokes_via_reverse_host_rpc() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        fs::create_dir_all(&data_dir).expect("mkdir data");
        let released_log = dir.path().join("released.txt");
        let script = dir.path().join("mock-provider-worker.mjs");
        fs::write(
            &script,
            format!(
                r#"
import {{ appendFileSync }} from 'node:fs';
import {{ createInterface }} from 'node:readline';
const rl = createInterface({{ input: process.stdin, crlfDelay: Infinity }});
const leases = new Map();
let pendingRevoke = null;
rl.on('line', (line) => {{
  const msg = JSON.parse(line);
  if (msg.type === 'host-rpc-response') {{
    if (pendingRevoke) {{
      const done = pendingRevoke;
      pendingRevoke = null;
      done();
    }}
    return;
  }}
  if (msg.kind === 'workflow-provider-acquire') {{
    const leaseId = 'lease-' + msg.sessionId;
    leases.set(leaseId, {{ workspaceId: msg.workspaceId, sessionId: msg.sessionId }});
    process.stdout.write(JSON.stringify({{
      id: msg.id,
      ok: true,
      result: {{
        leaseId,
        providerId: msg.agentConfigId || 'plugin:demo:claude',
        managedAgent: msg.agentType || 'claude',
      }},
    }}) + '\n');
  }} else if (msg.kind === 'workflow-provider-release') {{
    leases.delete(msg.leaseId);
    appendFileSync({rel_log}, msg.leaseId + '\n');
    process.stdout.write(JSON.stringify({{ id: msg.id, ok: true, result: {{ released: true }} }}) + '\n');
  }} else if (msg.kind === 'stop-workspace') {{
    const entry = [...leases.entries()].find(([, v]) => v.workspaceId === msg.workspaceId);
    if (entry) {{
      const [leaseId, info] = entry;
      leases.delete(leaseId);
      pendingRevoke = () => {{
        process.stdout.write(JSON.stringify({{ id: msg.id, ok: true, result: {{ stopped: true }} }}) + '\n');
      }};
      process.stdout.write(JSON.stringify({{
        type: 'host-rpc',
        id: 'revoke-1',
        method: 'workflow-provider-revoke',
        params: {{ leaseId, workspaceId: info.workspaceId, sessionId: info.sessionId }},
      }}) + '\n');
    }} else {{
      process.stdout.write(JSON.stringify({{ id: msg.id, ok: true, result: {{ stopped: true }} }}) + '\n');
    }}
  }} else if (msg.kind === 'shutdown') {{
    process.stdout.write(JSON.stringify({{ id: msg.id, ok: true, result: {{ stopped: true }} }}) + '\n');
    process.exit(0);
  }}
}});
"#,
                rel_log =
                    serde_json::to_string(&released_log.to_string_lossy().to_string()).unwrap()
            ),
        )
        .expect("write mock provider worker");

        let (revoked_tx, revoked_rx) = mpsc::channel::<(String, String, String)>();
        let sup = PluginWorkerSupervisor::default();
        sup.set_worker_override_for_test(PathBuf::from("node"), script);
        sup.set_workflow_provider_revoke_hook(Arc::new(move |lease_id, ws_id, sid| {
            let _res = revoked_tx.send((lease_id.to_owned(), ws_id.to_owned(), sid.to_owned()));
        }));

        let ctx = test_ctx(&data_dir);
        let ws = WorkspaceId("ws-prov".to_string());

        // 1. Acquire lease -> returns builtin AgentConfigRecord for Rust to launch directly.
        let lease1 = sup
            .acquire_workflow_provider(
                &ctx,
                &WorkflowProviderAcquireRequest {
                    workspace_id: ws.clone(),
                    machine_id: "m-1".to_string(),
                    session_id: "sess-1".to_string(),
                    daemon_account_id: Some("u-1".to_string()),
                    requester_user_id: "u-1".to_string(),
                    project_id: None,
                    agent_role_id: None,
                    agent_config_id: Some("plugin:demo:claude".to_string()),
                    cli_type: "builtin".to_string(),
                    agent_type: "claude".to_string(),
                },
                None,
            )
            .expect("acquire lease 1");
        assert_eq!(lease1.lease_id, "lease-sess-1");
        assert_eq!(lease1.config.id, "plugin:demo:claude");
        assert_eq!(lease1.config.cli_type, "builtin");
        assert_eq!(lease1.config.agent_type, "claude");

        // 2. Release lease cleanly when session exits.
        sup.release_workflow_provider(&ctx, &lease1.lease_id);
        let rel_contents = fs::read_to_string(&released_log).expect("read release log");
        assert_eq!(rel_contents.trim(), "lease-sess-1");

        // 3. Acquire a second lease, then trigger stop-workspace -> worker revokes via host-rpc.
        let lease2 = sup
            .acquire_workflow_provider(
                &ctx,
                &WorkflowProviderAcquireRequest {
                    workspace_id: ws.clone(),
                    machine_id: "m-1".to_string(),
                    session_id: "sess-2".to_string(),
                    daemon_account_id: Some("u-1".to_string()),
                    requester_user_id: "u-1".to_string(),
                    project_id: None,
                    agent_role_id: Some("plugin:demo:reviewer".to_string()),
                    agent_config_id: None,
                    cli_type: "builtin".to_string(),
                    agent_type: "claude".to_string(),
                },
                None,
            )
            .expect("acquire lease 2");
        assert_eq!(lease2.lease_id, "lease-sess-2");

        sup.stop_workspace(&ctx, &ws, "u-1");
        let revoked = revoked_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("revoke hook must fire on worker teardown");
        assert_eq!(
            revoked,
            (
                "lease-sess-2".to_string(),
                "ws-prov".to_string(),
                "sess-2".to_string()
            )
        );
        sup.shutdown();
    }

    #[test]
    fn teammate_session_creator_is_refused_workflow_provider_without_grant() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        fs::create_dir_all(&data_dir).expect("mkdir data");
        let script = dir.path().join("mock-provider-owner-worker.mjs");
        fs::write(
            &script,
            r#"
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.kind === 'workflow-provider-acquire') {
    if (!msg.machineOwner) {
      process.stdout.write(JSON.stringify({ id: msg.id, ok: false, code: 'forbidden', error: 'Workflow child forbidden' }) + '\n');
    } else {
      process.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: { leaseId: 'l1', providerId: msg.agentConfigId, managedAgent: 'claude' } }) + '\n');
    }
  } else if (msg.kind === 'shutdown') {
    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: { stopped: true } }) + '\n');
    process.exit(0);
  }
});
"#,
        )
        .expect("write mock worker");

        let sup = PluginWorkerSupervisor::default();
        sup.set_worker_override_for_test(PathBuf::from("node"), script);
        let ctx = test_ctx(&data_dir);
        let err = sup
            .acquire_workflow_provider(
                &ctx,
                &WorkflowProviderAcquireRequest {
                    workspace_id: WorkspaceId("ws-shared".to_string()),
                    machine_id: "m-1".to_string(),
                    session_id: "sess-teammate".to_string(),
                    daemon_account_id: Some("machine-owner-1".to_string()),
                    requester_user_id: "teammate-1".to_string(),
                    project_id: Some("proj-1".to_string()),
                    agent_role_id: Some("plugin:demo:role".to_string()),
                    agent_config_id: Some("plugin:demo:claude".to_string()),
                    cli_type: "builtin".to_string(),
                    agent_type: "claude".to_string(),
                },
                None,
            )
            .expect_err("teammate must be refused workflow provider without grant");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        sup.shutdown();
    }

    #[test]
    fn lw_local_workspace_owner_matrix_for_workflow_provider_and_cloud_rejection() {
        let dir = tempfile::tempdir().expect("tempdir");
        let script = dir.path().join("mock-lw-provider-worker.mjs");
        fs::write(
            &script,
            r#"
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.kind === 'workflow-provider-acquire') {
    if (!msg.machineOwner) {
      process.stdout.write(JSON.stringify({ id: msg.id, ok: false, code: 'forbidden', error: 'Workflow child forbidden' }) + '\n');
    } else {
      process.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: { leaseId: `lease:${msg.userId}`, providerId: msg.agentConfigId, managedAgent: 'claude' } }) + '\n');
    }
  } else if (msg.kind === 'shutdown') {
    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: { stopped: true } }) + '\n');
    process.exit(0);
  }
});
"#,
        )
        .expect("write mock worker");

        let make_req = |ws: &str, requester: &str, daemon_account: Option<&str>| {
            WorkflowProviderAcquireRequest {
                workspace_id: WorkspaceId(ws.to_string()),
                machine_id: "m-1".to_string(),
                session_id: "sess-1".to_string(),
                daemon_account_id: daemon_account.map(ToOwned::to_owned),
                requester_user_id: requester.to_string(),
                project_id: Some("proj-1".to_string()),
                agent_role_id: Some("plugin:demo:role".to_string()),
                agent_config_id: Some("plugin:demo:claude".to_string()),
                cli_type: "builtin".to_string(),
                agent_type: "claude".to_string(),
            }
        };

        let sup = PluginWorkerSupervisor::default();
        sup.set_worker_override_for_test(PathBuf::from("node"), script);

        // lw_* + local:<me> (signed-out & signed-in, catalog missing & valid) -> owner with userId = local:me.
        let data_no_cat = dir.path().join("data-no-cat");
        fs::create_dir_all(&data_no_cat).expect("mkdir");
        fs::write(
            data_no_cat.join("local-identity.json"),
            r#"{"userId":"local:me"}"#,
        )
        .expect("write");
        let lease_out = sup
            .acquire_workflow_provider(
                &test_ctx(&data_no_cat),
                &make_req("lw_prov_1", "local:me", None),
                None,
            )
            .expect("lw_* signed-out local:<me> must acquire provider");
        assert_eq!(lease_out.lease_id, "lease:local:me");
        let lease_in = sup
            .acquire_workflow_provider(
                &test_ctx(&data_no_cat),
                &make_req("lw_prov_1", "local:me", Some("cloud-owner")),
                None,
            )
            .expect("lw_* signed-in local:<me> must acquire provider");
        assert_eq!(lease_in.lease_id, "lease:local:me");

        // Fail-closed: local:other, corrupt catalog, cloud + local:<me>, cloud + local-host.
        let err = sup
            .acquire_workflow_provider(
                &test_ctx(&data_no_cat),
                &make_req("lw_prov_1", "local:other", None),
                None,
            )
            .expect_err("local:other must be refused");
        assert_eq!(err.kind, PortErrorKind::Forbidden);

        let data_bad_cat = dir.path().join("data-bad-cat");
        fs::create_dir_all(&data_bad_cat).expect("mkdir");
        fs::write(
            data_bad_cat.join("local-identity.json"),
            r#"{"userId":"local:me"}"#,
        )
        .expect("write");
        fs::write(data_bad_cat.join("workspace-catalog.json"), "{broken").expect("write");
        let err = sup
            .acquire_workflow_provider(
                &test_ctx(&data_bad_cat),
                &make_req("lw_prov_1", "local:me", None),
                None,
            )
            .expect_err("corrupt catalog must fail closed");
        assert_eq!(err.kind, PortErrorKind::Forbidden);

        for req in [
            make_req("ws-cloud", "local:me", Some("local:me")),
            make_req("ws-cloud", "local-host", Some("local-host")),
        ] {
            let err = sup
                .acquire_workflow_provider(&test_ctx(&data_no_cat), &req, None)
                .expect_err("cloud workspace must reject local identities");
            assert_eq!(err.kind, PortErrorKind::Forbidden);
        }

        // Legacy "local" remains compatible without local-identity.json.
        let data_empty = dir.path().join("data-empty");
        fs::create_dir_all(&data_empty).expect("mkdir");
        let legacy = sup
            .acquire_workflow_provider(
                &test_ctx(&data_empty),
                &make_req("local", "local-host", None),
                None,
            )
            .expect("legacy local workspace must remain compatible");
        assert_eq!(legacy.lease_id, "lease:local-host");
        sup.shutdown();
    }
}
