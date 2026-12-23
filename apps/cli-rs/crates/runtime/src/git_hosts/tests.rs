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
            .execute_control_operation(json!({ "action": "test", "instanceId": instance_id }), &[])
            .await;
        assert_eq!(test_res["ok"], true);
        assert_eq!(test_res["testResult"]["ok"], true);
        assert_eq!(test_res["testResult"]["status"], "connected");
        assert!(!test_res.to_string().contains(secret_token));

        // 4. List without token leak
        let list_res = service
            .execute_control_operation(json!({ "action": "list" }), &[])
            .await;
        assert_eq!(list_res["ok"], true);
        assert!(!list_res.to_string().contains(secret_token));

        // 5. Remove cleans both config and token
        let remove_res = service
            .execute_control_operation(
                json!({ "action": "remove", "instanceId": instance_id }),
                &[],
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
        use super::super::discovery::discover_gitlab_host_candidates_with_budget;
        use super::super::transport::GitLabTransport;
        use super::super::types::DiscoveredGitHostProbeStatus;

        let (fast_url, fast_task) = spawn_fake_server(move |method, path, _auth| {
            let json_hdr = vec![("Content-Type", "application/json".to_owned())];
            match (method, path) {
                ("GET", "/api/v4/version") => (200, json_hdr, r#"{"version":"17.7.0"}"#.to_owned()),
                _ => (404, json_hdr, String::new()),
            }
        })
        .await;

        // Stalling server: accepts TCP connection and never replies until dropped.
        let stall_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind stall");
        let stall_port = stall_listener.local_addr().expect("stall addr").port();
        let stall_url = format!("http://127.0.0.1:{stall_port}");
        let stall_task = tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((stream, _)) = stall_listener.accept().await {
                held.push(stream);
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

        let candidates =
            discover_gitlab_host_candidates_with_budget(&store, &transport, &[], true, 5_000, 150)
                .await;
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
}
