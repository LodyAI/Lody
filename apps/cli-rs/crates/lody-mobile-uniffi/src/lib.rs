//! UniFFI 0.32.2 mobile FFI bridge exposing `lody-client` and `lody-core`
//! primitives to iOS (Swift) and Android (Kotlin) shells.

use lody_client::{ClientE2eeEngine, PlaintextStubE2eeEngine};
use lody_core::{OFFICIAL_CLOUD_SERVER_ID, ServerId};
use lody_ports::{PortError, WorkspaceId, WorkspaceSecurityMode};
use std::fmt;
use std::sync::Arc;

uniffi::setup_scaffolding!();

/// Stable UniFFI error surfaced across Swift and Kotlin bindings.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Error)]
pub enum MobileClientError {
    Failed { code: String, message: String },
}

impl fmt::Display for MobileClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Failed { code, message } => write!(f, "{code}: {message}"),
        }
    }
}

impl std::error::Error for MobileClientError {}

impl From<PortError> for MobileClientError {
    fn from(err: PortError) -> Self {
        Self::Failed {
            code: err.code.as_str().to_string(),
            message: err.message,
        }
    }
}

/// Configuration record passed from native mobile shells when initializing a client handle.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct MobileClientConfig {
    pub server_id: String,
    pub base_data_dir: String,
}

/// UniFFI facade wrapping the shared L2 client SDK for mobile hosts.
#[derive(uniffi::Object)]
pub struct MobileLodyClient {
    server_id: ServerId,
    base_data_dir: String,
    e2ee_stub: PlaintextStubE2eeEngine,
}

/// Constructs a [`MobileLodyClient`] facade instance for the configured server profile.
#[uniffi::export]
pub fn create_mobile_lody_client(
    config: MobileClientConfig,
) -> Result<Arc<MobileLodyClient>, MobileClientError> {
    let server_id = if config.server_id.trim().is_empty() {
        ServerId::official_cloud()
    } else {
        ServerId::new(config.server_id)?
    };
    Ok(Arc::new(MobileLodyClient {
        server_id,
        base_data_dir: config.base_data_dir,
        e2ee_stub: PlaintextStubE2eeEngine::new(),
    }))
}

#[uniffi::export]
impl MobileLodyClient {
    /// Returns the resolved server identifier (`"lody-cloud"` for official cloud).
    pub fn server_id(&self) -> String {
        self.server_id.as_str().to_string()
    }

    /// Returns the official Lody Cloud server identifier constant.
    pub fn official_cloud_server_id(&self) -> String {
        OFFICIAL_CLOUD_SERVER_ID.to_string()
    }

    /// Returns the base data directory configured for this mobile client.
    pub fn base_data_dir(&self) -> String {
        self.base_data_dir.clone()
    }

    /// Verifies and pins a plaintext workspace against anti-downgrade rules.
    pub fn verify_plaintext_workspace(
        &self,
        workspace_id: String,
    ) -> Result<(), MobileClientError> {
        self.e2ee_stub.verify_and_pin_mode(
            &WorkspaceId(workspace_id),
            &WorkspaceSecurityMode::Plaintext,
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mobile_client_defaults_to_official_cloud_and_pins_plaintext() {
        let client = create_mobile_lody_client(MobileClientConfig {
            server_id: String::new(),
            base_data_dir: "/var/mobile/lody".to_string(),
        })
        .expect("create mobile client");
        assert_eq!(client.server_id(), OFFICIAL_CLOUD_SERVER_ID);
        assert_eq!(client.official_cloud_server_id(), OFFICIAL_CLOUD_SERVER_ID);
        client
            .verify_plaintext_workspace("ws-mobile-1".to_string())
            .expect("plaintext workspace pin");
    }
}
