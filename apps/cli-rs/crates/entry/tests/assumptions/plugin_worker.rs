use super::*;

fn stage_lody_with_real_plugin_worker(lody_bin: &Path, sandbox: &Path) -> PathBuf {
    let stage_dir = sandbox.join("staged-bin");
    fs::create_dir_all(&stage_dir).expect("create stage dir");
    let bin_name = lody_bin.file_name().expect("lody bin filename");
    let staged_lody = stage_dir.join(bin_name);
    fs::copy(lody_bin, &staged_lody).expect("copy lody binary");

    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let repo_root = manifest_dir
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .and_then(Path::parent)
        .expect("repo root");
    let cli_dir = repo_root.join("apps/cli");
    let esbuild = cli_dir.join("node_modules/esbuild/lib/main.js");
    assert!(
        esbuild.is_file(),
        "esbuild must be installed at {}",
        esbuild.display()
    );

    fs::write(stage_dir.join("package.json"), r#"{"type":"module"}"#).expect("write pkg json");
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
    let build_file = sandbox.join("bundle-entry-plugin-worker.mjs");
    fs::write(&build_file, build_script).expect("write build script");
    let status = Command::new("node")
        .arg(&build_file)
        .arg(&esbuild)
        .arg(&cli_dir)
        .arg(&stage_dir)
        .status()
        .expect("bundle real plugin worker with esbuild");
    assert!(status.success(), "esbuild plugin worker bundle failed");
    fs::write(
        stage_dir.join("lody-plugin-worker.mjs"),
        "import { createRustPluginWorker } from './rust-worker-lib.mjs';\ncreateRustPluginWorker({ approvePluginAction: async () => true });\n",
    )
    .expect("write staged lody-plugin-worker.mjs");
    staged_lody
}

#[test]
fn live_daemon_plugin_rpc_and_control_route_work_with_real_ts_worker() {
    let raw_lody_bin = build_workspace_binary("lody", "lody");
    let sandbox = tempfile::tempdir().unwrap();
    let lody_bin = stage_lody_with_real_plugin_worker(&raw_lody_bin, sandbox.path());
    let data_dir = sandbox.path().join("d-plugin");
    let home_dir = sandbox.path().join("h-plugin");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&home_dir).unwrap();

    let fixed_machine_id = "machine-plugin-http-fixed";
    let restore_out = Command::new(&lody_bin)
        .args(["machine", "restore-id", fixed_machine_id, "--json"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .output()
        .expect("run machine restore-id");
    assert!(restore_out.status.success());

    let child = Command::new(&lody_bin)
        .args(["daemon", "run"])
        .env("LODY_DATA_DIR", &data_dir)
        .env("HOME", &home_dir)
        .env("LODY_PLATFORM", "local")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn lody daemon");
    let _guard = DaemonGuard {
        child,
        data_dir: data_dir.clone(),
    };
    let deadline = Instant::now() + Duration::from_secs(10);
    let meta = loop {
        if let Some(m) = lody_entry::probe_live_daemon(&data_dir) {
            break m;
        }
        assert!(Instant::now() < deadline, "daemon did not become ready");
        std::thread::yield_now();
    };
    let control_sock = Path::new(&meta.control_socket_path);
    let tok = meta.token.as_deref();

    let catalog: Value =
        serde_json::from_slice(&fs::read(data_dir.join("workspace-catalog.json")).unwrap())
            .unwrap();
    let lw_ws = catalog["workspaces"][0]["workspaceId"]
        .as_str()
        .expect("lw workspaceId")
        .to_string();

    // Seed a machine agent configuration in the attached local workspace.
    let (cfg_code, cfg_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "method": "machine/agent-config",
            "params": {
                "action": "save",
                "operationId": "00000000-0000-4000-8000-000000000101",
                "expectedRevision": null,
                "config": {
                    "id": "cfg-plugin-live",
                    "machineId": fixed_machine_id,
                    "name": "Claude",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "env": {}
                }
            }
        })),
    )
    .expect("POST /machine-rpc machine/agent-config save");
    assert_eq!(
        cfg_code, 200,
        "unexpected agent-config status {cfg_code}: {cfg_body}"
    );

    // 1. Disabled plugin (`instabox`) fails through Registry.machineRpc without hanging.
    let (disabled_code, disabled_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "method": "plugin/session-create",
            "params": {
                "pluginId": "instabox",
                "scope": "machine",
                "target": { "workspaceId": lw_ws, "machineId": fixed_machine_id },
                "input": { "requestId": "req-disabled", "prompt": "hi" }
            }
        })),
    )
    .expect("POST /machine-rpc plugin/session-create disabled");
    assert_ne!(disabled_code, 200, "expected error status: {disabled_body}");
    let disabled_parsed: Value = serde_json::from_str(&disabled_body).expect("parse json");
    assert_eq!(
        disabled_parsed["error"], "Plugin disabled",
        "{disabled_parsed}"
    );

    // 2. `/plugin/control` routes and inspect works.
    let (pc_code, pc_body) = send_unix_http(
        control_sock,
        "POST",
        "/plugin/control",
        tok,
        Some(&json!({
            "command": { "action": "inspect", "pluginId": "instabox" }
        })),
    )
    .expect("POST /plugin/control");
    assert_eq!(pc_code, 200, "/plugin/control inspect failed: {pc_body}");

    // 3. Enable `feedback-triage` on `lw_ws` and reserve a session via `plugin/session-create`.
    let (en_code, en_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "method": "plugin/control",
            "params": {
                "action": "enable",
                "pluginId": "feedback-triage"
            }
        })),
    )
    .expect("POST /machine-rpc plugin/control enable feedback-triage");
    assert_eq!(
        en_code, 200,
        "enable feedback-triage failed {en_code}: {en_body}"
    );

    let (sc_code, sc_body) = send_unix_http(
        control_sock,
        "POST",
        "/machine-rpc",
        tok,
        Some(&json!({
            "machineId": fixed_machine_id,
            "workspaceId": lw_ws,
            "method": "plugin/session-create",
            "params": {
                "pluginId": "feedback-triage",
                "scope": "machine",
                "target": { "workspaceId": lw_ws, "machineId": fixed_machine_id },
                "input": {
                    "requestId": "req-live-triage-1",
                    "businessKey": "github:issue:LodyAI/lody#1",
                    "prompt": "Triage issue #1",
                    "skillIds": ["plugin:feedback-triage:feedback-triage"]
                }
            }
        })),
    )
    .expect("POST /machine-rpc plugin/session-create feedback-triage");
    assert_eq!(sc_code, 200, "unexpected status {sc_code}: {sc_body}");
    let sc_parsed: Value = serde_json::from_str(&sc_body).expect("parse json");
    assert_eq!(sc_parsed["ok"], true, "{sc_parsed}");
    assert_eq!(
        sc_parsed["result"]["type"], "plugin/session-create",
        "{sc_parsed}"
    );
    assert_eq!(sc_parsed["result"]["cliType"], "builtin", "{sc_parsed}");
    assert_eq!(sc_parsed["result"]["agentType"], "claude", "{sc_parsed}");
    assert_eq!(sc_parsed["result"]["archived"], false, "{sc_parsed}");
    assert!(
        sc_parsed["result"]["sessionId"]
            .as_str()
            .is_some_and(|s| !s.is_empty()),
        "missing sessionId: {sc_parsed}"
    );
}
