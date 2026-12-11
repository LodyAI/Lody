//! Host-implemented UniFFI callback interfaces (`#[uniffi::export(callback_interface)]`)
//! and their adapters into `lody-client` host ports.

use crate::types::{MobileClientError, MobileClientEvent, MobileExternalDocUpdate};
use async_trait::async_trait;
use lody_client::{ClientHostBridge, PasskeyAssertionPort};
use lody_core::ServerId;
use lody_ports::PortResult;
use std::sync::Arc;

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

/// Host listener receiving ordered client events and raw-byte external doc updates.
#[uniffi::export(callback_interface)]
pub trait MobileEventListener: Send + Sync {
    /// Receives an ordered core client event (`seq` strictly monotonic per client lifecycle).
    fn on_client_event(&self, event: MobileClientEvent);

    /// Receives raw CRDT update bytes for an active Today external document handle.
    fn on_external_doc_update(&self, update: MobileExternalDocUpdate);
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
        self.inner
            .create_credential(challenge.to_vec(), rp_id.to_string(), user_id.to_string())
            .map_err(Into::into)
    }

    async fn get_assertion(
        &self,
        challenge: &[u8],
        rp_id: &str,
        allow_credential_ids: &[Vec<u8>],
    ) -> PortResult<Vec<u8>> {
        self.inner
            .get_assertion(
                challenge.to_vec(),
                rp_id.to_string(),
                allow_credential_ids.to_vec(),
            )
            .map_err(Into::into)
    }
}

/// Internal adapter implementing [`ClientHostBridge`] over UniFFI callback interfaces.
pub(crate) struct MobileHostBridgeAdapter {
    auth_bridge: Arc<dyn MobileAuthBridge>,
    passkey_adapter: Option<PasskeyBridgeAdapter>,
}

impl MobileHostBridgeAdapter {
    pub(crate) fn new(
        auth_bridge: Arc<dyn MobileAuthBridge>,
        passkey_bridge: Option<Arc<dyn MobilePasskeyBridge>>,
    ) -> Self {
        Self {
            auth_bridge,
            passkey_adapter: passkey_bridge.map(|inner| PasskeyBridgeAdapter { inner }),
        }
    }
}

#[async_trait]
impl ClientHostBridge for MobileHostBridgeAdapter {
    async fn current_auth_token(&self, server_id: &ServerId) -> PortResult<Option<String>> {
        self.auth_bridge
            .current_auth_token(server_id.as_str().to_string())
            .map_err(Into::into)
    }

    fn passkey(&self) -> Option<&dyn PasskeyAssertionPort> {
        self.passkey_adapter
            .as_ref()
            .map(|adapter| adapter as &dyn PasskeyAssertionPort)
    }
}
