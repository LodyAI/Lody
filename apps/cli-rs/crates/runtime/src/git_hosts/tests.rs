#![expect(clippy::disallowed_methods, reason = "test helper task")]
#[cfg(test)]
mod suite {
    use super::super::GitHostService;
    use super::super::discovery::{is_skipped_non_gitlab_host, parse_ssh_config_hosts};
    use super::super::protocol::{
        GitLabVersionProbeOutcome, classify_gitlab_version_response, sanitize_secret_error,
    };
    use super::super::store::{GitHostStore, parse_glab_config_yaml};
    use super::super::types::{
        GitHostKind, LocalProjectDiscoveryHint, derive_git_host_instance_id,
        normalize_git_host_base_url, normalize_user_git_host_url, parse_git_remote_url,
    };
    use http::HeaderMap;
    use lody_ports::VirtualClock;
    use serde_json::{Value, json};
    use std::collections::BTreeMap;
    use std::fs;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_fake_server(
        handler: impl Fn(&str, &str, Option<&str>) -> (u16, Vec<(&'static str, String)>, String)
        + Send
        + Sync
        + 'static,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind fake server");
        let addr = listener.local_addr().expect("local addr");
        let handler = Arc::new(handler);
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let h = Arc::clone(&handler);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let Ok(n) = stream.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    let raw = String::from_utf8_lossy(&buf[..n]);
                    let mut lines = raw.lines();
                    let first = lines.next().unwrap_or("");
                    let mut parts = first.split_whitespace();
                    let method = parts.next().unwrap_or("GET");
                    let path = parts.next().unwrap_or("/");
                    let mut auth_header: Option<String> = None;
                    for line in lines {
                        if line.is_empty() {
                            break;
                        }
                        if let Some((k, v)) = line.split_once(':')
                            && k.trim().eq_ignore_ascii_case("authorization")
                        {
                            auth_header = Some(v.trim().to_owned());
                        }
                    }
                    let (status, extra_headers, body) = h(method, path, auth_header.as_deref());
                    let mut resp = format!(
                        "HTTP/1.1 {status} OK\r\nContent-Length: {}\r\nConnection: close\r\n",
                        body.len()
                    );
                    for (k, v) in extra_headers {
                        resp.push_str(&format!("{k}: {v}\r\n"));
                    }
                    resp.push_str("\r\n");
                    resp.push_str(&body);
                    drop(stream.write_all(resp.as_bytes()).await);
                });
            }
        });
        (format!("http://127.0.0.1:{}", addr.port()), task)
    }

    #[test]
    fn url_normalization_and_id_derivation_match_ts_security_rules() {
        assert_eq!(
            normalize_git_host_base_url("https://GitLab.Example.COM:8443/subpath///"),
            Some("https://gitlab.example.com:8443/subpath".to_owned())
        );
        assert_eq!(
            normalize_git_host_base_url("https://gitlab.com/"),
            Some("https://gitlab.com".to_owned())
        );
        assert_eq!(
            normalize_user_git_host_url("git.corp.internal"),
            Some("https://git.corp.internal".to_owned())
        );
        // Reject disallowed schemes, embedded credentials, query strings, fragments.
        for bad in [
            "file:///etc/passwd",
            "ftp://gitlab.example.com",
            "javascript:alert(1)",
            "https://user:pass@gitlab.example.com",
            "https://gitlab.example.com?token=secret",
            "https://gitlab.example.com#frag",
            "",
        ] {
            assert_eq!(
                normalize_git_host_base_url(bad),
                None,
                "should reject {bad}"
            );
        }

        assert_eq!(
            derive_git_host_instance_id(GitHostKind::Gitlab, "https://gitlab.com"),
            Some("gitlab.com".to_owned())
        );
        assert_eq!(
            derive_git_host_instance_id(GitHostKind::Gitlab, "https://git.corp.internal/gitlab"),
            Some("gitlab:git.corp.internal/gitlab".to_owned())
        );
        assert_eq!(
            derive_git_host_instance_id(GitHostKind::Gitlab, "http://127.0.0.1:8080"),
            Some("gitlab:http://127.0.0.1:8080".to_owned())
        );

        assert!(is_skipped_non_gitlab_host("github.com"));
        assert!(is_skipped_non_gitlab_host("www.bitbucket.org"));
        assert!(is_skipped_non_gitlab_host("org.codeup.aliyun.com"));
        assert!(!is_skipped_non_gitlab_host("git.corp.internal"));

        let scp = parse_git_remote_url("git@git.corp.internal:team/app.git").expect("scp");
        assert_eq!(scp.hostname, "git.corp.internal");
        assert_eq!(scp.path, "team/app");
        assert!(parse_git_remote_url("C:\\repo\\app").is_none());
    }

    #[test]
    fn version_fingerprint_and_glab_ssh_parsers() {
        let mut headers = HeaderMap::new();
        headers.insert("content-type", "application/json".parse().unwrap());
        assert_eq!(
            classify_gitlab_version_response(200, &headers, r#"{"version":"17.5.2-ee"}"#),
            GitLabVersionProbeOutcome::GitLabVersion {
                server_version: "17.5.2-ee".to_owned()
            }
        );
        assert_eq!(
            classify_gitlab_version_response(401, &headers, r#"{"message":"401 Unauthorized"}"#),
            GitLabVersionProbeOutcome::GitLabAuthRequired { status: 401 }
        );
        assert_eq!(
            classify_gitlab_version_response(
                401,
                &headers,
                r#"{"errorCode":"NO_AUTH","message":"401 Unauthorized"}"#
            ),
            GitLabVersionProbeOutcome::NotGitLab { status: 401 }
        );
        let mut html_headers = HeaderMap::new();
        html_headers.insert("content-type", "text/html; charset=utf-8".parse().unwrap());
        assert_eq!(
            classify_gitlab_version_response(200, &html_headers, "<html>login</html>"),
            GitLabVersionProbeOutcome::NotGitLab { status: 200 }
        );

        let glab = parse_glab_config_yaml(
            "hosts:\n  git.corp.internal:\n    api_protocol: https\n    api_host: git.corp.internal\n    subfolder: gitlab\n    token: glpat-yaml-token\n",
        );
        assert_eq!(glab.len(), 1);
        assert_eq!(glab[0].config.base_url, "https://git.corp.internal/gitlab");
        assert_eq!(glab[0].inline_token.as_deref(), Some("glpat-yaml-token"));

        let ssh = parse_ssh_config_hosts(
            "Host corp-gitlab\n  HostName git.corp.internal\nHost *\n  HostName ignored\n",
        );
        assert_eq!(ssh.len(), 1);
        assert_eq!(ssh[0].alias, "corp-gitlab");
        assert_eq!(ssh[0].host_name, "git.corp.internal");

        assert_eq!(
            sanitize_secret_error(
                "failed with token glpat-secret-123",
                Some("glpat-secret-123")
            ),
            "failed with token [REDACTED]"
        );
    }

    #[tokio::test]
    async fn upsert_list_test_remove_against_fake_gitlab_and_enforce_0600_and_secrecy() {
        let secret_token = "glpat-super-secret-token-value";
        let expected_auth = format!("Bearer {secret_token}");
        let (base_url, server_task) = spawn_fake_server(move |method, path, auth| {
            let json_hdr = vec![("Content-Type", "application/json".to_owned())];
            match (method, path) {
                ("GET", "/api/v4/version") => {
                    (200, json_hdr, r#"{"version":"17.6.0-ee"}"#.to_owned())
                }
                ("GET", "/api/v4/user") if auth == Some(expected_auth.as_str()) => (
                    200,
                    json_hdr,
                    r#"{"id":42,"username":"alice","name":"Alice"}"#.to_owned(),
                ),
                ("GET", "/api/v4/user") => (
                    401,
                    json_hdr,
                    r#"{"message":"401 Unauthorized"}"#.to_owned(),
                ),
                ("GET", "/api/v4/personal_access_tokens/self")
                    if auth == Some(expected_auth.as_str()) =>
                {
                    (200, json_hdr, r#"{"scopes":["read_api"]}"#.to_owned())
                }
                ("POST", "/api/graphql") if auth == Some(expected_auth.as_str()) => (
                    200,
                    json_hdr,
                    r#"{"data":{"__typename":"Query"}}"#.to_owned(),
                ),
                _ => (404, json_hdr, r#"{"message":"Not Found"}"#.to_owned()),
            }
        })
        .await;

        let tmp = tempfile::tempdir().expect("tempdir");
        let data_dir = tmp.path().join("data");
        let home_dir = tmp.path().join("home");
        fs::create_dir_all(&data_dir).expect("mkdir data");
        fs::create_dir_all(&home_dir).expect("mkdir home");
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let store = GitHostStore::new(data_dir.clone(), clock.clone()).with_overrides(
            BTreeMap::new(),
            home_dir,
            true,
        );
        let service = GitHostService::with_store(store, clock);

        // 1. Upsert host with PAT
        let upsert_res = service
            .execute_control_operation(
                json!({
                    "action": "upsert",
                    "input": {
                        "kind": "gitlab",
                        "baseUrl": base_url,
                        "displayName": "Fake Corp GitLab",
                        "authMode": "pat",
                        "token": secret_token
                    }
                }),
                &[],
                true,
            )
            .await;
        assert_eq!(upsert_res["ok"], true, "upsert failed: {upsert_res}");
        assert_eq!(upsert_res["host"]["status"], "connected");
        assert_eq!(upsert_res["host"]["account"], "alice");
        assert_eq!(upsert_res["host"]["serverVersion"], "17.6.0-ee");
        assert_eq!(upsert_res["host"]["graphqlSupported"], true);
        assert_eq!(upsert_res["host"]["hasToken"], true);
        assert!(
            !upsert_res.to_string().contains(secret_token),
            "token leaked in upsert response"
        );

        // 2. Verify TS-compatible files and 0600 permissions on credentials file
        let hosts_json: Value = serde_json::from_str(
            &fs::read_to_string(data_dir.join("git-hosts.json")).expect("read git-hosts.json"),
        )
        .expect("parse git-hosts.json");
        assert_eq!(hosts_json["version"], 1);
        assert_eq!(hosts_json["instances"].as_array().unwrap().len(), 1);
        assert!(!hosts_json.to_string().contains(secret_token));

        let creds_path = data_dir.join("git-host-credentials.json");
        let creds_json: Value =
            serde_json::from_str(&fs::read_to_string(&creds_path).expect("read creds"))
                .expect("parse creds");
        assert_eq!(creds_json["version"], 1);
        let instance_id = upsert_res["host"]["id"].as_str().unwrap().to_owned();
        assert_eq!(creds_json["tokens"][&instance_id], secret_token);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&creds_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "git-host-credentials.json must be 0600");
        }

        // 3. Test stored instance by ID
        let test_res = service
            .execute_control_operation(
                json!({ "action": "test", "instanceId": instance_id }),
                &[],
                true,
            )
            .await;
        assert_eq!(test_res["ok"], true);
        assert_eq!(test_res["testResult"]["ok"], true);
        assert_eq!(test_res["testResult"]["status"], "connected");
        assert!(!test_res.to_string().contains(secret_token));

        // 4. List without token leak
        let list_res = service
            .execute_control_operation(json!({ "action": "list" }), &[], true)
            .await;
        assert_eq!(list_res["ok"], true);
        assert!(!list_res.to_string().contains(secret_token));

        // 5. Remove cleans both config and token
        let remove_res = service
            .execute_control_operation(
                json!({ "action": "remove", "instanceId": instance_id }),
                &[],
                true,
            )
            .await;
        assert_eq!(remove_res["ok"], true);
        assert_eq!(remove_res["removed"], true);
        let creds_after: Value =
            serde_json::from_str(&fs::read_to_string(&creds_path).expect("read creds after"))
                .expect("parse creds after");
        assert!(creds_after["tokens"].get(&instance_id).is_none());

        server_task.abort();
    }

    #[tokio::test]
    async fn cross_origin_redirect_never_receives_token_and_env_token_is_host_scoped() {
        let evil_hits = Arc::new(AtomicUsize::new(0));
        let evil_hits_clone = Arc::clone(&evil_hits);
        let (evil_url, evil_task) = spawn_fake_server(move |_method, _path, _auth| {
            evil_hits_clone.fetch_add(1, Ordering::SeqCst);
            (200, vec![], "evil".to_owned())
        })
        .await;

        let redirect_target = format!("{evil_url}/steal");
        let (gitlab_url, gitlab_task) = spawn_fake_server(move |_method, _path, _auth| {
            (
                302,
                vec![("Location", redirect_target.clone())],
                String::new(),
            )
        })
        .await;

        let tmp = tempfile::tempdir().expect("tempdir");
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        // Set GITLAB_HOST to a DIFFERENT host so GITLAB_TOKEN must NOT be sent to gitlab_url.
        let env = BTreeMap::from([
            (
                "GITLAB_HOST".to_owned(),
                "https://other.gitlab.internal".to_owned(),
            ),
            (
                "GITLAB_TOKEN".to_owned(),
                "glpat-other-host-only".to_owned(),
            ),
        ]);
        let store = GitHostStore::new(tmp.path().to_path_buf(), clock.clone()).with_overrides(
            env,
            tmp.path().to_path_buf(),
            true,
        );
        let service = GitHostService::with_store(store, clock);

        // Explicit token test against redirecting server: must NOT follow redirect to evil_url.
        let res = service
            .execute_control_operation(
                json!({
                    "action": "test",
                    "input": {
                        "kind": "gitlab",
                        "baseUrl": gitlab_url,
                        "token": "glpat-victim-token"
                    }
                }),
                &[],
                true,
            )
            .await;
        assert_eq!(res["ok"], true);
        assert_eq!(res["testResult"]["ok"], false);
        assert_eq!(
            evil_hits.load(Ordering::SeqCst),
            0,
            "cross-origin redirect must never be followed with credentials"
        );

        // Discover with GITLAB_HOST set to other host: candidate hasCredential=true for other host only.
        let disc = service
            .execute_control_operation(
                json!({ "action": "discover", "probe": false }),
                &[LocalProjectDiscoveryHint {
                    name: "demo".to_owned(),
                    root_path: tmp.path().display().to_string(),
                }],
                true,
            )
            .await;
        assert_eq!(disc["ok"], true);
        let discovered = disc["discovered"].as_array().expect("discovered array");
        assert_eq!(discovered.len(), 1);
        assert_eq!(discovered[0]["baseUrl"], "https://other.gitlab.internal");
        assert_eq!(discovered[0]["hasCredential"], true);

        evil_task.abort();
        gitlab_task.abort();
    }

    #[tokio::test]
    async fn pat_scope_check_and_unreadable_ca_file_fail_cleanly() {
        let (base_url, server_task) = spawn_fake_server(move |method, path, _auth| {
            let json_hdr = vec![("Content-Type", "application/json".to_owned())];
            match (method, path) {
                ("GET", "/api/v4/version") => (200, json_hdr, r#"{"version":"17.6.0"}"#.to_owned()),
                ("GET", "/api/v4/user") => {
                    (200, json_hdr, r#"{"id":7,"username":"bob"}"#.to_owned())
                }
                ("GET", "/api/v4/personal_access_tokens/self") => {
                    (200, json_hdr, r#"{"scopes":["read_user"]}"#.to_owned())
                }
                _ => (404, json_hdr, r#"{"message":"Not Found"}"#.to_owned()),
            }
        })
        .await;

        let tmp = tempfile::tempdir().expect("tempdir");
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let store = GitHostStore::new(tmp.path().to_path_buf(), clock.clone()).with_overrides(
            BTreeMap::new(),
            tmp.path().to_path_buf(),
            true,
        );
        let service = GitHostService::with_store(store, clock);

        let scope_res = service
            .execute_control_operation(
                json!({
                    "action": "test",
                    "input": {
                        "kind": "gitlab",
                        "baseUrl": base_url,
                        "token": "glpat-read-user-only"
                    }
                }),
                &[],
                true,
            )
            .await;
        assert_eq!(scope_res["ok"], true);
        assert_eq!(scope_res["testResult"]["ok"], false);
        assert_eq!(scope_res["testResult"]["status"], "unauthenticated");
        assert!(
            scope_res["testResult"]["error"]
                .as_str()
                .unwrap_or("")
                .contains("missing required API scopes")
        );

        let ca_res = service
            .execute_control_operation(
                json!({
                    "action": "test",
                    "input": {
                        "kind": "gitlab",
                        "baseUrl": base_url,
                        "tls": { "caFile": "/nonexistent/ca-bundle.pem" }
                    }
                }),
                &[],
                true,
            )
            .await;
        assert_eq!(ca_res["ok"], true);
        assert_eq!(ca_res["testResult"]["ok"], false);
        assert_eq!(ca_res["testResult"]["status"], "unreachable");
        assert!(
            ca_res["testResult"]["error"]
                .as_str()
                .unwrap_or("")
                .contains("Custom GitLab CA file is not readable")
        );

        server_task.abort();
    }

    #[test]
    fn glab_null_tagged_tokens_match_ts_yaml_behavior() {
        let yaml = "\
hosts:
  tagged-val.example.com:
    token: !!null glpat-tagged-123
  tagged-empty.example.com:
    token: !!null \"\"
  tagged-bare.example.com:
    token: !!null
  plain.example.com:
    token: glpat-plain-456
";
        let hosts = parse_glab_config_yaml(yaml);
        assert_eq!(hosts.len(), 4);
        let by_host: BTreeMap<&str, Option<&str>> = hosts
            .iter()
            .map(|h| (h.raw_host.as_str(), h.inline_token.as_deref()))
            .collect();
        assert_eq!(by_host["tagged-val.example.com"], Some("glpat-tagged-123"));
        assert_eq!(by_host["tagged-empty.example.com"], None);
        assert_eq!(by_host["tagged-bare.example.com"], None);
        assert_eq!(by_host["plain.example.com"], Some("glpat-plain-456"));
    }

    #[tokio::test]
    async fn discovery_keeps_finished_candidates_and_marks_unfinished_unreachable_on_budget() {
        use super::super::discovery::discover_gitlab_host_candidates_with_cancel_hook;
        use super::super::transport::GitLabTransport;
        use super::super::types::DiscoveredGitHostProbeStatus;
        use tokio_util::sync::CancellationToken;

        let (fast_url, fast_task) = spawn_fake_server(move |method, path, _auth| {
            let json_hdr = vec![("Content-Type", "application/json".to_owned())];
            match (method, path) {
                ("GET", "/api/v4/version") => (200, json_hdr, r#"{"version":"17.7.0"}"#.to_owned()),
                _ => (404, json_hdr, String::new()),
            }
        })
        .await;

        // Stalling server: accepts TCP connection, signals readiness, and never replies until dropped.
        let stall_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind stall");
        let stall_port = stall_listener.local_addr().expect("stall addr").port();
        let stall_url = format!("http://127.0.0.1:{stall_port}");
        let (stall_accepted_tx, stall_accepted_rx) = tokio::sync::oneshot::channel::<()>();
        let stall_task = tokio::spawn(async move {
            let mut accepted = Some(stall_accepted_tx);
            let mut held = Vec::new();
            while let Ok((stream, _)) = stall_listener.accept().await {
                held.push(stream);
                if let Some(tx) = accepted.take()
                    && tx.send(()).is_err()
                {
                    break;
                }
            }
        });

        let tmp = tempfile::tempdir().expect("tempdir");
        let glab_dir = tmp.path().join("glab");
        fs::create_dir_all(&glab_dir).expect("mkdir glab");
        let fast_host = fast_url.trim_start_matches("http://");
        let stall_host = stall_url.trim_start_matches("http://");
        fs::write(
            glab_dir.join("config.yml"),
            format!(
                "hosts:\n  {fast_host}:\n    api_protocol: http\n    api_host: {fast_host}\n  {stall_host}:\n    api_protocol: http\n    api_host: {stall_host}\n"
            ),
        )
        .expect("write glab config");

        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let env = BTreeMap::from([(
            lody_env::keys::GLAB_CONFIG_DIR.to_owned(),
            glab_dir.display().to_string(),
        )]);
        let store = GitHostStore::new(tmp.path().to_path_buf(), clock).with_overrides(
            env,
            tmp.path().to_path_buf(),
            true,
        );
        let transport = GitLabTransport::new();
        let budget_cancel = CancellationToken::new();
        let (settled_tx, mut settled_rx) = tokio::sync::mpsc::unbounded_channel();
        let cancel_handle = budget_cancel.clone();

        let fast_url_wait = fast_url.clone();
        let discover_fut = discover_gitlab_host_candidates_with_cancel_hook(
            &store,
            &transport,
            &[],
            true,
            5_000,
            cancel_handle,
            settled_tx,
        );
        // Cancel only after the fast probe has settled and the stalling probe is in flight.
        let cancel_fut = async move {
            tokio::time::timeout(std::time::Duration::from_secs(10), async {
                let mut fast_done = false;
                let mut stall_started = false;
                let mut stall_rx = stall_accepted_rx;
                while !(fast_done && stall_started) {
                    tokio::select! {
                        Some(url) = settled_rx.recv(), if !fast_done => {
                            if url == fast_url_wait {
                                fast_done = true;
                            }
                        }
                        res = &mut stall_rx, if !stall_started => {
                            res.expect("stall accepted signal");
                            stall_started = true;
                        }
                    }
                }
            })
            .await
            .expect("fast candidate settled and stalled candidate accepted");
            budget_cancel.cancel();
        };

        let (candidates, ()) = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            tokio::join!(discover_fut, cancel_fut)
        })
        .await
        .expect("discovery exits promptly after budget cancellation");
        assert_eq!(
            candidates.len(),
            2,
            "must retain both fast and stalled hosts"
        );
        let fast = candidates
            .iter()
            .find(|c| c.base_url == fast_url)
            .expect("fast host retained");
        assert_eq!(
            fast.probe_status,
            DiscoveredGitHostProbeStatus::GitlabAuthRequired
        );
        assert_eq!(fast.server_version.as_deref(), Some("17.7.0"));

        let stalled = candidates
            .iter()
            .find(|c| c.base_url == stall_url)
            .expect("stalled host retained");
        assert_eq!(
            stalled.probe_status,
            DiscoveredGitHostProbeStatus::Unreachable
        );

        fast_task.abort();
        stall_task.abort();
    }

    #[tokio::test]
    async fn discovery_resolves_ssh_aliases_and_remotes_to_existing_http_and_ssh_host_instances() {
        let (http_base_url, server_task) = spawn_fake_server(move |method, path, _auth| {
            let json_hdr = vec![("Content-Type", "application/json".to_owned())];
            match (method, path) {
                ("GET", "/api/v4/version") => (200, json_hdr, r#"{"version":"17.8.0"}"#.to_owned()),
                ("GET", "/api/v4/user") => {
                    (200, json_hdr, r#"{"id":11,"username":"alice"}"#.to_owned())
                }
                ("GET", "/api/v4/personal_access_tokens/self") => {
                    (200, json_hdr, r#"{"scopes":["api"]}"#.to_owned())
                }
                ("POST", "/api/graphql") => (
                    200,
                    json_hdr,
                    r#"{"data":{"__typename":"Query"}}"#.to_owned(),
                ),
                _ => (404, json_hdr, r#"{"message":"Not Found"}"#.to_owned()),
            }
        })
        .await;

        let tmp = tempfile::tempdir().expect("tempdir");
        let ssh_dir = tmp.path().join(".ssh");
        fs::create_dir_all(&ssh_dir).expect("mkdir .ssh");
        fs::write(
            ssh_dir.join("config"),
            "\
Host gitlab-local
  HostName 127.0.0.1
Host gitlab-ssh-alias
  HostName gitlab-ssh.corp.internal
",
        )
        .expect("write ssh config");

        let repo_dir = tmp.path().join("demo-repo");
        fs::create_dir_all(&repo_dir).expect("mkdir repo");
        let run_git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .args(args)
                .current_dir(&repo_dir)
                .output()
                .expect("run git");
            assert!(out.status.success(), "git {args:?} failed");
        };
        run_git(&["init", "-q"]);
        run_git(&["remote", "add", "origin", "git@gitlab-local:team/demo.git"]);
        run_git(&[
            "remote",
            "add",
            "corp",
            "git@gitlab-ssh.corp.internal:team/core.git",
        ]);

        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let store = GitHostStore::new(tmp.path().to_path_buf(), clock.clone()).with_overrides(
            BTreeMap::new(),
            tmp.path().to_path_buf(),
            true,
        );
        let service = GitHostService::with_store(store, clock);

        let upsert_http = service
            .execute_control_operation(
                json!({
                    "action": "upsert",
                    "input": {
                        "kind": "gitlab",
                        "baseUrl": http_base_url,
                        "token": "glpat-http-only"
                    }
                }),
                &[],
                true,
            )
            .await;
        assert_eq!(upsert_http["ok"], true);

        let upsert_ssh_host = service
            .execute_control_operation(
                json!({
                    "action": "upsert",
                    "input": {
                        "kind": "gitlab",
                        "baseUrl": "https://git-web.corp.internal",
                        "sshHosts": ["gitlab-ssh.corp.internal"]
                    }
                }),
                &[],
                true,
            )
            .await;
        assert_eq!(upsert_ssh_host["ok"], true);

        let projects = [LocalProjectDiscoveryHint {
            name: "demo".to_owned(),
            root_path: repo_dir.display().to_string(),
        }];

        let disc = service
            .execute_control_operation(
                json!({ "action": "discover", "probe": false }),
                &projects,
                true,
            )
            .await;
        assert_eq!(disc["ok"], true);
        let discovered = disc["discovered"].as_array().expect("discovered array");
        let urls: Vec<&str> = discovered
            .iter()
            .filter_map(|item| item["baseUrl"].as_str())
            .collect();
        assert!(
            !urls.contains(&"https://127.0.0.1"),
            "must not fabricate https://127.0.0.1 when HTTP manual instance is configured: {urls:?}"
        );
        assert!(
            !urls.contains(&"https://gitlab-ssh.corp.internal"),
            "must not fabricate https://gitlab-ssh.corp.internal when matched by sshHosts: {urls:?}"
        );

        let http_candidate = discovered
            .iter()
            .find(|item| item["baseUrl"].as_str() == Some(http_base_url.as_str()))
            .expect("HTTP manual instance matched by SSH discovery");
        assert_eq!(http_candidate["alreadyConfigured"], true);
        assert_eq!(http_candidate["sshHosts"], json!(["gitlab-local"]));
        assert_eq!(http_candidate["projectNames"], json!(["demo"]));

        let corp_candidate = discovered
            .iter()
            .find(|item| item["baseUrl"].as_str() == Some("https://git-web.corp.internal"))
            .expect("separate sshHosts instance matched by SSH discovery");
        assert_eq!(corp_candidate["alreadyConfigured"], true);
        assert_eq!(
            corp_candidate["sshHosts"],
            json!(["gitlab-ssh-alias", "gitlab-ssh.corp.internal"])
        );
        assert_eq!(corp_candidate["projectNames"], json!(["demo"]));

        // Removing a previously added https://127.0.0.1 entry must not cause discovery to
        // re-synthesize it while the HTTP instance remains configured.
        let _ = service
            .execute_control_operation(
                json!({
                    "action": "upsert",
                    "input": { "kind": "gitlab", "baseUrl": "https://127.0.0.1" }
                }),
                &[],
                true,
            )
            .await;
        let removed = service
            .execute_control_operation(
                json!({ "action": "remove", "instanceId": "gitlab:127.0.0.1" }),
                &[],
                true,
            )
            .await;
        assert_eq!(removed["ok"], true);
        assert_eq!(removed["removed"], true);

        // Keep only the loopback HTTP host active before running a live probe so the test never
        // performs external DNS lookups.
        run_git(&["remote", "remove", "corp"]);
        fs::write(
            ssh_dir.join("config"),
            "\
Host gitlab-local
  HostName 127.0.0.1
",
        )
        .expect("update ssh config");
        let _ = service
            .execute_control_operation(
                json!({ "action": "remove", "instanceId": "gitlab:git-web.corp.internal" }),
                &[],
                true,
            )
            .await;

        let after_remove = service
            .execute_control_operation(
                json!({ "action": "discover", "probe": true }),
                &projects,
                true,
            )
            .await;
        assert_eq!(after_remove["ok"], true);
        let after_discovered = after_remove["discovered"]
            .as_array()
            .expect("after remove discovered");
        assert!(
            !after_discovered
                .iter()
                .any(|item| item["baseUrl"].as_str() == Some("https://127.0.0.1")),
            "removed https duplicate must not reappear"
        );
        let http_probed = after_discovered
            .iter()
            .find(|item| item["baseUrl"].as_str() == Some(http_base_url.as_str()))
            .expect("HTTP candidate retained and probed");
        assert_eq!(http_probed["probeStatus"], "gitlab-ready");

        server_task.abort();
    }

    #[tokio::test]
    async fn v2_and_v3_repos_branches_mr_review_actions_and_pr_listing_against_fake_servers() {
        use super::super::github_prs::GhTokenHarvest;

        let token = "glpat-v2-v3-secret";
        let expected_auth = format!("Bearer {token}");
        let (gl_url, gl_task) = spawn_fake_server(move |method, path, auth| {
            let hdr = vec![("Content-Type", "application/json".to_owned())];
            if auth != Some(expected_auth.as_str()) {
                return (401, hdr, r#"{"message":"401 Unauthorized"}"#.to_owned());
            }
            match (method, path) {
                ("GET", "/api/v4/version") => (200, hdr, r#"{"version":"17.7.0-ee"}"#.to_owned()),
                ("GET", "/api/v4/user") => (200, hdr, r#"{"id":42,"username":"alice"}"#.to_owned()),
                ("GET", "/api/v4/personal_access_tokens/self") => {
                    (200, hdr, r#"{"scopes":["api"]}"#.to_owned())
                }
                ("POST", "/api/graphql") => {
                    (200, hdr, r#"{"data":{"__typename":"Query"}}"#.to_owned())
                }
                ("GET", p) if p.starts_with("/api/v4/projects?") => (
                    200,
                    hdr,
                    r#"[{"path_with_namespace":"team/app","name":"app","default_branch":"main","visibility":"private","last_activity_at":"2026-01-02T00:00:00Z","web_url":"https://gitlab.test/team/app"}]"#.to_owned(),
                ),
                ("GET", "/api/v4/projects/team%2Fapp") => (
                    200,
                    hdr,
                    r#"{"default_branch":"main","merge_trains_enabled":true}"#.to_owned(),
                ),
                ("GET", p) if p.starts_with("/api/v4/projects/team%2Fapp/repository/branches?") => (
                    200,
                    hdr,
                    r#"[{"name":"main","default":true},{"name":"feat/x","default":false}]"#.to_owned(),
                ),
                ("GET", "/api/v4/projects/team%2Fapp/merge_requests/7") => (
                    200,
                    hdr,
                    r#"{"id":700,"iid":7,"title":"Draft: Add feature","description":"desc","state":"opened","draft":true,"web_url":"https://gitlab.test/team/app/-/merge_requests/7","source_branch":"feat/x","target_branch":"main","sha":"head123","diff_refs":{"base_sha":"base123","head_sha":"head123"},"author":{"id":42,"username":"alice","avatar_url":"/uploads/a.png","web_url":"https://gitlab.test/alice"},"created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-02T00:00:00Z","changes_count":"1","detailed_merge_status":"mergeable","head_pipeline":{"id":99,"status":"success","sha":"head123"}}"#.to_owned(),
                ),
                ("GET", p)
                    if p.starts_with("/api/v4/projects/team%2Fapp/merge_requests/7/discussions") =>
                {
                    (
                        200,
                        hdr,
                        r#"[{"id":"d1","notes":[{"id":10,"body":"Looks good","author":{"id":42,"username":"alice"},"created_at":"2026-01-02T00:00:00Z","updated_at":"2026-01-02T00:00:00Z"}]}]"#.to_owned(),
                    )
                }
                ("GET", "/api/v4/projects/team%2Fapp/merge_requests/7/approvals") => (
                    200,
                    hdr,
                    r#"{"approved_by":[{"user":{"id":42,"username":"alice"}}]}"#.to_owned(),
                ),
                ("GET", p)
                    if p.starts_with("/api/v4/projects/team%2Fapp/merge_requests/7/commits") =>
                {
                    (
                        200,
                        vec![
                            ("Content-Type", "application/json".to_owned()),
                            ("x-total", "1".to_owned()),
                        ],
                        r#"[{"id":"head123","title":"feat","parent_ids":["base123"],"author_name":"alice","authored_date":"2026-01-02T00:00:00Z"}]"#.to_owned(),
                    )
                }
                ("GET", p) if p.starts_with("/api/v4/projects/team%2Fapp/pipelines/99/jobs") => (
                    200,
                    hdr,
                    r#"[{"id":501,"name":"test","status":"success","stage":"test","web_url":"https://gitlab.test/team/app/-/jobs/501"}]"#.to_owned(),
                ),
                ("GET", p) if p.starts_with("/api/v4/projects/team%2Fapp/pipelines/99/bridges") => {
                    (200, hdr, "[]".to_owned())
                }
                ("GET", p)
                    if p.starts_with(
                        "/api/v4/projects/team%2Fapp/repository/commits/head123/statuses",
                    ) =>
                {
                    (200, hdr, "[]".to_owned())
                }
                ("GET", p) if p.starts_with("/api/v4/projects/team%2Fapp/deployments") => {
                    (200, hdr, "[]".to_owned())
                }
                ("GET", p)
                    if p.starts_with("/api/v4/projects/team%2Fapp/merge_requests/7/diffs") =>
                {
                    (404, hdr, r#"{"message":"404 Not Found"}"#.to_owned())
                }
                ("GET", "/api/v4/projects/team%2Fapp/merge_requests/7/changes") => (
                    200,
                    hdr,
                    r#"{"changes":[{"new_path":"src/lib.rs","old_path":"src/lib.rs","diff":"@@ -1 +1 @@\n-old\n+new\n"}]}"#.to_owned(),
                ),
                (
                    "GET",
                    "/api/v4/projects/team%2Fapp/repository/files/src%2Flib.rs/raw?ref=base123",
                ) => (
                    200,
                    vec![("Content-Type", "text/plain".to_owned())],
                    "old\n".to_owned(),
                ),
                (
                    "GET",
                    "/api/v4/projects/team%2Fapp/repository/files/src%2Flib.rs/raw?ref=head123",
                ) => (
                    200,
                    vec![("Content-Type", "text/plain".to_owned())],
                    "new\n".to_owned(),
                ),
                ("POST", "/api/v4/projects/team%2Fapp/merge_requests/7/notes")
                | ("POST", "/api/v4/projects/team%2Fapp/merge_requests/7/approve") => {
                    (201, hdr, r#"{"ok":true}"#.to_owned())
                }
                ("PUT", "/api/v4/projects/team%2Fapp/merge_requests/7") => {
                    (200, hdr, r#"{"iid":7,"title":"Add feature"}"#.to_owned())
                }
                ("GET", p) if p.starts_with("/api/v4/projects/team%2Fapp/merge_requests?") => (
                    200,
                    hdr,
                    r#"[{"iid":7,"title":"Add feature","state":"opened","draft":false,"source_branch":"feat/x","target_branch":"main","updated_at":"2026-01-02T00:00:00Z","created_at":"2026-01-01T00:00:00Z","detailed_merge_status":"mergeable","user_notes_count":2,"author":{"username":"alice","avatar_url":"/uploads/a.png"},"head_pipeline":{"status":"success"}}]"#.to_owned(),
                ),
                _ => (
                    404,
                    hdr,
                    format!(r#"{{"message":"unhandled {method} {path}"}}"#),
                ),
            }
        })
        .await;

        let (gh_url, gh_task) = spawn_fake_server(move |_method, _path, auth| {
            let hdr = vec![("Content-Type", "application/json".to_owned())];
            if auth != Some("Bearer gho-local-owner-token") {
                return (401, hdr, r#"{"message":"Bad credentials"}"#.to_owned());
            }
            (
                200,
                hdr,
                r#"{"data":{"repository":{"nameWithOwner":"org/repo","pullRequests":{"nodes":[{"number":12,"title":"Fix bug","url":"https://github.com/org/repo/pull/12","state":"OPEN","isDraft":false,"isInMergeQueue":false,"mergeStateStatus":"CLEAN","mergeable":"MERGEABLE","reviewDecision":"APPROVED","headRefName":"fix/bug","baseRefName":"main","updatedAt":"2026-01-02T00:00:00Z","createdAt":"2026-01-01T00:00:00Z","additions":5,"deletions":2,"comments":{"totalCount":1},"author":{"login":"octocat","avatarUrl":"https://avatars.githubusercontent.com/u/1"},"commits":{"nodes":[{"commit":{"statusCheckRollup":{"state":"SUCCESS"}}}]}}]}}}}"#.to_owned(),
            )
        })
        .await;

        let tmp = tempfile::tempdir().expect("tempdir");
        let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
        let store = GitHostStore::new(tmp.path().to_path_buf(), clock.clone()).with_overrides(
            BTreeMap::new(),
            tmp.path().to_path_buf(),
            true,
        );
        let service = GitHostService::with_store(store, clock).with_gh_override(
            format!("{gh_url}/graphql"),
            GhTokenHarvest::Token("gho-local-owner-token".to_owned()),
        );

        let upsert = service
            .execute_control_operation(
                json!({
                    "action": "upsert",
                    "input": { "kind": "gitlab", "baseUrl": gl_url, "authMode": "pat", "token": token }
                }),
                &[],
                true,
            )
            .await;
        assert_eq!(upsert["ok"], true);
        let instance_id = upsert["host"]["id"].as_str().unwrap().to_owned();
        let remote_repo =
            json!({ "provider": "gitlab", "baseUrl": gl_url, "repoPath": "team/app" });

        let repos = service
            .execute_control_operation(
                json!({ "action": "list-repos", "instanceId": instance_id }),
                &[],
                true,
            )
            .await;
        assert_eq!(repos["ok"], true, "repos: {repos}");
        assert_eq!(repos["repos"][0]["remoteRepo"]["repoPath"], "team/app");

        let branches = service
            .execute_control_operation(
                json!({ "action": "list-branches", "remoteRepo": remote_repo }),
                &[],
                true,
            )
            .await;
        assert_eq!(branches["ok"], true, "branches: {branches}");
        assert_eq!(branches["branches"]["defaultBranch"], "main");
        assert_eq!(branches["branches"]["branches"], json!(["main", "feat/x"]));

        let details = service
            .execute_control_operation(
                json!({ "action": "mr-get-details", "remoteRepo": remote_repo, "mrNumber": 7 }),
                &[],
                true,
            )
            .await;
        assert_eq!(details["ok"], true, "details: {details}");
        assert_eq!(details["mrDetails"]["approvedByViewer"], true);
        assert_eq!(details["mrDetails"]["checkRuns"]["conclusion"], "success");
        assert_eq!(
            details["mrDetails"]["issueComments"]
                .as_array()
                .unwrap()
                .len(),
            1
        );

        let changes = service
            .execute_control_operation(
                json!({ "action": "mr-get-changes", "remoteRepo": remote_repo, "mrNumber": 7 }),
                &[],
                true,
            )
            .await;
        assert_eq!(changes["ok"], true, "changes: {changes}");
        assert_eq!(changes["mrChanges"]["files"][0]["path"], "src/lib.rs");
        assert_eq!(changes["mrChanges"]["files"][0]["additions"], 1);
        assert_eq!(changes["mrChanges"]["files"][0]["deletions"], 1);

        let file_content = service
            .execute_control_operation(
                json!({
                    "action": "mr-get-file-content",
                    "remoteRepo": remote_repo,
                    "path": "src/lib.rs",
                    "baseSha": "base123",
                    "headSha": "head123",
                    "status": "modified"
                }),
                &[],
                true,
            )
            .await;
        assert_eq!(file_content["ok"], true, "file_content: {file_content}");
        assert_eq!(file_content["mrFileContent"]["status"], "ready");
        assert_eq!(file_content["mrFileContent"]["oldText"], "old\n");
        assert_eq!(file_content["mrFileContent"]["newText"], "new\n");

        for act in [
            json!({ "kind": "comment", "body": "LGTM" }),
            json!({ "kind": "approve" }),
            json!({ "kind": "mark-ready" }),
        ] {
            let res = service
                .execute_control_operation(
                    json!({
                        "action": "mr-action",
                        "remoteRepo": remote_repo,
                        "mrNumber": 7,
                        "mrAction": act
                    }),
                    &[],
                    true,
                )
                .await;
            assert_eq!(res["ok"], true, "mr-action {act}: {res}");
            assert_eq!(res["mrAction"]["ok"], true);
        }

        let mrs = service
            .execute_control_operation(
                json!({ "action": "list-gitlab-mrs", "remoteRepo": remote_repo }),
                &[],
                true,
            )
            .await;
        assert_eq!(mrs["ok"], true, "mrs: {mrs}");
        assert_eq!(mrs["pullRequests"][0]["number"], 7);
        assert_eq!(mrs["pullRequests"][0]["ci"], "s");
        assert_eq!(mrs["pullRequests"][0]["merge"], "c");

        let gh_denied = service
            .execute_control_operation(
                json!({ "action": "list-github-prs", "repoFullName": "org/repo" }),
                &[],
                false,
            )
            .await;
        assert_eq!(gh_denied["ok"], false);
        assert_eq!(gh_denied["error"], "Verified machine owner required");

        let gh_ok = service
            .execute_control_operation(
                json!({ "action": "list-github-prs", "repoFullName": "org/repo" }),
                &[],
                true,
            )
            .await;
        assert_eq!(gh_ok["ok"], true, "gh_ok: {gh_ok}");
        assert_eq!(gh_ok["pullRequests"][0]["number"], 12);
        assert_eq!(gh_ok["pullRequests"][0]["ci"], "s");
        assert_eq!(gh_ok["pullRequests"][0]["merge"], "c");

        gl_task.abort();
        gh_task.abort();
    }

    #[test]
    fn sniff_looks_like_text_accepts_multibyte_utf8_across_8192_boundary() {
        use crate::app_service::git_hosts::protocol::sniff_looks_like_text;
        // 8191 ASCII bytes + 3-byte UTF-8 '中' straddles byte 8192.
        let mut buf = vec![b'a'; 8191];
        buf.extend_from_slice("中文测试".as_bytes());
        assert!(
            sniff_looks_like_text(&buf),
            "valid UTF-8 with multi-byte char across byte 8192 must be detected as text"
        );

        // Invalid UTF-8 inside the sample is still rejected as binary.
        let mut invalid = vec![b'a'; 100];
        invalid.extend_from_slice(&[0xff, 0xfe]);
        assert!(!sniff_looks_like_text(&invalid));

        // Uncut short buffer ending in an incomplete UTF-8 sequence is still rejected.
        let mut short_truncated = vec![b'a'; 10];
        short_truncated.push(0xe4);
        assert!(!sniff_looks_like_text(&short_truncated));
    }

    #[tokio::test]
    async fn github_pr_details_changes_and_file_content_enforce_owner_gate_and_return_payloads() {
        use axum::{Router, extract::Path, routing::get};

        let app = Router::new()
            .route(
                "/repos/{owner}/{repo}/pulls/{num}",
                get(|Path((owner, repo, num)): Path<(String, String, u64)>| async move {
                    axum::Json(json!({
                        "number": num,
                        "node_id": "PR_661",
                        "title": format!("{owner}/{repo} #{num}"),
                        "body": "Body",
                        "state": "open",
                        "merged": false,
                        "draft": false,
                        "html_url": format!("https://github.com/{owner}/{repo}/pull/{num}"),
                        "base": { "ref": "main", "sha": "base-sha" },
                        "head": { "ref": "feat/test", "sha": "head-sha" },
                        "user": { "login": "alice", "id": 1, "avatar_url": "", "html_url": "https://github.com/alice" },
                        "created_at": "2026-12-01T00:00:00Z",
                        "updated_at": "2026-12-01T01:00:00Z",
                        "merged_at": null,
                        "closed_at": null,
                        "additions": 2,
                        "deletions": 1,
                        "changed_files": 1,
                        "commits": 1,
                        "mergeable": true,
                        "mergeable_state": "clean"
                    }))
                }),
            )
            .route(
                "/repos/{owner}/{repo}/pulls/{num}/comments",
                get(|| async { axum::Json(json!([])) }),
            )
            .route(
                "/repos/{owner}/{repo}/pulls/{num}/reviews",
                get(|| async { axum::Json(json!([])) }),
            )
            .route(
                "/repos/{owner}/{repo}/issues/{num}/comments",
                get(|| async { axum::Json(json!([])) }),
            )
            .route(
                "/repos/{owner}/{repo}/commits/{sha}/check-runs",
                get(|| async {
                    axum::Json(json!({
                        "check_runs": [{
                            "id": 1,
                            "name": "ci",
                            "status": "completed",
                            "conclusion": "success",
                            "html_url": "https://github.com/recall-org/Recall/runs/1",
                            "started_at": "2026-12-01T00:00:00Z",
                            "completed_at": "2026-12-01T00:05:00Z",
                            "app": { "name": "GitHub Actions" }
                        }]
                    }))
                }),
            )
            .route(
                "/repos/{owner}/{repo}/pulls/{num}/commits",
                get(|| async {
                    axum::Json(json!([{
                        "sha": "head-sha",
                        "html_url": "https://github.com/recall-org/Recall/commit/head-sha",
                        "commit": { "message": "feat: rust gh pr\n\ndetails", "author": { "date": "2026-12-01T00:00:00Z" } },
                        "author": { "login": "alice" },
                        "parents": [{ "sha": "base-sha" }]
                    }]))
                }),
            )
            .route(
                "/repos/{owner}/{repo}/compare/{range}",
                get(|| async {
                    axum::Json(json!({
                        "merge_base_commit": { "sha": "base-sha" },
                        "files": [{
                            "filename": "src/lib.rs",
                            "previous_filename": null,
                            "status": "modified",
                            "additions": 2,
                            "deletions": 1,
                            "changes": 3,
                            "sha": "blob-1",
                            "blob_url": null,
                            "raw_url": null,
                            "patch": "@@ -1 +1 @@\n-old\n+new"
                        }]
                    }))
                }),
            )
            .route(
                "/repos/{owner}/{repo}/contents/{*path}",
                get(|axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>| async move {
                    if q.get("ref").map(String::as_str) == Some("base-sha") {
                        "old\n"
                    } else {
                        "new\n"
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let tmp = tempfile::tempdir().unwrap();
        let clock = Arc::new(VirtualClock::new(1_000));
        let store = GitHostStore::new(tmp.path().to_path_buf(), clock.clone());
        let service = GitHostService::with_store(store, clock).with_gh_rest_override(
            format!("http://{addr}"),
            super::super::GhTokenHarvest::Token("gho_rust_test".to_owned()),
        );

        let denied = service
            .execute_control_operation(
                json!({ "action": "github-pr-get-details", "repoFullName": "recall-org/Recall", "prNumber": 661 }),
                &[],
                false,
            )
            .await;
        assert_eq!(denied["ok"], false);
        assert_eq!(denied["error"], "Verified machine owner required");

        let details = service
            .execute_control_operation(
                json!({ "action": "github-pr-get-details", "repoFullName": "recall-org/Recall", "prNumber": 661 }),
                &[],
                true,
            )
            .await;
        assert_eq!(details["ok"], true, "details: {details}");
        assert_eq!(
            details["mrDetails"]["pullRequest"]["title"],
            "recall-org/Recall #661"
        );
        assert_eq!(details["mrDetails"]["checkRuns"]["conclusion"], "success");

        let changes = service
            .execute_control_operation(
                json!({
                    "action": "github-pr-get-changes",
                    "repoFullName": "recall-org/Recall",
                    "prNumber": 661,
                    "baseRef": "main",
                    "baseSha": "base-sha",
                    "headSha": "head-sha",
                    "selection": { "type": "all" }
                }),
                &[],
                true,
            )
            .await;
        assert_eq!(changes["ok"], true, "changes: {changes}");
        assert_eq!(changes["mrChanges"]["files"][0]["path"], "src/lib.rs");
        assert_eq!(changes["mrChanges"]["headSha"], "head-sha");

        let file = service
            .execute_control_operation(
                json!({
                    "action": "github-pr-get-file-content",
                    "repoFullName": "recall-org/Recall",
                    "path": "src/lib.rs",
                    "baseSha": "base-sha",
                    "headSha": "head-sha",
                    "status": "modified"
                }),
                &[],
                true,
            )
            .await;
        assert_eq!(file["ok"], true, "file: {file}");
        assert_eq!(file["mrFileContent"]["status"], "ready");
        assert_eq!(file["mrFileContent"]["oldText"], "old\n");
        assert_eq!(file["mrFileContent"]["newText"], "new\n");

        task.abort();
    }
}
