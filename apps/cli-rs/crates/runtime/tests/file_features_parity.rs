use crate::support::InMemoryProjects;
use crate::support::UnresolvedArtifacts;
mod support;

use crate::support::NoopControlPlane;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_app::{
    ApplicationService, BackendProfile, EntitlementStatus, LocalE2eeControlPort, MachineId,
    PortError, PortResult, ProfileId, SessionId, UserId, VerifiedPrincipal, WorkspaceId,
};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    BackendNetworkPolicy, BackendPort, CapabilitySet, ControlPlanePort, DataPlaneSyncPort,
    EntitlementPort, ManagedArtifactSource, PlatformCapability, ProjectStorePort,
    SequentialIdGenerator, VirtualClock, WellKnownDiscoveryDocument, WorktreePort,
};
use lody_runtime::e2ee_gateway::{DaemonE2eeBusinessRpcExecutor, E2eeBusinessRpcExecutor};
use lody_runtime::{DaemonDependencies, DaemonRuntime};
use lody_worktree::GitWorktreeManager;
use loro_repo_types::RoomKey;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tempfile::TempDir;

struct ToggleEntitlement {
    allow_large_download: Arc<AtomicBool>,
}

impl EntitlementPort for ToggleEntitlement {
    fn workspace_entitlement(&self, _: &WorkspaceId) -> PortResult<EntitlementStatus> {
        Ok(EntitlementStatus::Active)
    }

    fn allows_large_file_download(&self, _: &WorkspaceId) -> PortResult<bool> {
        Ok(self.allow_large_download.load(Ordering::SeqCst))
    }
}

struct ToggleBackend {
    profile: BackendProfile,
    control: NoopControlPlane,
    entitlement: ToggleEntitlement,
}

impl BackendPort for ToggleBackend {
    fn profile(&self) -> &BackendProfile {
        &self.profile
    }
    fn control_plane(&self) -> &dyn ControlPlanePort {
        &self.control
    }
    fn entitlement(&self) -> Option<&dyn EntitlementPort> {
        Some(&self.entitlement)
    }
}

struct ToggleE2eeControl {
    encrypted: Arc<AtomicBool>,
}

impl LocalE2eeControlPort for ToggleE2eeControl {
    fn handle_local_e2ee_pairing(&self, _: Value) -> PortResult<Value> {
        Err(PortError::capability_unavailable("unused"))
    }
    fn handle_local_e2ee_reset_identity(&self, _: Value) -> PortResult<Value> {
        Err(PortError::capability_unavailable("unused"))
    }
    fn pair_remote_machine_offer(&self, _: &str, _: bool) -> PortResult<Value> {
        Err(PortError::capability_unavailable("unused"))
    }
    fn is_workspace_encrypted(&self, _: &str) -> bool {
        self.encrypted.load(Ordering::SeqCst)
    }
}

struct Harness {
    _tmp: TempDir,
    runtime: DaemonRuntime,
    ws: WorkspaceId,
    sid: SessionId,
    machine_id: MachineId,
    repo_root: PathBuf,
    outside_dir: PathBuf,
    paid_plan: Arc<AtomicBool>,
    workspace_encrypted: Arc<AtomicBool>,
    hub: Arc<LoroEngineHub>,
}

impl Harness {
    fn new(with_backend: bool) -> Self {
        let tmp = TempDir::new().unwrap();
        let data_dir = tmp.path().join("data");
        let repo_root = tmp.path().join("repo");
        let outside_dir = tmp.path().join("outside");
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(&repo_root).unwrap();
        fs::create_dir_all(&outside_dir).unwrap();

        let ws = WorkspaceId("ws_files".to_string());
        let sid = SessionId("sess_files".to_string());
        let machine_id = MachineId("mach_files".to_string());

        let hub = LoroEngineHub::open_dir(&data_dir, machine_id.clone()).unwrap();
        let projects = Arc::new(InMemoryProjects(parking_lot::Mutex::new(BTreeMap::new())));
        let project = projects.register_project("repo", &repo_root).unwrap();
        let worktree: Arc<dyn WorktreePort> =
            Arc::new(GitWorktreeManager::new(tmp.path().join("worktrees")));

        let paid_plan = Arc::new(AtomicBool::new(true));
        let workspace_encrypted = Arc::new(AtomicBool::new(false));
        let backend: Option<Arc<dyn BackendPort>> = with_backend.then(|| {
            Arc::new(ToggleBackend {
                profile: BackendProfile {
                    profile_id: ProfileId("test".into()),
                    server_origin: "https://example.invalid".into(),
                    discovery: WellKnownDiscoveryDocument {
                        schema_version: 1,
                        instance_id: "test".into(),
                        control_api_url: "https://example.invalid".into(),
                        auth_issuer_url: "https://example.invalid".into(),
                        site_origin: None,
                        auth_methods: vec![],
                        streams_sync_url: None,
                        blob_service_url: None,
                        artifact_mirror_url: None,
                        preview_tunnel_url: None,
                        iroh_relays: None,
                        capabilities: CapabilitySet::new([PlatformCapability::Billing]),
                    },
                    network: BackendNetworkPolicy::default(),
                },
                control: NoopControlPlane,
                entitlement: ToggleEntitlement {
                    allow_large_download: Arc::clone(&paid_plan),
                },
            }) as Arc<dyn BackendPort>
        });

        let deps = DaemonDependencies {
            default_cwd: tmp.path().to_path_buf(),
            engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
            projects,
            worktree,
            artifacts: Arc::new(UnresolvedArtifacts(ManagedArtifactSource::Disabled)),
            backend,
            clock: Arc::new(VirtualClock::new(1_700_000_000_000)),
            ids: Arc::new(SequentialIdGenerator::new(1)),
            ..crate::support::noop_deps(machine_id.clone())
        };
        let runtime = DaemonRuntime::new(deps)
            .with_data_plane(Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>)
            .with_local_e2ee_control(Arc::new(ToggleE2eeControl {
                encrypted: Arc::clone(&workspace_encrypted),
            }));

        let meta_fields: BTreeMap<String, Value> = BTreeMap::from([
            ("machineId".to_string(), json!(machine_id.0)),
            ("isArchived".to_string(), json!(false)),
            ("isDeleted".to_string(), json!(false)),
            (
                "project".to_string(),
                json!({
                    "kind": "local",
                    "localProjectId": project.project_id.0,
                    "useWorktree": false,
                }),
            ),
        ]);
        hub.create_loro_session_meta(&ws, &sid.0, &meta_fields)
            .unwrap();

        Self {
            _tmp: tmp,
            runtime,
            ws,
            sid,
            machine_id,
            repo_root,
            outside_dir,
            paid_plan,
            workspace_encrypted,
            hub,
        }
    }

    fn local_caller(&self) -> VerifiedPrincipal {
        VerifiedPrincipal::LocalHost {
            caller_pid: Some(1234),
            account_id: Some(UserId("usr_owner".to_string())),
        }
    }

    fn remote_member(&self) -> VerifiedPrincipal {
        VerifiedPrincipal::ConnectedMember {
            profile_id: ProfileId("prof_1".to_string()),
            user_id: UserId("usr_owner".to_string()),
        }
    }

    fn encrypted_member(&self) -> VerifiedPrincipal {
        VerifiedPrincipal::EncryptedMember {
            profile_id: ProfileId("prof_1".to_string()),
            account_id: UserId("usr_owner".to_string()),
            execution_user_id: UserId("usr_owner".to_string()),
            device_pubkey_hex: "00".repeat(32),
        }
    }

    fn call(&self, caller: &VerifiedPrincipal, method: &str, params: Value) -> Value {
        self.runtime
            .code_collab_extended_rpc(caller, &self.ws, None, method, &params)
            .expect("rpc ok")
    }
}

fn attachment_json(machine_id: &str, path: &Path, file_name: &str, size_bytes: usize) -> Value {
    json!({
        "type": "local_attachment",
        "machineId": machine_id,
        "path": path.to_string_lossy(),
        "kind": "file",
        "fileName": file_name,
        "mimeType": "application/octet-stream",
        "sizeBytes": size_bytes,
    })
}

fn git_in(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Test")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .output()
        .expect("git");
    assert!(
        out.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

#[test]
fn local_attachment_download_chunks_and_enforces_machine_size_and_revision() {
    let h = Harness::new(true);
    let outside_file = h.outside_dir.join("report.bin");
    let payload: Vec<u8> = (0..(512 * 1024 + 137)).map(|i| (i % 251) as u8).collect();
    fs::write(&outside_file, &payload).unwrap();

    // Only LocalHost can download an owner-local attachment outside the workspace root.
    let local = h.local_caller();
    let att = attachment_json(&h.machine_id.0, &outside_file, "report.bin", payload.len());
    let first = h.call(
        &local,
        "file/download-chunk",
        json!({
            "sessionId": h.sid.0,
            "path": "report.bin",
            "attachment": att,
            "offset": 0,
        }),
    );
    assert_eq!(first["status"], "ok", "{first}");
    assert_eq!(first["path"], "report.bin");
    assert_eq!(first["sizeBytes"], payload.len());
    let rev = first["revision"].as_str().unwrap().to_string();
    let mut collected = STANDARD.decode(first["data"].as_str().unwrap()).unwrap();
    let next_offset = collected.len();

    let second = h.call(
        &local,
        "file/download-chunk",
        json!({
            "sessionId": h.sid.0,
            "path": "report.bin",
            "attachment": att,
            "offset": next_offset,
            "revision": rev,
        }),
    );
    assert_eq!(second["status"], "ok", "{second}");
    collected.extend(STANDARD.decode(second["data"].as_str().unwrap()).unwrap());
    assert_eq!(collected, payload);

    // ConnectedMember (plaintext remote over Streams) follows stable Option B:
    // non-sensitive ordinary files outside the workspace ARE downloadable when paid,
    // still subject to attachment machineId check, sensitive-path denial, and 512 KiB chunks.
    let remote = h.remote_member();
    let remote_outside = h.call(
        &remote,
        "file/download-chunk",
        json!({
            "sessionId": h.sid.0,
            "path": "report.bin",
            "attachment": att,
            "offset": 0,
        }),
    );
    assert_eq!(remote_outside["status"], "ok", "{remote_outside}");
    assert_eq!(remote_outside["sizeBytes"], payload.len());
    assert_eq!(
        remote_outside["path"],
        fs::canonicalize(&outside_file)
            .unwrap()
            .to_string_lossy()
            .to_string()
    );
    let remote_rev = remote_outside["revision"].as_str().unwrap().to_string();
    let mut remote_bytes = STANDARD
        .decode(remote_outside["data"].as_str().unwrap())
        .unwrap();
    let remote_outside_2 = h.call(
        &remote,
        "file/download-chunk",
        json!({
            "sessionId": h.sid.0,
            "path": "report.bin",
            "attachment": att,
            "offset": remote_bytes.len(),
            "revision": remote_rev,
        }),
    );
    assert_eq!(remote_outside_2["status"], "ok", "{remote_outside_2}");
    remote_bytes.extend(
        STANDARD
            .decode(remote_outside_2["data"].as_str().unwrap())
            .unwrap(),
    );
    assert_eq!(remote_bytes, payload);

    // Wrong attachment machineId is still rejected for remote callers.
    assert_eq!(
        h.call(
            &remote,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "report.bin",
                "attachment": attachment_json("other_machine", &outside_file, "report.bin", payload.len()),
                "offset": 0,
            })
        )["code"],
        "invalid_path"
    );

    let inside_file = h.repo_root.join("inside-report.bin");
    fs::write(&inside_file, &payload).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside_file, h.repo_root.join("escape-att.bin")).unwrap();
    let inside_att = attachment_json(
        &h.machine_id.0,
        &inside_file,
        "inside-report.bin",
        payload.len(),
    );
    #[cfg(unix)]
    {
        let remote_escape = h.call(
            &remote,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "escape-att.bin",
                "attachment": attachment_json(
                    &h.machine_id.0,
                    &h.repo_root.join("escape-att.bin"),
                    "escape-att.bin",
                    payload.len(),
                ),
                "offset": 0,
            }),
        );
        assert_eq!(remote_escape["status"], "ok", "{remote_escape}");
        assert_eq!(
            remote_escape["path"],
            fs::canonicalize(&outside_file)
                .unwrap()
                .to_string_lossy()
                .to_string()
        );
    }
    h.paid_plan.store(false, Ordering::SeqCst);
    let remote_unpaid = h.call(
        &remote,
        "file/download-chunk",
        json!({
            "sessionId": h.sid.0,
            "path": "inside-report.bin",
            "attachment": inside_att,
            "offset": 0,
        }),
    );
    assert_eq!(remote_unpaid["status"], "error", "{remote_unpaid}");
    assert_eq!(
        remote_unpaid["code"], "paid_plan_required",
        "{remote_unpaid}"
    );

    h.paid_plan.store(true, Ordering::SeqCst);
    let remote_inside = h.call(
        &remote,
        "file/download-chunk",
        json!({
            "sessionId": h.sid.0,
            "path": "inside-report.bin",
            "attachment": inside_att,
            "offset": 0,
        }),
    );
    assert_eq!(remote_inside["status"], "ok", "{remote_inside}");
    assert_eq!(remote_inside["sizeBytes"], payload.len());

    // Wrong machineId, relative path, malformed attachment, missing file, directory, stale rev, offset > size.
    assert_eq!(
        h.call(
            &local,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "report.bin",
                "attachment": attachment_json("other_machine", &outside_file, "report.bin", payload.len()),
                "offset": 0,
            })
        )["code"],
        "invalid_path"
    );
    assert_eq!(
        h.call(
            &local,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "report.bin",
                "attachment": attachment_json(&h.machine_id.0, Path::new("rel/report.bin"), "report.bin", 1),
                "offset": 0,
            })
        )["code"],
        "invalid_path"
    );
    assert_eq!(
        h.call(
            &local,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "report.bin",
                "attachment": json!({ "type": "local_attachment", "machineId": h.machine_id.0 }),
                "offset": 0,
            })
        )["code"],
        "invalid_path"
    );
    assert_eq!(
        h.call(
            &local,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "missing.bin",
                "attachment": attachment_json(&h.machine_id.0, &h.outside_dir.join("missing.bin"), "missing.bin", 1),
                "offset": 0,
            })
        )["code"],
        "file_not_found"
    );
    assert_eq!(
        h.call(
            &local,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "dir",
                "attachment": attachment_json(&h.machine_id.0, &h.outside_dir, "dir", 0),
                "offset": 0,
            })
        )["code"],
        "not_a_file"
    );
    let att = attachment_json(&h.machine_id.0, &outside_file, "report.bin", payload.len());
    assert_eq!(
        h.call(
            &local,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "report.bin",
                "attachment": att,
                "offset": 0,
                "revision": "0".repeat(64),
            })
        )["code"],
        "file_changed"
    );
    let ok = h.call(
        &local,
        "file/download-chunk",
        json!({
            "sessionId": h.sid.0,
            "path": "report.bin",
            "attachment": att,
            "offset": 0,
        }),
    );
    assert_eq!(
        h.call(
            &local,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "report.bin",
                "attachment": att,
                "offset": payload.len() + 1,
                "revision": ok["revision"],
            })
        )["code"],
        "file_changed"
    );

    // Sparse > 100 MiB file is rejected as too_large without reading into memory.
    let huge = h.outside_dir.join("huge.bin");
    fs::File::create(&huge)
        .unwrap()
        .set_len(100 * 1024 * 1024 + 1)
        .unwrap();
    assert_eq!(
        h.call(
            &local,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "huge.bin",
                "attachment": attachment_json(&h.machine_id.0, &huge, "huge.bin", 100 * 1024 * 1024 + 1),
                "offset": 0,
            })
        )["code"],
        "too_large"
    );

    // Encrypted workspace refuses owner-local attachment download on local/plaintext callers.
    h.workspace_encrypted.store(true, Ordering::SeqCst);
    assert_eq!(
        h.call(
            &local,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "report.bin",
                "attachment": att,
                "offset": 0,
            })
        )["code"],
        "unsupported_protocol"
    );
}

#[test]
fn file_download_enforces_entitlement_offset_bounds_and_symlinks() {
    let h = Harness::new(true);
    let data: Vec<u8> = (0..(512 * 1024 + 19)).map(|i| (i % 199) as u8).collect();
    let inside = h.repo_root.join("big.bin");
    let secret = h.outside_dir.join("secret.txt");
    fs::write(&inside, &data).unwrap();
    fs::write(&secret, "top secret").unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&secret, h.repo_root.join("escape.txt")).unwrap();
        std::os::unix::fs::symlink(&inside, h.repo_root.join("alias.bin")).unwrap();
    }

    let caller = h.remote_member();
    // Free / pending plan fails closed with paid_plan_required.
    h.paid_plan.store(false, Ordering::SeqCst);
    assert_eq!(
        h.call(
            &caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": "big.bin", "offset": 0 })
        )["code"],
        "paid_plan_required"
    );

    // No backend/billing port also fails closed with paid_plan_required.
    let no_billing = Harness::new(false);
    fs::write(no_billing.repo_root.join("a.txt"), "hello").unwrap();
    assert_eq!(
        no_billing.call(
            &no_billing.local_caller(),
            "file/download-chunk",
            json!({ "sessionId": no_billing.sid.0, "path": "a.txt", "offset": 0 })
        )["code"],
        "paid_plan_required"
    );

    // Paid plan downloads across chunks and returns file_changed when offset > sizeBytes.
    h.paid_plan.store(true, Ordering::SeqCst);
    let c1 = h.call(
        &caller,
        "file/download-chunk",
        json!({ "sessionId": h.sid.0, "path": "big.bin", "offset": 0 }),
    );
    assert_eq!(c1["status"], "ok", "{c1}");
    let rev = c1["revision"].as_str().unwrap().to_string();
    let mut got = STANDARD.decode(c1["data"].as_str().unwrap()).unwrap();
    let c2 = h.call(
        &caller,
        "file/download-chunk",
        json!({ "sessionId": h.sid.0, "path": "big.bin", "offset": got.len(), "revision": rev }),
    );
    assert_eq!(c2["status"], "ok", "{c2}");
    got.extend(STANDARD.decode(c2["data"].as_str().unwrap()).unwrap());
    assert_eq!(got, data);

    assert_eq!(
        h.call(
            &caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": "big.bin", "offset": data.len() + 1, "revision": rev })
        )["code"],
        "file_changed"
    );

    // Non-sensitive files outside the workspace (absolute, relative traversal, symlink)
    // are permitted for ConnectedMember on plaintext workspaces, reporting absolute real path.
    let outside_abs = h.call(
        &caller,
        "file/download-chunk",
        json!({ "sessionId": h.sid.0, "path": secret.to_string_lossy(), "offset": 0 }),
    );
    assert_eq!(outside_abs["status"], "ok", "{outside_abs}");
    assert_eq!(
        outside_abs["path"],
        fs::canonicalize(&secret)
            .unwrap()
            .to_string_lossy()
            .to_string()
    );
    assert_eq!(
        STANDARD
            .decode(outside_abs["data"].as_str().unwrap())
            .unwrap(),
        b"top secret"
    );
    let outside_rel = h.call(
        &caller,
        "file/download-chunk",
        json!({ "sessionId": h.sid.0, "path": "../outside/secret.txt", "offset": 0 }),
    );
    assert_eq!(outside_rel["status"], "ok", "{outside_rel}");
    #[cfg(unix)]
    {
        let escape_res = h.call(
            &caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": "escape.txt", "offset": 0 }),
        );
        assert_eq!(escape_res["status"], "ok", "{escape_res}");
        // Symlink staying inside workspace root is permitted and reports the real relative path.
        let alias = h.call(
            &caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": "alias.bin", "offset": 0 }),
        );
        assert_eq!(alias["status"], "ok", "{alias}");
        assert_eq!(alias["path"], "big.bin");
    }

    // Encrypted workspace / EncryptedMember must STAY strictly workspace-contained.
    let enc_caller = h.encrypted_member();
    h.workspace_encrypted.store(true, Ordering::SeqCst);
    assert_eq!(
        h.call(
            &enc_caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": secret.to_string_lossy(), "offset": 0 })
        )["code"],
        "invalid_path"
    );
    #[cfg(unix)]
    assert_eq!(
        h.call(
            &enc_caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": "escape.txt", "offset": 0 })
        )["code"],
        "path_not_allowed"
    );
    h.workspace_encrypted.store(false, Ordering::SeqCst);

    // Unauthorized member (AgentSession from another workspace) is rejected.
    let wrong_ws_caller = VerifiedPrincipal::AgentSession {
        workspace_id: WorkspaceId("ws_other".to_string()),
        session_id: h.sid.clone(),
        machine_id: h.machine_id.clone(),
        account_id: Some(UserId("usr_other".to_string())),
    };
    assert_eq!(
        h.call(
            &wrong_ws_caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": secret.to_string_lossy(), "offset": 0 })
        )["code"],
        "path_not_allowed"
    );

    // Mid-transfer mutation fails with file_changed.
    let mut_file = h.outside_dir.join("mutating.bin");
    fs::write(&mut_file, b"version-one").unwrap();
    let m1 = h.call(
        &caller,
        "file/download-chunk",
        json!({ "sessionId": h.sid.0, "path": mut_file.to_string_lossy(), "offset": 0 }),
    );
    assert_eq!(m1["status"], "ok", "{m1}");
    let m_rev = m1["revision"].as_str().unwrap().to_string();
    fs::write(&mut_file, b"version-two-changed").unwrap();
    assert_eq!(
        h.call(
            &caller,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": mut_file.to_string_lossy(),
                "offset": 1,
                "revision": m_rev,
            })
        )["code"],
        "file_changed"
    );

    // Validation return codes: empty/whitespace, NUL, missing, directory.
    for bad in ["", "   ", "a\0b"] {
        assert_eq!(
            h.call(
                &caller,
                "file/download-chunk",
                json!({ "sessionId": h.sid.0, "path": bad, "offset": 0 })
            )["code"],
            "invalid_path",
            "bad={bad:?}"
        );
    }
    assert_eq!(
        h.call(
            &caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": h.outside_dir.join("missing.txt").to_string_lossy(), "offset": 0 })
        )["code"],
        "file_not_found"
    );
    assert_eq!(
        h.call(
            &caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": h.outside_dir.to_string_lossy(), "offset": 0 })
        )["code"],
        "not_a_file"
    );

    // Sparse > 100 MiB file returns too_large.
    let huge = h.repo_root.join("huge.bin");
    fs::File::create(&huge)
        .unwrap()
        .set_len(100 * 1024 * 1024 + 1)
        .unwrap();
    assert_eq!(
        h.call(
            &caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": "huge.bin", "offset": 0 })
        )["code"],
        "too_large"
    );
}

#[cfg(unix)]
#[test]
fn remote_download_stays_in_workspace_when_security_mode_is_unknown() {
    let h = Harness::new(true);
    let caller = h.remote_member();
    let inside = h.repo_root.join("inside.txt");
    let outside = h.outside_dir.join("outside.txt");
    fs::write(&inside, b"inside").unwrap();
    fs::write(&outside, b"outside").unwrap();
    let code_for = |path: &Path| {
        let res = h.call(
            &caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": path, "offset": 0 }),
        );
        (res["status"].clone(), res["code"].clone())
    };
    assert_eq!(code_for(&outside).0, "ok");

    h.hub
        .flock_put(
            &h.ws,
            &RoomKey::meta(),
            &["workspace", "securityMode"],
            &json!({ "mode": "unknown" }),
        )
        .unwrap();
    assert_eq!(code_for(&outside).1, "invalid_path");
    assert_eq!(code_for(Path::new("inside.txt")).0, "ok");
}

#[test]
fn remote_download_blocks_sensitive_paths_and_symlinks() {
    let h = Harness::new(true);
    let caller = h.remote_member();

    // System sensitive paths (existing or missing) must be blocked as path_not_allowed.
    for blocked in [
        "/etc/shadow",
        "/etc/ssh/sshd_config",
        "/etc/pki/tls/private/server.key",
        "/etc/letsencrypt/live/example/privkey.pem",
        "/etc/wireguard/wg0.conf",
        "/etc/krb5.keytab",
        "/proc/self/environ",
        "/run/secrets/db_password",
    ] {
        let res = h.call(
            &caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": blocked, "offset": 0 }),
        );
        assert_eq!(
            res["code"], "path_not_allowed",
            "blocked={blocked} res={res}"
        );
    }

    // Symlink pointing to sensitive path (real or dangling) must be blocked as path_not_allowed.
    let link_shadow = h.outside_dir.join("innocent-link.txt");
    std::os::unix::fs::symlink("/etc/shadow", &link_shadow).unwrap();
    assert_eq!(
        h.call(
            &caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": link_shadow.to_string_lossy(), "offset": 0 })
        )["code"],
        "path_not_allowed"
    );
    let ws_link_lody = h.repo_root.join("lody-creds-link");
    std::os::unix::fs::symlink("/tmp/fake-home/.lody/credentials.json", &ws_link_lody).unwrap();
    assert_eq!(
        h.call(
            &caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": "lody-creds-link", "offset": 0 })
        )["code"],
        "path_not_allowed"
    );

    // Attachment pointing to a sensitive file via symlink must also be blocked.
    let att_sensitive = attachment_json(&h.machine_id.0, &link_shadow, "innocent.txt", 10);
    assert_eq!(
        h.call(
            &caller,
            "file/download-chunk",
            json!({
                "sessionId": h.sid.0,
                "path": "innocent.txt",
                "attachment": att_sensitive,
                "offset": 0,
            })
        )["code"],
        "path_not_allowed"
    );

    // Whitespace-padded sensitive path must not become an existence oracle.
    assert_eq!(
        h.call(
            &caller,
            "file/download-chunk",
            json!({ "sessionId": h.sid.0, "path": " /etc/shadow", "offset": 0 })
        )["code"],
        "path_not_allowed"
    );
}

#[cfg(unix)]
#[test]
fn fifo_returns_not_a_file_without_blocking_on_remote_local_and_encrypted_paths() {
    use std::sync::mpsc;
    use std::time::Duration;

    let h = Arc::new(Harness::new(true));
    let fifo = h.repo_root.join("pipe.fifo");
    let status = Command::new("mkfifo").arg(&fifo).status().expect("mkfifo");
    assert!(status.success(), "mkfifo failed");

    let assert_no_block = |label: &str, caller: VerifiedPrincipal, params: Value| {
        let h = Arc::clone(&h);
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            tx.send(h.call(&caller, "file/download-chunk", params))
                .expect("test is waiting for the result");
        });
        let res = rx
            .recv_timeout(Duration::from_secs(5))
            .unwrap_or_else(|_| panic!("{label} blocked on FIFO"));
        assert_eq!(res["status"], "error", "{label}: {res}");
        assert_eq!(res["code"], "not_a_file", "{label}: {res}");
    };

    // Remote ConnectedMember (download_remote_file_chunk)
    assert_no_block(
        "remote",
        h.remote_member(),
        json!({ "sessionId": h.sid.0, "path": "pipe.fifo", "offset": 0 }),
    );
    // EncryptedMember (download_workspace_file_chunk)
    assert_no_block(
        "encrypted_workspace",
        h.encrypted_member(),
        json!({ "sessionId": h.sid.0, "path": "pipe.fifo", "offset": 0 }),
    );
    // LocalHost attachment (download_local_attachment)
    assert_no_block(
        "local_attachment",
        h.local_caller(),
        json!({
            "sessionId": h.sid.0,
            "path": "pipe.fifo",
            "attachment": attachment_json(&h.machine_id.0, &fifo, "pipe.fifo", 0),
            "offset": 0,
        }),
    );
}

#[test]
fn markdown_file_links_discovers_contained_worktrees_and_blocks_escapes_and_e2ee() {
    let h = Harness::new(true);
    let doc = h.repo_root.join("docs/guide.md");
    fs::create_dir_all(doc.parent().unwrap()).unwrap();
    fs::write(&doc, "# Root Guide\n").unwrap();
    git_in(&h.repo_root, &["init", "-b", "main"]);
    git_in(&h.repo_root, &["add", "."]);
    git_in(&h.repo_root, &["commit", "-m", "initial"]);

    let nested_wt = h.repo_root.join(".worktrees/feature");
    fs::create_dir_all(nested_wt.parent().unwrap()).unwrap();
    git_in(
        &h.repo_root,
        &[
            "worktree",
            "add",
            "-b",
            "feature",
            nested_wt.to_str().unwrap(),
        ],
    );
    fs::write(nested_wt.join("docs/guide.md"), "# Feature Guide\n").unwrap();

    // External worktree symlinked into repo must NOT appear in candidates.
    let external_wt = h.outside_dir.join("external-wt");
    git_in(
        &h.repo_root,
        &[
            "worktree",
            "add",
            "-b",
            "external",
            external_wt.to_str().unwrap(),
        ],
    );
    fs::write(external_wt.join("docs/guide.md"), "# External\n").unwrap();
    let outside_secret = h.outside_dir.join("secret.md");
    fs::write(&outside_secret, "secret").unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&external_wt, h.repo_root.join(".worktrees/ext-link")).unwrap();
        std::os::unix::fs::symlink(&outside_secret, h.repo_root.join("escape.md")).unwrap();
    }

    let caller = h.local_caller();
    let resolved = h.call(
        &caller,
        "file/preview",
        json!({
            "v": 3,
            "sessionId": h.sid.0,
            "path": "docs/guide.md",
            "resolveMarkdownLink": true,
        }),
    );
    assert_eq!(resolved["status"], "resolved-link", "{resolved}");
    assert_eq!(resolved["v"], 3);
    let candidates = resolved["candidates"].as_array().unwrap();
    assert_eq!(candidates.len(), 2, "{resolved}");
    assert!(
        candidates
            .iter()
            .any(|c| c["path"] == "docs/guide.md" && c["branch"] == "refs/heads/main")
    );
    assert!(candidates.iter().any(|c| {
        c["path"] == ".worktrees/feature/docs/guide.md" && c["branch"] == "refs/heads/feature"
    }));
    assert!(
        candidates
            .iter()
            .all(|c| c["head"].as_str().is_some_and(|s| s.len() == 40) && c["mtimeMs"].is_f64())
    );

    // Traversal and escaping symlink are rejected.
    assert_eq!(
        h.call(
            &caller,
            "file/preview",
            json!({
                "v": 3,
                "sessionId": h.sid.0,
                "path": "../outside/secret.md",
                "resolveMarkdownLink": true,
            })
        )["code"],
        "invalid_path"
    );
    #[cfg(unix)]
    assert_eq!(
        h.call(
            &caller,
            "file/preview",
            json!({
                "v": 3,
                "sessionId": h.sid.0,
                "path": "escape.md",
                "resolveMarkdownLink": true,
            })
        )["code"],
        "path_not_allowed"
    );

    // Encrypted caller is explicitly refused markdown worktree discovery.
    let e2ee_err = h.call(
        &h.encrypted_member(),
        "file/preview",
        json!({
            "v": 3,
            "sessionId": h.sid.0,
            "path": "docs/guide.md",
            "resolveMarkdownLink": true,
        }),
    );
    assert_eq!(e2ee_err["status"], "error", "{e2ee_err}");
    assert_eq!(e2ee_err["code"], "unsupported_protocol", "{e2ee_err}");
    assert_eq!(e2ee_err["retryable"], false, "{e2ee_err}");
}

#[tokio::test]
async fn e2ee_gateway_blocks_markdown_discovery_and_contains_attachments_to_workspace() {
    let h = Harness::new(true);
    let inside = h.repo_root.join("note.txt");
    let outside = h.outside_dir.join("secret.txt");
    fs::write(&inside, "inside workspace").unwrap();
    fs::write(&outside, "outside secret").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, h.repo_root.join("escape.txt")).unwrap();

    let service: Arc<dyn ApplicationService> = Arc::new(h.runtime.clone());
    let executor = DaemonE2eeBusinessRpcExecutor::new(
        service,
        h.runtime.code_collab_rpc(),
        h.machine_id.clone(),
        None,
    );
    let caller = h.encrypted_member();

    // 1. resolveMarkdownLink is rejected at the gateway before principal scoping.
    let md_err = executor
        .execute(
            &caller,
            &h.ws,
            "file/preview",
            &json!({
                "v": 3,
                "sessionId": h.sid.0,
                "path": "note.txt",
                "resolveMarkdownLink": true,
            }),
        )
        .await
        .expect("gateway returns preview error");
    assert_eq!(md_err["status"], "error", "{md_err}");
    assert_eq!(md_err["code"], "unsupported_protocol", "{md_err}");
    assert_eq!(md_err["retryable"], false, "{md_err}");

    // 2. Attachment matching machineId inside workspace succeeds through contained download.
    let ok = executor
        .execute(
            &caller,
            &h.ws,
            "file/download-chunk",
            &json!({
                "sessionId": h.sid.0,
                "path": "note.txt",
                "attachment": attachment_json(&h.machine_id.0, &inside, "note.txt", 16),
                "offset": 0,
            }),
        )
        .await
        .expect("inside workspace attachment");
    assert_eq!(ok["status"], "ok", "{ok}");
    assert_eq!(
        STANDARD.decode(ok["data"].as_str().unwrap()).unwrap(),
        b"inside workspace"
    );

    // 3. Attachment for another machine, outside root, or escaping symlink is blocked.
    for (att, expected_code) in [
        (
            attachment_json("other_machine", &inside, "note.txt", 16),
            "invalid_path",
        ),
        (
            attachment_json(&h.machine_id.0, &outside, "secret.txt", 14),
            "invalid_path",
        ),
        #[cfg(unix)]
        (
            attachment_json(
                &h.machine_id.0,
                &h.repo_root.join("escape.txt"),
                "escape.txt",
                14,
            ),
            "path_not_allowed",
        ),
    ] {
        let resp = executor
            .execute(
                &caller,
                &h.ws,
                "file/download-chunk",
                &json!({
                    "sessionId": h.sid.0,
                    "path": "ignored",
                    "attachment": att,
                    "offset": 0,
                }),
            )
            .await
            .expect("gateway error value");
        assert_eq!(resp["status"], "error", "{resp}");
        assert_eq!(resp["code"], expected_code, "{resp}");
    }
}
