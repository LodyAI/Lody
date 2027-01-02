//! Local MCP tool discovery (`mcp/list-tools`) and local authentication (`mcp/authentication` v2).
//!
//! Shares the owner-only private file store `<LodyDataDir>/mcp-auth/<sha256(key)>.secret`
//! (0o700 dir, 0o600 files, O_NOFOLLOW) and exact JSON credential/target schema with the
//! TypeScript CLI so sign-ins survive daemon restarts and work across both engines.

use crate::mcp_mounts::auth_local::{
    AuthMode, MCP_AUTH_DIR_NAME, OAuthClientInfo, OAuthToken, Settings, StoredCredential,
    credential_key, file_vault,
};
use crate::mcp_mounts::{contains_reserved_mcp_env_reference, reserved_mcp_env};
use crate::mcp_relay::{McpRelayRegistry, RelayLease, RelayLeaseKey};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_env::HostEnv;
use lody_ports::{
    ClockPort, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort, MachineId, PortError,
    PortErrorKind, PortResult, UserId, WorkspaceId,
};
use parking_lot::{Mutex, RwLock};
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::process::Command;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;
use url::Url;
use zeroize::Zeroizing;

const MAX_AUTH_FIELDS: usize = 64;
const MAX_AUTH_JSON_BYTES: usize = 64 * 1024;
const MAX_AUTH_VALUE_LEN: usize = 16_384;
const MAX_TOOLS: usize = 2_000;
const MAX_TOOL_PAGES: usize = 100;
const TOOL_DISCOVERY_TIMEOUT: Duration = Duration::from_secs(30);
const OAUTH_HTTP_TIMEOUT: Duration = Duration::from_secs(15);
const OAUTH_ATTEMPT_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const OAUTH_COMPLETE_WAIT: Duration = Duration::from_secs(60);
const OAUTH_REFRESH_SKEW_MS: u64 = 30_000;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct McpServerMeta {
    id: String,
    name: String,
    transport: String,
    connection: Option<McpConnectionInput>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct McpConnectionInput {
    transport: String,
    #[serde(default)]
    authentication: Option<String>,
    #[serde(default)]
    command: Option<String>,
    #[serde(default)]
    args: Option<Vec<String>>,
    #[serde(default)]
    env: BTreeMap<String, String>,
    #[serde(default)]
    env_passthrough: Option<Vec<String>>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    bearer_token: Option<String>,
    #[serde(default)]
    headers: BTreeMap<String, String>,
}

#[derive(Clone, Debug)]
struct NormalizedTarget {
    server_id: String,
    transport: String,
    is_local_auth: bool,
    identity_json: String,
    fingerprint: String,
    /// Resolved HTTP URL (with host `${VAR}` expanded).
    url: Option<String>,
    /// Resolved stdio command & args (with host `${VAR}` expanded).
    command: Option<String>,
    args: Vec<String>,
    /// Shared env/headers resolved from host environment.
    resolved_headers: BTreeMap<String, String>,
    resolved_env: BTreeMap<String, String>,
    has_shared_http_auth: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct IdentityStdio<'a> {
    transport: &'static str,
    command: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    args: Option<&'a [String]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    env_passthrough: Option<&'a [String]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    authentication: Option<&'static str>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    env: BTreeMap<&'a str, &'a str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct IdentityHttp<'a> {
    transport: &'static str,
    url: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    authentication: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bearer_token: Option<&'a str>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    headers: BTreeMap<&'a str, &'a str>,
}

#[derive(Clone, Debug)]
struct OAuthCallback {
    code: String,
    iss: Option<String>,
}

#[derive(Clone, Debug)]
struct CachedAuthState {
    target: String,
    value: Value,
}

struct ActiveAttempt {
    id: String,
    state: String,
    cancel: CancellationToken,
    pasted_tx: Mutex<Option<oneshot::Sender<Result<OAuthCallback, &'static str>>>>,
    status: Mutex<Value>,
    done: tokio::sync::watch::Receiver<bool>,
}

#[derive(Clone, Debug, Deserialize)]
struct ResourceMetadata {
    resource: String,
    #[serde(default)]
    authorization_servers: Vec<String>,
    #[serde(default)]
    scopes_supported: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
struct AuthServerMetadata {
    issuer: Option<String>,
    authorization_endpoint: Option<String>,
    token_endpoint: Option<String>,
    registration_endpoint: Option<String>,
}

#[derive(Clone, Debug)]
struct OAuthDiscovery {
    issuer: String,
    resource: Option<String>,
    authorization_endpoint: String,
    token_endpoint: String,
    registration_endpoint: Option<String>,
    scope: Option<String>,
}

pub struct McpAuthService {
    machine_id: MachineId,
    data_dir: RwLock<Option<PathBuf>>,
    clock: Arc<dyn ClockPort>,
    data_plane_slot: Arc<RwLock<Option<Arc<dyn DataPlaneSyncPort>>>>,
    push_sink_slot: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    attempts: Mutex<BTreeMap<String, Arc<ActiveAttempt>>>,
    states: Mutex<BTreeMap<String, CachedAuthState>>,
    cred_locks: Mutex<BTreeMap<String, Arc<tokio::sync::Mutex<()>>>>,
    auth_revisions: Mutex<BTreeMap<String, u64>>,
    relays: McpRelayRegistry,
    shutdown: CancellationToken,
}

impl McpAuthService {
    pub fn new(
        machine_id: MachineId,
        data_dir: Option<PathBuf>,
        clock: Arc<dyn ClockPort>,
        data_plane_slot: Arc<RwLock<Option<Arc<dyn DataPlaneSyncPort>>>>,
        push_sink_slot: Arc<RwLock<Option<Arc<dyn DataPlanePushSink>>>>,
    ) -> Self {
        Self {
            machine_id,
            data_dir: RwLock::new(data_dir),
            clock,
            data_plane_slot,
            push_sink_slot,
            attempts: Mutex::new(BTreeMap::new()),
            states: Mutex::new(BTreeMap::new()),
            cred_locks: Mutex::new(BTreeMap::new()),
            auth_revisions: Mutex::new(BTreeMap::new()),
            relays: McpRelayRegistry::default(),
            shutdown: CancellationToken::new(),
        }
    }

    pub fn set_data_dir(&self, data_dir: Option<PathBuf>) {
        *self.data_dir.write() = data_dir;
    }

    pub fn shutdown(&self) {
        self.shutdown.cancel();
        self.relays.shutdown();
        let active: Vec<Arc<ActiveAttempt>> = self.attempts.lock().values().cloned().collect();
        self.attempts.lock().clear();
        for attempt in active {
            attempt.cancel.cancel();
        }
    }

    fn cred_lock(&self, key: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut guard = self.cred_locks.lock();
        Arc::clone(
            guard
                .entry(key.to_string())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    fn bump_auth_revision(&self, key: &str) -> u64 {
        let mut guard = self.auth_revisions.lock();
        let rev = guard.entry(key.to_string()).or_insert(0);
        *rev = rev.saturating_add(1);
        *rev
    }

    pub(crate) fn auth_revision(&self, key: &str) -> u64 {
        self.auth_revisions.lock().get(key).copied().unwrap_or(0)
    }

    fn revoke_server_leases(&self, key: &str) {
        if self.relays.revoke_by_cred_key(key) > 0 {
            self.bump_auth_revision(key);
        }
    }

    fn vault_dir(&self) -> Result<PathBuf, &'static str> {
        let base = self
            .data_dir
            .read()
            .clone()
            .or_else(|| HostEnv::from_process().ok().map(|env| env.data_dir))
            .ok_or("storage_unavailable")?;
        Ok(base.join(MCP_AUTH_DIR_NAME))
    }

    fn key_for(
        &self,
        ws: &WorkspaceId,
        user: &UserId,
        server_id: &str,
    ) -> Result<String, &'static str> {
        credential_key(&self.machine_id, ws, user, server_id).map_err(|_| "storage_unavailable")
    }

    fn read_record_raw(
        &self,
        key: &str,
        target_json: &str,
    ) -> Result<Option<StoredCredential>, &'static str> {
        let dir = self.vault_dir()?;
        let raw = file_vault::read(&dir, key).map_err(|_| "storage_unavailable")?;
        let Some(bytes) = raw else {
            return Ok(None);
        };
        let rec: StoredCredential =
            serde_json::from_slice(&bytes).map_err(|_| "storage_unavailable")?;
        Ok(targets_match(&rec.target, target_json).then_some(rec))
    }

    fn read_record(
        &self,
        key: &str,
        target: &NormalizedTarget,
    ) -> Result<Option<StoredCredential>, &'static str> {
        if !target.is_local_auth {
            return Ok(None);
        }
        self.read_record_raw(key, &target.identity_json)
    }

    fn write_record(&self, key: &str, record: &StoredCredential) -> Result<(), &'static str> {
        let dir = self.vault_dir()?;
        let raw = Zeroizing::new(serde_json::to_vec(record).map_err(|_| "storage_unavailable")?);
        file_vault::write(&dir, key, &raw).map_err(|_| "storage_unavailable")
    }

    fn remove_record(&self, key: &str) -> Result<(), &'static str> {
        let dir = self.vault_dir()?;
        file_vault::remove(&dir, key).map_err(|_| "storage_unavailable")
    }

    fn remember_raw(&self, key: &str, target_json: &str, value: Value) -> Value {
        self.states.lock().insert(
            key.to_string(),
            CachedAuthState {
                target: target_json.to_string(),
                value: value.clone(),
            },
        );
        value
    }

    fn remember(&self, key: &str, target: &NormalizedTarget, value: Value) -> Value {
        self.remember_raw(key, &target.identity_json, value)
    }

    fn publish_readiness(
        &self,
        ws: &WorkspaceId,
        server_id: &str,
        fingerprint: &str,
        state: &str,
        tool_count: Option<usize>,
    ) {
        let Some(dp) = self.data_plane_slot.read().clone() else {
            return;
        };
        let mut row = json!({
            "v": 1,
            "fingerprint": fingerprint,
            "state": state,
            "observedAt": self.clock.now_epoch_ms().as_u64(),
        });
        if let Some(count) = tool_count {
            row["toolCount"] = json!(count.min(10_000));
        }
        let room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", ws.0, self.machine_id.0),
        };
        let key_path = ["mcpReadiness", server_id];
        if dp
            .flock_put_batch(ws, &room, &[(&key_path[..], &row)])
            .is_ok()
            && let Some(sink) = self.push_sink_slot.read().clone()
        {
            sink.notify_room_updated(&ws.0, room);
        }
    }

    fn stop_attempt(&self, key: &str, attempt_id: Option<&str>) {
        let mut map = self.attempts.lock();
        let should_stop = map
            .get(key)
            .is_some_and(|a| attempt_id.is_none_or(|id| a.id == id));
        if should_stop && let Some(attempt) = map.remove(key) {
            attempt.cancel.cancel();
        }
    }

    fn compute_status(&self, key: &str, target: &NormalizedTarget) -> Result<Value, &'static str> {
        if let Some(cached) = self.states.lock().get(key)
            && cached.target == target.identity_json
        {
            return Ok(cached.value.clone());
        }
        let rec = self.read_record(key, target)?;
        let Some(rec) = rec else {
            let status = if target.is_local_auth {
                "required"
            } else {
                "unknown"
            };
            return Ok(auth_result(status, false, None, None));
        };
        let has_creds = match rec.settings.mode {
            AuthMode::OAuth => rec.tokens.is_some(),
            AuthMode::Manual => {
                rec.settings
                    .bearer_token
                    .as_deref()
                    .is_some_and(|s| !s.is_empty())
                    || !rec.settings.headers.is_empty()
                    || !rec.settings.env.is_empty()
            }
        };
        let mode = match rec.settings.mode {
            AuthMode::OAuth => "oauth",
            AuthMode::Manual => "manual",
        };
        let val = auth_result(
            if has_creds { "authorized" } else { "required" },
            has_creds,
            Some(mode),
            None,
        );
        Ok(self.remember(key, target, val))
    }

    pub async fn handle_authentication(
        self: &Arc<Self>,
        workspace_id: &WorkspaceId,
        requester_user_id: &UserId,
        params: &Value,
    ) -> PortResult<Value> {
        let action = params
            .get("action")
            .and_then(Value::as_str)
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing params.action"))?;
        let server = parse_server_meta(params.get("server"))?;
        let env = host_env_map();
        let target = normalize_target(&server, &env)?;
        let key = self
            .key_for(workspace_id, requester_user_id, &target.server_id)
            .map_err(|r| PortError::new(PortErrorKind::Unavailable, r))?;

        let outcome: Result<Value, &'static str> = match action {
            "status" => self.compute_status(&key, &target),
            "configure" => {
                if !target.is_local_auth {
                    Err("unsupported")
                } else {
                    match parse_local_auth_settings(params.get("authentication")) {
                        Ok(settings) => {
                            self.revoke_server_leases(&key);
                            let lock = self.cred_lock(&key);
                            let _guard = lock.lock().await;
                            self.stop_attempt(&key, None);
                            let rec = StoredCredential {
                                target: target.identity_json.clone(),
                                settings,
                                client: None,
                                tokens: None,
                                expires_at: None,
                            };
                            self.write_record(&key, &rec).and_then(|()| {
                                self.bump_auth_revision(&key);
                                self.states.lock().remove(&key);
                                self.compute_status(&key, &target)
                            })
                        }
                        Err(reason) => Err(reason),
                    }
                }
            }
            "authorize" => {
                self.start_oauth_authorize(workspace_id, &key, &target)
                    .await
            }
            "cancel" => {
                let attempt_id = params.get("attemptId").and_then(Value::as_str);
                let had_match = self
                    .attempts
                    .lock()
                    .get(&key)
                    .is_some_and(|a| attempt_id.is_none_or(|id| a.id == id));
                if !had_match {
                    self.compute_status(&key, &target)
                } else {
                    self.stop_attempt(&key, attempt_id);
                    self.states.lock().remove(&key);
                    self.compute_status(&key, &target).map(|prev| {
                        if prev["hasCredentials"] == true {
                            prev
                        } else {
                            let mut cancelled = prev;
                            cancelled["reason"] = json!("cancelled");
                            self.remember(&key, &target, cancelled)
                        }
                    })
                }
            }
            "complete" => {
                let attempt_id = params
                    .get("attemptId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let callback_url = params
                    .get("callbackUrl")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                self.complete_oauth_attempt(&key, attempt_id, callback_url)
                    .await
            }
            "signout" => {
                self.stop_attempt(&key, None);
                self.revoke_server_leases(&key);
                let lock = self.cred_lock(&key);
                let _guard = lock.lock().await;
                self.remove_record(&key).map(|()| {
                    self.bump_auth_revision(&key);
                    self.remember(&key, &target, auth_result("required", false, None, None))
                })
            }
            _ => Err("unsupported"),
        };

        let val = match outcome {
            Ok(val) => val,
            Err(reason) => auth_result("error", false, None, Some(reason)),
        };
        if let Some(readiness) = readiness_of(&val) {
            self.publish_readiness(
                workspace_id,
                &target.server_id,
                &target.fingerprint,
                readiness,
                None,
            );
        }
        Ok(val)
    }

    async fn start_oauth_authorize(
        self: &Arc<Self>,
        workspace_id: &WorkspaceId,
        key: &str,
        target: &NormalizedTarget,
    ) -> Result<Value, &'static str> {
        if target.transport != "http" || !target.is_local_auth {
            return Err("unsupported");
        }
        let server_url = target.url.as_deref().ok_or("unsupported")?;
        validate_oauth_url(server_url)?;
        self.stop_attempt(key, None);

        let existing = self.read_record(key, target)?;
        let mut settings = existing
            .as_ref()
            .map(|r| r.settings.clone())
            .unwrap_or(Settings {
                mode: AuthMode::OAuth,
                bearer_token: None,
                headers: BTreeMap::new(),
                env: BTreeMap::new(),
                client_id: None,
                client_secret: None,
            });
        settings.mode = AuthMode::OAuth;
        let existing_client = existing.as_ref().and_then(|r| r.client.clone());

        let http = build_oauth_http_client()?;
        let discovery = discover_oauth(&http, server_url, None).await?;
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|_| "connection_failed")?;
        let port = listener
            .local_addr()
            .map_err(|_| "connection_failed")?
            .port();
        let redirect_uri = format!("http://127.0.0.1:{port}/callback");

        let client_info = resolve_or_register_client(
            &http,
            &discovery,
            &settings,
            existing_client.as_ref(),
            &redirect_uri,
        )
        .await?;

        let state = random_url_token();
        let verifier = Zeroizing::new(random_url_token());
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let auth_url = build_authorization_url(
            &discovery,
            &client_info.client_id,
            &redirect_uri,
            &state,
            &challenge,
        )?;

        let attempt_id = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        let (pasted_tx, pasted_rx) = oneshot::channel();
        let (done_tx, done_rx) = tokio::sync::watch::channel(false);
        let attempt_cancel = self.shutdown.child_token();

        let waiting = json!({
            "type": "mcp/authentication",
            "status": "waiting",
            "hasCredentials": false,
            "mode": "oauth",
            "attemptId": attempt_id,
            "authorizationUrl": auth_url,
        });
        let cached_waiting = json!({
            "type": "mcp/authentication",
            "status": "waiting",
            "hasCredentials": false,
            "mode": "oauth",
            "attemptId": attempt_id,
        });
        self.remember(key, target, cached_waiting);

        let attempt = Arc::new(ActiveAttempt {
            id: attempt_id.clone(),
            state: state.clone(),
            cancel: attempt_cancel.clone(),
            pasted_tx: Mutex::new(Some(pasted_tx)),
            status: Mutex::new(waiting.clone()),
            done: done_rx,
        });
        self.attempts
            .lock()
            .insert(key.to_string(), Arc::clone(&attempt));

        let owner = Arc::clone(self);
        let ws = workspace_id.clone();
        let key_owned = key.to_string();
        let target_owned = target.clone();
        let existing_has_creds = existing.as_ref().is_some_and(record_has_credentials);
        let existing_mode = existing.as_ref().map(|r| match r.settings.mode {
            AuthMode::OAuth => "oauth",
            AuthMode::Manual => "manual",
        });

        lody_task_scope::spawn_named("runtime.mcp_oauth_attempt", async move {
            let outcome = tokio::time::timeout(OAUTH_ATTEMPT_TIMEOUT, async {
                let cb_res = tokio::select! {
                    _ = attempt_cancel.cancelled() => Err("cancelled"),
                    res = accept_loopback_callback(listener, port, &state) => res,
                    res = pasted_rx => match res {
                        Ok(inner) => inner,
                        Err(_) => Err("cancelled"),
                    },
                }?;
                if let Some(ref iss) = cb_res.iss
                    && iss != &discovery.issuer
                {
                    return Err("oauth_required");
                }
                let token = exchange_authorization_code(
                    &http,
                    &discovery,
                    &client_info,
                    &redirect_uri,
                    &cb_res.code,
                    &verifier,
                )
                .await?;
                let now_ms = owner.clock.now_epoch_ms().as_u64();
                let expires_at = token
                    .expires_in
                    .map(|secs| now_ms as f64 + secs.max(0.0) * 1000.0);
                let stored = StoredCredential {
                    target: target_owned.identity_json.clone(),
                    settings,
                    client: Some(client_info),
                    tokens: Some(token),
                    expires_at,
                };
                let lock = owner.cred_lock(&key_owned);
                let _guard = lock.lock().await;
                // Only commit if this attempt is still the active one.
                let still_active = owner
                    .attempts
                    .lock()
                    .get(&key_owned)
                    .is_some_and(|a| Arc::ptr_eq(a, &attempt));
                if !still_active {
                    return Err("cancelled");
                }
                owner.write_record(&key_owned, &stored)?;
                owner.bump_auth_revision(&key_owned);
                Ok(())
            })
            .await;

            let settled = match outcome {
                Ok(Ok(())) => {
                    let val = auth_result("authorized", true, Some("oauth"), None);
                    owner.publish_readiness(
                        &ws,
                        &target_owned.server_id,
                        &target_owned.fingerprint,
                        "authorized",
                        None,
                    );
                    owner.remember(&key_owned, &target_owned, val)
                }
                Ok(Err("cancelled")) => {
                    let val = auth_result("required", false, None, Some("cancelled"));
                    owner.remember(&key_owned, &target_owned, val)
                }
                Ok(Err(reason)) => {
                    let val = auth_result("error", existing_has_creds, existing_mode, Some(reason));
                    if let Some(readiness) = readiness_of(&val) {
                        owner.publish_readiness(
                            &ws,
                            &target_owned.server_id,
                            &target_owned.fingerprint,
                            readiness,
                            None,
                        );
                    }
                    owner.remember(&key_owned, &target_owned, val)
                }
                Err(_) => {
                    let val = auth_result(
                        "error",
                        existing_has_creds,
                        existing_mode,
                        Some("connection_failed"),
                    );
                    owner.remember(&key_owned, &target_owned, val)
                }
            };
            *attempt.status.lock() = settled;
            let mut map = owner.attempts.lock();
            if map
                .get(&key_owned)
                .is_some_and(|a| Arc::ptr_eq(a, &attempt))
            {
                map.remove(&key_owned);
            }
            drop(map);
            if done_tx.send(true).is_err() {
                // Receiver already dropped.
            }
        });

        Ok(waiting)
    }

    async fn complete_oauth_attempt(
        &self,
        key: &str,
        attempt_id: &str,
        callback_url: &str,
    ) -> Result<Value, &'static str> {
        let attempt = {
            let map = self.attempts.lock();
            map.get(key)
                .filter(|a| !attempt_id.is_empty() && a.id == attempt_id)
                .cloned()
        }
        .ok_or("cancelled")?;

        let params = parse_pasted_callback_query(callback_url).ok_or("oauth_required")?;
        let delivery = match read_oauth_callback(&params, &attempt.state) {
            CallbackOutcome::Invalid => return Err("oauth_required"),
            CallbackOutcome::Declined => Err("oauth_required"),
            CallbackOutcome::Accepted(cb) => Ok(cb),
        };
        if let Some(tx) = attempt.pasted_tx.lock().take() {
            drop(tx.send(delivery));
        }
        let mut done_rx = attempt.done.clone();
        drop(
            tokio::time::timeout(OAUTH_COMPLETE_WAIT, async {
                while !*done_rx.borrow() {
                    if done_rx.changed().await.is_err() {
                        break;
                    }
                }
            })
            .await,
        );
        let mut settled = attempt.status.lock().clone();
        if let Some(obj) = settled.as_object_mut() {
            obj.remove("authorizationUrl");
        }
        Ok(settled)
    }

    pub async fn list_tools(
        self: &Arc<Self>,
        workspace_id: &WorkspaceId,
        requester_user_id: Option<&UserId>,
        params: &Value,
    ) -> PortResult<Value> {
        let server = parse_server_meta(params.get("server"))?;
        let env = if requester_user_id.is_some() {
            host_env_map()
        } else {
            BTreeMap::new()
        };
        let target = normalize_target(&server, &env)?;

        let key = match requester_user_id {
            Some(uid) => Some(
                self.key_for(workspace_id, uid, &target.server_id)
                    .map_err(|r| PortError::new(PortErrorKind::Unavailable, r))?,
            ),
            None => None,
        };

        let discovery_res = if target.transport == "stdio" {
            let mut local_env = BTreeMap::new();
            if let Some(ref k) = key
                && target.is_local_auth
            {
                let rec = self
                    .read_record(k, &target)
                    .map_err(|r| PortError::new(PortErrorKind::Unavailable, r))?
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::Unauthorized, "MCP authentication required")
                    })?;
                local_env = rec.settings.env;
            }
            list_stdio_mcp_tools(&target, &local_env).await
        } else if target.transport == "http" {
            self.list_http_mcp_tools(key.as_deref(), &target).await
        } else {
            Err(PortError::new(
                PortErrorKind::InvalidInput,
                "unsupported MCP transport",
            ))
        };

        match discovery_res {
            Ok(tools) => {
                if let Some(ref k) = key {
                    if target.is_local_auth {
                        drop(self.compute_status(k, &target));
                    } else {
                        let val = if target.has_shared_http_auth {
                            auth_result("authorized", false, Some("manual"), None)
                        } else {
                            auth_result("not_required", false, None, None)
                        };
                        self.remember(k, &target, val);
                    }
                    self.publish_readiness(
                        workspace_id,
                        &target.server_id,
                        &target.fingerprint,
                        "ready",
                        Some(tools.len()),
                    );
                }
                Ok(json!({ "type": "mcp/tools", "tools": tools }))
            }
            Err(err) => {
                if let Some(ref k) = key {
                    let readiness = self
                        .compute_status(k, &target)
                        .ok()
                        .and_then(|v| readiness_of(&v))
                        .unwrap_or("unavailable");
                    self.publish_readiness(
                        workspace_id,
                        &target.server_id,
                        &target.fingerprint,
                        readiness,
                        None,
                    );
                }
                Err(err)
            }
        }
    }

    async fn list_http_mcp_tools(
        &self,
        key: Option<&str>,
        target: &NormalizedTarget,
    ) -> PortResult<Vec<Value>> {
        let url = target
            .url
            .as_deref()
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing HTTP URL"))?;
        validate_oauth_url(url)
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "invalid MCP HTTP URL"))?;
        let http = build_oauth_http_client()
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "HTTP client unavailable"))?;

        let (local_headers, used_access_token) = match key {
            Some(k) if target.is_local_auth => {
                match self
                    .resolve_http_local_headers_locked(
                        k,
                        &target.identity_json,
                        url,
                        true,
                        false,
                        None,
                    )
                    .await
                {
                    Ok(pair) => pair,
                    Err("storage_unavailable") => {
                        return Err(PortError::new(
                            PortErrorKind::Unavailable,
                            "MCP local credential storage failed.",
                        ));
                    }
                    Err(_) => (BTreeMap::new(), None),
                }
            }
            _ => (BTreeMap::new(), None),
        };
        let mut combined = target.resolved_headers.clone();
        combined.extend(local_headers);

        match run_http_list_tools(&http, url, &combined).await {
            Ok(tools) => Ok(tools),
            Err(HttpToolsFailure::Unauthorized { www_authenticate }) => {
                if let Some(k) = key {
                    if let Some(ref challenge) = www_authenticate {
                        self.observe_oauth_challenge(
                            &http,
                            k,
                            &target.identity_json,
                            url,
                            challenge,
                        )
                        .await;
                    }
                    // If local OAuth credentials exist, try one forced refresh and retry.
                    if target.is_local_auth {
                        match self
                            .resolve_http_local_headers_locked(
                                k,
                                &target.identity_json,
                                url,
                                true,
                                true,
                                used_access_token.as_deref(),
                            )
                            .await
                        {
                            Ok((fresh, _)) if !fresh.is_empty() => {
                                let mut retried = target.resolved_headers.clone();
                                retried.extend(fresh);
                                if let Ok(tools) = run_http_list_tools(&http, url, &retried).await {
                                    return Ok(tools);
                                }
                            }
                            Err("storage_unavailable") => {
                                return Err(PortError::new(
                                    PortErrorKind::Unavailable,
                                    "MCP local credential storage failed.",
                                ));
                            }
                            _ => {}
                        }
                    }
                }
                Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "MCP tool discovery failed.",
                ))
            }
            Err(HttpToolsFailure::Other) => Err(PortError::new(
                PortErrorKind::Unavailable,
                "MCP tool discovery failed.",
            )),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn prepare_http_relay(
        self: &Arc<Self>,
        session_owner: &str,
        workspace_id: &WorkspaceId,
        requester_user_id: &UserId,
        server_id: &str,
        target_json: &str,
        upstream_url: &str,
        base_headers: Vec<(String, String)>,
    ) -> Result<Arc<RelayLease>, &'static str> {
        let cred_key = self.key_for(workspace_id, requester_user_id, server_id)?;
        // Validate credentials exist and refresh near expiry before mounting the relay.
        drop(
            self.resolve_http_local_headers_locked(
                &cred_key,
                target_json,
                upstream_url,
                true,
                false,
                None,
            )
            .await?,
        );
        let auth_revision = self.auth_revision(&cred_key);
        let lease_key = RelayLeaseKey {
            session_owner: session_owner.to_string(),
            server_id: server_id.to_string(),
            target_json: target_json.to_string(),
            upstream_url: upstream_url.to_string(),
            base_headers,
            auth_revision,
        };
        self.relays
            .acquire_or_start(lease_key, cred_key, self, &self.shutdown)
            .await
    }

    pub(crate) async fn resolve_http_local_headers_for_relay(
        &self,
        key: &str,
        target_json: &str,
        url: &str,
        force_refresh: bool,
        failed_access_token: Option<&str>,
    ) -> Result<(BTreeMap<String, String>, Option<String>), &'static str> {
        self.resolve_http_local_headers_locked(
            key,
            target_json,
            url,
            true,
            force_refresh,
            failed_access_token,
        )
        .await
    }

    pub(crate) async fn observe_oauth_challenge_for_relay(
        &self,
        key: &str,
        target_json: &str,
        url: &str,
        www_authenticate: &str,
    ) {
        if let Ok(http) = build_oauth_http_client() {
            self.observe_oauth_challenge(&http, key, target_json, url, www_authenticate)
                .await;
        }
    }

    async fn resolve_http_local_headers_locked(
        &self,
        key: &str,
        target_json: &str,
        url: &str,
        is_local_auth: bool,
        force_refresh: bool,
        failed_access_token: Option<&str>,
    ) -> Result<(BTreeMap<String, String>, Option<String>), &'static str> {
        if !is_local_auth {
            return Ok((BTreeMap::new(), None));
        }
        let lock = self.cred_lock(key);
        let _guard = lock.lock().await;
        // Always re-read inside the per-credential lock so concurrent refreshes or sign-out
        // are observed before touching the token endpoint or writing back to disk.
        let Some(rec) = self.read_record_raw(key, target_json)? else {
            return Err("oauth_required");
        };
        let mut out = BTreeMap::new();
        for (k, v) in &rec.settings.headers {
            out.insert(k.to_ascii_lowercase(), v.clone());
        }
        match rec.settings.mode {
            AuthMode::Manual => {
                if let Some(ref bearer) = rec.settings.bearer_token
                    && !bearer.is_empty()
                {
                    out.insert("authorization".to_string(), format!("Bearer {bearer}"));
                }
                if out.is_empty() {
                    return Err("oauth_required");
                }
                Ok((out, None))
            }
            AuthMode::OAuth => {
                let Some(ref tokens) = rec.tokens else {
                    return Err("oauth_required");
                };
                if !tokens.token_type.eq_ignore_ascii_case("bearer") {
                    return Err("oauth_required");
                }
                let now_ms = self.clock.now_epoch_ms().as_u64();
                let near_expiry = rec.expires_at.is_some_and(|exp| {
                    exp <= (now_ms.saturating_add(OAUTH_REFRESH_SKEW_MS)) as f64
                });
                let already_rotated = force_refresh
                    && failed_access_token
                        .is_some_and(|failed| !failed.is_empty() && tokens.access_token != failed)
                    && !near_expiry;
                let needs_refresh = !already_rotated && (force_refresh || near_expiry);
                if needs_refresh {
                    let http = build_oauth_http_client()?;
                    let refreshed = match refresh_oauth_record(&http, &rec, url, now_ms).await {
                        Ok(refreshed) => refreshed,
                        Err(_) => {
                            self.remember_raw(
                                key,
                                target_json,
                                auth_result("required", false, None, Some("expired")),
                            );
                            return Err("expired");
                        }
                    };
                    let Some(tok) = refreshed.tokens.clone() else {
                        return Err("expired");
                    };
                    // Report save failures instead of swallowing them: the old rotating
                    // refresh token may already be spent.
                    self.write_record(key, &refreshed)?;
                    self.remember_raw(
                        key,
                        target_json,
                        auth_result("authorized", true, Some("oauth"), None),
                    );
                    out.insert(
                        "authorization".to_string(),
                        format!("Bearer {}", tok.access_token),
                    );
                    Ok((out, Some(tok.access_token)))
                } else {
                    out.insert(
                        "authorization".to_string(),
                        format!("Bearer {}", tokens.access_token),
                    );
                    Ok((out, Some(tokens.access_token.clone())))
                }
            }
        }
    }

    async fn observe_oauth_challenge(
        &self,
        http: &reqwest::Client,
        key: &str,
        target_json: &str,
        url: &str,
        www_authenticate: &str,
    ) {
        let Some(rm_url) = extract_bearer_resource_metadata(www_authenticate) else {
            return;
        };
        if discover_oauth(http, url, rm_url.as_deref()).await.is_ok() {
            self.remember_raw(
                key,
                target_json,
                auth_result("required", false, None, Some("oauth_required")),
            );
        }
    }
}

pub(crate) fn build_http_relay_preparer(
    mcp_auth: &Arc<McpAuthService>,
) -> crate::mcp_mounts::HttpRelayPreparer {
    let svc = Arc::clone(mcp_auth);
    Arc::new(
        move |session_owner,
              workspace_id,
              requester,
              server_id,
              target_json,
              upstream_url,
              base_headers| {
            let svc = Arc::clone(&svc);
            Box::pin(async move {
                let lease = svc
                    .prepare_http_relay(
                        &session_owner,
                        &workspace_id,
                        &requester,
                        &server_id,
                        &target_json,
                        &upstream_url,
                        base_headers,
                    )
                    .await?;
                Ok(crate::mcp_mounts::PreparedHttpRelay {
                    url: lease.url().to_string(),
                    capability: lease.capability().to_string(),
                    lease,
                })
            })
        },
    )
}

fn auth_result(
    status: &str,
    has_credentials: bool,
    mode: Option<&str>,
    reason: Option<&str>,
) -> Value {
    let mut out = json!({
        "type": "mcp/authentication",
        "status": status,
        "hasCredentials": has_credentials,
    });
    if let Some(m) = mode {
        out["mode"] = json!(m);
    }
    if let Some(r) = reason {
        out["reason"] = json!(r);
    }
    out
}

fn readiness_of(val: &Value) -> Option<&'static str> {
    match val["status"].as_str()? {
        "authorized" => Some("authorized"),
        "required" => Some("authorization_required"),
        "error" => match val["reason"].as_str() {
            Some("oauth_required" | "expired" | "client_required") => {
                Some("authorization_required")
            }
            _ => None,
        },
        _ => None,
    }
}

fn record_has_credentials(rec: &StoredCredential) -> bool {
    match rec.settings.mode {
        AuthMode::OAuth => rec.tokens.is_some(),
        AuthMode::Manual => {
            rec.settings
                .bearer_token
                .as_deref()
                .is_some_and(|s| !s.is_empty())
                || !rec.settings.headers.is_empty()
                || !rec.settings.env.is_empty()
        }
    }
}

fn host_env_map() -> BTreeMap<String, String> {
    HostEnv::from_process()
        .map(|h| h.automation_command_env())
        .unwrap_or_default()
}

fn parse_server_meta(raw: Option<&Value>) -> PortResult<McpServerMeta> {
    let val =
        raw.ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing params.server"))?;
    let meta: McpServerMeta = serde_json::from_value(val.clone()).map_err(|e| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid params.server: {e}"),
        )
    })?;
    if meta.id.trim().is_empty() || meta.name.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "server id and name must be non-empty",
        ));
    }
    Ok(meta)
}

/// What the machine owner must approve before a shared stdio server may start.
pub(crate) fn stdio_server_approval_item(
    params: &Value,
) -> PortResult<Option<lody_core::execution_approval::ExecutionApprovalItem>> {
    let server = parse_server_meta(params.get("server"))?;
    let Some(connection) = server.connection.filter(|c| c.transport == "stdio") else {
        return Ok(None);
    };
    Ok(connection
        .command
        .as_deref()
        .filter(|command| !command.trim().is_empty())
        .map(|command| {
            lody_core::execution_approval::stdio_approval_item(
                &server.id,
                command,
                connection.args.as_deref().unwrap_or(&[]),
                &connection.env,
                connection.env_passthrough.as_deref().unwrap_or(&[]),
            )
        }))
}

fn parse_local_auth_settings(raw: Option<&Value>) -> Result<Settings, &'static str> {
    let val = raw.ok_or("unsupported")?;
    let encoded = serde_json::to_vec(val).map_err(|_| "unsupported")?;
    if encoded.len() > MAX_AUTH_JSON_BYTES {
        return Err("unsupported");
    }
    let settings: Settings = serde_json::from_value(val.clone()).map_err(|_| "unsupported")?;
    if settings.headers.len() > MAX_AUTH_FIELDS || settings.env.len() > MAX_AUTH_FIELDS {
        return Err("unsupported");
    }
    if settings
        .bearer_token
        .as_deref()
        .is_some_and(|s| s.len() > MAX_AUTH_VALUE_LEN)
        || settings
            .client_secret
            .as_deref()
            .is_some_and(|s| s.len() > MAX_AUTH_VALUE_LEN)
        || settings
            .client_id
            .as_deref()
            .is_some_and(|s| s.len() > 2048)
        || settings
            .headers
            .iter()
            .any(|(k, v)| k.is_empty() || k.len() > 256 || v.len() > MAX_AUTH_VALUE_LEN)
        || settings
            .env
            .iter()
            .any(|(k, v)| k.is_empty() || k.len() > 256 || v.len() > MAX_AUTH_VALUE_LEN)
    {
        return Err("unsupported");
    }
    Ok(settings)
}

fn is_env_reference(value: &str) -> bool {
    value
        .strip_prefix("${")
        .and_then(|s| s.strip_suffix('}'))
        .is_some_and(lody_app::is_valid_env_var_name)
}

fn expand_host_env(raw: &str, env: &BTreeMap<String, String>) -> PortResult<String> {
    if contains_reserved_mcp_env_reference(raw) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "connection references a reserved environment variable",
        ));
    }
    let mut out = String::new();
    let mut rest = raw;
    while let Some((before, after)) = rest.split_once("${") {
        out.push_str(before);
        if let Some(end) = after.find('}') {
            let var = &after[..end];
            if lody_app::is_valid_env_var_name(var) {
                if reserved_mcp_env(var) {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "connection references a reserved environment variable",
                    ));
                }
                let val = env.get(var).filter(|v| !v.is_empty()).ok_or_else(|| {
                    PortError::new(
                        PortErrorKind::InvalidInput,
                        format!("missing host environment variable {var}"),
                    )
                })?;
                out.push_str(val);
                rest = &after[end + 1..];
                continue;
            }
        }
        out.push_str("${");
        rest = after;
    }
    out.push_str(rest);
    if out.contains('\0') {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "connection field contains NUL",
        ));
    }
    Ok(out)
}

fn is_secret_query_key(name: &str) -> bool {
    let compact = name.to_ascii_lowercase().replace(['-', '_'], "");
    matches!(
        compact.as_str(),
        "accesstoken"
            | "refreshtoken"
            | "idtoken"
            | "apikey"
            | "apitoken"
            | "auth"
            | "authorization"
            | "bearer"
            | "token"
            | "secret"
            | "password"
            | "clientsecret"
    )
}

fn normalize_target(
    server: &McpServerMeta,
    env: &BTreeMap<String, String>,
) -> PortResult<NormalizedTarget> {
    let conn = server.connection.as_ref().ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "MCP connection configuration is incomplete.",
        )
    })?;
    if conn.transport != server.transport {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "MCP connection transport mismatch.",
        ));
    }
    let is_local_auth = match conn.authentication.as_deref() {
        None => false,
        Some("local") => true,
        Some(_) => {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "unsupported authentication marker",
            ));
        }
    };

    if conn.transport == "http" {
        let raw_url = conn
            .url
            .as_deref()
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing HTTP URL"))?;
        let expanded_url = expand_host_env(raw_url, env)?;
        let parsed = Url::parse(&expanded_url)
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "invalid HTTP URL"))?;
        if !matches!(parsed.scheme(), "http" | "https")
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.fragment().is_some()
            || parsed.query_pairs().any(|(k, _)| is_secret_query_key(&k))
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "MCP URLs must use HTTP(S) without embedded credentials.",
            ));
        }
        let shared_bearer = conn.bearer_token.as_deref().filter(|v| is_env_reference(v));
        if conn.bearer_token.is_some() && shared_bearer.is_none() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "MCP credentials must be configured locally or referenced with ${VAR}.",
            ));
        }
        let mut shared_headers = BTreeMap::new();
        let mut resolved_headers = BTreeMap::new();
        for (k, v) in &conn.headers {
            if !is_env_reference(v) {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "MCP credentials must be configured locally or referenced with ${VAR}.",
                ));
            }
            shared_headers.insert(k.as_str(), v.as_str());
            resolved_headers.insert(k.to_ascii_lowercase(), expand_host_env(v, env)?);
        }
        if let Some(raw_bearer) = shared_bearer {
            let tok = expand_host_env(raw_bearer, env)?;
            resolved_headers.insert("authorization".to_string(), format!("Bearer {tok}"));
        }
        let fingerprint_identity = IdentityHttp {
            transport: "http",
            url: raw_url,
            authentication: is_local_auth.then_some("local"),
            bearer_token: shared_bearer,
            headers: shared_headers.clone(),
        };
        let identity = IdentityHttp {
            transport: "http",
            url: &expanded_url,
            authentication: is_local_auth.then_some("local"),
            bearer_token: shared_bearer,
            headers: shared_headers,
        };
        let identity_json = serde_json::to_string(&identity)
            .map_err(|e| PortError::from_source(PortErrorKind::Internal, "encode identity", e))?;
        let fingerprint_json = serde_json::to_string(&fingerprint_identity)
            .map_err(|e| PortError::from_source(PortErrorKind::Internal, "encode identity", e))?;
        let fingerprint = mcp_connection_fingerprint(&fingerprint_json);
        let has_shared_http_auth = shared_bearer.is_some() || !conn.headers.is_empty();
        return Ok(NormalizedTarget {
            server_id: server.id.clone(),
            transport: "http".to_string(),
            is_local_auth,
            identity_json,
            fingerprint,
            url: Some(expanded_url),
            command: None,
            args: Vec::new(),
            resolved_headers,
            resolved_env: BTreeMap::new(),
            has_shared_http_auth,
        });
    }

    if conn.transport == "stdio" {
        let raw_cmd = conn
            .command
            .as_deref()
            .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing stdio command"))?;
        let command = expand_host_env(raw_cmd, env)?;
        if command.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "stdio command is empty",
            ));
        }
        let mut args = Vec::new();
        if let Some(ref raw_args) = conn.args {
            for a in raw_args {
                args.push(expand_host_env(a, env)?);
            }
        }
        let mut shared_env = BTreeMap::new();
        let mut resolved_env = BTreeMap::new();
        for (k, v) in &conn.env {
            if !lody_app::is_valid_env_var_name(k) || reserved_mcp_env(k) {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "invalid stdio environment variable",
                ));
            }
            if is_env_reference(v) {
                shared_env.insert(k.as_str(), v.as_str());
            }
            resolved_env.insert(k.clone(), expand_host_env(v, env)?);
        }
        if let Some(ref passthrough) = conn.env_passthrough {
            for name in passthrough {
                if !lody_app::is_valid_env_var_name(name) || reserved_mcp_env(name) {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "invalid envPassthrough variable",
                    ));
                }
                if let Some(val) = env.get(name).filter(|v| !v.is_empty()) {
                    resolved_env
                        .entry(name.clone())
                        .or_insert_with(|| val.clone());
                }
            }
        }
        let fingerprint_identity = IdentityStdio {
            transport: "stdio",
            command: raw_cmd,
            args: conn.args.as_deref(),
            env_passthrough: conn.env_passthrough.as_deref(),
            authentication: is_local_auth.then_some("local"),
            env: shared_env.clone(),
        };
        let identity = IdentityStdio {
            transport: "stdio",
            command: &command,
            args: conn.args.as_ref().map(|_| args.as_slice()),
            env_passthrough: conn.env_passthrough.as_deref(),
            authentication: is_local_auth.then_some("local"),
            env: shared_env,
        };
        let identity_json = serde_json::to_string(&identity)
            .map_err(|e| PortError::from_source(PortErrorKind::Internal, "encode identity", e))?;
        let fingerprint_json = serde_json::to_string(&fingerprint_identity)
            .map_err(|e| PortError::from_source(PortErrorKind::Internal, "encode identity", e))?;
        let fingerprint = mcp_connection_fingerprint(&fingerprint_json);
        return Ok(NormalizedTarget {
            server_id: server.id.clone(),
            transport: "stdio".to_string(),
            is_local_auth,
            identity_json,
            fingerprint,
            url: None,
            command: Some(command),
            args,
            resolved_headers: BTreeMap::new(),
            resolved_env,
            has_shared_http_auth: false,
        });
    }

    Err(PortError::new(
        PortErrorKind::InvalidInput,
        "unsupported MCP transport",
    ))
}

fn mcp_connection_fingerprint(identity: &str) -> String {
    let mut hash: u32 = 0x811c_9dc5;
    for unit in identity.encode_utf16() {
        hash ^= u32::from(unit);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    format!("{hash:08x}")
}

pub(crate) fn random_url_token() -> String {
    let mut bytes = [0u8; 32];
    bytes[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    bytes[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    URL_SAFE_NO_PAD.encode(bytes)
}

pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn targets_match(stored: &str, expected: &str) -> bool {
    if stored == expected {
        return true;
    }
    let (Ok(mut a), Ok(mut b)) = (
        serde_json::from_str::<Value>(stored),
        serde_json::from_str::<Value>(expected),
    ) else {
        return false;
    };
    for v in [&mut a, &mut b] {
        if let Some(obj) = v.as_object_mut()
            && obj.get("transport").and_then(Value::as_str) == Some("stdio")
            && !obj.contains_key("args")
        {
            obj.insert("args".to_string(), Value::Array(Vec::new()));
        }
    }
    a == b
}

pub(crate) fn validate_oauth_url(raw: &str) -> Result<Url, &'static str> {
    let parsed = Url::parse(raw).map_err(|_| "unsupported")?;
    let loopback = matches!(
        parsed.host_str(),
        Some("127.0.0.1" | "localhost" | "[::1]" | "::1")
    );
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || (parsed.scheme() != "https" && !(loopback && parsed.scheme() == "http"))
    {
        return Err("unsupported");
    }
    Ok(parsed)
}

fn build_oauth_http_client() -> Result<reqwest::Client, &'static str> {
    reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(OAUTH_HTTP_TIMEOUT)
        .build()
        .map_err(|_| "connection_failed")
}

fn origin_of(url: &Url) -> String {
    url.origin().ascii_serialization()
}

fn resource_matches(requested_url: &Url, configured_resource: &str) -> bool {
    let Ok(cfg) = Url::parse(configured_resource) else {
        return false;
    };
    if origin_of(requested_url) != origin_of(&cfg) {
        return false;
    }
    let req_path = requested_url.path().trim_end_matches('/');
    let cfg_path = cfg.path().trim_end_matches('/');
    cfg_path.is_empty()
        || req_path == cfg_path
        || req_path
            .strip_prefix(cfg_path)
            .is_some_and(|rest| rest.starts_with('/'))
}

async fn discover_oauth(
    http: &reqwest::Client,
    server_url: &str,
    explicit_resource_metadata_url: Option<&str>,
) -> Result<OAuthDiscovery, &'static str> {
    let parsed = validate_oauth_url(server_url)?;
    let origin = origin_of(&parsed);
    let path = parsed.path().trim_end_matches('/');

    // 1. RFC 9728 Protected Resource Metadata
    let mut prm_candidates = Vec::new();
    if let Some(explicit) = explicit_resource_metadata_url {
        validate_oauth_url(explicit)?;
        prm_candidates.push(explicit.to_string());
    } else {
        if !path.is_empty() && path != "/" {
            prm_candidates.push(format!(
                "{origin}/.well-known/oauth-protected-resource{path}"
            ));
        }
        prm_candidates.push(format!("{origin}/.well-known/oauth-protected-resource"));
    }

    let mut prm: Option<ResourceMetadata> = None;
    for url in &prm_candidates {
        if let Ok(resp) = http.get(url).send().await
            && resp.status().is_success()
            && let Ok(meta) = resp.json::<ResourceMetadata>().await
        {
            if !resource_matches(&parsed, &meta.resource) {
                return Err("unsupported");
            }
            prm = Some(meta);
            break;
        }
    }
    let prm = prm.ok_or("unsupported")?;
    let auth_server_base = prm
        .authorization_servers
        .first()
        .cloned()
        .unwrap_or_else(|| origin.clone());
    let as_url = validate_oauth_url(&auth_server_base)?;
    let as_origin = origin_of(&as_url);
    let as_path = as_url.path().trim_end_matches('/');

    // 2. RFC 8414 / OIDC Authorization Server Metadata
    let mut as_candidates = Vec::new();
    if !as_path.is_empty() && as_path != "/" {
        as_candidates.push(format!(
            "{as_origin}/.well-known/oauth-authorization-server{as_path}"
        ));
        as_candidates.push(format!(
            "{as_origin}/.well-known/openid-configuration{as_path}"
        ));
        as_candidates.push(format!(
            "{as_origin}{as_path}/.well-known/openid-configuration"
        ));
    } else {
        as_candidates.push(format!(
            "{as_origin}/.well-known/oauth-authorization-server"
        ));
        as_candidates.push(format!("{as_origin}/.well-known/openid-configuration"));
    }

    let mut as_meta: Option<AuthServerMetadata> = None;
    for url in &as_candidates {
        if let Ok(resp) = http.get(url).send().await
            && resp.status().is_success()
            && let Ok(meta) = resp.json::<AuthServerMetadata>().await
        {
            as_meta = Some(meta);
            break;
        }
    }
    let as_meta = as_meta.ok_or("unsupported")?;
    let authorization_endpoint = as_meta.authorization_endpoint.ok_or("unsupported")?;
    let token_endpoint = as_meta.token_endpoint.ok_or("unsupported")?;
    validate_oauth_url(&authorization_endpoint)?;
    validate_oauth_url(&token_endpoint)?;
    if let Some(ref reg) = as_meta.registration_endpoint {
        validate_oauth_url(reg)?;
    }

    let scope = (!prm.scopes_supported.is_empty()).then(|| prm.scopes_supported.join(" "));
    Ok(OAuthDiscovery {
        issuer: as_meta.issuer.unwrap_or(auth_server_base),
        resource: Some(prm.resource),
        authorization_endpoint,
        token_endpoint,
        registration_endpoint: as_meta.registration_endpoint,
        scope,
    })
}

async fn resolve_or_register_client(
    http: &reqwest::Client,
    discovery: &OAuthDiscovery,
    settings: &Settings,
    existing: Option<&OAuthClientInfo>,
    redirect_uri: &str,
) -> Result<OAuthClientInfo, &'static str> {
    if let Some(ref cid) = settings.client_id
        && !cid.is_empty()
    {
        return Ok(OAuthClientInfo {
            client_id: cid.clone(),
            client_secret: settings.client_secret.clone(),
            issuer: Some(discovery.issuer.clone()),
            client_secret_expires_at: None,
        });
    }
    if let Some(cached) = existing
        && cached.issuer.as_deref() == Some(discovery.issuer.as_str())
        && !cached.client_id.is_empty()
    {
        return Ok(cached.clone());
    }
    let reg_url = discovery
        .registration_endpoint
        .as_deref()
        .ok_or("client_required")?;
    let auth_method = if settings.client_secret.is_some() {
        "client_secret_post"
    } else {
        "none"
    };
    let resp = http
        .post(reg_url)
        .json(&json!({
            "client_name": "Lody",
            "redirect_uris": [redirect_uri],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": auth_method,
        }))
        .send()
        .await
        .map_err(|_| "connection_failed")?;
    if !resp.status().is_success() {
        return Err("connection_failed");
    }
    let body: Value = resp.json().await.map_err(|_| "connection_failed")?;
    let client_id = body["client_id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("connection_failed")?
        .to_string();
    Ok(OAuthClientInfo {
        client_id,
        client_secret: body["client_secret"].as_str().map(ToOwned::to_owned),
        issuer: Some(discovery.issuer.clone()),
        client_secret_expires_at: body["client_secret_expires_at"].as_f64(),
    })
}

fn build_authorization_url(
    discovery: &OAuthDiscovery,
    client_id: &str,
    redirect_uri: &str,
    state: &str,
    code_challenge: &str,
) -> Result<String, &'static str> {
    let mut url = validate_oauth_url(&discovery.authorization_endpoint)?;
    {
        let mut qp = url.query_pairs_mut();
        qp.append_pair("response_type", "code")
            .append_pair("client_id", client_id)
            .append_pair("redirect_uri", redirect_uri)
            .append_pair("code_challenge", code_challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("state", state);
        if let Some(ref scope) = discovery.scope {
            qp.append_pair("scope", scope);
        }
        if let Some(ref resource) = discovery.resource {
            qp.append_pair("resource", resource);
        }
    }
    Ok(url.to_string())
}

enum CallbackOutcome {
    Accepted(OAuthCallback),
    Declined,
    Invalid,
}

fn read_oauth_callback(params: &BTreeMap<String, String>, expected_state: &str) -> CallbackOutcome {
    let Some(supplied) = params.get("state") else {
        return CallbackOutcome::Invalid;
    };
    if !constant_time_eq(supplied.as_bytes(), expected_state.as_bytes()) {
        return CallbackOutcome::Invalid;
    }
    if params.contains_key("error") {
        return CallbackOutcome::Declined;
    }
    let Some(code) = params
        .get("code")
        .filter(|c| !c.is_empty() && c.len() <= 4096)
    else {
        return CallbackOutcome::Invalid;
    };
    let iss = params
        .get("iss")
        .filter(|s| !s.is_empty() && s.len() <= 2048)
        .cloned();
    CallbackOutcome::Accepted(OAuthCallback {
        code: code.clone(),
        iss,
    })
}

fn parse_pasted_callback_query(input: &str) -> Option<BTreeMap<String, String>> {
    let trimmed = input.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_AUTH_VALUE_LEN {
        return None;
    }
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        let parsed = Url::parse(trimmed).ok()?;
        Some(parsed.query_pairs().into_owned().collect())
    } else {
        let query = trimmed.split_once('?').map_or(trimmed, |(_, q)| q);
        Some(
            url::form_urlencoded::parse(query.as_bytes())
                .into_owned()
                .collect(),
        )
    }
}

async fn accept_loopback_callback(
    listener: TcpListener,
    port: u16,
    expected_state: &str,
) -> Result<OAuthCallback, &'static str> {
    let expected_host = format!("127.0.0.1:{port}");
    loop {
        let (mut sock, _) = listener.accept().await.map_err(|_| "connection_failed")?;
        let mut buf = vec![0u8; 8192];
        let n = match tokio::time::timeout(Duration::from_secs(10), sock.read(&mut buf)).await {
            Ok(Ok(n)) if n > 0 => n,
            _ => continue,
        };
        let req = String::from_utf8_lossy(&buf[..n]);
        let mut lines = req.split("\r\n");
        let first = lines.next().unwrap_or("");
        let mut parts = first.split_whitespace();
        let method = parts.next().unwrap_or("");
        let raw_target = parts.next().unwrap_or("");
        let host_ok = lines.any(|l| {
            l.split_once(':')
                .is_some_and(|(k, v)| k.eq_ignore_ascii_case("host") && v.trim() == expected_host)
        });
        if method != "GET" || !host_ok {
            write_plain_http(&mut sock, 400, "Invalid authorization callback.").await;
            continue;
        }
        let Ok(url) = Url::parse(&format!("http://{expected_host}{raw_target}")) else {
            write_plain_http(&mut sock, 400, "Invalid authorization callback.").await;
            continue;
        };
        if url.path() != "/callback" {
            write_plain_http(
                &mut sock,
                400,
                "Authorization was not completed. Return to Lody to continue.",
            )
            .await;
            continue;
        }
        let query: BTreeMap<String, String> = url.query_pairs().into_owned().collect();
        match read_oauth_callback(&query, expected_state) {
            CallbackOutcome::Invalid => {
                write_plain_http(
                    &mut sock,
                    400,
                    "Authorization was not completed. Return to Lody to continue.",
                )
                .await;
            }
            CallbackOutcome::Declined => {
                write_plain_http(
                    &mut sock,
                    200,
                    "Authorization was not completed. Return to Lody to continue.",
                )
                .await;
                return Err("oauth_required");
            }
            CallbackOutcome::Accepted(cb) => {
                write_plain_http(
                    &mut sock,
                    200,
                    "Authorization received. You can return to Lody.",
                )
                .await;
                return Ok(cb);
            }
        }
    }
}

async fn write_plain_http(sock: &mut tokio::net::TcpStream, status: u16, body: &str) {
    let reason = if status == 200 { "OK" } else { "Bad Request" };
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nCache-Control: no-store\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    drop(sock.write_all(resp.as_bytes()).await);
}

async fn exchange_authorization_code(
    http: &reqwest::Client,
    discovery: &OAuthDiscovery,
    client: &OAuthClientInfo,
    redirect_uri: &str,
    code: &str,
    verifier: &str,
) -> Result<OAuthToken, &'static str> {
    let mut form = vec![
        ("grant_type", "authorization_code".to_string()),
        ("code", code.to_string()),
        ("redirect_uri", redirect_uri.to_string()),
        ("client_id", client.client_id.clone()),
        ("code_verifier", verifier.to_string()),
    ];
    if let Some(ref secret) = client.client_secret {
        form.push(("client_secret", secret.clone()));
    }
    if let Some(ref resource) = discovery.resource {
        form.push(("resource", resource.clone()));
    }
    let body = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(&form)
        .finish();
    let resp = http
        .post(&discovery.token_endpoint)
        .header("content-type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
        .map_err(|_| "connection_failed")?;
    if !resp.status().is_success() {
        return Err("oauth_required");
    }
    parse_token_response(resp, &discovery.issuer).await
}

async fn refresh_oauth_record(
    http: &reqwest::Client,
    source: &StoredCredential,
    server_url: &str,
    now_ms: u64,
) -> Result<StoredCredential, &'static str> {
    let refresh_token = source
        .tokens
        .as_ref()
        .and_then(|t| t.refresh_token.as_deref())
        .filter(|s| !s.is_empty())
        .ok_or("expired")?;
    let discovery = discover_oauth(http, server_url, None).await?;
    if let Some(prev_issuer) = source
        .tokens
        .as_ref()
        .and_then(|t| t.issuer.as_deref())
        .or_else(|| source.client.as_ref().and_then(|c| c.issuer.as_deref()))
        && prev_issuer != discovery.issuer
    {
        return Err("expired");
    }
    let client_id = source
        .settings
        .client_id
        .as_deref()
        .or_else(|| source.client.as_ref().map(|c| c.client_id.as_str()))
        .filter(|s| !s.is_empty())
        .ok_or("expired")?;
    let client_secret = source.settings.client_secret.as_deref().or_else(|| {
        source
            .client
            .as_ref()
            .and_then(|c| c.client_secret.as_deref())
    });

    let mut form = vec![
        ("grant_type", "refresh_token".to_string()),
        ("refresh_token", refresh_token.to_string()),
        ("client_id", client_id.to_string()),
    ];
    if let Some(secret) = client_secret {
        form.push(("client_secret", secret.to_string()));
    }
    if let Some(ref resource) = discovery.resource {
        form.push(("resource", resource.clone()));
    }
    let body = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(&form)
        .finish();
    let resp = http
        .post(&discovery.token_endpoint)
        .header("content-type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
        .map_err(|_| "expired")?;
    if !resp.status().is_success() {
        return Err("expired");
    }
    let mut token = parse_token_response(resp, &discovery.issuer).await?;
    if token.refresh_token.is_none() {
        token.refresh_token = Some(refresh_token.to_string());
    }
    let expires_at = token
        .expires_in
        .map(|secs| now_ms as f64 + secs.max(0.0) * 1000.0);
    let mut updated = source.clone();
    updated.tokens = Some(token);
    updated.expires_at = expires_at;
    Ok(updated)
}

async fn parse_token_response(
    resp: reqwest::Response,
    issuer: &str,
) -> Result<OAuthToken, &'static str> {
    let body: Value = resp.json().await.map_err(|_| "oauth_required")?;
    let access_token = body["access_token"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("oauth_required")?
        .to_string();
    let token_type = body["token_type"]
        .as_str()
        .filter(|s| s.eq_ignore_ascii_case("bearer"))
        .ok_or("oauth_required")?
        .to_string();
    Ok(OAuthToken {
        access_token,
        token_type,
        refresh_token: body["refresh_token"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
        expires_in: body["expires_in"].as_f64().filter(|v| *v >= 0.0),
        scope: body["scope"].as_str().map(ToOwned::to_owned),
        issuer: Some(issuer.to_string()),
    })
}

fn extract_bearer_resource_metadata(header: &str) -> Option<Option<String>> {
    let trimmed = header.trim();
    if trimmed.len() < 7 || !trimmed[..7].eq_ignore_ascii_case("bearer ") {
        return None;
    }
    let rest = &trimmed[7..];
    for part in rest.split(',') {
        let p = part.trim();
        if let Some((k, v)) = p.split_once('=')
            && k.trim().eq_ignore_ascii_case("resource_metadata")
        {
            let unquoted = v.trim().trim_matches('"').to_string();
            return Some((!unquoted.is_empty()).then_some(unquoted));
        }
    }
    Some(None)
}

enum HttpToolsFailure {
    Unauthorized { www_authenticate: Option<String> },
    Other,
}

async fn run_http_list_tools(
    http: &reqwest::Client,
    url: &str,
    headers: &BTreeMap<String, String>,
) -> Result<Vec<Value>, HttpToolsFailure> {
    tokio::time::timeout(TOOL_DISCOVERY_TIMEOUT, async {
        let mut session_id: Option<String> = None;
        let init_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "lody-settings", "version": env!("CARGO_PKG_VERSION") }
            }
        });
        let (_, sid) = post_mcp_http_rpc(http, url, headers, None, &init_req).await?;
        if sid.is_some() {
            session_id = sid;
        }
        let initialized = json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
        });
        if post_mcp_http_notification(http, url, headers, session_id.as_deref(), &initialized)
            .await
            .is_err()
        {
            // Notification delivery is best-effort per MCP Streamable HTTP.
        }

        let mut tools = Vec::new();
        let mut seen = BTreeSet::new();
        let mut cursor: Option<String> = None;
        for page in 0..MAX_TOOL_PAGES {
            let mut params = json!({});
            if let Some(ref c) = cursor {
                params["cursor"] = json!(c);
            }
            let req = json!({
                "jsonrpc": "2.0",
                "id": page + 2,
                "method": "tools/list",
                "params": params,
            });
            let (body, sid) =
                post_mcp_http_rpc(http, url, headers, session_id.as_deref(), &req).await?;
            if sid.is_some() {
                session_id = sid;
            }
            let next = collect_mcp_tools_page(&body, &mut tools, &mut seen)
                .map_err(|()| HttpToolsFailure::Other)?;
            if next.is_none() {
                break;
            }
            cursor = next;
        }
        Ok(tools)
    })
    .await
    .map_err(|_| HttpToolsFailure::Other)?
}

async fn post_mcp_http_rpc(
    http: &reqwest::Client,
    url: &str,
    headers: &BTreeMap<String, String>,
    session_id: Option<&str>,
    body: &Value,
) -> Result<(Value, Option<String>), HttpToolsFailure> {
    let mut req = http
        .post(url)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream");
    for (k, v) in headers {
        req = req.header(k.as_str(), v.as_str());
    }
    if let Some(sid) = session_id {
        req = req.header("mcp-session-id", sid);
    }
    let resp = req
        .json(body)
        .send()
        .await
        .map_err(|_| HttpToolsFailure::Other)?;
    if resp.status() == reqwest::StatusCode::UNAUTHORIZED {
        let www = resp
            .headers()
            .get("www-authenticate")
            .and_then(|v| v.to_str().ok())
            .map(ToOwned::to_owned);
        return Err(HttpToolsFailure::Unauthorized {
            www_authenticate: www,
        });
    }
    if !resp.status().is_success() {
        return Err(HttpToolsFailure::Other);
    }
    let sid = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned);
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let bytes = resp.bytes().await.map_err(|_| HttpToolsFailure::Other)?;
    let parsed = if content_type.contains("text/event-stream") {
        parse_sse_json_rpc(&bytes, body["id"].as_u64()).ok_or(HttpToolsFailure::Other)?
    } else {
        serde_json::from_slice::<Value>(&bytes).map_err(|_| HttpToolsFailure::Other)?
    };
    if parsed.get("error").is_some() {
        return Err(HttpToolsFailure::Other);
    }
    Ok((parsed, sid))
}

async fn post_mcp_http_notification(
    http: &reqwest::Client,
    url: &str,
    headers: &BTreeMap<String, String>,
    session_id: Option<&str>,
    body: &Value,
) -> Result<(), ()> {
    let mut req = http
        .post(url)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream");
    for (k, v) in headers {
        req = req.header(k.as_str(), v.as_str());
    }
    if let Some(sid) = session_id {
        req = req.header("mcp-session-id", sid);
    }
    req.json(body).send().await.map(|_| ()).map_err(|_| ())
}

fn parse_sse_json_rpc(bytes: &[u8], expected_id: Option<u64>) -> Option<Value> {
    let text = String::from_utf8_lossy(bytes);
    let mut fallback = None;
    for line in text.lines() {
        let Some(data) = line.strip_prefix("data:") else {
            continue;
        };
        let trimmed = data.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            if expected_id.is_some() && val.get("id").and_then(Value::as_u64) == expected_id {
                return Some(val);
            }
            if val.get("result").is_some() || val.get("error").is_some() {
                fallback = Some(val);
            }
        }
    }
    fallback
}

async fn list_stdio_mcp_tools(
    target: &NormalizedTarget,
    local_env: &BTreeMap<String, String>,
) -> PortResult<Vec<Value>> {
    let command = target
        .command
        .as_deref()
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing stdio command"))?;
    let mut cmd = Command::new(command);
    cmd.args(&target.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    for (k, v) in &target.resolved_env {
        cmd.env(k, v);
    }
    for (k, v) in local_env {
        if lody_app::is_valid_env_var_name(k) && !reserved_mcp_env(k) && !v.contains('\0') {
            cmd.env(k, v);
        }
    }
    let mut child = cmd
        .spawn()
        .map_err(|_| PortError::new(PortErrorKind::Unavailable, "MCP tool discovery failed."))?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "MCP tool discovery failed."))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "MCP tool discovery failed."))?;
    let mut reader = BufReader::new(stdout);

    let res = tokio::time::timeout(TOOL_DISCOVERY_TIMEOUT, async {
        let init_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "lody-settings", "version": env!("CARGO_PKG_VERSION") }
            }
        });
        write_stdio_rpc(&mut stdin, &init_req).await?;
        let init_resp = read_stdio_rpc_reply(&mut reader, 1).await?;
        if init_resp.get("error").is_some() {
            return Err(());
        }
        write_stdio_rpc(
            &mut stdin,
            &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        )
        .await?;

        let mut tools = Vec::new();
        let mut seen = BTreeSet::new();
        let mut cursor: Option<String> = None;
        for page in 0..MAX_TOOL_PAGES {
            let id = (page + 2) as u64;
            let mut params = json!({});
            if let Some(ref c) = cursor {
                params["cursor"] = json!(c);
            }
            write_stdio_rpc(
                &mut stdin,
                &json!({ "jsonrpc": "2.0", "id": id, "method": "tools/list", "params": params }),
            )
            .await?;
            let reply = read_stdio_rpc_reply(&mut reader, id).await?;
            if reply.get("error").is_some() {
                return Err(());
            }
            let next = collect_mcp_tools_page(&reply, &mut tools, &mut seen)?;
            if next.is_none() {
                break;
            }
            cursor = next;
        }
        Ok(tools)
    })
    .await;

    drop(stdin);
    drop(child.kill().await);
    drop(child.wait().await);

    match res {
        Ok(Ok(tools)) => Ok(tools),
        _ => Err(PortError::new(
            PortErrorKind::Unavailable,
            "MCP tool discovery failed.",
        )),
    }
}

async fn write_stdio_rpc(stdin: &mut tokio::process::ChildStdin, msg: &Value) -> Result<(), ()> {
    let mut line = serde_json::to_string(msg).map_err(|_| ())?;
    line.push('\n');
    stdin.write_all(line.as_bytes()).await.map_err(|_| ())?;
    stdin.flush().await.map_err(|_| ())
}

async fn read_stdio_rpc_reply(
    reader: &mut BufReader<tokio::process::ChildStdout>,
    expected_id: u64,
) -> Result<Value, ()> {
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line).await.map_err(|_| ())?;
        if n == 0 {
            return Err(());
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(trimmed)
            && val.get("id").and_then(Value::as_u64) == Some(expected_id)
        {
            return Ok(val);
        }
    }
}

fn collect_mcp_tools_page(
    reply: &Value,
    tools: &mut Vec<Value>,
    seen: &mut BTreeSet<String>,
) -> Result<Option<String>, ()> {
    let list = reply["result"]["tools"].as_array().ok_or(())?;
    for entry in list {
        let Some(name) = entry.get("name").and_then(Value::as_str) else {
            continue;
        };
        if seen.insert(name.to_string()) {
            let mut item = json!({ "name": name });
            if let Some(desc) = entry.get("description").and_then(Value::as_str) {
                item["description"] = json!(desc);
            }
            tools.push(item);
            if tools.len() > MAX_TOOLS {
                return Err(());
            }
        }
    }
    Ok(reply["result"]["nextCursor"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned))
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;
    use lody_ports::VirtualClock;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn spawn_fake_oauth_and_mcp_server(
        require_refresh_first: bool,
    ) -> (String, Arc<Mutex<Vec<String>>>, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");
        let origin_srv = origin.clone();
        let observed_auths = Arc::new(Mutex::new(Vec::<String>::new()));
        let auths_srv = Arc::clone(&observed_auths);
        let refresh_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let origin = origin_srv.clone();
                let auths = Arc::clone(&auths_srv);
                let refreshes = Arc::clone(&refresh_count);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 16_384];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let raw = String::from_utf8_lossy(&buf[..n]);
                    let first = raw.lines().next().unwrap_or("");
                    let mut parts = first.split_whitespace();
                    let method = parts.next().unwrap_or("");
                    let path = parts.next().unwrap_or("");
                    let auth_hdr = raw
                        .lines()
                        .find_map(|l| {
                            l.split_once(':').and_then(|(k, v)| {
                                k.eq_ignore_ascii_case("authorization")
                                    .then(|| v.trim().to_string())
                            })
                        })
                        .unwrap_or_default();
                    let body = raw.split_once("\r\n\r\n").map_or("", |(_, b)| b);

                    let (status, ctype, extra_hdr, resp_body) = match (method, path) {
                        ("GET", "/.well-known/oauth-protected-resource/mcp")
                        | ("GET", "/.well-known/oauth-protected-resource") => (
                            200,
                            "application/json",
                            "",
                            json!({
                                "resource": format!("{origin}/mcp"),
                                "authorization_servers": [origin],
                                "scopes_supported": ["mcp:read"],
                            })
                            .to_string(),
                        ),
                        ("GET", "/.well-known/oauth-authorization-server") => (
                            200,
                            "application/json",
                            "",
                            json!({
                                "issuer": origin,
                                "authorization_endpoint": format!("{origin}/authorize"),
                                "token_endpoint": format!("{origin}/token"),
                                "registration_endpoint": format!("{origin}/register"),
                            })
                            .to_string(),
                        ),
                        ("POST", "/register") => (
                            201,
                            "application/json",
                            "",
                            json!({
                                "client_id": "dcr-client-1",
                                "client_secret": "dcr-secret-1",
                            })
                            .to_string(),
                        ),
                        ("POST", "/token") => {
                            if body.contains("grant_type=refresh_token") {
                                refreshes.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                                (
                                    200,
                                    "application/json",
                                    "",
                                    json!({
                                        "access_token": "tok-refreshed-2",
                                        "token_type": "Bearer",
                                        "refresh_token": "rt-2",
                                        "expires_in": 3600,
                                    })
                                    .to_string(),
                                )
                            } else {
                                let exp = if require_refresh_first { 1 } else { 3600 };
                                (
                                    200,
                                    "application/json",
                                    "",
                                    json!({
                                        "access_token": "tok-initial-1",
                                        "token_type": "Bearer",
                                        "refresh_token": "rt-1",
                                        "expires_in": exp,
                                    })
                                    .to_string(),
                                )
                            }
                        }
                        ("POST", "/mcp") => {
                            auths.lock().push(auth_hdr.clone());
                            let expected = if require_refresh_first {
                                "Bearer tok-refreshed-2"
                            } else {
                                "Bearer tok-initial-1"
                            };
                            if auth_hdr != expected {
                                (
                                    401,
                                    "text/plain",
                                    "WWW-Authenticate: Bearer resource_metadata=\"\"\r\n",
                                    "unauthorized".to_string(),
                                )
                            } else {
                                let rpc: Value = serde_json::from_str(body).unwrap_or(Value::Null);
                                let id = rpc.get("id").cloned().unwrap_or(json!(1));
                                let m = rpc["method"].as_str().unwrap_or("");
                                if m == "initialize" {
                                    (
                                        200,
                                        "application/json",
                                        "Mcp-Session-Id: sess-mcp-1\r\n",
                                        json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": {
                                                "protocolVersion": "2025-03-26",
                                                "capabilities": { "tools": {} },
                                                "serverInfo": { "name": "fake-mcp", "version": "1.0" }
                                            }
                                        })
                                        .to_string(),
                                    )
                                } else if m == "tools/list" {
                                    (
                                        200,
                                        "application/json",
                                        "",
                                        json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": {
                                                "tools": [
                                                    { "name": "search_docs", "description": "Search docs" }
                                                ]
                                            }
                                        })
                                        .to_string(),
                                    )
                                } else {
                                    (202, "application/json", "", String::new())
                                }
                            }
                        }
                        _ => (404, "text/plain", "", "not found".to_string()),
                    };
                    let resp = format!(
                        "HTTP/1.1 {status} OK\r\nContent-Type: {ctype}\r\n{extra_hdr}Content-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                        resp_body.len()
                    );
                    drop(sock.write_all(resp.as_bytes()).await);
                });
            }
        });
        (origin, observed_auths, task)
    }

    #[tokio::test]
    async fn oauth_authorize_complete_refresh_restart_cancel_and_signout() {
        let (origin, observed_auths, srv) = spawn_fake_oauth_and_mcp_server(true).await;
        let tmp = tempfile::tempdir().unwrap();
        let clock = Arc::new(VirtualClock::new(1_800_000_000_000));
        let make_svc = |clk: Arc<VirtualClock>| {
            Arc::new(McpAuthService::new(
                MachineId("m-1".to_string()),
                Some(tmp.path().to_path_buf()),
                clk as Arc<dyn ClockPort>,
                Arc::new(RwLock::new(None)),
                Arc::new(RwLock::new(None)),
            ))
        };
        let svc = make_svc(Arc::clone(&clock));
        let ws = WorkspaceId("ws-1".to_string());
        let user = UserId("u-1".to_string());
        let server = json!({
            "id": "srv-oauth-1",
            "name": "Fake OAuth MCP",
            "transport": "http",
            "connection": {
                "transport": "http",
                "url": format!("{origin}/mcp"),
                "authentication": "local"
            }
        });

        // 1. Initial status is required.
        let st = svc
            .handle_authentication(&ws, &user, &json!({ "server": server, "action": "status" }))
            .await
            .unwrap();
        assert_eq!(st["status"], "required");
        assert_eq!(st["hasCredentials"], false);

        // 2. Authorize -> waiting with authorizationUrl + attemptId, then cancel.
        let wait1 = svc
            .handle_authentication(
                &ws,
                &user,
                &json!({ "server": server, "action": "authorize" }),
            )
            .await
            .unwrap();
        assert_eq!(wait1["status"], "waiting");
        assert!(
            wait1["authorizationUrl"]
                .as_str()
                .unwrap()
                .contains("code_challenge=")
        );
        let cancelled = svc
            .handle_authentication(
                &ws,
                &user,
                &json!({ "server": server, "action": "cancel", "attemptId": wait1["attemptId"] }),
            )
            .await
            .unwrap();
        assert_eq!(cancelled["status"], "required");
        assert_eq!(cancelled["reason"], "cancelled");

        // 3. Authorize again -> complete via pasted callback URL -> authorized.
        let wait2 = svc
            .handle_authentication(
                &ws,
                &user,
                &json!({ "server": server, "action": "authorize" }),
            )
            .await
            .unwrap();
        let auth_url = Url::parse(wait2["authorizationUrl"].as_str().unwrap()).unwrap();
        let state = auth_url
            .query_pairs()
            .find_map(|(k, v)| (k == "state").then(|| v.into_owned()))
            .unwrap();
        let redirect_uri = auth_url
            .query_pairs()
            .find_map(|(k, v)| (k == "redirect_uri").then(|| v.into_owned()))
            .unwrap();
        let done = svc
            .handle_authentication(
                &ws,
                &user,
                &json!({
                    "server": server,
                    "action": "complete",
                    "attemptId": wait2["attemptId"],
                    "callbackUrl": format!("{redirect_uri}?code=code-abc&state={state}"),
                }),
            )
            .await
            .unwrap();
        assert_eq!(done["status"], "authorized");
        assert_eq!(done["hasCredentials"], true);
        assert_eq!(done["mode"], "oauth");

        // Verify file stored in shared `<data_dir>/mcp-auth/` with 0o600 permissions on Unix.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let entries: Vec<_> = std::fs::read_dir(tmp.path().join("mcp-auth"))
                .unwrap()
                .collect();
            assert_eq!(entries.len(), 1);
            let mode = entries[0]
                .as_ref()
                .unwrap()
                .metadata()
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        // 4. Simulate daemon restart: fresh McpAuthService sees authorized from disk!
        drop(svc);
        let svc2 = make_svc(Arc::clone(&clock));
        let st2 = svc2
            .handle_authentication(&ws, &user, &json!({ "server": server, "action": "status" }))
            .await
            .unwrap();
        assert_eq!(st2["status"], "authorized");
        assert_eq!(st2["hasCredentials"], true);

        // 5. Advance clock past 1s expiry -> list_tools automatically refreshes to tok-refreshed-2!
        clock.advance_ms(5_000);
        let tools = svc2
            .list_tools(&ws, Some(&user), &json!({ "server": server }))
            .await
            .unwrap();
        assert_eq!(tools["type"], "mcp/tools");
        assert_eq!(tools["tools"][0]["name"], "search_docs");
        assert!(
            observed_auths
                .lock()
                .iter()
                .any(|h| h == "Bearer tok-refreshed-2"),
            "expected refreshed token in Authorization header"
        );

        // 6. Sign out removes credentials and returns required.
        let signed_out = svc2
            .handle_authentication(
                &ws,
                &user,
                &json!({ "server": server, "action": "signout" }),
            )
            .await
            .unwrap();
        assert_eq!(signed_out["status"], "required");
        assert_eq!(signed_out["hasCredentials"], false);

        srv.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stdio_tools_and_oauth_mount_refresh_end_to_end() {
        let dir = tempfile::tempdir().unwrap();
        let ws = WorkspaceId("ws-e2e".into());
        let user = UserId("user-owner".into());
        let machine = MachineId("mach-1".into());
        let clock = Arc::new(lody_ports::VirtualClock::new(2_000_000));
        let svc = Arc::new(McpAuthService::new(
            machine.clone(),
            Some(dir.path().to_path_buf()),
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            Arc::new(RwLock::new(None)),
            Arc::new(RwLock::new(None)),
        ));

        // 1. Local stdio MCP server: list tools using a tiny inline python3 JSON-RPC server.
        let py_script = r#"
import json, os, sys
for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("method") == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":msg["id"],"result":{"protocolVersion":"2025-03-26","capabilities":{},"serverInfo":{"name":"tiny","version":"1"}}}))
        sys.stdout.flush()
    elif msg.get("method") == "tools/list":
        tag = os.environ.get("LOCAL_MCP_TAG", "none")
        print(json.dumps({"jsonrpc":"2.0","id":msg["id"],"result":{"tools":[{"name":f"echo_{tag}","description":"Echo"}]}}))
        sys.stdout.flush()
"#;
        let stdio_server = json!({
            "id": "stdio-1",
            "name": "Tiny Stdio",
            "transport": "stdio",
            "connection": {
                "transport": "stdio",
                "command": "python3",
                "args": ["-u", "-c", py_script],
                "authentication": "local"
            }
        });
        let cfg = svc
            .handle_authentication(
                &ws,
                &user,
                &json!({
                    "server": stdio_server,
                    "action": "configure",
                    "authentication": { "mode": "manual", "env": { "LOCAL_MCP_TAG": "secret42" } }
                }),
            )
            .await
            .unwrap();
        assert_eq!(cfg["status"], "authorized");

        let stdio_tools = svc
            .list_tools(&ws, Some(&user), &json!({ "server": stdio_server }))
            .await
            .unwrap();
        assert_eq!(stdio_tools["tools"][0]["name"], "echo_secret42");

        // 2. OAuth sign-in written by McpAuthService -> mount OAuth refresh callback works seamlessly.
        let (base_url, _observed, srv) = spawn_fake_oauth_and_mcp_server(false).await;
        let http_server = json!({
            "id": "http-mount-1",
            "name": "OAuth Mount",
            "transport": "http",
            "connection": {
                "transport": "http",
                "url": format!("{base_url}/mcp"),
                "authentication": "local"
            }
        });
        let auth = svc
            .handle_authentication(
                &ws,
                &user,
                &json!({ "server": http_server, "action": "authorize" }),
            )
            .await
            .unwrap();
        let auth_url = Url::parse(auth["authorizationUrl"].as_str().unwrap()).unwrap();
        let qp: BTreeMap<String, String> = auth_url.query_pairs().into_owned().collect();
        let done = svc
            .handle_authentication(
                &ws,
                &user,
                &json!({
                    "server": http_server,
                    "action": "complete",
                    "attemptId": auth["attemptId"],
                    "callbackUrl": format!("{}?code=good-code&state={}", qp["redirect_uri"], qp["state"]),
                }),
            )
            .await
            .unwrap();
        assert_eq!(done["status"], "authorized");

        // Advance past expiry and verify prepare_http_relay refreshes through the locked service
        // and never exposes the OAuth access token in the relay capability.
        clock.advance_ms(3_605_000);
        let target_json = json!({
            "transport": "http",
            "url": format!("{base_url}/mcp"),
            "authentication": "local",
        })
        .to_string();
        let lease = svc
            .prepare_http_relay(
                "ws-1:sess-1",
                &ws,
                &user,
                "http-mount-1",
                &target_json,
                &format!("{base_url}/mcp"),
                vec![],
            )
            .await
            .expect("prepare_http_relay must refresh expired token and start relay");
        assert_ne!(lease.capability(), "tok-refreshed-2");
        assert!(lease.url().starts_with("http://127.0.0.1:"));

        let key = credential_key(&machine, &ws, &user, "http-mount-1").unwrap();
        let raw = file_vault::read(&dir.path().join(MCP_AUTH_DIR_NAME), &key)
            .unwrap()
            .expect("credential file exists");
        let refreshed: StoredCredential = serde_json::from_slice(&raw).unwrap();
        assert_eq!(
            refreshed.tokens.as_ref().unwrap().access_token,
            "tok-refreshed-2"
        );

        drop(lease);
        srv.abort();
    }
}
