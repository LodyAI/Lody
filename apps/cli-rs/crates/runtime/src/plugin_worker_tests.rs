#[cfg(test)]
mod unit {
    use super::super::*;
    use std::fs;

    fn test_ctx(data_dir: &Path) -> PluginLaunchContext {
        PluginLaunchContext {
            project_catalog_data_dir: Some(data_dir.to_path_buf()),
            artifact_source: ManagedArtifactSource::Disabled,
            data_plane_slot: Arc::new(RwLock::new(None)),
            data_plane: None,
        }
    }

    fn resolve_node_and_esbuild() -> (PathBuf, PathBuf, PathBuf) {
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
        (PathBuf::from("node"), cli_dir, esbuild)
    }

    fn bundle_real_plugin_worker(dir: &Path) -> (PathBuf, PathBuf) {
        let (node, cli_dir, esbuild) = resolve_node_and_esbuild();
        let out_dir = dir.join("worker-bundle");
        fs::create_dir_all(&out_dir).expect("create bundle dir");
        fs::write(out_dir.join("package.json"), r#"{"type":"module"}"#).expect("pkg json");
        let build_script = r#"
import { pathToFileURL } from 'node:url';
const [esbuildPath, cliDir, outDir] = process.argv.slice(2);
const { build } = await import(pathToFileURL(esbuildPath).href);
await build({
  absWorkingDir: cliDir,
  entryPoints: ['src/plugins/rust-worker.ts'],
  outfile: `${outDir}/rust-worker-lib.mjs`,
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
        fs::write(&build_file, build_script).expect("write build script");
        let status = Command::new(&node)
            .arg(&build_file)
            .arg(&esbuild)
            .arg(&cli_dir)
            .arg(&out_dir)
            .status()
            .expect("run esbuild");
        assert!(status.success(), "esbuild plugin worker bundle failed");
        let script = out_dir.join("lody-plugin-worker.mjs");
        fs::write(
            &script,
            "import { createRustPluginWorker } from './rust-worker-lib.mjs';\ncreateRustPluginWorker({ approvePluginAction: async () => true });\n",
        )
        .expect("write test worker entry");
        assert!(script.is_file());
        (node, script)
    }

    #[test]
    fn lazy_start_crash_recovery_account_switch_and_clean_shutdown() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        fs::create_dir_all(&data_dir).expect("mkdir data");
        let script = dir.path().join("mock-plugin-worker.mjs");
        fs::write(
            &script,
            r#"
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.kind === 'shutdown') {
    process.stdout.write(JSON.stringify({ id: msg.id, ok: true, result: { stopped: true } }) + '\n');
    process.exit(0);
  }
  if (msg.request?.params?.crash === true) {
    process.exit(42);
  }
  process.stdout.write(JSON.stringify({
    id: msg.id,
    ok: true,
    result: { type: msg.request?.method ?? 'plugin/control', pid: process.pid, userId: msg.userId },
  }) + '\n');
});
"#,
        )
        .expect("write mock worker");

        let sup = PluginWorkerSupervisor::default();
        assert!(!sup.is_running(), "worker must start lazily");
        sup.set_worker_override_for_test(PathBuf::from("node"), script);
        let ctx = test_ctx(&data_dir);
        let ws = WorkspaceId("ws-test".to_string());

        // 1. First request starts worker.
        let r1 = sup
            .call_machine_rpc(
                &ctx,
                &ws,
                "m-1",
                "user-a",
                true,
                None,
                "plugin/catalog",
                &json!({}),
            )
            .expect("first call succeeds");
        assert!(sup.is_running());
        let pid1 = r1["pid"].as_u64().expect("pid1");

        // 2. Worker crash fails in-flight request cleanly (no hang) and next request restarts it.
        let crash_err = sup
            .call_machine_rpc(
                &ctx,
                &ws,
                "m-1",
                "user-a",
                true,
                None,
                "plugin/catalog",
                &json!({ "crash": true }),
            )
            .expect_err("crash must return error");
        assert_eq!(crash_err.kind, PortErrorKind::Unavailable);

        let r2 = sup
            .call_machine_rpc(
                &ctx,
                &ws,
                "m-1",
                "user-a",
                true,
                None,
                "plugin/catalog",
                &json!({}),
            )
            .expect("post-crash recovery succeeds");
        let pid2 = r2["pid"].as_u64().expect("pid2");
        assert_ne!(pid1, pid2, "worker must restart after crash");

        // 3. Account switch tears down previous worker and starts a new one.
        let r3 = sup
            .call_machine_rpc(
                &ctx,
                &ws,
                "m-1",
                "user-b",
                true,
                None,
                "plugin/catalog",
                &json!({}),
            )
            .expect("account switch call succeeds");
        let pid3 = r3["pid"].as_u64().expect("pid3");
        assert_ne!(pid2, pid3, "account switch must isolate worker process");
        assert_eq!(r3["userId"], "user-b");

        // 4. Explicit shutdown stops worker.
        sup.shutdown();
        assert!(!sup.is_running());
    }

    #[test]
    fn ts_and_rust_engines_share_plugin_catalog_config_and_secrets_roundtrip() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        fs::create_dir_all(&data_dir).expect("mkdir data");
        let (node, worker_script) = bundle_real_plugin_worker(dir.path());
        let ws = WorkspaceId("ws-roundtrip".to_string());
        let machine_id = "m-roundtrip";

        // Step A: Write state using the real TS worker directly (simulating TS engine ON).
        let mut ts_write = Command::new(&node)
            .arg(&worker_script)
            .env("LODY_DATA_DIR", &data_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn ts worker");
        let mut ts_stdin = ts_write.stdin.take().expect("stdin");
        let mut ts_stdout_lines = BufReader::new(ts_write.stdout.take().expect("stdout")).lines();
        for frame in [
            json!({
                "id": 1,
                "kind": "machine-rpc",
                "workspaceId": ws.0,
                "machineId": machine_id,
                "userId": "u-1",
                "machineOwner": true,
                "request": {
                    "method": "plugin/control",
                    "workspaceId": ws.0,
                    "machineId": machine_id,
                    "params": {
                        "action": "set-secret",
                        "pluginId": "instabox",
                        "fieldKey": "apiKey",
                        "value": "ibk_from_ts_secret"
                    }
                }
            }),
            json!({
                "id": 2,
                "kind": "machine-rpc",
                "workspaceId": ws.0,
                "machineId": machine_id,
                "userId": "u-1",
                "machineOwner": true,
                "request": {
                    "method": "plugin/control",
                    "workspaceId": ws.0,
                    "machineId": machine_id,
                    "params": {
                        "action": "enable",
                        "pluginId": "instabox",
                        "changes": { "templateId": "ts-template" }
                    }
                }
            }),
            json!({ "id": 3, "kind": "shutdown" }),
        ] {
            writeln!(ts_stdin, "{frame}").expect("write ts frame");
            ts_stdin.flush().expect("flush ts frame");
            let reply_line = ts_stdout_lines
                .next()
                .expect("ts reply")
                .expect("ts reply utf8");
            assert!(
                !reply_line.contains("ibk_from_ts_secret"),
                "secret must never appear in stdout"
            );
            let reply_val: Value = serde_json::from_str(&reply_line).expect("parse ts reply");
            assert_eq!(reply_val["ok"], true, "ts step failed: {reply_val}");
        }
        drop(ts_stdin);
        let ts_status = ts_write.wait().expect("wait ts worker");
        assert!(ts_status.success(), "ts worker failed");

        // Step B: Switch to Rust engine and read state via PluginWorkerSupervisor.
        let sup = PluginWorkerSupervisor::default();
        sup.set_worker_override_for_test(node.clone(), worker_script.clone());
        let ctx = test_ctx(&data_dir);
        let catalog = sup
            .call_machine_rpc(
                &ctx,
                &ws,
                machine_id,
                "u-1",
                true,
                None,
                "plugin/catalog",
                &json!({}),
            )
            .expect("rust catalog read");
        let instabox = catalog["installations"]
            .as_array()
            .expect("installations")
            .iter()
            .find(|i| i["manifest"]["id"] == "instabox")
            .expect("instabox entry");
        assert_eq!(instabox["enabled"], true);
        let configured: Vec<&str> = instabox["inspection"]["configured"]
            .as_array()
            .expect("configured")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(configured.contains(&"apiKey"), "configured={configured:?}");
        assert!(
            configured.contains(&"templateId"),
            "configured={configured:?}"
        );

        // Step C: Mutate config and secret via Rust engine, then shut down cleanly.
        drop(
            sup.call_machine_rpc(
                &ctx,
                &ws,
                machine_id,
                "u-1",
                true,
                None,
                "plugin/control",
                &json!({
                    "action": "set-secret",
                    "pluginId": "instabox",
                    "fieldKey": "apiKey",
                    "value": "ibk_from_rust_secret"
                }),
            )
            .expect("rust set-secret"),
        );
        drop(
            sup.call_machine_rpc(
                &ctx,
                &ws,
                machine_id,
                "u-1",
                true,
                None,
                "plugin/control",
                &json!({
                    "action": "configure-many",
                    "pluginId": "instabox",
                    "changes": { "templateId": "rust-template" }
                }),
            )
            .expect("rust configure-many"),
        );
        sup.shutdown();

        // Step D: Switch back to TS engine and verify it sees Rust's updated state.
        let mut ts_verify = Command::new(&node)
            .arg(&worker_script)
            .env("LODY_DATA_DIR", &data_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn ts verify worker");
        let mut verify_stdin = ts_verify.stdin.take().expect("stdin");
        let mut verify_lines = BufReader::new(ts_verify.stdout.take().expect("stdout")).lines();
        writeln!(
            verify_stdin,
            "{}",
            json!({
                "id": 1,
                "kind": "machine-rpc",
                "workspaceId": ws.0,
                "machineId": machine_id,
                "userId": "u-1",
                "machineOwner": true,
                "request": {
                    "method": "plugin/catalog",
                    "workspaceId": ws.0,
                    "machineId": machine_id,
                    "params": {}
                }
            })
        )
        .expect("write verify");
        verify_stdin.flush().expect("flush verify");
        let first_line = verify_lines
            .next()
            .expect("first line")
            .expect("first line utf8");
        writeln!(verify_stdin, "{}", json!({ "id": 2, "kind": "shutdown" }))
            .expect("write shutdown");
        verify_stdin.flush().expect("flush shutdown");
        drop(verify_stdin);
        let verify_status = ts_verify.wait().expect("wait ts verify");
        assert!(verify_status.success());
        let parsed: Value = serde_json::from_str(&first_line).expect("parse verify json");
        let entry = parsed["result"]["installations"]
            .as_array()
            .expect("installations")
            .iter()
            .find(|i| i["manifest"]["id"] == "instabox")
            .expect("instabox");
        assert_eq!(entry["enabled"], true);
        let cfg_after: Vec<&str> = entry["inspection"]["configured"]
            .as_array()
            .expect("configured")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert!(cfg_after.contains(&"apiKey"));
        assert!(cfg_after.contains(&"templateId"));
    }

    #[test]
    fn concurrent_first_calls_start_only_one_worker() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        fs::create_dir_all(&data_dir).expect("mkdir data");
        let spawns_log = dir.path().join("spawns.log");
        let script = dir.path().join("concurrent-mock-worker.mjs");
        fs::write(
            &script,
            format!(
                r#"
import {{ appendFileSync }} from 'node:fs';
import {{ createInterface }} from 'node:readline';
appendFileSync({log:?}, `${{process.pid}}\n`);
const rl = createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on('line', (line) => {{
  const msg = JSON.parse(line);
  if (msg.kind === 'shutdown') {{
    process.stdout.write(JSON.stringify({{ id: msg.id, ok: true, result: {{ stopped: true }} }}) + '\n');
    process.exit(0);
  }}
  process.stdout.write(JSON.stringify({{
    id: msg.id,
    ok: true,
    result: {{ pid: process.pid, method: msg.request?.method }},
  }}) + '\n');
}});
"#,
                log = spawns_log.to_string_lossy()
            ),
        )
        .expect("write concurrent mock worker");

        let sup = Arc::new(PluginWorkerSupervisor::default());
        sup.set_worker_override_for_test(PathBuf::from("node"), script);
        let ctx = test_ctx(&data_dir);
        let barrier = Arc::new(std::sync::Barrier::new(2));

        let mut handles = Vec::new();
        for method in ["plugin/catalog", "plugin/query"] {
            let sup = Arc::clone(&sup);
            let ctx = ctx.clone();
            let barrier = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                sup.call_machine_rpc(
                    &ctx,
                    &WorkspaceId("ws-conc".to_string()),
                    "m-1",
                    "user-a",
                    true,
                    None,
                    method,
                    &json!({}),
                )
            }));
        }

        let r1 = handles.remove(0).join().expect("t1").expect("call 1 ok");
        let r2 = handles.remove(0).join().expect("t2").expect("call 2 ok");
        assert_eq!(r1["pid"], r2["pid"], "both calls must hit the same worker");

        sup.shutdown();
        let spawned_pids: Vec<String> = fs::read_to_string(&spawns_log)
            .expect("read spawns.log")
            .lines()
            .map(str::to_string)
            .collect();
        assert_eq!(
            spawned_pids.len(),
            1,
            "expected exactly one worker spawn, got: {spawned_pids:?}"
        );
    }

    #[test]
    fn encrypted_plugin_worker_rejects_plaintext_root_and_erases_identity_root() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        fs::create_dir_all(&data_dir).expect("mkdir data");
        let (node, worker_script) = bundle_real_plugin_worker(dir.path());

        let sup = PluginWorkerSupervisor::default();
        sup.set_worker_override_for_test(node, worker_script);
        let ctx = test_ctx(&data_dir);
        let ws = WorkspaceId("ws-enc-rust".to_string());

        // Plaintext plugin directory must be refused before spawning.
        let plaintext_root = data_dir.join("plugins").join("ws-enc-rust");
        let err = sup
            .call_encrypted_machine_rpc(
                &ctx,
                &ws,
                "m-enc",
                "u-1",
                true,
                &plaintext_root,
                None,
                None,
                "plugin/catalog",
                &json!({}),
            )
            .expect_err("plaintext root must be refused");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert!(
            !sup.is_running(),
            "refused plaintext root must not spawn worker"
        );

        // Encrypted identity root succeeds and writes inside content/<gen>/<pk>/plugins only.
        let enc_root = data_dir
            .join("e2ee")
            .join("a".repeat(64))
            .join("ws-enc-rust")
            .join("content")
            .join("b".repeat(64))
            .join("c".repeat(64))
            .join("plugins");
        let enable = sup
            .call_encrypted_machine_rpc(
                &ctx,
                &ws,
                "m-enc",
                "u-1",
                true,
                &enc_root,
                None,
                None,
                "plugin/control",
                &json!({ "action": "enable", "pluginId": "instabox" }),
            )
            .expect("encrypted enable succeeds");
        assert_eq!(enable["type"], "plugin/control");
        assert!(!plaintext_root.exists());
        assert!(enc_root.join("catalog.json").is_file());

        // Erasure stops the workspace runtime and removes the encrypted plugin root.
        sup.erase_identity_plugins(&ctx, &ws, "u-1", &enc_root)
            .expect("erase identity plugins");
        assert!(!enc_root.exists());
        sup.shutdown();
    }

    #[cfg(unix)]
    fn create_dir_symlink(target: &Path, link: &Path) {
        std::os::unix::fs::symlink(target, link).expect("create unix dir symlink");
    }

    #[cfg(windows)]
    fn create_dir_symlink(target: &Path, link: &Path) {
        std::os::windows::fs::symlink_dir(target, link).expect("create windows dir symlink");
    }

    #[test]
    fn validate_encrypted_plugin_root_enforces_positive_e2ee_containment_and_rejects_symlinks() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        let outside_dir = dir.path().join("outside");
        let outside_plugins = outside_dir.join("plugins");
        let plaintext_dir = data_dir.join("plugins");
        fs::create_dir_all(&outside_plugins).expect("mkdir outside/plugins");
        fs::create_dir_all(&plaintext_dir).expect("mkdir data/plugins");
        fs::write(outside_dir.join("keep.txt"), "keep").expect("write outside marker");
        fs::write(outside_plugins.join("keep.txt"), "keep").expect("write outside/plugins marker");
        fs::write(plaintext_dir.join("keep.txt"), "keep").expect("write plaintext marker");

        let e2ee_dir = data_dir.join("e2ee");
        fs::create_dir_all(&e2ee_dir).expect("mkdir e2ee");

        let symlink_identity = e2ee_dir.join("symlink-identity");
        create_dir_symlink(&outside_dir, &symlink_identity);

        let real_identity = e2ee_dir.join("real-identity");
        fs::create_dir_all(&real_identity).expect("mkdir real-identity");
        let symlink_leaf = real_identity.join("plugins");
        create_dir_symlink(&plaintext_dir, &symlink_leaf);

        let sep = std::path::MAIN_SEPARATOR;
        let traversal_within = PathBuf::from(format!(
            "{}{sep}..{sep}id-b{sep}plugins",
            e2ee_dir.join("id-a").display()
        ));
        let traversal_escape = PathBuf::from(format!(
            "{}{sep}..{sep}..{sep}..{sep}outside{sep}plugins",
            e2ee_dir.join("id-a").join("plugins").display()
        ));

        let rejected = [
            data_dir.clone(),
            outside_dir.clone(),
            outside_plugins.clone(),
            e2ee_dir.clone(),
            e2ee_dir.join("plugins"),
            traversal_within,
            traversal_escape,
            symlink_identity.join("plugins"),
            symlink_leaf,
        ];

        let sup = PluginWorkerSupervisor::default();
        let ctx = test_ctx(&data_dir);
        let ws = WorkspaceId("ws-enc-bounds".to_string());

        for candidate in &rejected {
            let err = validate_encrypted_plugin_root(&data_dir, candidate)
                .expect_err(&format!("expected forbidden for {}", candidate.display()));
            assert_eq!(err.kind, PortErrorKind::Forbidden);

            let erase_err = sup
                .erase_identity_plugins(&ctx, &ws, "u-1", candidate)
                .expect_err(&format!("erase must refuse {}", candidate.display()));
            assert_eq!(erase_err.kind, PortErrorKind::Forbidden);
        }

        assert!(!sup.is_running());
        assert!(outside_dir.join("keep.txt").is_file());
        assert!(outside_plugins.join("keep.txt").is_file());
        assert!(plaintext_dir.join("keep.txt").is_file());

        let valid = e2ee_dir.join("valid-identity").join("plugins");
        assert_eq!(
            validate_encrypted_plugin_root(&data_dir, &valid).expect("valid e2ee plugins path"),
            valid
        );
    }

    #[test]
    fn routes_plugin_session_create_through_host_session_reservation_and_returns_receipt() {
        use lody_engine::LoroEngineHub;
        use lody_ports::{DataPlaneRoom, DataPlaneSyncPort, MachineId};

        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        fs::create_dir_all(&data_dir).expect("mkdir data");
        let (node, worker_script) = bundle_real_plugin_worker(dir.path());

        let machine_id = "m-triage";
        let ws = WorkspaceId("ws-triage-rust".to_string());
        let hub = LoroEngineHub::in_memory(MachineId(machine_id.to_string()));
        let cfg = json!({
            "id": "cfg-claude",
            "machineId": machine_id,
            "name": "Claude",
            "cliType": "builtin",
            "agentType": "claude",
            "env": {},
        });
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:mf:{machine_id}", ws.0),
            },
            &[(&["agentConfig", "cfg-claude"], &cfg)],
        )
        .expect("seed agentConfig");
        let role = json!({
            "v": 1,
            "id": "role-triage",
            "ownerUserId": "u-owner",
            "visibility": "workspace",
            "name": "Triage Reviewer",
            "emoji": "🔎",
            "machineId": machine_id,
            "agentConfigId": "cfg-claude",
            "promptPrefix": "Follow triage checklist.",
            "runConfig": { "modeId": "plan" },
            "revision": 2,
        });
        hub.flock_put_batch(
            &ws,
            &DataPlaneRoom::FlockDoc {
                flock_doc_id: format!("{}:wf:workspace", ws.0),
            },
            &[(&["agentRole", "role-triage"], &role)],
        )
        .expect("seed agentRole");

        let dp = Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>;
        let mut ctx = test_ctx(&data_dir);
        ctx.data_plane = Some(Arc::clone(&dp));

        let sup = PluginWorkerSupervisor::default();
        sup.set_worker_override_for_test(node, worker_script);

        // Enable `feedback-triage` on the machine.
        let enabled = sup
            .call_machine_rpc(
                &ctx,
                &ws,
                machine_id,
                "u-owner",
                true,
                None,
                "plugin/control",
                &json!({ "action": "enable", "pluginId": "feedback-triage" }),
            )
            .expect("enable feedback-triage");
        assert_eq!(enabled["type"], "plugin/control");

        // 1. Non-owner machine-scoped reservation is rejected before creating any session.
        let non_owner_err = sup
            .call_machine_rpc(
                &ctx,
                &ws,
                machine_id,
                "u-member",
                false,
                None,
                "plugin/session-create",
                &json!({
                    "pluginId": "feedback-triage",
                    "scope": "machine",
                    "target": { "workspaceId": ws.0, "machineId": machine_id },
                    "input": { "requestId": "req-denied-machine", "prompt": "hi" }
                }),
            )
            .expect_err("non-owner machine scope must fail");
        assert_eq!(non_owner_err.kind, PortErrorKind::Forbidden);

        // 2. Non-owner project-scoped reservation with mismatched scopeGrant is rejected.
        let bad_grant_err = sup
            .call_machine_rpc(
                &ctx,
                &ws,
                machine_id,
                "u-member",
                false,
                Some(json!({ "projectId": "proj-allowed" })),
                "plugin/session-create",
                &json!({
                    "pluginId": "feedback-triage",
                    "scope": "project",
                    "target": {
                        "workspaceId": ws.0,
                        "machineId": machine_id,
                        "projectId": "proj-other"
                    },
                    "input": { "requestId": "req-denied-proj", "prompt": "hi" }
                }),
            )
            .expect_err("mismatched project scopeGrant must fail");
        assert_eq!(bad_grant_err.kind, PortErrorKind::Forbidden);

        // 3. Owner reservation reserves SessionMeta without dispatching an initial turn.
        let params = json!({
            "pluginId": "feedback-triage",
            "scope": "machine",
            "target": { "workspaceId": ws.0, "machineId": machine_id },
            "input": {
                "requestId": "req-triage-1",
                "businessKey": "github:issue:LodyAI/lody#99",
                "prompt": "Triage issue #99",
                "roleId": "role-triage",
                "skillIds": ["plugin:feedback-triage:feedback-triage"],
                "pullRequestUrl": "https://github.com/LodyAI/lody/pull/99"
            }
        });
        let created = sup
            .call_machine_rpc(
                &ctx,
                &ws,
                machine_id,
                "u-owner",
                true,
                None,
                "plugin/session-create",
                &params,
            )
            .expect("plugin/session-create succeeds");
        assert_eq!(created["type"], "plugin/session-create");
        assert_eq!(created["userId"], "u-owner");
        assert_eq!(created["cliType"], "builtin");
        assert_eq!(created["agentType"], "claude");
        assert_eq!(created["archived"], false);
        assert_eq!(created["role"]["snapshot"]["id"], "role-triage");
        assert_eq!(created["role"]["snapshot"]["revision"], 2);
        assert_eq!(created["role"]["prefix"], "Follow triage checklist.");
        assert_eq!(created["role"]["modeId"], "plan");
        assert!(
            created["skillPrompt"]
                .as_str()
                .is_some_and(|s| s.contains("plugin__feedback-triage__list_cards")),
            "expected bundled feedback-triage skillPrompt, got: {created}"
        );

        let sid = created["sessionId"].as_str().expect("sessionId");
        let meta = dp
            .read_session_meta_fields_map(&ws, sid)
            .expect("read meta")
            .expect("reserved session meta exists");
        assert_eq!(meta.get("userId"), Some(&json!("u-owner")));
        assert_eq!(meta.get("machineId"), Some(&json!(machine_id)));
        assert_eq!(meta.get("agentConfigId"), Some(&json!("cfg-claude")));
        assert_eq!(meta.get("agentRoleId"), Some(&json!("role-triage")));
        assert_eq!(meta.get("agentRoleRevision"), Some(&json!(2)));
        assert_eq!(
            meta.get("createdByPluginId"),
            Some(&json!("feedback-triage"))
        );
        assert_eq!(
            meta.get("businessKey"),
            Some(&json!("github:issue:LodyAI/lody#99"))
        );
        assert_eq!(meta.get("historyBackend"), Some(&json!("loro")));
        assert!(
            meta.contains_key("prLink:https://github.com/lodyai/lody/pull/99"),
            "expected canonical PR link field in meta: {meta:?}"
        );
        assert!(
            !meta.contains_key("latestUserMsgId"),
            "reservation must not dispatch an initial turn on the daemon: {meta:?}"
        );
        let history = dp
            .read_loro_session_history_entries(&ws, sid)
            .expect("read history");
        assert!(
            history.is_empty(),
            "reserved session history must remain empty for client-authored plugin-create turn"
        );

        // 4. Idempotent replay returns identical sessionId.
        let replayed = sup
            .call_machine_rpc(
                &ctx,
                &ws,
                machine_id,
                "u-owner",
                true,
                None,
                "plugin/session-create",
                &params,
            )
            .expect("idempotent replay succeeds");
        assert_eq!(replayed["sessionId"], json!(sid));

        // 5. Active businessKey conflicts until archived, then re-reserves cleanly.
        let conflict_params = json!({
            "pluginId": "feedback-triage",
            "scope": "machine",
            "target": { "workspaceId": ws.0, "machineId": machine_id },
            "input": {
                "requestId": "req-triage-2",
                "businessKey": "github:issue:LodyAI/lody#99",
                "prompt": "Triage issue #99 retry"
            }
        });
        let conflict_err = sup
            .call_machine_rpc(
                &ctx,
                &ws,
                machine_id,
                "u-owner",
                true,
                None,
                "plugin/session-create",
                &conflict_params,
            )
            .expect_err("active businessKey must conflict");
        assert!(
            conflict_err.message.contains("business_key_conflict"),
            "unexpected error: {conflict_err}"
        );

        dp.update_loro_session_meta_fields(
            &ws,
            sid,
            &BTreeMap::from([("isArchived".to_string(), json!(true))]),
        )
        .expect("archive first session");

        let re_reserved = sup
            .call_machine_rpc(
                &ctx,
                &ws,
                machine_id,
                "u-owner",
                true,
                None,
                "plugin/session-create",
                &conflict_params,
            )
            .expect("archived businessKey re-reservation succeeds");
        let sid2 = re_reserved["sessionId"].as_str().expect("sid2");
        assert_ne!(sid2, sid);

        // 6. Authorized project-scoped member reservation writes local project binding.
        let member_created = sup
            .call_machine_rpc(
                &ctx,
                &ws,
                machine_id,
                "u-member",
                false,
                Some(json!({ "projectId": "proj-shared" })),
                "plugin/session-create",
                &json!({
                    "pluginId": "feedback-triage",
                    "scope": "project",
                    "target": {
                        "workspaceId": ws.0,
                        "machineId": machine_id,
                        "projectId": "proj-shared"
                    },
                    "input": {
                        "requestId": "req-member-proj-1",
                        "prompt": "Shared project triage",
                        "parentSession": {
                            "workspaceId": ws.0,
                            "machineId": machine_id,
                            "sessionId": sid2
                        }
                    }
                }),
            )
            .expect_err("member cannot reference non-project parent session");
        assert_eq!(member_created.kind, PortErrorKind::Forbidden);

        let member_ok = sup
            .call_machine_rpc(
                &ctx,
                &ws,
                machine_id,
                "u-member",
                false,
                Some(json!({ "projectId": "proj-shared" })),
                "plugin/session-create",
                &json!({
                    "pluginId": "feedback-triage",
                    "scope": "project",
                    "target": {
                        "workspaceId": ws.0,
                        "machineId": machine_id,
                        "projectId": "proj-shared"
                    },
                    "input": {
                        "requestId": "req-member-proj-2",
                        "prompt": "Shared project triage"
                    }
                }),
            )
            .expect("authorized project-scoped member reservation succeeds");
        let member_sid = member_ok["sessionId"].as_str().expect("member_sid");
        let member_meta = dp
            .read_session_meta_fields_map(&ws, member_sid)
            .expect("read member meta")
            .expect("member meta exists");
        assert_eq!(member_meta.get("userId"), Some(&json!("u-member")));
        assert_eq!(
            member_meta.get("project"),
            Some(&json!({ "kind": "local", "localProjectId": "proj-shared" }))
        );

        sup.shutdown();
    }
}
