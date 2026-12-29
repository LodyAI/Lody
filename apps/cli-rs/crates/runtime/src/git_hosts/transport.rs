use super::protocol::{
    GitLabConnectionTestResult, GitLabUnauthenticatedReason, GitLabUnreachableReason,
    GitLabVersionProbeOutcome, GitLabViewerInfo, classify_gitlab_version_response,
    is_tls_error_message, normalize_repo_path_segments, sanitize_secret_error,
};
use super::types::{GitHostTlsConfig, GitLabInstanceConfig};
use lody_ports::encode_uri_component;
use parking_lot::Mutex;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue};
use reqwest::{Certificate, Client, redirect};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tokio::sync::Semaphore;
use url::Url;

const DEFAULT_TIMEOUT_MS: u64 = 20_000;
const DEFAULT_INTERACTIVE_CONCURRENCY: usize = 4;
const MAX_SAME_ORIGIN_REDIRECTS: usize = 5;

#[derive(Debug, Clone, PartialEq, Eq)]
struct AllowedOrigin {
    scheme: String,
    host: String,
    port: Option<u16>,
}

impl AllowedOrigin {
    fn from_base_url(base_url: &str) -> Result<Self, String> {
        let parsed = Url::parse(base_url).map_err(|err| format!("Invalid GitLab URL: {err}"))?;
        let host = parsed
            .host_str()
            .ok_or_else(|| "GitLab URL missing host".to_owned())?
            .to_ascii_lowercase();
        Ok(Self {
            scheme: parsed.scheme().to_ascii_lowercase(),
            host,
            port: parsed.port_or_known_default(),
        })
    }

    fn matches(&self, url: &Url) -> bool {
        let Some(host) = url.host_str() else {
            return false;
        };
        url.scheme().eq_ignore_ascii_case(&self.scheme)
            && host.eq_ignore_ascii_case(&self.host)
            && url.port_or_known_default() == self.port
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ClientCacheKey {
    origin: AllowedOrigin,
    ca_file: Option<String>,
    ca_mtime: Option<SystemTime>,
    insecure_skip_verify: bool,
}

#[derive(Debug, Clone)]
pub struct GitLabHttpError {
    pub status: u16,
    pub message: String,
}

impl std::fmt::Display for GitLabHttpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

pub fn build_gitlab_project_api_base(instance: &GitLabInstanceConfig, repo_path: &str) -> String {
    let clean = match normalize_repo_path_segments(repo_path) {
        Some(segs) => segs.join("/"),
        None => {
            let trimmed = repo_path.trim().trim_matches('/');
            if trimmed.len() >= 4 && trimmed[trimmed.len() - 4..].eq_ignore_ascii_case(".git") {
                trimmed[..trimmed.len() - 4].to_owned()
            } else {
                trimmed.to_owned()
            }
        }
    };
    format!(
        "{}/api/v4/projects/{}",
        instance.base_url,
        encode_uri_component(&clean)
    )
}

pub enum ViewerFetchOutcome {
    Ok(GitLabViewerInfo),
    Err {
        status: Option<u16>,
        insufficient_scope: bool,
        error: String,
        tls_error: bool,
    },
}

pub struct GitLabTransport {
    interactive_semaphore: Arc<Semaphore>,
    clients: Mutex<HashMap<String, (ClientCacheKey, Client)>>,
    default_timeout_ms: u64,
}

impl GitLabTransport {
    pub fn new() -> Self {
        Self {
            interactive_semaphore: Arc::new(Semaphore::new(DEFAULT_INTERACTIVE_CONCURRENCY)),
            clients: Mutex::new(HashMap::new()),
            default_timeout_ms: DEFAULT_TIMEOUT_MS,
        }
    }

    pub fn clear_instance_state(&self, instance_id: &str) {
        self.clients.lock().remove(instance_id);
    }

    pub async fn rest_json(
        &self,
        instance: &GitLabInstanceConfig,
        token: &str,
        method: reqwest::Method,
        url: &str,
        json_body: Option<&Value>,
    ) -> Result<(Value, HeaderMap, u16), GitLabHttpError> {
        let res = self
            .send_request(instance, method, url, Some(token), json_body, None)
            .await
            .map_err(|(message, _)| GitLabHttpError { status: 0, message })?;
        let status = res.status().as_u16();
        let headers = res.headers().clone();
        if !res.status().is_success() {
            let text = res.text().await.unwrap_or_default();
            let message = extract_gitlab_error_message(status, &text);
            return Err(GitLabHttpError {
                status,
                message: sanitize_secret_error(&message, Some(token)),
            });
        }
        if status == 204 {
            return Ok((Value::Null, headers, status));
        }
        let text = res.text().await.unwrap_or_default();
        if text.trim().is_empty() {
            return Ok((Value::Null, headers, status));
        }
        let data: Value = serde_json::from_str(&text).map_err(|err| GitLabHttpError {
            status,
            message: format!("Invalid GitLab JSON response: {err}"),
        })?;
        Ok((data, headers, status))
    }

    pub async fn rest_raw(
        &self,
        instance: &GitLabInstanceConfig,
        token: &str,
        method: reqwest::Method,
        url: &str,
    ) -> Result<reqwest::Response, (String, bool)> {
        self.send_request(instance, method, url, Some(token), None, None)
            .await
    }

    fn build_client(
        origin: AllowedOrigin,
        tls: Option<&GitHostTlsConfig>,
    ) -> Result<(ClientCacheKey, Client), String> {
        let ca_file = tls
            .and_then(|t| t.ca_file.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let insecure_skip_verify = tls.and_then(|t| t.insecure_skip_verify) == Some(true);
        let ca_mtime = match ca_file.as_deref() {
            Some(path) => {
                let meta = fs::metadata(path).map_err(|err| {
                    format!("Custom GitLab CA file is not readable ({path}): {err}")
                })?;
                Result::ok(meta.modified())
            }
            None => None,
        };
        let key = ClientCacheKey {
            origin: origin.clone(),
            ca_file: ca_file.clone(),
            ca_mtime,
            insecure_skip_verify,
        };

        let policy_origin = origin;
        let policy = redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() >= MAX_SAME_ORIGIN_REDIRECTS {
                return attempt.stop();
            }
            // Never forward Authorization headers to a different scheme, host, or port.
            if !policy_origin.matches(attempt.url()) {
                return attempt.stop();
            }
            attempt.follow()
        });

        let mut builder = Client::builder().redirect(policy);
        if let Some(path) = ca_file.as_deref() {
            let pem = fs::read(path)
                .map_err(|err| format!("Custom GitLab CA file is not readable ({path}): {err}"))?;
            let certs = Certificate::from_pem_bundle(&pem)
                .map_err(|err| format!("Invalid custom GitLab CA PEM bundle ({path}): {err}"))?;
            for cert in certs {
                builder = builder.add_root_certificate(cert);
            }
        }
        if insecure_skip_verify {
            builder = builder.danger_accept_invalid_certs(true);
        }

        let client = builder
            .build()
            .map_err(|err| format!("Failed to construct GitLab HTTP client: {err}"))?;
        Ok((key, client))
    }

    fn client_for_instance(&self, instance: &GitLabInstanceConfig) -> Result<Client, String> {
        let origin = AllowedOrigin::from_base_url(&instance.base_url)?;
        let ca_file = instance
            .tls
            .as_ref()
            .and_then(|t| t.ca_file.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let insecure_skip_verify =
            instance.tls.as_ref().and_then(|t| t.insecure_skip_verify) == Some(true);
        let ca_mtime = match ca_file.as_deref() {
            Some(path) => {
                let meta = fs::metadata(path).map_err(|err| {
                    format!("Custom GitLab CA file is not readable ({path}): {err}")
                })?;
                Result::ok(meta.modified())
            }
            None => None,
        };
        let desired_key = ClientCacheKey {
            origin: origin.clone(),
            ca_file,
            ca_mtime,
            insecure_skip_verify,
        };

        {
            let guard = self.clients.lock();
            if let Some((cached_key, client)) = guard.get(&instance.id)
                && *cached_key == desired_key
            {
                return Ok(client.clone());
            }
        }

        let (key, client) = Self::build_client(origin, instance.tls.as_ref())?;
        self.clients
            .lock()
            .insert(instance.id.clone(), (key, client.clone()));
        Ok(client)
    }

    fn build_headers(token: Option<&str>, is_json_body: bool) -> Result<HeaderMap, String> {
        let mut headers = HeaderMap::new();
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
        if is_json_body {
            headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        }
        if let Some(tok) = token {
            let val = HeaderValue::from_str(&format!("Bearer {tok}"))
                .map_err(|_| "GitLab token contains invalid header characters".to_owned())?;
            headers.insert(AUTHORIZATION, val);
        }
        Ok(headers)
    }

    async fn send_request(
        &self,
        instance: &GitLabInstanceConfig,
        method: reqwest::Method,
        url: &str,
        token: Option<&str>,
        json_body: Option<&Value>,
        timeout_ms: Option<u64>,
    ) -> Result<reqwest::Response, (String, bool)> {
        let _permit = self
            .interactive_semaphore
            .acquire()
            .await
            .map_err(|err| (err.to_string(), false))?;
        let client = self
            .client_for_instance(instance)
            .map_err(|msg| (msg, false))?;
        let headers =
            Self::build_headers(token, json_body.is_some()).map_err(|msg| (msg, false))?;
        let timeout = Duration::from_millis(timeout_ms.unwrap_or(self.default_timeout_ms));
        let mut req = client
            .request(method, url)
            .headers(headers)
            .timeout(timeout);
        if let Some(body) = json_body {
            req = req.json(body);
        }
        req.send().await.map_err(|err| {
            let full = format!("{err:#}");
            let safe = sanitize_secret_error(&full, token);
            let tls = is_tls_error_message(&safe);
            (safe, tls)
        })
    }

    async fn fetch_version(
        &self,
        instance: &GitLabInstanceConfig,
        token: Option<&str>,
        timeout_ms: Option<u64>,
    ) -> Result<GitLabVersionProbeOutcome, (String, bool)> {
        let url = format!("{}/api/v4/version", instance.base_url);
        let res = self
            .send_request(
                instance,
                reqwest::Method::GET,
                &url,
                token,
                None,
                timeout_ms,
            )
            .await?;
        let status = res.status().as_u16();
        let headers = res.headers().clone();
        let needs_body = (200..300).contains(&status) || status == 401 || status == 403;
        let body_text = if needs_body {
            res.text().await.unwrap_or_default()
        } else {
            String::new()
        };
        Ok(classify_gitlab_version_response(
            status, &headers, &body_text,
        ))
    }

    pub async fn fetch_viewer(
        &self,
        instance: &GitLabInstanceConfig,
        token: &str,
        timeout_ms: Option<u64>,
    ) -> ViewerFetchOutcome {
        let url = format!("{}/api/v4/user", instance.base_url);
        let res = match self
            .send_request(
                instance,
                reqwest::Method::GET,
                &url,
                Some(token),
                None,
                timeout_ms,
            )
            .await
        {
            Ok(r) => r,
            Err((error, tls_error)) => {
                return ViewerFetchOutcome::Err {
                    status: None,
                    insufficient_scope: false,
                    error,
                    tls_error,
                };
            }
        };
        let status = res.status().as_u16();
        if !res.status().is_success() {
            let www_auth = match res.headers().get("www-authenticate") {
                Some(v) => v.to_str().unwrap_or_default(),
                None => "",
            };
            let insufficient_scope =
                status == 403 && www_auth.to_ascii_lowercase().contains("insufficient_scope");
            return ViewerFetchOutcome::Err {
                status: Some(status),
                insufficient_scope,
                error: format!("HTTP {status}"),
                tls_error: false,
            };
        }
        let body = match res.json::<Value>().await {
            Ok(v) => v,
            Err(_) => {
                return ViewerFetchOutcome::Err {
                    status: Some(status),
                    insufficient_scope: false,
                    error: "Invalid /api/v4/user response".to_owned(),
                    tls_error: false,
                };
            }
        };
        let id = match body.get("id") {
            Some(Value::Number(n)) => n.to_string(),
            Some(Value::String(s)) if !s.trim().is_empty() => s.trim().to_owned(),
            _ => String::new(),
        };
        let username = body
            .get("username")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_owned();
        if id.is_empty() || username.is_empty() {
            return ViewerFetchOutcome::Err {
                status: Some(status),
                insufficient_scope: false,
                error: "Invalid /api/v4/user response".to_owned(),
                tls_error: false,
            };
        }
        let name = body
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        ViewerFetchOutcome::Ok(GitLabViewerInfo { id, username, name })
    }

    pub async fn test_connection(
        &self,
        instance: &GitLabInstanceConfig,
        token: Option<&str>,
        timeout_ms: Option<u64>,
    ) -> GitLabConnectionTestResult {
        let Some(token) = token.map(str::trim).filter(|s| !s.is_empty()) else {
            return match self.fetch_version(instance, None, timeout_ms).await {
                Ok(GitLabVersionProbeOutcome::GitLabVersion { server_version }) => {
                    GitLabConnectionTestResult::Unauthenticated {
                        reason: GitLabUnauthenticatedReason::MissingToken,
                        server_version: Some(server_version),
                        error: "No GitLab credential available for this instance.".to_owned(),
                    }
                }
                Ok(GitLabVersionProbeOutcome::GitLabAuthRequired { .. }) => {
                    GitLabConnectionTestResult::Unauthenticated {
                        reason: GitLabUnauthenticatedReason::MissingToken,
                        server_version: None,
                        error: "GitLab requires a personal access token for this instance."
                            .to_owned(),
                    }
                }
                Ok(GitLabVersionProbeOutcome::NotGitLab { status }) => {
                    GitLabConnectionTestResult::Unreachable {
                        reason: GitLabUnreachableReason::NotGitLab,
                        server_version: None,
                        error: format!(
                            "Endpoint does not appear to be a GitLab API server (HTTP {status})."
                        ),
                    }
                }
                Ok(GitLabVersionProbeOutcome::HttpError { status }) => {
                    GitLabConnectionTestResult::Unreachable {
                        reason: GitLabUnreachableReason::NetworkOrHttp,
                        server_version: None,
                        error: format!("Endpoint returned HTTP {status}."),
                    }
                }
                Err((error, tls_error)) => GitLabConnectionTestResult::Unreachable {
                    reason: if tls_error {
                        GitLabUnreachableReason::TlsError
                    } else {
                        GitLabUnreachableReason::NetworkOrHttp
                    },
                    server_version: None,
                    error,
                },
            };
        };

        let (viewer, version_res) = tokio::join!(
            self.fetch_viewer(instance, token, timeout_ms),
            self.fetch_version(instance, Some(token), timeout_ms)
        );
        let server_version = match version_res {
            Ok(GitLabVersionProbeOutcome::GitLabVersion { server_version }) => Some(server_version),
            _ => None,
        };

        let viewer_info = match viewer {
            ViewerFetchOutcome::Ok(info) => info,
            ViewerFetchOutcome::Err {
                status,
                insufficient_scope,
                error,
                tls_error,
            } => {
                if status == Some(401) {
                    return GitLabConnectionTestResult::Unauthenticated {
                        reason: GitLabUnauthenticatedReason::RejectedToken,
                        server_version,
                        error: "GitLab rejected the token (401 Unauthorized).".to_owned(),
                    };
                }
                if insufficient_scope {
                    return GitLabConnectionTestResult::Unauthenticated {
                        reason: GitLabUnauthenticatedReason::RejectedToken,
                        server_version,
                        error:
                            "GitLab token is missing required API scopes (grant api or read_api)."
                                .to_owned(),
                    };
                }
                if tls_error {
                    return GitLabConnectionTestResult::Unreachable {
                        reason: GitLabUnreachableReason::TlsError,
                        server_version: None,
                        error,
                    };
                }
                return GitLabConnectionTestResult::Unreachable {
                    reason: GitLabUnreachableReason::NetworkOrHttp,
                    server_version,
                    error: match status {
                        Some(code) => format!(
                            "GitLab API returned HTTP {code}. Verify the instance URL and subpath."
                        ),
                        None => error,
                    },
                };
            }
        };

        // Verify PAT scopes via `/personal_access_tokens/self` (GitLab 16.0+) so a
        // `read_user`-only token fails fast instead of reporting Connected.
        let pat_url = format!("{}/api/v4/personal_access_tokens/self", instance.base_url);
        if let Ok(pat_res) = self
            .send_request(
                instance,
                reqwest::Method::GET,
                &pat_url,
                Some(token),
                None,
                timeout_ms,
            )
            .await
            && pat_res.status().is_success()
            && let Ok(pat_body) = pat_res.json::<Value>().await
            && let Some(arr) = pat_body.get("scopes").and_then(Value::as_array)
        {
            let scopes: Vec<String> = arr
                .iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_ascii_lowercase())
                .collect();
            if !scopes.iter().any(|s| s == "api" || s == "read_api") {
                let list = if scopes.is_empty() {
                    "none".to_owned()
                } else {
                    scopes.join(", ")
                };
                return GitLabConnectionTestResult::Unauthenticated {
                    reason: GitLabUnauthenticatedReason::RejectedToken,
                    server_version,
                    error: format!(
                        "GitLab token is missing required API scopes (grant api or read_api; current: {list})."
                    ),
                };
            }
        }

        let mut graphql_supported = false;
        let gql_url = format!("{}/api/graphql", instance.base_url);
        let gql_body = json!({ "query": "{ __typename }" });
        if let Ok(gql_res) = self
            .send_request(
                instance,
                reqwest::Method::POST,
                &gql_url,
                Some(token),
                Some(&gql_body),
                timeout_ms,
            )
            .await
            && gql_res.status().is_success()
            && let Ok(body) = gql_res.json::<Value>().await
        {
            graphql_supported = body
                .get("data")
                .and_then(|d| d.get("__typename"))
                .is_some_and(Value::is_string);
        }

        GitLabConnectionTestResult::Connected {
            account: viewer_info.username,
            user_id: viewer_info.id,
            server_version,
            graphql_supported,
        }
    }
}

fn extract_gitlab_error_message(status: u16, text: &str) -> String {
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(text)
        && let Some(msg) = map.get("message").or_else(|| map.get("error"))
    {
        if let Some(s) = msg.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            return s.to_owned();
        }
        if let Some(arr) = msg.as_array()
            && !arr.is_empty()
        {
            let parts: Vec<String> = arr
                .iter()
                .map(|v| match v.as_str() {
                    Some(s) => s.to_owned(),
                    None => v.to_string(),
                })
                .collect();
            return parts.join("; ");
        }
        if msg.is_object() {
            return msg.to_string();
        }
    }
    let trimmed = text.trim();
    if trimmed.is_empty() {
        format!("GitLab HTTP {status}")
    } else {
        let preview: String = trimmed.chars().take(300).collect();
        format!("GitLab HTTP {status}: {preview}")
    }
}
