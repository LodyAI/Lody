#![forbid(unsafe_code)]

use crate::error::PortResult;
use crate::identity::WorkspaceId;
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBundleGap {
    pub id: String,
    pub kind: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBundleExportSummary {
    pub file: String,
    pub rooms: usize,
    pub blobs: usize,
    pub gaps: Vec<WorkspaceBundleGap>,
    pub digest: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBundlePlanRoom {
    pub id: String,
    pub kind: String,
    pub counted: bool,
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBundlePlan {
    pub digest: String,
    pub source_workspace_id: String,
    pub target_workspace_id: String,
    pub gaps: Vec<WorkspaceBundleGap>,
    pub rooms: Vec<WorkspaceBundlePlanRoom>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBundleImportCounts {
    pub imported: usize,
    pub skipped: usize,
    pub resumed: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBundleImportOutcome {
    pub plan: WorkspaceBundlePlan,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<WorkspaceBundleImportCounts>,
    pub upload_pending: Vec<String>,
}

pub trait WorkspaceBundlePort: Send + Sync {
    fn export_bundle(
        &self,
        workspace_id: &WorkspaceId,
        out_path: &Path,
    ) -> PortResult<WorkspaceBundleExportSummary>;

    fn import_bundle(
        &self,
        workspace_id: &WorkspaceId,
        file_path: &Path,
        dry_run: bool,
    ) -> PortResult<WorkspaceBundleImportOutcome>;
}
