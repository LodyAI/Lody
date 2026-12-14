#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtocolCapabilitiesWire {
    pub local_project_file_search: bool,
    pub local_project_branch_pagination: bool,
    /// Advertises `code-collab/open-diff-manifest` and `code-collab/read-blob`.
    #[serde(default)]
    pub code_collab_diff_blobs: u32,
}

impl Default for ProtocolCapabilitiesWire {
    fn default() -> Self {
        Self {
            local_project_file_search: true,
            local_project_branch_pagination: true,
            code_collab_diff_blobs: 1,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthzResponse {
    pub ok: bool,
    pub machine_id: String,
    pub pid: u32,
    pub cli_version: String,
    pub home_dir: String,
    pub protocol_capabilities: ProtocolCapabilitiesWire,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStateResponse {
    pub schema_version: u32,
    pub phase: String,
    pub startup_stage: String,
    pub machine_id: String,
    pub user_id: String,
    pub pid: u32,
    pub updated_at_ms: u64,
    /// Live execution mounts. An absent snapshot is distinct from zero mounts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mounted_workspaces: Option<Vec<String>>,
    pub issues: Vec<Value>,
    pub protocol_capabilities: ProtocolCapabilitiesWire,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonShutdownResponse {
    pub ok: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn health_advertises_code_collab_diff_blobs_v1() {
        let caps = serde_json::to_value(ProtocolCapabilitiesWire::default()).unwrap();
        assert_eq!(caps["codeCollabDiffBlobs"], 1);
    }
}
