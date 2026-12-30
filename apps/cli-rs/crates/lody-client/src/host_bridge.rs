use async_trait::async_trait;
use lody_core::ServerId;
use lody_ports::{MachineId, PortError, PortResult, WorkspaceId};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Strongly typed WebAuthn registration result returned by native passkey bridges.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PasskeyRegistrationOutcome {
    pub credential_id: Vec<u8>,
    pub user_verified: bool,
    pub prf_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prf_output: Option<[u8; 32]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attestation_object: Option<Vec<u8>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_data_json: Option<Vec<u8>>,
}

/// Strongly typed WebAuthn assertion result returned by native passkey bridges.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PasskeyAssertionOutcome {
    pub credential_id: Vec<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_handle: Option<Vec<u8>>,
    pub user_verified: bool,
    pub prf_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prf_output: Option<[u8; 32]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authenticator_data: Option<Vec<u8>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_data_json: Option<Vec<u8>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<Vec<u8>>,
}

/// Reply returned by [`RemoteMachineRpcPort::send_feature_rpc`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFeatureRpcReply {
    pub responder_device_id: String,
    pub result: Value,
}

/// A desktop reader's original, verified target. Only the native workspace
/// authorization path can issue this binding. It is never a wire parameter.
pub struct EncryptedTurnTarget<'a> {
    pub(crate) workspace: &'a WorkspaceId,
    pub(crate) session: &'a lody_ports::SessionId,
    pub(crate) machine: &'a str,
    pub(crate) account: &'a str,
    pub(crate) reader: &'a str,
    pub(crate) permit: &'a crate::e2ee::DesktopPersonalRead,
}

impl EncryptedTurnTarget<'_> {
    pub(crate) fn current(&self, engine: &dyn crate::ClientE2eeEngine) -> bool {
        self.permit.machines.contains(self.machine)
            && matches!(engine.workspace_security_mode(self.workspace),
                lody_ports::WorkspaceSecurityMode::Encrypted { genesis_hash }
                if genesis_hash == self.permit.genesis)
            && engine.owns_desktop_reader(
                self.workspace,
                self.account,
                self.reader,
                self.permit.generation,
            )
    }

    pub(crate) async fn verify(&self, engine: &dyn crate::ClientE2eeEngine) -> PortResult<()> {
        if self.current(engine)
            && engine
                .desktop_personal_read(self.workspace, self.account, self.reader, false)
                .await?
                == *self.permit
            && self.current(engine)
        {
            // Machine policy can be withdrawn without moving the ledger
            // head. Reuse the native verified policy for this generation.
            let policy = engine
                .desktop_read_machine_sharing_cached(self.workspace, self.machine)
                .await?;
            if self.permit.owns_machine(self.machine, &policy) && self.current(engine) {
                return Ok(());
            }
        }
        Err(PortError::new(
            lody_ports::PortErrorKind::Forbidden,
            "e2ee_target_changed",
        ))
    }
}

/// The only machine actions available to an observed desktop conversation.
pub enum EncryptedTurnAction<'a> {
    Dispatch {
        id: &'a str,
        timestamp: &'a str,
        config: &'a Value,
    },
    Stop {
        id: &'a str,
    },
}

/// Optional host transport for forwarding signed E2EE feature RPCs to a peer machine.
#[async_trait]
pub trait RemoteMachineRpcPort: Send + Sync {
    /// Sends an E2EE feature RPC (`method`, `params`, optional `e2ee_intent`) to `machine_id`.
    async fn send_feature_rpc(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
        request_id: &str,
        method: &str,
        params: Value,
        e2ee_intent: Option<String>,
    ) -> PortResult<RemoteFeatureRpcReply>;

    /// No ordinary RPC fallback. None means that append may have started
    /// without a verified response. An error means no append was attempted.
    async fn send_encrypted_turn(
        &self,
        _target: &EncryptedTurnTarget<'_>,
        _action: EncryptedTurnAction<'_>,
    ) -> PortResult<Option<RemoteFeatureRpcReply>> {
        Err(PortError::capability_unavailable("encrypted_turn"))
    }
}

/// Platform-native KEK (Key Encryption Key) custody storage (Keychain / Keystore / Stronghold).
#[async_trait]
pub trait KekCustodyPort: Send + Sync {
    /// Loads a wrapped KEK blob scoped to `(namespace, key_id)`.
    async fn load_kek(&self, namespace: &str, key_id: &str) -> PortResult<Option<Vec<u8>>>;

    /// Persists a wrapped KEK blob scoped to `(namespace, key_id)`.
    async fn store_kek(&self, namespace: &str, key_id: &str, wrapped_kek: &[u8]) -> PortResult<()>;

    /// Deletes a stored KEK blob scoped to `(namespace, key_id)`.
    async fn delete_kek(&self, namespace: &str, key_id: &str) -> PortResult<()>;

    /// Optional native key-wrapping operation (e.g. mobile Keychain / Keystore).
    ///
    /// Returns `Ok(None)` when the host bridge only implements `load_kek`/`store_kek`.
    async fn wrap_kek(
        &self,
        _namespace: &str,
        _key_id: &str,
        _plaintext_kek: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        Ok(None)
    }

    /// Optional native key-unwrapping operation (e.g. mobile Keychain / Keystore).
    ///
    /// Returns `Ok(None)` when the host bridge only implements `load_kek`/`store_kek`.
    async fn unwrap_kek(
        &self,
        _namespace: &str,
        _key_id: &str,
        _wrapped_kek: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        Ok(None)
    }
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

    /// Strongly typed WebAuthn registration returning explicit `user_verified` and `prf_enabled`.
    ///
    /// Defaults fail closed (`CapabilityUnavailable("typed_passkey_prf")`) so callers never hash
    /// raw signatures into fake PRF keys or fabricate `user_verified = true`.
    async fn create_credential_typed(
        &self,
        _challenge: &[u8],
        _rp_id: &str,
        _user_id: &str,
    ) -> PortResult<PasskeyRegistrationOutcome> {
        Err(PortError::capability_unavailable("typed_passkey_prf"))
    }

    /// Strongly typed WebAuthn assertion returning explicit `user_verified`, `prf_enabled`,
    /// and real 32-byte `prf_output`.
    async fn get_assertion_typed(
        &self,
        _challenge: &[u8],
        _rp_id: &str,
        _allow_credential_ids: &[Vec<u8>],
    ) -> PortResult<PasskeyAssertionOutcome> {
        Err(PortError::capability_unavailable("typed_passkey_prf"))
    }

    /// Returns whether this host can attempt a passkey PRF ceremony.
    async fn is_available(&self) -> PortResult<bool> {
        Ok(false)
    }

    /// Returns a human-readable default passkey label for this device (never hostname).
    async fn default_label(&self) -> PortResult<String> {
        Ok("This device".to_string())
    }

    /// Desktop vault passkey registration. Returns `Ok(None)` when the user dismisses the prompt.
    async fn register_vault_passkey(
        &self,
        rp_id: &str,
        user_handle: &[u8],
        _user_name: &str,
        _prf_input: &[u8],
        _exclude_credential_ids: &[Vec<u8>],
    ) -> PortResult<Option<PasskeyRegistrationOutcome>> {
        let user_id = hex::encode(user_handle);
        self.create_credential_typed(&[0u8; 32], rp_id, &user_id)
            .await
            .map(Some)
    }

    /// Desktop vault passkey assertion. Returns `Ok(None)` when the user dismisses the prompt.
    async fn authenticate_vault_passkey(
        &self,
        rp_id: &str,
        _prf_input: &[u8],
        allow_credential_ids: &[Vec<u8>],
    ) -> PortResult<Option<PasskeyAssertionOutcome>> {
        self.get_assertion_typed(&[0u8; 32], rp_id, allow_credential_ids)
            .await
            .map(Some)
    }
}

/// Native save/open file dialog bridge for `.lodyrecovery` files.
///
/// The host only selects a file path; `lody-app-server` reads and writes the secret file directly.
#[async_trait]
pub trait RecoveryFileDialogPort: Send + Sync {
    /// Opens a native save dialog and returns the selected path, or `None` when cancelled.
    async fn choose_save_path(&self, default_path: &str) -> PortResult<Option<String>>;

    /// Opens a native open dialog and returns the selected path, or `None` when cancelled.
    async fn choose_open_path(&self) -> PortResult<Option<String>>;
}

/// Host capability bridge supplied by the embedding shell (Desktop Electron, iOS, or Android).
#[async_trait]
pub trait ClientHostBridge: Send + Sync {
    /// Returns the active bearer/session token for `server_id`, if authenticated.
    async fn current_auth_token(&self, server_id: &ServerId) -> PortResult<Option<String>>;

    /// Optional target-origin-bound session token lookup. Defaults to `current_auth_token`.
    async fn current_auth_token_for_origin(
        &self,
        server_id: &ServerId,
        _target_origin: Option<&str>,
    ) -> PortResult<Option<String>> {
        self.current_auth_token(server_id).await
    }

    /// Optional DesktopHost-bound CLI API key for the embedded daemon, scoped to `server_id`
    /// and `target_origin`. Returns `(api_key, optional_user_id)` without writing `credentials.json`.
    async fn current_daemon_cli_credential(
        &self,
        _server_id: &ServerId,
        _target_origin: &str,
        _force_refresh: bool,
    ) -> PortResult<Option<(String, Option<String>)>> {
        Ok(None)
    }

    /// Optional stable identity key for the currently authenticated account on `server_id`,
    /// used to invalidate client reuse across account switches.
    ///
    /// Production desktop hosts override this to inspect only the lightweight session auth token
    /// so `daemon/start` never mints a CLI API key.
    async fn current_account_identity(
        &self,
        server_id: &ServerId,
        target_origin: Option<&str>,
    ) -> PortResult<Option<String>> {
        use sha2::{Digest, Sha256};

        let mut fallback_parts: Vec<String> = Vec::new();
        if let Some(origin) = target_origin.map(str::trim).filter(|s| !s.is_empty())
            && let Some((cli_key, user_id)) = self
                .current_daemon_cli_credential(server_id, origin, false)
                .await?
        {
            if let Some(uid) = user_id
                .map(|u| u.trim().to_string())
                .filter(|u| !u.is_empty())
            {
                return Ok(Some(format!("user:{uid}")));
            }
            let trimmed_key = cli_key.trim();
            if !trimmed_key.is_empty() {
                let digest = hex::encode(Sha256::digest(trimmed_key.as_bytes()));
                fallback_parts.push(format!("cli:{digest}"));
            }
        }
        if let Some(tok) = self
            .current_auth_token_for_origin(server_id, target_origin)
            .await?
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
        {
            let digest = hex::encode(Sha256::digest(tok.as_bytes()));
            fallback_parts.push(format!("tok:{digest}"));
        }
        if fallback_parts.is_empty() {
            Ok(None)
        } else {
            Ok(Some(fallback_parts.join("|")))
        }
    }

    /// Optional native KEK custody storage.
    fn kek_custody(&self) -> Option<&dyn KekCustodyPort> {
        None
    }

    /// Optional native passkey assertion bridge.
    fn passkey(&self) -> Option<&dyn PasskeyAssertionPort> {
        None
    }

    /// Optional native file dialog bridge for `.lodyrecovery` save/open paths.
    fn recovery_file_dialog(&self) -> Option<&dyn RecoveryFileDialogPort> {
        None
    }

    /// Optional encrypted feature RPC transport to peer machines.
    fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
        None
    }

    /// Optional profile-configured HTTP client for Durable Streams JSON RPCs.
    fn rpc_streams_http(
        &self,
    ) -> Option<std::sync::Arc<dyn crate::streams_remote_rpc::RpcStreamsHttp>> {
        None
    }
}
