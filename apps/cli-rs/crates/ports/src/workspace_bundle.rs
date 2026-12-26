#![forbid(unsafe_code)]

use crate::error::PortResult;
use crate::identity::WorkspaceId;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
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

/// Port trait for workspace export and import bundles.
pub trait WorkspaceBundlePort: Send + Sync {
    /// Exports a workspace bundle to `out_path` using the default local actor.
    fn export_bundle(
        &self,
        workspace_id: &WorkspaceId,
        out_path: &Path,
    ) -> PortResult<WorkspaceBundleExportSummary>;

    /// Exports a workspace bundle to `out_path` on behalf of `actor_user_id`.
    fn export_bundle_with_actor(
        &self,
        workspace_id: &WorkspaceId,
        out_path: &Path,
        _actor_user_id: &str,
    ) -> PortResult<WorkspaceBundleExportSummary> {
        self.export_bundle(workspace_id, out_path)
    }

    /// Exports a workspace bundle to `out_path`, optionally skipping pre-export room sync (`offline`).
    fn export_bundle_with_options(
        &self,
        workspace_id: &WorkspaceId,
        out_path: &Path,
        actor_user_id: &str,
        _offline: bool,
    ) -> PortResult<WorkspaceBundleExportSummary> {
        self.export_bundle_with_actor(workspace_id, out_path, actor_user_id)
    }

    /// Authorizes `actor_user_id` for a workspace bundle operation.
    ///
    /// Returns `Ok(true)` when an encrypted workspace's verified ledger authorizes the caller as
    /// owner/admin, `Ok(false)` for plaintext workspaces (caller checks `workspace-catalog.json`),
    /// and `Err(Forbidden)` when encrypted/unknown state denies or cannot verify the caller's role.
    fn verify_bundle_role(
        &self,
        _workspace_id: &WorkspaceId,
        _actor_user_id: &str,
        _operation: &str,
    ) -> PortResult<bool> {
        Ok(false)
    }

    /// Imports (or dry-run plans) a workspace bundle from `file_path` using the default local actor.
    fn import_bundle(
        &self,
        workspace_id: &WorkspaceId,
        file_path: &Path,
        dry_run: bool,
    ) -> PortResult<WorkspaceBundleImportOutcome>;

    /// Imports (or dry-run plans) a workspace bundle from `file_path` on behalf of `actor_user_id`.
    fn import_bundle_with_actor(
        &self,
        workspace_id: &WorkspaceId,
        file_path: &Path,
        dry_run: bool,
        _actor_user_id: &str,
    ) -> PortResult<WorkspaceBundleImportOutcome> {
        self.import_bundle(workspace_id, file_path, dry_run)
    }
}

/// CRDT/storage model of a room inside a workspace bundle.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkspaceBundleRoomModel {
    Meta,
    Loro,
    Flock,
    Roost,
}

impl WorkspaceBundleRoomModel {
    /// Canonical string identifier matching `manifest.json`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Meta => "meta",
            Self::Loro => "loro",
            Self::Flock => "flock",
            Self::Roost => "roost",
        }
    }
}

/// Attachment reference inspected from a `session/v1` Loro document during export.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkspaceBundleAttachmentRef {
    File {
        transport: String,
        file_id: String,
        storage_session_id: String,
        sha256: Option<String>,
        file_name: Option<String>,
        mime_type: Option<String>,
    },
    Image,
}

/// Raw exported room bytes and metadata produced by the data plane.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceBundleExportRoom {
    pub id: String,
    pub model: WorkspaceBundleRoomModel,
    pub codec: String,
    pub encoding: String,
    pub bytes: Vec<u8>,
    pub session_attachments: Vec<WorkspaceBundleAttachmentRef>,
}

/// Result of exporting raw rooms from the data plane for a workspace bundle.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct WorkspaceBundleEngineExport {
    pub rooms: Vec<WorkspaceBundleExportRoom>,
    pub gaps: Vec<WorkspaceBundleGap>,
}

/// Verified bundle room input passed to the data plane for preflight planning.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceBundleImportRoomInput {
    pub id: String,
    pub model: WorkspaceBundleRoomModel,
    pub codec: String,
    pub encoding: String,
    pub bytes: Vec<u8>,
}

/// Preflight import planning request passed to the data plane.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceBundleImportPlanRequest {
    pub digest: String,
    pub source_workspace_id: String,
    pub actor_user_id: String,
    pub rooms: Vec<WorkspaceBundleImportRoomInput>,
    pub gaps: Vec<WorkspaceBundleGap>,
    pub resume_roost_room_ids: BTreeSet<String>,
}

/// Planned room entry paired with target room routing metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceBundlePlannedRoom {
    pub plan: WorkspaceBundlePlanRoom,
    pub target_id: String,
    pub model: WorkspaceBundleRoomModel,
    pub codec: String,
}

/// Complete preflight import plan produced by the data plane without mutating target state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceBundleImportPlanResult {
    pub plan: WorkspaceBundlePlan,
    pub ordered_rooms: Vec<WorkspaceBundlePlannedRoom>,
    pub withheld_meta_ids: Vec<String>,
}

/// Single room apply request executed against the data plane after preflight.
#[derive(Debug, Clone)]
pub struct WorkspaceBundleApplyRoomRequest<'a> {
    pub source_room_id: &'a str,
    pub target_id: &'a str,
    pub model: WorkspaceBundleRoomModel,
    pub codec: &'a str,
    pub state: Option<&'a str>,
    pub bytes: &'a [u8],
    pub source_workspace_id: &'a str,
    pub source_meta_bytes: &'a [u8],
    pub withheld_meta_ids: &'a [String],
    pub actor_user_id: &'a str,
}

/// Canonical Meta room ID inside a workspace bundle.
pub const BUNDLE_META_ROOM_ID: &str = "meta";
/// Bundle-only prefix for Roost conversation turn exports.
pub const BUNDLE_ROOST_ROOM_PREFIX: &str = "roost:";

/// Classification of a room ID within a workspace.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BundleRoomClass {
    Room {
        model: WorkspaceBundleRoomModel,
        codec: &'static str,
        encoding: &'static str,
    },
    Excluded,
    Unknown,
}

/// Traits describing how a known bundle codec behaves on import/export.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BundleCodecTraits {
    pub kind: &'static str,
    pub counted: bool,
    pub machine: bool,
}

const LORO_CODECS: &[(&str, &str)] = &[
    ("session-comment-", "session-comment/v1"),
    ("preview-comment-", "preview-comment/v1"),
    ("session-", "session/v1"),
    ("schedule-", "schedule/v1"),
    ("task-", "task/v1"),
    ("machine-", "machine/v1"),
    ("agent-", "agent-config/v1"),
    ("today-", "today/v1"),
];

const FLOCK_CODECS: &[(&str, &str)] = &[
    ("wf:workspace", "workspace-catalog/v1"),
    ("sr", "schedule-registry/v1"),
    ("ti", "task-index/v1"),
];

/// Returns traits for a known bundle codec, or `None` if the codec is unknown.
pub fn bundle_codec_traits(codec: &str) -> Option<BundleCodecTraits> {
    Some(match codec {
        "meta/v1" => BundleCodecTraits {
            kind: "other",
            counted: false,
            machine: false,
        },
        "session/v1" => BundleCodecTraits {
            kind: "conversations",
            counted: true,
            machine: false,
        },
        "roost-turns/v1" => BundleCodecTraits {
            kind: "conversations",
            counted: false,
            machine: false,
        },
        "session-comment/v1" => BundleCodecTraits {
            kind: "other",
            counted: true,
            machine: false,
        },
        "preview-comment/v1" => BundleCodecTraits {
            kind: "previewComments",
            counted: true,
            machine: false,
        },
        "schedule/v1" => BundleCodecTraits {
            kind: "schedules",
            counted: true,
            machine: false,
        },
        "schedule-registry/v1" => BundleCodecTraits {
            kind: "schedules",
            counted: false,
            machine: false,
        },
        "task/v1" => BundleCodecTraits {
            kind: "other",
            counted: true,
            machine: false,
        },
        "task-index/v1" => BundleCodecTraits {
            kind: "other",
            counted: false,
            machine: false,
        },
        "today/v1" => BundleCodecTraits {
            kind: "other",
            counted: true,
            machine: false,
        },
        "workspace-catalog/v1" => BundleCodecTraits {
            kind: "catalog",
            counted: true,
            machine: false,
        },
        "machine/v1" | "agent-config/v1" => BundleCodecTraits {
            kind: "machines",
            counted: false,
            machine: true,
        },
        "machine-catalog/v1" => BundleCodecTraits {
            kind: "machines",
            counted: true,
            machine: true,
        },
        _ => return None,
    })
}

/// Classifies a workspace room ID identically to TS `codecs.ts#classifyRoom`.
pub fn classify_bundle_room(room_id: &str, workspace_id: &str) -> BundleRoomClass {
    if room_id == BUNDLE_META_ROOM_ID {
        return BundleRoomClass::Room {
            model: WorkspaceBundleRoomModel::Meta,
            codec: "meta/v1",
            encoding: "flock-file/v1",
        };
    }
    if let Some(rest) = room_id.strip_prefix(workspace_id)
        && let Some(suffix) = rest.strip_prefix(':')
    {
        if suffix.starts_with("fi:")
            || suffix.starts_with("fis:")
            || suffix == "dn"
            || suffix == "br"
            || suffix == "ba"
            || suffix.strip_prefix("bot:").is_some_and(|key| {
                !key.is_empty()
                    && key
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
            })
        {
            return BundleRoomClass::Excluded;
        }
        if let Some(machine) = suffix.strip_prefix("mf:")
            && !machine.is_empty()
            && !machine.contains(':')
        {
            return BundleRoomClass::Room {
                model: WorkspaceBundleRoomModel::Flock,
                codec: "machine-catalog/v1",
                encoding: "flock-file/v1",
            };
        }
        if let Some((_, codec)) = FLOCK_CODECS.iter().find(|(key, _)| *key == suffix) {
            return BundleRoomClass::Room {
                model: WorkspaceBundleRoomModel::Flock,
                codec,
                encoding: "flock-file/v1",
            };
        }
        return BundleRoomClass::Unknown;
    }
    if room_id.contains(':') {
        return BundleRoomClass::Unknown;
    }
    for (prefix, codec) in LORO_CODECS {
        if room_id.starts_with(prefix) && room_id.len() > prefix.len() {
            return BundleRoomClass::Room {
                model: WorkspaceBundleRoomModel::Loro,
                codec,
                encoding: "loro-snapshot/v1",
            };
        }
    }
    BundleRoomClass::Unknown
}

/// Checks whether a bundle room's `model`, `codec`, and `encoding` match its `id` under `workspace_id`.
pub fn bundle_room_matches_id(
    id: &str,
    model: WorkspaceBundleRoomModel,
    codec: &str,
    encoding: &str,
    workspace_id: &str,
) -> bool {
    if model == WorkspaceBundleRoomModel::Roost {
        let Some(doc_id) = id.strip_prefix(BUNDLE_ROOST_ROOM_PREFIX) else {
            return false;
        };
        return codec == "roost-turns/v1"
            && encoding == "json/v1"
            && matches!(
                classify_bundle_room(doc_id, workspace_id),
                BundleRoomClass::Room {
                    codec: "session/v1",
                    ..
                }
            );
    }
    matches!(
        classify_bundle_room(id, workspace_id),
        BundleRoomClass::Room {
            model: expected_model,
            codec: expected_codec,
            encoding: expected_encoding,
        } if expected_model == model && expected_codec == codec && expected_encoding == encoding
    )
}

/// Maps a source workspace room ID into the target workspace namespace.
pub fn map_bundle_room_id(
    room_id: &str,
    source_workspace_id: &str,
    target_workspace_id: &str,
) -> String {
    if source_workspace_id == target_workspace_id {
        return room_id.to_string();
    }
    if let Some(rest) = room_id.strip_prefix(source_workspace_id)
        && let Some(suffix) = rest.strip_prefix(':')
    {
        return format!("{target_workspace_id}:{suffix}");
    }
    room_id.to_string()
}
