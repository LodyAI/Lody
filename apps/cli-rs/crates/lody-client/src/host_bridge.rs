use async_trait::async_trait;
use lody_core::ServerId;
use lody_ports::PortResult;

/// Platform-native KEK (Key Encryption Key) custody storage (Keychain / Keystore / Stronghold).
#[async_trait]
pub trait KekCustodyPort: Send + Sync {
    /// Loads a wrapped KEK blob scoped to `(namespace, key_id)`.
    async fn load_kek(&self, namespace: &str, key_id: &str) -> PortResult<Option<Vec<u8>>>;

    /// Persists a wrapped KEK blob scoped to `(namespace, key_id)`.
    async fn store_kek(&self, namespace: &str, key_id: &str, wrapped_kek: &[u8]) -> PortResult<()>;

    /// Deletes a stored KEK blob scoped to `(namespace, key_id)`.
    async fn delete_kek(&self, namespace: &str, key_id: &str) -> PortResult<()>;
}

/// Platform WebAuthn / Passkey assertion bridge used for E2EE recovery vaults.
#[async_trait]
pub trait PasskeyAssertionPort: Send + Sync {
    /// Registers a new passkey credential on the host platform.
    async fn create_credential(
        &self,
        challenge: &[u8],
        rp_id: &str,
        user_id: &str,
    ) -> PortResult<Vec<u8>>;

    /// Requests a passkey assertion signature for the given challenge.
    async fn get_assertion(
        &self,
        challenge: &[u8],
        rp_id: &str,
        allow_credential_ids: &[Vec<u8>],
    ) -> PortResult<Vec<u8>>;
}

/// Host capability bridge supplied by the embedding shell (Desktop Electron, iOS, or Android).
#[async_trait]
pub trait ClientHostBridge: Send + Sync {
    /// Returns the active bearer/session token for `server_id`, if authenticated.
    async fn current_auth_token(&self, server_id: &ServerId) -> PortResult<Option<String>>;

    /// Optional native KEK custody storage.
    fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
        None
    }

    /// Optional native passkey assertion bridge.
    fn passkey(&self) -> Option<&dyn PasskeyAssertionPort> {
        None
    }
}
