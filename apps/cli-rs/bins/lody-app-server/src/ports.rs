use crate::auth::DesktopHostCoordinator;
use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_app_protocol::{
    CatalogEventDto, ClientCommandDto, ClientEventDto, ClientEventKindDto, ClientReplyDto,
    ClientStatusDto, DaemonStartParams, DaemonStatusResult, DaemonStopParams, DaemonStopResult,
    E2eeStateDto, FileResolveLocalParams, FileResolveLocalResult, HostAuthTokenParams,
    HostAuthTokenResult, HostKekUnwrapParams, HostKekUnwrapResult, HostKekWrapParams,
    HostKekWrapResult, HostPasskeyAssertParams, HostPasskeyAssertResult,
    HostRecoveryFileDialogParams, HostRecoveryFileDialogResult, MachineRpcParams, MachineRpcResult,
    McpCallToolParams, McpCallToolResult, McpListToolsParams, McpListToolsResult,
    McpToolDescriptor, PreviewEndpointInfo, PreviewEndpointReportParams,
    PreviewEndpointReportResult, PreviewEndpointRevokeParams, PreviewEndpointRevokeResult,
    PreviewEndpointStatusParams, PreviewEndpointStatusResult, ProfileSwitchParams,
    ProfileSwitchResult, RunnerInvocationScope, SessionCallToolParams, SessionCallToolResult,
    SessionEventDto,
};
use lody_client::{
    CatalogEvent, ClientCommand, ClientEvent, ClientEventKind, ClientHostBridge, ClientReply,
    ClientStartConfig, ClientStatus, E2eeState, ExternalDocBridgePort, KekCustodyPort,
    LodyClientPort, PasskeyAssertionOutcome, PasskeyAssertionPort, PasskeyRegistrationOutcome,
    RecoveryFileDialogPort, SessionEvent,
};
use lody_core::{
    BackendCapabilities, BackendNetworkPolicy, OFFICIAL_CLOUD_SERVER_ID, ServerId, ServerProfile,
    WellKnownDiscoveryDoc,
};
use lody_ports::{ClockPort, IdGeneratorPort, PortError, PortErrorKind, PortResult, WorkspaceId};
use parking_lot::{Mutex, RwLock};
use serde_json::json;
use std::collections::{BTreeSet, HashMap};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::broadcast;
use zeroize::Zeroizing;

struct SwappableRemoteMachineRpc {
    inner: RwLock<Option<Arc<dyn lody_client::RemoteMachineRpcPort>>>,
}

impl SwappableRemoteMachineRpc {
    fn new() -> Self {
        Self {
            inner: RwLock::new(None),
        }
    }

    fn set(&self, rpc: Option<Arc<dyn lody_client::RemoteMachineRpcPort>>) {
        *self.inner.write() = rpc;
    }

    fn is_configured(&self) -> bool {
        self.inner.read().is_some()
    }
}

#[async_trait]
impl lody_client::RemoteMachineRpcPort for SwappableRemoteMachineRpc {
    async fn send_feature_rpc(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &lody_ports::MachineId,
        request_id: &str,
        method: &str,
        params: serde_json::Value,
        e2ee_intent: Option<String>,
    ) -> PortResult<lody_client::RemoteFeatureRpcReply> {
        let rpc = self
            .inner
            .read()
            .clone()
            .ok_or_else(|| PortError::capability_unavailable("e2eeRemoteMachineRpc"))?;
        rpc.send_feature_rpc(
            workspace_id,
            machine_id,
            request_id,
            method,
            params,
            e2ee_intent,
        )
        .await
    }
}

/// Remote [`ClientHostBridge`], [`KekCustodyPort`], and [`PasskeyAssertionPort`]
/// backed by reverse JSON-RPC requests to the active `DesktopHost` connection.
pub struct RemoteDesktopHostBridge {
    coordinator: Arc<DesktopHostCoordinator>,
    default_target_origin: RwLock<Option<String>>,
    rpc_streams_http: RwLock<Option<Arc<dyn lody_client::streams_remote_rpc::RpcStreamsHttp>>>,
    remote_machine_rpc: SwappableRemoteMachineRpc,
}

impl RemoteDesktopHostBridge {
    /// Constructs a host bridge routing custody/passkey/auth requests to `coordinator`.
    pub fn new(coordinator: Arc<DesktopHostCoordinator>) -> Self {
        Self {
            coordinator,
            default_target_origin: RwLock::new(None),
            rpc_streams_http: RwLock::new(None),
            remote_machine_rpc: SwappableRemoteMachineRpc::new(),
        }
    }

    /// Attaches, replaces, or clears the profile-configured HTTP client for Durable Streams JSON RPCs.
    pub fn set_rpc_streams_http(
        &self,
        http: Option<Arc<dyn lody_client::streams_remote_rpc::RpcStreamsHttp>>,
    ) {
        *self.rpc_streams_http.write() = http;
    }

    /// Attaches, replaces, or clears the remote machine RPC port backed by `StreamsRemoteMachineRpc`.
    pub fn set_remote_machine_rpc(&self, rpc: Option<Arc<dyn lody_client::RemoteMachineRpcPort>>) {
        self.remote_machine_rpc.set(rpc);
    }

    /// Sets the default canonical origin attached to `host/auth-token` requests that do not pass
    /// an explicit `target_origin`.
    pub fn with_default_target_origin(self, origin: Option<String>) -> Self {
        *self.default_target_origin.write() = origin;
        self
    }

    /// Updates the default target origin (e.g. after `profile/switch`).
    pub fn set_default_target_origin(&self, origin: Option<String>) {
        *self.default_target_origin.write() = origin;
    }

    /// Sends a direct `host/kek-wrap` reverse request to `DesktopHost`.
    pub async fn kek_wrap(&self, params: HostKekWrapParams) -> PortResult<HostKekWrapResult> {
        let value = serde_json::to_value(params)
            .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
        let res = self
            .coordinator
            .send_reverse_request(lody_app_protocol::METHOD_HOST_KEK_WRAP, value)
            .await?;
        serde_json::from_value(res).map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("invalid host/kek-wrap response: {e}"),
            )
        })
    }

    /// Sends a direct `host/kek-unwrap` reverse request to `DesktopHost`.
    pub async fn kek_unwrap(&self, params: HostKekUnwrapParams) -> PortResult<HostKekUnwrapResult> {
        let value = serde_json::to_value(params)
            .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
        let res = self
            .coordinator
            .send_reverse_request(lody_app_protocol::METHOD_HOST_KEK_UNWRAP, value)
            .await?;
        serde_json::from_value(res).map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("invalid host/kek-unwrap response: {e}"),
            )
        })
    }

    /// Sends a direct `host/passkey-assert` reverse request to `DesktopHost`.
    /// Interactive prompts (Touch ID, phone QR) wait without a fixed timeout;
    /// non-interactive availability probes keep the default reverse-RPC timeout.
    pub async fn passkey_assert(
        &self,
        params: HostPasskeyAssertParams,
    ) -> PortResult<HostPasskeyAssertResult> {
        let is_probe = params.mode.as_deref() == Some("available");
        let value = serde_json::to_value(params)
            .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
        let res = if is_probe {
            self.coordinator
                .send_reverse_request(lody_app_protocol::METHOD_HOST_PASSKEY_ASSERT, value)
                .await?
        } else {
            self.coordinator
                .send_reverse_request_with_timeout(
                    lody_app_protocol::METHOD_HOST_PASSKEY_ASSERT,
                    value,
                    None,
                )
                .await?
        };
        serde_json::from_value(res).map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("invalid host/passkey-assert response: {e}"),
            )
        })
    }

    /// Sends a direct `host/recovery-file-dialog` reverse request to `DesktopHost`.
    pub async fn recovery_file_dialog(
        &self,
        params: HostRecoveryFileDialogParams,
    ) -> PortResult<HostRecoveryFileDialogResult> {
        let value = serde_json::to_value(params)
            .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
        let res = self
            .coordinator
            .send_reverse_request_with_timeout(
                lody_app_protocol::METHOD_HOST_RECOVERY_FILE_DIALOG,
                value,
                None,
            )
            .await?;
        serde_json::from_value(res).map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("invalid host/recovery-file-dialog response: {e}"),
            )
        })
    }

    /// Sends a direct `host/auth-token` reverse request to `DesktopHost`.
    pub async fn auth_token(&self, params: HostAuthTokenParams) -> PortResult<HostAuthTokenResult> {
        let value = serde_json::to_value(params)
            .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
        let res = self
            .coordinator
            .send_reverse_request(lody_app_protocol::METHOD_HOST_AUTH_TOKEN, value)
            .await?;
        serde_json::from_value(res).map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("invalid host/auth-token response: {e}"),
            )
        })
    }
}

#[async_trait]
impl KekCustodyPort for RemoteDesktopHostBridge {
    async fn load_kek(&self, namespace: &str, key_id: &str) -> PortResult<Option<Vec<u8>>> {
        let res = self
            .kek_unwrap(HostKekUnwrapParams {
                namespace: namespace.to_string(),
                key_id: key_id.to_string(),
                wrapped_kek_b64: None,
            })
            .await;
        match res {
            Ok(out) => {
                let bytes = BASE64_STANDARD
                    .decode(out.plaintext_kek_b64.as_bytes())
                    .map_err(|e| {
                        PortError::new(
                            PortErrorKind::Internal,
                            format!("invalid base64 in host/kek-unwrap response: {e}"),
                        )
                    })?;
                Ok(Some(bytes))
            }
            Err(err) if err.kind == PortErrorKind::NotFound => Ok(None),
            Err(err) => Err(err),
        }
    }

    async fn store_kek(&self, namespace: &str, key_id: &str, wrapped_kek: &[u8]) -> PortResult<()> {
        let encoded = Zeroizing::new(BASE64_STANDARD.encode(wrapped_kek));
        let _res = self
            .kek_wrap(HostKekWrapParams {
                namespace: namespace.to_string(),
                key_id: key_id.to_string(),
                plaintext_kek_b64: encoded.as_str().to_string(),
            })
            .await?;
        Ok(())
    }

    async fn delete_kek(&self, _namespace: &str, _key_id: &str) -> PortResult<()> {
        Err(PortError::capability_unavailable("host/kek-delete"))
    }

    async fn wrap_kek(
        &self,
        namespace: &str,
        key_id: &str,
        plaintext_kek: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        let encoded = Zeroizing::new(BASE64_STANDARD.encode(plaintext_kek));
        let res = self
            .kek_wrap(HostKekWrapParams {
                namespace: namespace.to_string(),
                key_id: key_id.to_string(),
                plaintext_kek_b64: encoded.as_str().to_string(),
            })
            .await?;
        let bytes = BASE64_STANDARD
            .decode(res.wrapped_kek_b64.as_bytes())
            .map_err(|e| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("invalid base64 in host/kek-wrap response: {e}"),
                )
            })?;
        Ok(Some(bytes))
    }

    async fn unwrap_kek(
        &self,
        namespace: &str,
        key_id: &str,
        wrapped_kek: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        let res = self
            .kek_unwrap(HostKekUnwrapParams {
                namespace: namespace.to_string(),
                key_id: key_id.to_string(),
                wrapped_kek_b64: Some(BASE64_STANDARD.encode(wrapped_kek)),
            })
            .await?;
        let bytes = BASE64_STANDARD
            .decode(res.plaintext_kek_b64.as_bytes())
            .map_err(|e| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("invalid base64 in host/kek-unwrap response: {e}"),
                )
            })?;
        Ok(Some(bytes))
    }
}

#[async_trait]
impl PasskeyAssertionPort for RemoteDesktopHostBridge {
    async fn create_credential(
        &self,
        _challenge: &[u8],
        _rp_id: &str,
        _user_id: &str,
    ) -> PortResult<Vec<u8>> {
        Err(PortError::capability_unavailable("host/passkey-create"))
    }

    async fn get_assertion(
        &self,
        challenge: &[u8],
        rp_id: &str,
        allow_credential_ids: &[Vec<u8>],
    ) -> PortResult<Vec<u8>> {
        let res = self
            .passkey_assert(HostPasskeyAssertParams {
                challenge_b64: BASE64_STANDARD.encode(challenge),
                rp_id: rp_id.to_string(),
                allow_credential_ids_b64: allow_credential_ids
                    .iter()
                    .map(|id| BASE64_STANDARD.encode(id))
                    .collect(),
                ..Default::default()
            })
            .await?;
        BASE64_STANDARD
            .decode(res.assertion_b64.as_bytes())
            .map_err(|e| {
                PortError::new(
                    PortErrorKind::Internal,
                    format!("invalid base64 in host/passkey-assert response: {e}"),
                )
            })
    }

    async fn is_available(&self) -> PortResult<bool> {
        let res = self
            .passkey_assert(HostPasskeyAssertParams {
                mode: Some("available".to_string()),
                ..Default::default()
            })
            .await?;
        Ok(res.available.unwrap_or(false))
    }

    async fn default_label(&self) -> PortResult<String> {
        let res = self
            .passkey_assert(HostPasskeyAssertParams {
                mode: Some("available".to_string()),
                ..Default::default()
            })
            .await?;
        Ok(res
            .default_label
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "This device".to_string()))
    }

    async fn register_vault_passkey(
        &self,
        rp_id: &str,
        user_handle: &[u8],
        user_name: &str,
        prf_input: &[u8],
        exclude_credential_ids: &[Vec<u8>],
    ) -> PortResult<Option<PasskeyRegistrationOutcome>> {
        let res = self
            .passkey_assert(HostPasskeyAssertParams {
                rp_id: rp_id.to_string(),
                mode: Some("register".to_string()),
                user_handle_b64: Some(BASE64_STANDARD.encode(user_handle)),
                user_name: Some(user_name.to_string()),
                prf_input_b64: Some(BASE64_STANDARD.encode(prf_input)),
                exclude_credential_ids_b64: Some(
                    exclude_credential_ids
                        .iter()
                        .map(|id| BASE64_STANDARD.encode(id))
                        .collect(),
                ),
                ..Default::default()
            })
            .await?;
        if res.cancelled == Some(true) {
            return Ok(None);
        }
        let cred_b64 = res.credential_id_b64.ok_or_else(|| {
            PortError::new(
                PortErrorKind::Internal,
                "missing credentialIdB64 in host/passkey-assert register response",
            )
        })?;
        let credential_id = BASE64_STANDARD.decode(cred_b64.as_bytes()).map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("invalid credentialIdB64 in host/passkey-assert response: {e}"),
            )
        })?;
        let prf_output = match res.prf_output_b64 {
            Some(b64) => {
                let raw = Zeroizing::new(BASE64_STANDARD.decode(b64.as_bytes()).map_err(|e| {
                    PortError::new(
                        PortErrorKind::Internal,
                        format!("invalid prfOutputB64 in host/passkey-assert response: {e}"),
                    )
                })?);
                let arr: [u8; 32] = raw.as_slice().try_into().map_err(|_| {
                    PortError::new(PortErrorKind::Internal, "prfOutputB64 must be 32 bytes")
                })?;
                Some(arr)
            }
            None => None,
        };
        Ok(Some(PasskeyRegistrationOutcome {
            credential_id,
            user_verified: res.user_verified.unwrap_or(true),
            prf_enabled: res.prf_enabled.unwrap_or(false),
            prf_output,
            attestation_object: None,
            client_data_json: None,
        }))
    }

    async fn authenticate_vault_passkey(
        &self,
        rp_id: &str,
        prf_input: &[u8],
        allow_credential_ids: &[Vec<u8>],
    ) -> PortResult<Option<PasskeyAssertionOutcome>> {
        let res = self
            .passkey_assert(HostPasskeyAssertParams {
                rp_id: rp_id.to_string(),
                mode: Some("authenticate".to_string()),
                prf_input_b64: Some(BASE64_STANDARD.encode(prf_input)),
                allow_credential_ids_b64: allow_credential_ids
                    .iter()
                    .map(|id| BASE64_STANDARD.encode(id))
                    .collect(),
                ..Default::default()
            })
            .await?;
        if res.cancelled == Some(true) {
            return Ok(None);
        }
        let cred_b64 = res.credential_id_b64.ok_or_else(|| {
            PortError::new(
                PortErrorKind::Internal,
                "missing credentialIdB64 in host/passkey-assert authenticate response",
            )
        })?;
        let credential_id = BASE64_STANDARD.decode(cred_b64.as_bytes()).map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("invalid credentialIdB64 in host/passkey-assert response: {e}"),
            )
        })?;
        let user_handle = match res.user_handle_b64 {
            Some(b64) if !b64.is_empty() => {
                Some(BASE64_STANDARD.decode(b64.as_bytes()).map_err(|e| {
                    PortError::new(
                        PortErrorKind::Internal,
                        format!("invalid userHandleB64 in host/passkey-assert response: {e}"),
                    )
                })?)
            }
            _ => None,
        };
        let prf_output = match res.prf_output_b64 {
            Some(b64) => {
                let raw = Zeroizing::new(BASE64_STANDARD.decode(b64.as_bytes()).map_err(|e| {
                    PortError::new(
                        PortErrorKind::Internal,
                        format!("invalid prfOutputB64 in host/passkey-assert response: {e}"),
                    )
                })?);
                let arr: [u8; 32] = raw.as_slice().try_into().map_err(|_| {
                    PortError::new(PortErrorKind::Internal, "prfOutputB64 must be 32 bytes")
                })?;
                Some(arr)
            }
            None => None,
        };
        Ok(Some(PasskeyAssertionOutcome {
            credential_id,
            user_handle,
            user_verified: res.user_verified.unwrap_or(false),
            prf_enabled: res.prf_enabled.unwrap_or(prf_output.is_some()),
            prf_output,
            authenticator_data: None,
            client_data_json: None,
            signature: None,
        }))
    }
}

#[async_trait]
impl RecoveryFileDialogPort for RemoteDesktopHostBridge {
    async fn choose_save_path(&self, default_path: &str) -> PortResult<Option<String>> {
        let res = self
            .recovery_file_dialog(HostRecoveryFileDialogParams {
                mode: "save".to_string(),
                default_path: Some(default_path.to_string()),
            })
            .await?;
        if res.canceled {
            return Ok(None);
        }
        Ok(res.file_path.filter(|p| !p.trim().is_empty()))
    }

    async fn choose_open_path(&self) -> PortResult<Option<String>> {
        let res = self
            .recovery_file_dialog(HostRecoveryFileDialogParams {
                mode: "open".to_string(),
                default_path: None,
            })
            .await?;
        if res.canceled {
            return Ok(None);
        }
        Ok(res.file_path.filter(|p| !p.trim().is_empty()))
    }
}

#[async_trait]
impl ClientHostBridge for RemoteDesktopHostBridge {
    async fn current_auth_token(&self, server_id: &ServerId) -> PortResult<Option<String>> {
        let fallback_origin = self.default_target_origin.read().clone();
        self.current_auth_token_for_origin(server_id, fallback_origin.as_deref())
            .await
    }

    async fn current_auth_token_for_origin(
        &self,
        server_id: &ServerId,
        target_origin: Option<&str>,
    ) -> PortResult<Option<String>> {
        let resolved_origin = target_origin
            .map(str::to_string)
            .or_else(|| self.default_target_origin.read().clone());
        let res = self
            .auth_token(HostAuthTokenParams {
                server_id: server_id.as_str().to_string(),
                force_refresh: false,
                target_origin: resolved_origin,
                credential_kind: None,
            })
            .await?;
        Ok(res.token)
    }

    async fn current_daemon_cli_credential(
        &self,
        server_id: &ServerId,
        target_origin: &str,
        force_refresh: bool,
    ) -> PortResult<Option<(String, Option<String>)>> {
        let res = self
            .auth_token(HostAuthTokenParams {
                server_id: server_id.as_str().to_string(),
                force_refresh,
                target_origin: Some(target_origin.to_string()),
                credential_kind: Some("cli_api_key".to_string()),
            })
            .await?;
        Ok(res
            .token
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .map(|token| (token, res.user_id)))
    }

    async fn current_account_identity(
        &self,
        server_id: &ServerId,
        target_origin: Option<&str>,
    ) -> PortResult<Option<String>> {
        let resolved_origin = target_origin
            .map(str::to_string)
            .or_else(|| self.default_target_origin.read().clone());
        let res = self
            .auth_token(HostAuthTokenParams {
                server_id: server_id.as_str().to_string(),
                force_refresh: false,
                target_origin: resolved_origin,
                credential_kind: None,
            })
            .await?;
        // Only reuse the client when DesktopHost confirms a verified userId;
        // an unverified fallback token (no userId) must fail closed.
        if let Some(uid) = res
            .user_id
            .map(|u| u.trim().to_string())
            .filter(|u| !u.is_empty())
        {
            return Ok(Some(format!("user:{uid}")));
        }
        Ok(None)
    }

    fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
        Some(self)
    }

    fn passkey(&self) -> Option<&dyn PasskeyAssertionPort> {
        Some(self)
    }

    fn recovery_file_dialog(&self) -> Option<&dyn RecoveryFileDialogPort> {
        Some(self)
    }

    fn rpc_streams_http(&self) -> Option<Arc<dyn lody_client::streams_remote_rpc::RpcStreamsHttp>> {
        self.rpc_streams_http.read().clone()
    }

    fn remote_machine_rpc(&self) -> Option<&dyn lody_client::RemoteMachineRpcPort> {
        self.remote_machine_rpc
            .is_configured()
            .then_some(&self.remote_machine_rpc as &dyn lody_client::RemoteMachineRpcPort)
    }
}

/// Default in-memory [`ExternalDocBridgePort`] stub used until T10/T11 injects
/// the live `loro-repo` client implementation.
pub struct StubExternalDocBridge {
    docs: Mutex<HashMap<String, Vec<u8>>>,
    channels: Mutex<HashMap<String, broadcast::Sender<Vec<u8>>>>,
}

impl Default for StubExternalDocBridge {
    fn default() -> Self {
        Self::new()
    }
}

impl StubExternalDocBridge {
    /// Creates an empty external document bridge stub.
    pub fn new() -> Self {
        Self {
            docs: Mutex::new(HashMap::new()),
            channels: Mutex::new(HashMap::new()),
        }
    }

    /// Formats the canonical workspace-scoped document key `"ws::<workspace_id>::<doc_id>"`.
    pub fn scoped_doc_key(workspace_id: &WorkspaceId, doc_id: &str) -> String {
        format!("ws::{}::{}", workspace_id.0.trim(), doc_id.trim())
    }

    /// Seeds an initial opaque snapshot for `(workspace_id, doc_id)`.
    pub fn seed_doc_in_workspace(
        &self,
        workspace_id: &WorkspaceId,
        doc_id: &str,
        snapshot: Vec<u8>,
    ) {
        self.docs
            .lock()
            .insert(Self::scoped_doc_key(workspace_id, doc_id), snapshot);
    }

    /// Seeds an initial opaque snapshot for `doc_id`.
    pub fn seed_doc(&self, doc_id: impl Into<String>, snapshot: Vec<u8>) {
        self.docs.lock().insert(doc_id.into(), snapshot);
    }

    /// Pushes a remote update frame to all subscribed listeners for `(workspace_id, doc_id)`.
    pub fn emit_remote_update_in_workspace(
        &self,
        workspace_id: &WorkspaceId,
        doc_id: &str,
        update: Vec<u8>,
    ) {
        let key = Self::scoped_doc_key(workspace_id, doc_id);
        self.emit_remote_update(&key, update);
    }

    /// Pushes a remote update frame to all subscribed listeners for `doc_id`.
    pub fn emit_remote_update(&self, doc_id: &str, update: Vec<u8>) {
        let sender = { self.channels.lock().get(doc_id).cloned() };
        if let Some(tx) = sender
            && let Err(err) = tx.send(update)
        {
            lody_telemetry::tracing::debug!(doc_id, error = %err, "no active remote doc subscribers");
        }
    }
}

#[async_trait]
impl ExternalDocBridgePort for StubExternalDocBridge {
    async fn open_doc(&self, doc_id: &str) -> PortResult<Vec<u8>> {
        if doc_id.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "doc_id must not be empty",
            ));
        }
        let guard = self.docs.lock();
        Ok(guard.get(doc_id).cloned().unwrap_or_default())
    }

    async fn apply_local_update(&self, doc_id: &str, update: Vec<u8>) -> PortResult<()> {
        if doc_id.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "doc_id must not be empty",
            ));
        }
        {
            let mut docs = self.docs.lock();
            docs.insert(doc_id.to_string(), update.clone());
        }
        self.emit_remote_update(doc_id, update);
        Ok(())
    }

    async fn subscribe_updates(&self, doc_id: &str) -> PortResult<broadcast::Receiver<Vec<u8>>> {
        if doc_id.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "doc_id must not be empty",
            ));
        }
        let mut channels = self.channels.lock();
        let tx = channels
            .entry(doc_id.to_string())
            .or_insert_with(|| broadcast::channel(64).0);
        Ok(tx.subscribe())
    }

    async fn close_doc(&self, doc_id: &str) -> PortResult<()> {
        if doc_id.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "doc_id must not be empty",
            ));
        }
        self.channels.lock().remove(doc_id);
        Ok(())
    }
}

/// Default [`LodyClientPort`] stub wired at startup until real `lody-client`
/// and `lody-daemon` implementations are injected in T10/T11.
pub struct StubLodyClientPort {
    clock: Arc<dyn ClockPort>,
    doc_bridge: StubExternalDocBridge,
    events_tx: broadcast::Sender<ClientEvent>,
    seq: AtomicU64,
    active_workspace: Mutex<Option<WorkspaceId>>,
    attached_workspaces: Mutex<BTreeSet<WorkspaceId>>,
    started: Mutex<bool>,
}

impl StubLodyClientPort {
    /// Creates a new stub client port backed by `clock`.
    pub fn new(clock: Arc<dyn ClockPort>) -> Self {
        let (events_tx, _) = broadcast::channel(128);
        Self {
            clock,
            doc_bridge: StubExternalDocBridge::new(),
            events_tx,
            seq: AtomicU64::new(1),
            active_workspace: Mutex::new(None),
            attached_workspaces: Mutex::new(BTreeSet::new()),
            started: Mutex::new(false),
        }
    }

    /// Emits a [`ClientEvent`] to active `client/subscribe-events` listeners.
    pub fn push_event(&self, kind: ClientEventKind) -> ClientEvent {
        let event = ClientEvent {
            seq: self.seq.fetch_add(1, Ordering::SeqCst),
            timestamp_ms: self.clock.now_epoch_ms(),
            kind,
        };
        if let Err(err) = self.events_tx.send(event.clone()) {
            lody_telemetry::tracing::debug!(error = %err, "no active client event subscribers");
        }
        event
    }

    /// Accesses the underlying stub external doc bridge (e.g. for deterministic tests).
    pub fn stub_doc_bridge(&self) -> &StubExternalDocBridge {
        &self.doc_bridge
    }
}

#[async_trait]
impl LodyClientPort for StubLodyClientPort {
    async fn start(&self, config: ClientStartConfig) -> PortResult<()> {
        *self.started.lock() = true;
        *self.active_workspace.lock() = config.initial_workspace_id.clone();
        let mut attached = self.attached_workspaces.lock();
        attached.clear();
        if let Some(ws) = &config.initial_workspace_id {
            attached.insert(ws.clone());
        }
        drop(attached);
        self.push_event(ClientEventKind::Status(ClientStatus::Ready {
            active_workspace: config.initial_workspace_id,
        }));
        Ok(())
    }

    async fn set_active(&self, workspace_id: Option<WorkspaceId>) -> PortResult<()> {
        *self.active_workspace.lock() = workspace_id.clone();
        if let Some(ws) = &workspace_id {
            self.attached_workspaces.lock().insert(ws.clone());
        }
        self.push_event(ClientEventKind::Status(ClientStatus::Ready {
            active_workspace: workspace_id,
        }));
        Ok(())
    }

    async fn stop(&self) -> PortResult<()> {
        *self.started.lock() = false;
        self.attached_workspaces.lock().clear();
        self.push_event(ClientEventKind::Status(ClientStatus::Stopped));
        Ok(())
    }

    async fn execute(&self, command: ClientCommand) -> PortResult<ClientReply> {
        let data = match command {
            ClientCommand::Auth { action, payload } => json!({
                "domain": "auth",
                "action": action,
                "payload": payload,
            }),
            ClientCommand::Workspace {
                action,
                workspace_id,
                ..
            } => {
                let mut attached_set = self.attached_workspaces.lock();
                if action == "attach"
                    && let Some(ws) = &workspace_id
                {
                    attached_set.insert(ws.clone());
                } else if (action == "detach" || action == "close")
                    && let Some(ws) = &workspace_id
                {
                    attached_set.remove(ws);
                }
                let is_attached = workspace_id
                    .as_ref()
                    .is_some_and(|ws| attached_set.contains(ws));
                let attached_list: Vec<WorkspaceId> = attached_set.iter().cloned().collect();
                drop(attached_set);
                json!({
                    "domain": "workspace",
                    "action": action,
                    "workspaceId": workspace_id,
                    "attached": is_attached,
                    "attachedWorkspaces": attached_list,
                    "activeWorkspace": *self.active_workspace.lock(),
                })
            }
            ClientCommand::Session {
                action,
                workspace_id,
                session_id,
                turn_id,
                ..
            } => json!({
                "domain": "session",
                "action": action,
                "workspaceId": workspace_id,
                "sessionId": session_id,
                "turnId": turn_id,
            }),
            ClientCommand::History {
                action,
                workspace_id,
                session_id,
                ..
            } => json!({
                "domain": "history",
                "action": action,
                "workspaceId": workspace_id,
                "sessionId": session_id,
                "items": [],
            }),
            ClientCommand::Project {
                action,
                workspace_id,
                local_project_id,
                ..
            } => json!({
                "domain": "project",
                "action": action,
                "workspaceId": workspace_id,
                "localProjectId": local_project_id,
            }),
            ClientCommand::Schedule {
                action,
                workspace_id,
                schedule_id,
                ..
            } => json!({
                "domain": "schedule",
                "action": action,
                "workspaceId": workspace_id,
                "scheduleId": schedule_id,
            }),
            ClientCommand::Automation {
                action,
                workspace_id,
                automation_id,
                ..
            } => json!({
                "domain": "automation",
                "action": action,
                "workspaceId": workspace_id,
                "automationId": automation_id,
            }),
            ClientCommand::Machine {
                action,
                workspace_id,
                machine_id,
                ..
            } => json!({
                "domain": "machine",
                "action": action,
                "workspaceId": workspace_id,
                "machineId": machine_id,
            }),
            ClientCommand::E2ee {
                action,
                workspace_id,
                ..
            } => json!({
                "domain": "e2ee",
                "action": action,
                "workspaceId": workspace_id,
            }),
            ClientCommand::Extended {
                namespace,
                action,
                schema_version,
                payload,
            } => json!({
                "domain": "extended",
                "namespace": namespace,
                "action": action,
                "schemaVersion": schema_version,
                "payload": payload,
            }),
        };
        Ok(ClientReply::Json {
            schema_version: 1,
            data,
        })
    }

    async fn subscribe_events(&self) -> PortResult<broadcast::Receiver<ClientEvent>> {
        Ok(self.events_tx.subscribe())
    }

    fn doc_bridge(&self) -> &dyn ExternalDocBridgePort {
        &self.doc_bridge
    }
}

/// Host control-plane port serving `DesktopHost` lifecycle RPCs (`profile/switch`, `daemon/*`).
#[async_trait]
pub trait HostControlPort: Send + Sync {
    async fn switch_profile(&self, params: ProfileSwitchParams) -> PortResult<ProfileSwitchResult>;
    async fn start_daemon(
        &self,
        params: DaemonStartParams,
        epoch: u64,
    ) -> PortResult<DaemonStatusResult>;
    async fn stop_daemon(&self, params: DaemonStopParams) -> PortResult<DaemonStopResult>;
    async fn daemon_status(&self, epoch: u64) -> PortResult<DaemonStatusResult>;
}

/// Default [`HostControlPort`] delegating lifecycle transitions to [`LodyClientPort`].
pub struct DefaultHostControlPort {
    base_data_dir: PathBuf,
    client_port: Arc<dyn LodyClientPort>,
    host_bridge: Option<Arc<dyn ClientHostBridge>>,
    default_network: BackendNetworkPolicy,
    state: Mutex<HostControlState>,
    transition_lock: tokio::sync::Mutex<()>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ActiveAccountKey {
    Local,
    Known(String),
}

struct HostControlState {
    profile: Option<ServerProfile>,
    running: bool,
    read_only_offline: bool,
    active_server_id: String,
    active_workspace_id: Option<WorkspaceId>,
    active_account_key: Option<ActiveAccountKey>,
}

impl DefaultHostControlPort {
    /// Creates a host control port rooted at `base_data_dir` driving `client_port`.
    pub fn new(base_data_dir: PathBuf, client_port: Arc<dyn LodyClientPort>) -> Self {
        Self {
            base_data_dir,
            client_port,
            host_bridge: None,
            default_network: BackendNetworkPolicy::default(),
            state: Mutex::new(HostControlState {
                profile: None,
                running: false,
                read_only_offline: false,
                active_server_id: OFFICIAL_CLOUD_SERVER_ID.to_string(),
                active_workspace_id: None,
                active_account_key: None,
            }),
            transition_lock: tokio::sync::Mutex::new(()),
        }
    }

    pub(crate) fn with_profile(mut self, profile: Option<ServerProfile>) -> Self {
        if let Some(profile) = profile {
            let state = self.state.get_mut();
            state.active_server_id = profile.server_id.as_str().to_owned();
            state.profile = Some(profile);
        }
        self
    }

    pub(crate) fn with_host_bridge(
        mut self,
        host_bridge: Option<Arc<dyn ClientHostBridge>>,
    ) -> Self {
        self.host_bridge = host_bridge;
        self
    }

    pub(crate) fn with_network_policy(mut self, network: BackendNetworkPolicy) -> Self {
        self.default_network = network;
        self
    }

    async fn resolve_account_key(&self, profile: &ServerProfile) -> Option<ActiveAccountKey> {
        if !profile.supports(lody_ports::PlatformCapability::CloudSync) {
            return Some(ActiveAccountKey::Local);
        }
        let Some(bridge) = &self.host_bridge else {
            return Some(ActiveAccountKey::Local);
        };
        let target_origin = profile.auth_target_origin();
        match bridge
            .current_account_identity(&profile.server_id, target_origin.as_deref())
            .await
        {
            Ok(Some(id)) if !id.trim().is_empty() => Some(ActiveAccountKey::Known(id)),
            Ok(_) | Err(_) => None,
        }
    }

    fn build_profile(&self, params: &ProfileSwitchParams) -> PortResult<ServerProfile> {
        if let (Some(origin), Some(raw_json)) = (&params.server_origin, &params.discovery_json) {
            return ServerProfile::from_discovery_json(
                origin,
                raw_json,
                self.default_network.clone(),
            );
        }
        let server_id = ServerId::new(&params.server_id)?;
        let origin = params.server_origin.clone().unwrap_or_else(|| {
            if server_id.is_official_cloud() {
                "https://api.lody.ai".to_string()
            } else {
                format!("https://{}.example", server_id.as_str())
            }
        });
        let discovery = WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: server_id.as_str().to_string(),
            control_api_url: format!("{}/api", origin.trim_end_matches('/')),
            auth_issuer_url: origin.trim_end_matches('/').to_string(),
            site_origin: None,
            auth_methods: vec![],
            streams_sync_url: None,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities: BackendCapabilities::local_only(),
        };
        Ok(ServerProfile {
            server_id,
            server_origin: origin,
            discovery,
            network: self.default_network.clone(),
        })
    }
}

#[async_trait]
impl HostControlPort for DefaultHostControlPort {
    async fn switch_profile(&self, params: ProfileSwitchParams) -> PortResult<ProfileSwitchResult> {
        let _guard = self.transition_lock.lock().await;
        let profile = self.build_profile(&params)?;
        let scoped_dir = profile.scoped_data_dir(&self.base_data_dir);
        let server_id_str = profile.server_id.as_str().to_string();
        let initial_ws = params.initial_workspace_id.clone();
        let current_account_key = self.resolve_account_key(&profile).await;

        self.client_port
            .start(ClientStartConfig {
                server_profile: profile.clone(),
                base_data_dir: self.base_data_dir.clone(),
                initial_workspace_id: initial_ws.clone(),
                read_only_offline: params.read_only_offline,
            })
            .await?;

        {
            let mut guard = self.state.lock();
            guard.running = true;
            guard.read_only_offline = params.read_only_offline;
            guard.active_server_id = server_id_str.clone();
            guard.profile = Some(profile);
            guard.active_workspace_id = initial_ws.clone();
            guard.active_account_key = current_account_key;
        }

        Ok(ProfileSwitchResult {
            server_id: server_id_str,
            scoped_data_dir: scoped_dir.to_string_lossy().into_owned(),
            active_workspace_id: initial_ws,
        })
    }

    async fn start_daemon(
        &self,
        params: DaemonStartParams,
        epoch: u64,
    ) -> PortResult<DaemonStatusResult> {
        let _guard = self.transition_lock.lock().await;
        let profile = {
            let guard = self.state.lock();
            match guard.profile.clone() {
                Some(profile) => profile,
                None => self.build_profile(&ProfileSwitchParams {
                    server_id: OFFICIAL_CLOUD_SERVER_ID.to_string(),
                    server_origin: None,
                    discovery_json: None,
                    initial_workspace_id: params.workspace_id.clone(),
                    read_only_offline: params.read_only_offline,
                })?,
            }
        };
        let current_account_key = if !profile.supports(lody_ports::PlatformCapability::CloudSync) {
            Some(ActiveAccountKey::Local)
        } else if let Some(raw_account_id) = params.account_id.as_deref() {
            let trimmed = raw_account_id.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(ActiveAccountKey::Known(format!("user:{trimmed}")))
            }
        } else {
            self.resolve_account_key(&profile).await
        };
        let already_running_same_config = {
            let guard = self.state.lock();
            let same_account = matches!(
                (&guard.active_account_key, &current_account_key),
                (Some(prev), Some(curr)) if prev == curr
            );
            guard.running
                && same_account
                && guard.profile.as_ref() == Some(&profile)
                && guard.read_only_offline == params.read_only_offline
                && (params.workspace_id.is_none()
                    || guard.active_workspace_id == params.workspace_id)
        };
        // Keep `daemon/start` idempotent when `lody-client` is already running with the same
        // profile, account, and mode so same-account agent toggles never tear down open doc
        // subscriptions via `doc_bridge.close_all()`.
        if !already_running_same_config {
            self.client_port
                .start(ClientStartConfig {
                    server_profile: profile.clone(),
                    base_data_dir: self.base_data_dir.clone(),
                    initial_workspace_id: params.workspace_id.clone(),
                    read_only_offline: params.read_only_offline,
                })
                .await?;
        }

        let (active_server_id, active_workspace_id) = {
            let mut guard = self.state.lock();
            guard.running = true;
            guard.read_only_offline = params.read_only_offline;
            guard.active_account_key = current_account_key;
            if guard.profile.is_none() {
                guard.profile = Some(profile);
            }
            if !already_running_same_config || params.workspace_id.is_some() {
                guard.active_workspace_id = params.workspace_id.clone();
            }
            (
                guard.active_server_id.clone(),
                guard.active_workspace_id.clone(),
            )
        };

        Ok(DaemonStatusResult {
            running: true,
            state: "running".to_string(),
            connection_epoch: epoch,
            active_server_id: Some(active_server_id),
            active_workspace_id,
            pid: Some(std::process::id()),
            active_agent_turns: 0,
            server_version: crate::APP_SERVER_VERSION.to_string(),
            protocol_version: lody_app_protocol::APP_PROTOCOL_VERSION,
        })
    }

    async fn stop_daemon(&self, _params: DaemonStopParams) -> PortResult<DaemonStopResult> {
        let _guard = self.transition_lock.lock().await;
        self.client_port.stop().await?;
        {
            let mut guard = self.state.lock();
            guard.running = false;
            guard.active_workspace_id = None;
            guard.active_account_key = None;
        }
        Ok(DaemonStopResult {
            stopped: true,
            message: Some("stopped".to_string()),
        })
    }

    async fn daemon_status(&self, epoch: u64) -> PortResult<DaemonStatusResult> {
        let guard = self.state.lock();
        Ok(DaemonStatusResult {
            running: guard.running,
            state: if guard.running {
                "running".to_string()
            } else {
                "stopped".to_string()
            },
            connection_epoch: epoch,
            active_server_id: Some(guard.active_server_id.clone()),
            active_workspace_id: guard.active_workspace_id.clone(),
            pid: Some(std::process::id()),
            active_agent_turns: 0,
            server_version: crate::APP_SERVER_VERSION.to_string(),
            protocol_version: lody_app_protocol::APP_PROTOCOL_VERSION,
        })
    }
}

/// Agent-runner execution port injected by `lody-daemon` / `lody-entry` once wired.
#[async_trait]
pub trait AgentRunnerPort: Send + Sync {
    async fn machine_rpc(
        &self,
        params: MachineRpcParams,
        scope: Option<&RunnerInvocationScope>,
    ) -> PortResult<MachineRpcResult>;
    async fn mcp_list_tools(&self, params: McpListToolsParams) -> PortResult<McpListToolsResult>;
    async fn mcp_call_tool(&self, params: McpCallToolParams) -> PortResult<McpCallToolResult>;
    async fn session_call_tool(
        &self,
        params: SessionCallToolParams,
        scope: Option<&RunnerInvocationScope>,
    ) -> PortResult<SessionCallToolResult>;
    async fn file_resolve_local(
        &self,
        params: FileResolveLocalParams,
    ) -> PortResult<FileResolveLocalResult>;
    async fn preview_endpoint_report(
        &self,
        params: PreviewEndpointReportParams,
    ) -> PortResult<PreviewEndpointReportResult>;
    async fn preview_endpoint_status(
        &self,
        params: PreviewEndpointStatusParams,
    ) -> PortResult<PreviewEndpointStatusResult>;
    async fn preview_endpoint_revoke(
        &self,
        params: PreviewEndpointRevokeParams,
    ) -> PortResult<PreviewEndpointRevokeResult>;
    #[cfg(test)]
    async fn resolve_active_runner_user_id_for_test(&self) -> PortResult<lody_ports::UserId> {
        Err(PortError::capability_unavailable(
            "resolve_active_runner_user_id_for_test",
        ))
    }
}

/// Default [`AgentRunnerPort`] stub validating loopback preview hosts, path traversal,
/// and deterministic responses for tests and standalone mode.
pub struct StubAgentRunnerPort {
    workspace_root: PathBuf,
    preview_endpoints: Mutex<HashMap<(String, String), Vec<PreviewEndpointInfo>>>,
    next_endpoint_id: AtomicU64,
}

impl StubAgentRunnerPort {
    /// Creates a stub agent-runner port rooted at `workspace_root` for `file/resolve-local`.
    pub fn new(workspace_root: PathBuf) -> Self {
        Self {
            workspace_root,
            preview_endpoints: Mutex::new(HashMap::new()),
            next_endpoint_id: AtomicU64::new(1),
        }
    }
}

pub(crate) fn is_loopback_host(host: &str) -> bool {
    let lower = host.trim().to_ascii_lowercase();
    if lower == "localhost" {
        return true;
    }
    let stripped = lower
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(&lower);
    stripped
        .parse::<IpAddr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
}

#[async_trait]
impl AgentRunnerPort for StubAgentRunnerPort {
    async fn machine_rpc(
        &self,
        params: MachineRpcParams,
        scope: Option<&RunnerInvocationScope>,
    ) -> PortResult<MachineRpcResult> {
        let Some(scope) = scope else {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "AgentRunner machine/rpc requires a bound invocation_token scope",
            ));
        };
        if params.workspace_id.as_deref() != Some(scope.workspace_id.as_str())
            || params.session_id.as_deref() != Some(scope.session_id.as_str())
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "AgentRunner machine/rpc scope mismatch",
            ));
        }
        Ok(MachineRpcResult {
            ok: true,
            data: json!({
                "method": params.method,
                "machineId": params.machine_id,
                "workspaceId": params.workspace_id,
                "sessionId": params.session_id,
                "params": params.params,
            }),
        })
    }

    async fn mcp_list_tools(&self, _params: McpListToolsParams) -> PortResult<McpListToolsResult> {
        Ok(McpListToolsResult {
            tools: vec![
                McpToolDescriptor {
                    name: "lody_today".to_string(),
                    description: "Read or search workspace Today notes".to_string(),
                    input_schema: json!({ "type": "object" }),
                },
                McpToolDescriptor {
                    name: "lody_catalog".to_string(),
                    description: "Inspect workspace catalog entries".to_string(),
                    input_schema: json!({ "type": "object" }),
                },
            ],
        })
    }

    async fn mcp_call_tool(&self, params: McpCallToolParams) -> PortResult<McpCallToolResult> {
        Ok(McpCallToolResult {
            is_error: false,
            content: json!({
                "toolName": params.tool_name,
                "workspaceId": params.workspace_id,
                "sessionId": params.session_id,
                "arguments": params.arguments,
            }),
        })
    }

    async fn session_call_tool(
        &self,
        params: SessionCallToolParams,
        scope: Option<&RunnerInvocationScope>,
    ) -> PortResult<SessionCallToolResult> {
        let Some(scope) = scope else {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "AgentRunner session/call-tool requires a bound invocation_token scope",
            ));
        };
        if params.workspace_id != scope.workspace_id || params.session_id != scope.session_id {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "AgentRunner session/call-tool scope mismatch",
            ));
        }
        if let (Some(bound_turn), Some(req_turn)) = (&scope.turn_id, &params.turn_id)
            && req_turn != bound_turn
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "AgentRunner session/call-tool turn mismatch",
            ));
        }
        Ok(SessionCallToolResult {
            ok: true,
            output: json!({
                "workspaceId": params.workspace_id,
                "sessionId": params.session_id,
                "turnId": params.turn_id,
                "toolName": params.tool_name,
                "arguments": params.arguments,
            }),
        })
    }

    async fn file_resolve_local(
        &self,
        params: FileResolveLocalParams,
    ) -> PortResult<FileResolveLocalResult> {
        let rel = Path::new(&params.path);
        if rel.is_absolute()
            || rel
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "file/resolve-local rejects absolute paths and parent traversal",
            ));
        }
        let candidate = self.workspace_root.join(rel);
        let meta = std::fs::metadata(&candidate).ok();
        Ok(FileResolveLocalResult {
            resolved_path: candidate.to_string_lossy().into_owned(),
            exists: meta.as_ref().is_some_and(std::fs::Metadata::is_file),
            size_bytes: meta.as_ref().map(std::fs::Metadata::len),
            mime_type: None,
        })
    }

    async fn preview_endpoint_report(
        &self,
        params: PreviewEndpointReportParams,
    ) -> PortResult<PreviewEndpointReportResult> {
        if params.protocol != "http" && params.protocol != "https" {
            return Ok(PreviewEndpointReportResult {
                accepted: false,
                endpoint_id: None,
                preview_url: None,
                reason: Some("invalid_protocol".to_string()),
            });
        }
        if params.host.trim().is_empty() || !is_loopback_host(&params.host) {
            return Ok(PreviewEndpointReportResult {
                accepted: false,
                endpoint_id: None,
                preview_url: None,
                reason: Some("host_not_loopback".to_string()),
            });
        }
        if params.port == 0 {
            return Ok(PreviewEndpointReportResult {
                accepted: false,
                endpoint_id: None,
                preview_url: None,
                reason: Some("invalid_port".to_string()),
            });
        }
        let seq = self.next_endpoint_id.fetch_add(1, Ordering::SeqCst);
        let endpoint_id = format!("prev-{seq}");
        let path_suffix = params.path.clone().unwrap_or_else(|| "/".to_string());
        let preview_url = format!(
            "{}://{}:{}{}",
            params.protocol, params.host, params.port, path_suffix
        );
        let info = PreviewEndpointInfo {
            endpoint_id: endpoint_id.clone(),
            protocol: params.protocol,
            host: params.host,
            port: params.port,
            path: params.path,
        };
        self.preview_endpoints
            .lock()
            .entry((params.workspace_id, params.session_id))
            .or_default()
            .push(info);
        Ok(PreviewEndpointReportResult {
            accepted: true,
            endpoint_id: Some(endpoint_id),
            preview_url: Some(preview_url),
            reason: None,
        })
    }

    async fn preview_endpoint_status(
        &self,
        params: PreviewEndpointStatusParams,
    ) -> PortResult<PreviewEndpointStatusResult> {
        let guard = self.preview_endpoints.lock();
        let endpoints = guard
            .get(&(params.workspace_id, params.session_id))
            .cloned()
            .unwrap_or_default();
        Ok(PreviewEndpointStatusResult {
            active: !endpoints.is_empty(),
            endpoints,
        })
    }

    async fn preview_endpoint_revoke(
        &self,
        params: PreviewEndpointRevokeParams,
    ) -> PortResult<PreviewEndpointRevokeResult> {
        let mut guard = self.preview_endpoints.lock();
        let key = (params.workspace_id, params.session_id);
        let revoked = match params.endpoint_id {
            Some(target_id) => {
                if let Some(list) = guard.get_mut(&key) {
                    let before = list.len();
                    list.retain(|e| e.endpoint_id != target_id);
                    list.len() < before
                } else {
                    false
                }
            }
            None => guard.remove(&key).is_some(),
        };
        Ok(PreviewEndpointRevokeResult { revoked })
    }
}

/// Assembled backend ports injected into `lody-app-server` transport/router layers.
///
/// T10/T11 replaces the stub implementations with live `lody-daemon` and `lody-client`
/// instances without modifying any transport, handshake, or role-isolation code.
pub struct AppServerPorts {
    pub client_port: Arc<dyn LodyClientPort>,
    pub host_control: Arc<dyn HostControlPort>,
    pub agent_port: Arc<dyn AgentRunnerPort>,
    pub clock: Arc<dyn ClockPort>,
    pub ids: Arc<dyn IdGeneratorPort>,
}

/// Converts a protocol [`ClientCommandDto`] to `lody_client::ClientCommand`.
pub fn to_lody_client_command(dto: ClientCommandDto) -> ClientCommand {
    match dto {
        ClientCommandDto::Auth { action, payload } => ClientCommand::Auth { action, payload },
        ClientCommandDto::Workspace {
            action,
            workspace_id,
            payload,
        } => ClientCommand::Workspace {
            action,
            workspace_id,
            payload,
        },
        ClientCommandDto::Session {
            action,
            workspace_id,
            session_id,
            turn_id,
            payload,
        } => ClientCommand::Session {
            action,
            workspace_id,
            session_id,
            turn_id,
            payload,
        },
        ClientCommandDto::History {
            action,
            workspace_id,
            session_id,
            payload,
        } => ClientCommand::History {
            action,
            workspace_id,
            session_id,
            payload,
        },
        ClientCommandDto::Project {
            action,
            workspace_id,
            local_project_id,
            payload,
        } => ClientCommand::Project {
            action,
            workspace_id,
            local_project_id,
            payload,
        },
        ClientCommandDto::Schedule {
            action,
            workspace_id,
            schedule_id,
            payload,
        } => ClientCommand::Schedule {
            action,
            workspace_id,
            schedule_id,
            payload,
        },
        ClientCommandDto::Automation {
            action,
            workspace_id,
            automation_id,
            payload,
        } => ClientCommand::Automation {
            action,
            workspace_id,
            automation_id,
            payload,
        },
        ClientCommandDto::Machine {
            action,
            workspace_id,
            machine_id,
            payload,
        } => ClientCommand::Machine {
            action,
            workspace_id,
            machine_id,
            payload,
        },
        ClientCommandDto::E2ee {
            action,
            workspace_id,
            payload,
        } => ClientCommand::E2ee {
            action,
            workspace_id,
            payload,
        },
        ClientCommandDto::Extended {
            namespace,
            action,
            schema_version,
            payload,
        } => ClientCommand::Extended {
            namespace,
            action,
            schema_version,
            payload,
        },
    }
}

/// Converts a `lody_client::ClientReply` to a protocol [`ClientReplyDto`].
pub fn from_lody_client_reply(reply: ClientReply) -> ClientReplyDto {
    match reply {
        ClientReply::Accepted => ClientReplyDto::Accepted,
        ClientReply::Json {
            schema_version,
            data,
        } => ClientReplyDto::Json {
            schema_version,
            data,
        },
    }
}

/// Converts a `lody_client::ClientEvent` to a protocol [`ClientEventDto`], returning
/// `None` for mobile-only `ClientEventKind::Runtime` envelopes.
pub fn from_lody_client_event(event: ClientEvent) -> Option<ClientEventDto> {
    let kind = match event.kind {
        ClientEventKind::Catalog(c) => ClientEventKindDto::Catalog(match c {
            CatalogEvent::WorkspaceAttached {
                workspace_id,
                security_mode,
            } => CatalogEventDto::WorkspaceAttached {
                workspace_id,
                security_mode,
            },
            CatalogEvent::WorkspaceDetached { workspace_id } => {
                CatalogEventDto::WorkspaceDetached { workspace_id }
            }
            CatalogEvent::SessionListUpdated { workspace_id } => {
                CatalogEventDto::SessionListUpdated { workspace_id }
            }
        }),
        ClientEventKind::Session(s) => ClientEventKindDto::Session(match s {
            SessionEvent::ActivityChanged {
                workspace_id,
                session_id,
                state,
            } => SessionEventDto::ActivityChanged {
                workspace_id,
                session_id,
                state,
            },
            SessionEvent::HistoryAppended {
                workspace_id,
                session_id,
                revision,
            } => SessionEventDto::HistoryAppended {
                workspace_id,
                session_id,
                revision,
            },
        }),
        ClientEventKind::E2ee(e) => ClientEventKindDto::E2ee(match e {
            E2eeState::Locked { workspace_id } => E2eeStateDto::Locked { workspace_id },
            E2eeState::Unlocked {
                workspace_id,
                genesis_hash,
            } => E2eeStateDto::Unlocked {
                workspace_id,
                genesis_hash,
            },
            E2eeState::PinRejected {
                workspace_id,
                reason,
            } => E2eeStateDto::PinRejected {
                workspace_id,
                reason,
            },
        }),
        ClientEventKind::Status(st) => ClientEventKindDto::Status(match st {
            ClientStatus::Stopped => ClientStatusDto::Stopped,
            ClientStatus::Starting => ClientStatusDto::Starting,
            ClientStatus::Ready { active_workspace } => ClientStatusDto::Ready { active_workspace },
            ClientStatus::Degraded { reason } => ClientStatusDto::Degraded { reason },
        }),
        ClientEventKind::Runtime { .. } => return None,
    };

    Some(ClientEventDto {
        seq: event.seq,
        timestamp_ms: event.timestamp_ms,
        kind,
    })
}
