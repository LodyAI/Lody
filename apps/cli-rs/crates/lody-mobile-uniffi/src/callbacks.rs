//! Host-implemented UniFFI callback interfaces (`#[uniffi::export(callback_interface)]`)
//! and their adapters into `lody-client` host ports.

use crate::types::{
    MobileClientError, MobileClientEvent, MobilePasskeyAssertionOutcome,
    MobilePasskeyRegistrationOutcome,
};
use async_trait::async_trait;
use lody_client::RemoteMachineRpcPort;
use lody_client::{
    ClientHostBridge, HostBridgeKekAdapter, KekCustodyPort, PasskeyAssertionOutcome,
    PasskeyAssertionPort, PasskeyRegistrationOutcome,
};
use lody_core::ServerId;
use lody_ports::{PortError, PortErrorKind, PortResult};
use loro_e2ee::{KekCustody, KekError, WrappedKekBlob};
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

/// Host WebAuthn / Passkey callback returning raw credential IDs, explicit
/// `user_verified`, `prf_enabled`, and validated 32-byte PRF output.
#[uniffi::export(callback_interface)]
pub trait MobilePasskeyBridge: Send + Sync {
    /// Registers a new passkey credential and evaluates PRF on the host platform.
    fn create_credential(
        &self,
        challenge: Vec<u8>,
        rp_id: String,
        user_id: String,
    ) -> Result<MobilePasskeyRegistrationOutcome, MobileClientError>;

    /// Requests a passkey assertion and evaluates PRF on the host platform.
    fn get_assertion(
        &self,
        challenge: Vec<u8>,
        rp_id: String,
        allow_credential_ids: Vec<Vec<u8>>,
    ) -> Result<MobilePasskeyAssertionOutcome, MobileClientError>;
}

/// Typed host listener emitting [`MobileClientEvent`] including [`crate::MobileE2eeState`].
#[uniffi::export(callback_interface)]
pub trait MobileEventListener: Send + Sync {
    /// Receives an ordered core client event (`seq` strictly monotonic per client lifecycle).
    fn on_client_event(&self, event: MobileClientEvent);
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

/// Internal adapter exposing [`MobilePasskeyBridge`] through [`PasskeyAssertionPort`].
struct PasskeyBridgeAdapter {
    inner: Arc<dyn MobilePasskeyBridge>,
}

#[async_trait]
impl PasskeyAssertionPort for PasskeyBridgeAdapter {
    async fn create_credential(
        &self,
        challenge: &[u8],
        rp_id: &str,
        user_id: &str,
    ) -> PortResult<Vec<u8>> {
        let out = self
            .inner
            .create_credential(challenge.to_vec(), rp_id.to_string(), user_id.to_string())
            .map_err(PortError::from)?;
        Ok(out.credential_id)
    }

    async fn get_assertion(
        &self,
        challenge: &[u8],
        rp_id: &str,
        allow_credential_ids: &[Vec<u8>],
    ) -> PortResult<Vec<u8>> {
        let out = self
            .inner
            .get_assertion(
                challenge.to_vec(),
                rp_id.to_string(),
                allow_credential_ids.to_vec(),
            )
            .map_err(PortError::from)?;
        Ok(out.credential_id)
    }

    async fn create_credential_typed(
        &self,
        challenge: &[u8],
        rp_id: &str,
        user_id: &str,
    ) -> PortResult<PasskeyRegistrationOutcome> {
        let out = self
            .inner
            .create_credential(challenge.to_vec(), rp_id.to_string(), user_id.to_string())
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
        let out = self
            .inner
            .get_assertion(
                challenge.to_vec(),
                rp_id.to_string(),
                allow_credential_ids.to_vec(),
            )
            .map_err(PortError::from)?;
        let prf_output = decode_optional_prf(out.prf_enabled, out.prf_output)?;
        Ok(PasskeyAssertionOutcome {
            credential_id: out.credential_id,
            user_handle: None,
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
        passkey_bridge: Option<Arc<dyn MobilePasskeyBridge>>,
    ) -> Self {
        Self {
            remote_rpc: OnceLock::new(),
            auth_bridge,
            kek_adapter: kek_bridge.map(MobileKekCustodyAdapter::new),
            passkey_adapter: passkey_bridge.map(|inner| PasskeyBridgeAdapter { inner }),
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
