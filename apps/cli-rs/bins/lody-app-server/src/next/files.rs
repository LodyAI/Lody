//! Bounded local Code Collab v3 adapter for Desktop Next (`nextFiles`).
//!
//! All project browsing, reads, revision-checked saves, and save-status lookups
//! flow through the existing `CodeCollabRpcPort` and `local_roost_choices`.
//! Never touch the filesystem directly, accept arbitrary paths, or blind-retry
//! an unconfirmed save.

use super::{Host, port, wire};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_app::{
    ApplicationService as _, CodeCollabCallContext, CodeCollabRpcPort, CodeCollabTextFormat,
    CodeCollabV3BlockEncoding, CodeCollabV3CommonParams, CodeCollabV3ContextRequest,
    CodeCollabV3InlineRange, CodeCollabV3MessageBudget, CodeCollabV3MessageEncoding,
    CodeCollabV3QueryFileParams, CodeCollabV3QueryKind, CodeCollabV3QueryRequest,
    CodeCollabV3ReadRequest, CodeCollabV3SaveRequest, validate_v3_query_request,
    validate_v3_read_request, validate_v3_save_request,
};
use lody_app_protocol::next::{Error, MESSAGE_BYTES, SessionId};
use lody_ports::code_collab::is_valid_v3_id;
use lody_ports::{VerifiedPrincipal, WorkspaceId, validate_v3_query_request_with_file};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest as _, Sha256};
use std::sync::Arc;

const DEFAULT_ROOT_ID: &str = "main";
const NEXT_FILES_DEFAULT_LIMIT: usize = 32;
const NEXT_FILES_MAX_LIMIT: usize = 64;
const NEXT_FILES_DEFAULT_READ_BYTES: usize = 24 * 1024;
pub(super) const NEXT_FILES_MAX_READ_BYTES: usize = 32 * 1024;

/// Fits any single v3 response inside `MESSAGE_BYTES` (64 KiB) with room for
/// the outer `{ "value": ... }` Desktop Next envelope.
pub(super) const NEXT_FILES_BUDGET: CodeCollabV3MessageBudget = CodeCollabV3MessageBudget {
    max_message_bytes: MESSAGE_BYTES as usize - 1024,
    envelope_overhead_bytes: 512,
    encoding: CodeCollabV3MessageEncoding::PlainJson,
};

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
enum FilesRequest {
    #[serde(rename_all = "camelCase")]
    Projects {
        #[serde(default, deserialize_with = "present_non_null")]
        after: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Context { session_id: SessionId },
    #[serde(rename_all = "camelCase")]
    Dir {
        session_id: SessionId,
        #[serde(default, deserialize_with = "present_non_null")]
        root_id: Option<String>,
        host_instance: String,
        capability_generation: u64,
        path: String,
        #[serde(default, deserialize_with = "present_non_null")]
        limit: Option<usize>,
        #[serde(default, deserialize_with = "present_non_null")]
        cursor: Option<String>,
        #[serde(default, deserialize_with = "present_non_null")]
        if_revision: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Search {
        session_id: SessionId,
        #[serde(default, deserialize_with = "present_non_null")]
        root_id: Option<String>,
        host_instance: String,
        capability_generation: u64,
        q: String,
        #[serde(default, deserialize_with = "present_non_null")]
        limit: Option<usize>,
        #[serde(default, deserialize_with = "present_non_null")]
        cursor: Option<String>,
        #[serde(default, deserialize_with = "present_non_null")]
        if_revision: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    File {
        session_id: SessionId,
        #[serde(default, deserialize_with = "present_non_null")]
        root_id: Option<String>,
        host_instance: String,
        capability_generation: u64,
        path: String,
        #[serde(default, deserialize_with = "present_non_null")]
        known_digest: Option<String>,
        #[serde(default, deserialize_with = "present_non_null")]
        require_digest: Option<bool>,
        #[serde(default, deserialize_with = "present_non_null")]
        locate_line: Option<u64>,
        #[serde(default, deserialize_with = "present_non_null")]
        seek_cursor: Option<String>,
        #[serde(default, deserialize_with = "present_non_null")]
        inline_budget_bytes: Option<usize>,
        #[serde(default, deserialize_with = "present_non_null")]
        inline_range: Option<CodeCollabV3InlineRange>,
    },
    #[serde(rename_all = "camelCase")]
    Read {
        session_id: SessionId,
        #[serde(default, deserialize_with = "present_non_null")]
        root_id: Option<String>,
        host_instance: String,
        capability_generation: u64,
        handle: String,
        offset: u64,
        length: usize,
    },
    #[serde(rename_all = "camelCase")]
    Save {
        session_id: SessionId,
        #[serde(default, deserialize_with = "present_non_null")]
        root_id: Option<String>,
        host_instance: String,
        capability_generation: u64,
        save_id: String,
        path: String,
        expected_version: String,
        base_digest: String,
        new_digest: String,
        raw_bytes: u64,
        #[serde(default, deserialize_with = "present_non_null")]
        format: Option<CodeCollabTextFormat>,
        data: String,
    },
    #[serde(rename_all = "camelCase")]
    SaveBegin {
        session_id: SessionId,
        #[serde(default, deserialize_with = "present_non_null")]
        root_id: Option<String>,
        host_instance: String,
        capability_generation: u64,
        path: String,
        expected_version: String,
        base_digest: String,
        #[serde(default, deserialize_with = "present_non_null")]
        format: Option<CodeCollabTextFormat>,
    },
    #[serde(rename_all = "camelCase")]
    SaveChunk {
        session_id: SessionId,
        save_id: String,
        index: u32,
        data: String,
    },
    #[serde(rename_all = "camelCase")]
    SaveCommit {
        session_id: SessionId,
        save_id: String,
        chunk_count: usize,
    },
    #[serde(rename_all = "camelCase")]
    SaveAbort {
        session_id: SessionId,
        save_id: String,
    },
    #[serde(rename_all = "camelCase")]
    SaveStatus {
        session_id: SessionId,
        #[serde(default, deserialize_with = "present_non_null")]
        root_id: Option<String>,
        host_instance: String,
        capability_generation: u64,
        save_id: String,
    },
}

impl FilesRequest {
    fn session_id(&self) -> Option<&SessionId> {
        match self {
            Self::Projects { .. } => None,
            Self::Context { session_id }
            | Self::Dir { session_id, .. }
            | Self::Search { session_id, .. }
            | Self::File { session_id, .. }
            | Self::Read { session_id, .. }
            | Self::Save { session_id, .. }
            | Self::SaveBegin { session_id, .. }
            | Self::SaveChunk { session_id, .. }
            | Self::SaveCommit { session_id, .. }
            | Self::SaveAbort { session_id, .. }
            | Self::SaveStatus { session_id, .. } => Some(session_id),
        }
    }
}

#[derive(Debug)]
enum PreparedFilesRpc {
    Context(CodeCollabV3ContextRequest),
    Query(CodeCollabV3QueryRequest),
    Read(CodeCollabV3ReadRequest),
    Save(CodeCollabV3SaveRequest),
}

fn bounded_limit(limit: Option<usize>) -> Result<usize, Error> {
    let value = limit.unwrap_or(NEXT_FILES_DEFAULT_LIMIT);
    if value == 0 || value > NEXT_FILES_MAX_LIMIT {
        return Err(Error::InvalidRequest);
    }
    Ok(value)
}

pub(super) fn resolve_root_id(root_id: Option<String>) -> Result<String, Error> {
    match root_id.as_deref() {
        None | Some(DEFAULT_ROOT_ID) => Ok(DEFAULT_ROOT_ID.to_string()),
        Some(_) => Err(Error::InvalidRequest),
    }
}

pub(super) fn sha256_digest(bytes: &[u8]) -> String {
    format!("sha256:{}", hex::encode(Sha256::digest(bytes)))
}

fn prepare_rpc(req: FilesRequest) -> Result<PreparedFilesRpc, Error> {
    match req {
        FilesRequest::Projects { .. }
        | FilesRequest::SaveBegin { .. }
        | FilesRequest::SaveChunk { .. }
        | FilesRequest::SaveCommit { .. }
        | FilesRequest::SaveAbort { .. } => Err(Error::InvalidRequest),
        FilesRequest::Context { session_id } => {
            if !is_valid_v3_id(&session_id.0) {
                return Err(Error::InvalidRequest);
            }
            Ok(PreparedFilesRpc::Context(CodeCollabV3ContextRequest {
                session_id: session_id.0,
            }))
        }
        FilesRequest::Dir {
            session_id,
            root_id,
            host_instance,
            capability_generation,
            path,
            limit,
            cursor,
            if_revision,
        } => {
            let query = CodeCollabV3QueryRequest {
                common: CodeCollabV3CommonParams {
                    session_id: session_id.0,
                    root_id: resolve_root_id(root_id)?,
                    host_instance,
                    capability_generation,
                    limit: Some(bounded_limit(limit)?),
                    cursor,
                    if_revision,
                },
                kind: CodeCollabV3QueryKind::Dir { path },
            };
            if !validate_v3_query_request(&query) {
                return Err(Error::InvalidRequest);
            }
            Ok(PreparedFilesRpc::Query(query))
        }
        FilesRequest::Search {
            session_id,
            root_id,
            host_instance,
            capability_generation,
            q,
            limit,
            cursor,
            if_revision,
        } => {
            let query = CodeCollabV3QueryRequest {
                common: CodeCollabV3CommonParams {
                    session_id: session_id.0,
                    root_id: resolve_root_id(root_id)?,
                    host_instance,
                    capability_generation,
                    limit: Some(bounded_limit(limit)?),
                    cursor,
                    if_revision,
                },
                kind: CodeCollabV3QueryKind::Search { q },
            };
            if !validate_v3_query_request(&query) {
                return Err(Error::InvalidRequest);
            }
            Ok(PreparedFilesRpc::Query(query))
        }
        FilesRequest::File {
            session_id,
            root_id,
            host_instance,
            capability_generation,
            path,
            known_digest,
            require_digest,
            locate_line,
            seek_cursor,
            inline_budget_bytes,
            inline_range,
        } => {
            if inline_budget_bytes.is_some_and(|n| n > NEXT_FILES_MAX_READ_BYTES)
                || inline_range
                    .as_ref()
                    .is_some_and(|r| r.length > NEXT_FILES_MAX_READ_BYTES)
            {
                return Err(Error::InvalidRequest);
            }
            // `locateLine` is mutually exclusive with digest/inline reads in v3.
            let (require_digest, inline_budget_bytes) = if locate_line.is_some() {
                (require_digest, inline_budget_bytes)
            } else {
                (
                    Some(require_digest.unwrap_or(true)),
                    inline_budget_bytes.or_else(|| {
                        inline_range
                            .is_none()
                            .then_some(NEXT_FILES_DEFAULT_READ_BYTES)
                    }),
                )
            };
            let query = CodeCollabV3QueryRequest {
                common: CodeCollabV3CommonParams {
                    session_id: session_id.0,
                    root_id: resolve_root_id(root_id)?,
                    host_instance,
                    capability_generation,
                    limit: None,
                    cursor: None,
                    if_revision: None,
                },
                kind: CodeCollabV3QueryKind::File(Box::new(CodeCollabV3QueryFileParams {
                    path,
                    known_digest,
                    require_digest,
                    locate_line,
                    seek_cursor,
                    accept_encodings: Some(vec![CodeCollabV3BlockEncoding::Raw]),
                    inline_budget_bytes,
                    inline_range,
                    known_keys: None,
                })),
            };
            if !validate_v3_query_request_with_file(&query) {
                return Err(Error::InvalidRequest);
            }
            Ok(PreparedFilesRpc::Query(query))
        }
        FilesRequest::Read {
            session_id,
            root_id,
            host_instance,
            capability_generation,
            handle,
            offset,
            length,
        } => {
            if length == 0 || length > NEXT_FILES_MAX_READ_BYTES {
                return Err(Error::InvalidRequest);
            }
            let read = CodeCollabV3ReadRequest {
                session_id: session_id.0,
                root_id: resolve_root_id(root_id)?,
                host_instance,
                capability_generation,
                handle,
                offset,
                length,
                accept_encodings: Some(vec![CodeCollabV3BlockEncoding::Raw]),
            };
            if !validate_v3_read_request(&read) {
                return Err(Error::InvalidRequest);
            }
            Ok(PreparedFilesRpc::Read(read))
        }
        FilesRequest::Save {
            session_id,
            root_id,
            host_instance,
            capability_generation,
            save_id,
            path,
            expected_version,
            base_digest,
            new_digest,
            raw_bytes,
            format,
            data,
        } => {
            if raw_bytes > NEXT_FILES_MAX_READ_BYTES as u64 {
                return Err(Error::InvalidRequest);
            }
            let decoded = BASE64_STANDARD
                .decode(&data)
                .map_err(|_| Error::InvalidRequest)?;
            if decoded.len() as u64 != raw_bytes || sha256_digest(&decoded) != new_digest {
                return Err(Error::InvalidRequest);
            }
            let save = CodeCollabV3SaveRequest::Single {
                session_id: session_id.0,
                root_id: resolve_root_id(root_id)?,
                host_instance,
                capability_generation,
                save_id,
                path,
                base_version: expected_version,
                base_digest,
                new_digest,
                raw_bytes,
                format,
                data,
            };
            if !validate_v3_save_request(&save) {
                return Err(Error::InvalidRequest);
            }
            Ok(PreparedFilesRpc::Save(save))
        }
        FilesRequest::SaveStatus {
            session_id,
            root_id,
            host_instance,
            capability_generation,
            save_id,
        } => {
            let status = CodeCollabV3SaveRequest::Status {
                session_id: session_id.0,
                root_id: resolve_root_id(root_id)?,
                host_instance,
                capability_generation,
                save_id,
            };
            if !validate_v3_save_request(&status) {
                return Err(Error::InvalidRequest);
            }
            Ok(PreparedFilesRpc::Save(status))
        }
    }
}

fn execute_prepared(
    rpc: Arc<dyn CodeCollabRpcPort>,
    caller: VerifiedPrincipal,
    ws: WorkspaceId,
    prepared: PreparedFilesRpc,
) -> Result<Value, Error> {
    let ctx = CodeCollabCallContext {
        caller: &caller,
        workspace_id: &ws,
        owner_session_id_hint: None,
    };
    match prepared {
        PreparedFilesRpc::Context(req) => {
            serde_json::to_value(rpc.v3_context(ctx, &req).map_err(port)?)
                .map_err(|_| Error::InvalidRequest)
        }
        PreparedFilesRpc::Query(req) => {
            serde_json::to_value(rpc.v3_query(ctx, &req, NEXT_FILES_BUDGET).map_err(port)?)
                .map_err(|_| Error::InvalidRequest)
        }
        PreparedFilesRpc::Read(req) => {
            serde_json::to_value(rpc.v3_read(ctx, &req, NEXT_FILES_BUDGET).map_err(port)?)
                .map_err(|_| Error::InvalidRequest)
        }
        // Single-shot dispatch: never retry on error/timeout; caller reconciles via `saveStatus`.
        PreparedFilesRpc::Save(req) => {
            let expected_single = match &req {
                CodeCollabV3SaveRequest::Single {
                    base_digest,
                    new_digest,
                    raw_bytes,
                    ..
                } => Some((base_digest.clone(), new_digest.clone(), *raw_bytes)),
                _ => None,
            };
            let mut val =
                serde_json::to_value(rpc.v3_save(ctx, &req, NEXT_FILES_BUDGET).map_err(port)?)
                    .map_err(|_| Error::InvalidRequest)?;
            redact_status_internal_fields(&mut val);
            if let Some((base_digest, new_digest, raw_bytes)) = expected_single
                && !single_save_reply_matches(&val, &base_digest, &new_digest, raw_bytes)
            {
                return Ok(serde_json::json!({ "status": "unknown" }));
            }
            Ok(val)
        }
    }
}

fn single_save_reply_matches(
    value: &Value,
    base_digest: &str,
    new_digest: &str,
    raw_bytes: u64,
) -> bool {
    match value.get("status").and_then(Value::as_str) {
        Some("ok") => {
            value
                .get("version")
                .and_then(Value::as_str)
                .is_some_and(|v| !v.is_empty())
                && value.get("digest").and_then(Value::as_str) == Some(new_digest)
                && value.get("rawBytes").and_then(Value::as_u64) == Some(raw_bytes)
        }
        Some("conflict") => value.get("baseDigest").and_then(Value::as_str) == Some(base_digest),
        _ => true,
    }
}

/// Never expose raw daemon `uploadId` or internal chunk bitmaps to the renderer.
fn redact_status_internal_fields(value: &mut Value) {
    if let Some(obj) = value.as_object_mut() {
        obj.remove("uploadId");
        obj.remove("receivedBitmap");
    }
}

impl Host {
    /// Builds a synchronous owner + session-visibility check for blocking save phases.
    fn save_authorizer(&self, sid: SessionId) -> impl Fn() -> Result<(), Error> + Send + 'static {
        let owner = self.owner.clone();
        let server = self.server.clone();
        let meta = self.meta.clone();
        let cancel = self.cancel.clone();
        move || {
            if cancel.is_cancelled() {
                return Err(Error::Closed);
            }
            let machine = server
                .agent_subsystem
                .active_machine_id()
                .ok_or(Error::Busy)?;
            let (cur_ws, cur_user) = lody_entry::default_session_scope(&server.data_dir, &machine)
                .ok_or(Error::Unauthorized)?;
            if cur_ws != owner.ws || cur_user != owner.user || machine != owner.machine.0 {
                return Err(Error::Unauthorized);
            }
            let (_, session_meta) = meta.session(&sid.0).map_err(port)?;
            let session_meta = session_meta.ok_or(Error::Unauthorized)?;
            if !super::list::visible(&sid.0, &session_meta, &owner.user.0, &owner.machine.0) {
                return Err(Error::Unauthorized);
            }
            Ok(())
        }
    }

    /// Handles bounded local Code Collab v3 requests (`nextFiles`).
    pub(super) async fn files(&self, data: Value) -> Result<Value, Error> {
        let req: FilesRequest = serde_json::from_value(data).map_err(|_| Error::InvalidRequest)?;
        self.verify().await?;
        let value = match req {
            FilesRequest::Projects { after } => {
                let runtime = self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .ok_or(Error::Busy)?;
                let caller = self.caller();
                let machine = self.owner.machine.clone();
                let ws = self.owner.ws.clone();
                let cancel = self.cancel.clone();
                tokio::task::spawn_blocking(move || {
                    if cancel.is_cancelled() {
                        return Err(Error::Closed);
                    }
                    runtime
                        .local_roost_choices(&caller, &machine, &ws, "project", after.as_deref())
                        .map_err(port)
                })
                .await
                .map_err(|_| Error::Unconfirmed)??
            }
            FilesRequest::SaveBegin {
                session_id,
                root_id,
                host_instance,
                capability_generation,
                path,
                expected_version,
                base_digest,
                format,
            } => {
                let meta = self.session(&session_id)?;
                if lody_app::local_roost::archived(&meta) {
                    return Err(Error::Unauthorized);
                }
                self.saves.begin(
                    &self.owner,
                    super::save::SaveBeginParams {
                        session_id,
                        root_id,
                        host_instance,
                        capability_generation,
                        path,
                        expected_version,
                        base_digest,
                        format,
                    },
                )?
            }
            FilesRequest::SaveChunk {
                session_id,
                save_id,
                index,
                data,
            } => {
                self.session(&session_id)?;
                self.saves
                    .stage_chunk(&self.owner, &session_id, &save_id, index, &data)?
            }
            FilesRequest::SaveCommit {
                session_id,
                save_id,
                chunk_count,
            } => {
                self.session(&session_id)?;
                // Check runtime availability before draining staged chunks so a transient
                // unavailable runtime never wedges `saveId` in `Committing`.
                let runtime = self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .ok_or(Error::Busy)?;
                let rpc = runtime.code_collab_rpc().ok_or(Error::Unsupported)?;
                let plan =
                    self.saves
                        .take_for_commit(&self.owner, &session_id, &save_id, chunk_count)?;
                let caller = self.caller();
                let ws = self.owner.ws.clone();
                let saves = self.saves.clone();
                let authorize = self.save_authorizer(plan.binding.session_id.clone());
                tokio::task::spawn_blocking(move || {
                    super::save::execute_commit(&saves, rpc, caller, ws, plan, authorize)
                })
                .await
                .map_err(|_| Error::Unconfirmed)??
            }
            FilesRequest::SaveAbort {
                session_id,
                save_id,
            } => {
                self.session(&session_id)?;
                match self
                    .saves
                    .take_for_abort(&self.owner, &session_id, &save_id)?
                {
                    super::save::AbortAction::ClearedLocal => {
                        serde_json::json!({ "outcome": "aborted", "saveId": save_id })
                    }
                    super::save::AbortAction::Remote(target) => {
                        let runtime = self
                            .server
                            .agent_subsystem
                            .active_runtime()
                            .ok_or(Error::Busy)?;
                        let rpc = runtime.code_collab_rpc().ok_or(Error::Unsupported)?;
                        let caller = self.caller();
                        let ws = self.owner.ws.clone();
                        let saves = self.saves.clone();
                        let authorize = self.save_authorizer(target.binding.session_id.clone());
                        tokio::task::spawn_blocking(move || {
                            super::save::execute_abort(&saves, rpc, caller, ws, *target, authorize)
                        })
                        .await
                        .map_err(|_| Error::Unconfirmed)??
                    }
                    super::save::AbortAction::Unknown => {
                        serde_json::json!({ "outcome": "unknown", "saveId": save_id })
                    }
                    super::save::AbortAction::Missing => return Err(Error::Stale),
                }
            }
            other => {
                let status_meta = match &other {
                    FilesRequest::SaveStatus {
                        session_id,
                        save_id,
                        ..
                    } => Some((session_id.clone(), save_id.clone())),
                    _ => None,
                };
                let sid = other.session_id().ok_or(Error::InvalidRequest)?.clone();
                self.session(&sid)?;
                let prepared = prepare_rpc(other)?;
                if let PreparedFilesRpc::Save(save_req) = &prepared {
                    match save_req {
                        CodeCollabV3SaveRequest::Single { save_id, .. } => {
                            self.saves
                                .ensure_not_conflicting(&self.owner, &sid, save_id)?;
                        }
                        CodeCollabV3SaveRequest::Status {
                            root_id,
                            host_instance,
                            capability_generation,
                            save_id,
                            ..
                        } => {
                            self.saves.verify_status_binding(
                                &self.owner,
                                &sid,
                                save_id,
                                root_id,
                                host_instance,
                                *capability_generation,
                            )?;
                        }
                        _ => {}
                    }
                }
                let runtime = self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .ok_or(Error::Busy)?;
                let rpc = runtime.code_collab_rpc().ok_or(Error::Unsupported)?;
                let authorize = self.save_authorizer(sid);
                let caller = self.caller();
                let ws = self.owner.ws.clone();
                let result = tokio::task::spawn_blocking(move || {
                    authorize()?;
                    execute_prepared(rpc, caller, ws, prepared)
                })
                .await
                .map_err(|_| Error::Unconfirmed)??;
                if let Some((status_sid, status_save_id)) = status_meta
                    && matches!(
                        result.get("status").and_then(Value::as_str),
                        Some("ok" | "conflict" | "aborted" | "upload_expired")
                    )
                {
                    self.saves
                        .release_if_terminal(&self.owner, &status_sid, &status_save_id);
                }
                result
            }
        };
        self.verify().await?;
        wire(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_app::{
        CodeCollabV3ContextResponse, CodeCollabV3DiskState, CodeCollabV3QueryResponse,
        CodeCollabV3SaveResponse,
    };
    use lody_ports::{
        CodeCollabFileIndexSnapshot, CodeCollabListDirOk, CodeCollabOpenTextOk,
        CodeCollabRpcResult, CodeCollabSaveConflictReason, CodeCollabSearchFilesOk, PortError,
        PortErrorKind, PortResult, UserId,
    };
    use parking_lot::Mutex;
    use serde_json::json;

    const HOST_HEX: &str = "0123456789abcdef0123456789abcdef";
    const SAVE_HEX: &str = "fedcba9876543210fedcba9876543210";

    #[derive(Default)]
    struct RecordedCalls {
        budgets: Vec<CodeCollabV3MessageBudget>,
        queries: Vec<CodeCollabV3QueryRequest>,
        saves: Vec<CodeCollabV3SaveRequest>,
        fail_next_save: bool,
        save_response: Option<CodeCollabV3SaveResponse>,
    }

    struct MockCodeCollabRpc {
        calls: Arc<Mutex<RecordedCalls>>,
    }

    impl CodeCollabRpcPort for MockCodeCollabRpc {
        fn get_file_index(
            &self,
            _caller: &VerifiedPrincipal,
            _workspace_id: &WorkspaceId,
            _session_id: &SessionId,
            _owner_session_id_hint: Option<&str>,
            _root_id: Option<&str>,
        ) -> PortResult<CodeCollabRpcResult<CodeCollabFileIndexSnapshot>> {
            Err(PortError::new(
                PortErrorKind::Forbidden,
                "legacy v2 get_file_index must not be called by nextFiles",
            ))
        }

        fn list_dir(
            &self,
            _caller: &VerifiedPrincipal,
            _workspace_id: &WorkspaceId,
            _session_id: &SessionId,
            _owner_session_id_hint: Option<&str>,
            _root_id: Option<&str>,
            _path: &str,
            _limit: Option<usize>,
            _cursor: Option<&str>,
        ) -> PortResult<CodeCollabRpcResult<CodeCollabListDirOk>> {
            Err(PortError::new(
                PortErrorKind::Forbidden,
                "legacy v2 list_dir must not be called by nextFiles",
            ))
        }

        fn search_files(
            &self,
            _caller: &VerifiedPrincipal,
            _workspace_id: &WorkspaceId,
            _session_id: &SessionId,
            _owner_session_id_hint: Option<&str>,
            _root_id: Option<&str>,
            _query: &str,
            _limit: Option<usize>,
        ) -> PortResult<CodeCollabRpcResult<CodeCollabSearchFilesOk>> {
            Err(PortError::new(
                PortErrorKind::Forbidden,
                "legacy v2 search_files must not be called by nextFiles",
            ))
        }

        fn open_text(
            &self,
            _caller: &VerifiedPrincipal,
            _workspace_id: &WorkspaceId,
            _session_id: &SessionId,
            _owner_session_id_hint: Option<&str>,
            _root_id: Option<&str>,
            _path: &str,
        ) -> PortResult<CodeCollabRpcResult<CodeCollabOpenTextOk>> {
            Err(PortError::new(
                PortErrorKind::Forbidden,
                "legacy v2 open_text must not be called by nextFiles",
            ))
        }

        fn v3_context(
            &self,
            ctx: CodeCollabCallContext<'_>,
            _req: &CodeCollabV3ContextRequest,
        ) -> PortResult<CodeCollabV3ContextResponse> {
            assert!(matches!(ctx.caller, VerifiedPrincipal::LocalHost { .. }));
            assert!(ctx.owner_session_id_hint.is_none());
            Ok(CodeCollabV3ContextResponse::ok(
                HOST_HEX,
                1,
                lody_app::CodeCollabV3Capabilities::default(),
            ))
        }

        fn v3_query(
            &self,
            ctx: CodeCollabCallContext<'_>,
            req: &CodeCollabV3QueryRequest,
            budget: CodeCollabV3MessageBudget,
        ) -> PortResult<CodeCollabV3QueryResponse> {
            assert!(matches!(ctx.caller, VerifiedPrincipal::LocalHost { .. }));
            assert!(ctx.owner_session_id_hint.is_none());
            let mut calls = self.calls.lock();
            calls.budgets.push(budget);
            calls.queries.push(req.clone());
            Ok(CodeCollabV3QueryResponse::error(
                lody_app::CodeCollabV3ErrorCode::FileNotFound,
            ))
        }

        fn v3_save(
            &self,
            ctx: CodeCollabCallContext<'_>,
            req: &CodeCollabV3SaveRequest,
            budget: CodeCollabV3MessageBudget,
        ) -> PortResult<CodeCollabV3SaveResponse> {
            assert!(matches!(ctx.caller, VerifiedPrincipal::LocalHost { .. }));
            assert!(ctx.owner_session_id_hint.is_none());
            let mut calls = self.calls.lock();
            calls.budgets.push(budget);
            calls.saves.push(req.clone());
            if calls.fail_next_save {
                calls.fail_next_save = false;
                return Err(PortError::new(PortErrorKind::Unavailable, "dropped reply"));
            }
            Ok(calls
                .save_response
                .take()
                .unwrap_or_else(CodeCollabV3SaveResponse::unknown))
        }
    }

    #[test]
    fn budget_fits_next_frame_and_rejects_null_unknown_traversal_and_bad_digest() {
        assert!(NEXT_FILES_BUDGET.max_message_bytes + 512 <= MESSAGE_BYTES as usize);
        let body = b"hello next";
        let encoded = BASE64_STANDARD.encode(body);
        let good_digest = sha256_digest(body);

        for invalid in [
            json!({ "op": "exec", "sessionId": "s1" }),
            json!({ "op": "dir", "sessionId": "s1", "rootId": null, "hostInstance": HOST_HEX, "capabilityGeneration": 1, "path": "" }),
            json!({ "op": "dir", "sessionId": "s1", "rootId": "member:alice", "hostInstance": HOST_HEX, "capabilityGeneration": 1, "path": "" }),
            json!({ "op": "dir", "sessionId": "s1", "hostInstance": HOST_HEX, "capabilityGeneration": 1, "path": "../secret" }),
            json!({ "op": "dir", "sessionId": "s1", "hostInstance": HOST_HEX, "capabilityGeneration": 1, "path": "/etc/passwd" }),
            json!({ "op": "dir", "sessionId": "s1", "hostInstance": HOST_HEX, "capabilityGeneration": 1, "path": "src", "limit": 65 }),
            json!({ "op": "dir", "sessionId": "s1", "hostInstance": HOST_HEX, "capabilityGeneration": 1, "path": "src", "cursor": "c1", "ifRevision": "r1" }),
            json!({ "op": "file", "sessionId": "s1", "hostInstance": HOST_HEX, "capabilityGeneration": 1, "path": ".git/config" }),
            json!({ "op": "read", "sessionId": "s1", "hostInstance": HOST_HEX, "capabilityGeneration": 1, "handle": "h1", "offset": 0, "length": NEXT_FILES_MAX_READ_BYTES + 1 }),
            json!({ "op": "save", "sessionId": "s1", "hostInstance": HOST_HEX, "capabilityGeneration": 1, "saveId": SAVE_HEX, "path": "a.txt", "expectedVersion": "v1", "baseDigest": good_digest, "newDigest": good_digest, "rawBytes": body.len() + 1, "data": encoded }),
            json!({ "op": "save", "sessionId": "s1", "hostInstance": HOST_HEX, "capabilityGeneration": 1, "saveId": SAVE_HEX, "path": "a.txt", "expectedVersion": "v1", "baseDigest": good_digest, "newDigest": "sha256:0000000000000000000000000000000000000000000000000000000000000000", "rawBytes": body.len(), "data": encoded }),
        ] {
            let parsed = serde_json::from_value::<FilesRequest>(invalid);
            let res = parsed
                .map_err(|_| Error::InvalidRequest)
                .and_then(prepare_rpc);
            assert_eq!(res.unwrap_err(), Error::InvalidRequest);
        }
    }

    #[test]
    fn maps_expected_version_save_conflict_status_and_never_retries_on_error() {
        let calls = Arc::new(Mutex::new(RecordedCalls::default()));
        let rpc: Arc<dyn CodeCollabRpcPort> = Arc::new(MockCodeCollabRpc {
            calls: Arc::clone(&calls),
        });
        let caller = VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId("local:owner".to_string())),
        };
        let ws = WorkspaceId("lw_test".to_string());

        // `file` defaults to `requireDigest=true`, raw-only, bounded inline budget.
        let file_req: FilesRequest = serde_json::from_value(json!({
            "op": "file",
            "sessionId": "s1",
            "hostInstance": HOST_HEX,
            "capabilityGeneration": 1,
            "path": "src/main.rs"
        }))
        .expect("file req");
        let _ = execute_prepared(
            Arc::clone(&rpc),
            caller.clone(),
            ws.clone(),
            prepare_rpc(file_req).expect("prepare file"),
        )
        .expect("file rpc");
        let captured_query = calls.lock().queries.pop().expect("recorded query");
        match captured_query.kind {
            CodeCollabV3QueryKind::File(params) => {
                assert_eq!(params.require_digest, Some(true));
                assert_eq!(
                    params.inline_budget_bytes,
                    Some(NEXT_FILES_DEFAULT_READ_BYTES)
                );
                assert_eq!(
                    params.accept_encodings,
                    Some(vec![CodeCollabV3BlockEncoding::Raw])
                );
            }
            other => panic!("expected file query, got {other:?}"),
        }

        // `save` with dropped reply must execute exactly once and return Error::Busy.
        let body = b"updated";
        let data = BASE64_STANDARD.encode(body);
        let digest = sha256_digest(body);
        let save_req: FilesRequest = serde_json::from_value(json!({
            "op": "save",
            "sessionId": "s1",
            "hostInstance": HOST_HEX,
            "capabilityGeneration": 1,
            "saveId": SAVE_HEX,
            "path": "src/main.rs",
            "expectedVersion": "v2-9",
            "baseDigest": digest,
            "newDigest": digest,
            "rawBytes": body.len(),
            "data": data
        }))
        .expect("save req");
        calls.lock().fail_next_save = true;
        let err = execute_prepared(
            Arc::clone(&rpc),
            caller.clone(),
            ws.clone(),
            prepare_rpc(save_req).expect("prepare save"),
        )
        .expect_err("dropped save reply");
        // A dropped save reply has an unknown write outcome and must stay non-retryable Unconfirmed.
        assert_eq!(err, Error::Unconfirmed);
        assert_eq!(calls.lock().saves.len(), 1);
        match &calls.lock().saves[0] {
            CodeCollabV3SaveRequest::Single {
                base_version,
                save_id,
                ..
            } => {
                assert_eq!(base_version, "v2-9");
                assert_eq!(save_id, SAVE_HEX);
            }
            other => panic!("expected Single save, got {other:?}"),
        }

        // Reconcile via `saveStatus`: returns Conflict verbatim without resending.
        calls.lock().save_response = Some(CodeCollabV3SaveResponse::conflict(
            CodeCollabSaveConflictReason::DigestMismatch,
            digest.clone(),
            Some(digest.clone()),
            CodeCollabV3DiskState::ReadableText,
            None,
        ));
        let status_req: FilesRequest = serde_json::from_value(json!({
            "op": "saveStatus",
            "sessionId": "s1",
            "hostInstance": HOST_HEX,
            "capabilityGeneration": 1,
            "saveId": SAVE_HEX
        }))
        .expect("status req");
        let status_val = execute_prepared(
            Arc::clone(&rpc),
            caller.clone(),
            ws.clone(),
            prepare_rpc(status_req).expect("prepare status"),
        )
        .expect("status rpc");
        assert_eq!(status_val["status"], "conflict");

        // Internal `uploadId` and `receivedBitmap` must never reach the renderer.
        calls.lock().save_response = Some(CodeCollabV3SaveResponse::uploading(
            "secret-upload-id".to_string(),
            NEXT_FILES_MAX_READ_BYTES,
            1234,
            "AQ==".to_string(),
        ));
        let uploading_req: FilesRequest = serde_json::from_value(json!({
            "op": "saveStatus",
            "sessionId": "s1",
            "hostInstance": HOST_HEX,
            "capabilityGeneration": 1,
            "saveId": SAVE_HEX
        }))
        .expect("uploading status req");
        let uploading_val = execute_prepared(
            Arc::clone(&rpc),
            caller.clone(),
            ws.clone(),
            prepare_rpc(uploading_req).expect("prepare uploading status"),
        )
        .expect("uploading status rpc");
        assert_eq!(uploading_val["status"], "uploading");
        assert!(uploading_val.get("uploadId").is_none());
        assert!(uploading_val.get("receivedBitmap").is_none());

        // Single save redacts internal fields and downgrades mismatched `ok` receipts to `unknown`.
        calls.lock().save_response = Some(CodeCollabV3SaveResponse::ok(
            "v3".to_string(),
            sha256_digest(b"different"),
            body.len() as u64,
        ));
        let bad_single_req: FilesRequest = serde_json::from_value(json!({
            "op": "save",
            "sessionId": "s1",
            "hostInstance": HOST_HEX,
            "capabilityGeneration": 1,
            "saveId": SAVE_HEX,
            "path": "src/main.rs",
            "expectedVersion": "v2-9",
            "baseDigest": digest,
            "newDigest": digest,
            "rawBytes": body.len(),
            "data": data
        }))
        .expect("bad single req");
        let bad_single_val = execute_prepared(
            Arc::clone(&rpc),
            caller.clone(),
            ws.clone(),
            prepare_rpc(bad_single_req).expect("prepare bad single"),
        )
        .expect("bad single rpc");
        assert_eq!(bad_single_val["status"], "unknown");

        calls.lock().save_response = Some(CodeCollabV3SaveResponse::aborted(
            "secret-upload-id".to_string(),
        ));
        let aborted_single_req: FilesRequest = serde_json::from_value(json!({
            "op": "save",
            "sessionId": "s1",
            "hostInstance": HOST_HEX,
            "capabilityGeneration": 1,
            "saveId": SAVE_HEX,
            "path": "src/main.rs",
            "expectedVersion": "v2-9",
            "baseDigest": digest,
            "newDigest": digest,
            "rawBytes": body.len(),
            "data": data
        }))
        .expect("aborted single req");
        let aborted_single_val = execute_prepared(
            rpc,
            caller,
            ws,
            prepare_rpc(aborted_single_req).expect("prepare aborted single"),
        )
        .expect("aborted single rpc");
        assert_eq!(aborted_single_val["status"], "aborted");
        assert!(aborted_single_val.get("uploadId").is_none());

        assert_eq!(calls.lock().saves.len(), 5);
        assert!(matches!(
            calls.lock().saves[1],
            CodeCollabV3SaveRequest::Status { .. }
        ));
        assert!(
            calls
                .lock()
                .budgets
                .iter()
                .all(|b| b.max_message_bytes == NEXT_FILES_BUDGET.max_message_bytes)
        );
    }
}
