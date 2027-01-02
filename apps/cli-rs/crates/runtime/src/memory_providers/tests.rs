#![expect(clippy::disallowed_methods, reason = "test helper task")]
#[cfg(test)]
mod unit {
    use super::super::*;
    use everme::EverMeMemoryProvider;
    use everme_node::{
        NodeBuild, append_everme_node_to_path, download_and_install_node, everme_node_bin_dir,
        everme_node_dir, with_everme_node,
    };
    use parking_lot::Mutex;
    use powercontext::PowerContextMemoryProvider;
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicUsize, Ordering};

    type RunnerFn = Box<dyn Fn(&[&str]) -> CommandResult + Send + Sync>;

    struct FakeRunner {
        f: RunnerFn,
    }

    impl FakeRunner {
        fn new(f: impl Fn(&[&str]) -> CommandResult + Send + Sync + 'static) -> Arc<Self> {
            Arc::new(Self { f: Box::new(f) })
        }
    }

    #[async_trait]
    impl MemoryCommandRunner for FakeRunner {
        async fn run(&self, args: &[&str]) -> CommandResult {
            (self.f)(args)
        }
    }

    fn ok_json(val: Value) -> CommandResult {
        CommandResult {
            stdout: val.to_string(),
            stderr: String::new(),
            exit: CommandExit::Ok,
        }
    }

    fn not_found() -> CommandResult {
        CommandResult {
            stdout: String::new(),
            stderr: String::new(),
            exit: CommandExit::NotFound,
        }
    }

    fn dummy_provision(ok: bool) -> ProvisionNodeFn {
        Arc::new(move || {
            Box::pin(async move {
                if ok {
                    Ok(())
                } else {
                    Err("provision failed".to_string())
                }
            })
        })
    }

    fn make_registry(
        nmem: Arc<dyn MemoryCommandRunner>,
        evercli: Arc<dyn MemoryCommandRunner>,
        npm: Arc<dyn MemoryCommandRunner>,
        provision: ProvisionNodeFn,
        pc: Arc<dyn MemoryCommandRunner>,
        pc_setup: Arc<dyn MemoryCommandRunner>,
        home: Option<PathBuf>,
    ) -> MemoryProviderRegistry {
        let clock: Arc<dyn ClockPort> = Arc::new(crate::SystemClock::new());
        MemoryProviderRegistry::with_providers(
            NowledgeMemoryProvider::new(nmem),
            EverMeMemoryProvider::new(evercli, npm, provision, Arc::clone(&clock)),
            PowerContextMemoryProvider::new(pc, pc_setup, home, clock),
        )
    }

    #[tokio::test]
    async fn nowledge_create_list_update_and_environment() {
        let profiles: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let profiles_c = Arc::clone(&profiles);
        let nmem = FakeRunner::new(move |args| match args {
            ["status", "-j"] => ok_json(json!({"status": "healthy"})),
            ["agents", "enroll", id, "-j", ..] => {
                let name_pos = args.iter().position(|a| *a == "--name").unwrap();
                let name = args[name_pos + 1];
                profiles_c.lock().push(json!({
                    "id": id,
                    "displayName": name,
                }));
                ok_json(json!({}))
            }
            ["agents", "set", id, "-j", ..] => {
                let desc_pos = args.iter().position(|a| *a == "--description").unwrap();
                let desc = args[desc_pos + 1];
                let mut guard = profiles_c.lock();
                for p in guard.iter_mut() {
                    if p["id"] == *id {
                        p["description"] = json!(desc);
                    }
                }
                ok_json(json!({}))
            }
            ["agents", "list", "-j"] => ok_json(json!({ "agentProfiles": *profiles_c.lock() })),
            _ => CommandResult {
                stdout: String::new(),
                stderr: "unexpected".into(),
                exit: CommandExit::Code(1),
            },
        });
        let absent = FakeRunner::new(|_| not_found());
        let reg = make_registry(
            nmem,
            absent.clone(),
            absent.clone(),
            dummy_provision(false),
            absent.clone(),
            absent,
            None,
        );

        // Works over relayed (plaintext Streams) too!
        let created = reg
            .handle_request(
                &json!({
                    "action": "create",
                    "providerId": "nowledge-mem",
                    "input": { "id": "reviewer", "name": "Review $(literal); name" }
                }),
                true,
                None,
            )
            .await;
        assert_eq!(created["status"], "ready");
        assert_eq!(created["memories"][0]["id"], "reviewer");
        assert_eq!(created["memories"][0]["name"], "Review $(literal); name");

        // Empty string clears description on update.
        let updated = reg
            .handle_request(
                &json!({
                    "action": "update",
                    "providerId": "nowledge-mem",
                    "input": { "id": "reviewer", "name": "Reviewer", "description": "" }
                }),
                false,
                None,
            )
            .await;
        assert_eq!(updated["status"], "ready");
        assert_eq!(updated["memories"][0]["description"], "");

        // Environment injection
        let env = memory_environment(Some(&json!({
            "providerId": "nowledge-mem",
            "memoryId": "reviewer"
        })))
        .unwrap();
        assert_eq!(
            env.get("NMEM_AGENT_ID").map(String::as_str),
            Some("reviewer")
        );
        assert!(
            memory_environment(Some(&json!({
                "providerId": "everme",
                "memoryId": "default"
            })))
            .unwrap()
            .is_empty()
        );
        assert!(
            memory_environment(Some(&json!({
                "providerId": "unknown-provider",
                "memoryId": "reviewer"
            })))
            .is_err()
        );
    }

    #[tokio::test]
    async fn everme_sign_in_device_flow_and_relayed_refusal() {
        let poll_calls = Arc::new(AtomicUsize::new(0));
        let approved = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let poll_c = Arc::clone(&poll_calls);
        let approved_c = Arc::clone(&approved);

        let evercli = FakeRunner::new(move |args| match args {
            ["auth", "status", ..] => {
                if approved_c.load(Ordering::SeqCst) {
                    ok_json(
                        json!({ "ok": true, "data": { "accountId": "acct-1", "email": "a@example.com" } }),
                    )
                } else {
                    CommandResult {
                        stdout: json!({ "ok": false, "data": null }).to_string(),
                        stderr: String::new(),
                        exit: CommandExit::Code(1),
                    }
                }
            }
            ["auth", "login", "--no-wait", ..] => ok_json(json!({
                "ok": true,
                "data": {
                    "status": "pending",
                    "deviceCode": "secret-device-code",
                    "userCode": "ABCD-1234",
                    "verificationUrl": "https://everme.example/verify",
                    "expiresInSec": 300
                }
            })),
            ["auth", "login", "--device-code", "secret-device-code", ..] => {
                let n = poll_c.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    // Transient network error -> stays pending
                    CommandResult {
                        stdout: String::new(),
                        stderr: "connection refused".into(),
                        exit: CommandExit::Code(1),
                    }
                } else {
                    approved_c.store(true, Ordering::SeqCst);
                    ok_json(json!({ "ok": true, "data": { "status": "approved" } }))
                }
            }
            ["plugin", "list", ..] => ok_json(json!({ "ok": true, "data": { "platforms": [] } })),
            _ => not_found(),
        });
        let absent = FakeRunner::new(|_| not_found());
        let reg = make_registry(
            absent.clone(),
            evercli,
            absent.clone(),
            dummy_provision(false),
            absent.clone(),
            absent,
            None,
        );

        // Relayed request is refused for EverMe and PowerContext.
        for pid in ["everme", "powercontext"] {
            let refused = reg
                .handle_request(&json!({ "action": "list", "providerId": pid }), true, None)
                .await;
            assert_eq!(refused["status"], "error");
            assert_eq!(refused["error"], LOCAL_ONLY_ERROR_MESSAGE);
        }

        // Start sign-in: returns verificationUrl & userCode, never deviceCode.
        let started = reg
            .handle_request(
                &json!({ "action": "signIn", "providerId": "everme" }),
                false,
                None,
            )
            .await;
        assert_eq!(started["status"], "not_running");
        assert_eq!(started["signIn"]["status"], "pending");
        assert_eq!(
            started["signIn"]["verificationUrl"],
            "https://everme.example/verify"
        );
        assert_eq!(started["signIn"]["userCode"], "ABCD-1234");
        assert!(started["signIn"].get("deviceCode").is_none());

        // First poll hits transient failure -> still pending.
        let poll1 = reg
            .handle_request(
                &json!({ "action": "signInPoll", "providerId": "everme" }),
                false,
                None,
            )
            .await;
        assert_eq!(poll1["status"], "not_running");
        assert_eq!(poll1["signIn"]["status"], "pending");

        // Second poll approves -> probes and returns ready + account + agents.
        let poll2 = reg
            .handle_request(
                &json!({ "action": "signInPoll", "providerId": "everme" }),
                false,
                None,
            )
            .await;
        assert_eq!(poll2["status"], "ready");
        assert_eq!(poll2["signIn"]["status"], "approved");
        assert_eq!(poll2["account"], "a@example.com");
        assert!(poll2["agents"].is_array());
    }

    #[tokio::test]
    async fn everme_install_provisions_node_on_npm_missing_and_uninstalls() {
        let installed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let npm_calls = Arc::new(AtomicUsize::new(0));
        let installed_c = Arc::clone(&installed);
        let installed_npm = Arc::clone(&installed);
        let npm_c = Arc::clone(&npm_calls);

        let evercli = FakeRunner::new(move |args| {
            if !installed_c.load(Ordering::SeqCst) {
                return not_found();
            }
            match args {
                ["auth", "status", ..] => CommandResult {
                    stdout: json!({ "ok": false, "data": null }).to_string(),
                    stderr: String::new(),
                    exit: CommandExit::Code(1),
                },
                _ => not_found(),
            }
        });
        let npm = FakeRunner::new(move |args| match args {
            ["install", "--global", "@everme/cli"] => {
                if npm_c.fetch_add(1, Ordering::SeqCst) == 0 {
                    not_found()
                } else {
                    installed_npm.store(true, Ordering::SeqCst);
                    ok_json(json!({}))
                }
            }
            ["uninstall", "--global", "@everme/cli"] => {
                installed_npm.store(false, Ordering::SeqCst);
                ok_json(json!({}))
            }
            _ => not_found(),
        });
        let absent = FakeRunner::new(|_| not_found());
        let reg = make_registry(
            absent.clone(),
            evercli,
            npm,
            dummy_provision(true),
            absent.clone(),
            absent,
            None,
        );

        let start = reg
            .handle_request(
                &json!({ "action": "install", "providerId": "everme" }),
                false,
                None,
            )
            .await;
        assert_eq!(start["install"]["status"], "running");

        // Wait for background install task to settle.
        let mut final_install = json!({});
        for _ in 0..50 {
            tokio::task::yield_now().await;
            final_install = reg
                .handle_request(
                    &json!({ "action": "installPoll", "providerId": "everme" }),
                    false,
                    None,
                )
                .await;
            if final_install["install"]["status"] != "running" {
                break;
            }
        }
        assert_eq!(final_install["install"]["status"], "done");
        assert_eq!(final_install["status"], "not_running");
        assert_eq!(npm_calls.load(Ordering::SeqCst), 2);

        // Uninstall
        let unstart = reg
            .handle_request(
                &json!({ "action": "uninstall", "providerId": "everme" }),
                false,
                None,
            )
            .await;
        assert_eq!(unstart["uninstall"]["status"], "running");
        let mut final_uninstall = json!({});
        for _ in 0..50 {
            tokio::task::yield_now().await;
            final_uninstall = reg
                .handle_request(
                    &json!({ "action": "uninstallPoll", "providerId": "everme" }),
                    false,
                    None,
                )
                .await;
            if final_uninstall["uninstall"]["status"] != "running" {
                break;
            }
        }
        assert_eq!(final_uninstall["uninstall"]["status"], "done");
        assert_eq!(final_uninstall["status"], "not_installed");
    }

    #[tokio::test]
    async fn powercontext_caches_probe_and_unselects_deleted_pi_extension() {
        let dir = tempfile::tempdir().unwrap();
        let ext_file = dir.path().join("powercontext.ts");
        std::fs::write(&ext_file, "// ext").unwrap();
        let ext_path = ext_file.to_string_lossy().into_owned();

        let doctor_calls = Arc::new(AtomicUsize::new(0));
        let pi_connected = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let doc_c = Arc::clone(&doctor_calls);
        let pi_c = Arc::clone(&pi_connected);
        let pc = FakeRunner::new(move |_| {
            doc_c.fetch_add(1, Ordering::SeqCst);
            let reg_status = if pi_c.load(Ordering::SeqCst) {
                "ok"
            } else {
                "failed"
            };
            ok_json(json!({
                "hosts": {
                    "claude-code": { "status": "ok", "checks": { "server_liveness": { "status": "ok" }, "claude_code": { "status": "ok" }, "plugin": { "status": "failed" } } },
                    "codex": { "status": "ok", "checks": { "codex": { "status": "failed" }, "plugin": { "status": "failed" } } },
                    "kimi-code": { "status": "ok", "checks": { "kimi_code": { "status": "ok" }, "plugin": { "status": "failed" }, "configuration": { "status": "failed" } } },
                    "opencode": { "status": "ok", "checks": { "opencode": { "status": "failed" }, "plugin": { "status": "failed" } } },
                    "pi": { "status": "ok", "checks": { "pi": { "status": "ok" }, "package": { "status": reg_status } } }
                }
            }))
        });
        let pi_setup_c = Arc::clone(&pi_connected);
        let ext_file_c = ext_file.clone();
        let pc_setup = FakeRunner::new(move |args| {
            if args == ["setup", "pi", "--remove", "--json"] {
                drop(std::fs::remove_file(&ext_file_c));
                pi_setup_c.store(false, Ordering::SeqCst);
                return ok_json(json!({}));
            }
            not_found()
        });
        let absent = FakeRunner::new(|_| not_found());
        let reg = make_registry(
            absent.clone(),
            absent.clone(),
            absent,
            dummy_provision(false),
            pc,
            pc_setup,
            Some(dir.path().to_path_buf()),
        );

        // First list probes; second list uses cache; fresh: true re-probes.
        let list1 = reg
            .handle_request(
                &json!({ "action": "list", "providerId": "powercontext" }),
                false,
                None,
            )
            .await;
        assert_eq!(list1["status"], "ready");
        assert_eq!(doctor_calls.load(Ordering::SeqCst), 1);

        drop(
            reg.handle_request(
                &json!({ "action": "list", "providerId": "powercontext" }),
                false,
                None,
            )
            .await,
        );
        assert_eq!(doctor_calls.load(Ordering::SeqCst), 1);

        drop(
            reg.handle_request(
                &json!({ "action": "list", "providerId": "powercontext", "fresh": true }),
                false,
                None,
            )
            .await,
        );
        assert_eq!(doctor_calls.load(Ordering::SeqCst), 2);

        // Disconnect Pi unselects the deleted extension path on the host.
        struct FakeHost {
            selected: Vec<String>,
            unselected: Arc<Mutex<Vec<String>>>,
        }
        impl MemoryProviderHost for FakeHost {
            fn pi_extension_selections(&self) -> PortResult<Vec<String>> {
                Ok(self.selected.clone())
            }
            fn unselect_pi_extensions(&self, paths: &[String]) -> PortResult<()> {
                self.unselected.lock().extend(paths.iter().cloned());
                Ok(())
            }
        }
        let unselected = Arc::new(Mutex::new(Vec::new()));
        let host: Arc<dyn MemoryProviderHost> = Arc::new(FakeHost {
            selected: vec![ext_path.clone()],
            unselected: Arc::clone(&unselected),
        });
        let disc = reg
            .handle_request(
                &json!({ "action": "disconnect", "providerId": "powercontext", "targets": ["pi"] }),
                false,
                Some(host),
            )
            .await;
        assert_eq!(disc["agentsJob"]["status"], "running");

        let mut done = json!({});
        for _ in 0..50 {
            tokio::task::yield_now().await;
            done = reg
                .handle_request(
                    &json!({ "action": "connectPoll", "providerId": "powercontext" }),
                    false,
                    None,
                )
                .await;
            if done["agentsJob"]["status"] != "running" {
                break;
            }
        }
        assert_eq!(done["agentsJob"]["status"], "done");
        assert_eq!(*unselected.lock(), vec![ext_path]);
    }

    #[tokio::test]
    async fn everme_node_env_helpers_and_http_checksum_verification() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let home = tempfile::tempdir().unwrap();
        let mut env = BTreeMap::from([("PATH".to_string(), "/usr/bin".to_string())]);
        with_everme_node(&mut env, home.path());
        assert_eq!(env["PATH"], "/usr/bin");
        assert!(!env.contains_key("npm_config_prefix"));

        std::fs::create_dir_all(everme_node_bin_dir(home.path())).unwrap();
        with_everme_node(&mut env, home.path());
        assert!(
            env["PATH"].starts_with(
                &everme_node_bin_dir(home.path())
                    .to_string_lossy()
                    .into_owned()
            )
        );
        assert_eq!(
            env["npm_config_prefix"],
            everme_node_dir(home.path()).to_string_lossy().into_owned()
        );

        let mut agent_env = BTreeMap::from([("PATH".to_string(), "/usr/bin".to_string())]);
        append_everme_node_to_path(&mut agent_env, home.path());
        assert!(agent_env["PATH"].starts_with("/usr/bin"));
        assert!(
            agent_env["PATH"].ends_with(
                &everme_node_bin_dir(home.path())
                    .to_string_lossy()
                    .into_owned()
            )
        );

        // Serve a fake archive over loopback HTTP and verify checksum mismatch fails closed
        // and leaves no `~/.everme/node` behind.
        let home2 = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 1024];
                drop(sock.read(&mut buf).await);
                let body = b"corrupt-archive-bytes";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                drop(sock.write_all(resp.as_bytes()).await);
                drop(sock.write_all(body).await);
            }
        });

        let build = NodeBuild {
            name: "node-v22.23.4-test".to_string(),
            archive: "node-v22.23.4-test.tar.gz".to_string(),
        };
        let expected_sha = hex::encode(Sha256::digest(b"different-bytes"));
        let mirror = format!("http://{addr}");
        let err = download_and_install_node(home2.path(), &build, &expected_sha, &[mirror])
            .await
            .expect_err("checksum mismatch must fail");
        assert!(err.contains("does not match the pinned checksum"), "{err}");
        assert!(!everme_node_dir(home2.path()).exists());
        drop(server.await);
    }
}
