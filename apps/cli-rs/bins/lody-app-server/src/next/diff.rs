//! Bounded local Code Collab v3 diff adapter for Desktop Next (`nextDiff`).
//!
//! Reuses the existing `CodeCollabRpcPort` (`v3_context`, `v3_diff`, `v3_diff_read`)
//! and `NEXT_FILES_BUDGET` (`MESSAGE_BYTES - 1024`). Never reads the filesystem
//! directly, accepts absolute/traversal paths, fetches full diffs, or blind-retries.
//!
//! Wiring in `next/mod.rs`:
//! - `mod diff;`
//! - `"nextDiff" => self.diff(request).await,` (inside `Host::run`)

use super::files::{NEXT_FILES_BUDGET, NEXT_FILES_MAX_READ_BYTES, resolve_root_id};
use super::{Host, port, wire};
use lody_app::{
    ApplicationService as _, CodeCollabCallContext, CodeCollabRpcPort, CodeCollabV3BlockEncoding,
    CodeCollabV3ContextRequest, CodeCollabV3DiffReadItem, CodeCollabV3DiffReadRequest,
    CodeCollabV3DiffRequest, CodeCollabV3DiffSource,
};
use lody_app_protocol::next::{Error, SessionId};
use lody_ports::code_collab::is_valid_v3_id;
use lody_ports::{
    CODE_COLLAB_V3_MAX_DIFF_PATHS, CODE_COLLAB_V3_MAX_DIFF_READS, VerifiedPrincipal, WorkspaceId,
    validate_v3_diff_read_request, validate_v3_diff_request_extended,
};
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;

const NEXT_DIFF_DEFAULT_LIMIT: usize = 32;
const NEXT_DIFF_MAX_LIMIT: usize = 64;
const NEXT_DIFF_DEFAULT_INLINE_BYTES: usize = 24 * 1024;

/// Optional request fields may be omitted, never sent as `null`.
fn present_non_null<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum DiffRequest {
    #[serde(rename_all = "camelCase")]
    Context { session_id: SessionId },
    #[serde(rename_all = "camelCase")]
    List {
        session_id: SessionId,
        #[serde(default, deserialize_with = "present_non_null")]
        root_id: Option<String>,
        host_instance: String,
        capability_generation: u64,
        source: CodeCollabV3DiffSource,
        #[serde(default, deserialize_with = "present_non_null")]
        limit: Option<usize>,
        #[serde(default, deserialize_with = "present_non_null")]
        cursor: Option<String>,
        #[serde(default, deserialize_with = "present_non_null")]
        if_revision: Option<String>,
        #[serde(default, deserialize_with = "present_non_null")]
        focus_path: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Detail {
        session_id: SessionId,
        #[serde(default, deserialize_with = "present_non_null")]
        root_id: Option<String>,
        host_instance: String,
        capability_generation: u64,
        source: CodeCollabV3DiffSource,
        comparison_id: String,
        path: String,
        #[serde(default, deserialize_with = "present_non_null")]
        cursor: Option<String>,
        #[serde(default, deserialize_with = "present_non_null")]
        inline_budget_bytes: Option<usize>,
        #[serde(default, deserialize_with = "present_non_null")]
        known_keys: Option<Vec<String>>,
    },
    #[serde(rename_all = "camelCase")]
    Batch {
        session_id: SessionId,
        #[serde(default, deserialize_with = "present_non_null")]
        root_id: Option<String>,
        host_instance: String,
        capability_generation: u64,
        source: CodeCollabV3DiffSource,
        comparison_id: String,
        paths: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    Read {
        session_id: SessionId,
        #[serde(default, deserialize_with = "present_non_null")]
        root_id: Option<String>,
        host_instance: String,
        capability_generation: u64,
        comparison_id: String,
        reads: Vec<CodeCollabV3DiffReadItem>,
    },
}

impl DiffRequest {
    fn session_id(&self) -> &SessionId {
        match self {
            Self::Context { session_id }
            | Self::List { session_id, .. }
            | Self::Detail { session_id, .. }
            | Self::Batch { session_id, .. }
            | Self::Read { session_id, .. } => session_id,
        }
    }
}

#[derive(Debug)]
enum PreparedDiffRpc {
    Context(CodeCollabV3ContextRequest),
    Diff(CodeCollabV3DiffRequest),
    Read(CodeCollabV3DiffReadRequest),
}

fn bounded_limit(limit: Option<usize>) -> Result<usize, Error> {
    let value = limit.unwrap_or(NEXT_DIFF_DEFAULT_LIMIT);
    if value == 0 || value > NEXT_DIFF_MAX_LIMIT {
        return Err(Error::InvalidRequest);
    }
    Ok(value)
}

fn prepare_rpc(req: DiffRequest) -> Result<PreparedDiffRpc, Error> {
    match req {
        DiffRequest::Context { session_id } => {
            if !is_valid_v3_id(&session_id.0) {
                return Err(Error::InvalidRequest);
            }
            Ok(PreparedDiffRpc::Context(CodeCollabV3ContextRequest {
                session_id: session_id.0,
            }))
        }
        DiffRequest::List {
            session_id,
            root_id,
            host_instance,
            capability_generation,
            source,
            limit,
            cursor,
            if_revision,
            focus_path,
        } => {
            let accept_encodings = focus_path
                .is_some()
                .then_some(vec![CodeCollabV3BlockEncoding::Raw]);
            let inline_budget_bytes = (focus_path.is_some() && cursor.is_none())
                .then_some(NEXT_DIFF_DEFAULT_INLINE_BYTES);
            let diff = CodeCollabV3DiffRequest {
                session_id: session_id.0,
                root_id: resolve_root_id(root_id)?,
                host_instance,
                capability_generation,
                limit: Some(bounded_limit(limit)?),
                cursor,
                if_revision,
                source,
                comparison_id: None,
                focus_path,
                path: None,
                paths: None,
                inline_budget_bytes,
                known_keys: None,
                accept_encodings,
            };
            validate_v3_diff_request_extended(&diff).map_err(|_| Error::InvalidRequest)?;
            Ok(PreparedDiffRpc::Diff(diff))
        }
        DiffRequest::Detail {
            session_id,
            root_id,
            host_instance,
            capability_generation,
            source,
            comparison_id,
            path,
            cursor,
            inline_budget_bytes,
            known_keys,
        } => {
            if inline_budget_bytes.is_some_and(|n| n > NEXT_FILES_MAX_READ_BYTES) {
                return Err(Error::InvalidRequest);
            }
            let effective_inline = if cursor.is_some() {
                if inline_budget_bytes.is_some() || known_keys.is_some() {
                    return Err(Error::InvalidRequest);
                }
                None
            } else {
                inline_budget_bytes.or(Some(NEXT_DIFF_DEFAULT_INLINE_BYTES))
            };
            let diff = CodeCollabV3DiffRequest {
                session_id: session_id.0,
                root_id: resolve_root_id(root_id)?,
                host_instance,
                capability_generation,
                limit: None,
                cursor,
                if_revision: None,
                source,
                comparison_id: Some(comparison_id),
                focus_path: None,
                path: Some(path),
                paths: None,
                inline_budget_bytes: effective_inline,
                known_keys,
                accept_encodings: Some(vec![CodeCollabV3BlockEncoding::Raw]),
            };
            validate_v3_diff_request_extended(&diff).map_err(|_| Error::InvalidRequest)?;
            Ok(PreparedDiffRpc::Diff(diff))
        }
        DiffRequest::Batch {
            session_id,
            root_id,
            host_instance,
            capability_generation,
            source,
            comparison_id,
            paths,
        } => {
            if paths.is_empty() || paths.len() > CODE_COLLAB_V3_MAX_DIFF_PATHS {
                return Err(Error::InvalidRequest);
            }
            let diff = CodeCollabV3DiffRequest {
                session_id: session_id.0,
                root_id: resolve_root_id(root_id)?,
                host_instance,
                capability_generation,
                limit: None,
                cursor: None,
                if_revision: None,
                source,
                comparison_id: Some(comparison_id),
                focus_path: None,
                path: None,
                paths: Some(paths),
                inline_budget_bytes: None,
                known_keys: None,
                accept_encodings: Some(vec![CodeCollabV3BlockEncoding::Raw]),
            };
            validate_v3_diff_request_extended(&diff).map_err(|_| Error::InvalidRequest)?;
            Ok(PreparedDiffRpc::Diff(diff))
        }
        DiffRequest::Read {
            session_id,
            root_id,
            host_instance,
            capability_generation,
            comparison_id,
            reads,
        } => {
            if reads.is_empty() || reads.len() > CODE_COLLAB_V3_MAX_DIFF_READS {
                return Err(Error::InvalidRequest);
            }
            let mut total = 0usize;
            for item in &reads {
                total = total
                    .checked_add(item.length)
                    .ok_or(Error::InvalidRequest)?;
                if item.length == 0 || total > NEXT_FILES_MAX_READ_BYTES {
                    return Err(Error::InvalidRequest);
                }
            }
            let read = CodeCollabV3DiffReadRequest {
                session_id: session_id.0,
                root_id: resolve_root_id(root_id)?,
                host_instance,
                capability_generation,
                comparison_id,
                reads,
                accept_encodings: Some(vec![CodeCollabV3BlockEncoding::Raw]),
            };
            validate_v3_diff_read_request(&read).map_err(|_| Error::InvalidRequest)?;
            Ok(PreparedDiffRpc::Read(read))
        }
    }
}

fn execute_prepared(
    rpc: Arc<dyn CodeCollabRpcPort>,
    caller: VerifiedPrincipal,
    ws: WorkspaceId,
    prepared: PreparedDiffRpc,
) -> Result<Value, Error> {
    let ctx = CodeCollabCallContext {
        caller: &caller,
        workspace_id: &ws,
        owner_session_id_hint: None,
    };
    match prepared {
        PreparedDiffRpc::Context(req) => {
            serde_json::to_value(rpc.v3_context(ctx, &req).map_err(port)?)
                .map_err(|_| Error::InvalidRequest)
        }
        PreparedDiffRpc::Diff(req) => {
            serde_json::to_value(rpc.v3_diff(ctx, &req, NEXT_FILES_BUDGET).map_err(port)?)
                .map_err(|_| Error::InvalidRequest)
        }
        PreparedDiffRpc::Read(req) => serde_json::to_value(
            rpc.v3_diff_read(ctx, &req, NEXT_FILES_BUDGET)
                .map_err(port)?,
        )
        .map_err(|_| Error::InvalidRequest),
    }
}

impl Host {
    /// Handles bounded local Code Collab v3 diff requests (`nextDiff`).
    pub(super) async fn diff(&self, data: Value) -> Result<Value, Error> {
        let req: DiffRequest = serde_json::from_value(data).map_err(|_| Error::InvalidRequest)?;
        let sid = req.session_id().clone();
        self.verify().await?;
        self.session(&sid)?;
        let prepared = prepare_rpc(req)?;
        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        let rpc = runtime.code_collab_rpc().ok_or(Error::Unsupported)?;
        let caller = self.caller();
        let ws = self.owner.ws.clone();
        let cancel = self.cancel.clone();
        let value = tokio::task::spawn_blocking(move || {
            if cancel.is_cancelled() {
                return Err(Error::Closed);
            }
            execute_prepared(rpc, caller, ws, prepared)
        })
        .await
        .map_err(|_| Error::Unconfirmed)??;
        self.verify().await?;
        self.session(&sid)?;
        wire(value)
    }
}

#[cfg(test)]
#[path = "diff_tests.rs"]
mod tests;
