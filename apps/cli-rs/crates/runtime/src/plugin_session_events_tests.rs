#[cfg(test)]
mod suite {
    use super::super::*;
    use crate::conversation_parity::build_turn_completed_plugin_event;

    use crate::{DaemonDependencies, DaemonRuntime};
    use lody_app::SessionId;
    use lody_ports::{
        AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
        ControlPlanePort, DataPlaneSyncPort, EnginePort, LoroMetaSessionInfo, MachineAccessCheck,
        MachineAccessDecision, MachineId, ManagedArtifactSource, PortError, PortErrorKind,
        PortResult, ProfileId, SessionMetaSnapshot, UserId, WellKnownDiscoveryDocument,
        WorkspaceId, WorkspaceSecurityMode,
    };
    use parking_lot::Mutex;
    use serde_json::{Value, json};

    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;

    fn test_ctx(data_dir: &Path) -> PluginLaunchContext {
        PluginLaunchContext {
            project_catalog_data_dir: Some(data_dir.to_path_buf()),
            artifact_source: ManagedArtifactSource::Disabled,
            data_plane_slot: Arc::new(RwLock::new(None)),
            data_plane: None,
        }
    }

    fn bundle_real_plugin_worker_with_subscriber(
        dir: &Path,
        received_log: &Path,
    ) -> (PathBuf, PathBuf) {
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
        let lib_entry_ts = dir.join("test-worker-lib-entry.ts");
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
                "export {{ createRustPluginWorker }} from {rust_worker_path};\nexport {{ internalExtensions }} from {internal_path};\n"
            ),
        )
        .expect("write lib entry");
        let build_script = r#"
import { pathToFileURL } from 'node:url';
const [esbuildPath, cliDir, entryTs, outFile] = process.argv.slice(2);
const { build } = await import(pathToFileURL(esbuildPath).href);
await build({
  absWorkingDir: cliDir,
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

        let log_json =
            serde_json::to_string(&received_log.to_string_lossy().to_string()).expect("log path");
        let out_file = out_dir.join("lody-plugin-worker.mjs");
        fs::write(
            &out_file,
            format!(
                r#"
import {{ appendFileSync }} from 'node:fs';
import {{ createRustPluginWorker, internalExtensions }} from './rust-worker-lib.mjs';

internalExtensions.set('event-subscriber', {{
  manifest: {{
    id: 'event-subscriber',
    title: 'Event Subscriber',
    version: '1.0.0',
    sdk: '^1.0.0',
    machine: 'internal',
    permissions: [],
  }},
  skills: {{}},
  roles: {{}},
  machine: {{
    kind: 'machine-plugin',
    register(m) {{
      m.events.on('session.interaction.resolved', async (_ctx, payload) => {{
        appendFileSync({log_json}, JSON.stringify({{ type: 'session.interaction.resolved', payload }}) + '\n');
      }});
      m.events.on('session.turn.completed', async (_ctx, payload) => {{
        appendFileSync({log_json}, JSON.stringify({{ type: 'session.turn.completed', payload }}) + '\n');
      }});
    }},
  }},
}});

createRustPluginWorker({{ approvePluginAction: async () => true }});
"#
            ),
        )
        .expect("write test worker entry");
        (node, out_file)
    }

    #[test]
    fn builds_interaction_resolved_frame_matching_ts_contract() {
        let selected = build_interaction_resolved_frame(
            "ws-1",
            "m-1",
            Some("proj-1"),
            "sess-1",
            Some("turn-1"),
            "req-1",
            InteractionKind::Permission,
            Some("allow_once"),
            false,
        );
        assert_eq!(selected["type"], "event");
        assert_eq!(selected["eventType"], "session.interaction.resolved");
        assert_eq!(
            selected["eventId"],
            r#"["session.interaction.resolved","sess-1","turn-1","req-1"]"#
        );
        assert_eq!(selected["payload"]["kind"], "permission");
        assert_eq!(
            selected["payload"]["outcome"],
            json!({ "outcome": "selected", "optionId": "allow_once" })
        );
        assert_eq!(selected["payload"]["project"]["projectId"], "proj-1");
        assert_eq!(selected["payload"]["session"]["projectId"], "proj-1");
        assert_eq!(selected["payload"]["session"]["sessionId"], "sess-1");

        let cancelled = build_interaction_resolved_frame(
            "ws-1",
            "m-1",
            None,
            "sess-2",
            None,
            "req-2",
            InteractionKind::Elicitation,
            Some("opt-a"),
            true,
        );
        assert_eq!(cancelled["payload"]["kind"], "elicitation");
        assert_eq!(
            cancelled["payload"]["outcome"],
            json!({ "outcome": "cancelled" })
        );
        assert!(cancelled["payload"].get("project").is_none());
        assert!(cancelled["payload"].get("turnId").is_none());
    }

    #[test]
    fn publish_session_event_delivers_over_worker_and_skips_when_no_catalog() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        fs::create_dir_all(&data_dir).expect("mkdir data");
        let log_file = dir.path().join("events.ndjson");
        let script = dir.path().join("mock-event-worker.mjs");
        fs::write(
            &script,
            format!(
                r#"
import {{ appendFileSync }} from 'node:fs';
import {{ createInterface }} from 'node:readline';
const rl = createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on('line', (line) => {{
  const msg = JSON.parse(line);
  if (msg.kind === 'session-event') {{
    appendFileSync({log_path}, JSON.stringify(msg) + '\n');
    process.stdout.write(JSON.stringify({{ id: msg.id, ok: true, result: {{ delivered: true }} }}) + '\n');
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

        let supervisor = PluginWorkerSupervisor::default();
        supervisor.set_worker_override_for_test(PathBuf::from("node"), script);
        let ctx = test_ctx(&data_dir);
        let ws = WorkspaceId("ws-evt".to_string());
        let frame = build_interaction_resolved_frame(
            "ws-evt",
            "m-1",
            None,
            "sess-1",
            Some("turn-1"),
            "req-1",
            InteractionKind::Permission,
            Some("allow_once"),
            false,
        );

        assert!(
            !supervisor
                .publish_session_event(&ctx, &ws, "m-1", "u-1", None, frame.clone())
                .expect("skip without catalog")
        );
        assert!(!supervisor.is_alive());

        let plugin_dir = data_dir.join("plugins").join("ws-evt");
        fs::create_dir_all(&plugin_dir).expect("mkdir plugins");
        fs::write(plugin_dir.join("catalog.json"), "{}").expect("write catalog");

        assert!(
            supervisor
                .publish_session_event(&ctx, &ws, "m-1", "u-1", None, frame)
                .expect("deliver event")
        );
        let logged = fs::read_to_string(&log_file).expect("read logged event");
        let parsed: Value = serde_json::from_str(logged.trim()).expect("parse logged json");
        assert_eq!(parsed["kind"], "session-event");
        assert_eq!(parsed["frame"]["eventType"], "session.interaction.resolved");
        assert_eq!(parsed["frame"]["payload"]["requestId"], "req-1");
        assert_eq!(
            parsed["frame"]["payload"]["outcome"],
            json!({ "outcome": "selected", "optionId": "allow_once" })
        );
        supervisor.shutdown();
    }

    #[test]
    fn real_worker_delivers_permission_and_turn_completed_events_on_cold_start() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        let ws = WorkspaceId("ws-real-events".to_string());
        let machine_id = "m-real-events";
        let plugin_dir = data_dir.join("plugins").join(&ws.0);
        fs::create_dir_all(&plugin_dir).expect("mkdir plugin dir");

        let received_log = dir.path().join("received-events.ndjson");
        let catalog = json!([
            {
                "enabled": true,
                "current": {
                    "provenance": { "kind": "builtin" },
                    "directory": plugin_dir.to_string_lossy(),
                    "machineEntry": "internal:event-subscriber",
                    "manifest": {
                        "sdk": "^1.0.0",
                        "id": "event-subscriber",
                        "title": "Event Subscriber",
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

        let (node, worker_script) =
            bundle_real_plugin_worker_with_subscriber(dir.path(), &received_log);
        let supervisor = PluginWorkerSupervisor::default();
        supervisor.set_worker_override_for_test(node, worker_script);
        let ctx = test_ctx(&data_dir);

        // 1. Cold start: worker is not running yet; permission event spawns worker,
        // gets a reply (`delivered: true`), and reaches the subscribed plugin.
        assert!(!supervisor.is_alive());
        let perm_frame = build_interaction_resolved_frame(
            &ws.0,
            machine_id,
            Some("proj-1"),
            "sess-1",
            Some("turn-1"),
            "req-1",
            InteractionKind::Permission,
            Some("allow_once"),
            false,
        );
        let delivered_perm = supervisor
            .publish_session_event(&ctx, &ws, machine_id, "u-1", None, perm_frame)
            .expect("deliver permission event");
        assert!(delivered_perm, "permission event must be delivered");
        assert!(supervisor.is_alive());

        // 2. Shut down the worker so turn-completed also tests cold start after restart.
        supervisor.shutdown();
        assert!(!supervisor.is_alive());

        let meta = LoroMetaSessionInfo {
            session_id: "sess-1".to_owned(),
            machine_id: machine_id.to_owned(),
            owner_user_id: Some("u-1".to_owned()),
            agent_config_id: None,
            cli_type: "claude".to_owned(),
            agent_type: "claude".to_owned(),
            project_kind: Some("local".to_owned()),
            local_project_id: Some("proj-1".to_owned()),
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
            history_backend: None,
            message_queue_updated_at: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            processing_user_msg_id: None,
            last_canceled_turn: None,
            is_archived: false,
            is_deleted: false,
        };
        let turn_frame = build_turn_completed_plugin_event(
            &ws.0,
            machine_id,
            "u-1",
            &meta,
            "sess-1",
            "asst-1",
            Some("turn-1"),
            2_500,
            Some(1_000),
            "end_turn",
            None,
        )
        .expect("turn completed frame");
        let delivered_turn = supervisor
            .publish_session_event(&ctx, &ws, machine_id, "u-1", None, turn_frame)
            .expect("deliver turn completed event");
        assert!(delivered_turn, "turn-completed event must be delivered");
        supervisor.shutdown();

        let lines: Vec<Value> = fs::read_to_string(&received_log)
            .expect("read received events")
            .lines()
            .map(|l| serde_json::from_str(l).expect("parse received line"))
            .collect();
        assert_eq!(lines.len(), 2, "expected both events: {lines:?}");
        assert_eq!(lines[0]["type"], "session.interaction.resolved");
        assert_eq!(lines[0]["payload"]["requestId"], "req-1");
        assert_eq!(lines[1]["type"], "session.turn.completed");
        assert_eq!(lines[1]["payload"]["turnId"], "asst-1");
        assert_eq!(lines[1]["payload"]["stopReason"], "end_turn");
    }

    struct HangingAuthBackend {
        profile: BackendProfile,
        called: Arc<AtomicBool>,
        release_rx: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
    }

    impl ControlPlanePort for HangingAuthBackend {
        fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
            Ok(())
        }
        fn verify_machine_access(
            &self,
            _: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        fn mint_streams_sync_token(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<lody_ports::StreamsSyncToken> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn verify_session_history_read(
            &self,
            _: &WorkspaceId,
            _: &MachineId,
            _: &SessionId,
            _: &str,
        ) -> PortResult<bool> {
            Ok(false)
        }
        fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
            self.called.store(true, Ordering::SeqCst);
            if let Some(rx) = self.release_rx.lock().take()
                && rx.recv().is_ok()
            {}
            Ok(Some(UserId("u-hung".to_owned())))
        }
    }

    impl BackendPort for HangingAuthBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            self
        }
    }

    struct StubDataPlane;
    impl DataPlaneSyncPort for StubDataPlane {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &lody_ports::DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<lody_ports::DataPlaneSyncResult> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &lody_ports::DataPlaneRoom,
            _: lody_ports::DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }
    }

    #[test]
    fn end_of_turn_hook_finishes_when_backend_user_lookup_hangs() {
        let dir = tempfile::tempdir().expect("tempdir");
        let auth_called = Arc::new(AtomicBool::new(false));
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let backend = Arc::new(HangingAuthBackend {
            profile: BackendProfile {
                profile_id: ProfileId("prof-hook-test".to_owned()),
                server_origin: "http://127.0.0.1".to_owned(),
                discovery: WellKnownDiscoveryDocument {
                    schema_version: 1,
                    instance_id: "test".to_owned(),
                    control_api_url: "http://127.0.0.1".to_owned(),
                    auth_issuer_url: "http://127.0.0.1".to_owned(),
                    site_origin: None,
                    auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                    streams_sync_url: None,
                    blob_service_url: None,
                    artifact_mirror_url: None,
                    preview_tunnel_url: None,
                    iroh_relays: None,
                    capabilities: CapabilitySet::default(),
                },
                network: BackendNetworkPolicy::default(),
            },
            called: Arc::clone(&auth_called),
            release_rx: Mutex::new(Some(release_rx)),
        });
        let dp = Arc::new(StubDataPlane);
        let mut runtime = DaemonRuntime::new(DaemonDependencies {
            default_cwd: dir.path().to_path_buf(),
            shell_command: ("sh".to_string(), vec![]),
            backend: Some(backend),
            ..crate::test_support::noop_deps(MachineId("m-hook".to_string()))
        })
        .with_data_plane(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);
        runtime.project_catalog_data_dir = Some(dir.path().to_path_buf());

        let runner = runtime.build_loro_runner(Arc::clone(&dp) as Arc<dyn DataPlaneSyncPort>);
        let settlement = crate::loro_session_runner::LoroTurnSettlement::failed(
            &WorkspaceId("ws-hook".to_owned()),
            "sess-1",
            vec!["turn-1".to_owned()],
            "asst-1",
            "done",
        );

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("tokio rt");
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        rt.block_on(async {
            runner.invoke_settlement_hook_for_test(settlement);
            done_tx.send(()).expect("signal done");
        });
        done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("end-of-turn hook must finish without blocking on backend user lookup");
        assert!(
            !auth_called.load(Ordering::SeqCst),
            "end-of-turn hook must not call backend.control_plane().authenticated_user_id()"
        );
        drop(release_tx);
    }

    struct ModeEngine(WorkspaceSecurityMode);
    impl EnginePort for ModeEngine {
        fn is_connected(&self) -> bool {
            true
        }
        fn read_workspace_security_mode(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            Ok(self.0.clone())
        }
        fn read_session_meta(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<SessionMetaSnapshot>> {
            Ok(None)
        }
        fn upsert_session_meta(&self, _: &SessionMetaSnapshot) -> PortResult<()> {
            Ok(())
        }
        fn set_message_queue_paused(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: bool,
        ) -> PortResult<()> {
            Ok(())
        }
    }

    struct SessionFixtureDataPlane {
        owner_user_id: String,
    }
    impl DataPlaneSyncPort for SessionFixtureDataPlane {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &lody_ports::DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<lody_ports::DataPlaneSyncResult> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &lody_ports::DataPlaneRoom,
            _: lody_ports::DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }
        fn read_session_meta_entry(
            &self,
            _: &WorkspaceId,
            session_id: &str,
        ) -> PortResult<Option<LoroMetaSessionInfo>> {
            Ok(Some(LoroMetaSessionInfo {
                session_id: session_id.to_owned(),
                machine_id: "m-1".to_owned(),
                owner_user_id: Some(self.owner_user_id.clone()),
                agent_config_id: None,
                cli_type: "builtin".to_owned(),
                agent_type: "claude".to_owned(),
                project_kind: None,
                local_project_id: None,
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
                history_backend: None,
                message_queue_updated_at: None,
                latest_user_msg_id: None,
                last_handled_user_msg_id: None,
                processing_user_msg_id: None,
                last_canceled_turn: None,
                is_archived: false,
                is_deleted: false,
            }))
        }
        fn read_session_meta_fields_map(
            &self,
            _: &WorkspaceId,
            session_id: &str,
        ) -> PortResult<Option<serde_json::Map<String, Value>>> {
            Ok(json!({
                "id": session_id,
                "machineId": "m-1",
                "userId": self.owner_user_id,
                "isArchived": false,
                "isDeleted": false,
            })
            .as_object()
            .cloned())
        }
        fn read_loro_session_history_entries(
            &self,
            _: &WorkspaceId,
            _: &str,
        ) -> PortResult<Vec<Value>> {
            Ok(vec![json!({
                "id": "asst-1",
                "role": "assistant",
                "finished": true,
                "endedAt": 2_500u64,
                "startedAt": 1_000u64,
                "userTurnId": "turn-1",
            })])
        }
    }

    fn build_runtime_for_mode(dir: &Path, mode: WorkspaceSecurityMode) -> DaemonRuntime {
        DaemonRuntime::new(DaemonDependencies {
            default_cwd: dir.to_path_buf(),
            shell_command: ("sh".to_string(), vec![]),
            engine: Arc::new(ModeEngine(mode)),
            ..crate::test_support::noop_deps(MachineId("m-1".to_string()))
        })
    }

    fn write_logging_mock_worker(dir: &Path, log_file: &Path) -> PathBuf {
        let script = dir.join("mock-session-event-worker.mjs");
        fs::write(
            &script,
            format!(
                r#"
import {{ appendFileSync }} from 'node:fs';
import {{ createInterface }} from 'node:readline';
const rl = createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on('line', (line) => {{
  const msg = JSON.parse(line);
  if (msg.kind === 'session-event') {{
    appendFileSync({log_path}, JSON.stringify(msg) + '\n');
    process.stdout.write(JSON.stringify({{ id: msg.id, ok: true, result: {{ delivered: true }} }}) + '\n');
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
        script
    }

    #[test]
    fn teammate_session_and_unknown_security_mode_emit_no_events() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        let ws = WorkspaceId("ws-shared".to_string());
        let plugin_dir = data_dir.join("plugins").join(&ws.0);
        fs::create_dir_all(&plugin_dir).expect("mkdir plugin dir");
        fs::write(plugin_dir.join("catalog.json"), "[]").expect("write catalog");

        let log_file = dir.path().join("emitted.ndjson");
        let script = write_logging_mock_worker(dir.path(), &log_file);
        let worker = Arc::new(PluginWorkerSupervisor::default());
        worker.set_worker_override_for_test(PathBuf::from("node"), script);
        let ctx = test_ctx(&data_dir);
        let enc_roots = Arc::new(RwLock::new(None));

        // 1. Plaintext workspace, but session belongs to teammate-1 while daemon runs as owner-1:
        // neither session.interaction.resolved nor session.turn.completed may emit.
        let plaintext_rt = build_runtime_for_mode(dir.path(), WorkspaceSecurityMode::Plaintext);
        let teammate_dp: Arc<dyn DataPlaneSyncPort> = Arc::new(SessionFixtureDataPlane {
            owner_user_id: "teammate-1".to_owned(),
        });
        let settlement = crate::loro_session_runner::LoroTurnSettlement::failed(
            &ws,
            "sess-tm",
            vec!["turn-1".to_owned()],
            "asst-1",
            "done",
        );
        dispatch_interaction_resolved_event(
            &worker,
            &ctx,
            &teammate_dp,
            Some(&plaintext_rt.e2ee_gateway),
            &enc_roots,
            &ws,
            "m-1",
            Some("owner-1"),
            "sess-tm",
            Some("turn-1"),
            "req-1",
            &[],
            Some("allow_once"),
            false,
        );
        crate::conversation_parity::maybe_emit_turn_completed_from_settlement(
            &worker,
            &ctx,
            &teammate_dp,
            Some(&plaintext_rt.e2ee_gateway),
            &enc_roots,
            "m-1",
            Some("owner-1"),
            &settlement,
        );
        assert!(
            !log_file.exists(),
            "teammate session must emit neither interaction nor turn-completed events"
        );
        assert!(!worker.is_alive());

        // 2. Owner's own session, but security mode is Unknown: neither event may emit.
        let unknown_rt = build_runtime_for_mode(dir.path(), WorkspaceSecurityMode::Unknown);
        let owner_dp: Arc<dyn DataPlaneSyncPort> = Arc::new(SessionFixtureDataPlane {
            owner_user_id: "owner-1".to_owned(),
        });
        dispatch_interaction_resolved_event(
            &worker,
            &ctx,
            &owner_dp,
            Some(&unknown_rt.e2ee_gateway),
            &enc_roots,
            &ws,
            "m-1",
            Some("owner-1"),
            "sess-own",
            Some("turn-1"),
            "req-2",
            &[],
            Some("allow_once"),
            false,
        );
        crate::conversation_parity::maybe_emit_turn_completed_from_settlement(
            &worker,
            &ctx,
            &owner_dp,
            Some(&unknown_rt.e2ee_gateway),
            &enc_roots,
            "m-1",
            Some("owner-1"),
            &settlement,
        );
        assert!(
            !log_file.exists(),
            "Unknown security mode must emit neither interaction nor turn-completed events"
        );
        assert!(!worker.is_alive());

        // 3. Control check: owner's own session on Plaintext workspace DOES emit both events.
        dispatch_interaction_resolved_event(
            &worker,
            &ctx,
            &owner_dp,
            Some(&plaintext_rt.e2ee_gateway),
            &enc_roots,
            &ws,
            "m-1",
            Some("owner-1"),
            "sess-own",
            Some("turn-1"),
            "req-3",
            &[],
            Some("allow_once"),
            false,
        );
        crate::conversation_parity::maybe_emit_turn_completed_from_settlement(
            &worker,
            &ctx,
            &owner_dp,
            Some(&plaintext_rt.e2ee_gateway),
            &enc_roots,
            "m-1",
            Some("owner-1"),
            &settlement,
        );
        let logged: Vec<Value> = fs::read_to_string(&log_file)
            .expect("owner plaintext events must be emitted")
            .lines()
            .map(|l| serde_json::from_str(l).expect("parse logged event"))
            .collect();
        assert_eq!(logged.len(), 2);
        assert_eq!(
            logged[0]["frame"]["eventType"],
            "session.interaction.resolved"
        );
        assert_eq!(logged[1]["frame"]["eventType"], "session.turn.completed");
        worker.shutdown();
    }

    #[test]
    fn lw_local_workspace_owner_matrix_for_session_events_and_cloud_rejection() {
        let dir = tempfile::tempdir().expect("tempdir");
        let log_file = dir.path().join("lw-emitted.ndjson");
        let script = write_logging_mock_worker(dir.path(), &log_file);
        let worker = Arc::new(PluginWorkerSupervisor::default());
        worker.set_worker_override_for_test(PathBuf::from("node"), script);
        let enc_roots = Arc::new(RwLock::new(None));
        let plaintext_rt = build_runtime_for_mode(dir.path(), WorkspaceSecurityMode::Plaintext);

        let setup_plugins = |data_dir: &Path, ws_id: &str| {
            let plugin_dir = data_dir.join("plugins").join(ws_id);
            fs::create_dir_all(&plugin_dir).expect("mkdir plugin dir");
            fs::write(plugin_dir.join("catalog.json"), "[]").expect("write catalog");
        };

        let emit_both = |data_dir: &Path,
                         ws_id: &str,
                         session_owner: &str,
                         daemon_account: Option<&str>,
                         req_id: &str| {
            let ctx = test_ctx(data_dir);
            let ws = WorkspaceId(ws_id.to_string());
            let dp: Arc<dyn DataPlaneSyncPort> = Arc::new(SessionFixtureDataPlane {
                owner_user_id: session_owner.to_owned(),
            });
            let settlement = crate::loro_session_runner::LoroTurnSettlement::failed(
                &ws,
                "sess-1",
                vec!["turn-1".to_owned()],
                "asst-1",
                "done",
            );
            dispatch_interaction_resolved_event(
                &worker,
                &ctx,
                &dp,
                Some(&plaintext_rt.e2ee_gateway),
                &enc_roots,
                &ws,
                "m-1",
                daemon_account,
                "sess-1",
                Some("turn-1"),
                req_id,
                &[],
                Some("allow_once"),
                false,
            );
            crate::conversation_parity::maybe_emit_turn_completed_from_settlement(
                &worker,
                &ctx,
                &dp,
                Some(&plaintext_rt.e2ee_gateway),
                &enc_roots,
                "m-1",
                daemon_account,
                &settlement,
            );
        };

        // 1. Fail-closed cases emit ZERO events: lw_* with local:other, local-host,
        //    missing/corrupt identity, corrupt/shared catalog; cloud with local:<me> or local-host.
        let data_valid = dir.path().join("data-valid");
        setup_plugins(&data_valid, "lw_ev_1");
        setup_plugins(&data_valid, "ws-cloud");
        fs::write(
            data_valid.join("local-identity.json"),
            r#"{"userId":"local:me"}"#,
        )
        .expect("write");
        fs::write(
            data_valid.join("workspace-catalog.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "identity": { "userId": "local:me" },
                "machine": { "machineId": "m-1" },
                "workspaces": [{ "workspaceId": "lw_ev_1", "role": "owner", "state": "active" }]
            }))
            .unwrap(),
        )
        .expect("write");

        emit_both(&data_valid, "lw_ev_1", "local:other", None, "r-other");
        emit_both(&data_valid, "lw_ev_1", "local-host", None, "r-lhost");
        emit_both(
            &data_valid,
            "ws-cloud",
            "local:me",
            Some("local:me"),
            "r-cloud-local",
        );
        emit_both(
            &data_valid,
            "ws-cloud",
            "local-host",
            Some("local-host"),
            "r-cloud-lhost",
        );

        let data_corrupt_cat = dir.path().join("data-corrupt-cat");
        setup_plugins(&data_corrupt_cat, "lw_ev_1");
        fs::write(
            data_corrupt_cat.join("local-identity.json"),
            r#"{"userId":"local:me"}"#,
        )
        .expect("write");
        fs::write(data_corrupt_cat.join("workspace-catalog.json"), "{bad").expect("write");
        emit_both(
            &data_corrupt_cat,
            "lw_ev_1",
            "local:me",
            None,
            "r-corrupt-cat",
        );

        let data_shared_cat = dir.path().join("data-shared-cat");
        setup_plugins(&data_shared_cat, "lw_ev_1");
        fs::write(
            data_shared_cat.join("local-identity.json"),
            r#"{"userId":"local:me"}"#,
        )
        .expect("write");
        fs::write(
            data_shared_cat.join("workspace-catalog.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "identity": { "userId": "local:me" },
                "workspaces": [{ "workspaceId": "lw_ev_1", "role": "member", "state": "active" }]
            }))
            .unwrap(),
        )
        .expect("write");
        emit_both(
            &data_shared_cat,
            "lw_ev_1",
            "local:me",
            None,
            "r-shared-cat",
        );

        let data_no_id = dir.path().join("data-no-id");
        setup_plugins(&data_no_id, "lw_ev_1");
        setup_plugins(&data_no_id, "local");
        emit_both(&data_no_id, "lw_ev_1", "local:me", None, "r-no-id");

        assert!(
            !log_file.exists(),
            "none of the fail-closed or cloud-with-local cases may emit events"
        );
        assert!(!worker.is_alive());

        // 2. lw_* + matching local:<me> (signed-out, signed-in, and missing catalog) DO emit both events.
        emit_both(&data_valid, "lw_ev_1", "local:me", None, "r-ok-out");
        emit_both(
            &data_valid,
            "lw_ev_1",
            "local:me",
            Some("cloud-owner-1"),
            "r-ok-in",
        );

        let data_no_cat = dir.path().join("data-no-cat");
        setup_plugins(&data_no_cat, "lw_ev_1");
        fs::write(
            data_no_cat.join("local-identity.json"),
            r#"{"userId":"local:me"}"#,
        )
        .expect("write");
        emit_both(&data_no_cat, "lw_ev_1", "local:me", None, "r-ok-nocat");

        // 3. Legacy "local" workspace stays compatible without local-identity.json.
        emit_both(&data_no_id, "local", "local-host", None, "r-legacy");

        let logged: Vec<Value> = fs::read_to_string(&log_file)
            .expect("valid lw_* and legacy local events must be emitted")
            .lines()
            .map(|l| serde_json::from_str(l).expect("parse event"))
            .collect();
        assert_eq!(logged.len(), 8, "expected 4 cases x 2 events each");
        worker.shutdown();
    }
}
