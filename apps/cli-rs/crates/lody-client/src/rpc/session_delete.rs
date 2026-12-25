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
//! - An unknown role counts as not admin. In an encrypted workspace, only the role verified
//!   from the local member ledger is used (never a server-reported role); locked, halted,
//!   revoked, sealing-held, or stale-key states count as unknown.
//! - Role and write pre-gate are re-read right before writing the deletion mark, and callers
//!   commit under Meta CAS so concurrent ownership/target changes retry and re-verify.
//! - Multi-target deletions are all-or-nothing: if any target is not allowed, nothing is deleted.

use std::collections::{HashMap, HashSet};

use lody_mobile_projection::{FlockRow, doc_fields_from_meta, session_present};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};

use crate::desktop_workspace::visibility::{
    MACHINE_DOC_PREFIX, ResolvedVisibility, SessionMachineRecord, is_session_editable_to_user,
};
use crate::e2ee::{E2eeStateV2, VerifiedWorkspaceRole};
use crate::rooms::SESSION_DOC_PREFIX;
use crate::rpc::roost_access::pregate_workspace_write;
use crate::runtime::LodyClientRuntime;

/// Stable error code/message returned when permanent session deletion is refused by policy.
pub(crate) const SESSION_DELETE_DENIED: &str = "session_delete_denied";

/// Constructs the canonical permanent-deletion permission denial error.
pub(crate) fn session_delete_denied() -> PortError {
    PortError::new(PortErrorKind::Forbidden, SESSION_DELETE_DENIED)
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

/// Resolves the caller's verified workspace role for permanent deletion.
///
/// - Encrypted workspaces: reads only the verified local member ledger role when the workspace
///   is unlocked, able to seal writes, not halted/revoked, and holds the current epoch key.
/// - Ordinary cloud workspaces: the Rust client currently has no verified ordinary workspace
///   role query, so this returns `None` (unknown -> fails closed as not admin).
async fn resolve_delete_workspace_role(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
) -> Option<VerifiedWorkspaceRole> {
    if !runtime.is_workspace_e2ee(ws) {
        return None;
    }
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

fn build_target_and_parent_records(
    meta_rows: &[FlockRow],
    target_ids: &[String],
) -> (
    Vec<SessionMachineRecord>,
    HashMap<String, SessionMachineRecord>,
) {
    let mut targets = Vec::with_capacity(target_ids.len());
    let mut parents_by_id = HashMap::new();

    for id in target_ids {
        let doc_id = format!("{SESSION_DOC_PREFIX}{id}");
        let fields = doc_fields_from_meta(meta_rows, &doc_id);
        let record = SessionMachineRecord::from_meta_fields(id.clone(), &fields);
        if let Some(parent_id) = record.parent_session_id.as_deref()
            && !parent_id.is_empty()
            && !parents_by_id.contains_key(parent_id)
        {
            let parent_doc_id = format!("{SESSION_DOC_PREFIX}{parent_id}");
            if session_present(meta_rows, &parent_doc_id) {
                let parent_fields = doc_fields_from_meta(meta_rows, &parent_doc_id);
                parents_by_id.insert(
                    parent_id.to_owned(),
                    SessionMachineRecord::from_meta_fields(parent_id.to_owned(), &parent_fields),
                );
            }
        }
        targets.push(record);
    }

    (targets, parents_by_id)
}

fn check_targets_owned_by(
    current_user_id: &str,
    targets: &[SessionMachineRecord],
    parents_by_id: &HashMap<String, SessionMachineRecord>,
) -> PortResult<()> {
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
    }
    Ok(())
}

async fn check_targets_computer_access(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    current_user_id: &str,
    targets: &[SessionMachineRecord],
    meta_rows: &[FlockRow],
) -> PortResult<()> {
    let vis = if runtime.is_workspace_e2ee(ws) {
        let ws_state = runtime
            .e2ee_engine()
            .desktop_encrypted_workspace_state(ws)
            .await
            .map_err(|_| session_delete_denied())?;
        if ws_state.upgrade_required || !ws_state.may_write {
            return Err(session_delete_denied());
        }
        let mut machine_ids = HashSet::new();
        let mut machines_in_meta = HashSet::new();
        for target in targets {
            if let Some(mid) = target.machine_id.as_deref()
                && !mid.trim().is_empty()
            {
                let mid = mid.trim();
                if machine_ids.insert(mid.to_owned()) {
                    let machine_doc = format!("{MACHINE_DOC_PREFIX}{mid}");
                    if session_present(meta_rows, &machine_doc) {
                        machines_in_meta.insert(mid.to_owned());
                    }
                }
            }
        }
        let mut views = Vec::with_capacity(machine_ids.len());
        for mid in &machine_ids {
            let view = runtime
                .e2ee_engine()
                .desktop_read_machine_sharing_cached(ws, mid)
                .await
                .map_err(|_| session_delete_denied())?;
            views.push(view);
        }
        ResolvedVisibility::from_encrypted_views(
            ws_state.membership_id.as_deref(),
            &machines_in_meta,
            views.iter(),
        )
    } else {
        let Some(port) = runtime.control_backend().workspace_visibility() else {
            return Err(session_delete_denied());
        };
        let facts = port
            .fetch_workspace_visibility(ws)
            .await
            .map_err(|_| session_delete_denied())?;
        ResolvedVisibility::from_cloud_facts(current_user_id, &ws.0, &facts)
    };

    for target in targets {
        if !is_session_editable_to_user(
            target,
            &vis.visible_machine_ids,
            &vis.visible_project_keys,
            Some(current_user_id),
            Some(&vis.owned_machine_ids),
            Some(&vis.open_local_project_machine_ids),
        ) {
            return Err(session_delete_denied());
        }
    }
    Ok(())
}

/// Authorizes permanent deletion of `target_ids` against `meta_rows`, enforcing all-or-nothing
/// ownership, verified workspace role, computer/project access, and a pre-write role re-read.
///
/// Callers must commit the resulting deletion marks under Meta CAS (`WritePrecondition::Cas`)
/// so any concurrent ownership or target-set change retries and re-runs this guard.
pub(crate) async fn authorize_session_deletion(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    target_ids: &[String],
    meta_rows: &[FlockRow],
) -> PortResult<()> {
    if runtime.is_local_only_workspace(ws) {
        return Ok(());
    }
    if !runtime.is_workspace_e2ee(ws) && !runtime.verified_plain_workspace(ws) {
        return Err(session_delete_denied());
    }
    if target_ids.is_empty() {
        return Ok(());
    }

    let (targets, parents_by_id) = build_target_and_parent_records(meta_rows, target_ids);

    // Phase 1: preflight role check (+ ownership & computer access for non-admins).
    pregate_workspace_write(runtime, ws).await?;
    let initial_role = resolve_delete_workspace_role(runtime, ws).await;
    let started_as_admin = initial_role.is_some_and(VerifiedWorkspaceRole::is_admin);
    if !started_as_admin {
        let current_user_id = runtime
            .resolved_user_id()
            .await
            .filter(|u| !u.trim().is_empty())
            .ok_or_else(session_delete_denied)?;
        check_targets_owned_by(&current_user_id, &targets, &parents_by_id)?;
        check_targets_computer_access(runtime, ws, &current_user_id, &targets, meta_rows).await?;
    }

    // Phase 2: re-read live role right before the deletion mark is written so an admin demoted
    // in flight cannot bypass ownership and computer-access checks.
    pregate_workspace_write(runtime, ws).await?;
    let prewrite_role = resolve_delete_workspace_role(runtime, ws).await;
    if !prewrite_role.is_some_and(VerifiedWorkspaceRole::is_admin) && started_as_admin {
        let current_user_id = runtime
            .resolved_user_id()
            .await
            .filter(|u| !u.trim().is_empty())
            .ok_or_else(session_delete_denied)?;
        check_targets_owned_by(&current_user_id, &targets, &parents_by_id)?;
        check_targets_computer_access(runtime, ws, &current_user_id, &targets, meta_rows).await?;
        pregate_workspace_write(runtime, ws).await?;
    }

    Ok(())
}
