//! 1:1 port of `packages/cloud-runtime/src/runtime/catalog-publication.ts`
//! producing `RuntimeContract.Event` envelopes compatible with `CatalogDelta.swift`.

use crate::catalog::{AgentUsage, Catalog, MachinePresence, PinSection};
use crate::{RuntimeEventEnvelope, RuntimeEventTopic};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};

const TABLES: [CatalogDeltaTable; 3] = [
    CatalogDeltaTable::Projects,
    CatalogDeltaTable::Sessions,
    CatalogDeltaTable::Metadata,
];

const MAX_FRAME_UNITS: usize = 128 * 1024;
const MAX_FRAME_RUNS: usize = 512;
const MAX_PARTS: usize = 4096;
const LARGE_ROW_CHECK_THRESHOLD: usize = 1024 * 1024;
const MAX_SERIALIZED_ROW_BYTES: usize = 8 * 1024 * 1024 - 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CatalogDeltaTable {
    Sessions,
    Projects,
    Metadata,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum CatalogRun {
    Copy { source: usize, count: usize },
    Insert { rows: Vec<String> },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogDeltaEvent {
    pub revision: u64,
    pub base_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub now_ms: Option<f64>,
    pub index: usize,
    pub total: usize,
    pub table: CatalogDeltaTable,
    pub runs: Vec<CatalogRun>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedEvent {
    pub revision: u64,
    pub streams: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncErrorReason {
    CatalogLimit,
    StreamClosed,
    StalledCursor,
    NetworkOrAuth,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncErrorEvent {
    pub reason: SyncErrorReason,
    pub stream: String,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CatalogPublishError {
    #[error("catalog exceeds delta size or frame limits")]
    CatalogLimit,
    #[error("failed to serialize catalog row: {0}")]
    Serialize(String),
}

#[derive(Debug, Clone, PartialEq)]
struct ProjectionRows {
    projects: Vec<String>,
    sessions: Vec<String>,
    metadata: Vec<String>,
}

impl ProjectionRows {
    fn table(&self, table: CatalogDeltaTable) -> &[String] {
        match table {
            CatalogDeltaTable::Projects => &self.projects,
            CatalogDeltaTable::Sessions => &self.sessions,
            CatalogDeltaTable::Metadata => &self.metadata,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CatalogMetadataPayload<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    agent_usage: Option<&'a BTreeMap<String, AgentUsage>>,
    machine_ids: &'a [String],
    #[serde(skip_serializing_if = "Option::is_none")]
    machine_names: Option<&'a BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    machine_os: Option<&'a BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    machine_simulators: Option<&'a BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    machine_emulators: Option<&'a BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    machine_capabilities: Option<&'a BTreeMap<String, BTreeMap<String, i64>>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    machine_owners: Option<&'a BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pin_sections: Option<&'a [PinSection]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status_view: Option<Value>,
}

fn encode_metadata_rows(catalog: &Catalog) -> Result<Vec<String>, CatalogPublishError> {
    let status_view = catalog.status_view.as_ref().map(|sv| match sv {
        Value::Object(map) => {
            let mut stripped = map.clone();
            stripped.remove("nowMs");
            Value::Object(stripped)
        }
        other => other.clone(),
    });
    let payload = CatalogMetadataPayload {
        agent_usage: catalog.agent_usage.as_ref(),
        machine_ids: &catalog.machine_ids,
        machine_names: catalog.machine_names.as_ref(),
        machine_os: catalog.machine_os.as_ref(),
        machine_simulators: catalog.machine_simulators.as_ref(),
        machine_emulators: catalog.machine_emulators.as_ref(),
        machine_capabilities: catalog.machine_capabilities.as_ref(),
        machine_owners: catalog.machine_owners.as_ref(),
        pin_sections: catalog.pin_sections.as_deref(),
        status_view,
    };
    let serialized = serde_json::to_string(&payload)
        .map_err(|err| CatalogPublishError::Serialize(err.to_string()))?;
    Ok(split_before_object_keys(&serialized))
}

/// Splits a JSON string before `{"` (matching JS `.split(/(?=\{")/)`) so joined
/// fragments restore the exact JSON object string ending with `}`.
fn split_before_object_keys(json: &str) -> Vec<String> {
    let bytes = json.as_bytes();
    let mut parts = Vec::new();
    let mut start = 0usize;
    let mut i = 1usize;
    while i + 1 < bytes.len() {
        if bytes[i] == b'{' && bytes[i + 1] == b'"' {
            parts.push(json[start..i].to_string());
            start = i;
        }
        i += 1;
    }
    parts.push(json[start..].to_string());
    parts
}

struct TablePart {
    table: CatalogDeltaTable,
    runs: Vec<CatalogRun>,
}

fn append_table(
    parts: &mut Vec<TablePart>,
    table: CatalogDeltaTable,
    rows: &[String],
    old: &[String],
) -> Result<(), CatalogPublishError> {
    let mut positions: HashMap<&str, Vec<usize>> = HashMap::new();
    for (idx, row) in old.iter().enumerate().rev() {
        positions.entry(row.as_str()).or_default().push(idx);
    }
    parts.push(TablePart {
        table,
        runs: Vec::new(),
    });
    let mut units = 0usize;

    for row in rows {
        let source = positions.get_mut(row.as_str()).and_then(Vec::pop);
        let cost = if source.is_none() { row.len() + 4 } else { 0 };
        let need_new_part = {
            let Some(current) = parts.last() else {
                return Err(CatalogPublishError::CatalogLimit);
            };
            (units > 0 && units + cost > MAX_FRAME_UNITS) || current.runs.len() >= MAX_FRAME_RUNS
        };
        if need_new_part {
            parts.push(TablePart {
                table,
                runs: Vec::new(),
            });
            units = 0;
        }
        if parts.len() > MAX_PARTS {
            return Err(CatalogPublishError::CatalogLimit);
        }

        let Some(part) = parts.last_mut() else {
            return Err(CatalogPublishError::CatalogLimit);
        };
        match source {
            None => {
                if row.len() > LARGE_ROW_CHECK_THRESHOLD {
                    let encoded_len = serde_json::to_string(row)
                        .map(|s| s.len())
                        .unwrap_or(usize::MAX);
                    if encoded_len > MAX_SERIALIZED_ROW_BYTES {
                        return Err(CatalogPublishError::CatalogLimit);
                    }
                }
                if let Some(CatalogRun::Insert { rows: insert_rows }) = part.runs.last_mut() {
                    insert_rows.push(row.clone());
                } else {
                    part.runs.push(CatalogRun::Insert {
                        rows: vec![row.clone()],
                    });
                }
            }
            Some(src) => {
                if let Some(CatalogRun::Copy {
                    source: prev_src,
                    count,
                }) = part.runs.last_mut()
                    && *prev_src + *count == src
                {
                    *count += 1;
                } else {
                    part.runs.push(CatalogRun::Copy {
                        source: src,
                        count: 1,
                    });
                }
            }
        }
        units += cost;
    }

    if parts.len() > MAX_PARTS {
        return Err(CatalogPublishError::CatalogLimit);
    }
    Ok(())
}

/// Output produced by [`CatalogDeltaEmitter::emit_batch`].
#[derive(Debug, Clone, PartialEq)]
pub struct CatalogPublishBatch {
    pub changed: bool,
    pub revision: u64,
    pub deltas: Vec<CatalogDeltaEvent>,
    pub synced: SyncedEvent,
}

/// Stateful per-workspace emitter matching `CatalogPublication` in
/// `packages/cloud-runtime/src/runtime/catalog-publication.ts`.
#[derive(Debug, Default, Clone)]
pub struct CatalogDeltaEmitter {
    previous: Option<ProjectionRows>,
    revision: u64,
    offset: i64,
}

impl CatalogDeltaEmitter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn revision(&self) -> u64 {
        self.revision
    }

    /// Forces the next [`Self::emit_batch`] to send a full `baseRevision: 0` baseline
    /// across all 3 tables (`projects`, `sessions`, `metadata`), while keeping `revision`
    /// strictly increasing so `CatalogDelta.swift` accepts the reset.
    pub fn reset(&mut self) {
        self.previous = None;
    }

    /// Computes delta frames + `synced` for `catalog`.
    pub fn emit_batch(
        &mut self,
        catalog: &Catalog,
        offset: i64,
        streams: usize,
    ) -> Result<CatalogPublishBatch, CatalogPublishError> {
        let projects = catalog
            .projects
            .iter()
            .map(serde_json::to_string)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|err| CatalogPublishError::Serialize(err.to_string()))?;
        let sessions = catalog
            .sessions
            .iter()
            .map(serde_json::to_string)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|err| CatalogPublishError::Serialize(err.to_string()))?;
        let metadata = encode_metadata_rows(catalog)?;

        let next = ProjectionRows {
            projects,
            sessions,
            metadata,
        };

        let mut changed: Vec<CatalogDeltaTable> = TABLES
            .iter()
            .copied()
            .filter(|table| match &self.previous {
                None => true,
                Some(prev) => prev.table(*table) != next.table(*table),
            })
            .collect();
        if changed.is_empty() && offset != self.offset {
            changed.push(CatalogDeltaTable::Metadata);
        }

        if changed.is_empty() {
            return Ok(CatalogPublishBatch {
                changed: false,
                revision: self.revision,
                deltas: Vec::new(),
                synced: SyncedEvent {
                    revision: self.revision,
                    streams,
                },
            });
        }

        let new_revision = self.revision.saturating_add(1);
        let base_revision = if self.previous.is_some() {
            self.revision
        } else {
            0
        };
        let now_ms = catalog
            .status_view
            .as_ref()
            .and_then(|sv| sv.get("nowMs"))
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite());

        let mut parts = Vec::new();
        for table in changed {
            let old = self
                .previous
                .as_ref()
                .map(|p| p.table(table))
                .unwrap_or(&[]);
            if let Err(err) = append_table(&mut parts, table, next.table(table), old) {
                self.reset();
                return Err(err);
            }
        }

        let total = parts.len();
        let deltas = parts
            .into_iter()
            .enumerate()
            .map(|(index, part)| CatalogDeltaEvent {
                revision: new_revision,
                base_revision,
                now_ms: if index == 0 { now_ms } else { None },
                index,
                total,
                table: part.table,
                runs: part.runs,
            })
            .collect();

        self.offset = offset;
        self.revision = new_revision;
        self.previous = Some(next);

        Ok(CatalogPublishBatch {
            changed: true,
            revision: new_revision,
            deltas,
            synced: SyncedEvent {
                revision: new_revision,
                streams,
            },
        })
    }

    /// Convenience helper encoding a [`CatalogPublishBatch`] directly into
    /// [`RuntimeEventEnvelope`] items (each `catalogDelta` followed by `synced`).
    pub fn emit_envelopes(
        &mut self,
        generation: u64,
        workspace_id: Option<String>,
        timestamp_ms: Option<u64>,
        catalog: &Catalog,
        offset: i64,
        streams: usize,
    ) -> Result<(bool, Vec<RuntimeEventEnvelope>), CatalogPublishError> {
        let batch = self.emit_batch(catalog, offset, streams)?;
        let mut envelopes = Vec::with_capacity(batch.deltas.len() + 1);
        for delta in &batch.deltas {
            let payload = serde_json::to_value(delta)
                .map_err(|err| CatalogPublishError::Serialize(err.to_string()))?;
            envelopes.push(RuntimeEventEnvelope::for_topic(
                generation,
                RuntimeEventTopic::CatalogDelta,
                workspace_id.clone(),
                timestamp_ms,
                payload,
            ));
        }
        let synced_payload = serde_json::to_value(&batch.synced)
            .map_err(|err| CatalogPublishError::Serialize(err.to_string()))?;
        envelopes.push(RuntimeEventEnvelope::new(
            generation,
            "synced",
            workspace_id,
            timestamp_ms,
            synced_payload,
        ));
        Ok((batch.changed, envelopes))
    }
}

/// Builds a `machinePresence` [`RuntimeEventEnvelope`].
pub fn machine_presence_envelope(
    generation: u64,
    workspace_id: Option<String>,
    timestamp_ms: Option<u64>,
    presence: &MachinePresence,
) -> Result<RuntimeEventEnvelope, serde_json::Error> {
    Ok(RuntimeEventEnvelope::new(
        generation,
        "machinePresence",
        workspace_id,
        timestamp_ms,
        serde_json::to_value(presence)?,
    ))
}

/// Builds a `creationOptionsChanged` [`RuntimeEventEnvelope`].
pub fn creation_options_changed_envelope(
    generation: u64,
    workspace_id: Option<String>,
    timestamp_ms: Option<u64>,
) -> RuntimeEventEnvelope {
    RuntimeEventEnvelope::new(
        generation,
        "creationOptionsChanged",
        workspace_id,
        timestamp_ms,
        Value::Object(serde_json::Map::new()),
    )
}

/// Builds a `syncError` [`RuntimeEventEnvelope`].
pub fn sync_error_envelope(
    generation: u64,
    workspace_id: Option<String>,
    timestamp_ms: Option<u64>,
    reason: SyncErrorReason,
    stream: impl Into<String>,
) -> Result<RuntimeEventEnvelope, serde_json::Error> {
    let payload = SyncErrorEvent {
        reason,
        stream: stream.into(),
    };
    Ok(RuntimeEventEnvelope::new(
        generation,
        "syncError",
        workspace_id,
        timestamp_ms,
        serde_json::to_value(payload)?,
    ))
}
