use super::parse_meta_session_info;
use crate::hub::{LoroEngineHub, flock_key_str, session_meta_range_query};
use lody_ports::{
    LocalProjectId, LoroMetaSessionInfo, MachineId, MachinePrPollSessionMeta,
    MachineSessionLifecycleScan, PortError, PortErrorKind, PortResult, SessionId,
    SessionMetaSnapshot, SessionPullRequestLink, SessionRunStatus, TurnId, UserId, WorkspaceId,
};
use loro_json_patch::codec::JsonCodecOptions;
use loro_json_patch::{JsonValue, json_value_to_serde};
use loro_repo_engine::RoomKey;
use loro_repo_types::{FlockScanQuery, TxId};
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

const MAX_E_M_CONSISTENCY_ATTEMPTS: usize = 12;

fn wire_json_to_serde(value: &JsonValue) -> PortResult<Value> {
    json_value_to_serde(value, JsonCodecOptions::default())
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
}

fn non_empty_trimmed_str(val: Option<&Value>) -> Option<String> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn is_lifecycle_meta_field(field: &str) -> bool {
    matches!(
        field,
        "machineId"
            | "userId"
            | "agentConfigId"
            | "cliType"
            | "agentType"
            | "isArchived"
            | "deleted"
            | "isDeleted"
            | "latestUserMsgId"
            | "lastHandledUserMsgId"
            | "processingUserMsgId"
            | "processingOwnedInputId"
            | "lastCanceledTurn"
            | "messageQueueUpdatedAt"
            | "acpSessionId"
            | "historyBackend"
            | "useWorktree"
            | "isWorktree"
            | "baseBranch"
            | "branchName"
            | "parentSessionId"
            | "repoFullName"
            | "project"
            | "projectKind"
            | "localProjectId"
            | "localProjectPath"
    )
}

fn is_snapshot_meta_field(field: &str) -> bool {
    matches!(
        field,
        "rootSessionId"
            | "userId"
            | "machineId"
            | "baseBranch"
            | "title"
            | "isArchived"
            | "status"
            | "queuePaused"
            | "queuedCount"
            | "agentConfigId"
            | "agentConfigFingerprint"
            | "latestUserMsgId"
            | "lastHandledUserMsgId"
            | "project"
            | "pullRequests"
            | "linkedPullRequests"
    ) || field.starts_with("prLink:")
        || field.starts_with("prLifecycle:")
}

fn is_pr_poll_meta_field(field: &str) -> bool {
    matches!(
        field,
        "machineId"
            | "userId"
            | "deleted"
            | "isDeleted"
            | "isArchived"
            | "status"
            | "parentSessionId"
            | "branchName"
            | "lastMessageAt"
            | "project"
            | "projectKind"
            | "projectRun"
            | "localProjectId"
            | "repoFullName"
            | "githubRepoFullName"
            | "remoteRepo"
            | "pullRequests"
            | "linkedPullRequests"
    ) || field.starts_with("prLink:")
        || field.starts_with("prLifecycle:")
}

fn raw_fields_owner_machine_id(raw_fields: &[(String, JsonValue)]) -> &str {
    for (k, v) in raw_fields.iter().rev() {
        if k == "machineId" {
            return match v {
                JsonValue::String(s) => s.as_str(),
                _ => "",
            };
        }
    }
    ""
}

struct SessionStreamState<Out> {
    active_rooms: BTreeMap<String, bool>,
    current_room_id: Option<String>,
    current_is_active: bool,
    raw_fields: Vec<(String, JsonValue)>,
    current_fields: serde_json::Map<String, Value>,
    out: Out,
}

impl<Out: Default> SessionStreamState<Out> {
    fn new(active_rooms: BTreeMap<String, bool>) -> Self {
        Self {
            active_rooms,
            current_room_id: None,
            current_is_active: false,
            raw_fields: Vec::new(),
            current_fields: serde_json::Map::new(),
            out: Out::default(),
        }
    }

    fn reset_for_m_retry(&mut self) {
        for seen in self.active_rooms.values_mut() {
            *seen = false;
        }
        self.current_room_id = None;
        self.current_is_active = false;
        self.raw_fields.clear();
        self.current_fields.clear();
        self.out = Out::default();
    }

    fn flush_current(
        &mut self,
        sid: &str,
        owner_machine_filter: Option<&str>,
        finalize_session: &mut impl FnMut(&str, bool, &serde_json::Map<String, Value>, &mut Out),
    ) -> PortResult<()> {
        if let Some(target_mid) = owner_machine_filter
            && raw_fields_owner_machine_id(&self.raw_fields) != target_mid
        {
            self.raw_fields.clear();
            return Ok(());
        }
        self.current_fields.clear();
        for (k, v) in self.raw_fields.drain(..) {
            self.current_fields.insert(k, wire_json_to_serde(&v)?);
        }
        finalize_session(
            sid,
            self.current_is_active,
            &self.current_fields,
            &mut self.out,
        );
        Ok(())
    }
}

/// Streams `["e", "session-"]..["e", "session."]` and `["m", "session-"]..["m", "session."]`
/// using bounded `FlockScanPage` calls, aggregating one session at a time in Flock key order.
fn stream_session_meta_rooms_paged<Out: Default>(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    include_tombstoned: bool,
    owner_machine_filter: Option<&str>,
    field_filter: impl FnMut(&str) -> bool,
    finalize_session: impl FnMut(&str, bool, &serde_json::Map<String, Value>, &mut Out),
) -> PortResult<Out> {
    stream_session_meta_rooms_paged_with_hook(
        hub,
        workspace_id,
        include_tombstoned,
        ScanTarget::Collect(owner_machine_filter, None),
        field_filter,
        finalize_session,
        |_| {},
    )
}

enum ScanTarget<'a> {
    Collect(Option<&'a str>, Option<&'a str>),
    VisitOnce,
}

pub(crate) fn visit_active_sessions_once(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    visit: &mut dyn FnMut(&str, &serde_json::Map<String, Value>),
) -> PortResult<()> {
    stream_session_meta_rooms_paged_with_hook(
        hub,
        workspace_id,
        false,
        ScanTarget::VisitOnce,
        |_| true,
        |sid, _, fields, _: &mut ()| visit(sid, fields),
        |_| {},
    )
}

fn stream_session_meta_rooms_paged_with_hook<Out: Default>(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    include_tombstoned: bool,
    scope: ScanTarget<'_>,
    mut field_filter: impl FnMut(&str) -> bool,
    mut finalize_session: impl FnMut(&str, bool, &serde_json::Map<String, Value>, &mut Out),
    mut after_e_scan: impl FnMut(usize),
) -> PortResult<Out> {
    if !hub.has_namespace_loaded_or_on_disk(workspace_id) {
        return Ok(Out::default());
    }
    let meta_room = RoomKey::meta();
    // An external visitor can already have seen a partial page. Only internal
    // collectors own their output and can safely retry by resetting it.
    let (owner_machine_filter, only_room, attempts, pages) = match scope {
        ScanTarget::Collect(mid, room) => (
            mid,
            room,
            MAX_E_M_CONSISTENCY_ATTEMPTS,
            LoroEngineHub::FLOCK_PAGE_ATTEMPTS,
        ),
        ScanTarget::VisitOnce => (None, None, 1, 1),
    };
    let query = |section: &str| match only_room {
        Some(id) => FlockScanQuery {
            prefix: Some(crate::hub::flock_key(&[section, id])),
            start: None,
            end: None,
            limit: None,
        },
        None => session_meta_range_query(section),
    };
    let e_query = query("e");
    let m_query = query("m");

    for attempt in 0..attempts {
        let mut active_rooms: BTreeMap<String, bool> = BTreeMap::new();
        let e_tx = hub.flock_scan_range_raw_paged_with_budget(
            workspace_id,
            &meta_room,
            e_query.clone(),
            LoroEngineHub::DEFAULT_FLOCK_PAGE_BUDGET,
            pages,
            &mut active_rooms,
            |rooms| rooms.clear(),
            |rooms, entry| {
                if entry.key.len() == 2
                    && matches!(entry.value.0, JsonValue::Bool(true))
                    && let Some(room_id) = flock_key_str(&entry.key, 1)
                    && room_id.starts_with("session-")
                {
                    rooms.insert(room_id.to_string(), false);
                }
                Ok(())
            },
            || {},
        )?;
        let Some(e_tx_id) = e_tx else {
            return Ok(Out::default());
        };
        after_e_scan(attempt);
        if !include_tombstoned && active_rooms.is_empty() {
            return Ok(Out::default());
        }

        let mut state = SessionStreamState::new(active_rooms);
        let m_tx = hub.flock_scan_range_raw_paged_with_budget(
            workspace_id,
            &meta_room,
            m_query.clone(),
            LoroEngineHub::DEFAULT_FLOCK_PAGE_BUDGET,
            pages,
            &mut state,
            SessionStreamState::reset_for_m_retry,
            |st, entry| {
                let Some(room_id) = flock_key_str(&entry.key, 1) else {
                    return Ok(());
                };
                if !room_id.starts_with("session-") {
                    return Ok(());
                }
                let is_active = if let Some(seen) = st.active_rooms.get_mut(room_id) {
                    *seen = true;
                    true
                } else {
                    false
                };
                if !include_tombstoned && !is_active {
                    return Ok(());
                }

                if st.current_room_id.as_deref() != Some(room_id) {
                    if let Some(prev_room) = st.current_room_id.take()
                        && let Some(sid) = prev_room.strip_prefix("session-")
                    {
                        st.flush_current(sid, owner_machine_filter, &mut finalize_session)?;
                    }
                    st.raw_fields.clear();
                    st.current_room_id = Some(room_id.to_string());
                    st.current_is_active = is_active;
                }

                if entry.key.len() == 2 {
                    if let JsonValue::Object(obj) = &entry.value.0 {
                        for (k, v) in obj.iter() {
                            if field_filter(k) {
                                st.raw_fields.push((k.clone(), v.clone()));
                            }
                        }
                    }
                } else if entry.key.len() >= 3
                    && let Some(field) = flock_key_str(&entry.key, 2)
                    && field_filter(field)
                {
                    st.raw_fields.push((field.to_string(), entry.value.0));
                }
                Ok(())
            },
            || {},
        )?;

        if m_tx != Some(e_tx_id) {
            std::thread::yield_now();
            continue;
        }

        if let Some(last_room) = state.current_room_id.take()
            && let Some(sid) = last_room.strip_prefix("session-")
        {
            state.flush_current(sid, owner_machine_filter, &mut finalize_session)?;
        }
        if owner_machine_filter.is_none_or(|mid| mid.is_empty()) {
            let empty = serde_json::Map::new();
            for (room_id, seen) in &state.active_rooms {
                if !*seen && let Some(sid) = room_id.strip_prefix("session-") {
                    finalize_session(sid, true, &empty, &mut state.out);
                }
            }
        }
        return Ok(state.out);
    }

    Err(PortError::new(
        PortErrorKind::Unavailable,
        "meta scan observed concurrent writes between existence and metadata scans",
    ))
}

/// Lists all alive (`e["session-<id>"] == true`) session metadata maps using bounded `FlockScanPage`.
pub(crate) fn list_active_session_meta_fields_paged(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
) -> PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
    let mut rows = stream_session_meta_rooms_paged(
        hub,
        workspace_id,
        false,
        None,
        |_| true,
        |sid, _is_active, fields, out: &mut Vec<(String, serde_json::Map<String, Value>)>| {
            out.push((sid.to_string(), fields.clone()));
        },
    )?;
    rows.sort_by(|(a, _), (b, _)| a.cmp(b));
    Ok(rows)
}

/// Streams active sessions owned by `machine_id` with field projection via `FlockScanPage`.
pub(crate) fn list_machine_sessions_needing_dispatch(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> PortResult<Vec<LoroMetaSessionInfo>> {
    Ok(scan_machine_session_lifecycle(hub, workspace_id, machine_id)?.active)
}

#[derive(Default, Clone)]
struct MachineProjection {
    active: Vec<LoroMetaSessionInfo>,
    tombstoned: Vec<LoroMetaSessionInfo>,
    prs: Vec<MachinePrPollSessionMeta>,
    children: BTreeMap<String, String>,
}

impl MachineProjection {
    fn lifecycle(self) -> MachineSessionLifecycleScan {
        MachineSessionLifecycleScan {
            active: self.active,
            tombstoned: self.tombstoned,
        }
    }
}

struct CachedScan {
    machine: String,
    tx: TxId,
    scan: MachineProjection,
}
type ScanSlot = Arc<Mutex<Option<CachedScan>>>;
#[derive(Default)]
pub(crate) struct LifecycleScans(Mutex<BTreeMap<String, ScanSlot>>);

impl LifecycleScans {
    fn slot(&self, namespace: &str) -> ScanSlot {
        let mut slots = self.0.lock();
        if slots.len() >= 16 && !slots.contains_key(namespace) {
            slots.retain(|_, s| Arc::strong_count(s) > 1);
            if slots.len() >= 16 {
                return ScanSlot::default();
            }
        }
        slots.entry(namespace.to_string()).or_default().clone()
    }
}

/// Streams both active and tombstoned sessions owned by `machine_id` in one pass over Meta.
pub(crate) fn scan_machine_session_lifecycle(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> PortResult<MachineSessionLifecycleScan> {
    machine_projection(hub, workspace_id, machine_id).map(MachineProjection::lifecycle)
}

fn machine_projection(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> PortResult<MachineProjection> {
    if !hub.has_namespace_loaded_or_on_disk(workspace_id) {
        return Ok(Default::default());
    }
    let slot = hub.lifecycle_scans.slot(&workspace_id.0);
    let mut guard = slot.lock();
    let room = RoomKey::meta();
    let probe = || {
        hub.probe_flock_room_tx(workspace_id, &room)
            .map(|(_, tx)| tx)
    };
    let Ok(before) = probe() else {
        return scan_lifecycle(hub, workspace_id, machine_id, None, |_| {});
    };
    if let Some(old) = guard
        .as_mut()
        .filter(|old| old.machine == machine_id && before != TxId::ZERO)
    {
        if before == old.tx {
            return Ok(old.scan.clone());
        }
        if let Some(ids) =
            hub.flock_sync_cache
                .changed_meta_sessions(&workspace_id.0, old.tx, before)
        {
            let mut next = old.scan.clone();
            next.active.retain(|s| !ids.contains(&s.session_id));
            next.tombstoned.retain(|s| !ids.contains(&s.session_id));
            next.prs.retain(|s| !ids.contains(&s.session_id.0));
            next.children.retain(|id, _| !ids.contains(id));
            for sid in ids {
                let changed = scan_lifecycle(
                    hub,
                    workspace_id,
                    machine_id,
                    Some(&format!("session-{sid}")),
                    |_| {},
                )?;
                next.prs.extend(changed.prs);
                next.children.extend(changed.children);
                next.active.extend(changed.active);
                next.tombstoned.extend(changed.tombstoned);
            }
            if probe()? == before {
                next.prs.sort_by(|a, b| a.session_id.0.cmp(&b.session_id.0));
                next.active.sort_by(|a, b| a.session_id.cmp(&b.session_id));
                next.tombstoned
                    .sort_by(|a, b| a.session_id.cmp(&b.session_id));
                if next.active.len() + next.tombstoned.len() <= 512 {
                    old.tx = before;
                    old.scan = next.clone();
                } else {
                    *guard = None;
                }
                return Ok(next);
            }
        }
    }
    let scan = scan_lifecycle(hub, workspace_id, machine_id, None, |_| {})?;
    if before != TxId::ZERO
        && scan.active.len() + scan.tombstoned.len() <= 512
        && probe()? == before
    {
        *guard = Some(CachedScan {
            machine: machine_id.to_owned(),
            tx: before,
            scan: scan.clone(),
        });
        hub.flock_sync_cache
            .ensure_watcher(hub.engine(), &workspace_id.0, &room);
    }
    Ok(scan)
}

#[cfg(test)]
pub(super) fn scan_machine_session_lifecycle_with_after_e_hook(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    after_e_scan: impl FnMut(usize),
) -> PortResult<MachineSessionLifecycleScan> {
    scan_lifecycle(hub, workspace_id, machine_id, None, after_e_scan)
        .map(MachineProjection::lifecycle)
}

fn scan_lifecycle(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    only_room: Option<&str>,
    after_e_scan: impl FnMut(usize),
) -> PortResult<MachineProjection> {
    stream_session_meta_rooms_paged_with_hook(
        hub,
        workspace_id,
        true,
        ScanTarget::Collect(Some(machine_id), only_room),
        |field| {
            is_lifecycle_meta_field(field) || is_pr_poll_meta_field(field) || field == "deletedAt"
        },
        |sid, is_active, fields, out: &mut MachineProjection| {
            let owner_mid = fields
                .get("machineId")
                .and_then(Value::as_str)
                .unwrap_or("");
            if owner_mid != machine_id {
                return;
            }
            if is_active {
                let info = parse_meta_session_info(sid, fields);
                if !machine_id.is_empty()
                    && !info.is_deleted
                    && fields.get("deletedAt").is_none_or(Value::is_null)
                    && let Some(parent) = non_empty_trimmed_str(fields.get("parentSessionId"))
                {
                    out.children.insert(sid.to_owned(), parent);
                }
                if !info.is_deleted {
                    append_pr_session(sid, fields, &mut out.prs);
                }
                out.active.push(info);
            } else {
                out.tombstoned.push(parse_deleted_meta_info(sid, fields));
            }
        },
        after_e_scan,
    )
}

/// Streams `SessionMetaSnapshot`s for active sessions without copying unprojected Meta fields.
pub(crate) fn list_session_meta_snapshots_paged(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
) -> PortResult<Vec<SessionMetaSnapshot>> {
    stream_session_meta_rooms_paged(
        hub,
        workspace_id,
        false,
        None,
        is_snapshot_meta_field,
        |sid, _is_active, fields, out: &mut Vec<SessionMetaSnapshot>| {
            out.push(meta_fields_to_snapshot(workspace_id, sid, fields));
        },
    )
}

/// Streams slim PR-polling projections for active, non-archived sessions owned by `machine_id`.
pub(crate) fn list_machine_pr_poll_sessions(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> PortResult<Vec<MachinePrPollSessionMeta>> {
    Ok(machine_projection(hub, workspace_id, machine_id)?.prs)
}

pub(crate) fn list_diff_children(
    hub: &LoroEngineHub,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    owner: &str,
) -> PortResult<Vec<SessionId>> {
    Ok(machine_projection(hub, workspace_id, machine_id)?
        .children
        .into_iter()
        .filter_map(|(sid, parent)| (parent == owner).then_some(SessionId(sid)))
        .collect())
}

fn extract_remote_from_object(
    obj: &serde_json::Map<String, Value>,
    kind_hint: Option<&str>,
) -> Option<(String, String, String)> {
    if let Some(rr) = obj.get("remoteRepo").and_then(Value::as_object)
        && let (Some(provider), Some(base_url), Some(repo_path)) = (
            non_empty_trimmed_str(rr.get("provider")),
            non_empty_trimmed_str(rr.get("baseUrl")),
            non_empty_trimmed_str(rr.get("repoPath")),
        )
    {
        return Some((
            provider.to_ascii_lowercase(),
            base_url.trim_end_matches('/').to_owned(),
            repo_path,
        ));
    }
    if kind_hint == Some("gitlab") {
        return None;
    }
    non_empty_trimmed_str(obj.get("repoFullName"))
        .or_else(|| non_empty_trimmed_str(obj.get("githubRepoFullName")))
        .map(|repo| ("github".to_owned(), "https://github.com".to_owned(), repo))
}

fn extract_discovery_repos(
    fields: &serde_json::Map<String, Value>,
    branch_name: Option<&str>,
) -> (Vec<lody_ports::MachinePrDiscoveryRepo>, BTreeSet<String>) {
    let mut out = Vec::new();
    let mut native_github_repos = BTreeSet::new();
    if let Some(members) = fields
        .get("projectRun")
        .and_then(|pr| pr.get("members"))
        .and_then(Value::as_object)
    {
        for (member_id, member_val) in members {
            let Some(member) = member_val.as_object() else {
                continue;
            };
            let src_obj = member.get("src").and_then(Value::as_object);
            let src_kind = src_obj.and_then(|s| non_empty_trimmed_str(s.get("kind")));
            let checkout_kind = member
                .get("repositoryCheckout")
                .and_then(Value::as_object)
                .and_then(|c| non_empty_trimmed_str(c.get("kind")));
            let remote = if src_kind.as_deref() == Some("github") {
                src_obj
                    .and_then(|s| non_empty_trimmed_str(s.get("repoFullName")))
                    .map(|repo| ("github".to_owned(), "https://github.com".to_owned(), repo))
            } else {
                extract_remote_from_object(member, src_kind.as_deref())
            };
            let Some((provider, base_url, repo_path)) = remote else {
                continue;
            };
            let native_credentials = provider == "github"
                && (src_kind.as_deref() == Some("local")
                    || checkout_kind.as_deref() == Some("local"));
            if native_credentials {
                native_github_repos.insert(repo_path.to_ascii_lowercase());
            }
            let Some(branch) = non_empty_trimmed_str(member.get("branch")) else {
                continue;
            };
            out.push(lody_ports::MachinePrDiscoveryRepo {
                member_id: Some(member_id.clone()),
                provider,
                base_url,
                repo_path,
                branch,
                native_credentials,
            });
        }
        return (out, native_github_repos);
    }
    let Some(branch) = branch_name else {
        return (out, native_github_repos);
    };
    let project_obj = fields.get("project").and_then(Value::as_object);
    let project_kind = project_obj
        .and_then(|p| non_empty_trimmed_str(p.get("kind")))
        .or_else(|| non_empty_trimmed_str(fields.get("projectKind")));
    let remote = project_obj
        .and_then(|p| extract_remote_from_object(p, project_kind.as_deref()))
        .or_else(|| extract_remote_from_object(fields, project_kind.as_deref()));
    if let Some((provider, base_url, repo_path)) = remote {
        out.push(lody_ports::MachinePrDiscoveryRepo {
            member_id: None,
            provider,
            base_url,
            repo_path,
            branch: branch.to_owned(),
            native_credentials: false,
        });
    }
    (out, native_github_repos)
}

fn append_pr_session(
    sid: &str,
    fields: &serde_json::Map<String, Value>,
    out: &mut Vec<MachinePrPollSessionMeta>,
) {
    let is_archived_field = fields.get("isArchived").and_then(Value::as_bool);
    let is_archived = is_archived_field.unwrap_or(false)
        || (is_archived_field != Some(false)
            && fields
                .get("status")
                .and_then(|v| v.get("type").or(Some(v)))
                .and_then(Value::as_str)
                == Some("archived"));
    if is_archived {
        return;
    }

    let linked_pull_requests = resolve_session_pull_request_links(fields);
    let parent_session_id = non_empty_trimmed_str(fields.get("parentSessionId"));
    let mut unlinked_pr_keys = BTreeSet::new();
    let mut pr_link_raw_keys = Vec::new();
    for (field, val) in fields {
        let Some(raw_key) = field.strip_prefix("prLink:") else {
            continue;
        };
        match val.get("k").and_then(Value::as_str) {
            Some("u") => {
                unlinked_pr_keys.insert(raw_key.to_string());
            }
            Some("l") => {
                pr_link_raw_keys.push(raw_key.to_string());
            }
            _ => {}
        }
    }
    let discovery_branch = non_empty_trimmed_str(fields.get("branchName"));
    let last_message_at_ms = fields.get("lastMessageAt").and_then(|v| {
        v.as_i64()
            .or_else(|| v.as_f64().filter(|n| n.is_finite()).map(|n| n as i64))
    });
    let local_project_id = fields
        .get("project")
        .and_then(Value::as_object)
        .and_then(|p| non_empty_trimmed_str(p.get("localProjectId")))
        .or_else(|| non_empty_trimmed_str(fields.get("localProjectId")));
    let (discovery_repos, native_github_repos) =
        extract_discovery_repos(fields, discovery_branch.as_deref());
    let has_local_discovery = discovery_branch.is_some() && local_project_id.is_some();
    if linked_pull_requests.is_empty()
        && pr_link_raw_keys.is_empty()
        && parent_session_id.is_none()
        && discovery_repos.is_empty()
        && !has_local_discovery
    {
        return;
    }
    let owner_user_id = UserId(
        non_empty_trimmed_str(fields.get("userId")).unwrap_or_else(|| "local-host".to_string()),
    );
    out.push(MachinePrPollSessionMeta {
        session_id: SessionId(sid.to_string()),
        owner_user_id,
        parent_session_id,
        linked_pull_requests,
        unlinked_pr_keys,
        pr_link_raw_keys,
        discovery_branch,
        local_project_id,
        discovery_repos,
        native_github_repos,
        last_message_at_ms,
    });
}

pub(crate) fn parse_deleted_meta_info(
    session_id: &str,
    fields: &serde_json::Map<String, Value>,
) -> LoroMetaSessionInfo {
    let project_obj = fields.get("project").and_then(Value::as_object);
    let project_kind = project_obj
        .and_then(|p| non_empty_trimmed_str(p.get("kind")))
        .or_else(|| non_empty_trimmed_str(fields.get("projectKind")));
    let local_project_id = project_obj
        .and_then(|p| non_empty_trimmed_str(p.get("localProjectId")))
        .or_else(|| non_empty_trimmed_str(fields.get("localProjectId")));
    let local_project_path = project_obj
        .and_then(|p| non_empty_trimmed_str(p.get("path")))
        .or_else(|| non_empty_trimmed_str(fields.get("localProjectPath")));
    let use_worktree = project_obj
        .and_then(|p| p.get("useWorktree").and_then(Value::as_bool))
        .or_else(|| fields.get("useWorktree").and_then(Value::as_bool))
        .unwrap_or(false);
    let is_worktree = fields
        .get("isWorktree")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let project_branch = project_obj.and_then(|p| non_empty_trimmed_str(p.get("branch")));
    let project_new_branch = project_obj.and_then(|p| non_empty_trimmed_str(p.get("newBranch")));
    let base_branch = non_empty_trimmed_str(fields.get("baseBranch"));
    let branch_name = non_empty_trimmed_str(fields.get("branchName"));
    let parent_session_id = non_empty_trimmed_str(fields.get("parentSessionId"));
    let is_gitlab_project = project_kind.as_deref() == Some("gitlab");
    let repo_full_name = if is_gitlab_project {
        None
    } else {
        project_obj
            .and_then(|p| non_empty_trimmed_str(p.get("repoFullName")))
            .or_else(|| non_empty_trimmed_str(fields.get("repoFullName")))
    };
    let gitlab_remote = is_gitlab_project
        .then(|| {
            project_obj
                .and_then(|p| p.get("remoteRepo"))
                .and_then(Value::as_object)
        })
        .flatten();
    let gitlab_base_url = gitlab_remote.and_then(|r| non_empty_trimmed_str(r.get("baseUrl")));
    let gitlab_repo_path = gitlab_remote.and_then(|r| non_empty_trimmed_str(r.get("repoPath")));
    LoroMetaSessionInfo {
        session_id: session_id.to_string(),
        machine_id: fields
            .get("machineId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        owner_user_id: non_empty_trimmed_str(fields.get("userId")),
        agent_config_id: non_empty_trimmed_str(fields.get("agentConfigId")),
        cli_type: fields
            .get("cliType")
            .and_then(Value::as_str)
            .unwrap_or("builtin")
            .to_string(),
        agent_type: fields
            .get("agentType")
            .and_then(Value::as_str)
            .unwrap_or("codex")
            .to_string(),
        project_kind,
        local_project_id,
        local_project_path,
        use_worktree,
        is_worktree,
        project_branch,
        project_new_branch,
        base_branch,
        branch_name,
        parent_session_id,
        repo_full_name,
        gitlab_base_url,
        gitlab_repo_path,
        acp_session_id: None,
        history_backend: non_empty_trimmed_str(fields.get("historyBackend")),
        message_queue_updated_at: None,
        latest_user_msg_id: None,
        last_handled_user_msg_id: None,
        processing_user_msg_id: None,
        last_canceled_turn: None,
        is_archived: true,
        is_deleted: true,
    }
}

fn pull_request_url_key(url: &str) -> Option<String> {
    let trimmed = url.trim();
    let (scheme, rest_with_query) = trimmed.split_once("://")?;
    let scheme_lower = scheme.to_ascii_lowercase();
    let without_frag = rest_with_query.split(['?', '#']).next()?;
    let (host_port, path) = without_frag.split_once('/')?;
    let host_lower = host_port
        .split(':')
        .next()
        .unwrap_or(host_port)
        .to_ascii_lowercase();
    if scheme_lower == "https" && host_lower == "github.com" {
        let segs: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
        if segs.len() >= 3
            && segs[2] == "pull"
            && let Some(num_str) = segs.get(3)
            && let Ok(num) = num_str.parse::<u64>()
            && num > 0
            && segs[0] != "."
            && segs[0] != ".."
            && segs[1] != "."
            && segs[1] != ".."
        {
            return Some(format!(
                "https://github.com/{}/{}/pull/{num}",
                segs[0].to_ascii_lowercase(),
                segs[1].to_ascii_lowercase()
            ));
        }
    }
    if (scheme_lower == "https" || scheme_lower == "http")
        && let Some((before_mr, after_mr)) = path.split_once("/-/merge_requests/")
    {
        let num_seg = after_mr.split('/').next().unwrap_or("");
        if let Ok(num) = num_seg.parse::<u64>()
            && num > 0
        {
            let repo_segs: Vec<&str> = before_mr
                .split('/')
                .filter(|s| !s.is_empty() && *s != "." && *s != "..")
                .collect();
            if !repo_segs.is_empty() {
                return Some(format!(
                    "{scheme_lower}://{}/{}/-/merge_requests/{num}",
                    host_port.to_ascii_lowercase(),
                    repo_segs.join("/").to_ascii_lowercase()
                ));
            }
        }
    }
    None
}

fn is_pull_request_unlinked(fields: &serde_json::Map<String, Value>, url: &str) -> bool {
    let Some(key) = pull_request_url_key(url) else {
        return false;
    };
    let field_name = format!("prLink:{key}");
    let Some(obj) = fields.get(&field_name).and_then(Value::as_object) else {
        return false;
    };
    let k = obj.get("k").and_then(Value::as_str);
    let o = obj.get("o").and_then(Value::as_str);
    let t_valid = obj
        .get("t")
        .and_then(Value::as_f64)
        .is_some_and(f64::is_finite);
    k == Some("u") && matches!(o, Some("s" | "u" | "a")) && t_valid
}

fn read_pull_request_lifecycle_status(
    fields: &serde_json::Map<String, Value>,
    url: &str,
) -> Option<String> {
    let key = pull_request_url_key(url)?;
    let mut best: Option<(i64, String)> = None;
    for source in ["machine", "webhook"] {
        let field_name = format!("prLifecycle:{source}:{key}");
        let Some(obj) = fields.get(&field_name).and_then(Value::as_object) else {
            continue;
        };
        let Some(s) = obj
            .get("s")
            .and_then(Value::as_str)
            .filter(|s| matches!(*s, "draft" | "open" | "closed" | "merged"))
        else {
            continue;
        };
        let Some(u) = obj.get("u").and_then(Value::as_i64).filter(|u| *u > 0) else {
            continue;
        };
        if best.as_ref().is_none_or(|(best_u, _)| u > *best_u) {
            best = Some((u, s.to_string()));
        }
    }
    best.map(|(_, s)| s)
}

fn parse_pull_request_links_array(val: &Value) -> Vec<SessionPullRequestLink> {
    let Some(items) = val.as_array() else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let Some(url) = obj
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let Some(status) = obj
            .get("status")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        out.push(SessionPullRequestLink {
            url: url.to_string(),
            status: status.to_string(),
        });
    }
    out
}

pub(crate) fn resolve_session_pull_request_links(
    fields: &serde_json::Map<String, Value>,
) -> Vec<SessionPullRequestLink> {
    if let Some(prs_val) = fields.get("pullRequests").filter(|v| !v.is_null()) {
        return parse_pull_request_links_array(prs_val)
            .into_iter()
            .filter(|pr| !is_pull_request_unlinked(fields, &pr.url))
            .map(|mut pr| {
                if let Some(lifecycle_status) = read_pull_request_lifecycle_status(fields, &pr.url)
                {
                    pr.status = lifecycle_status;
                }
                pr
            })
            .collect();
    }
    fields
        .get("linkedPullRequests")
        .filter(|v| !v.is_null())
        .map(parse_pull_request_links_array)
        .unwrap_or_default()
}

pub(crate) fn meta_fields_to_snapshot(
    workspace_id: &WorkspaceId,
    session_id: &str,
    fields: &serde_json::Map<String, Value>,
) -> SessionMetaSnapshot {
    let str_field = |key: &str| non_empty_trimmed_str(fields.get(key));
    let is_archived_field = fields.get("isArchived").and_then(Value::as_bool);
    let is_archived = is_archived_field.unwrap_or(false);
    let status = if is_archived {
        SessionRunStatus::Archived
    } else {
        match fields
            .get("status")
            .and_then(|v| v.get("type").or(Some(v)))
            .and_then(Value::as_str)
        {
            Some("preparing") => SessionRunStatus::Preparing,
            Some("running") => SessionRunStatus::Running,
            Some("settling") => SessionRunStatus::Settling,
            Some("archived") if is_archived_field != Some(false) => SessionRunStatus::Archived,
            _ => SessionRunStatus::Idle,
        }
    };
    let local_project_id = fields
        .get("project")
        .filter(|p| {
            p.get("kind")
                .or_else(|| p.get("type"))
                .and_then(Value::as_str)
                == Some("local")
        })
        .and_then(|p| p.get("localProjectId").or_else(|| p.get("id")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| LocalProjectId(s.to_string()));
    let linked_pull_requests = resolve_session_pull_request_links(fields);
    let root_session_id = str_field("rootSessionId").unwrap_or_else(|| session_id.to_string());
    let queued_count = fields
        .get("queuedCount")
        .and_then(Value::as_u64)
        .and_then(|n| usize::try_from(n).ok())
        .unwrap_or(0);
    SessionMetaSnapshot {
        workspace_id: workspace_id.clone(),
        session_id: SessionId(session_id.to_string()),
        root_session_id: SessionId(root_session_id),
        owner_user_id: UserId(str_field("userId").unwrap_or_else(|| "local-host".to_string())),
        owner_machine_id: MachineId(str_field("machineId").unwrap_or_default()),
        deleted: false,
        local_project_id,
        base_branch: str_field("baseBranch"),
        title: str_field("title"),
        status,
        queue_paused: fields
            .get("queuePaused")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        queued_count,
        agent_config_id: str_field("agentConfigId"),
        agent_config_fingerprint: str_field("agentConfigFingerprint"),
        latest_user_msg_id: str_field("latestUserMsgId").map(TurnId),
        last_handled_user_msg_id: str_field("lastHandledUserMsgId").map(TurnId),
        linked_pull_requests,
    }
}
