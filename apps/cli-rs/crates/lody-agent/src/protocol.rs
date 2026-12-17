//! Protocol version cache and shared ACP negotiation types.

pub use crate::session::handshake::{
    NegotiatedAcpCapabilities, extract_negotiated_capabilities, is_v2_downgrade_error,
    is_valid_v2_init_result,
};
pub use crate::session::rpc::RpcId;

use lody_ports::AcpProtocolVersion;
use parking_lot::Mutex;
use std::collections::BTreeMap;

#[derive(Debug, Default)]
pub struct ProtocolVersionCache {
    entries: Mutex<BTreeMap<String, AcpProtocolVersion>>,
}

impl ProtocolVersionCache {
    pub fn cache_key(agent_identity_key: &str, version_key: Option<&str>) -> String {
        format!("{agent_identity_key}@{}", version_key.unwrap_or("default"))
    }

    pub fn get(
        &self,
        agent_identity_key: &str,
        version_key: Option<&str>,
    ) -> Option<AcpProtocolVersion> {
        let key = Self::cache_key(agent_identity_key, version_key);
        self.entries.lock().get(&key).copied()
    }

    pub fn set(
        &self,
        agent_identity_key: &str,
        version_key: Option<&str>,
        version: AcpProtocolVersion,
    ) {
        let key = Self::cache_key(agent_identity_key, version_key);
        self.entries.lock().insert(key, version);
    }
}
