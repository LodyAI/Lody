#[cfg(test)]
mod suite {
    use super::super::*;
    use lody_ports::ManagedArtifactSource;
    use serde_json::{Value, json};
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    fn test_ctx(data_dir: &Path) -> PluginLaunchContext {
        PluginLaunchContext {
            project_catalog_data_dir: Some(data_dir.to_path_buf()),
            artifact_source: ManagedArtifactSource::Disabled,
            data_plane_slot: Arc::new(RwLock::new(None)),
            data_plane: None,
        }
    }

    fn bundle_real_plugin_worker_with_tool(dir: &Path) -> (PathBuf, PathBuf) {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let repo_root = manifest_dir
            .parent()
            .and_then(Path::parent)
            .and_then(Path::parent)
            .and_then(Path::parent)
            .expect("repo root")
            .to_path_buf();
        let cli_dir = repo_root.join("apps/cli");
        let esbuild = cli_dir.join("node_modules/esbuild/lib/main.js");
        assert!(
            esbuild.is_file(),
            "esbuild must be installed at {}",
            esbuild.display()
        );
        let node = PathBuf::from("node");
        let out_dir = dir.join("worker-bundle");
        fs::create_dir_all(&out_dir).expect("create bundle dir");
        fs::write(out_dir.join("package.json"), r#"{"type":"module"}"#).expect("pkg json");

        let lib_entry_ts = dir.join("test-mcp-worker-lib-entry.ts");
        let rust_worker_path = serde_json::to_string(
            &cli_dir
                .join("src/plugins/rust-worker.ts")
                .to_string_lossy()
                .to_string(),
        )
        .expect("worker path");
        let internal_path = serde_json::to_string(
            &cli_dir
                .join("src/plugins/internal/index.ts")
                .to_string_lossy()
                .to_string(),
        )
        .expect("internal path");
        fs::write(
            &lib_entry_ts,
            format!(
                "export {{ createRustPluginWorker }} from {rust_worker_path};\nexport {{ internalExtensions }} from {internal_path};\nexport {{ z }} from 'zod';\n"
            ),
        )
        .expect("write lib entry");

        let build_script = r#"
import { pathToFileURL } from 'node:url';
const [esbuildPath, cliDir, entryTs, outFile] = process.argv.slice(2);
const { build } = await import(pathToFileURL(esbuildPath).href);
await build({
  absWorkingDir: cliDir,
  nodePaths: [`${cliDir}/node_modules`],
  entryPoints: [entryTs],
  outfile: outFile,
  platform: 'node',
  bundle: true,
  format: 'esm',
  keepNames: true,
  banner: {
    js: "import {createRequire as __lodyEmbeddedRequire} from 'node:module';const require = __lodyEmbeddedRequire(import.meta.url);",
  },
});
"#;
        let build_file = dir.join("bundle-plugin-worker.mjs");
        let lib_out_file = out_dir.join("rust-worker-lib.mjs");
        fs::write(&build_file, build_script).expect("write build script");
        let status = Command::new(&node)
            .arg(&build_file)
            .arg(&esbuild)
            .arg(&cli_dir)
            .arg(&lib_entry_ts)
            .arg(&lib_out_file)
            .status()
            .expect("run esbuild");
        assert!(status.success(), "esbuild plugin worker bundle failed");

        let out_file = out_dir.join("lody-plugin-worker.mjs");
        fs::write(
            &out_file,
            r#"
import { createRustPluginWorker, internalExtensions, z } from './rust-worker-lib.mjs';

internalExtensions.set('tool-fixture', {
  manifest: {
    id: 'tool-fixture',
    title: 'Tool Fixture',
    version: '1.0.0',
    sdk: '^1.0.0',
    machine: 'internal',
    permissions: [],
  },
  skills: {},
  roles: {},
  machine: {
    kind: 'machine-plugin',
    register(m) {
      m.tool(
        {
          kind: 'tool',
          id: 'echo',
          description: 'Echo text back',
          input: z.object({ text: z.string() }),
          output: z.object({ echoed: z.string() }),
        },
        async (_ctx, input) => ({ echoed: `pong:${input.text}` })
      );
    },
  },
});

createRustPluginWorker({ approvePluginAction: async () => true });
"#,
        )
        .expect("write test worker entry");
        (node, out_file)
    }

    #[test]
    fn non_plugin_turn_skips_worker_and_plugin_turn_fails_clearly_when_unavailable() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        fs::create_dir_all(&data_dir).expect("mkdir data");
        let broken_script = dir.path().join("broken-worker.mjs");
        fs::write(&broken_script, "process.exit(1);\n").expect("write broken script");

        let sup = PluginWorkerSupervisor::default();
        sup.set_worker_override_for_test(PathBuf::from("node"), broken_script);
        let ctx = test_ctx(&data_dir);
        let ws = WorkspaceId("ws-no-plugin".to_string());

        // Turn without plugin MCP/role and without catalog.json succeeds without spawning Node.
        let non_plugin_req = PluginMcpTurnBindingRequest {
            workspace_id: ws.clone(),
            machine_id: "m-1".to_string(),
            session_id: "sess-1".to_string(),
            daemon_account_id: Some("u-1".to_string()),
            requester_user_id: "u-1".to_string(),
            project_id: None,
            agent_role_id: None,
            mcp_server_ids: vec!["regular-mcp".to_string()],
            turn_id: "asst-1".to_string(),
            source_turn_id: "turn-1".to_string(),
            is_child_session: false,
        };
        let mounts = sup
            .bind_session_mcp_mounts(&ctx, &non_plugin_req, None)
            .expect("non-plugin turn must succeed without worker");
        assert!(mounts.is_empty());
        assert!(!sup.is_alive(), "worker must not be started");

        // Turn requesting a plugin:* MCP server must fail with a clear error when worker exits.
        let plugin_req = PluginMcpTurnBindingRequest {
            mcp_server_ids: vec!["plugin:demo:mcp".to_string()],
            ..non_plugin_req
        };
        let err = sup
            .bind_session_mcp_mounts(&ctx, &plugin_req, None)
            .expect_err("plugin turn must fail when worker unavailable");
        assert!(!err.message.is_empty());
    }

    #[test]
    fn real_worker_binds_turn_scoped_plugin_tools_and_revokes_after_turn_release() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        let ws = WorkspaceId("ws-tool-mcp".to_string());
        let machine_id = "m-tool-mcp";
        let plugin_dir = data_dir.join("plugins").join(&ws.0);
        fs::create_dir_all(&plugin_dir).expect("mkdir plugin dir");

        let catalog = json!([
            {
                "enabled": true,
                "current": {
                    "provenance": { "kind": "builtin" },
                    "directory": plugin_dir.to_string_lossy(),
                    "machineEntry": "internal:tool-fixture",
                    "manifest": {
                        "sdk": "^1.0.0",
                        "id": "tool-fixture",
                        "title": "Tool Fixture",
                        "version": "1.0.0",
                        "machine": "internal",
                        "permissions": []
                    }
                }
            }
        ]);
        fs::write(
            plugin_dir.join("catalog.json"),
            serde_json::to_string_pretty(&catalog).expect("serialize catalog"),
        )
        .expect("write catalog.json");

        let (node, worker_script) = bundle_real_plugin_worker_with_tool(dir.path());
        let sup = PluginWorkerSupervisor::default();
        sup.set_worker_override_for_test(node, worker_script);
        let ctx = test_ctx(&data_dir);

        let req = PluginMcpTurnBindingRequest {
            workspace_id: ws.clone(),
            machine_id: machine_id.to_string(),
            session_id: "sess-1".to_string(),
            daemon_account_id: Some("u-1".to_string()),
            requester_user_id: "u-1".to_string(),
            project_id: Some("proj-1".to_string()),
            agent_role_id: None,
            mcp_server_ids: vec![],
            turn_id: "asst-1".to_string(),
            source_turn_id: "turn-1".to_string(),
            is_child_session: false,
        };

        let mounts = sup
            .bind_session_mcp_mounts(&ctx, &req, None)
            .expect("bind turn-scoped plugin tool MCP");
        assert_eq!(
            mounts.len(),
            1,
            "expected lody-plugin-tools mount: {mounts:?}"
        );
        assert_eq!(mounts[0].name, "lody-plugin-tools");
        let (url, auth_header) = match &mounts[0].transport {
            McpServerTransport::Http { url, headers, .. } => {
                let auth = headers
                    .iter()
                    .find(|h| h.name.eq_ignore_ascii_case("authorization"))
                    .map(|h| h.value.clone())
                    .expect("authorization header");
                (url.clone(), auth)
            }
            other => panic!("expected http transport, got {other:?}"),
        };

        // Call the bound MCP HTTP endpoint to verify the plugin tool executes live.
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("tokio rt");
        let client = reqwest::Client::new();
        let list_body: Value = rt.block_on(async {
            let resp = client
                .post(&url)
                .header("Authorization", &auth_header)
                .header("Accept", "application/json, text/event-stream")
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/list",
                    "params": {}
                }))
                .send()
                .await
                .expect("tools/list request");
            assert!(resp.status().is_success(), "status={}", resp.status());
            resp.json().await.expect("parse tools/list")
        });
        let tools = list_body["result"]["tools"]
            .as_array()
            .expect("tools array");
        let echo_tool_name = tools
            .iter()
            .filter_map(|t| t["name"].as_str())
            .find(|n| n.ends_with("echo"))
            .expect("echo tool registered")
            .to_string();

        let call_body: Value = rt.block_on(async {
            let resp = client
                .post(&url)
                .header("Authorization", &auth_header)
                .header("Accept", "application/json, text/event-stream")
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": echo_tool_name,
                        "arguments": { "text": "hello" }
                    }
                }))
                .send()
                .await
                .expect("tools/call request");
            assert!(resp.status().is_success(), "status={}", resp.status());
            resp.json().await.expect("parse tools/call")
        });
        let result_text = call_body["result"]["content"][0]["text"]
            .as_str()
            .expect("tool result text");
        let result_json: Value = serde_json::from_str(result_text).expect("parse result json");
        assert_eq!(result_json["echoed"], "pong:hello");

        // Release turn-scoped MCP -> endpoint must stop accepting requests.
        sup.release_session_mcp_mounts(&ctx, &ws, machine_id, "sess-1", true);
        let after_release = rt.block_on(async {
            client
                .post(&url)
                .header("Authorization", &auth_header)
                .header("Accept", "application/json, text/event-stream")
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/list",
                    "params": {}
                }))
                .send()
                .await
        });
        match after_release {
            Err(_) => {}
            Ok(resp) => assert_eq!(
                resp.status().as_u16(),
                403,
                "released turn MCP must reject or close"
            ),
        }

        // Requesting an unknown plugin:* workflow MCP fails with a clear error.
        let missing_req = PluginMcpTurnBindingRequest {
            mcp_server_ids: vec!["plugin:missing:srv".to_string()],
            ..req
        };
        let err = sup
            .bind_session_mcp_mounts(&ctx, &missing_req, None)
            .expect_err("missing workflow MCP must fail");
        assert!(
            err.message.contains("Workflow MCP unavailable"),
            "unexpected error: {}",
            err.message
        );

        sup.shutdown();
    }

    #[test]
    fn teammate_session_creator_is_not_machine_owner_and_unknown_account_is_not_owner() {
        let shared_ws = WorkspaceId("ws-shared".to_string());
        let local_ws = WorkspaceId("local".to_string());

        // Teammate who created a session on a shared machine is NOT the machine owner.
        assert!(!is_machine_owner(
            &shared_ws,
            "m-1",
            "teammate-1",
            Some("machine-owner-1"),
            None,
        ));
        // Unknown daemon account is NEVER owner on a non-local workspace.
        assert!(!is_machine_owner(
            &shared_ws,
            "m-1",
            "local-host",
            None,
            None
        ));
        assert!(!is_machine_owner(
            &shared_ws,
            "m-1",
            "teammate-1",
            None,
            None
        ));
        // Daemon's own verified account IS owner.
        assert!(is_machine_owner(
            &shared_ws,
            "m-1",
            "machine-owner-1",
            Some("machine-owner-1"),
            None,
        ));
        // Local workspace treats local-host as owner.
        assert!(is_machine_owner(&local_ws, "m-1", "local-host", None, None));

        // Verify bind_session_mcp_mounts sends machineOwner=false for a teammate requester
        // even when the teammate created the session, and worker refuses without a grant.
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        fs::create_dir_all(&data_dir).expect("mkdir data");
        let script = dir.path().join("mock-owner-check-worker.mjs");
        fs::write(
            &script,
            r#"
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.kind === 'bind-session-mcp') {
    if (!msg.machineOwner) {
      process.stdout.write(JSON.stringify({ id: msg.id, ok: false, code: 'forbidden', error: 'Workflow child forbidden' }) + '\n');
    } else {
      process.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: { servers: [] } }) + '\n');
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
        let teammate_req = PluginMcpTurnBindingRequest {
            workspace_id: shared_ws,
            machine_id: "m-1".to_string(),
            session_id: "sess-teammate".to_string(),
            daemon_account_id: Some("machine-owner-1".to_string()),
            requester_user_id: "teammate-1".to_string(),
            project_id: Some("proj-1".to_string()),
            agent_role_id: Some("plugin:demo:role".to_string()),
            mcp_server_ids: vec!["plugin:demo:mcp".to_string()],
            turn_id: "asst-1".to_string(),
            source_turn_id: "turn-1".to_string(),
            is_child_session: false,
        };
        let err = sup
            .bind_session_mcp_mounts(&ctx, &teammate_req, None)
            .expect_err("teammate must be refused without grant");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        sup.shutdown();
    }

    #[test]
    fn lw_local_workspace_owner_matrix_for_plugin_mcp_and_fail_closed_cloud_rejection() {
        let dir = tempfile::tempdir().expect("tempdir");
        let log_file = dir.path().join("mcp-frames.ndjson");
        let script = dir.path().join("mock-lw-owner-mcp-worker.mjs");
        fs::write(
            &script,
            format!(
                r#"
import {{ appendFileSync }} from 'node:fs';
import {{ createInterface }} from 'node:readline';
const rl = createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on('line', (line) => {{
  const msg = JSON.parse(line);
  if (msg.kind === 'bind-session-mcp') {{
    appendFileSync({log_path}, JSON.stringify({{ workspaceId: msg.workspaceId, userId: msg.userId, machineOwner: msg.machineOwner, requesterUserId: msg.requesterUserId }}) + '\n');
    if (!msg.machineOwner) {{
      process.stdout.write(JSON.stringify({{ id: msg.id, ok: false, code: 'forbidden', error: 'Workflow child forbidden' }}) + '\n');
    }} else {{
      process.stdout.write(JSON.stringify({{ id: msg.id, ok: true, result: {{ servers: [] }} }}) + '\n');
    }}
  }} else if (msg.kind === 'shutdown') {{
    process.stdout.write(JSON.stringify({{ id: msg.id, ok: true, result: {{ stopped: true }} }}) + '\n');
    process.exit(0);
  }}
}});
"#,
                log_path = serde_json::to_string(&log_file.to_string_lossy().to_string()).unwrap()
            ),
        )
        .expect("write mock worker");

        let make_req =
            |ws: &str, requester: &str, daemon_account: Option<&str>| PluginMcpTurnBindingRequest {
                workspace_id: WorkspaceId(ws.to_string()),
                machine_id: "m-1".to_string(),
                session_id: "sess-1".to_string(),
                daemon_account_id: daemon_account.map(ToOwned::to_owned),
                requester_user_id: requester.to_string(),
                project_id: Some("proj-1".to_string()),
                agent_role_id: Some("plugin:demo:role".to_string()),
                mcp_server_ids: vec!["plugin:demo:mcp".to_string()],
                turn_id: "asst-1".to_string(),
                source_turn_id: "turn-1".to_string(),
                is_child_session: false,
            };

        let sup = PluginWorkerSupervisor::default();
        sup.set_worker_override_for_test(PathBuf::from("node"), script);

        // 1. lw_* + matching local:<me> with valid local catalog (signed-out & signed-in) -> owner.
        let data_valid = dir.path().join("data-valid");
        fs::create_dir_all(&data_valid).expect("mkdir");
        fs::write(
            data_valid.join("local-identity.json"),
            r#"{"userId":"local:me","createdAt":"2027-01-01T00:00:00.000Z"}"#,
        )
        .expect("write identity");
        fs::write(
            data_valid.join("workspace-catalog.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "identity": { "userId": "local:me" },
                "machine": { "machineId": "m-1" },
                "workspaces": [{
                    "workspaceId": "lw_demo_1",
                    "name": "Lody",
                    "slug": "local",
                    "role": "owner",
                    "state": "active",
                    "cachedAt": 1
                }]
            }))
            .unwrap(),
        )
        .expect("write catalog");
        let ctx_valid = test_ctx(&data_valid);
        sup.bind_session_mcp_mounts(&ctx_valid, &make_req("lw_demo_1", "local:me", None), None)
            .expect("lw_* + matching local:<me> signed-out must be owner");
        sup.bind_session_mcp_mounts(
            &ctx_valid,
            &make_req("lw_demo_1", "local:me", Some("cloud-owner-1")),
            None,
        )
        .expect("lw_* + matching local:<me> signed-in must be owner");

        // 2. lw_* + matching local:<me> when workspace-catalog.json is missing (matches machine_agent_config).
        let data_no_cat = dir.path().join("data-no-cat");
        fs::create_dir_all(&data_no_cat).expect("mkdir");
        fs::write(
            data_no_cat.join("local-identity.json"),
            r#"{"userId":"local:me","createdAt":"2027-01-01T00:00:00.000Z"}"#,
        )
        .expect("write identity");
        let ctx_no_cat = test_ctx(&data_no_cat);
        sup.bind_session_mcp_mounts(&ctx_no_cat, &make_req("lw_demo_1", "local:me", None), None)
            .expect("lw_* + missing catalog + matching local:<me> must be owner");

        // 3. lw_* fail-closed cases: local:other, local-host, missing/corrupt identity,
        //    corrupt/unreadable catalog, non-local/shared catalog rows.
        for (label, req) in [
            ("local:other", make_req("lw_demo_1", "local:other", None)),
            ("local-host", make_req("lw_demo_1", "local-host", None)),
            (
                "cloud user on lw_*",
                make_req("lw_demo_1", "cloud-owner-1", Some("cloud-owner-1")),
            ),
        ] {
            let err = sup
                .bind_session_mcp_mounts(&ctx_valid, &req, None)
                .expect_err(&format!("{label} must be refused"));
            assert_eq!(err.kind, PortErrorKind::Forbidden, "{label}");
        }

        let data_no_id = dir.path().join("data-no-id");
        fs::create_dir_all(&data_no_id).expect("mkdir");
        let err = sup
            .bind_session_mcp_mounts(
                &test_ctx(&data_no_id),
                &make_req("lw_demo_1", "local:me", None),
                None,
            )
            .expect_err("missing local-identity.json must fail closed");
        assert_eq!(err.kind, PortErrorKind::Forbidden);

        let data_corrupt_id = dir.path().join("data-corrupt-id");
        fs::create_dir_all(&data_corrupt_id).expect("mkdir");
        fs::write(data_corrupt_id.join("local-identity.json"), "{bad json").expect("write");
        let err = sup
            .bind_session_mcp_mounts(
                &test_ctx(&data_corrupt_id),
                &make_req("lw_demo_1", "local:me", None),
                None,
            )
            .expect_err("corrupt local-identity.json must fail closed");
        assert_eq!(err.kind, PortErrorKind::Forbidden);

        let data_corrupt_cat = dir.path().join("data-corrupt-cat");
        fs::create_dir_all(&data_corrupt_cat).expect("mkdir");
        fs::write(
            data_corrupt_cat.join("local-identity.json"),
            r#"{"userId":"local:me"}"#,
        )
        .expect("write");
        fs::write(data_corrupt_cat.join("workspace-catalog.json"), "{corrupt").expect("write");
        let err = sup
            .bind_session_mcp_mounts(
                &test_ctx(&data_corrupt_cat),
                &make_req("lw_demo_1", "local:me", None),
                None,
            )
            .expect_err("corrupt workspace-catalog.json must fail closed");
        assert_eq!(err.kind, PortErrorKind::Forbidden);

        let data_unreadable_cat = dir.path().join("data-unreadable-cat");
        fs::create_dir_all(data_unreadable_cat.join("workspace-catalog.json")).expect("mkdir dir");
        fs::write(
            data_unreadable_cat.join("local-identity.json"),
            r#"{"userId":"local:me"}"#,
        )
        .expect("write");
        let err = sup
            .bind_session_mcp_mounts(
                &test_ctx(&data_unreadable_cat),
                &make_req("lw_demo_1", "local:me", None),
                None,
            )
            .expect_err("unreadable workspace-catalog.json must fail closed");
        assert_eq!(err.kind, PortErrorKind::Forbidden);

        for (label, catalog_doc) in [
            (
                "shared member role",
                json!({
                    "version": 1,
                    "identity": { "userId": "local:me" },
                    "workspaces": [{ "workspaceId": "lw_demo_1", "role": "member", "state": "active" }]
                }),
            ),
            (
                "encrypted contentMode",
                json!({
                    "version": 1,
                    "identity": { "userId": "local:me" },
                    "workspaces": [{ "workspaceId": "lw_demo_1", "role": "owner", "contentMode": "e2ee", "state": "active" }]
                }),
            ),
            (
                "accessSnapshot different owner",
                json!({
                    "version": 1,
                    "identity": { "userId": "local:me" },
                    "workspaces": [{ "workspaceId": "lw_demo_1", "role": "owner", "state": "active", "accessSnapshot": { "ownerUserId": "cloud-other" } }]
                }),
            ),
            (
                "memberAccessSnapshots present",
                json!({
                    "version": 1,
                    "identity": { "userId": "local:me" },
                    "workspaces": [{ "workspaceId": "lw_demo_1", "role": "owner", "state": "active", "memberAccessSnapshots": [{ "requesterUserId": "teammate" }] }]
                }),
            ),
            (
                "different machineId",
                json!({
                    "version": 1,
                    "identity": { "userId": "local:me" },
                    "workspaces": [{ "workspaceId": "lw_demo_1", "role": "owner", "state": "active", "machine": { "machineId": "m-other" } }]
                }),
            ),
            (
                "catalog identity mismatch",
                json!({
                    "version": 1,
                    "identity": { "userId": "local:other" },
                    "workspaces": [{ "workspaceId": "lw_demo_1", "role": "owner", "state": "active" }]
                }),
            ),
        ] {
            let sub = dir.path().join(format!("cat-{}", label.replace(' ', "_")));
            fs::create_dir_all(&sub).expect("mkdir");
            fs::write(sub.join("local-identity.json"), r#"{"userId":"local:me"}"#).expect("write");
            fs::write(
                sub.join("workspace-catalog.json"),
                serde_json::to_vec(&catalog_doc).unwrap(),
            )
            .expect("write");
            let err = sup
                .bind_session_mcp_mounts(
                    &test_ctx(&sub),
                    &make_req("lw_demo_1", "local:me", None),
                    None,
                )
                .expect_err(&format!("{label} must fail closed"));
            assert_eq!(err.kind, PortErrorKind::Forbidden, "{label}");
        }

        // 4. Cloud workspace encountering local:<me> or local-host MUST reject (even if daemon_account_id matches).
        for (label, req) in [
            (
                "cloud + local:<me> signed out",
                make_req("ws-cloud", "local:me", None),
            ),
            (
                "cloud + local:<me> signed in cloud",
                make_req("ws-cloud", "local:me", Some("cloud-owner-1")),
            ),
            (
                "cloud + local:<me> forged daemon",
                make_req("ws-cloud", "local:me", Some("local:me")),
            ),
            (
                "cloud + local-host signed out",
                make_req("ws-cloud", "local-host", None),
            ),
            (
                "cloud + local-host forged daemon",
                make_req("ws-cloud", "local-host", Some("local-host")),
            ),
        ] {
            let err = sup
                .bind_session_mcp_mounts(&ctx_valid, &req, None)
                .expect_err(&format!("{label} must be rejected"));
            assert_eq!(err.kind, PortErrorKind::Forbidden, "{label}");
        }

        // 5. Legacy "local" workspace stays compatible without local-identity.json.
        sup.bind_session_mcp_mounts(
            &test_ctx(&data_no_id),
            &make_req("local", "local-host", None),
            None,
        )
        .expect("legacy local workspace must remain compatible");

        // Verify the first 3 admitted lw_* frames carried userId = "local:me" and machineOwner = true.
        let frames: Vec<Value> = fs::read_to_string(&log_file)
            .expect("read logged frames")
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        for frame in frames.iter().take(3) {
            assert_eq!(frame["workspaceId"], "lw_demo_1");
            assert_eq!(frame["userId"], "local:me");
            assert_eq!(frame["machineOwner"], true);
        }

        sup.shutdown();
    }
}
