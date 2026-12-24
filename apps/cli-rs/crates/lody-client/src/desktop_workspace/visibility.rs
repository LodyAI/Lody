//! Pure session visibility and edit-authorization rules.
//!
//! Ported from `packages/shared/src/session-visibility.ts`,
//! `packages/shared/src/session-access.ts`, and
//! `apps/electron/src/main/services/native-session-read.ts`.

use crate::e2ee::{DesktopEncryptedMachineSharing, DesktopEncryptedSessionGrant};
use crate::rooms::{PREVIEW_COMMENT_DOC_PREFIX, SESSION_DOC_PREFIX};
use lody_core::WorkspaceVisibilityFacts;
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

pub(crate) const LEGACY_SESSION_COMMENT_DOC_PREFIX: &str = "session-comment-";
pub(crate) const MACHINE_DOC_PREFIX: &str = "machine-";

/// Placement of a child session relative to its parent (`isContainedSession`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum ChildSessionPlacement {
    /// Key absent (`undefined` in JS) — default contained Tab.
    #[default]
    Unset,
    /// Explicit `"side-panel"` — the only supported override.
    SidePanel,
    /// Any other value (`null`, `"sidebar"`, non-string) — never inherits.
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct SessionProject {
    pub(crate) kind: Option<String>,
    pub(crate) local_project_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct SessionImportFence {
    pub(crate) workspace_id: Option<String>,
}

/// Plain-data projection of one Session's Workspace Meta record.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct SessionMachineRecord {
    pub(crate) id: Option<String>,
    pub(crate) parent_session_id: Option<String>,
    pub(crate) child_session_placement: ChildSessionPlacement,
    pub(crate) opened_by_session_id: Option<String>,
    pub(crate) machine_id: Option<String>,
    pub(crate) user_id: Option<String>,
    pub(crate) project: Option<SessionProject>,
    pub(crate) import_fence: Option<SessionImportFence>,
}

impl SessionMachineRecord {
    /// Builds a [`SessionMachineRecord`] from Meta fields (`doc_fields_from_meta`).
    pub(crate) fn from_meta_fields(session_id: String, fields: &Map<String, Value>) -> Self {
        let child_session_placement = match fields.get("childSessionPlacement") {
            None => ChildSessionPlacement::Unset,
            Some(Value::String(s)) if s == "side-panel" => ChildSessionPlacement::SidePanel,
            Some(_) => ChildSessionPlacement::Other,
        };
        let project = fields
            .get("project")
            .and_then(Value::as_object)
            .map(|obj| SessionProject {
                kind: obj
                    .get("kind")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                local_project_id: obj
                    .get("localProjectId")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
            });
        let import_fence = fields
            .get("importFence")
            .and_then(Value::as_object)
            .map(|obj| SessionImportFence {
                workspace_id: obj
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
            });
        Self {
            id: Some(session_id),
            parent_session_id: fields
                .get("parentSessionId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            child_session_placement,
            opened_by_session_id: fields
                .get("openedBySessionId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            machine_id: fields
                .get("machineId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            user_id: fields
                .get("userId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            project,
            import_fence,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemberReadGrant {
    pub(crate) session_id: String,
    pub(crate) user_id: String,
}

/// The read grants of one machine (`SessionReadGrants` in `session-visibility.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionReadGrants {
    pub(crate) machine_id: String,
    #[serde(default)]
    pub(crate) read_shared_session_ids: Vec<String>,
    #[serde(default)]
    pub(crate) member_read_shared_sessions: Vec<MemberReadGrant>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SessionVisibilityState {
    Loading,
    Visible,
    Hidden,
}

#[derive(Debug, Default)]
pub(crate) struct SessionVisibilityOptions<'a> {
    pub(crate) machine_visibility_loading: bool,
    pub(crate) local_project_visibility_loading: bool,
    pub(crate) current_user_id: Option<&'a str>,
    pub(crate) workspace_history_readable: bool,
    pub(crate) read_shared_sessions: Option<&'a HashMap<String, SessionReadGrants>>,
    pub(crate) sessions_by_id: Option<&'a HashMap<String, SessionMachineRecord>>,
    pub(crate) owned_machine_ids: Option<&'a HashSet<String>>,
    pub(crate) open_local_project_machine_ids: Option<&'a HashSet<String>>,
    pub(crate) workspace_id: Option<&'a str>,
}

/// Resolved plaintext cloud visibility sets for one `(account, workspace)`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct ResolvedVisibility {
    pub(crate) visible_machine_ids: HashSet<String>,
    pub(crate) owned_machine_ids: HashSet<String>,
    pub(crate) open_local_project_machine_ids: HashSet<String>,
    pub(crate) visible_project_keys: HashSet<String>,
    pub(crate) read_shared_sessions: HashMap<String, SessionReadGrants>,
}

impl ResolvedVisibility {
    /// Builds [`ResolvedVisibility`] from the three plaintext Convex queries.
    pub(crate) fn from_cloud_facts(
        account_id: &str,
        workspace_id: &str,
        facts: &WorkspaceVisibilityFacts,
    ) -> Self {
        let mut visible_machine_ids = HashSet::new();
        let mut owned_machine_ids = HashSet::new();
        let mut open_local_project_machine_ids = HashSet::new();
        for machine in &facts.machines {
            visible_machine_ids.insert(machine.machine_id.clone());
            if machine.owner_user_id == account_id {
                owned_machine_ids.insert(machine.machine_id.clone());
            } else if is_workspace_service_principal_for_workspace(
                &machine.owner_user_id,
                workspace_id,
            ) && machine.shared_with_team
                && machine.updated_at > 0
            {
                open_local_project_machine_ids.insert(machine.machine_id.clone());
            }
        }
        let mut visible_project_keys = HashSet::new();
        for project in &facts.local_projects {
            visible_project_keys.insert(local_project_visibility_key(
                &project.machine_id,
                &project.local_project_id,
            ));
        }
        let mut read_shared_sessions = HashMap::new();
        for entry in &facts.session_access {
            read_shared_sessions.insert(
                entry.machine_id.clone(),
                SessionReadGrants {
                    machine_id: entry.machine_id.clone(),
                    read_shared_session_ids: entry.read_shared_session_ids.clone(),
                    member_read_shared_sessions: entry
                        .member_read_shared_sessions
                        .iter()
                        .map(|row| MemberReadGrant {
                            session_id: row.session_id.clone(),
                            user_id: row.user_id.clone(),
                        })
                        .collect(),
                },
            );
        }
        Self {
            visible_machine_ids,
            owned_machine_ids,
            open_local_project_machine_ids,
            visible_project_keys,
            read_shared_sessions,
        }
    }

    /// Builds [`ResolvedVisibility`] from verified encrypted machine sharing views.
    pub(crate) fn from_encrypted_views<'a>(
        membership_id: Option<&str>,
        machines_in_meta: &HashSet<String>,
        views: impl IntoIterator<Item = &'a DesktopEncryptedMachineSharing>,
    ) -> Self {
        let mut visible_machine_ids = HashSet::new();
        let mut owned_machine_ids = HashSet::new();
        let mut visible_project_keys = HashSet::new();
        let mut read_shared_sessions = HashMap::new();
        for view in views {
            let machine_id = &view.machine_id;
            let owned = !view.removed
                && !view.unavailable
                && membership_id
                    .is_some_and(|mid| !mid.is_empty() && view.owner_membership_id == mid);
            let shared = !owned
                && machines_in_meta.contains(machine_id)
                && is_usable_shared_machine_view(machine_id, view);
            if owned || shared {
                visible_machine_ids.insert(machine_id.clone());
            }
            if owned {
                owned_machine_ids.insert(machine_id.clone());
            }
            if shared {
                for project in &view.projects {
                    visible_project_keys.insert(local_project_visibility_key(machine_id, project));
                }
            }
            read_shared_sessions.insert(machine_id.clone(), session_read_grants_from_sharing(view));
        }
        Self {
            visible_machine_ids,
            owned_machine_ids,
            open_local_project_machine_ids: HashSet::new(),
            visible_project_keys,
            read_shared_sessions,
        }
    }
}

pub(crate) fn local_project_visibility_key(machine_id: &str, local_project_id: &str) -> String {
    format!("{machine_id}:{local_project_id}")
}

pub(crate) fn is_workspace_service_principal_for_workspace(
    user_id: &str,
    workspace_id: &str,
) -> bool {
    !workspace_id.is_empty()
        && user_id
            .strip_prefix("svc_ws_")
            .is_some_and(|rest| rest == workspace_id)
}

pub(crate) fn is_native_session_doc_id(doc_id: &str) -> bool {
    doc_id.starts_with(SESSION_DOC_PREFIX)
        && doc_id.len() > SESSION_DOC_PREFIX.len()
        && !doc_id.starts_with(LEGACY_SESSION_COMMENT_DOC_PREFIX)
}

pub(crate) fn is_native_preview_comment_doc_id(doc_id: &str) -> bool {
    doc_id.starts_with(PREVIEW_COMMENT_DOC_PREFIX)
        && doc_id.len() > PREVIEW_COMMENT_DOC_PREFIX.len()
}

/// Resolves a `session-*` or `preview-comment-*` docId to its governing `session-*` docId.
/// Returns `None` for non-session documents (e.g. `schedule-*`).
pub(crate) fn target_session_doc_id(doc_id: &str) -> Option<String> {
    if let Some(session_id) = doc_id
        .strip_prefix(PREVIEW_COMMENT_DOC_PREFIX)
        .filter(|s| !s.is_empty())
    {
        return Some(format!("{SESSION_DOC_PREFIX}{session_id}"));
    }
    if is_native_session_doc_id(doc_id) {
        return Some(doc_id.to_owned());
    }
    None
}

/// Single write guard (`assertNativeWriteAllowed`): `e2ee_upgrade_required` always precedes
/// `native_doc_write_denied`.
pub(crate) fn assert_native_write_allowed(
    is_cloud_plaintext: bool,
    may_write: bool,
    upgrade_required: bool,
    allow_read_only_local_ledger: bool,
) -> PortResult<()> {
    if !is_cloud_plaintext && upgrade_required {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "e2ee_upgrade_required",
        ));
    }
    if !may_write && !allow_read_only_local_ledger {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "native_doc_write_denied",
        ));
    }
    Ok(())
}

fn non_empty(value: Option<&str>) -> Option<&str> {
    value.filter(|s| !s.is_empty())
}

/// Direct same-machine Tab or `side-panel` containment (`isContainedSession`).
pub(crate) fn is_contained_session(
    child: &SessionMachineRecord,
    parent: &SessionMachineRecord,
) -> bool {
    let Some(child_id) = non_empty(child.id.as_deref()) else {
        return false;
    };
    let Some(parent_id) = non_empty(parent.id.as_deref()) else {
        return false;
    };
    if child_id == parent_id {
        return false;
    }
    if child.parent_session_id.as_deref() != Some(parent_id) {
        return false;
    }
    if non_empty(parent.parent_session_id.as_deref()).is_some() {
        return false;
    }
    let Some(child_machine) = non_empty(child.machine_id.as_deref()) else {
        return false;
    };
    if parent.machine_id.as_deref() != Some(child_machine) {
        return false;
    }
    matches!(
        child.child_session_placement,
        ChildSessionPlacement::Unset | ChildSessionPlacement::SidePanel
    )
}

/// Imported into this workspace from a bundle: every member reads it, nobody edits it.
pub(crate) fn is_imported_into_workspace(
    session: &SessionMachineRecord,
    workspace_id: Option<&str>,
    current_user_id: Option<&str>,
) -> bool {
    let (Some(ws), Some(_user)) = (non_empty(workspace_id), non_empty(current_user_id)) else {
        return false;
    };
    session
        .import_fence
        .as_ref()
        .and_then(|fence| fence.workspace_id.as_deref())
        == Some(ws)
}

pub(crate) fn local_project_id(session: &SessionMachineRecord) -> Option<&str> {
    let project = session.project.as_ref()?;
    if project.kind.as_deref() == Some("local") {
        project.local_project_id.as_deref()
    } else {
        None
    }
}

pub(crate) fn is_local_project_session(session: &SessionMachineRecord) -> bool {
    local_project_id(session).is_some()
}

pub(crate) fn is_session_editable_to_user(
    session: &SessionMachineRecord,
    visible_machine_ids: &HashSet<String>,
    visible_local_project_keys: &HashSet<String>,
    _current_user_id: Option<&str>,
    owned_machine_ids: Option<&HashSet<String>>,
    open_local_project_machine_ids: Option<&HashSet<String>>,
) -> bool {
    let Some(machine_id) = session.machine_id.as_deref() else {
        return false;
    };
    if owned_machine_ids.is_some_and(|set| set.contains(machine_id)) {
        return true;
    }
    if !visible_machine_ids.contains(machine_id) {
        return false;
    }
    if let Some(local_project_id) = local_project_id(session) {
        if open_local_project_machine_ids.is_some_and(|set| set.contains(machine_id)) {
            return true;
        }
        return visible_local_project_keys
            .contains(&local_project_visibility_key(machine_id, local_project_id));
    }
    true
}

pub(crate) fn is_session_visible_to_user(
    session: &SessionMachineRecord,
    visible_machine_ids: &HashSet<String>,
    visible_local_project_keys: &HashSet<String>,
    current_user_id: Option<&str>,
    owned_machine_ids: Option<&HashSet<String>>,
    open_local_project_machine_ids: Option<&HashSet<String>>,
) -> bool {
    if let Some(user_id) = non_empty(current_user_id)
        && session.user_id.as_deref() == Some(user_id)
    {
        return true;
    }
    is_session_editable_to_user(
        session,
        visible_machine_ids,
        visible_local_project_keys,
        current_user_id,
        owned_machine_ids,
        open_local_project_machine_ids,
    )
}

pub(crate) fn resolve_session_read_root<'a>(
    session: &'a SessionMachineRecord,
    sessions_by_id: Option<&'a HashMap<String, SessionMachineRecord>>,
) -> &'a SessionMachineRecord {
    let parent = non_empty(session.parent_session_id.as_deref())
        .and_then(|parent_id| sessions_by_id.and_then(|map| map.get(parent_id)));
    match parent {
        Some(p) if is_contained_session(session, p) => p,
        _ => session,
    }
}

/// Child tabs and Side Chats inherit only a root grant bound to their actual machine.
pub(crate) fn is_session_read_shared(
    session: &SessionMachineRecord,
    views: Option<&HashMap<String, SessionReadGrants>>,
    sessions_by_id: Option<&HashMap<String, SessionMachineRecord>>,
    current_user_id: Option<&str>,
) -> bool {
    let (Some(machine_id), Some(_session_id)) = (
        non_empty(session.machine_id.as_deref()),
        non_empty(session.id.as_deref()),
    ) else {
        return false;
    };
    let root = resolve_session_read_root(session, sessions_by_id);
    let Some(root_id) = non_empty(root.id.as_deref()) else {
        return false;
    };
    let Some(view) = views.and_then(|map| map.get(machine_id)) else {
        return false;
    };
    if view.machine_id != machine_id {
        return false;
    }
    if view.read_shared_session_ids.iter().any(|id| id == root_id) {
        return true;
    }
    if let Some(user_id) = non_empty(current_user_id) {
        return view
            .member_read_shared_sessions
            .iter()
            .any(|row| row.session_id == root_id && row.user_id == user_id);
    }
    false
}

pub(crate) fn resolve_session_visibility_state(
    session: &SessionMachineRecord,
    visible_machine_ids: &HashSet<String>,
    visible_local_project_keys: &HashSet<String>,
    options: &SessionVisibilityOptions<'_>,
) -> SessionVisibilityState {
    if is_session_read_shared(
        session,
        options.read_shared_sessions,
        options.sessions_by_id,
        options.current_user_id,
    ) {
        return SessionVisibilityState::Visible;
    }
    if is_imported_into_workspace(session, options.workspace_id, options.current_user_id) {
        return SessionVisibilityState::Visible;
    }
    if is_session_visible_to_user(
        session,
        visible_machine_ids,
        visible_local_project_keys,
        options.current_user_id,
        options.owned_machine_ids,
        options.open_local_project_machine_ids,
    ) {
        return SessionVisibilityState::Visible;
    }
    let Some(machine_id) = session.machine_id.as_deref() else {
        return SessionVisibilityState::Hidden;
    };
    let visibility_loading = is_local_project_session(session)
        && !options
            .open_local_project_machine_ids
            .is_some_and(|set| set.contains(machine_id))
        && (options.machine_visibility_loading || options.local_project_visibility_loading)
        || (!is_local_project_session(session)
            || options
                .open_local_project_machine_ids
                .is_some_and(|set| set.contains(machine_id)))
            && options.machine_visibility_loading;
    if visibility_loading {
        SessionVisibilityState::Loading
    } else {
        SessionVisibilityState::Hidden
    }
}

pub(crate) fn filter_sessions_by_visibility<'a>(
    sessions: &'a [SessionMachineRecord],
    visible_machine_ids: &HashSet<String>,
    visible_local_project_keys: &HashSet<String>,
    options: &SessionVisibilityOptions<'_>,
) -> Vec<&'a SessionMachineRecord> {
    if sessions.is_empty() {
        return Vec::new();
    }
    if !options.workspace_history_readable
        && visible_machine_ids.is_empty()
        && visible_local_project_keys.is_empty()
        && non_empty(options.current_user_id).is_none()
        && options.read_shared_sessions.is_none_or(HashMap::is_empty)
    {
        return Vec::new();
    }
    sessions
        .iter()
        .filter(|session| {
            resolve_session_visibility_state(
                session,
                visible_machine_ids,
                visible_local_project_keys,
                options,
            ) == SessionVisibilityState::Visible
        })
        .collect()
}

/// Only a current, verified, permitted view shares its machine (`isUsableSharedMachineView`).
pub(crate) fn is_usable_shared_machine_view(
    machine_id: &str,
    view: &DesktopEncryptedMachineSharing,
) -> bool {
    view.machine_id == machine_id
        && view.shared_with_team
        && view.denied_reason.is_none()
        && !view.removed
        && !view.unavailable
}

/// Extracts conversation read grants from a verified sharing view (`sessionReadGrantsFromSharing`).
/// A removed or unverified view grants none.
pub(crate) fn session_read_grants_from_sharing(
    view: &DesktopEncryptedMachineSharing,
) -> SessionReadGrants {
    let sessions: &[DesktopEncryptedSessionGrant] = if view.removed || view.unavailable {
        &[]
    } else {
        &view.sessions
    };
    let mut read_shared_session_ids = Vec::new();
    let mut member_read_shared_sessions = Vec::new();
    for grant in sessions {
        match &grant.member_user_id {
            None => read_shared_session_ids.push(grant.session_id.clone()),
            Some(user_id) => member_read_shared_sessions.push(MemberReadGrant {
                session_id: grant.session_id.clone(),
                user_id: user_id.clone(),
            }),
        }
    }
    SessionReadGrants {
        machine_id: view.machine_id.clone(),
        read_shared_session_ids,
        member_read_shared_sessions,
    }
}
