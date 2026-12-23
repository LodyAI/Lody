use super::*;
use crate::managed_profile::process_lease::{
    reconcile_profile_processes, register_profile_process,
};
use crate::managed_profile::storage::{ProfileOwner, owner_identity, write_json_atomic};
use lody_ports::AgentConfigRecord;
use serde_json::json;
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use tempfile::TempDir;

fn unwrap_agent(p: ResolvedManagedProfile) -> ResolvedAgentProfile {
    match p {
        ResolvedManagedProfile::AgentOauth(a) => a,
        ResolvedManagedProfile::Codex(_) => panic!("expected AgentOauth"),
    }
}

fn claude_cfg(id: &str) -> AgentConfigRecord {
    AgentConfigRecord {
        id: id.to_string(),
        cli_type: "builtin".to_string(),
        agent_type: "claude".to_string(),
        name: format!("Claude {id}"),
        env: BTreeMap::new(),
        custom_acp: None,
        runtime_overrides: None,
    }
}

fn codex_cfg(id: &str) -> AgentConfigRecord {
    AgentConfigRecord {
        id: id.to_string(),
        cli_type: "builtin".to_string(),
        agent_type: "codex".to_string(),
        name: format!("Codex {id}"),
        env: BTreeMap::new(),
        custom_acp: None,
        runtime_overrides: None,
    }
}

#[cfg(unix)]
fn write_fake_claude_script(dir: &Path, name: &str, body: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join(name);
    fs::write(&path, body).expect("write fake claude script");
    fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).expect("chmod script");
    path
}

#[test]
fn owner_identity_matches_ts_sha256_contract() {
    let owner = ProfileOwner {
        workspace_id: "ws-1".to_string(),
        machine_id: "m-1".to_string(),
        config_id: "cfg-1".to_string(),
    };
    let hash = owner_identity(&owner);
    use sha2::{Digest, Sha256};
    let expected = hex::encode(Sha256::digest(br#"["ws-1","m-1","cfg-1"]"#));
    assert_eq!(hash, expected);
    assert_eq!(hash.len(), 64);
}

#[test]
fn claude_profile_lifecycle_isolation_and_fail_closed_logout() {
    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let profile_id_a = "11111111-1111-4111-8111-111111111111";
    let profile_id_b = "22222222-2222-4222-8222-222222222222";

    let raw_a = json!({
        "id": "cfg-claude-a",
        "cliType": "builtin",
        "agentType": "claude",
        "profileSharedAssets": false,
        "accountProfile": {
            "mode": "oauth",
            "profileId": profile_id_a
        }
    });
    let raw_b = json!({
        "id": "cfg-claude-b",
        "cliType": "builtin",
        "agentType": "claude",
        "accountProfile": {
            "mode": "oauth",
            "profileId": profile_id_b
        }
    });
    let raw_default = json!({
        "id": "cfg-claude-default",
        "cliType": "builtin",
        "agentType": "claude"
    });

    let cfg_a = claude_cfg("cfg-claude-a");
    let cfg_b = claude_cfg("cfg-claude-b");
    let cfg_default = claude_cfg("cfg-claude-default");

    let binding_a = parse_provider_account_binding(&raw_a).expect("parse binding a");
    let binding_b = parse_provider_account_binding(&raw_b).expect("parse binding b");
    let binding_default =
        parse_provider_account_binding(&raw_default).expect("parse binding default");

    // 1. Default account provider resolves to None (uses default account).
    assert!(
        resolve_profile_for_provider(
            &data_dir,
            "local",
            "m1",
            &cfg_default,
            &binding_default,
            false
        )
        .expect("default resolves")
        .is_none()
    );

    // 2. Bound provider cannot launch a session before sign-in (allow_pending = false).
    let err = resolve_profile_for_provider(&data_dir, "local", "m1", &cfg_a, &binding_a, false)
        .expect_err("pending profile must fail closed for session launch");
    assert!(
        err.message.contains("not been authenticated") || err.message.contains("Sign in"),
        "unexpected pending error: {}",
        err.message
    );

    // 3. Auth / probe path (allow_pending = true) provisions the isolated profile.
    let profile_a = unwrap_agent(
        resolve_profile_for_provider(&data_dir, "local", "m1", &cfg_a, &binding_a, true)
            .expect("provision a")
            .expect("profile a"),
    );
    assert!(profile_a.home.is_dir());
    let store = AgentProfileStore::from_data_dir(&data_dir);
    assert!(!store.is_ready(&profile_a).expect("is_ready a"));

    // Also provision and mark ready a second bound profile B to verify deletion of A preserves B.
    let profile_b = unwrap_agent(
        resolve_profile_for_provider(&data_dir, "local", "m1", &cfg_b, &binding_b, true)
            .expect("provision b")
            .expect("profile b"),
    );
    store.mark_ready(&profile_b).expect("mark b ready");
    fs::write(profile_b.home.join(".credentials.json"), r#"{"token":"b"}"#)
        .expect("write fake cred b");

    // 4. Mark A ready after sign-in -> now session launch succeeds.
    store.mark_ready(&profile_a).expect("mark a ready");
    assert!(store.is_ready(&profile_a).expect("is_ready a after mark"));
    fs::write(profile_a.home.join(".credentials.json"), r#"{"token":"a"}"#)
        .expect("write fake cred a");

    let ready_a = unwrap_agent(
        resolve_profile_for_provider(&data_dir, "local", "m1", &cfg_a, &binding_a, false)
            .expect("ready profile a resolves")
            .expect("profile a"),
    );
    assert_eq!(ready_a.home, profile_a.home);

    // 5. Isolated environment strips inherited Claude/Anthropic auth vars and dangerous loader vars,
    // sets CLAUDE_CONFIG_DIR to the profile home, and preserves CLAUDE_CODE_EXECUTABLE & PATH.
    let mut inherited = BTreeMap::new();
    inherited.insert("PATH".to_string(), "/usr/bin:/bin".to_string());
    inherited.insert("ANTHROPIC_API_KEY".to_string(), "sk-ant-host".to_string());
    inherited.insert(
        "CLAUDE_CODE_OAUTH_TOKEN".to_string(),
        "tok-host".to_string(),
    );
    inherited.insert(
        "DYLD_INSERT_LIBRARIES".to_string(),
        "/tmp/evil.dylib".to_string(),
    );
    inherited.insert("NODE_OPTIONS".to_string(), "--require=/tmp/x".to_string());
    inherited.insert(
        "CLAUDE_CODE_EXECUTABLE".to_string(),
        "/opt/claude/bin/claude".to_string(),
    );
    let isolated = prepare_profile_env(&ready_a, &inherited);
    assert_eq!(
        isolated.get("CLAUDE_CONFIG_DIR").map(String::as_str),
        Some(ready_a.home_string().as_str())
    );
    assert!(!isolated.contains_key("ANTHROPIC_API_KEY"));
    assert!(!isolated.contains_key("CLAUDE_CODE_OAUTH_TOKEN"));
    assert!(!isolated.contains_key("DYLD_INSERT_LIBRARIES"));
    assert!(!isolated.contains_key("NODE_OPTIONS"));
    assert_eq!(
        isolated.get("CLAUDE_CODE_EXECUTABLE").map(String::as_str),
        Some("/opt/claude/bin/claude")
    );
    assert_eq!(
        isolated.get("PATH").map(String::as_str),
        Some("/usr/bin:/bin")
    );

    // 6. Fail-closed logout: if logout callback returns an error, home/ stays intact.
    let logout_err = store
        .remove_with_logout(&profile_a, |_, _| {
            Err(PortError::new(
                PortErrorKind::Internal,
                "fake logout failed",
            ))
        })
        .expect_err("logout failure must fail closed");
    assert!(logout_err.message.contains("fake logout failed"));
    assert!(profile_a.home.join(".credentials.json").exists());

    // 7. Succeeding fake `claude auth logout` wipes A's home/ and marks credentialsRemoved,
    // while leaving B's credentials untouched.
    #[cfg(unix)]
    {
        let log_file = tmp.path().join("logout.log");
        let fake_claude = write_fake_claude_script(
            tmp.path(),
            "fake-claude",
            &format!(
                "#!/bin/sh\nprintf '%s|%s\\n' \"$CLAUDE_CONFIG_DIR\" \"$*\" > '{}'\nexit 0\n",
                log_file.display()
            ),
        );
        let removed = store
            .remove_with_logout(&profile_a, |p, lease| {
                let mut env = BTreeMap::new();
                env.insert("PATH".to_string(), "/usr/bin:/bin".to_string());
                run_claude_profile_logout(Some(&fake_claude), &env, p, lease)
            })
            .expect("logout succeeds");
        assert!(removed);
        let logged = fs::read_to_string(&log_file).expect("read logout log");
        assert!(
            logged.contains(&profile_a.home_string()),
            "logout must receive profile CLAUDE_CONFIG_DIR: {logged}"
        );
        assert!(
            logged.contains("auth logout"),
            "logout must invoke `auth logout`: {logged}"
        );
        assert!(!profile_a.home.exists(), "profile A home must be wiped");
        assert!(
            profile_b.home.join(".credentials.json").exists(),
            "profile B credentials must remain intact"
        );
    }
}

#[test]
fn process_lease_blocks_removal_while_live_and_allows_after_exit() {
    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let profile_id = "33333333-3333-4333-8333-333333333333";
    let raw = json!({
        "id": "cfg-lease",
        "cliType": "builtin",
        "agentType": "claude",
        "accountProfile": { "mode": "oauth", "profileId": profile_id }
    });
    let cfg = claude_cfg("cfg-lease");
    let binding = parse_provider_account_binding(&raw).expect("binding");
    let profile = unwrap_agent(
        resolve_profile_for_provider(&data_dir, "local", "m1", &cfg, &binding, true)
            .expect("resolve")
            .expect("profile"),
    );
    let store = AgentProfileStore::from_data_dir(&data_dir);
    store.mark_ready(&profile).expect("mark ready");

    // Register a live lease with our own PID -> removal is deferred.
    let mut lease = register_profile_process(&profile.profile_dir, false, false, "agent account")
        .expect("register lease");
    lease.record_native_pid(std::process::id());
    assert!(
        !reconcile_profile_processes(&profile.profile_dir).expect("reconcile"),
        "live PID lease must keep profile non-idle"
    );

    let removed_while_live = store
        .remove_with_logout(&profile, |_, _| Ok(()))
        .expect("removal deferred while active");
    assert!(!removed_while_live);
    assert!(profile.home.exists());

    // Simulate the process exiting by abandoning the live test lease and recording an exited child PID.
    lease.abandon_before_spawn();
    let mut child = Command::new("sh")
        .args(["-c", "exit 0"])
        .spawn()
        .expect("spawn short-lived child");
    let exited_pid = child.id();
    child.wait().expect("wait short-lived child");
    let mut exited_lease =
        register_profile_process(&profile.profile_dir, true, true, "agent account")
            .expect("register exited lease");
    exited_lease.record_native_pid(exited_pid);
    exited_lease.release();

    assert!(
        reconcile_profile_processes(&profile.profile_dir).expect("reconcile after"),
        "exited PID lease must leave profile idle"
    );

    let removed_after = store
        .remove_with_logout(&profile, |_, _| Ok(()))
        .expect("removal succeeds after exit");
    assert!(removed_after);
    assert!(!profile.home.exists());
}

#[test]
fn missing_bound_account_reference_fails_closed_with_ts_error() {
    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let profile_id = "44444444-4444-4444-8444-444444444444";

    let raw_bound = json!({
        "id": "cfg-bound",
        "cliType": "builtin",
        "agentType": "claude",
        "accountProfile": { "mode": "oauth", "profileId": profile_id }
    });
    let cfg = claude_cfg("cfg-bound");
    let binding_bound = parse_provider_account_binding(&raw_bound).expect("binding");
    resolve_profile_for_provider(&data_dir, "local", "m1", &cfg, &binding_bound, true)
        .expect("provision");

    // Now the provider config arrives WITHOUT `accountProfile` (e.g. stripped/corrupted).
    let empty_binding = ProviderAccountBinding::default();
    let err = resolve_profile_for_provider(&data_dir, "local", "m1", &cfg, &empty_binding, false)
        .expect_err("missing account reference must fail closed");
    assert_eq!(
        err.message,
        "This provider account reference is missing; restore its configuration"
    );

    // Also verify missing Codex account reference via codex-profiles binding marker.
    let codex = codex_cfg("cfg-codex-bound");
    let codex_owner = ProfileOwner {
        workspace_id: "local".to_string(),
        machine_id: "m1".to_string(),
        config_id: "cfg-codex-bound".to_string(),
    };
    let codex_dir = data_dir.join("codex-profiles");
    fs::create_dir_all(&codex_dir).expect("create codex-profiles");
    write_json_atomic(
        &codex_dir,
        &format!("binding-{}.json", owner_identity(&codex_owner)),
        &json!({
            "version": 1,
            "workspaceId": "local",
            "machineId": "m1",
            "configId": "cfg-codex-bound",
            "profileId": "55555555-5555-4555-8555-555555555555",
            "boundAt": 1700000000000i64
        }),
    )
    .expect("write codex binding marker");
    let err = resolve_profile_for_provider(&data_dir, "local", "m1", &codex, &empty_binding, false)
        .expect_err("missing codex reference must fail closed");
    assert_eq!(
        err.message,
        "This Codex provider account reference is missing; restore its configuration"
    );
}

#[test]
fn codex_chatgpt_and_api_key_profiles_fail_closed_before_auth_and_work_after() {
    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let codex = codex_cfg("cfg-codex-chatgpt");

    // 1. ChatGPT mode: unauthenticated fails closed (never falls back to default account).
    let raw_chatgpt = json!({
        "id": "cfg-codex-chatgpt",
        "cliType": "builtin",
        "agentType": "codex",
        "codexAuth": {
            "mode": "chatgpt",
            "profileId": "66666666-6666-4666-8666-666666666666"
        }
    });
    let binding_chatgpt = parse_provider_account_binding(&raw_chatgpt).expect("parse chatgpt");
    let err =
        resolve_profile_for_provider(&data_dir, "local", "m1", &codex, &binding_chatgpt, false)
            .expect_err("unauthenticated codexAuth chatgpt must fail closed");
    assert_eq!(err.code, PortErrorKind::Conflict.into());

    let ResolvedManagedProfile::Codex(chatgpt_profile) =
        resolve_profile_for_provider(&data_dir, "local", "m1", &codex, &binding_chatgpt, true)
            .expect("provision chatgpt")
            .expect("chatgpt profile")
    else {
        panic!("expected Codex profile");
    };
    let store = codex_store::CodexProfileStore::from_data_dir(&data_dir);
    store
        .mark_chatgpt_ready(&chatgpt_profile)
        .expect("mark chatgpt ready");
    let ready =
        resolve_profile_for_provider(&data_dir, "local", "m1", &codex, &binding_chatgpt, false)
            .expect("ready chatgpt resolves")
            .expect("profile");
    let inherited = BTreeMap::from([
        ("PATH".to_string(), "/usr/bin:/bin".to_string()),
        ("OPENAI_API_KEY".to_string(), "sk-host-leak".to_string()),
        ("CODEX_API_KEY".to_string(), "sk-codex-leak".to_string()),
        ("CODEX_PATH".to_string(), "/opt/codex/bin/codex".to_string()),
    ]);
    let isolated = prepare_managed_profile_env(&ready, &inherited, None, None);
    assert_eq!(
        isolated.get("CODEX_HOME").map(String::as_str),
        Some(chatgpt_profile.home_string().as_str())
    );
    assert!(!isolated.contains_key("OPENAI_API_KEY"));
    assert!(!isolated.contains_key("CODEX_API_KEY"));
    assert_eq!(
        isolated.get("CODEX_PATH").map(String::as_str),
        Some("/opt/codex/bin/codex")
    );
    let parsed_cfg: Value =
        serde_json::from_str(isolated.get("CODEX_CONFIG").expect("CODEX_CONFIG"))
            .expect("parse CODEX_CONFIG");
    assert_eq!(parsed_cfg["forced_login_method"], "chatgpt");
    assert_eq!(parsed_cfg["model_provider"], "openai");

    // 2. API-key mode + loopback credential broker + custom baseUrl + reconciliation cleanup.
    let codex_api = codex_cfg("cfg-codex-apikey");
    let fake_upstream = std::net::TcpListener::bind("127.0.0.1:0").expect("bind fake upstream");
    let upstream_addr = fake_upstream.local_addr().expect("upstream addr");
    let upstream_handle = std::thread::spawn(move || {
        use std::io::{BufRead, BufReader, Write};
        if let Ok((mut s, _)) = fake_upstream.accept() {
            let mut reader = BufReader::new(s.try_clone().expect("clone"));
            let mut req_line = String::new();
            drop(reader.read_line(&mut req_line));
            let mut saw_auth = String::new();
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 || line.trim().is_empty() {
                    break;
                }
                if let Some((k, v)) = line.split_once(':')
                    && k.trim().eq_ignore_ascii_case("authorization")
                {
                    saw_auth = v.trim().to_string();
                }
            }
            let body = json!({"models": ["gpt-5.4"], "auth": saw_auth}).to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            drop(s.write_all(resp.as_bytes()));
        }
    });

    let base_url = format!("http://127.0.0.1:{}", upstream_addr.port());
    let raw_apikey = json!({
        "id": "cfg-codex-apikey",
        "cliType": "builtin",
        "agentType": "codex",
        "codexAuth": {
            "mode": "api-key",
            "profileId": "77777777-7777-4777-8777-777777777777",
            "baseUrl": base_url
        }
    });
    let binding_apikey = parse_provider_account_binding(&raw_apikey).expect("parse api-key");
    let ResolvedManagedProfile::Codex(api_profile) =
        resolve_profile_for_provider(&data_dir, "local", "m1", &codex_api, &binding_apikey, true)
            .expect("provision api-key")
            .expect("api-key profile")
    else {
        panic!("expected Codex profile");
    };

    let fake_secret = "sk-synthetic-codex-secret-123";
    store
        .with_api_key_candidate(&api_profile, fake_secret, |candidate| {
            assert_eq!(candidate, fake_secret);
            Ok(())
        })
        .expect("commit api key generation");
    assert_eq!(
        store.api_key(&api_profile).expect("read api key"),
        fake_secret
    );

    let mut broker =
        codex_broker::CodexCredentialBroker::start(&base_url, fake_secret).expect("start broker");
    let api_env = prepare_managed_profile_env(
        &ResolvedManagedProfile::Codex(api_profile.clone()),
        &inherited,
        Some(broker.base_url.as_str()),
        Some(broker.capability.as_str()),
    );
    assert_eq!(
        api_env.get("LODY_CODEX_API_KEY").map(String::as_str),
        Some(broker.capability.as_str())
    );
    assert_ne!(
        api_env.get("LODY_CODEX_API_KEY").map(String::as_str),
        Some(fake_secret),
        "child env must never contain real upstream API key"
    );

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio rt");
    rt.block_on(async {
        let client = reqwest::Client::new();
        let unauth = client
            .get(format!("{}/models", broker.base_url))
            .header("authorization", "Bearer wrong-token")
            .send()
            .await
            .expect("unauth request");
        assert_eq!(unauth.status().as_u16(), 401);

        let disallowed = client
            .get(format!("{}/v1/secret", broker.base_url))
            .header(
                "authorization",
                format!("Bearer {}", broker.capability.as_str()),
            )
            .send()
            .await
            .expect("disallowed path");
        assert_eq!(disallowed.status().as_u16(), 404);

        let ok = client
            .get(format!("{}/models", broker.base_url))
            .header(
                "authorization",
                format!("Bearer {}", broker.capability.as_str()),
            )
            .send()
            .await
            .expect("valid /models");
        assert_eq!(ok.status().as_u16(), 200);
        let body: Value = ok.json().await.expect("parse json");
        assert_eq!(body["auth"], format!("Bearer {fake_secret}"));
    });
    broker.close();
    upstream_handle.join().expect("join upstream");

    let needs_retry = reconcile_workspace_profiles(
        &data_dir,
        "local",
        "m1",
        || {
            Ok(BTreeMap::from([(
                "cfg-codex-chatgpt".to_string(),
                raw_chatgpt.clone(),
            )]))
        },
        |_, _| Ok(()),
        |_, _| Ok(()),
    )
    .expect("reconcile codex profiles");
    assert!(!needs_retry);
    assert!(
        store.api_key(&api_profile).is_err(),
        "removed API-key profile secret must be gone"
    );
    assert!(
        store
            .is_ready(&chatgpt_profile)
            .expect("chatgpt still ready"),
        "other Codex account must stay intact"
    );
}

#[test]
fn ts_and_rust_on_disk_profile_interop() {
    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let profile_id = "88888888-8888-4888-8888-888888888888";
    let workspace_id = "e2ee_ws_interop";
    let machine_id = "machine-interop";
    let config_id = "cfg-ts-created";

    // Simulate TS `AgentProfileStore` writing a ready profile on disk (exact `ProfileRecordSchema` + `BindingSchema`).
    let profiles_root = data_dir.join("agent-profiles");
    let agent_root = profiles_root.join("claude");
    let profile_dir = agent_root.join(profile_id);
    let home_dir = profile_dir.join("home");
    fs::create_dir_all(&home_dir).expect("create ts home");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&profiles_root, fs::Permissions::from_mode(0o700)).expect("chmod root");
        fs::set_permissions(&agent_root, fs::Permissions::from_mode(0o700)).expect("chmod agent");
        fs::set_permissions(&profile_dir, fs::Permissions::from_mode(0o700))
            .expect("chmod profile");
        fs::set_permissions(&home_dir, fs::Permissions::from_mode(0o700)).expect("chmod home");
    }

    let owner = ProfileOwner {
        workspace_id: workspace_id.to_string(),
        machine_id: machine_id.to_string(),
        config_id: config_id.to_string(),
    };
    write_json_atomic(
        &profile_dir,
        "profile.json",
        &json!({
            "version": 1,
            "workspaceId": workspace_id,
            "machineId": machine_id,
            "configId": config_id,
            "agentType": "claude",
            "profile": {
                "mode": "oauth",
                "profileId": profile_id
            },
            "state": "ready"
        }),
    )
    .expect("write ts profile.json");
    write_json_atomic(
        &profiles_root,
        &format!("binding-{}.json", owner_identity(&owner)),
        &json!({
            "agentType": "claude",
            "profileId": profile_id
        }),
    )
    .expect("write ts binding marker");

    // Rust resolves the TS-created profile in an encrypted workspace without re-signing in.
    let raw = json!({
        "id": config_id,
        "cliType": "builtin",
        "agentType": "claude",
        "accountProfile": { "mode": "oauth", "profileId": profile_id }
    });
    let cfg = claude_cfg(config_id);
    let binding = parse_provider_account_binding(&raw).expect("binding");
    let resolved = unwrap_agent(
        resolve_profile_for_provider(&data_dir, workspace_id, machine_id, &cfg, &binding, false)
            .expect("rust resolves ts profile")
            .expect("profile"),
    );
    assert_eq!(resolved.profile.profile_id, profile_id);
    assert_eq!(
        resolved.home,
        fs::canonicalize(&home_dir).unwrap_or(home_dir)
    );

    // Verify Rust-written profile.json schema is readable by TS (`ProfileRecordSchema`).
    let profile_id_rust = "99999999-9999-4999-8999-999999999999";
    let raw_rust = json!({
        "id": "cfg-rust-created",
        "cliType": "builtin",
        "agentType": "claude",
        "accountProfile": { "mode": "oauth", "profileId": profile_id_rust }
    });
    let cfg_rust = claude_cfg("cfg-rust-created");
    let binding_rust = parse_provider_account_binding(&raw_rust).expect("binding rust");
    let rust_profile = unwrap_agent(
        resolve_profile_for_provider(
            &data_dir,
            "local",
            machine_id,
            &cfg_rust,
            &binding_rust,
            true,
        )
        .expect("rust creates profile")
        .expect("rust profile"),
    );
    let store = AgentProfileStore::from_data_dir(&data_dir);
    store
        .mark_ready(&rust_profile)
        .expect("mark rust profile ready");

    let on_disk: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(agent_root.join(profile_id_rust).join("profile.json"))
            .expect("read rust profile.json"),
    )
    .expect("parse rust profile.json");
    assert_eq!(on_disk["version"], 1);
    assert_eq!(on_disk["profile"]["mode"], "oauth");
    assert_eq!(on_disk["profile"]["profileId"], profile_id_rust);
    assert_eq!(on_disk["workspaceId"], "local");
    assert_eq!(on_disk["machineId"], machine_id);
    assert_eq!(on_disk["configId"], "cfg-rust-created");
    assert_eq!(on_disk["agentType"], "claude");
    assert_eq!(on_disk["state"], "ready");
}

#[cfg(unix)]
#[test]
fn shared_host_assets_sync_and_cleanup() {
    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let host_home = tmp.path().join("host-home");
    fs::create_dir_all(host_home.join(".claude").join("skills")).expect("create host skills");
    fs::write(host_home.join(".claude").join("CLAUDE.md"), "# host rules")
        .expect("write CLAUDE.md");

    let profile_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let raw = json!({
        "id": "cfg-assets",
        "cliType": "builtin",
        "agentType": "claude",
        "profileSharedAssets": true,
        "accountProfile": {
            "mode": "oauth",
            "profileId": profile_id
        }
    });
    let cfg = claude_cfg("cfg-assets");
    let binding = parse_provider_account_binding(&raw).expect("binding");
    let mut profile = unwrap_agent(
        resolve_profile_for_provider(&data_dir, "local", "m1", &cfg, &binding, true)
            .expect("provision")
            .expect("profile"),
    );

    sync_claude_shared_assets(&profile, &host_home);
    assert!(profile.home.join("CLAUDE.md").is_symlink());
    assert!(profile.home.join("skills").is_symlink());
    assert!(!profile.home.join("commands").exists());

    // Disabling shareHostAssets cleans up the Lody symlinks.
    profile.share_host_assets = false;
    sync_claude_shared_assets(&profile, &host_home);
    assert!(!profile.home.exists() || !profile.home.join("CLAUDE.md").exists());
    assert!(!profile.home.join("skills").exists());
}

#[tokio::test]
async fn synced_turn_config_refuses_codex_auth_provider() {
    use lody_engine::LoroEngineHub;
    use lody_ports::{
        DataPlaneRoom, DataPlaneSyncPort, LoroMetaSessionInfo, LoroPendingUserTurn, MachineId,
        WorkspaceId,
    };
    use std::sync::Arc;

    let temp = TempDir::new().expect("tempdir");
    let ws = WorkspaceId("local".to_string());
    let mid = MachineId("m1".to_string());
    let hub = LoroEngineHub::open_dir(temp.path(), mid.clone()).expect("open hub");
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", "agent-cfg-codex-synced"], &json!(true)),
            (
                &["m", "agent-cfg-codex-synced"],
                &json!({
                    "id": "cfg-codex-synced",
                    "machineId": mid.0,
                    "name": "Codex Bound",
                    "cliType": "builtin",
                    "agentType": "codex",
                    "codexAuth": {
                        "mode": "chatgpt",
                        "profileId": "66666666-6666-4666-8666-666666666666"
                    }
                }),
            ),
        ],
    )
    .expect("seed codex provider");
    let dp: Arc<dyn DataPlaneSyncPort> = hub;
    let meta = LoroMetaSessionInfo {
        session_id: "s1".to_string(),
        machine_id: mid.0.clone(),
        owner_user_id: None,
        agent_config_id: Some("cfg-codex-synced".to_string()),
        cli_type: "builtin".to_string(),
        agent_type: "codex".to_string(),
        project_kind: None,
        local_project_id: None,
        local_project_path: None,
        use_worktree: false,
        is_worktree: false,
        project_branch: None,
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
    let turn = LoroPendingUserTurn {
        turn_id: "t1".to_string(),
        user_id: None,
        prompt: "hi".to_string(),
        input_blocks: Vec::new(),
        mcp_server_ids: Vec::new(),
        agent_config_id: None,
        cli_type: None,
        agent_type: None,
        mode_id: None,
        model_id: None,
        config_option_values: BTreeMap::new(),
        status: "pending".to_string(),
    };
    let err = crate::session_history_sink::resolve_loro_turn_config(&dp, &mid.0, &ws, &meta, &turn)
        .await
        .expect_err("synced turn resolution must refuse unauthenticated codexAuth provider");
    assert_eq!(err.code, PortErrorKind::Conflict.into());
}

#[test]
fn grok_and_minimax_profile_env_isolation_and_runtime_locator_restore() {
    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");

    // Grok
    let grok_id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    let grok_cfg = AgentConfigRecord {
        id: "cfg-grok".to_string(),
        cli_type: "builtin".to_string(),
        agent_type: "grok".to_string(),
        name: "Grok".to_string(),
        env: BTreeMap::new(),
        custom_acp: None,
        runtime_overrides: None,
    };
    let grok_binding = parse_provider_account_binding(&json!({
        "accountProfile": { "mode": "oauth", "profileId": grok_id }
    }))
    .expect("grok binding");
    let grok_profile = unwrap_agent(
        resolve_profile_for_provider(&data_dir, "local", "m1", &grok_cfg, &grok_binding, true)
            .expect("grok resolve")
            .expect("grok profile"),
    );

    let mut grok_inherited = BTreeMap::new();
    grok_inherited.insert("PATH".to_string(), "/usr/bin:/bin".to_string());
    grok_inherited.insert("GROK_API_KEY".to_string(), "grok-secret".to_string());
    grok_inherited.insert("XAI_API_KEY".to_string(), "xai-secret".to_string());
    grok_inherited.insert("DYLD_INSERT_LIBRARIES".to_string(), "/tmp/x".to_string());
    grok_inherited.insert("GROK_PATH".to_string(), "/opt/grok/bin/grok".to_string());
    grok_inherited.insert("GROK_DISABLE_AUTOUPDATER".to_string(), "1".to_string());

    let grok_env = prepare_profile_env(&grok_profile, &grok_inherited);
    assert_eq!(
        grok_env.get("GROK_HOME").map(String::as_str),
        Some(grok_profile.home_string().as_str())
    );
    assert!(!grok_env.contains_key("CLAUDE_CONFIG_DIR"));
    assert!(!grok_env.contains_key("GROK_API_KEY"));
    assert!(!grok_env.contains_key("XAI_API_KEY"));
    assert!(!grok_env.contains_key("DYLD_INSERT_LIBRARIES"));
    assert_eq!(
        grok_env.get("GROK_PATH").map(String::as_str),
        Some("/opt/grok/bin/grok")
    );
    assert_eq!(
        grok_env.get("GROK_DISABLE_AUTOUPDATER").map(String::as_str),
        Some("1")
    );

    // MiniMax
    let mm_id = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    let mm_cfg = AgentConfigRecord {
        id: "cfg-minimax".to_string(),
        cli_type: "builtin".to_string(),
        agent_type: "minimax".to_string(),
        name: "MiniMax".to_string(),
        env: BTreeMap::new(),
        custom_acp: None,
        runtime_overrides: None,
    };
    let mm_binding = parse_provider_account_binding(&json!({
        "accountProfile": { "mode": "oauth", "profileId": mm_id }
    }))
    .expect("minimax binding");
    let mm_profile = unwrap_agent(
        resolve_profile_for_provider(&data_dir, "local", "m1", &mm_cfg, &mm_binding, true)
            .expect("minimax resolve")
            .expect("minimax profile"),
    );

    let mut mm_inherited = BTreeMap::new();
    mm_inherited.insert("PATH".to_string(), "/usr/bin:/bin".to_string());
    mm_inherited.insert("MINIMAX_API_KEY".to_string(), "mm-secret".to_string());
    mm_inherited.insert(
        "MCODE_PROVIDER_API_KEY".to_string(),
        "mcode-secret".to_string(),
    );
    mm_inherited.insert("NODE_OPTIONS".to_string(), "--require=x".to_string());
    mm_inherited.insert("MINIMAX_CODE_PATH".to_string(), "/opt/mm/mcode".to_string());
    mm_inherited.insert(
        "MCODE_PATH".to_string(),
        lody_ports::AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD.to_string(),
    );
    mm_inherited.insert("MCODE_INSTALL_DIR".to_string(), "/opt/mm".to_string());

    let mm_env = prepare_profile_env(&mm_profile, &mm_inherited);
    assert_eq!(
        mm_env.get("MINIMAX_DATA_DIR").map(String::as_str),
        Some(mm_profile.home_string().as_str())
    );
    assert!(!mm_env.contains_key("CLAUDE_CONFIG_DIR"));
    assert!(!mm_env.contains_key("MINIMAX_API_KEY"));
    assert!(!mm_env.contains_key("MCODE_PROVIDER_API_KEY"));
    assert!(!mm_env.contains_key("NODE_OPTIONS"));
    assert_eq!(
        mm_env.get("MINIMAX_CODE_PATH").map(String::as_str),
        Some("/opt/mm/mcode")
    );
    assert!(
        !mm_env.contains_key("MCODE_PATH"),
        "legacy launch guard sentinel must not be restored"
    );
    assert_eq!(
        mm_env.get("MCODE_INSTALL_DIR").map(String::as_str),
        Some("/opt/mm")
    );
}

#[tokio::test]
async fn synced_start_resume_and_fork_isolate_env_and_hold_live_lease_until_exit() {
    use crate::test_support::{
        NoopArtifacts, NoopDiff, NoopHistory, NoopInbox, NoopProjects, NoopWorktree,
    };
    use lody_ports::{
        AcpEventSink, AcpForkRequest, AcpLauncherPort, AcpSessionPort, AcpSpawnSpec,
        ManagedArtifactSource, PermissionDecision, SteerVerdict,
    };
    use parking_lot::Mutex;
    use std::sync::Arc;

    struct RecordingPort {
        pid: Option<u32>,
    }
    impl AcpSessionPort for RecordingPort {
        fn acp_session_id(&self) -> &str {
            "acp-s1"
        }
        fn send_prompt(&self, _: &str) -> PortResult<()> {
            Ok(())
        }
        fn steer(&self, _: &str) -> PortResult<SteerVerdict> {
            Ok(SteerVerdict::Applied)
        }
        fn reply_permission(&self, _: &PermissionDecision) -> PortResult<()> {
            Ok(())
        }
        fn cancel_turn(&self) -> PortResult<()> {
            Ok(())
        }
        fn terminate(&self) -> PortResult<()> {
            Ok(())
        }
        fn process_id(&self) -> Option<u32> {
            self.pid
        }
    }

    struct RecordingAcp {
        captured_envs: Mutex<Vec<(&'static str, BTreeMap<String, String>)>>,
        spawn_pid: Mutex<Option<u32>>,
    }
    impl AcpLauncherPort for RecordingAcp {
        fn max_concurrent_starts(&self) -> usize {
            2
        }
        fn launch_session(
            &self,
            spec: &AcpSpawnSpec,
            _: Arc<dyn AcpEventSink>,
        ) -> PortResult<Box<dyn AcpSessionPort>> {
            self.captured_envs.lock().push(("start", spec.env.clone()));
            Ok(Box::new(RecordingPort {
                pid: *self.spawn_pid.lock(),
            }))
        }
        fn launch_session_strict_resume(
            &self,
            spec: &AcpSpawnSpec,
            _: Arc<dyn AcpEventSink>,
        ) -> PortResult<Box<dyn AcpSessionPort>> {
            self.captured_envs.lock().push(("resume", spec.env.clone()));
            Ok(Box::new(RecordingPort {
                pid: *self.spawn_pid.lock(),
            }))
        }
        fn launch_session_fork(
            &self,
            spec: &AcpSpawnSpec,
            _: &AcpForkRequest,
            _: Arc<dyn AcpEventSink>,
        ) -> PortResult<Box<dyn AcpSessionPort>> {
            self.captured_envs.lock().push(("fork", spec.env.clone()));
            Ok(Box::new(RecordingPort {
                pid: *self.spawn_pid.lock(),
            }))
        }
    }

    struct NoopSink;
    impl AcpEventSink for NoopSink {
        fn on_acp_event(&self, _: lody_ports::AcpInboundEvent) {}
    }

    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let profile_id = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    let cfg = claude_cfg("cfg-synced-claude");
    let binding = parse_provider_account_binding(&json!({
        "accountProfile": { "mode": "oauth", "profileId": profile_id }
    }))
    .expect("binding");
    let profile = unwrap_agent(
        resolve_profile_for_provider(&data_dir, "local", "m1", &cfg, &binding, true)
            .expect("provision")
            .expect("profile"),
    );
    let store = AgentProfileStore::from_data_dir(&data_dir);
    store.mark_ready(&profile).expect("mark ready");

    let acp = Arc::new(RecordingAcp {
        captured_envs: Mutex::new(Vec::new()),
        spawn_pid: Mutex::new(None),
    });
    let mid = lody_ports::MachineId("m1".to_string());
    let hub =
        lody_engine::LoroEngineHub::open_dir(tmp.path().join("engine").as_path(), mid.clone())
            .expect("open hub");
    let deps = crate::DaemonDependencies {
        machine_id: mid.clone(),
        identity: Arc::new(lody_ports::StaticMachineIdentity(mid)),
        default_cwd: tmp.path().to_path_buf(),
        shell_command: ("sh".to_string(), Vec::new()),
        agent_env_builder: Arc::new(|_| {
            BTreeMap::from([
                ("PATH".to_string(), "/usr/bin:/bin".to_string()),
                (
                    "ANTHROPIC_API_KEY".to_string(),
                    "sk-ant-host-leak".to_string(),
                ),
                (
                    "CLAUDE_CODE_OAUTH_TOKEN".to_string(),
                    "tok-host-leak".to_string(),
                ),
            ])
        }),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: lody_ports::StorageLeaseMode::OnlineHost,
        engine: Arc::new(lody_engine::RepoEngineClient::new(hub)),
        history: Arc::new(NoopHistory),
        inbox: Arc::new(NoopInbox),
        projects: Arc::new(NoopProjects),
        schedule_repo: Arc::new(lody_ports::UnavailableScheduleRepo),
        schedule_ledger: Arc::new(lody_ports::UnavailableScheduleLedger),
        automation_store: Arc::new(lody_ports::UnavailableAutomationStore),
        automation_sandbox: Arc::new(lody_ports::UnavailableAutomationSandbox),
        pr_poller_store: Arc::new(lody_ports::UnavailablePrPollerStore),
        github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
        diff_store: Arc::new(NoopDiff),
        artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
        acp: Arc::clone(&acp) as Arc<dyn AcpLauncherPort>,
        pty: Arc::new(lody_ports::UnavailablePtyPort),
        worktree: Arc::new(NoopWorktree),
        backend: None,
        clock: Arc::new(crate::SystemClock::new()),
        ids: Arc::new(crate::SystemIdGenerator::new()),
        storage_lease: None,
    };

    // 1. Spawn a real short-lived child (`sleep`) to simulate a live agent holding a lease.
    #[cfg(unix)]
    let mut live_child = Command::new("sh")
        .args(["-c", "sleep 30"])
        .spawn()
        .expect("spawn live child");
    #[cfg(unix)]
    {
        *acp.spawn_pid.lock() = Some(live_child.id());
    }

    let deps = Arc::new(deps);
    let sink: Arc<dyn AcpEventSink> = Arc::new(NoopSink);

    // Start
    let start_port = crate::kernel_action_exec::launch_loro_acp_session_port_with_policy(
        Arc::clone(&deps),
        cfg.clone(),
        Some(ResolvedManagedProfile::AgentOauth(profile.clone())),
        tmp.path().to_path_buf(),
        Vec::new(),
        None,
        None,
        Arc::clone(&sink),
        false,
        Vec::new(),
        crate::git_identity::GitIdentityEnvPatch::PreserveProcessEnv,
        None,
    )
    .await
    .expect("start launches");

    // While live_child is alive, deleting the provider via reconciliation defers removal and keeps home/.
    #[cfg(unix)]
    {
        let needs_retry = reconcile_workspace_agent_profiles(
            &data_dir,
            "local",
            "m1",
            || Ok(BTreeMap::new()),
            |_, _| Ok(()),
        )
        .expect("reconcile while live");
        assert!(
            needs_retry,
            "deletion during live session must defer removal"
        );
        assert!(
            profile.home.exists(),
            "home must stay intact while agent is live"
        );

        // Kill the live child, wait for exit, drop port -> next reconcile removes home/.
        live_child.kill().expect("kill live child");
        live_child.wait().expect("wait killed child");
        drop(start_port);

        let needs_retry_after = reconcile_workspace_agent_profiles(
            &data_dir,
            "local",
            "m1",
            || Ok(BTreeMap::new()),
            |_, _| Ok(()),
        )
        .expect("reconcile after exit");
        assert!(
            !needs_retry_after,
            "reconcile after exit must complete removal"
        );
        assert!(
            !profile.home.exists(),
            "home must be removed after agent exits"
        );
    }

    // Re-provision a fresh profile for resume + fork checks.
    let profile_id_2 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    let cfg_2 = claude_cfg("cfg-synced-claude-2");
    let binding_2 = parse_provider_account_binding(&json!({
        "accountProfile": { "mode": "oauth", "profileId": profile_id_2 }
    }))
    .expect("binding 2");
    let profile_2 = unwrap_agent(
        resolve_profile_for_provider(&data_dir, "local", "m1", &cfg_2, &binding_2, true)
            .expect("provision 2")
            .expect("profile 2"),
    );
    store.mark_ready(&profile_2).expect("mark ready 2");
    *acp.spawn_pid.lock() = None;

    // Resume
    let resume_port = crate::kernel_action_exec::launch_loro_acp_session_port_with_policy(
        Arc::clone(&deps),
        cfg_2.clone(),
        Some(ResolvedManagedProfile::AgentOauth(profile_2.clone())),
        tmp.path().to_path_buf(),
        Vec::new(),
        Some("acp-prev".to_string()),
        None,
        Arc::clone(&sink),
        true,
        Vec::new(),
        crate::git_identity::GitIdentityEnvPatch::PreserveProcessEnv,
        None,
    )
    .await
    .expect("resume launches");
    drop(resume_port);

    // Fork
    let fork_port = crate::session_fork::launch_pending_fork_port(
        Arc::clone(&deps),
        cfg_2.clone(),
        Some(ResolvedManagedProfile::AgentOauth(profile_2.clone())),
        tmp.path().to_path_buf(),
        Vec::new(),
        AcpForkRequest {
            source_session_id: "acp-parent".to_string(),
            fork_at_turn_id: None,
        },
        None,
        Arc::clone(&sink),
        Vec::new(),
        crate::git_identity::GitIdentityEnvPatch::PreserveProcessEnv,
        None,
    )
    .await
    .expect("fork launches");
    drop(fork_port);

    let captured = acp.captured_envs.lock();
    assert_eq!(captured.len(), 3);
    for (kind, env) in captured.iter() {
        let expected_home = if *kind == "start" {
            profile.home_string()
        } else {
            profile_2.home_string()
        };
        assert_eq!(
            env.get("CLAUDE_CONFIG_DIR").map(String::as_str),
            Some(expected_home.as_str()),
            "{kind} must launch with isolated CLAUDE_CONFIG_DIR"
        );
        assert!(
            !env.contains_key("ANTHROPIC_API_KEY"),
            "{kind} must strip host ANTHROPIC_API_KEY"
        );
        assert!(
            !env.contains_key("CLAUDE_CODE_OAUTH_TOKEN"),
            "{kind} must strip host CLAUDE_CODE_OAUTH_TOKEN"
        );
    }
}

#[test]
fn rpc_authenticate_works_for_bound_provider_with_host_env() {
    use crate::test_support::{NoopDiff, NoopHistory, NoopInbox, NoopProjects, NoopWorktree};
    use lody_engine::LoroEngineHub;
    use lody_ports::{
        AcpAuthenticateOutcome, AcpAuthenticateRequest, AcpAuthenticationProgress,
        AcpBinaryProgress, AcpCapabilityRefreshOutcome, AcpLauncherPort, AcpSessionPort,
        AcpSpawnSpec, ArtifactRegistryPort, DataPlaneSyncPort, InstalledArtifact, MachineId,
        ManagedArtifactSource, WorkspaceId,
    };
    use parking_lot::Mutex;
    use std::sync::Arc;

    struct FakeAuthArtifacts {
        seen_claude_config_dir: Mutex<Option<String>>,
    }
    impl ArtifactRegistryPort for FakeAuthArtifacts {
        fn source(&self) -> &ManagedArtifactSource {
            &ManagedArtifactSource::Disabled
        }
        fn is_builtin(&self, agent: &str) -> bool {
            agent == "claude"
        }
        fn resolve_acp_launch_spec(
            &self,
            _: &AgentConfigRecord,
            cwd: &Path,
            _: Vec<lody_ports::McpServerMount>,
        ) -> PortResult<AcpSpawnSpec> {
            Ok(AcpSpawnSpec {
                adapter_id: "claude".to_string(),
                command: PathBuf::from("true"),
                args: Vec::new(),
                env: BTreeMap::new(),
                cwd: cwd.to_path_buf(),
                mcp_mounts: Vec::new(),
                resume_session_id: None,
                session_config: None,
            })
        }
        fn ensure_installed(&self, _: &str, _: &str) -> PortResult<InstalledArtifact> {
            Err(PortError::new(PortErrorKind::Unavailable, "noop"))
        }
        fn authenticate_acp(
            &self,
            config: Option<&AgentConfigRecord>,
            request: &AcpAuthenticateRequest,
            _: &(dyn Fn(AcpAuthenticationProgress) + Send + Sync),
        ) -> PortResult<AcpAuthenticateOutcome> {
            *self.seen_claude_config_dir.lock() =
                config.and_then(|c| c.env.get("CLAUDE_CONFIG_DIR")).cloned();
            Ok(AcpAuthenticateOutcome {
                request_id: request.request_id.clone(),
                agent_type: "claude".to_string(),
                success: true,
                disposition: "authenticated".to_string(),
                auth_methods: None,
                auth_required: Some(false),
                capabilities_refreshed: None,
                error: None,
            })
        }
        fn probe_acp_capabilities(
            &self,
            cfg: &AgentConfigRecord,
            _: bool,
            _: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
        ) -> PortResult<AcpCapabilityRefreshOutcome> {
            Ok(AcpCapabilityRefreshOutcome {
                config_id: cfg.id.clone(),
                cli_type: "builtin".to_string(),
                agent_type: "claude".to_string(),
                success: true,
                auth_required: false,
                auth_methods: Vec::new(),
                modes: Vec::new(),
                models: Vec::new(),
                config_options: Vec::new(),
                observed_model_config_options: BTreeMap::new(),
                available_commands: Vec::new(),
                session_fork: false,
                acknowledged_steer: false,
                session_title: false,
                goal_actions: Vec::new(),
                rate_limits_query: false,
                source_version: "1".to_string(),
                error: None,
            })
        }
    }

    struct DummyAcp;
    impl AcpLauncherPort for DummyAcp {
        fn max_concurrent_starts(&self) -> usize {
            1
        }
        fn launch_session(
            &self,
            _: &AcpSpawnSpec,
            _: Arc<dyn lody_ports::AcpEventSink>,
        ) -> PortResult<Box<dyn AcpSessionPort>> {
            Err(PortError::new(PortErrorKind::Unavailable, "noop"))
        }
    }

    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let ws = WorkspaceId("ws-ordinary".to_string());
    let mid = MachineId("m1".to_string());
    let profile_id = "ffffffff-ffff-4fff-8fff-ffffffffffff";

    let hub = LoroEngineHub::open_dir(tmp.path().join("engine").as_path(), mid.clone())
        .expect("open hub");
    let saved_res = hub
        .control_machine_agents_with_capabilities(
            &ws,
            json!({
                "action": "save",
                "expectedRevision": null,
                "operationId": "00000000-0000-4000-8000-000000000001",
                "config": {
                    "id": "cfg-rpc-auth",
                    "machineId": mid.0,
                    "name": "Claude Bound RPC",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "env": {},
                    "accountProfile": { "mode": "oauth", "profileId": profile_id }
                },
                "_now": 1700000000000u64
            }),
            &["machineAgentConfig"],
        )
        .expect("save provider");
    assert_eq!(saved_res["ok"], true, "save provider failed: {saved_res}");

    let artifacts = Arc::new(FakeAuthArtifacts {
        seen_claude_config_dir: Mutex::new(None),
    });
    let deps = crate::DaemonDependencies {
        machine_id: mid.clone(),
        identity: Arc::new(lody_ports::StaticMachineIdentity(mid)),
        default_cwd: tmp.path().to_path_buf(),
        shell_command: ("sh".to_string(), Vec::new()),
        agent_env_builder: Arc::new(|_| BTreeMap::new()),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: lody_ports::StorageLeaseMode::OnlineHost,
        engine: Arc::new(lody_engine::RepoEngineClient::new(Arc::clone(&hub))),
        history: Arc::new(NoopHistory),
        inbox: Arc::new(NoopInbox),
        projects: Arc::new(NoopProjects),
        schedule_repo: Arc::new(lody_ports::UnavailableScheduleRepo),
        schedule_ledger: Arc::new(lody_ports::UnavailableScheduleLedger),
        automation_store: Arc::new(lody_ports::UnavailableAutomationStore),
        automation_sandbox: Arc::new(lody_ports::UnavailableAutomationSandbox),
        pr_poller_store: Arc::new(lody_ports::UnavailablePrPollerStore),
        github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
        diff_store: Arc::new(NoopDiff),
        artifacts: Arc::clone(&artifacts) as Arc<dyn ArtifactRegistryPort>,
        acp: Arc::new(DummyAcp),
        pty: Arc::new(lody_ports::UnavailablePtyPort),
        worktree: Arc::new(NoopWorktree),
        backend: None,
        clock: Arc::new(crate::SystemClock::new()),
        ids: Arc::new(crate::SystemIdGenerator::new()),
        storage_lease: None,
    };
    let mut rt = crate::DaemonRuntime::new(deps).with_data_plane(hub as Arc<dyn DataPlaneSyncPort>);
    rt.project_catalog_data_dir = Some(data_dir.clone());

    let host_env = BTreeMap::from([
        ("PATH".to_string(), "/usr/bin:/bin".to_string()),
        (
            "HOME".to_string(),
            tmp.path().to_string_lossy().into_owned(),
        ),
    ]);
    let resp = rt
        .provider_rpc(
            &ws,
            "machine/acp-authenticate",
            &json!({
                "requestId": "req-1",
                "action": "start",
                "configId": "cfg-rpc-auth"
            }),
            &host_env,
            &|_| {},
            &|_| {},
        )
        .expect("rpc authenticate must succeed for bound provider with host env");
    assert_eq!(resp["disposition"], "authenticated");
    assert_eq!(resp["capabilitiesRefreshed"], true);
    let seen_dir = artifacts
        .seen_claude_config_dir
        .lock()
        .clone()
        .expect("authenticate_acp must receive CLAUDE_CONFIG_DIR");
    assert!(
        seen_dir.contains(profile_id),
        "CLAUDE_CONFIG_DIR must point to bound profile: {seen_dir}"
    );
}

#[test]
fn ts_encoded_legacy_guards_are_stripped_on_read_for_all_four_agents() {
    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");

    // Exact rows produced by TS `encodeAgentAccountProfileConfig` (`packages/shared/src/agent-account-profile.ts`).
    let fixtures = [
        (
            "cfg-ts-claude",
            json!({
                "id": "cfg-ts-claude",
                "machineId": "m1",
                "name": "TS Claude",
                "cliType": "builtin",
                "agentType": "claude",
                "env": {},
                "accountProfile": { "mode": "oauth", "profileId": "10101010-1010-4010-8010-101010101010" },
                "runtimeOverrides": { "claudeCodeExecutable": "\0lody-account-profile-v1" }
            }),
        ),
        (
            "cfg-ts-grok",
            json!({
                "id": "cfg-ts-grok",
                "machineId": "m1",
                "name": "TS Grok",
                "cliType": "builtin",
                "agentType": "grok",
                "env": {},
                "accountProfile": { "mode": "oauth", "profileId": "20202020-2020-4020-8020-202020202020" },
                "runtimeOverrides": { "grokPath": "\0lody-account-profile-v1" }
            }),
        ),
        (
            "cfg-ts-minimax",
            json!({
                "id": "cfg-ts-minimax",
                "machineId": "m1",
                "name": "TS MiniMax",
                "cliType": "builtin",
                "agentType": "minimax",
                "env": { "MINIMAX_CODE_PATH": "\0lody-account-profile-v1" },
                "accountProfile": { "mode": "oauth", "profileId": "30303030-3030-4030-8030-303030303030" }
            }),
        ),
        (
            "cfg-ts-codex",
            json!({
                "id": "cfg-ts-codex",
                "machineId": "m1",
                "name": "TS Codex",
                "cliType": "builtin",
                "agentType": "codex",
                "env": {},
                "codexAuth": { "mode": "chatgpt", "profileId": "40404040-4040-4040-8040-404040404040" },
                "runtimeOverrides": { "codexPath": "\0lody-codex-profile-v1" }
            }),
        ),
    ];

    for (id, raw) in fixtures {
        let cfg = crate::acp_helpers::parse_agent_config_record(id, &raw);
        assert!(
            cfg.runtime_overrides.is_none(),
            "{id}: legacy guard must be stripped from runtime_overrides"
        );
        assert!(
            cfg.env.is_empty(),
            "{id}: legacy guard must be stripped from env"
        );
        let binding = parse_provider_account_binding(&raw).expect("binding");
        let resolved = resolve_profile_for_provider(&data_dir, "local", "m1", &cfg, &binding, true)
            .expect("TS-encoded guarded row must resolve cleanly");
        assert!(resolved.is_some(), "{id}: expected resolved profile");
        let stripped = lody_ports::strip_managed_profile_legacy_guards(&raw);
        let re_encoded = lody_ports::encode_managed_profile_legacy_guards(&stripped);
        match cfg.agent_type.as_str() {
            "claude" => assert_eq!(
                re_encoded["runtimeOverrides"]["claudeCodeExecutable"],
                "\0lody-account-profile-v1"
            ),
            "grok" => assert_eq!(
                re_encoded["runtimeOverrides"]["grokPath"],
                "\0lody-account-profile-v1"
            ),
            "minimax" => assert_eq!(
                re_encoded["env"]["MINIMAX_CODE_PATH"],
                "\0lody-account-profile-v1"
            ),
            "codex" => assert_eq!(
                re_encoded["runtimeOverrides"]["codexPath"],
                "\0lody-codex-profile-v1"
            ),
            _ => unreachable!(),
        }
    }
}

#[test]
fn reconcile_preserves_pending_setup_and_unparseable_account_profile_rows() {
    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let profile_id = "50505050-5050-4050-8050-505050505050";
    let cfg = claude_cfg("cfg-unparseable");
    let binding = parse_provider_account_binding(&json!({
        "accountProfile": { "mode": "oauth", "profileId": profile_id }
    }))
    .expect("binding");
    let ResolvedManagedProfile::AgentOauth(profile) =
        resolve_profile_for_provider(&data_dir, "local", "m1", &cfg, &binding, true)
            .expect("provision")
            .expect("profile")
    else {
        panic!("expected AgentOauth");
    };
    AgentProfileStore::from_data_dir(&data_dir)
        .mark_ready(&profile)
        .expect("mark ready");

    // Live config row exists for cfg-unparseable, but its accountProfile is malformed/unparseable:
    // reconciliation MUST leave the account alone instead of logging out/deleting it.
    let needs_retry = reconcile_workspace_agent_profiles(
        &data_dir,
        "local",
        "m1",
        || {
            Ok(BTreeMap::from([(
                "cfg-unparseable".to_string(),
                json!({
                    "id": "cfg-unparseable",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "accountProfile": { "mode": "future-mode-v2", "profileId": profile_id }
                }),
            )]))
        },
        |_, _| Ok(()),
    )
    .expect("reconcile");
    assert!(!needs_retry);
    assert!(
        profile.home.exists(),
        "unparseable accountProfile row must never cause account deletion"
    );

    // Pending providerSetup rows in Machine Flock must also be preserved.
    let setup_bundle = json!({
        "entries": {
            "[\"providerSetup\",\"cfg-pending-setup\"]": {
                "d": {
                    "id": "cfg-pending-setup",
                    "config": {
                        "id": "cfg-pending-setup",
                        "cliType": "builtin",
                        "agentType": "claude",
                        "accountProfile": { "mode": "oauth", "profileId": profile_id }
                    }
                }
            }
        }
    });
    let live_from_flock =
        crate::session_history_sink::session_config_resolution::machine_flock_live_provider_configs(
            &setup_bundle,
        )
        .expect("parse flock bundle");
    assert!(
        live_from_flock.contains_key("cfg-pending-setup"),
        "pending providerSetup row must be included in live configs"
    );
}

#[cfg(unix)]
#[test]
fn remove_with_logout_fails_closed_when_home_removal_fails() {
    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let profile_id = "60606060-6060-4060-8060-606060606060";
    let cfg = AgentConfigRecord {
        id: "cfg-grok-rm".to_string(),
        cli_type: "builtin".to_string(),
        agent_type: "grok".to_string(),
        name: "Grok".to_string(),
        env: BTreeMap::new(),
        custom_acp: None,
        runtime_overrides: None,
    };
    let binding = parse_provider_account_binding(&json!({
        "accountProfile": { "mode": "oauth", "profileId": profile_id }
    }))
    .expect("binding");
    let ResolvedManagedProfile::AgentOauth(profile) =
        resolve_profile_for_provider(&data_dir, "local", "m1", &cfg, &binding, true)
            .expect("provision")
            .expect("profile")
    else {
        panic!("expected AgentOauth");
    };
    let store = AgentProfileStore::from_data_dir(&data_dir);
    store.mark_ready(&profile).expect("mark ready");
    // A file where the home directory belongs cannot be removed as a directory.
    // Unlike permission bits, this also fails when the tests run as root.
    fs::remove_dir_all(&profile.home).expect("drop home directory");
    fs::write(&profile.home, "{}").expect("write credentials in place of home");
    let res = store.remove_with_logout(&profile, |_, _| Ok(()));

    assert!(
        res.is_err(),
        "remove_with_logout must fail closed when removing home/ fails"
    );
    let record: Value = serde_json::from_str(
        &fs::read_to_string(profile.profile_dir.join("profile.json")).expect("read profile.json"),
    )
    .expect("parse profile.json");
    assert_ne!(
        record.get("credentialsRemoved").and_then(Value::as_bool),
        Some(true),
        "credentialsRemoved must NOT be true when home/ removal failed"
    );
}

#[tokio::test]
async fn switching_providers_on_existing_session_slot_succeeds() {
    use crate::test_support::{
        NoopAcp, NoopArtifacts, NoopDiff, NoopHistory, NoopInbox, NoopProjects, NoopWorktree,
    };
    use lody_engine::LoroEngineHub;
    use lody_ports::{
        DataPlaneRoom, DataPlaneSyncPort, LoroMetaSessionInfo, LoroPendingUserTurn, MachineId,
        ManagedArtifactSource, WorkspaceId,
    };
    use parking_lot::Mutex;
    use std::sync::Arc;

    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let ws = WorkspaceId("local".to_string());
    let mid = MachineId("m1".to_string());
    let workdir = tmp.path().join("repo");
    fs::create_dir_all(&workdir).expect("create repo");

    let profile_a_id = "70707070-7070-4070-8070-707070707070";
    let profile_b_id = "80808080-8080-4080-8080-808080808080";
    let store = AgentProfileStore::from_data_dir(&data_dir);
    for (cid, pid) in [
        ("cfg-switch-a", profile_a_id),
        ("cfg-switch-b", profile_b_id),
    ] {
        let c = claude_cfg(cid);
        let b = parse_provider_account_binding(&json!({
            "accountProfile": { "mode": "oauth", "profileId": pid }
        }))
        .expect("binding");
        let ResolvedManagedProfile::AgentOauth(p) =
            resolve_profile_for_provider(&data_dir, &ws.0, &mid.0, &c, &b, true)
                .expect("provision")
                .expect("profile")
        else {
            panic!("expected AgentOauth");
        };
        store.mark_ready(&p).expect("mark ready");
    }

    let hub = LoroEngineHub::open_dir(tmp.path().join("engine").as_path(), mid.clone())
        .expect("open hub");
    hub.flock_put_batch(
        &ws,
        &DataPlaneRoom::Meta,
        &[
            (&["e", "agent-cfg-switch-a"], &json!(true)),
            (
                &["m", "agent-cfg-switch-a"],
                &json!({
                    "id": "cfg-switch-a", "machineId": mid.0, "name": "Claude A",
                    "cliType": "builtin", "agentType": "claude",
                    "accountProfile": { "mode": "oauth", "profileId": profile_a_id }
                }),
            ),
            (&["e", "agent-cfg-switch-b"], &json!(true)),
            (
                &["m", "agent-cfg-switch-b"],
                &json!({
                    "id": "cfg-switch-b", "machineId": mid.0, "name": "Claude B",
                    "cliType": "builtin", "agentType": "claude",
                    "accountProfile": { "mode": "oauth", "profileId": profile_b_id }
                }),
            ),
            (&["e", "agent-cfg-switch-default"], &json!(true)),
            (
                &["m", "agent-cfg-switch-default"],
                &json!({
                    "id": "cfg-switch-default", "machineId": mid.0, "name": "Claude Default",
                    "cliType": "builtin", "agentType": "claude"
                }),
            ),
        ],
    )
    .expect("seed providers");

    let deps = Arc::new(crate::DaemonDependencies {
        machine_id: mid.clone(),
        identity: Arc::new(lody_ports::StaticMachineIdentity(mid.clone())),
        default_cwd: workdir.clone(),
        shell_command: ("sh".to_string(), Vec::new()),
        agent_env_builder: Arc::new(|_| BTreeMap::new()),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: lody_ports::StorageLeaseMode::OnlineHost,
        engine: Arc::new(lody_engine::RepoEngineClient::new(Arc::clone(&hub))),
        history: Arc::new(NoopHistory),
        inbox: Arc::new(NoopInbox),
        projects: Arc::new(NoopProjects),
        schedule_repo: Arc::new(lody_ports::UnavailableScheduleRepo),
        schedule_ledger: Arc::new(lody_ports::UnavailableScheduleLedger),
        automation_store: Arc::new(lody_ports::UnavailableAutomationStore),
        automation_sandbox: Arc::new(lody_ports::UnavailableAutomationSandbox),
        pr_poller_store: Arc::new(lody_ports::UnavailablePrPollerStore),
        github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
        diff_store: Arc::new(NoopDiff),
        artifacts: Arc::new(NoopArtifacts(ManagedArtifactSource::Disabled)),
        acp: Arc::new(NoopAcp),
        pty: Arc::new(lody_ports::UnavailablePtyPort),
        worktree: Arc::new(NoopWorktree),
        backend: None,
        clock: Arc::new(crate::SystemClock::new()),
        ids: Arc::new(crate::SystemIdGenerator::new()),
        storage_lease: None,
    });
    let dp: Arc<dyn DataPlaneSyncPort> = hub;
    let slot = Arc::new(Mutex::new(crate::kernel_action_exec::SessionSlot::new(
        "s-switch", false, 30_000,
    )));
    let sink = crate::session_history_sink::LoroHistorySink {
        data_plane: Arc::clone(&dp),
        push_sink: Arc::new(parking_lot::RwLock::new(None)),
        roost_mutated: Arc::new(parking_lot::RwLock::new(None)),
        clock: Arc::clone(&deps.clock),
        workspace_id: ws.clone(),
        session_id: "s-switch".to_string(),
        is_roost: false,
        writer: None,
        unconfirmed_write_error: Arc::new(Mutex::new(None)),
        pending_tool_details: Arc::new(Mutex::new(Default::default())),
        worktree: None,
        data_dir: None,
    };
    let meta = LoroMetaSessionInfo {
        session_id: "s-switch".to_string(),
        machine_id: mid.0.clone(),
        owner_user_id: None,
        agent_config_id: Some("cfg-switch-a".to_string()),
        cli_type: "builtin".to_string(),
        agent_type: "claude".to_string(),
        project_kind: None,
        local_project_id: None,
        local_project_path: Some(workdir.to_string_lossy().into_owned()),
        use_worktree: false,
        is_worktree: false,
        project_branch: None,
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

    // Turn 1: A (with account) -> Turn 2: B (with another account) -> Turn 3: default (no account) -> Turn 4: back to A.
    for (idx, (cfg_id, expected_profile_id)) in [
        ("cfg-switch-a", Some(profile_a_id)),
        ("cfg-switch-b", Some(profile_b_id)),
        ("cfg-switch-default", None),
        ("cfg-switch-a", Some(profile_a_id)),
    ]
    .into_iter()
    .enumerate()
    {
        let turn = LoroPendingUserTurn {
            turn_id: format!("t-{idx}"),
            user_id: None,
            prompt: "hi".to_string(),
            input_blocks: Vec::new(),
            mcp_server_ids: Vec::new(),
            agent_config_id: Some(cfg_id.to_string()),
            cli_type: Some("builtin".to_string()),
            agent_type: Some("claude".to_string()),
            mode_id: None,
            model_id: None,
            config_option_values: BTreeMap::new(),
            status: "pending".to_string(),
        };
        let prepared = crate::loro_workdir::prepare_loro_turn_start(
            &deps,
            &dp,
            Some(&data_dir),
            &ws,
            &meta,
            &turn,
            &turn.turn_id,
            &format!("a-{idx}"),
            false,
            false,
            &sink,
            &slot,
            &tokio_util::sync::CancellationToken::new(),
            None,
            None,
        )
        .await
        .unwrap_or_else(|e| panic!("turn {idx} ({cfg_id}) failed: {e}"));
        assert_eq!(
            prepared.managed_profile.as_ref().map(|p| p.profile_id()),
            expected_profile_id
        );
    }
}

#[tokio::test]
async fn codex_broker_streams_first_chunk_while_upstream_holds_rest() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::oneshot;

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let (release_tx, release_rx) = oneshot::channel::<()>();

    let server = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.expect("accept");
        let mut buf = [0u8; 4096];
        drop(sock.read(&mut buf).await);
        let chunk1 = "data: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\n\n";
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{}\r\n",
            chunk1.len(),
            chunk1
        );
        sock.write_all(head.as_bytes()).await.expect("write chunk1");
        sock.flush().await.expect("flush chunk1");
        drop(release_rx.await);
        let chunk2 = "data: [DONE]\n\n";
        let tail = format!("{:x}\r\n{}\r\n0\r\n\r\n", chunk2.len(), chunk2);
        drop(sock.write_all(tail.as_bytes()).await);
    });

    let mut broker =
        CodexCredentialBroker::start(&format!("http://127.0.0.1:{}", addr.port()), "sk-real")
            .expect("start broker");
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .expect("client");
    let mut resp = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client
            .post(format!("{}/responses", broker.base_url))
            .header(
                "authorization",
                format!("Bearer {}", broker.capability.as_str()),
            )
            .body("{}")
            .send(),
    )
    .await
    .expect("headers must arrive before upstream finishes")
    .expect("send");
    assert_eq!(resp.status().as_u16(), 200);

    let first = tokio::time::timeout(std::time::Duration::from_secs(2), resp.chunk())
        .await
        .expect("first chunk must arrive while upstream holds the rest")
        .expect("chunk ok")
        .expect("non-empty chunk");
    assert!(
        std::str::from_utf8(&first)
            .unwrap_or("")
            .contains("\"delta\":\"hi\""),
        "unexpected first chunk: {:?}",
        first
    );

    release_tx.send(()).expect("release");
    let mut rest = Vec::new();
    while let Some(c) = resp.chunk().await.expect("next chunk") {
        rest.extend_from_slice(&c);
    }
    assert!(std::str::from_utf8(&rest).unwrap_or("").contains("[DONE]"));
    broker.close();
    drop(server.await);
}

#[tokio::test]
async fn codex_broker_serves_two_concurrent_requests() {
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::{Notify, oneshot};

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let first_arrived = Arc::new(Notify::new());
    let first_arrived_srv = Arc::clone(&first_arrived);
    let (release_tx, release_rx) = oneshot::channel::<()>();
    let release_rx = Arc::new(tokio::sync::Mutex::new(Some(release_rx)));

    let server = tokio::spawn(async move {
        for _ in 0..2 {
            let (mut sock, _) = listener.accept().await.expect("accept");
            let arrived = Arc::clone(&first_arrived_srv);
            let rel = Arc::clone(&release_rx);
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                if req.starts_with("POST /responses") {
                    arrived.notify_one();
                    let rx = rel.lock().await.take();
                    if let Some(rx) = rx {
                        drop(rx.await);
                    }
                    let body = r#"{"id":"r1","object":"response","output":[]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    drop(sock.write_all(resp.as_bytes()).await);
                } else {
                    let body = r#"{"data":[{"id":"gpt-5.4"}]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    drop(sock.write_all(resp.as_bytes()).await);
                }
            });
        }
    });

    let mut broker =
        CodexCredentialBroker::start(&format!("http://127.0.0.1:{}", addr.port()), "sk-real")
            .expect("start broker");
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .expect("client");
    let base = broker.base_url.clone();
    let cap = broker.capability.as_str().to_string();

    let first_fut = tokio::spawn({
        let client = client.clone();
        let base = base.clone();
        let cap = cap.clone();
        async move {
            client
                .post(format!("{base}/responses"))
                .header("authorization", format!("Bearer {cap}"))
                .body("{}")
                .send()
                .await
                .expect("first send")
                .status()
                .as_u16()
        }
    });

    tokio::time::timeout(std::time::Duration::from_secs(2), first_arrived.notified())
        .await
        .expect("first request must reach upstream");

    let second_status = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client
            .get(format!("{base}/models"))
            .header("authorization", format!("Bearer {cap}"))
            .send(),
    )
    .await
    .expect("second request must complete while first is held open")
    .expect("second send")
    .status()
    .as_u16();
    assert_eq!(second_status, 200);

    release_tx.send(()).expect("release");
    assert_eq!(first_fut.await.expect("join first"), 200);
    broker.close();
    drop(server.await);
}

#[tokio::test]
async fn codex_broker_close_cancels_inflight_upstream_promptly() {
    use std::sync::Arc;
    use tokio::io::AsyncReadExt;
    use tokio::net::TcpListener;
    use tokio::sync::Notify;

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let arrived = Arc::new(Notify::new());
    let cancelled = Arc::new(Notify::new());
    let arrived_srv = Arc::clone(&arrived);
    let cancelled_srv = Arc::clone(&cancelled);

    let server = tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.expect("accept");
        let mut buf = [0u8; 4096];
        drop(sock.read(&mut buf).await);
        arrived_srv.notify_one();
        // Wait until broker drops the upstream connection (EOF).
        loop {
            match sock.read(&mut buf).await {
                Ok(0) | Err(_) => {
                    cancelled_srv.notify_one();
                    break;
                }
                Ok(_) => {}
            }
        }
    });

    let mut broker =
        CodexCredentialBroker::start(&format!("http://127.0.0.1:{}", addr.port()), "sk-real")
            .expect("start broker");
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .expect("client");
    let req_task = tokio::spawn({
        let url = format!("{}/responses", broker.base_url);
        let auth = format!("Bearer {}", broker.capability.as_str());
        async move {
            drop(
                client
                    .post(url)
                    .header("authorization", auth)
                    .body("{}")
                    .send()
                    .await,
            );
        }
    });

    tokio::time::timeout(std::time::Duration::from_secs(2), arrived.notified())
        .await
        .expect("upstream must receive request");

    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        tokio::task::spawn_blocking(move || broker.close()),
    )
    .await
    .expect("broker.close() must return promptly during a held reply")
    .expect("join close");

    tokio::time::timeout(std::time::Duration::from_secs(2), cancelled.notified())
        .await
        .expect("upstream request must be cancelled when broker closes");

    drop(req_task.await);
    drop(server.await);
}

#[tokio::test]
async fn codex_api_key_auth_rejects_401_and_preserves_old_key_then_saves_on_success() {
    use crate::test_support::{
        NoopAcp, NoopArtifacts, NoopDiff, NoopHistory, NoopInbox, NoopProjects, NoopWorktree,
    };
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let allow_ok = Arc::new(AtomicBool::new(false));
    let allow_ok_srv = Arc::clone(&allow_ok);

    let server = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let ok_flag = Arc::clone(&allow_ok_srv);
            tokio::spawn(async move {
                let mut buf = [0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                if !ok_flag.load(Ordering::Acquire) {
                    let body = r#"{"error":{"message":"invalid_api_key"}}"#;
                    let resp = format!(
                        "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    drop(sock.write_all(resp.as_bytes()).await);
                    return;
                }
                if req.starts_with("GET /models") {
                    let body = r#"{"data":[{"id":"gpt-5.4"}]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    drop(sock.write_all(resp.as_bytes()).await);
                } else {
                    let body = r#"{"id":"resp_ok","object":"response","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"OK"}]}]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    drop(sock.write_all(resp.as_bytes()).await);
                }
            });
        }
    });

    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let base_url = format!("http://127.0.0.1:{}", addr.port());
    let profile_id = "90909090-9090-4090-8090-909090909090";
    let cfg = AgentConfigRecord {
        id: "cfg-codex-verify".to_string(),
        cli_type: "builtin".to_string(),
        agent_type: "codex".to_string(),
        name: "Codex API".to_string(),
        env: BTreeMap::new(),
        custom_acp: None,
        runtime_overrides: None,
    };
    let binding = parse_provider_account_binding(&json!({
        "codexAuth": { "mode": "api-key", "profileId": profile_id, "baseUrl": base_url }
    }))
    .expect("binding");
    let ResolvedManagedProfile::Codex(codex) =
        resolve_profile_for_provider(&data_dir, "local", "m1", &cfg, &binding, true)
            .expect("provision")
            .expect("codex")
    else {
        panic!("expected Codex");
    };
    let store = CodexProfileStore::from_data_dir(&data_dir);
    store
        .with_api_key_candidate(&codex, "sk-old-working", |_| Ok(()))
        .expect("seed old key");
    assert_eq!(store.api_key(&codex).expect("read old"), "sk-old-working");

    struct SucceedingProbeArtifacts(lody_ports::ManagedArtifactSource);
    impl lody_ports::ArtifactRegistryPort for SucceedingProbeArtifacts {
        fn source(&self) -> &lody_ports::ManagedArtifactSource {
            &self.0
        }
        fn ensure_installed(
            &self,
            name: &str,
            version: &str,
        ) -> PortResult<lody_ports::InstalledArtifact> {
            NoopArtifacts(self.0.clone()).ensure_installed(name, version)
        }
        fn resolve_acp_launch_spec(
            &self,
            cfg: &AgentConfigRecord,
            cwd: &Path,
            mcp_mounts: Vec<lody_ports::McpServerMount>,
        ) -> PortResult<lody_ports::AcpSpawnSpec> {
            NoopArtifacts(self.0.clone()).resolve_acp_launch_spec(cfg, cwd, mcp_mounts)
        }
        fn probe_acp_capabilities(
            &self,
            cfg: &AgentConfigRecord,
            _read_model_options: bool,
            _on_progress: &(dyn Fn(lody_ports::AcpBinaryProgress) + Send + Sync),
        ) -> PortResult<lody_ports::AcpCapabilityRefreshOutcome> {
            Ok(lody_ports::AcpCapabilityRefreshOutcome {
                config_id: cfg.id.clone(),
                cli_type: cfg.cli_type.clone(),
                agent_type: cfg.agent_type.clone(),
                success: true,
                modes: Vec::new(),
                models: Vec::new(),
                config_options: Vec::new(),
                observed_model_config_options: BTreeMap::new(),
                available_commands: Vec::new(),
                session_fork: false,
                acknowledged_steer: false,
                session_title: false,
                rate_limits_query: false,
                goal_actions: Vec::new(),
                source_version: "test".to_string(),
                auth_required: false,
                auth_methods: Vec::new(),
                error: None,
            })
        }
    }

    let mid = lody_ports::MachineId("m1".to_string());
    let hub =
        lody_engine::LoroEngineHub::open_dir(tmp.path().join("engine").as_path(), mid.clone())
            .expect("open hub");
    let deps = crate::DaemonDependencies {
        machine_id: mid.clone(),
        identity: Arc::new(lody_ports::StaticMachineIdentity(mid)),
        default_cwd: tmp.path().to_path_buf(),
        shell_command: ("sh".to_string(), Vec::new()),
        agent_env_builder: Arc::new(|_| BTreeMap::new()),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: lody_ports::StorageLeaseMode::OnlineHost,
        engine: Arc::new(lody_engine::RepoEngineClient::new(hub)),
        history: Arc::new(NoopHistory),
        inbox: Arc::new(NoopInbox),
        projects: Arc::new(NoopProjects),
        schedule_repo: Arc::new(lody_ports::UnavailableScheduleRepo),
        schedule_ledger: Arc::new(lody_ports::UnavailableScheduleLedger),
        automation_store: Arc::new(lody_ports::UnavailableAutomationStore),
        automation_sandbox: Arc::new(lody_ports::UnavailableAutomationSandbox),
        pr_poller_store: Arc::new(lody_ports::UnavailablePrPollerStore),
        github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
        diff_store: Arc::new(NoopDiff),
        artifacts: Arc::new(SucceedingProbeArtifacts(
            lody_ports::ManagedArtifactSource::Disabled,
        )),
        acp: Arc::new(NoopAcp),
        pty: Arc::new(lody_ports::UnavailablePtyPort),
        worktree: Arc::new(NoopWorktree),
        backend: None,
        clock: Arc::new(crate::SystemClock::new()),
        ids: Arc::new(crate::SystemIdGenerator::new()),
        storage_lease: None,
    };
    let mut runtime = crate::DaemonRuntime::new(deps);
    runtime.project_catalog_data_dir = Some(data_dir.clone());
    let runtime = Arc::new(runtime);

    // Attempt 1: upstream returns 401 -> must fail with clear HTTP 401 error and keep old key.
    let rt1 = Arc::clone(&runtime);
    let cfg1 = cfg.clone();
    let codex1 = codex.clone();
    let outcome_401 = tokio::task::spawn_blocking(move || {
        rt1.authenticate_codex_api_key_interactive(&cfg1, &codex1, "auth-401", &|ev| {
            if ev.status == "input-required" {
                try_complete_codex_api_key_auth("auth-401", Some("sk-wrong-key".to_string()));
            }
        })
    })
    .await
    .expect("join 401")
    .expect("outcome 401");
    assert_eq!(
        outcome_401.disposition, "failed",
        "401 upstream must fail sign-in, got: {:?}",
        outcome_401
    );
    assert!(
        outcome_401
            .error
            .as_deref()
            .unwrap_or("")
            .contains("HTTP 401"),
        "expected HTTP 401 error message, got: {:?}",
        outcome_401.error
    );
    assert_eq!(
        store.api_key(&codex).expect("old key preserved"),
        "sk-old-working",
        "failed sign-in must leave previously working key untouched"
    );

    // Attempt 2: upstream succeeds -> saves new key.
    allow_ok.store(true, Ordering::Release);
    let rt2 = Arc::clone(&runtime);
    let cfg2 = cfg.clone();
    let codex2 = codex.clone();
    let outcome_ok = tokio::task::spawn_blocking(move || {
        rt2.authenticate_codex_api_key_interactive(&cfg2, &codex2, "auth-ok", &|ev| {
            if ev.status == "input-required" {
                try_complete_codex_api_key_auth("auth-ok", Some("sk-new-good".to_string()));
            }
        })
    })
    .await
    .expect("join ok")
    .expect("outcome ok");
    assert_eq!(
        outcome_ok.disposition, "authenticated",
        "working upstream must succeed, got: {:?}",
        outcome_ok
    );
    assert_eq!(store.api_key(&codex).expect("new key saved"), "sk-new-good");

    server.abort();
}

#[test]
fn history_import_uses_bound_account_home_and_never_sees_default_home() {
    use crate::test_support::{
        NoopArtifacts, NoopDiff, NoopHistory, NoopInbox, NoopProjects, NoopWorktree,
    };
    use lody_ports::{
        AcpEventSink, AcpLauncherPort, AcpProtocolVersion, AcpSessionPort, AcpSpawnSpec,
        AgentHistoryListQuery, AgentHistoryReplay, AgentHistorySession, DataPlaneRoom,
        DataPlaneSyncPort as _, ProjectHistoryPort as _, ProjectHistoryRequest, UserId,
    };
    use std::sync::Arc;

    struct HomePartitionedAcp {
        claude_bound_home: String,
        codex_bound_home: String,
    }

    impl AcpLauncherPort for HomePartitionedAcp {
        fn max_concurrent_starts(&self) -> usize {
            2
        }
        fn launch_session(
            &self,
            _: &AcpSpawnSpec,
            _: Arc<dyn AcpEventSink>,
        ) -> PortResult<Box<dyn AcpSessionPort>> {
            Err(PortError::capability_unavailable("test"))
        }
        fn list_history_sessions(
            &self,
            spec: &AcpSpawnSpec,
            _: &AgentHistoryListQuery,
        ) -> PortResult<Vec<AgentHistorySession>> {
            if spec.adapter_id.contains("claude") {
                if spec.env.get("CLAUDE_CONFIG_DIR").map(String::as_str)
                    == Some(self.claude_bound_home.as_str())
                {
                    assert!(
                        !spec.env.contains_key("ANTHROPIC_API_KEY"),
                        "bound Claude history import must scrub host ANTHROPIC_API_KEY"
                    );
                    return Ok(vec![AgentHistorySession {
                        session_id: "claude-bound-conv".to_string(),
                        title: Some("Bound Claude chat".to_string()),
                        updated_at: Some("2026-05-01T00:00:00Z".to_string()),
                    }]);
                }
                return Ok(vec![AgentHistorySession {
                    session_id: "claude-default-conv".to_string(),
                    title: Some("Default Claude chat".to_string()),
                    updated_at: Some("2026-05-01T00:00:00Z".to_string()),
                }]);
            }
            if spec.env.get("CODEX_HOME").map(String::as_str)
                == Some(self.codex_bound_home.as_str())
            {
                assert!(
                    !spec.env.contains_key("OPENAI_API_KEY"),
                    "bound Codex history import must scrub host OPENAI_API_KEY"
                );
                return Ok(vec![AgentHistorySession {
                    session_id: "codex-bound-conv".to_string(),
                    title: Some("Bound Codex chat".to_string()),
                    updated_at: Some("2026-05-01T00:00:00Z".to_string()),
                }]);
            }
            Ok(vec![AgentHistorySession {
                session_id: "codex-default-conv".to_string(),
                title: Some("Default Codex chat".to_string()),
                updated_at: Some("2026-05-01T00:00:00Z".to_string()),
            }])
        }
        fn read_history_session(
            &self,
            spec: &AcpSpawnSpec,
            acp_session_id: &str,
        ) -> PortResult<AgentHistoryReplay> {
            let expected_home = match acp_session_id {
                "claude-bound-conv" => spec
                    .env
                    .get("CLAUDE_CONFIG_DIR")
                    .is_some_and(|v| v == &self.claude_bound_home),
                "codex-bound-conv" => spec
                    .env
                    .get("CODEX_HOME")
                    .is_some_and(|v| v == &self.codex_bound_home),
                _ => true,
            };
            assert!(
                expected_home,
                "read_history_session({acp_session_id}) launched with wrong home env: {:?}",
                spec.env
            );
            Ok(AgentHistoryReplay {
                protocol_version: AcpProtocolVersion::V1,
                updates: vec![
                    json!({
                        "sessionId": acp_session_id,
                        "update": {
                            "sessionUpdate": "user_message_chunk",
                            "content": { "type": "text", "text": format!("hello {acp_session_id}") }
                        }
                    }),
                    json!({
                        "sessionId": acp_session_id,
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": { "type": "text", "text": "ok" }
                        }
                    }),
                ],
                config_options: None,
            })
        }
    }

    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let project_root = tmp.path().join("proj");
    fs::create_dir_all(&project_root).expect("proj");
    let ws = lody_ports::WorkspaceId("local".to_string());
    let mid = lody_ports::MachineId("m1".to_string());

    let claude_pid = "12121212-1212-4212-8212-121212121212";
    let codex_pid = "34343434-3434-4434-8434-343434343434";
    let missing_pid = "56565656-5656-4656-8656-565656565656";

    let c_cfg = claude_cfg("cfg-hist-claude");
    let c_binding = parse_provider_account_binding(&json!({
        "accountProfile": { "mode": "oauth", "profileId": claude_pid }
    }))
    .expect("c binding");
    let ResolvedManagedProfile::AgentOauth(claude_profile) =
        resolve_profile_for_provider(&data_dir, &ws.0, &mid.0, &c_cfg, &c_binding, true)
            .expect("provision claude")
            .expect("claude profile")
    else {
        panic!("expected AgentOauth");
    };
    AgentProfileStore::from_data_dir(&data_dir)
        .mark_ready(&claude_profile)
        .expect("mark claude ready");

    let x_cfg = AgentConfigRecord {
        id: "cfg-hist-codex".to_string(),
        cli_type: "builtin".to_string(),
        agent_type: "codex".to_string(),
        name: "Codex Bound".to_string(),
        env: BTreeMap::new(),
        custom_acp: None,
        runtime_overrides: None,
    };
    let x_binding = parse_provider_account_binding(&json!({
        "codexAuth": { "mode": "chatgpt", "profileId": codex_pid }
    }))
    .expect("x binding");
    let ResolvedManagedProfile::Codex(codex_profile) =
        resolve_profile_for_provider(&data_dir, &ws.0, &mid.0, &x_cfg, &x_binding, true)
            .expect("provision codex")
            .expect("codex profile")
    else {
        panic!("expected Codex");
    };
    CodexProfileStore::from_data_dir(&data_dir)
        .mark_chatgpt_ready(&codex_profile)
        .expect("mark codex ready");

    let hub =
        lody_engine::LoroEngineHub::open_dir(tmp.path().join("engine").as_path(), mid.clone())
            .expect("open hub");
    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", ws.0, mid.0),
    };
    hub.flock_put_batch(
        &ws,
        &mf_room,
        &[
            (
                &["localProject", "proj-1"],
                &json!({
                    "id": "proj-1",
                    "name": "Proj",
                    "rootPath": project_root.to_string_lossy(),
                    "history": {}
                }),
            ),
            (
                &["agentConfig", "cfg-hist-claude"],
                &json!({
                    "id": "cfg-hist-claude",
                    "machineId": mid.0,
                    "name": "Claude Bound",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "env": {},
                    "accountProfile": { "mode": "oauth", "profileId": claude_pid },
                    "runtimeOverrides": { "claudeCodeExecutable": "\0lody-account-profile-v1" }
                }),
            ),
            (
                &["agentConfig", "cfg-hist-claude-default"],
                &json!({
                    "id": "cfg-hist-claude-default",
                    "machineId": mid.0,
                    "name": "Claude Default",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "env": {}
                }),
            ),
            (
                &["agentConfig", "cfg-hist-claude-missing"],
                &json!({
                    "id": "cfg-hist-claude-missing",
                    "machineId": mid.0,
                    "name": "Claude Unauthed",
                    "cliType": "builtin",
                    "agentType": "claude",
                    "env": {},
                    "accountProfile": { "mode": "oauth", "profileId": missing_pid }
                }),
            ),
            (
                &["agentConfig", "cfg-hist-codex"],
                &json!({
                    "id": "cfg-hist-codex",
                    "machineId": mid.0,
                    "name": "Codex Bound",
                    "cliType": "builtin",
                    "agentType": "codex",
                    "env": {},
                    "codexAuth": { "mode": "chatgpt", "profileId": codex_pid },
                    "runtimeOverrides": { "codexPath": "\0lody-codex-profile-v1" }
                }),
            ),
        ],
    )
    .expect("seed machine flock");

    let acp = Arc::new(HomePartitionedAcp {
        claude_bound_home: claude_profile.home_string(),
        codex_bound_home: codex_profile.home_string(),
    });
    let deps = crate::DaemonDependencies {
        machine_id: mid.clone(),
        identity: Arc::new(lody_ports::StaticMachineIdentity(mid)),
        default_cwd: project_root,
        shell_command: ("sh".to_string(), Vec::new()),
        agent_env_builder: Arc::new(|_| {
            BTreeMap::from([
                ("PATH".to_string(), "/usr/bin:/bin".to_string()),
                ("ANTHROPIC_API_KEY".to_string(), "sk-host-leak".to_string()),
                ("OPENAI_API_KEY".to_string(), "sk-openai-leak".to_string()),
            ])
        }),
        terminal_env_builder: Arc::new(|_| BTreeMap::new()),
        storage_lease_mode: lody_ports::StorageLeaseMode::OnlineHost,
        engine: Arc::new(lody_engine::RepoEngineClient::new(Arc::clone(&hub))),
        history: Arc::new(NoopHistory),
        inbox: Arc::new(NoopInbox),
        projects: Arc::new(NoopProjects),
        schedule_repo: Arc::new(lody_ports::UnavailableScheduleRepo),
        schedule_ledger: Arc::new(lody_ports::UnavailableScheduleLedger),
        automation_store: Arc::new(lody_ports::UnavailableAutomationStore),
        automation_sandbox: Arc::new(lody_ports::UnavailableAutomationSandbox),
        pr_poller_store: Arc::new(lody_ports::UnavailablePrPollerStore),
        github_poller: Arc::new(lody_ports::UnavailableGithubPollerClient),
        diff_store: Arc::new(NoopDiff),
        artifacts: Arc::new(NoopArtifacts(lody_ports::ManagedArtifactSource::Disabled)),
        acp,
        pty: Arc::new(lody_ports::UnavailablePtyPort),
        worktree: Arc::new(NoopWorktree),
        backend: None,
        clock: Arc::new(crate::SystemClock::new()),
        ids: Arc::new(crate::SystemIdGenerator::new()),
        storage_lease: None,
    };
    let mut runtime = crate::DaemonRuntime::new(deps);
    runtime.project_catalog_data_dir = Some(data_dir);
    runtime.data_plane = Some(hub);
    let port = crate::history_import::service::RuntimeProjectHistory::new(runtime);
    let user = UserId("user-1".to_string());

    // 1. Bound Claude sees only its own home's history and can import it.
    let list_claude: ProjectHistoryRequest = serde_json::from_value(json!({
        "type": "local-project/sync-history",
        "localProjectId": "proj-1",
        "provider": { "cliType": "builtin", "agentType": "claude", "agentConfigId": "cfg-hist-claude" }
    }))
    .expect("req");
    let listed = port
        .run(&ws, &user, &list_claude)
        .expect("bound Claude history list must succeed");
    assert_eq!(listed["sessions"].as_array().map(Vec::len), Some(1));
    assert_eq!(listed["sessions"][0]["acpSessionId"], "claude-bound-conv");

    let import_claude: ProjectHistoryRequest = serde_json::from_value(json!({
        "type": "local-project/import-history",
        "localProjectId": "proj-1",
        "provider": { "cliType": "builtin", "agentType": "claude", "agentConfigId": "cfg-hist-claude" },
        "acpSessionIds": ["claude-bound-conv"]
    }))
    .expect("req");
    let imported = port
        .run(&ws, &user, &import_claude)
        .expect("bound Claude import must succeed");
    assert_eq!(imported["summary"]["imported"], 1);
    assert_eq!(imported["summary"]["failed"], 0);

    // 2. Bound Codex sees only its own home's history and can import it.
    let list_codex: ProjectHistoryRequest = serde_json::from_value(json!({
        "type": "local-project/sync-history",
        "localProjectId": "proj-1",
        "provider": { "cliType": "builtin", "agentType": "codex", "agentConfigId": "cfg-hist-codex" }
    }))
    .expect("req");
    let listed_codex = port
        .run(&ws, &user, &list_codex)
        .expect("bound Codex history list must succeed");
    assert_eq!(listed_codex["sessions"].as_array().map(Vec::len), Some(1));
    assert_eq!(
        listed_codex["sessions"][0]["acpSessionId"],
        "codex-bound-conv"
    );

    let import_codex: ProjectHistoryRequest = serde_json::from_value(json!({
        "type": "local-project/import-history",
        "localProjectId": "proj-1",
        "provider": { "cliType": "builtin", "agentType": "codex", "agentConfigId": "cfg-hist-codex" },
        "acpSessionIds": ["codex-bound-conv"]
    }))
    .expect("req");
    let imported_codex = port
        .run(&ws, &user, &import_codex)
        .expect("bound Codex import must succeed");
    assert_eq!(imported_codex["summary"]["imported"], 1);
    assert_eq!(imported_codex["summary"]["failed"], 0);

    // 3. Default Claude sees only the default home's history.
    let list_default: ProjectHistoryRequest = serde_json::from_value(json!({
        "type": "local-project/sync-history",
        "localProjectId": "proj-1",
        "provider": { "cliType": "builtin", "agentType": "claude", "agentConfigId": "cfg-hist-claude-default" }
    }))
    .expect("req");
    let listed_default = port
        .run(&ws, &user, &list_default)
        .expect("default Claude list");
    assert_eq!(
        listed_default["sessions"][0]["acpSessionId"],
        "claude-default-conv"
    );

    // 4. Unauthenticated bound account fails closed and never falls back to default home.
    let list_missing: ProjectHistoryRequest = serde_json::from_value(json!({
        "type": "local-project/sync-history",
        "localProjectId": "proj-1",
        "provider": { "cliType": "builtin", "agentType": "claude", "agentConfigId": "cfg-hist-claude-missing" }
    }))
    .expect("req");
    let err = port
        .run(&ws, &user, &list_missing)
        .expect_err("unauthenticated bound account must fail closed");
    assert!(
        err.message().contains("not been authenticated"),
        "expected unauthenticated profile error, got: {}",
        err.message()
    );
}
