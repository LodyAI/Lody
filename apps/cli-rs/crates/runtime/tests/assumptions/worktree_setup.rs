//! Setup scripts of a session worktree, driven through the real runner, git and bash.

use super::*;
use lody_ports::{
    BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet, ControlPlanePort,
    LoroSessionDocMutation, MachineAccessCheck, MachineAccessDecision, ProfileId, StreamsSyncToken,
    UserId, WellKnownDiscoveryDocument,
};

const MACHINE: &str = "m-setup";
const WAIT: Duration = Duration::from_secs(20);

struct Fixture {
    temp: tempfile::TempDir,
    hub: Arc<LoroEngineHub>,
    ws: WorkspaceId,
    sid: String,
    legacy: bool,
}

impl Fixture {
    fn new(sid: &str, legacy: bool) -> Self {
        let temp = tempfile::tempdir().expect("tempdir");
        for dir in ["home", "data"] {
            std::fs::create_dir_all(temp.path().join(dir)).expect("dir");
        }
        init_git_repo_on_main(&temp.path().join("project"));
        let hub = LoroEngineHub::open_dir(
            temp.path().join("data/engine"),
            MachineId(MACHINE.to_string()),
        )
        .expect("hub");
        Self {
            temp,
            hub,
            ws: WorkspaceId("local".to_string()),
            sid: sid.to_string(),
            legacy,
        }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.temp.path().join(name)
    }

    fn seed(&self, project: Value, extra: Vec<(&str, Value)>) {
        seed_loro_session_and_config(&self.hub, &self.ws, MACHINE, &self.sid, project, extra);
        if self.legacy {
            self.hub
                .update_loro_session_meta_fields(
                    &self.ws,
                    &self.sid,
                    &BTreeMap::from([("historyBackend".to_string(), json!("loro"))]),
                )
                .expect("legacy history");
        }
    }

    /// A worktree session of a local project whose setup script the owner saved in Settings.
    fn seed_local(&self, script: &str, extra: Vec<(&str, Value)>) {
        let project = FlockProjectStore::local(Arc::clone(&self.hub))
            .register_project("project", &self.path("project"))
            .expect("register project");
        let id = project.project_id.0;
        let dir = self.path("data/local-project-setup").join(&id);
        std::fs::create_dir_all(&dir).expect("script dir");
        std::fs::write(
            dir.join("setup.json"),
            json!({ "scripts": { "bash": script } }).to_string(),
        )
        .expect("script file");
        self.seed(
            json!({ "kind": "local", "localProjectId": id, "useWorktree": true, "branch": "main" }),
            extra,
        );
    }

    fn start(
        &self,
        acp: &Arc<ScriptedWorkdirAcpState>,
        backend: Option<Arc<dyn BackendPort>>,
    ) -> DaemonRuntime {
        build_real_loro_runtime_with_backend(
            &self.hub,
            &self.path("data"),
            &self.path("home"),
            &self.path("repos"),
            MACHINE,
            Arc::clone(acp),
            Arc::new(RecordingTerminalSink::default()),
            backend,
        )
    }

    fn send(&self, runtime: &DaemonRuntime, turn_id: &str) {
        if self.legacy {
            self.hub
                .mutate_loro_session_doc(
                    &self.ws,
                    &self.sid,
                    false,
                    &LoroSessionDocMutation::AppendUserTurn {
                        turn_id: turn_id.to_string(),
                        user_id: "user-local".to_string(),
                        author: None,
                        status: "pending".to_string(),
                        text: "hello".to_string(),
                        items: None,
                        input_config: json!({
                            "prompt": "hello",
                            "cliType": "custom",
                            "agentType": "ok",
                            "agentConfigId": "cfg-codex",
                        }),
                        timestamp: "2026-12-12T10:00:00.000Z".to_string(),
                    },
                )
                .expect("append turn");
            self.hub
                .update_loro_session_meta_fields(
                    &self.ws,
                    &self.sid,
                    &BTreeMap::from([("latestUserMsgId".to_string(), json!(turn_id))]),
                )
                .expect("latest turn");
        } else {
            self.hub
                .roost_upsert_raw_entry(
                    &self.ws,
                    &self.sid,
                    &json!({
                        "id": turn_id,
                        "role": "user",
                        "status": "pending",
                        "items": [{ "type": "text", "text": "hello" }],
                    }),
                )
                .expect("append turn");
        }
        runtime.notify_data_plane_room_changed(
            &self.ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{}", self.sid),
            },
        );
    }

    /// An encrypted workspace runs a synced turn only when a device in its ledger signed it.
    fn send_signed(&self, runtime: &DaemonRuntime, turn_id: &str, genesis: [u8; 32]) {
        use loro_e2ee_core::{ProtocolProfile, pq_sig::derive_device_p384_key};
        use sha2::{Digest, Sha256};

        let (device_id, ledger_head) = ([0x11u8; 32], [0x33u8; 32]);
        let membership_id = hex::encode([0x22u8; 16]);
        let key = derive_device_p384_key(&[0x55u8; 32], &ProtocolProfile::lody_v1());
        let trust = Arc::new(lody_runtime::InMemoryE2eeWorkspaceTrust::new());
        trust.set_workspace_trust(lody_runtime::E2eeWorkspaceTrustState {
            workspace_id: self.ws.clone(),
            genesis,
            owner_membership_id: membership_id.clone(),
            generation: hex::encode([0x66u8; 32]),
            protocol_profile: ProtocolProfile::lody_v1(),
        });
        trust.set_local_machine_device_id(self.ws.clone(), device_id);
        trust.insert_ledger_head(self.ws.clone(), 1, ledger_head);
        trust.upsert_device(
            self.ws.clone(),
            lody_runtime::E2eeLedgerDeviceRecord {
                device_id,
                membership_id,
                user_id: UserId("user-local".to_string()),
                is_owner: true,
                is_recovery: false,
                revoked: false,
                signing_public_key: key.public_key().to_vec(),
            },
        );
        runtime.e2ee_gateway().set_trust_port(trust);

        let input_config = json!({ "prompt": "hello" });
        let content =
            lody_core::turn_execution_content(&input_config, None, None).expect("content");
        let signature = lody_core::ExecutionIntentSubject {
            kind: lody_core::IntentKind::MemberMessage,
            genesis,
            workspace_id: self.ws.0.clone(),
            target_machine_id: MACHINE.to_string(),
            scope: self.sid.clone(),
            message_id: turn_id.to_string(),
            content_digest: Sha256::digest(content.as_bytes()).into(),
            ledger_position: 1,
            ledger_head,
        }
        .sign_with_p384_scalar(key.private_scalar())
        .expect("sign");
        let intent = lody_core::ExecutionIntentV2::new(
            lody_core::IntentKind::MemberMessage,
            device_id,
            1,
            ledger_head,
            signature,
        )
        .encode_base64url()
        .expect("encode");
        self.hub
            .roost_upsert_raw_entry(
                &self.ws,
                &self.sid,
                &json!({
                    "id": turn_id,
                    "role": "user",
                    "userId": "user-local",
                    "status": "pending",
                    "items": [{ "type": "text", "text": "hello" }],
                    "inputConfig": input_config,
                    "e2eeIntent": intent,
                }),
            )
            .expect("append signed turn");
        runtime.notify_data_plane_room_changed(
            &self.ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{}", self.sid),
            },
        );
    }

    fn entries(&self) -> Vec<Value> {
        if self.legacy {
            self.hub
                .read_loro_session_history_entries(&self.ws, &self.sid)
        } else {
            self.hub.roost_read_raw_entries(&self.ws, &self.sid)
        }
        .unwrap_or_default()
    }

    async fn settled(&self, turn_id: &str) -> String {
        tokio::time::timeout(WAIT, async {
            loop {
                let handled = self
                    .hub
                    .read_session_meta_entry(&self.ws, &self.sid)
                    .ok()
                    .flatten()
                    .is_some_and(|meta| {
                        meta.last_handled_user_msg_id.as_deref() == Some(turn_id)
                            && meta.processing_user_msg_id.is_none()
                    });
                if handled
                    && let Some(entry) = self.entries().iter().find(|e| e["id"] == turn_id)
                    && let Some(status @ ("handled" | "failed" | "canceled")) =
                        entry["status"].as_str()
                {
                    return status.to_string();
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{turn_id} did not settle; entries={:?}", self.entries()))
    }

    fn scripts(&self) -> Vec<Value> {
        self.entries()
            .into_iter()
            .filter(|e| e["items"][0]["type"] == "worktree_script")
            .collect()
    }

    fn notice(&self, name: &str) -> Value {
        self.entries()
            .into_iter()
            .find(|e| e["items"][0]["name"] == name)
            .unwrap_or_else(|| panic!("no {name} notice in {:?}", self.entries()))
    }

    fn fifo(&self, name: &str) -> PathBuf {
        let path = self.path(name);
        assert!(
            Command::new("mkfifo")
                .arg(&path)
                .status()
                .expect("mkfifo")
                .success()
        );
        path
    }

    fn log_lines(&self) -> usize {
        std::fs::read_to_string(self.path("setup.log"))
            .map(|log| log.lines().count())
            .unwrap_or(0)
    }
}

/// What a script writes to a FIFO, once it does.
async fn read_fifo(path: PathBuf) -> String {
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || tx.send(std::fs::read_to_string(path)));
    tokio::time::timeout(WAIT, rx)
        .await
        .expect("the setup script never reached its signal")
        .expect("reader")
        .expect("fifo")
}

fn launches(acp: &ScriptedWorkdirAcpState) -> usize {
    acp.spawn_cwds.lock().expect("cwds").len()
}

async fn setup_runs_once_before_the_first_agent(legacy: bool) {
    let fx = Fixture::new("sess-setup-once", legacy);
    let started = fx.fifo("started");
    let release = fx.fifo("release");
    fx.seed_local(
        &format!(
            "echo $LODY_WORKTREE_SCRIPT_PHASE:$LODY_WORKTREE_BRANCH\n\
             echo ran >> {log}\n\
             echo go > {started}\n\
             cat {release}",
            log = fx.path("setup.log").display(),
            started = started.display(),
            release = release.display(),
        ),
        Vec::new(),
    );
    let acp = Arc::new(ScriptedWorkdirAcpState::default());
    let runtime = fx.start(&acp, None);
    fx.send(&runtime, "turn-1");

    read_fifo(started).await;
    assert_eq!(launches(&acp), 0, "no Agent starts while setup runs");
    std::fs::write(&release, "released\n").expect("release");
    assert_eq!(fx.settled("turn-1").await, "handled");
    assert_eq!(launches(&acp), 1);

    let scripts = fx.scripts();
    assert_eq!(scripts.len(), 1);
    let entry = &scripts[0];
    assert_eq!(entry["role"], "system");
    assert_eq!(entry["finished"], true);
    let item = &entry["items"][0];
    assert_eq!(item["phase"], "setup");
    assert_eq!(item["status"], "completed");
    let steps = item["steps"].as_array().expect("steps");
    assert_eq!(steps.len(), 4);
    assert_eq!(
        steps[0]["output"].as_str().map(str::trim),
        Some(format!("setup:session/{}", fx.sid).as_str())
    );
    assert_eq!(steps[3]["output"].as_str().map(str::trim), Some("released"));
    assert_eq!(steps[3]["exitStatus"]["exitCode"], 0);
    if legacy {
        let ids: Vec<_> = fx.entries().iter().map(|e| e["id"].clone()).collect();
        assert_eq!(ids[0], entry["id"], "the card precedes the user's turn");
        assert_eq!(ids[1], "turn-1");
    }

    // The same worktree after a daemon restart is not set up again.
    runtime.shutdown().await;
    let acp = Arc::new(ScriptedWorkdirAcpState::default());
    let runtime = fx.start(&acp, None);
    fx.send(&runtime, "turn-2");
    assert_eq!(fx.settled("turn-2").await, "handled");
    assert_eq!(launches(&acp), 1);
    assert_eq!(fx.log_lines(), 1);
    assert_eq!(fx.scripts().len(), 1);
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn setup_runs_once_before_the_first_agent_in_a_roost_session() {
    setup_runs_once_before_the_first_agent(false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn setup_runs_once_before_the_first_agent_in_a_legacy_session() {
    setup_runs_once_before_the_first_agent(true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_setup_starts_no_agent_and_the_next_message_runs_it_again() {
    for legacy in [false, true] {
        let fx = Fixture::new("sess-setup-fails", legacy);
        fx.seed_local(
            &format!(
                "echo ran >> {}\necho missing lockfile >&2; (exit 3)\necho never",
                fx.path("setup.log").display()
            ),
            Vec::new(),
        );
        let acp = Arc::new(ScriptedWorkdirAcpState::default());
        let runtime = fx.start(&acp, None);
        fx.send(&runtime, "turn-1");
        assert_eq!(fx.settled("turn-1").await, "failed");
        assert_eq!(launches(&acp), 0);
        let notice = fx.notice("chat_failed").to_string();
        assert!(
            notice.contains(
                "Running the worktree setup script failed: Worktree setup failed at command"
            ) && notice.contains("with exit code 3")
                && notice.contains("missing lockfile")
                && notice.contains("turn_pre_prompt_failed"),
            "{notice}"
        );
        let item = fx.scripts()[0]["items"][0].clone();
        assert_eq!(item["status"], "failed");
        assert_eq!(item["steps"].as_array().map(Vec::len), Some(2));

        fx.send(&runtime, "turn-2");
        assert_eq!(fx.settled("turn-2").await, "failed");
        assert_eq!(fx.log_lines(), 2);
        assert_eq!(launches(&acp), 0);
        runtime.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_resumed_conversation_continues_after_failed_setup_with_a_warning() {
    let fx = Fixture::new("sess-setup-resume", false);
    fx.seed_local(
        "exit_with_missing_tool",
        vec![("acpSessionId", json!("acp-old"))],
    );
    let acp = Arc::new(ScriptedWorkdirAcpState::default());
    let runtime = fx.start(&acp, None);
    fx.send(&runtime, "turn-1");
    assert_eq!(fx.settled("turn-1").await, "handled");
    assert_eq!(launches(&acp), 1);
    assert_eq!(
        fx.notice("agent_warning")["items"][0]["meta"]["source"],
        "sessionWorkspaceResumeDegraded"
    );
    runtime.shutdown().await;
}

#[cfg(target_os = "linux")]
fn is_running(pid: &str) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/stat"))
        .is_ok_and(|stat| !stat.rsplit(')').next().unwrap_or("").starts_with(" Z"))
}

#[cfg(target_os = "linux")]
async fn start_blocked_setup(
    fx: &Fixture,
    acp: &Arc<ScriptedWorkdirAcpState>,
) -> (DaemonRuntime, Vec<String>) {
    let started = fx.fifo("started");
    fx.seed_local(
        &format!(
            "sleep 1000 & child=$!\necho $$ $child > {}\nwait",
            started.display()
        ),
        Vec::new(),
    );
    let runtime = fx.start(acp, None);
    fx.send(&runtime, "turn-1");
    let pids: Vec<String> = read_fifo(started)
        .await
        .split_whitespace()
        .map(str::to_owned)
        .collect();
    assert_eq!(pids.len(), 2);
    (runtime, pids)
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stopping_the_session_ends_the_script_and_its_child() {
    let fx = Fixture::new("sess-setup-stop", false);
    let acp = Arc::new(ScriptedWorkdirAcpState::default());
    let (runtime, pids) = start_blocked_setup(&fx, &acp).await;
    assert!(pids.iter().all(|pid| is_running(pid)));
    runtime
        .execute_async(
            &VerifiedPrincipal::LocalHost {
                caller_pid: Some(1),
                account_id: None,
            },
            AppCommand::CancelSession {
                workspace_id: fx.ws.clone(),
                session_id: SessionId(fx.sid.clone()),
                turn_id: None,
                subagent_task_id: None,
                cancel_id: None,
                pause_inbox: false,
            },
        )
        .await
        .expect("stop");
    assert_eq!(fx.settled("turn-1").await, "canceled");
    assert!(pids.iter().all(|pid| !is_running(pid)), "{pids:?}");
    assert_eq!(launches(&acp), 0);
    assert_eq!(fx.scripts()[0]["items"][0]["status"], "failed");
    runtime.shutdown().await;
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_shutdown_ends_the_script_and_its_child() {
    let fx = Fixture::new("sess-setup-shutdown", false);
    let acp = Arc::new(ScriptedWorkdirAcpState::default());
    let (runtime, pids) = start_blocked_setup(&fx, &acp).await;
    runtime.shutdown().await;
    assert!(pids.iter().all(|pid| !is_running(pid)), "{pids:?}");
    assert_eq!(launches(&acp), 0);
}

struct SharedScriptBackend {
    profile: BackendProfile,
    script: String,
}

impl BackendPort for SharedScriptBackend {
    fn profile(&self) -> &BackendProfile {
        &self.profile
    }
    fn control_plane(&self) -> &dyn ControlPlanePort {
        self
    }
    fn authorize_github_checkout(
        &self,
        _: &WorkspaceId,
        _: &UserId,
        _: &str,
    ) -> PortResult<Option<lody_ports::backend::GithubReadCredential>> {
        Ok(None)
    }
    fn github_worktree_script(
        &self,
        _: &WorkspaceId,
        _: &UserId,
        repo: &str,
        phase: &str,
    ) -> PortResult<Option<Value>> {
        assert_eq!((repo, phase), ("acme/app", "setup"));
        Ok(Some(json!({ "scripts": { "bash": self.script } })))
    }
}

impl ControlPlanePort for SharedScriptBackend {
    fn verify_machine_access(&self, _: &MachineAccessCheck) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }
    fn register_machine(&self, _: &WorkspaceId, _: &MachineId) -> PortResult<()> {
        Ok(())
    }
    fn mint_streams_sync_token(&self, _: &WorkspaceId) -> PortResult<StreamsSyncToken> {
        Err(PortError::new(PortErrorKind::Unavailable, "no streams"))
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

async fn run_shared_script(encrypted: bool) -> Fixture {
    let fx = Fixture::new("sess-setup-shared", false);
    // The repository and the session's branch are already here, so the checkout needs no network.
    let cache = fx.path("repos/github---acme---app");
    std::fs::create_dir_all(&cache).expect("cache");
    run_git(
        &cache,
        &[
            "clone",
            "--bare",
            &fx.path("project").to_string_lossy(),
            "bare.git",
        ],
    );
    let bare = cache.join("bare.git");
    let origin = "https://github.com/acme/app.git";
    run_git(&bare, &["config", "remote.origin.url", origin]);
    run_git(&bare, &["branch", "saved", "main"]);
    if encrypted {
        fx.hub
            .configure_workspace_e2ee(&fx.ws, [7; 32], [9; 32], &[])
            .expect("encrypted workspace");
    }
    fx.seed(
        json!({ "kind": "github", "repoFullName": "acme/app", "branch": "main", "useWorktree": true }),
        vec![("branchName", json!("saved"))],
    );
    if encrypted {
        // There an Agent comes from this machine's private store, never from the shared rows.
        let saved = fx
            .hub
            .control_machine_agents(
                &fx.ws,
                json!({
                    "action": "save",
                    "expectedRevision": Value::Null,
                    "operationId": "11111111-1111-4111-8111-111111111111",
                    "config": {
                        "id": "cfg-codex",
                        "machineId": MACHINE,
                        "name": "Codex Test",
                        "cliType": "custom",
                        "agentType": "ok",
                        "customAcp": { "command": "/bin/sh", "args": [] },
                        "env": {},
                    },
                }),
            )
            .expect("save agent");
        assert_eq!(saved["ok"], true, "{saved}");
    }
    let backend = SharedScriptBackend {
        profile: BackendProfile {
            profile_id: ProfileId("shared-script".to_string()),
            server_origin: "https://mock.invalid".to_string(),
            discovery: WellKnownDiscoveryDocument {
                schema_version: 1,
                instance_id: "shared-script".to_string(),
                control_api_url: "https://mock.invalid".to_string(),
                auth_issuer_url: "https://mock.invalid".to_string(),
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
        script: format!("echo ran >> {}", fx.path("setup.log").display()),
    };
    let acp = Arc::new(ScriptedWorkdirAcpState::default());
    let runtime = fx.start(&acp, Some(Arc::new(backend)));
    if encrypted {
        fx.send_signed(&runtime, "turn-1", [7; 32]);
    } else {
        fx.send(&runtime, "turn-1");
    }
    assert_eq!(fx.settled("turn-1").await, "handled", "{:?}", fx.entries());
    assert_eq!(launches(&acp), 1);
    runtime.shutdown().await;
    fx
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_shared_repository_script_runs_in_an_ordinary_workspace() {
    let fx = run_shared_script(false).await;
    assert_eq!(fx.log_lines(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unapproved_shared_script_does_not_run_in_an_encrypted_workspace() {
    let fx = run_shared_script(true).await;
    assert_eq!(fx.log_lines(), 0);
    assert!(fx.scripts().is_empty());
    let meta = fx.notice("agent_warning")["items"][0]["meta"].clone();
    assert_eq!(meta["source"], "executionNeedsApproval");
    assert!(
        meta["message"]
            .as_str()
            .is_some_and(|text| text.contains("acme/app") && text.contains("approve")),
        "{meta}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn recreating_worktree_adopts_ts_reclaimed_files_and_protects_them_from_setup() {
    use sha2::{Digest, Sha256};

    let fx = Fixture::new("s-ts-adopt", true);
    let script = format!(
        "echo ran >> {}\nprintf 'example' > .env",
        fx.path("setup.log").display()
    );
    fx.seed_local(&script, Vec::new());

    // Place set-aside files under TS's `repos/local---<hash>/reclaimed/<sid>`.
    let canonical = std::fs::canonicalize(fx.path("project")).expect("canonical project");
    let raw = canonical.to_string_lossy();
    let trimmed = raw.trim_end_matches('/');
    let short = &hex::encode(Sha256::digest(trimmed.as_bytes()))[..12];
    let ts_repo = fx.path("repos").join(format!("local---{short}"));
    let ts_held = ts_repo.join("reclaimed").join(&fx.sid);
    std::fs::create_dir_all(&ts_held).expect("mkdir ts_held");
    std::fs::write(ts_held.join(".env"), "from-ts").expect("write ts .env");
    let ts_marker = ts_repo.join("artifact-cleaned").join(&fx.sid);
    std::fs::create_dir_all(ts_marker.parent().expect("parent")).expect("mkdir ts marker");
    std::fs::write(&ts_marker, "1\n").expect("write ts marker");

    let acp = Arc::new(ScriptedWorkdirAcpState::default());
    let runtime = fx.start(&acp, None);
    fx.send(&runtime, "turn-1");
    assert_eq!(fx.settled("turn-1").await, "handled", "{:?}", fx.entries());
    runtime.shutdown().await;

    let project_id = fx
        .hub
        .read_session_meta_fields_map(&fx.ws, &fx.sid)
        .expect("meta")
        .expect("exists")["project"]["localProjectId"]
        .as_str()
        .expect("project id")
        .to_string();
    let wt = fx
        .path("repos")
        .join(&project_id)
        .join("worktrees")
        .join(&fx.sid);
    assert_eq!(
        std::fs::read_to_string(wt.join(".env")).expect("env"),
        "from-ts"
    );
    assert!(
        !ts_held.exists(),
        "TS held folder must be moved into Rust's folder"
    );
    assert!(
        !ts_marker.exists(),
        "TS artifact marker must be adopted and cleared"
    );
    assert_eq!(fx.log_lines(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resumed_session_reruns_setup_on_artifact_marker_and_keeps_local_files() {
    let fx = Fixture::new("s-rerun-resumed", true);
    let script = format!(
        "echo ran >> {}\nprintf 'example' > .env",
        fx.path("setup.log").display()
    );
    fx.seed_local(&script, Vec::new());

    let acp = Arc::new(ScriptedWorkdirAcpState::default());
    let runtime = fx.start(&acp, None);
    fx.send(&runtime, "turn-1");
    assert_eq!(fx.settled("turn-1").await, "handled", "{:?}", fx.entries());
    assert_eq!(fx.log_lines(), 1);

    let project_id = fx
        .hub
        .read_session_meta_fields_map(&fx.ws, &fx.sid)
        .expect("meta")
        .expect("exists")["project"]["localProjectId"]
        .as_str()
        .expect("project id")
        .to_string();
    let wt = fx
        .path("repos")
        .join(&project_id)
        .join("worktrees")
        .join(&fx.sid);
    if wt.join(".git").is_dir() {
        std::fs::write(wt.join(".git/info/exclude"), ".env\n").expect("write exclude");
    } else {
        let common = std::fs::read_to_string(wt.join(".git")).expect("gitfile");
        let gitdir = common
            .trim()
            .strip_prefix("gitdir: ")
            .expect("gitdir prefix");
        let common_dir = Path::new(gitdir).join("../..");
        let exclude = common_dir.join("info/exclude");
        std::fs::create_dir_all(exclude.parent().expect("parent")).expect("info dir");
        std::fs::write(exclude, ".env\n").expect("write exclude");
    }
    std::fs::write(wt.join(".env"), "mine").expect("write user env");

    let marker = fx
        .path("repos")
        .join(&project_id)
        .join("artifact-cleaned")
        .join(&fx.sid);
    std::fs::create_dir_all(marker.parent().expect("parent")).expect("mkdir marker");
    std::fs::write(&marker, "1\n").expect("write marker");

    fx.send(&runtime, "turn-2");
    assert_eq!(fx.settled("turn-2").await, "handled", "{:?}", fx.entries());
    runtime.shutdown().await;

    assert_eq!(
        fx.log_lines(),
        2,
        "resumed session must rerun setup after artifact cleanup"
    );
    assert_eq!(
        std::fs::read_to_string(wt.join(".env")).expect("env"),
        "mine"
    );
    assert!(
        !marker.exists(),
        "artifact marker must be cleared after success"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn child_session_reruns_setup_on_parent_worktree_artifact_marker_and_coalesces_concurrent_reruns()
 {
    let fx = Fixture::new("s-parent-rerun", true);
    let log = fx.path("setup.log");
    let script = format!("echo ran >> {}", log.display());
    fx.seed_local(&script, Vec::new());

    let acp = Arc::new(ScriptedWorkdirAcpState::default());
    let runtime = fx.start(&acp, None);
    fx.send(&runtime, "turn-parent-1");
    assert_eq!(
        fx.settled("turn-parent-1").await,
        "handled",
        "{:?}",
        fx.entries()
    );
    assert_eq!(fx.log_lines(), 1);

    let project_id = fx
        .hub
        .read_session_meta_fields_map(&fx.ws, &fx.sid)
        .expect("meta")
        .expect("exists")["project"]["localProjectId"]
        .as_str()
        .expect("project id")
        .to_string();
    let wt = fx
        .path("repos")
        .join(&project_id)
        .join("worktrees")
        .join(&fx.sid);
    let marker = fx
        .path("repos")
        .join(&project_id)
        .join("artifact-cleaned")
        .join(&fx.sid);
    std::fs::create_dir_all(marker.parent().expect("parent")).expect("mkdir marker");
    std::fs::write(&marker, "1\n").expect("write marker");

    // Seed two child tabs sharing the parent's worktree and dispatch both simultaneously.
    let child_a = "s-child-a";
    let child_b = "s-child-b";
    for child in [child_a, child_b] {
        seed_loro_session_and_config(
            &fx.hub,
            &fx.ws,
            MACHINE,
            child,
            json!({ "kind": "local", "localProjectId": project_id, "useWorktree": true, "branch": "main" }),
            vec![("parentSessionId", json!(fx.sid))],
        );
        fx.hub
            .update_loro_session_meta_fields(
                &fx.ws,
                child,
                &BTreeMap::from([("historyBackend".to_string(), json!("loro"))]),
            )
            .expect("legacy child");
    }
    for (child, tid) in [(child_a, "turn-child-a"), (child_b, "turn-child-b")] {
        fx.hub
            .mutate_loro_session_doc(
                &fx.ws,
                child,
                false,
                &LoroSessionDocMutation::AppendUserTurn {
                    turn_id: tid.to_string(),
                    user_id: "u-test".to_string(),
                    author: None,
                    status: "pending".to_string(),
                    text: "hello".to_string(),
                    items: None,
                    input_config: json!({
                        "prompt": "hello",
                        "cliType": "custom",
                        "agentType": "ok",
                        "agentConfigId": "cfg-codex",
                    }),
                    timestamp: "2026-12-12T10:00:00.000Z".to_string(),
                },
            )
            .expect("append child turn");
        runtime.notify_data_plane_room_changed(
            &fx.ws,
            &DataPlaneRoom::Doc {
                doc_id: format!("session-{child}"),
            },
        );
    }

    for (child, tid) in [(child_a, "turn-child-a"), (child_b, "turn-child-b")] {
        tokio::time::timeout(WAIT, async {
            loop {
                if let Ok(Some(entry)) = fx.hub.read_loro_session_history_entry(&fx.ws, child, tid)
                    && entry.get("status").and_then(Value::as_str) == Some("handled")
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {child}/{tid}"));
    }
    runtime.shutdown().await;

    assert!(wt.is_dir());
    assert!(!marker.exists(), "artifact marker must be cleared");
    assert_eq!(
        fx.log_lines(),
        2,
        "concurrent child reruns on the same worktree must execute setup only once"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn create_session_branch_preflight_rejects_invalid_branches_without_orphan_session() {
    let fx = Fixture::new("s-preflight-unused", false);
    let project = FlockProjectStore::local(Arc::clone(&fx.hub))
        .register_project("project", &fx.path("project"))
        .expect("register project");
    let acp = Arc::new(ScriptedWorkdirAcpState::default());
    let runtime = fx.start(&acp, None);
    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: None,
    };

    let make_cmd =
        |sid: &str, base: Option<&str>, new_br: Option<&str>| AppCommand::CreateSession {
            workspace_id: fx.ws.clone(),
            session_id: SessionId(sid.to_string()),
            turn_id: TurnId(format!("t-{sid}")),
            local_project_id: Some(project.project_id.clone()),
            base_branch: base.map(str::to_owned),
            new_branch: new_br.map(str::to_owned),
            use_worktree: true,
            adapter_id: "ok".to_string(),
            custom_acp: None,
            mcp_server_ids: vec![],
            prompt: "hello".to_string(),
            title: None,
            mode_id: None,
            model_id: None,
        };

    let missing = runtime
        .execute_async(&caller, make_cmd("s-missing", Some("nope"), None))
        .await
        .unwrap_err();
    assert_eq!(missing.kind, PortErrorKind::NotFound);
    assert!(missing.message().starts_with("BRANCH_NOT_FOUND:"));
    assert!(
        fx.hub
            .read_session_meta_entry(&fx.ws, "s-missing")
            .unwrap()
            .is_none(),
        "failed branch preflight must not persist an orphan session"
    );

    for (sid, colliding) in [("s-dup", "main"), ("s-ns", "main/sub")] {
        let err = runtime
            .execute_async(&caller, make_cmd(sid, Some("main"), Some(colliding)))
            .await
            .unwrap_err();
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert!(err.message().starts_with("BRANCH_ALREADY_EXISTS:"));
        assert!(
            fx.hub
                .read_session_meta_entry(&fx.ws, sid)
                .unwrap()
                .is_none(),
            "failed --new-branch preflight must not persist an orphan session"
        );
    }

    runtime.shutdown().await;
}
