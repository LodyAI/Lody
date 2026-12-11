#![forbid(unsafe_code)]

//! Minimal L3 desktop resident server assembly skeleton.
//!
//! Subsequent milestones wire `lody-daemon`, WebSocket-over-UDS transport, and
//! TypeScript schema generation (`generate-ts`) into this composition root.

use lody_app_protocol::{
    APP_PROTOCOL_NAME, APP_PROTOCOL_VERSION, HandshakeState, InitializeRequest, InitializeResult,
};
use lody_client::PlaintextStubE2eeEngine;
use lody_core::OFFICIAL_CLOUD_SERVER_ID;
use lody_ports::PortResult;
use std::process::ExitCode;

/// Boot configuration summary for the `lody-app-server` L3 composition root.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppServerBootstrap {
    pub protocol_name: &'static str,
    pub protocol_version: u32,
    pub default_server_id: &'static str,
}

impl Default for AppServerBootstrap {
    fn default() -> Self {
        Self {
            protocol_name: APP_PROTOCOL_NAME,
            protocol_version: APP_PROTOCOL_VERSION,
            default_server_id: OFFICIAL_CLOUD_SERVER_ID,
        }
    }
}

/// Validates a handshake request against the server's supported protocol version.
pub fn negotiate_handshake(
    state: &mut HandshakeState,
    request: &InitializeRequest,
    connection_id: &str,
) -> PortResult<InitializeResult> {
    state.accept_initialize(
        request,
        "lody-app-server",
        env!("CARGO_PKG_VERSION"),
        connection_id,
        vec![APP_PROTOCOL_NAME.to_string()],
    )
}

#[tokio::main]
async fn main() -> ExitCode {
    let bootstrap = AppServerBootstrap::default();
    let _e2ee_stub = PlaintextStubE2eeEngine::new();
    lody_telemetry::tracing::info!(
        protocol = bootstrap.protocol_name,
        version = bootstrap.protocol_version,
        default_server = bootstrap.default_server_id,
        "lody-app-server skeleton initialized"
    );
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_app_protocol::{ClientRole, InitializedNotification};

    #[test]
    fn bootstrap_negotiates_app_protocol_handshake() {
        let mut hs = HandshakeState::new();
        let req = InitializeRequest {
            protocol_version: APP_PROTOCOL_VERSION,
            client_role: ClientRole::DesktopHost,
            client_name: "electron-main".to_string(),
            client_version: "0.1.0".to_string(),
            capabilities: vec![],
        };
        let res = negotiate_handshake(&mut hs, &req, "conn-boot").expect("initialize ok");
        assert_eq!(res.protocol_version, APP_PROTOCOL_VERSION);
        hs.accept_initialized(&InitializedNotification {
            protocol_version: APP_PROTOCOL_VERSION,
            client_role: ClientRole::DesktopHost,
        })
        .expect("initialized ok");
        assert!(hs.is_ready());
    }
}
