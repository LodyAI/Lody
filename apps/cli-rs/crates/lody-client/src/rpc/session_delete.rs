//! Permanent session deletion authorization guard shared across all Rust deletion entry points.
//!
//! Enforces the permanent-deletion rule:
//! - Local-only workspaces have no restriction.
//! - Only the conversation's owner, the workspace owner, and workspace admins may delete
//!   permanently.
//! - Verified workspace owners and admins do not need access to the computer or project the
//!   conversation ran on; plain members and unknown roles still do.
//! - A contained tab or side chat follows the owner of its main conversation.
//! - A conversation with no recorded owner can be deleted only by workspace owner or admins.
//! - An unknown or malformed role counts as not admin. In an encrypted workspace, only the role
//!   verified from the local member ledger is used (never a server-reported role); locked, halted,
//!   revoked, sealing-held, or stale-key states count as unknown.
//! - Remote role and visibility facts are fetched once before the local Meta read/commit loop
//!   (never inside a CAS retry loop), with a live pre-write role re-read right before entering
//!   the local row-conditioned commit (`FlockReadMany` + `FlockBatchConditional`).
//! - Transient / offline verification failures return retryable
//!   `session_delete_verify_unavailable` instead of `session_delete_denied`.
//! - Multi-target deletions are all-or-nothing: if any target is not allowed, nothing is deleted.

use std::collections::{HashMap, HashSet};

use lody_ports::{PortError, PortErrorKind, PortResult, UserId, WorkspaceId};
use loro_repo_client::loro_repo_types::{
    ClientRequest, FlockBound, FlockPageCursor, FlockReadBudget, FlockReadSelector, FlockScanQuery,
    FlockStateEntry, RoomKey, RpcResult, WireValue,
};
use serde_json::{Map, Value};

use crate::desktop_workspace::visibility::{
    MACHINE_DOC_PREFIX, ResolvedVisibility, SessionMachineRecord, is_session_editable_to_user,
};
use crate::e2ee::{E2eeStateV2, VerifiedWorkspaceRole};
use crate::error::map_client_err;
use crate::rooms::{SESSION_DOC_PREFIX, flock_key, json_from_wire_value};
use crate::rpc::roost_access::pregate_workspace_write;
use crate::runtime::LodyClientRuntime;

/// Stable error code/message returned when permanent session deletion is refused by policy.
pub(crate) const SESSION_DELETE_DENIED: &str = "session_delete_denied";

/// Stable retryable error code/message returned when deletion authorization cannot be verified
/// because the device is offline or the control plane / auth service is temporarily unavailable.
pub(crate) const SESSION_DELETE_VERIFY_UNAVAILABLE: &str = "session_delete_verify_unavailable";

pub(crate) const DELETE_READ_BUDGET: FlockReadBudget = FlockReadBudget {
    max_rows: 4096,
    max_bytes: 1_048_576,
};

pub(crate) const MAX_FLOCK_READ_MANY_SELECTORS: usize = 128;

const DELETE_SCAN_PAGE_BUDGET: FlockReadBudget = FlockReadBudget {
    max_rows: 1024,
    max_bytes: 262_144,
};

/// Constructs the canonical permanent-deletion permission denial error.
pub(crate) fn session_delete_denied() -> PortError {
    PortError::new(PortErrorKind::Forbidden, SESSION_DELETE_DENIED)
}

/// Constructs the canonical retryable verification-unavailable error (offline / transient failure).
pub(crate) fn session_delete_verify_unavailable(retry_after_ms: Option<u64>) -> PortError {
    PortError::retryable(SESSION_DELETE_VERIFY_UNAVAILABLE, retry_after_ms)
}

fn is_transient_verify_error(err: &PortError) -> bool {
    err.disposition.is_retryable()
        || matches!(
            err.kind,
            PortErrorKind::Unavailable | PortErrorKind::Timeout
        )
}

fn map_verify_error(err: PortError) -> PortError {
    if is_transient_verify_error(&err) {
        session_delete_verify_unavailable(err.retry_after_ms())
    } else if err.kind == PortErrorKind::Unauthorized {
        err
    } else {
        session_delete_denied()
    }
}

/// Parses a single or comma-separated Better Auth workspace role string into a
/// [`VerifiedWorkspaceRole`], picking the highest privilege present (`Owner > Admin > Member > Guest`).
///
/// Any empty segment or unrecognized role token causes the entire value to be treated as
/// malformed (`None` -> unknown / not admin).
pub(crate) fn parse_workspace_role(raw: &str) -> Option<VerifiedWorkspaceRole> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut best: Option<VerifiedWorkspaceRole> = None;
    for part in trimmed.split(',') {
        let token = part.trim().to_ascii_lowercase();
        let parsed = match token.as_str() {
            "owner" => VerifiedWorkspaceRole::Owner,
            "admin" => VerifiedWorkspaceRole::Admin,
            "member" => VerifiedWorkspaceRole::Member,
            "guest" | "viewer" => VerifiedWorkspaceRole::Guest,
            _ => return None,
        };
        best = Some(match (best, parsed) {
            (Some(VerifiedWorkspaceRole::Owner), _) | (_, VerifiedWorkspaceRole::Owner) => {
                VerifiedWorkspaceRole::Owner
            }
            (Some(VerifiedWorkspaceRole::Admin), _) | (_, VerifiedWorkspaceRole::Admin) => {
                VerifiedWorkspaceRole::Admin
            }
            (Some(VerifiedWorkspaceRole::Member), _) | (_, VerifiedWorkspaceRole::Member) => {
                VerifiedWorkspaceRole::Member
            }
            _ => VerifiedWorkspaceRole::Guest,
        });
    }
    best
}

/// Resolves the governing owner user ID for permanent deletion.
///
/// Contained tabs and side chats inherit their live main conversation's owner; conversations
/// with no recorded owner return `None` (deletable only by verified workspace owners/admins).
pub(crate) fn resolve_session_delete_owner_user_id<'a>(
    session: &'a SessionMachineRecord,
    parent_session: Option<&'a SessionMachineRecord>,
) -> Option<&'a str> {
    let governing = match (session.parent_session_id.as_deref(), parent_session) {
        (Some(pid), Some(parent))
            if !pid.trim().is_empty() && parent.id.as_deref() == Some(pid) =>
        {
            parent
        }
        _ => session,
    };
    governing
        .user_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// Pre-fetched authorization snapshot evaluated synchronously against local Meta rows inside the
/// row-conditioned commit loop (zero network I/O between Meta read and conditional commit).
#[derive(Debug, Clone)]
pub(crate) enum SessionDeleteAuthSnapshot {
    /// Local-only workspace: no deletion permission restriction.
    LocalOnly,
    /// Verified workspace owner or admin: may delete any conversation without computer access.
    Admin,
    /// Non-admin (member or unknown role): must own every governing target and have computer access.
    NonAdmin {
        current_user_id: String,
        visibility: Box<ResolvedVisibility>,
    },
}

async fn resolve_encrypted_delete_role(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
) -> Option<VerifiedWorkspaceRole> {
    let state = runtime.e2ee_engine().state_v2(ws).await.ok().flatten()?;
    if !matches!(
        state,
        E2eeStateV2::Unlocked {
            can_seal_writes: true,
            ..
        }
    ) {
        return None;
    }
    runtime
        .e2ee_engine()
        .verified_encrypted_member_role(ws)
        .await
}

async fn resolve_current_user_id_for_delete(runtime: &LodyClientRuntime) -> PortResult<UserId> {
    let opt = runtime
        .control_backend()
        .auth_and_access()
        .current_user_id()
        .await
        .map_err(map_verify_error)?;
    opt.filter(|u| !u.0.trim().is_empty())
        .ok_or_else(session_delete_denied)
}

async fn resolve_ordinary_delete_role(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    expected_user_id: &UserId,
) -> PortResult<Option<VerifiedWorkspaceRole>> {
    let raw = runtime
        .control_backend()
        .auth_and_access()
        .fetch_ordinary_workspace_role(ws, expected_user_id)
        .await
        .map_err(map_verify_error)?;
    Ok(raw.as_deref().and_then(parse_workspace_role))
}

async fn fetch_visibility_for_delete(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    current_user_id: &str,
    machine_ids_hint: &HashSet<String>,
    machines_in_meta_hint: &HashSet<String>,
) -> PortResult<ResolvedVisibility> {
    if runtime.is_workspace_e2ee(ws) {
        let ws_state = runtime
            .e2ee_engine()
            .desktop_encrypted_workspace_state(ws)
            .await
            .map_err(map_verify_error)?;
        if ws_state.upgrade_required || !ws_state.may_write {
            return Err(session_delete_denied());
        }
        let mut views = Vec::with_capacity(machine_ids_hint.len());
        for mid in machine_ids_hint {
            let view = runtime
                .e2ee_engine()
                .desktop_read_machine_sharing_cached(ws, mid)
                .await
                .map_err(map_verify_error)?;
            views.push(view);
        }
        Ok(ResolvedVisibility::from_encrypted_views(
            ws_state.membership_id.as_deref(),
            machines_in_meta_hint,
            views.iter(),
        ))
    } else {
        let backend = runtime.control_backend();
        let Some(port) = backend.workspace_visibility() else {
            return Err(session_delete_denied());
        };
        let facts = port
            .fetch_workspace_visibility(ws)
            .await
            .map_err(map_verify_error)?;
        Ok(ResolvedVisibility::from_cloud_facts(
            current_user_id,
            &ws.0,
            &facts,
        ))
    }
}

/// Fetches all remote/ledger authorization facts **before** entering the local Meta read/commit
/// loop, including a fresh pre-write role re-read so an admin demoted in flight is refused.
///
/// Callers must pass the returned [`SessionDeleteAuthSnapshot`] to
/// [`check_session_delete_targets_local`] inside their local `FlockReadMany` +
/// `FlockBatchConditional` loop so zero network I/O occurs between Meta scan and commit.
pub(crate) async fn fetch_session_delete_auth_snapshot(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    machine_ids_hint: &HashSet<String>,
    machines_in_meta_hint: &HashSet<String>,
) -> PortResult<SessionDeleteAuthSnapshot> {
    if runtime.is_local_only_workspace(ws) {
        return Ok(SessionDeleteAuthSnapshot::LocalOnly);
    }
    let is_e2ee = runtime.is_workspace_e2ee(ws);
    if !is_e2ee && !runtime.verified_plain_workspace(ws) {
        return Err(session_delete_denied());
    }

    // Phase 1: preflight write gate + live role read.
    pregate_workspace_write(runtime, ws).await?;
    let mut cached_user_id: Option<UserId> = None;
    let initial_role = if is_e2ee {
        resolve_encrypted_delete_role(runtime, ws).await
    } else {
        let uid = resolve_current_user_id_for_delete(runtime).await?;
        let role = resolve_ordinary_delete_role(runtime, ws, &uid).await?;
        cached_user_id = Some(uid);
        role
    };
    let started_as_admin = initial_role.is_some_and(VerifiedWorkspaceRole::is_admin);

    let mut visibility: Option<ResolvedVisibility> = None;
    if !started_as_admin {
        let uid = match cached_user_id.as_ref() {
            Some(uid) => uid.clone(),
            None => {
                let uid = resolve_current_user_id_for_delete(runtime).await?;
                cached_user_id = Some(uid.clone());
                uid
            }
        };
        visibility = Some(
            fetch_visibility_for_delete(
                runtime,
                ws,
                &uid.0,
                machine_ids_hint,
                machines_in_meta_hint,
            )
            .await?,
        );
    }

    // Phase 2: fresh pre-write role re-read right before the local row-conditioned commit.
    pregate_workspace_write(runtime, ws).await?;
    let prewrite_role = if is_e2ee {
        resolve_encrypted_delete_role(runtime, ws).await
    } else {
        let uid = match cached_user_id.as_ref() {
            Some(uid) => uid.clone(),
            None => {
                let uid = resolve_current_user_id_for_delete(runtime).await?;
                cached_user_id = Some(uid.clone());
                uid
            }
        };
        resolve_ordinary_delete_role(runtime, ws, &uid).await?
    };

    if prewrite_role.is_some_and(VerifiedWorkspaceRole::is_admin) {
        return Ok(SessionDeleteAuthSnapshot::Admin);
    }

    // Either started as non-admin, or was demoted between Phase 1 and Phase 2.
    let uid = match cached_user_id {
        Some(uid) => uid,
        None => resolve_current_user_id_for_delete(runtime).await?,
    };
    let vis = match visibility {
        Some(vis) => vis,
        None => {
            let vis = fetch_visibility_for_delete(
                runtime,
                ws,
                &uid.0,
                machine_ids_hint,
                machines_in_meta_hint,
            )
            .await?;
            pregate_workspace_write(runtime, ws).await?;
            vis
        }
    };

    Ok(SessionDeleteAuthSnapshot::NonAdmin {
        current_user_id: uid.0,
        visibility: Box::new(vis),
    })
}

/// Synchronously authorizes every target in `targets` against a pre-fetched
/// [`SessionDeleteAuthSnapshot`] (all-or-nothing, zero network I/O).
pub(crate) fn check_session_delete_targets_local(
    snapshot: &SessionDeleteAuthSnapshot,
    targets: &[SessionMachineRecord],
    parents_by_id: &HashMap<String, SessionMachineRecord>,
) -> PortResult<()> {
    match snapshot {
        SessionDeleteAuthSnapshot::LocalOnly | SessionDeleteAuthSnapshot::Admin => Ok(()),
        SessionDeleteAuthSnapshot::NonAdmin {
            current_user_id,
            visibility,
        } => {
            let trimmed_user = current_user_id.trim();
            if trimmed_user.is_empty() {
                return Err(session_delete_denied());
            }
            for target in targets {
                let parent = target
                    .parent_session_id
                    .as_deref()
                    .and_then(|pid| parents_by_id.get(pid));
                let Some(owner) = resolve_session_delete_owner_user_id(target, parent) else {
                    return Err(session_delete_denied());
                };
                if owner != trimmed_user {
                    return Err(session_delete_denied());
                }
                if !is_session_editable_to_user(
                    target,
                    &visibility.visible_machine_ids,
                    &visibility.visible_project_keys,
                    Some(trimmed_user),
                    Some(&visibility.owned_machine_ids),
                    Some(&visibility.open_local_project_machine_ids),
                ) {
                    return Err(session_delete_denied());
                }
            }
            Ok(())
        }
    }
}

/// Helper: reads `FlockReadMany` from `RoomKey::meta()`.
pub(crate) async fn read_meta_selectors(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    selectors: Vec<FlockReadSelector>,
) -> PortResult<(Vec<Vec<FlockStateEntry>>, String)> {
    let res = runtime
        .repo_client()
        .raw_call(ClientRequest::FlockReadMany {
            namespace: ws.0.clone(),
            room: RoomKey::meta(),
            selectors,
            budget: DELETE_READ_BUDGET,
        })
        .await
        .map_err(map_client_err)?;
    match res {
        RpcResult::FlockReadMany {
            results, read_set, ..
        } => Ok((results, read_set)),
        other => Err(PortError::new(
            PortErrorKind::Internal,
            format!("expected FlockReadMany for meta, got {other:?}"),
        )),
    }
}

/// Helper: extracts the live (non-deleted) JSON value of a single-key `FlockReadMany` result slot.
pub(crate) fn live_slot_json(rows: &[FlockStateEntry]) -> Option<Value> {
    let row = rows.iter().find(|r| !r.deleted)?;
    json_from_wire_value(row.value.clone()).ok()
}

/// Builds a [`SessionMachineRecord`] from the 4 key slots:
/// `[userId, parentSessionId, machineId, project]`.
pub(crate) fn session_record_from_slots(
    session_id: String,
    user_id: Option<Value>,
    parent_session_id: Option<Value>,
    machine_id: Option<Value>,
    project: Option<Value>,
) -> SessionMachineRecord {
    let mut fields = Map::new();
    if let Some(v) = user_id {
        fields.insert("userId".to_owned(), v);
    }
    if let Some(v) = parent_session_id {
        fields.insert("parentSessionId".to_owned(), v);
    }
    if let Some(v) = machine_id {
        fields.insert("machineId".to_owned(), v);
    }
    if let Some(v) = project {
        fields.insert("project".to_owned(), v);
    }
    SessionMachineRecord::from_meta_fields(session_id, &fields)
}

/// Helper: reads arbitrarily many selectors from `RoomKey::meta()` in chunks of at most
/// [`MAX_FLOCK_READ_MANY_SELECTORS`] (128) for unconditioned discovery/hint reads.
pub(crate) async fn read_meta_selectors_chunked(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    selectors: Vec<FlockReadSelector>,
) -> PortResult<Vec<Vec<FlockStateEntry>>> {
    if selectors.is_empty() {
        return Ok(Vec::new());
    }
    let mut all = Vec::with_capacity(selectors.len());
    for chunk in selectors.chunks(MAX_FLOCK_READ_MANY_SELECTORS) {
        let (part, _) = read_meta_selectors(runtime, ws, chunk.to_vec()).await?;
        all.extend(part);
    }
    Ok(all)
}

/// Scans `Prefix(["e"])` in pages via `FlockScanPage` and returns all live `session-*` session IDs.
///
/// Handles cursor invalidation (`PreconditionFailed`) caused by concurrent Meta writes during a
/// multi-page scan: restarts cleanly up to 4 times, and if Meta remains under continuous writes,
/// resumes forward from `FlockBound::Exclusive { key: last_seen_key }` with `cursor: None` so
/// discovery always makes forward progress without hitting the 4,096-row `FlockReadMany` budget.
pub(crate) async fn scan_live_session_ids_paged(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
) -> PortResult<Vec<String>> {
    const MAX_FULL_RESTARTS: usize = 4;
    let mut full_restarts = 0usize;
    let mut cursor: Option<FlockPageCursor> = None;
    let mut resume_after_key: Option<Vec<WireValue>> = None;
    let mut last_seen_key: Option<Vec<WireValue>> = None;
    let mut live_ids = std::collections::BTreeSet::new();

    loop {
        let query = FlockScanQuery {
            prefix: Some(flock_key(&["e"])),
            start: resume_after_key
                .clone()
                .map(|key| FlockBound::Exclusive { key }),
            ..Default::default()
        };
        let res = runtime
            .repo_client()
            .raw_call(ClientRequest::FlockScanPage {
                namespace: ws.0.clone(),
                room: RoomKey::meta(),
                query,
                budget: DELETE_SCAN_PAGE_BUDGET,
                cursor: cursor.take(),
            })
            .await;

        match res {
            Ok(RpcResult::FlockPage { page, .. }) => {
                for entry in &page.entries {
                    last_seen_key = Some(entry.key.clone());
                    if entry.deleted || entry.value.0.as_bool() != Some(true) {
                        continue;
                    }
                    let Some(doc_id) = entry.key.get(1).and_then(|v| v.0.as_str()) else {
                        continue;
                    };
                    if let Some(sid) = doc_id.strip_prefix(SESSION_DOC_PREFIX)
                        && !sid.is_empty()
                    {
                        live_ids.insert(sid.to_owned());
                    }
                }
                if page.eof || page.cursor.is_none() {
                    return Ok(live_ids.into_iter().collect());
                }
                cursor = page.cursor;
            }
            Ok(other) => {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    format!("expected FlockPage for meta scan, got {other:?}"),
                ));
            }
            Err(err) if is_conditional_precondition_failed(&err) => {
                cursor = None;
                if full_restarts < MAX_FULL_RESTARTS {
                    full_restarts += 1;
                    resume_after_key = None;
                    last_seen_key = None;
                    live_ids.clear();
                } else {
                    resume_after_key = last_seen_key.clone();
                }
            }
            Err(err) => return Err(map_client_err(err)),
        }
    }
}

/// Discovers all live child tabs/side chats whose `parentSessionId == main_session_id` using a
/// paged `["e"]` scan followed by chunked (`<= 128` selectors) `parentSessionId` reads.
pub(crate) async fn discover_live_child_tabs(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    main_session_id: &str,
) -> PortResult<Vec<String>> {
    let live_ids = scan_live_session_ids_paged(runtime, ws).await?;
    let candidates: Vec<String> = live_ids
        .into_iter()
        .filter(|id| id != main_session_id)
        .collect();
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    let selectors: Vec<FlockReadSelector> = candidates
        .iter()
        .map(|id| {
            let doc = format!("{SESSION_DOC_PREFIX}{id}");
            FlockReadSelector::Key {
                key: flock_key(&["m", &doc, "parentSessionId"]),
            }
        })
        .collect();
    let slots = read_meta_selectors_chunked(runtime, ws, selectors).await?;
    let mut tabs = Vec::new();
    for (id, slot) in candidates.into_iter().zip(slots.iter()) {
        let parent_id = live_slot_json(slot).and_then(|v| v.as_str().map(ToOwned::to_owned));
        if parent_id.as_deref() == Some(main_session_id) {
            tabs.push(id);
        }
    }
    Ok(tabs)
}

/// Collects `(machine_ids, machines_in_meta)` hints from local Meta for encrypted machine-sharing
/// lookup before entering the row-conditioned commit loop.
pub(crate) async fn collect_local_machine_hints(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    session_ids: &[String],
) -> PortResult<(HashSet<String>, HashSet<String>)> {
    if !runtime.is_workspace_e2ee(ws) || session_ids.is_empty() {
        return Ok((HashSet::new(), HashSet::new()));
    }
    let mut selectors = Vec::with_capacity(session_ids.len());
    for sid in session_ids {
        let doc_id = format!("{SESSION_DOC_PREFIX}{sid}");
        selectors.push(FlockReadSelector::Key {
            key: flock_key(&["m", &doc_id, "machineId"]),
        });
    }
    let results = read_meta_selectors_chunked(runtime, ws, selectors).await?;
    let mut machine_ids = HashSet::new();
    for slot in &results {
        if let Some(mid) = live_slot_json(slot)
            .and_then(|v| v.as_str().map(str::trim).map(ToOwned::to_owned))
            .filter(|s| !s.is_empty())
        {
            machine_ids.insert(mid);
        }
    }
    if machine_ids.is_empty() {
        return Ok((machine_ids, HashSet::new()));
    }
    let mid_list: Vec<String> = machine_ids.iter().cloned().collect();
    let mut m_selectors = Vec::with_capacity(mid_list.len());
    for mid in &mid_list {
        let m_doc = format!("{MACHINE_DOC_PREFIX}{mid}");
        m_selectors.push(FlockReadSelector::Key {
            key: flock_key(&["e", &m_doc]),
        });
    }
    let m_results = read_meta_selectors_chunked(runtime, ws, m_selectors).await?;
    let mut machines_in_meta = HashSet::new();
    for (mid, slot) in mid_list.into_iter().zip(m_results.iter()) {
        if live_slot_json(slot).and_then(|v| v.as_bool()) == Some(true) {
            machines_in_meta.insert(mid);
        }
    }
    Ok((machine_ids, machines_in_meta))
}

/// Resolves the writer identifier for encrypted/plaintext `FlockBatchConditional` commits.
pub(crate) fn resolve_meta_writer(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
) -> PortResult<Option<String>> {
    let mode = runtime.e2ee_engine().workspace_security_mode(ws);
    match crate::e2ee::VerifiedNamespaceEncryption::from_security_mode(ws, &mode)? {
        crate::e2ee::VerifiedNamespaceEncryption::Plaintext => Ok(None),
        crate::e2ee::VerifiedNamespaceEncryption::Encrypted { writer, .. } => {
            Ok(Some(writer.into_string()))
        }
    }
}

/// Returns `true` if `err` represents a conditional-write precondition failure worth retrying.
pub(crate) fn is_conditional_precondition_failed(err: &loro_repo_client::ClientError) -> bool {
    matches!(
        err,
        loro_repo_client::ClientError::Rpc(
            loro_repo_client::loro_repo_types::RepoError::PreconditionFailed { .. }
        )
    )
}
