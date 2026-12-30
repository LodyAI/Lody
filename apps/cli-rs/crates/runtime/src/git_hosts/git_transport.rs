use super::GitHostService;
use super::types::GitHostKind;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use sha2::{Digest, Sha256};

fn derive_gitlab_repo_id(base_url: &str, repo_path: &str) -> Result<String, String> {
    let normalized_base = base_url.trim().trim_end_matches('/').to_ascii_lowercase();
    let trimmed_path = repo_path.trim().trim_matches('/');
    let without_git = if trimmed_path.len() >= 4
        && trimmed_path[trimmed_path.len() - 4..].eq_ignore_ascii_case(".git")
    {
        &trimmed_path[..trimmed_path.len() - 4]
    } else {
        trimmed_path
    };
    let normalized_path = without_git.to_ascii_lowercase();
    if normalized_base.is_empty() || normalized_path.is_empty() {
        return Err("Invalid GitLab repository reference: empty baseUrl or repoPath".to_owned());
    }
    let without_scheme = normalized_base
        .split_once("://")
        .map_or(normalized_base.as_str(), |(_, rest)| rest);
    let authority = without_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or(without_scheme);
    let host_only = if let Some(rest) = authority.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        authority
            .rsplit_once('@')
            .map_or(authority, |(_, h)| h)
            .split(':')
            .next()
            .unwrap_or("")
    };
    let mut slug = String::with_capacity(host_only.len().min(32));
    let mut prev_dash = false;
    for ch in host_only.to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' {
            slug.push(ch);
            prev_dash = false;
        } else if !prev_dash {
            slug.push('-');
            prev_dash = true;
        }
    }
    let bounded: String = slug.trim_matches('-').chars().take(32).collect();
    let slug = if bounded.is_empty() { "host" } else { &bounded };
    let digest = Sha256::digest(format!("{normalized_base}|{normalized_path}").as_bytes());
    Ok(format!("gitlab---{slug}---{}", &hex::encode(digest)[..12]))
}

/// Per-call Git transport parameters for a managed GitLab bare clone / worktree.
/// Keeps `clone_url` strictly secret-free; auth and TLS overrides ride in `config_entries`
/// as `GIT_CONFIG_COUNT`/`KEY`/`VALUE` env overlay.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitLabGitTransport {
    pub repo_id: String,
    pub clone_url: String,
    pub config_entries: Vec<(String, String)>,
}

/// Validates and normalizes a GitLab repository path (including nested subgroups),
/// stripping leading/trailing slashes and an optional trailing `.git` suffix.
pub(crate) fn normalize_repo_path_segments(repo_path: &str) -> Option<Vec<String>> {
    let trimmed = repo_path.trim().trim_matches('/');
    let without_git =
        if trimmed.len() >= 4 && trimmed[trimmed.len() - 4..].eq_ignore_ascii_case(".git") {
            &trimmed[..trimmed.len() - 4]
        } else {
            trimmed
        };
    let segments: Vec<String> = without_git
        .split('/')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect();
    if segments.len() < 2 {
        return None;
    }
    for seg in &segments {
        if seg == "."
            || seg == ".."
            || seg.contains('\\')
            || seg.contains(':')
            || seg.chars().any(char::is_control)
        {
            return None;
        }
    }
    Some(segments)
}

impl GitHostService {
    /// Mirrors TS `GitHostService.resolveGitLabGitTransport`.
    pub async fn resolve_gitlab_git_transport(
        &self,
        base_url: &str,
        repo_path: &str,
    ) -> Result<GitLabGitTransport, String> {
        let normalized_base = super::types::normalize_git_host_base_url(base_url)
            .ok_or_else(|| format!("Invalid GitLab host URL: {base_url}"))?;
        let instance = self
            .store
            .find_by_base_url(GitHostKind::Gitlab, &normalized_base)
            .map(|entry| entry.config)
            .unwrap_or_else(|| super::types::GitLabInstanceConfig {
                id: super::types::derive_git_host_instance_id(
                    GitHostKind::Gitlab,
                    &normalized_base,
                )
                .unwrap_or_else(|| "gitlab".to_owned()),
                kind: GitHostKind::Gitlab,
                display_name: None,
                base_url: normalized_base.clone(),
                ssh_hosts: None,
                auth_mode: super::types::GitHostAuthMode::Auto,
                env_var: None,
                tls: None,
            });
        let segments = normalize_repo_path_segments(repo_path)
            .ok_or_else(|| format!("Invalid GitLab repository path: {repo_path}"))?;
        let clone_url = format!("{}/{}.git", instance.base_url, segments.join("/"));
        let repo_id = derive_gitlab_repo_id(&instance.base_url, &segments.join("/"))?;
        let token = self.store.resolve_raw_token(&instance).await;

        let mut config_entries = Vec::new();
        if let Some(tok) = token.filter(|t| !t.is_empty()) {
            let basic = BASE64.encode(format!("oauth2:{tok}"));
            config_entries.push((
                format!("http.{}.extraHeader", instance.base_url),
                format!("Authorization: Basic {basic}"),
            ));
            config_entries.push((
                format!("credential.{}.helper", instance.base_url),
                String::new(),
            ));
        }
        if let Some(tls) = &instance.tls {
            if let Some(ca_file) = tls
                .ca_file
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                config_entries.push((
                    format!("http.{}.sslCAInfo", instance.base_url),
                    ca_file.to_owned(),
                ));
            }
            if tls.insecure_skip_verify == Some(true) {
                config_entries.push((
                    format!("http.{}.sslVerify", instance.base_url),
                    "false".to_owned(),
                ));
            }
        }
        Ok(GitLabGitTransport {
            repo_id,
            clone_url,
            config_entries,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::store::GitHostStore;
    use super::super::types::{GitHostTlsConfig, GitHostUpsertInput};
    use super::*;
    use lody_ports::VirtualClock;
    use std::collections::BTreeMap;
    use std::sync::Arc;

    #[tokio::test]
    async fn resolves_secret_free_clone_url_with_scoped_auth_and_tls_entries() {
        let tmp = tempfile::tempdir().unwrap();
        let clock = Arc::new(VirtualClock::new(1_700_000_000_000));
        let store = GitHostStore::new(tmp.path().to_path_buf(), Arc::clone(&clock) as _);
        let store = store.with_overrides(BTreeMap::new(), tmp.path().to_path_buf(), true);
        let svc = GitHostService::with_store(store, clock);

        svc.store
            .upsert_instance(&GitHostUpsertInput {
                id: None,
                kind: Some(GitHostKind::Gitlab),
                base_url: "https://git.corp.example:8443".to_owned(),
                display_name: Some("Corp GitLab".to_owned()),
                ssh_hosts: None,
                auth_mode: None,
                env_var: None,
                token: Some(Some("glpat-test-token-123".to_owned())),
                tls: Some(Some(GitHostTlsConfig {
                    ca_file: Some("/etc/ssl/corp-ca.pem".to_owned()),
                    insecure_skip_verify: Some(true),
                })),
            })
            .unwrap();

        let transport = svc
            .resolve_gitlab_git_transport("https://git.corp.example:8443/", "/team/sub/app.git")
            .await
            .unwrap();
        assert_eq!(
            transport.clone_url,
            "https://git.corp.example:8443/team/sub/app.git"
        );
        assert!(!transport.clone_url.contains("glpat-test-token-123"));
        let expected_basic = BASE64.encode("oauth2:glpat-test-token-123");
        assert_eq!(
            transport.config_entries,
            vec![
                (
                    "http.https://git.corp.example:8443.extraHeader".to_owned(),
                    format!("Authorization: Basic {expected_basic}"),
                ),
                (
                    "credential.https://git.corp.example:8443.helper".to_owned(),
                    String::new(),
                ),
                (
                    "http.https://git.corp.example:8443.sslCAInfo".to_owned(),
                    "/etc/ssl/corp-ca.pem".to_owned(),
                ),
                (
                    "http.https://git.corp.example:8443.sslVerify".to_owned(),
                    "false".to_owned(),
                ),
            ]
        );
        assert!(
            svc.resolve_gitlab_git_transport("https://git.corp.example:8443", "../escape")
                .await
                .is_err()
        );
    }

    #[cfg(unix)]
    mod unix_https_e2e {
        use super::*;
        use lody_ports::execution::{GitLabCheckout, WorktreePort};
        use lody_ports::{PortErrorKind, SessionId, VirtualClock};
        use lody_worktree::GitWorktreeManager;
        use std::fs;
        use std::io::{BufRead, BufReader};
        use std::os::unix::fs::PermissionsExt;
        use std::path::{Path, PathBuf};
        use std::process::{Child, Command, Stdio};

        const HTTPS_GIT_SERVER_PY: &str = r#"
import base64
import http.server
import os
import ssl
import subprocess
import sys

root, git_http_backend, cert_path, key_path, token = sys.argv[1:6]
expected_auth = "Basic " + base64.b64encode(("oauth2:" + token).encode()).decode()

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def handle_git(self):
        if self.headers.get("Authorization", "") != expected_auth:
            self.send_response(401)
            self.send_header("WWW-Authenticate", 'Basic realm="GitLab"')
            self.send_header("Content-Length", "0")
            self.send_header("Connection", "close")
            self.end_headers()
            return
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length) if length > 0 else b""
        path_only, _, query = self.path.partition("?")
        env = os.environ.copy()
        env.update({
            "GIT_PROJECT_ROOT": root,
            "GIT_HTTP_EXPORT_ALL": "1",
            "REQUEST_METHOD": self.command,
            "PATH_INFO": path_only,
            "QUERY_STRING": query,
            "CONTENT_TYPE": self.headers.get("Content-Type", ""),
            "REMOTE_USER": "oauth2",
        })
        if length > 0:
            env["CONTENT_LENGTH"] = str(length)
        proc = subprocess.run([git_http_backend], input=body, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
        head, _, payload = proc.stdout.partition(b"\r\n\r\n")
        if not payload and b"\n\n" in proc.stdout:
            head, _, payload = proc.stdout.partition(b"\n\n")
        status_code = 200
        headers = []
        for raw_line in head.splitlines():
            line = raw_line.decode("latin1")
            if line.lower().startswith("status:"):
                status_code = int(line.split(":", 1)[1].strip().split()[0])
            elif ":" in line:
                k, v = line.split(":", 1)
                headers.append((k.strip(), v.strip()))
        self.send_response(status_code)
        for k, v in headers:
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    do_GET = handle_git
    do_POST = handle_git

server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(certfile=cert_path, keyfile=key_path)
server.socket = ctx.wrap_socket(server.socket, server_side=True)
print(f"PORT={server.server_address[1]}", flush=True)
server.serve_forever()
"#;

        struct ServerGuard {
            child: Child,
            port: u16,
        }

        impl Drop for ServerGuard {
            fn drop(&mut self) {
                drop(self.child.kill());
                drop(self.child.wait());
            }
        }

        fn find_git_http_backend() -> Option<PathBuf> {
            let out = Command::new("git").arg("--exec-path").output().ok()?;
            if !out.status.success() {
                return None;
            }
            let path =
                PathBuf::from(String::from_utf8_lossy(&out.stdout).trim()).join("git-http-backend");
            path.is_file().then_some(path)
        }

        fn generate_ca_and_server_cert(dir: &Path) -> (PathBuf, PathBuf, PathBuf) {
            let (ca_key, ca_cert) = (dir.join("ca.key"), dir.join("ca.pem"));
            let (srv_key, srv_csr, srv_cert) = (
                dir.join("srv.key"),
                dir.join("srv.csr"),
                dir.join("srv.pem"),
            );
            let ext = dir.join("ext.cnf");
            fs::write(&ext, "subjectAltName=IP:127.0.0.1\n").unwrap();
            for args in [
                vec![
                    "req",
                    "-x509",
                    "-newkey",
                    "rsa:2048",
                    "-nodes",
                    "-keyout",
                    ca_key.to_str().unwrap(),
                    "-out",
                    ca_cert.to_str().unwrap(),
                    "-days",
                    "1",
                    "-subj",
                    "/CN=LodyTestCA",
                ],
                vec![
                    "req",
                    "-newkey",
                    "rsa:2048",
                    "-nodes",
                    "-keyout",
                    srv_key.to_str().unwrap(),
                    "-out",
                    srv_csr.to_str().unwrap(),
                    "-subj",
                    "/CN=127.0.0.1",
                ],
                vec![
                    "x509",
                    "-req",
                    "-in",
                    srv_csr.to_str().unwrap(),
                    "-CA",
                    ca_cert.to_str().unwrap(),
                    "-CAkey",
                    ca_key.to_str().unwrap(),
                    "-CAcreateserial",
                    "-out",
                    srv_cert.to_str().unwrap(),
                    "-days",
                    "1",
                    "-extfile",
                    ext.to_str().unwrap(),
                ],
            ] {
                assert!(
                    Command::new("openssl")
                        .args(args)
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status()
                        .unwrap()
                        .success()
                );
            }
            (ca_cert, srv_cert, srv_key)
        }

        fn seed_bare_repo(root: &Path, repo_rel: &str) -> PathBuf {
            let bare = root.join(format!("{repo_rel}.git"));
            fs::create_dir_all(bare.parent().unwrap()).unwrap();
            assert!(
                Command::new("git")
                    .args(["init", "--bare", "-b", "main", bare.to_str().unwrap()])
                    .status()
                    .unwrap()
                    .success()
            );
            let work = root.join("seed-work");
            fs::create_dir_all(&work).unwrap();
            fs::write(work.join("README.md"), "hello gitlab\n").unwrap();
            for args in [
                vec!["init", "-b", "main"],
                vec!["config", "user.email", "test@example.invalid"],
                vec!["config", "user.name", "Test User"],
                vec!["add", "README.md"],
                vec!["commit", "-m", "initial"],
                vec!["remote", "add", "origin", bare.to_str().unwrap()],
                vec!["push", "-u", "origin", "main"],
            ] {
                assert!(
                    Command::new("git")
                        .current_dir(&work)
                        .args(args)
                        .status()
                        .unwrap()
                        .success()
                );
            }
            assert!(
                Command::new("git")
                    .current_dir(&bare)
                    .args(["config", "http.receivepack", "true"])
                    .status()
                    .unwrap()
                    .success()
            );
            bare
        }

        fn start_https_git_server(
            root: &Path,
            backend: &Path,
            srv_cert: &Path,
            srv_key: &Path,
            token: &str,
        ) -> ServerGuard {
            let mut child = Command::new("python3")
                .args([
                    "-c",
                    HTTPS_GIT_SERVER_PY,
                    root.to_str().unwrap(),
                    backend.to_str().unwrap(),
                    srv_cert.to_str().unwrap(),
                    srv_key.to_str().unwrap(),
                    token,
                ])
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let mut line = String::new();
            BufReader::new(child.stdout.take().unwrap())
                .read_line(&mut line)
                .unwrap();
            let port = line
                .trim()
                .strip_prefix("PORT=")
                .expect("server port")
                .parse()
                .unwrap();
            ServerGuard { child, port }
        }

        fn write_git_host_files(
            data_dir: &Path,
            base_url: &str,
            token: &str,
            ca_file: Option<&Path>,
            insecure_skip_verify: bool,
        ) {
            let instance_id = super::super::super::types::derive_git_host_instance_id(
                GitHostKind::Gitlab,
                base_url,
            )
            .expect("valid derived id");
            let hosts = serde_json::json!({
                "version": 1,
                "instances": [{
                    "id": instance_id,
                    "kind": "gitlab",
                    "baseUrl": base_url,
                    "authMode": "pat",
                    "tls": {
                        "caFile": ca_file.map(|p| p.to_string_lossy().to_string()),
                        "insecureSkipVerify": insecure_skip_verify,
                    }
                }]
            });
            fs::write(
                data_dir.join("git-hosts.json"),
                serde_json::to_string_pretty(&hosts).unwrap(),
            )
            .unwrap();
            let creds = serde_json::json!({
                "version": 1,
                "tokens": { instance_id: token }
            });
            let creds_path = data_dir.join("git-host-credentials.json");
            fs::write(&creds_path, serde_json::to_string_pretty(&creds).unwrap()).unwrap();
            fs::set_permissions(&creds_path, fs::Permissions::from_mode(0o600)).unwrap();
        }

        fn assert_no_secret_under_dir(dir: &Path, needles: &[&str]) {
            let mut stack = vec![dir.to_path_buf()];
            while let Some(cur) = stack.pop() {
                for entry in fs::read_dir(&cur).unwrap() {
                    let path = entry.unwrap().path();
                    let meta = fs::symlink_metadata(&path).unwrap();
                    if meta.is_dir() {
                        stack.push(path);
                    } else if meta.is_file() {
                        let bytes = fs::read(&path).unwrap();
                        for needle in needles {
                            assert!(
                                !bytes.windows(needle.len()).any(|w| w == needle.as_bytes()),
                                "secret leaked into {}",
                                path.display()
                            );
                        }
                    }
                }
            }
        }

        #[tokio::test]
        async fn gitlab_https_create_agent_fetch_push_fork_resume_and_tls_modes() {
            let Some(backend) = find_git_http_backend() else {
                eprintln!("skipping: git-http-backend not found");
                return;
            };
            if Command::new("openssl").arg("version").output().is_err()
                || Command::new("python3").arg("--version").output().is_err()
            {
                eprintln!("skipping: openssl or python3 not found");
                return;
            }

            let tmp = tempfile::tempdir().unwrap();
            let (cert_dir, git_root, data_dir, repos_root) = (
                tmp.path().join("certs"),
                tmp.path().join("git-root"),
                tmp.path().join("data"),
                tmp.path().join("repos"),
            );
            for d in [&cert_dir, &git_root, &data_dir] {
                fs::create_dir_all(d).unwrap();
            }

            let (ca_cert, srv_cert, srv_key) = generate_ca_and_server_cert(&cert_dir);
            let bare_origin = seed_bare_repo(&git_root, "group/sub/app");
            let token = "glpat-e2e-secret-token-987654";
            let basic_secret = BASE64.encode(format!("oauth2:{token}"));
            let server = start_https_git_server(&git_root, &backend, &srv_cert, &srv_key, token);
            let base_url = format!("https://127.0.0.1:{}", server.port);
            let repo_path = "group/sub/app";
            let clock = Arc::new(VirtualClock::new(1_700_000_000_000));

            // Git runs with only this base environment: a `git` wrapper on `PATH` or inherited
            // `GIT_*` settings (an agent session has both) change how a rejected token is reported.
            let path_env = "/usr/local/bin:/usr/bin:/bin";
            let home = tmp.path().join("home");
            let checkout_env = |entries: &[(String, String)]| {
                lody_env::gitlab_checkout_env_from(
                    BTreeMap::from([
                        ("PATH".to_string(), path_env.to_string()),
                        ("HOME".to_string(), home.to_string_lossy().into_owned()),
                    ]),
                    entries,
                )
            };

            // Wrong token must fail with Forbidden and never leak the token.
            let bad_dir = tmp.path().join("bad-data");
            fs::create_dir_all(&bad_dir).unwrap();
            write_git_host_files(
                &bad_dir,
                &base_url,
                "glpat-wrong-token",
                Some(&ca_cert),
                false,
            );
            let bad_transport = GitHostService::new(bad_dir, Arc::clone(&clock) as _)
                .resolve_gitlab_git_transport(&base_url, repo_path)
                .await
                .unwrap();
            let manager = GitWorktreeManager::new(repos_root.clone());
            let err = manager
                .checkout_gitlab(
                    GitLabCheckout {
                        repo_id: bad_transport.repo_id,
                        clone_url: bad_transport.clone_url,
                        environment: checkout_env(&bad_transport.config_entries),
                        local_fork_source: None,
                    },
                    &SessionId("bad-sid".into()),
                    lody_ports::WorktreeBranchMode::Auto { base: None },
                )
                .unwrap_err();
            assert_eq!(err.kind(), PortErrorKind::Forbidden);
            assert!(!err.message().contains("glpat-wrong-token"));

            // Valid token + custom CA creates worktree over HTTPS.
            write_git_host_files(&data_dir, &base_url, token, Some(&ca_cert), false);
            let transport = GitHostService::new(data_dir, Arc::clone(&clock) as _)
                .resolve_gitlab_git_transport(&base_url, repo_path)
                .await
                .unwrap();
            assert!(!transport.clone_url.contains(token));
            let parent_sid = SessionId("parent-gl-1".into());
            let parent_lease = manager
                .checkout_gitlab(
                    GitLabCheckout {
                        repo_id: transport.repo_id.clone(),
                        clone_url: transport.clone_url.clone(),
                        environment: checkout_env(&transport.config_entries),
                        local_fork_source: None,
                    },
                    &parent_sid,
                    lody_ports::WorktreeBranchMode::Auto { base: None },
                )
                .expect("create GitLab worktree over HTTPS with custom CA");
            assert_eq!(parent_lease.base_branch.as_deref(), Some("main"));

            // Push a new commit upstream to `main`; a second session explicitly requesting `main`
            // must fetch and start from the new commit, never from the frozen `refs/heads/main`.
            let seed_work = git_root.join("seed-work");
            fs::write(seed_work.join("README.md"), "updated upstream\n").unwrap();
            for args in [
                vec!["add", "README.md"],
                vec!["commit", "-m", "upstream advance"],
                vec!["push", "origin", "main"],
            ] {
                assert!(
                    Command::new("git")
                        .current_dir(&seed_work)
                        .args(args)
                        .status()
                        .unwrap()
                        .success()
                );
            }
            let second_lease = manager
                .checkout_gitlab(
                    GitLabCheckout {
                        repo_id: transport.repo_id.clone(),
                        clone_url: transport.clone_url.clone(),
                        environment: checkout_env(&transport.config_entries),
                        local_fork_source: None,
                    },
                    &SessionId("fresh-gl-2".into()),
                    lody_ports::WorktreeBranchMode::Auto { base: Some("main") },
                )
                .expect("create second GitLab worktree on main");
            assert_eq!(
                fs::read_to_string(second_lease.worktree_path.join("README.md")).unwrap(),
                "updated upstream\n"
            );

            // Agent subprocess fetch/push with GIT_CONFIG_* overlay appended onto existing count.
            let unauth = Command::new("git")
                .current_dir(&parent_lease.worktree_path)
                .env_clear()
                .env("PATH", path_env)
                .env("GIT_TERMINAL_PROMPT", "0")
                .args(["fetch", "origin"])
                .output()
                .unwrap();
            assert!(!unauth.status.success());

            let mut agent_env = BTreeMap::from([
                ("GIT_CONFIG_COUNT".to_string(), "1".to_string()),
                ("GIT_CONFIG_KEY_0".to_string(), "core.autocrlf".to_string()),
                ("GIT_CONFIG_VALUE_0".to_string(), "false".to_string()),
            ]);
            let overlay =
                lody_env::append_git_config_env_overlay(&agent_env, &transport.config_entries);
            agent_env.extend(overlay);
            agent_env.insert("GIT_TERMINAL_PROMPT".to_string(), "0".to_string());
            for args in [
                vec!["fetch", "origin"],
                vec!["push", "origin", "HEAD:refs/heads/agent-push"],
            ] {
                let out = Command::new("git")
                    .current_dir(&parent_lease.worktree_path)
                    .env_clear()
                    .env("PATH", path_env)
                    .envs(&agent_env)
                    .args(&args)
                    .output()
                    .unwrap();
                assert!(
                    out.status.success(),
                    "agent git {:?} failed: {}",
                    args,
                    String::from_utf8_lossy(&out.stderr)
                );
            }
            assert!(
                Command::new("git")
                    .current_dir(&bare_origin)
                    .args(["rev-parse", "--verify", "refs/heads/agent-push"])
                    .output()
                    .unwrap()
                    .status
                    .success()
            );

            // Unpushed local commit survives fork into child worktree.
            fs::write(parent_lease.worktree_path.join("local.txt"), "unpushed\n").unwrap();
            for args in [
                vec!["config", "user.email", "agent@example.invalid"],
                vec!["config", "user.name", "Agent"],
                vec!["add", "local.txt"],
                vec!["commit", "-m", "local unpushed"],
            ] {
                assert!(
                    Command::new("git")
                        .current_dir(&parent_lease.worktree_path)
                        .args(args)
                        .status()
                        .unwrap()
                        .success()
                );
            }
            let child_lease = manager
                .checkout_gitlab(
                    GitLabCheckout {
                        repo_id: transport.repo_id.clone(),
                        clone_url: transport.clone_url.clone(),
                        environment: checkout_env(&transport.config_entries),
                        local_fork_source: Some(parent_lease.branch_name.clone()),
                    },
                    &SessionId("child-gl-1".into()),
                    lody_ports::WorktreeBranchMode::Auto {
                        base: Some(&parent_lease.branch_name),
                    },
                )
                .expect("fork child from local parent branch");
            assert_eq!(
                fs::read_to_string(child_lease.worktree_path.join("local.txt")).unwrap(),
                "unpushed\n"
            );
            assert_ne!(child_lease.branch_name, parent_lease.branch_name);

            // Stopping the HTTPS server proves resume and restore run strictly offline.
            drop(server);
            let resumed = manager
                .checkout_gitlab(
                    GitLabCheckout {
                        repo_id: transport.repo_id.clone(),
                        clone_url: transport.clone_url.clone(),
                        environment: checkout_env(&transport.config_entries),
                        local_fork_source: None,
                    },
                    &parent_sid,
                    lody_ports::WorktreeBranchMode::Auto { base: None },
                )
                .expect("resume offline");
            assert_eq!(resumed.branch_name, parent_lease.branch_name);

            fs::remove_dir_all(&parent_lease.worktree_path).unwrap();
            let restored = manager
                .checkout_gitlab(
                    GitLabCheckout {
                        repo_id: transport.repo_id.clone(),
                        clone_url: transport.clone_url.clone(),
                        environment: checkout_env(&transport.config_entries),
                        local_fork_source: None,
                    },
                    &parent_sid,
                    lody_ports::WorktreeBranchMode::Restore {
                        branch: &parent_lease.branch_name,
                        base: None,
                    },
                )
                .expect("restore offline");
            assert_eq!(
                fs::read_to_string(restored.worktree_path.join("local.txt")).unwrap(),
                "unpushed\n"
            );
            assert_no_secret_under_dir(&repos_root, &[token, &basic_secret]);

            // insecureSkipVerify (sslVerify=false) works without caFile.
            let server2 = start_https_git_server(&git_root, &backend, &srv_cert, &srv_key, token);
            let base_url2 = format!("https://127.0.0.1:{}", server2.port);
            let insecure_dir = tmp.path().join("insecure-data");
            fs::create_dir_all(&insecure_dir).unwrap();
            write_git_host_files(&insecure_dir, &base_url2, token, None, true);
            let insecure_transport = GitHostService::new(insecure_dir, Arc::clone(&clock) as _)
                .resolve_gitlab_git_transport(&base_url2, repo_path)
                .await
                .unwrap();
            assert!(
                insecure_transport
                    .config_entries
                    .iter()
                    .any(|(k, v)| k.ends_with(".sslVerify") && v == "false")
            );
            let insecure_repos = tmp.path().join("insecure-repos");
            let insecure_lease = GitWorktreeManager::new(insecure_repos.clone())
                .checkout_gitlab(
                    GitLabCheckout {
                        repo_id: insecure_transport.repo_id,
                        clone_url: insecure_transport.clone_url,
                        environment: checkout_env(&insecure_transport.config_entries),
                        local_fork_source: None,
                    },
                    &SessionId("insecure-sid".into()),
                    lody_ports::WorktreeBranchMode::Auto { base: None },
                )
                .expect("clone over HTTPS with sslVerify=false");
            assert_eq!(
                fs::read_to_string(insecure_lease.worktree_path.join("README.md")).unwrap(),
                "updated upstream\n"
            );
            assert_no_secret_under_dir(&insecure_repos, &[token, &basic_secret]);
        }

        #[test]
        fn gitlab_checkout_env_preserves_global_gitconfig_and_existing_git_config_count() {
            let tmp = tempfile::tempdir().unwrap();
            let global_cfg = tmp.path().join("global.gitconfig");
            fs::write(&global_cfg, "[lody]\n\ttestGlobal = preserved\n").unwrap();
            let path_env = lody_env::env_var_trimmed("PATH").unwrap_or_default();
            let base = BTreeMap::from([
                ("PATH".to_owned(), path_env.clone()),
                (
                    "GIT_CONFIG_GLOBAL".to_owned(),
                    global_cfg.to_string_lossy().to_string(),
                ),
                ("GIT_CONFIG_COUNT".to_owned(), "1".to_owned()),
                ("GIT_CONFIG_KEY_0".to_owned(), "lody.existingEnv".to_owned()),
                ("GIT_CONFIG_VALUE_0".to_owned(), "alive".to_owned()),
                (
                    "LODY_GIT_CRED_BROKER_TOKEN".to_owned(),
                    "must-be-dropped".to_owned(),
                ),
                (
                    "LODY_GIT_CRED_BROKER_URL".to_owned(),
                    "http://127.0.0.1:1".to_owned(),
                ),
            ]);
            let env = lody_env::gitlab_checkout_env_from(
                base,
                &[(
                    "http.https://gitlab.example.com.sslVerify".to_owned(),
                    "false".to_owned(),
                )],
            );
            assert!(!env.contains_key("LODY_GIT_CRED_BROKER_TOKEN"));
            assert!(!env.contains_key("LODY_GIT_CRED_BROKER_URL"));
            assert_eq!(
                env.get("GIT_TERMINAL_PROMPT").map(String::as_str),
                Some("0")
            );
            assert_eq!(env.get("GIT_CONFIG_COUNT").map(String::as_str), Some("2"));
            assert_eq!(
                env.get("GIT_CONFIG_GLOBAL").map(String::as_str),
                Some(global_cfg.to_str().unwrap())
            );
            for (key, expected) in [
                ("lody.testGlobal", "preserved"),
                ("lody.existingEnv", "alive"),
                ("http.https://gitlab.example.com.sslVerify", "false"),
            ] {
                let out = Command::new("git")
                    .env_clear()
                    .envs(&env)
                    .args(["config", "--get", key])
                    .output()
                    .unwrap();
                assert!(out.status.success(), "git config --get {key} failed");
                assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), expected);
            }
        }
    }
}
