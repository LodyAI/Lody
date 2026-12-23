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
    let ResolvedManagedProfile::AgentOauth(profile_a) =
        resolve_profile_for_provider(&data_dir, "local", "m1", &cfg_a, &binding_a, true)
            .expect("provision a")
            .expect("profile a");
    assert!(profile_a.home.is_dir());
    let store = AgentProfileStore::from_data_dir(&data_dir);
    assert!(!store.is_ready(&profile_a).expect("is_ready a"));

    // Also provision and mark ready a second bound profile B to verify deletion of A preserves B.
    let ResolvedManagedProfile::AgentOauth(profile_b) =
        resolve_profile_for_provider(&data_dir, "local", "m1", &cfg_b, &binding_b, true)
            .expect("provision b")
            .expect("profile b");
    store.mark_ready(&profile_b).expect("mark b ready");
    fs::write(profile_b.home.join(".credentials.json"), r#"{"token":"b"}"#)
        .expect("write fake cred b");

    // 4. Mark A ready after sign-in -> now session launch succeeds.
    store.mark_ready(&profile_a).expect("mark a ready");
    assert!(store.is_ready(&profile_a).expect("is_ready a after mark"));
    fs::write(profile_a.home.join(".credentials.json"), r#"{"token":"a"}"#)
        .expect("write fake cred a");

    let ResolvedManagedProfile::AgentOauth(ready_a) =
        resolve_profile_for_provider(&data_dir, "local", "m1", &cfg_a, &binding_a, false)
            .expect("ready profile a resolves")
            .expect("profile a");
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
    let isolated = build_isolated_claude_env(&ready_a, &inherited);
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
    let ResolvedManagedProfile::AgentOauth(profile) =
        resolve_profile_for_provider(&data_dir, "local", "m1", &cfg, &binding, true)
            .expect("resolve")
            .expect("profile");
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
fn codex_auth_provider_fails_closed_and_never_uses_default_account() {
    let tmp = TempDir::new().expect("tempdir");
    let data_dir = tmp.path().join("data");
    let codex = codex_cfg("cfg-codex-chatgpt");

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
            .expect_err("codexAuth chatgpt must fail closed");
    assert_eq!(err.code, PortErrorKind::CapabilityUnavailable.into());

    let raw_apikey = json!({
        "id": "cfg-codex-chatgpt",
        "cliType": "builtin",
        "agentType": "codex",
        "codexAuth": {
            "mode": "api-key",
            "profileId": "77777777-7777-4777-8777-777777777777",
            "baseUrl": "https://api.example.invalid/v1"
        }
    });
    let binding_apikey = parse_provider_account_binding(&raw_apikey).expect("parse api-key");
    let err = resolve_profile_for_provider(&data_dir, "local", "m1", &codex, &binding_apikey, true)
        .expect_err("codexAuth api-key must fail closed even with allow_pending=true");
    assert_eq!(err.code, PortErrorKind::CapabilityUnavailable.into());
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
    let ResolvedManagedProfile::AgentOauth(resolved) =
        resolve_profile_for_provider(&data_dir, workspace_id, machine_id, &cfg, &binding, false)
            .expect("rust resolves ts profile")
            .expect("profile");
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
    let ResolvedManagedProfile::AgentOauth(rust_profile) = resolve_profile_for_provider(
        &data_dir,
        "local",
        machine_id,
        &cfg_rust,
        &binding_rust,
        true,
    )
    .expect("rust creates profile")
    .expect("rust profile");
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
    let ResolvedManagedProfile::AgentOauth(mut profile) =
        resolve_profile_for_provider(&data_dir, "local", "m1", &cfg, &binding, true)
            .expect("provision")
            .expect("profile");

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
