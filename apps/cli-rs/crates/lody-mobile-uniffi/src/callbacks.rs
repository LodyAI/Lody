//! Host-implemented UniFFI callback interfaces (`#[uniffi::export(callback_interface)]`)
//! and their adapters into `lody-client` host ports.

use crate::types::{
    MobileClientError, MobileClientEvent, MobileClientEventV2, MobileExternalDocUpdate,
    MobilePasskeyAssertionOutcome, MobilePasskeyRegistrationOutcome,
};
use async_trait::async_trait;
use lody_client::{
    ClientHostBridge, HostBridgeKekAdapter, KekCustodyPort, PasskeyAssertionOutcome,
    PasskeyAssertionPort, PasskeyRegistrationOutcome,
};
use lody_client::{RemoteMachineRpcPort, streams_remote_rpc::RpcStreamsHttp};
use lody_core::ServerId;
use lody_ports::{PortError, PortErrorKind, PortResult};
use loro_e2ee::{KekCustody, KekError, WrappedKekBlob};
use serde_json::Value;
use std::sync::Arc;
use std::sync::OnceLock;
use zeroize::Zeroizing;

/// Host authentication token callback implemented by iOS / Android shells.
#[uniffi::export(callback_interface)]
pub trait MobileAuthBridge: Send + Sync {
    /// Returns the active bearer/session token for `server_id`, if authenticated.
    fn current_auth_token(&self, server_id: String) -> Result<Option<String>, MobileClientError>;
}

/// Host Keychain / Keystore KEK custody callback implemented by iOS / Android shells.
#[uniffi::export(callback_interface)]
pub trait MobileKekCustodyBridge: Send + Sync {
    /// Wraps `plaintext_kek` under the platform custody key scoped by `(namespace, key_id)`.
    fn wrap_kek(
        &self,
        namespace: String,
        key_id: String,
        plaintext_kek: Vec<u8>,
    ) -> Result<Vec<u8>, MobileClientError>;

    /// Unwraps `wrapped_kek` using the platform custody key scoped by `(namespace, key_id)`.
    fn unwrap_kek(
        &self,
        namespace: String,
        key_id: String,
        wrapped_kek: Vec<u8>,
    ) -> Result<Vec<u8>, MobileClientError>;

    /// Deletes the custody key and marker scoped by `(namespace, key_id)`.
    fn delete_kek(&self, namespace: String, key_id: String) -> Result<(), MobileClientError>;
}

/// Optional host WebAuthn / Passkey assertion callback implemented by iOS / Android shells.
#[uniffi::export(callback_interface)]
pub trait MobilePasskeyBridge: Send + Sync {
    /// Registers a new passkey credential on the host platform.
    fn create_credential(
        &self,
        challenge: Vec<u8>,
        rp_id: String,
        user_id: String,
    ) -> Result<Vec<u8>, MobileClientError>;

    /// Requests a passkey assertion signature for the given challenge.
    fn get_assertion(
        &self,
        challenge: Vec<u8>,
        rp_id: String,
        allow_credential_ids: Vec<Vec<u8>>,
    ) -> Result<Vec<u8>, MobileClientError>;
}

/// Host WebAuthn / Passkey callback V2 returning raw credential IDs, explicit
/// `user_verified`, `prf_enabled`, and validated 32-byte PRF output (never hashing signatures).
#[uniffi::export(callback_interface)]
pub trait MobilePasskeyBridgeV2: Send + Sync {
    /// Registers a new passkey credential and evaluates PRF on the host platform.
    fn create_credential_v2(
        &self,
        challenge: Vec<u8>,
        rp_id: String,
        user_id: String,
    ) -> Result<MobilePasskeyRegistrationOutcome, MobileClientError>;

    /// Requests a passkey assertion and evaluates PRF on the host platform.
    fn get_assertion_v2(
        &self,
        challenge: Vec<u8>,
        rp_id: String,
        allow_credential_ids: Vec<Vec<u8>>,
    ) -> Result<MobilePasskeyAssertionOutcome, MobileClientError>;
}

/// Host listener receiving ordered client events and raw-byte external doc updates.
#[uniffi::export(callback_interface)]
pub trait MobileEventListener: Send + Sync {
    /// Receives an ordered core client event (`seq` strictly monotonic per client lifecycle).
    fn on_client_event(&self, event: MobileClientEvent);

    /// Receives raw CRDT update bytes for an active Today external document handle.
    fn on_external_doc_update(&self, update: MobileExternalDocUpdate);
}

/// Typed V2 host listener emitting [`MobileClientEventV2`] including [`crate::MobileE2eeStateV2`].
#[uniffi::export(callback_interface)]
pub trait MobileEventListenerV2: Send + Sync {
    /// Receives an ordered V2 core client event (`seq` strictly monotonic per client lifecycle).
    fn on_client_event_v2(&self, event: MobileClientEventV2);

    /// Receives raw CRDT update bytes for an active Today external document handle.
    fn on_external_doc_update(&self, update: MobileExternalDocUpdate);
}

fn decode_optional_prf(
    prf_enabled: bool,
    prf_output: Option<Vec<u8>>,
) -> PortResult<Option<[u8; 32]>> {
    match prf_output {
        Some(bytes) => {
            if !prf_enabled {
                return Err(PortError::new(
                    lody_ports::PortErrorKind::Forbidden,
                    "passkey host returned prf_output with prf_enabled = false",
                ));
            }
            let fixed: [u8; 32] = bytes.try_into().map_err(|v: Vec<u8>| {
                PortError::new(
                    lody_ports::PortErrorKind::InvalidInput,
                    format!("passkey prf_output must be 32 bytes, got {}", v.len()),
                )
            })?;
            Ok(Some(fixed))
        }
        None => Ok(None),
    }
}

/// Internal adapter exposing [`MobilePasskeyBridge`] / [`MobilePasskeyBridgeV2`] through [`PasskeyAssertionPort`].
struct PasskeyBridgeAdapter {
    v1: Option<Arc<dyn MobilePasskeyBridge>>,
    v2: Option<Arc<dyn MobilePasskeyBridgeV2>>,
}

#[async_trait]
impl PasskeyAssertionPort for PasskeyBridgeAdapter {
    async fn create_credential(
        &self,
        challenge: &[u8],
        rp_id: &str,
        user_id: &str,
    ) -> PortResult<Vec<u8>> {
        if let Some(ref v2) = self.v2 {
            let out = v2
                .create_credential_v2(challenge.to_vec(), rp_id.to_string(), user_id.to_string())
                .map_err(PortError::from)?;
            return Ok(out.credential_id);
        }
        if let Some(ref v1) = self.v1 {
            return v1
                .create_credential(challenge.to_vec(), rp_id.to_string(), user_id.to_string())
                .map_err(Into::into);
        }
        Err(PortError::capability_unavailable("passkey"))
    }

    async fn get_assertion(
        &self,
        challenge: &[u8],
        rp_id: &str,
        allow_credential_ids: &[Vec<u8>],
    ) -> PortResult<Vec<u8>> {
        if let Some(ref v2) = self.v2 {
            let out = v2
                .get_assertion_v2(
                    challenge.to_vec(),
                    rp_id.to_string(),
                    allow_credential_ids.to_vec(),
                )
                .map_err(PortError::from)?;
            return Ok(out.credential_id);
        }
        if let Some(ref v1) = self.v1 {
            return v1
                .get_assertion(
                    challenge.to_vec(),
                    rp_id.to_string(),
                    allow_credential_ids.to_vec(),
                )
                .map_err(Into::into);
        }
        Err(PortError::capability_unavailable("passkey"))
    }

    async fn create_credential_typed(
        &self,
        challenge: &[u8],
        rp_id: &str,
        user_id: &str,
    ) -> PortResult<PasskeyRegistrationOutcome> {
        let Some(ref v2) = self.v2 else {
            // V1 callbacks only return raw opaque bytes without verified UV/PRF semantics; fail closed.
            return Err(PortError::capability_unavailable("typed_passkey_prf"));
        };
        let out = v2
            .create_credential_v2(challenge.to_vec(), rp_id.to_string(), user_id.to_string())
            .map_err(PortError::from)?;
        let prf_output = decode_optional_prf(out.prf_enabled, out.prf_output)?;
        Ok(PasskeyRegistrationOutcome {
            credential_id: out.credential_id,
            user_verified: out.user_verified,
            prf_enabled: out.prf_enabled,
            prf_output,
            attestation_object: out.attestation_object,
            client_data_json: out.client_data_json,
        })
    }

    async fn get_assertion_typed(
        &self,
        challenge: &[u8],
        rp_id: &str,
        allow_credential_ids: &[Vec<u8>],
    ) -> PortResult<PasskeyAssertionOutcome> {
        let Some(ref v2) = self.v2 else {
            return Err(PortError::capability_unavailable("typed_passkey_prf"));
        };
        let out = v2
            .get_assertion_v2(
                challenge.to_vec(),
                rp_id.to_string(),
                allow_credential_ids.to_vec(),
            )
            .map_err(PortError::from)?;
        let prf_output = decode_optional_prf(out.prf_enabled, out.prf_output)?;
        Ok(PasskeyAssertionOutcome {
            credential_id: out.credential_id,
            user_verified: out.user_verified,
            prf_enabled: out.prf_enabled,
            prf_output,
            authenticator_data: out.authenticator_data,
            client_data_json: out.client_data_json,
            signature: out.signature,
        })
    }
}

/// Internal adapter exposing [`MobileKekCustodyBridge`] through [`KekCustodyPort`]
/// without ever logging or retaining raw KEK material in plaintext.
pub(crate) struct MobileKekCustodyAdapter {
    inner: Arc<dyn MobileKekCustodyBridge>,
}

impl MobileKekCustodyAdapter {
    pub(crate) fn new(inner: Arc<dyn MobileKekCustodyBridge>) -> Self {
        Self { inner }
    }
}

#[async_trait]
impl KekCustodyPort for MobileKekCustodyAdapter {
    async fn load_kek(&self, _namespace: &str, _key_id: &str) -> PortResult<Option<Vec<u8>>> {
        Err(PortError::capability_unavailable("mobile_raw_kek_storage"))
    }

    async fn store_kek(
        &self,
        _namespace: &str,
        _key_id: &str,
        _wrapped_kek: &[u8],
    ) -> PortResult<()> {
        Err(PortError::capability_unavailable("mobile_raw_kek_storage"))
    }

    async fn delete_kek(&self, namespace: &str, key_id: &str) -> PortResult<()> {
        self.inner
            .delete_kek(namespace.to_string(), key_id.to_string())
            .map_err(Into::into)
    }

    async fn wrap_kek(
        &self,
        namespace: &str,
        key_id: &str,
        plaintext_kek: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        let mut owned = Zeroizing::new(plaintext_kek.to_vec());
        let wrapped = self
            .inner
            .wrap_kek(
                namespace.to_string(),
                key_id.to_string(),
                std::mem::take(&mut *owned),
            )
            .map_err(PortError::from)?;
        Ok(Some(wrapped))
    }

    async fn unwrap_kek(
        &self,
        namespace: &str,
        key_id: &str,
        wrapped_kek: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        let unwrapped = self
            .inner
            .unwrap_kek(
                namespace.to_string(),
                key_id.to_string(),
                wrapped_kek.to_vec(),
            )
            .map_err(PortError::from)?;
        Ok(Some(unwrapped))
    }
}

struct SingleKekHostBridge {
    adapter: MobileKekCustodyAdapter,
}

#[async_trait]
impl ClientHostBridge for SingleKekHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(None)
    }

    fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
        Some(&self.adapter)
    }
}

/// Public [`loro_e2ee::KekCustody`] adapter backed directly by [`MobileKekCustodyBridge`],
/// binding `aad` (`CustodyScope` + `device_id`) via [`HostBridgeKekAdapter`].
pub struct MobileLoroKekCustody {
    inner: HostBridgeKekAdapter,
}

impl MobileLoroKekCustody {
    /// Wraps `bridge` scoped to `namespace` as a [`loro_e2ee::KekCustody`] provider.
    pub fn new(
        bridge: Arc<dyn MobileKekCustodyBridge>,
        namespace: impl Into<String>,
        provider_id: impl Into<String>,
    ) -> Self {
        let host = Arc::new(SingleKekHostBridge {
            adapter: MobileKekCustodyAdapter::new(bridge),
        });
        Self {
            inner: HostBridgeKekAdapter::new(host, namespace, provider_id),
        }
    }
}

#[async_trait]
impl KekCustody for MobileLoroKekCustody {
    fn provider_id(&self) -> &str {
        self.inner.provider_id()
    }

    async fn wrap_kek(
        &self,
        key_id: &str,
        aad: &[u8],
        plaintext_dek: &[u8; 32],
    ) -> Result<WrappedKekBlob, KekError> {
        self.inner.wrap_kek(key_id, aad, plaintext_dek).await
    }

    async fn unwrap_kek(
        &self,
        key_id: &str,
        aad: &[u8],
        blob: &WrappedKekBlob,
    ) -> Result<Zeroizing<[u8; 32]>, KekError> {
        self.inner.unwrap_kek(key_id, aad, blob).await
    }

    async fn delete_kek(&self, key_id: &str) -> Result<(), KekError> {
        self.inner.delete_kek(key_id).await
    }
}

/// Rust composition adapter implementing [`ClientHostBridge`] over UniFFI callback interfaces.
pub struct MobileHostBridgeAdapter {
    remote_rpc: OnceLock<Arc<dyn RemoteMachineRpcPort>>,
    auth_bridge: Arc<dyn MobileAuthBridge>,
    kek_adapter: Option<MobileKekCustodyAdapter>,
    passkey_adapter: Option<PasskeyBridgeAdapter>,
}

impl MobileHostBridgeAdapter {
    /// Create the host before constructing the engine that depends on it.
    pub fn new(
        auth_bridge: Arc<dyn MobileAuthBridge>,
        kek_bridge: Option<Arc<dyn MobileKekCustodyBridge>>,
        passkey_v1: Option<Arc<dyn MobilePasskeyBridge>>,
        passkey_v2: Option<Arc<dyn MobilePasskeyBridgeV2>>,
    ) -> Self {
        let passkey_adapter = if passkey_v1.is_some() || passkey_v2.is_some() {
            Some(PasskeyBridgeAdapter {
                v1: passkey_v1,
                v2: passkey_v2,
            })
        } else {
            None
        };
        Self {
            remote_rpc: OnceLock::new(),
            auth_bridge,
            kek_adapter: kek_bridge.map(MobileKekCustodyAdapter::new),
            passkey_adapter,
        }
    }

    /// Attach after building the engine. A second installation would cross host lifetimes.
    pub fn attach_remote_rpc(&self, rpc: Arc<dyn RemoteMachineRpcPort>) -> PortResult<()> {
        self.remote_rpc
            .set(rpc)
            .map_err(|_| PortError::new(PortErrorKind::Conflict, "remote_rpc_already_attached"))
    }

    /// Builder for hosts that already have a transport.
    pub fn with_remote_rpc(self, rpc: Arc<dyn RemoteMachineRpcPort>) -> PortResult<Self> {
        self.attach_remote_rpc(rpc)?;
        Ok(self)
    }
}

#[async_trait]
impl ClientHostBridge for MobileHostBridgeAdapter {
    fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
        self.remote_rpc.get().map(AsRef::as_ref)
    }

    async fn current_auth_token(&self, server_id: &ServerId) -> PortResult<Option<String>> {
        self.auth_bridge
            .current_auth_token(server_id.as_str().to_string())
            .map_err(Into::into)
    }

    fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
        self.kek_adapter
            .as_ref()
            .map(|adapter| adapter as &dyn KekCustodyPort)
    }

    fn passkey(&self) -> Option<&dyn PasskeyAssertionPort> {
        self.passkey_adapter
            .as_ref()
            .map(|adapter| adapter as &dyn PasskeyAssertionPort)
    }
}

/// Rustls transport for JSON Streams. Never follow redirects carrying RPC bodies.
pub struct MobileRpcHttp(reqwest::Client);

fn http_failure(_: reqwest::Error) -> PortError {
    PortError::new(PortErrorKind::Unavailable, "rpc_stream_transport_failed")
}

impl MobileRpcHttp {
    /// Build once per mobile host, including the self-host CA and explicit proxy.
    pub fn new(network: &lody_core::BackendNetworkPolicy) -> PortResult<Self> {
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(std::time::Duration::from_millis(
                network
                    .connect_timeout_ms
                    .unwrap_or(10_000)
                    .clamp(500, 60_000),
            ));
        if let Some(path) = &network.custom_ca_bundle_path {
            let pem = std::fs::read(path)
                .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "rpc_ca_unavailable"))?;
            let certs = reqwest::Certificate::from_pem_bundle(&pem).map_err(http_failure)?;
            if certs.is_empty() {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    "rpc_ca_invalid",
                ));
            }
            for cert in certs {
                builder = builder.add_root_certificate(cert);
            }
        }
        if let Some(proxy) = &network.https_proxy {
            let bypass = reqwest::NoProxy::from_string(&network.no_proxy.join(","));
            builder = builder.proxy(
                reqwest::Proxy::https(proxy)
                    .map_err(http_failure)?
                    .no_proxy(bypass),
            );
        }
        builder.build().map(Self).map_err(http_failure)
    }

    async fn perform(
        request: reqwest::RequestBuilder,
        creating: bool,
    ) -> PortResult<reqwest::Response> {
        let response = request.send().await.map_err(http_failure)?;
        let code = response.status().as_u16();
        if response.status().is_success() || (creating && code == 409) {
            return Ok(response);
        }
        let kind = match code {
            401 => PortErrorKind::Unauthorized,
            403 => PortErrorKind::Forbidden,
            404 | 410 => PortErrorKind::NotFound,
            408 | 504 => PortErrorKind::Timeout,
            _ => PortErrorKind::Unavailable,
        };
        Err(PortError::new(kind, format!("rpc_stream_http_{code}")))
    }

    fn offset(response: &reqwest::Response) -> PortResult<String> {
        response
            .headers()
            .get("stream-next-offset")
            .and_then(|v| v.to_str().ok())
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "rpc_stream_missing_offset"))
    }
}

#[async_trait]
impl RpcStreamsHttp for MobileRpcHttp {
    async fn ensure(&self, url: &str, token: &str) -> PortResult<()> {
        let response = Self::perform(
            self.0
                .put(url)
                .bearer_auth(token)
                .header("content-type", "application/json")
                .header("stream-ttl", "86400"),
            true,
        )
        .await?;
        if response.status() == reqwest::StatusCode::CONFLICT {
            drop(self.tail(url, token).await?);
        }
        Ok(())
    }
    async fn tail(&self, url: &str, token: &str) -> PortResult<String> {
        let response = Self::perform(self.0.head(url).bearer_auth(token), false).await?;
        if response
            .headers()
            .get("content-type")
            .and_then(|h| h.to_str().ok())
            .is_none_or(|typ| typ.split(';').next() != Some("application/json"))
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "rpc_stream_not_json",
            ));
        }
        Self::offset(&response)
    }
    async fn append(&self, url: &str, token: &str, body: &Value) -> PortResult<()> {
        Self::perform(self.0.post(url).bearer_auth(token).json(body), false).await?;
        Ok(())
    }
    async fn read(&self, url: &str, token: &str, offset: &str) -> PortResult<(String, Vec<Value>)> {
        let mut response = Self::perform(
            self.0
                .get(format!(
                    "{url}?offset={}&live=long-poll",
                    lody_ports::encode_uri_component(offset)
                ))
                .bearer_auth(token),
            false,
        )
        .await?;
        let next = Self::offset(&response)?;
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(http_failure)? {
            if bytes.len() + chunk.len() > 40 * 1024 * 1024 {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "rpc_batch_too_large",
                ));
            }
            bytes.extend_from_slice(&chunk);
        }
        if bytes.is_empty() {
            return Ok((next, Vec::new()));
        }
        let batch = serde_json::from_slice(&bytes)
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "rpc_invalid_batch"))?;
        Ok((next, batch))
    }
}
