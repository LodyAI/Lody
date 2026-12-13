use lody_ports::{MachineId, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::loro_repo_types::{
    DocNodeKind, DocRootContainerKind, DocSchema, FlockEntry, FlockKey, FlockOp, RepoError,
    RoomKey, WirePatch, WirePath, WirePatternSeg, WireValue,
};
use loro_repo_client::{ClientError, DocHandle, Namespace};
use serde_json::Value;
use std::collections::BTreeMap;

pub(crate) const SESSION_DOC_PREFIX: &str = "session-";
pub(crate) const LEGACY_SESSION_COMMENT_DOC_PREFIX: &str = "session-comment-";
pub(crate) const SCHEDULE_DOC_PREFIX: &str = "schedule-";
pub(crate) const PREVIEW_COMMENT_DOC_PREFIX: &str = "preview-comment-";

/// Canonical workspace Flock room id (`{workspaceId}:wf:workspace`).
pub(crate) fn workspace_flock_id(workspace_id: &WorkspaceId) -> String {
    format!("{}:wf:workspace", workspace_id.0)
}

/// Canonical machine Flock room id (`{workspaceId}:mf:{machineId}`).
pub(crate) fn machine_flock_id(workspace_id: &WorkspaceId, machine_id: &MachineId) -> String {
    format!("{}:mf:{}", workspace_id.0, machine_id.0)
}

/// Canonical schedule registry Flock room id (`{workspaceId}:sr`).
pub(crate) fn schedule_registry_flock_id(workspace_id: &WorkspaceId) -> String {
    format!("{}:sr", workspace_id.0)
}

/// Canonical workspace automation Flock room id (`{workspaceId}:automations`).
pub(crate) fn automation_flock_id(workspace_id: &WorkspaceId) -> String {
    format!("{}:automations", workspace_id.0)
}

/// Canonical workspace settings Flock room id (`{workspaceId}:settings`).
pub(crate) fn settings_flock_id(workspace_id: &WorkspaceId) -> String {
    format!("{}:settings", workspace_id.0)
}

/// Canonical workspace E2EE device notes Flock room id (`{workspaceId}:dn`).
pub(crate) fn device_notes_flock_id(workspace_id: &WorkspaceId) -> String {
    format!("{}:dn", workspace_id.0)
}

/// Canonical session LoroDoc room id (`session-{sessionId}`).
pub(crate) fn session_doc_id(session_id: &SessionId) -> String {
    format!("{SESSION_DOC_PREFIX}{}", session_id.0)
}

/// Canonical session `DocSchema` aligned with TS `sessionDocSchema` so `mq` is created
/// and resolved as a `MovableList` root and string fields stay atomic values.
pub(crate) fn session_doc_schema() -> DocSchema {
    session_doc_schema_for_mq(DocRootContainerKind::MovableList)
}

fn session_doc_schema_for_mq(mq_kind: DocRootContainerKind) -> DocSchema {
    DocSchema {
        roots: BTreeMap::from([
            ("session".to_string(), DocRootContainerKind::Map),
            ("history".to_string(), DocRootContainerKind::List),
            ("mq".to_string(), mq_kind),
            ("meta".to_string(), DocRootContainerKind::Map),
            ("control".to_string(), DocRootContainerKind::Map),
            ("humanInputReceipts".to_string(), DocRootContainerKind::Map),
            ("cancelRequest".to_string(), DocRootContainerKind::Map),
            ("forkOperation".to_string(), DocRootContainerKind::Map),
            ("notification".to_string(), DocRootContainerKind::Map),
            ("preview".to_string(), DocRootContainerKind::Map),
            (
                "externalHistoryCursor".to_string(),
                DocRootContainerKind::Map,
            ),
            ("acpRuntimeConfig".to_string(), DocRootContainerKind::Map),
        ]),
        rules: Vec::new(),
        default_object: Some(DocNodeKind::Map),
        default_array: Some(DocNodeKind::List),
        default_string: Some(DocNodeKind::Value),
        cid_patterns: vec![vec![WirePatternSeg::Key("mq".into()), WirePatternSeg::Any]],
    }
}

fn session_doc_with_mq_kind(
    ns: &Namespace,
    session_id: &SessionId,
    mq_kind: DocRootContainerKind,
) -> DocHandle {
    let schema = session_doc_schema_for_mq(mq_kind);
    let roots = schema.roots.clone();
    ns.doc(session_doc_id(session_id), Some(schema))
        .with_root_containers(roots)
}

/// Opens a session [`DocHandle`] with the canonical `MovableList`-backed `mq` schema.
pub(crate) fn session_doc(ns: &Namespace, session_id: &SessionId) -> DocHandle {
    session_doc_with_mq_kind(ns, session_id, DocRootContainerKind::MovableList)
}

/// Opens a session [`DocHandle`] preserving a legacy plain-`List` `mq` root without migration
/// while still enforcing all sibling root schemas and atomic string fields.
pub(crate) fn legacy_list_mq_session_doc(ns: &Namespace, session_id: &SessionId) -> DocHandle {
    session_doc_with_mq_kind(ns, session_id, DocRootContainerKind::List)
}

/// Returns `true` only when `err` specifically reports a legacy plain-`List` `mq` root
/// conflicting with `MovableList`, so mixed-root or non-`List` mismatches never fall back.
pub(crate) fn is_incompatible_root_client_error(err: &ClientError) -> bool {
    let ClientError::Rpc(RepoError::InvalidPatch(msg)) = err else {
        return false;
    };
    msg == r#"root container "mq" already exists with incompatible type List"#
        || msg == r#"root container "mq" kind mismatch: stored List, requested MovableList"#
        || msg == r#"root container "mq" kind mismatch: declared List, requested MovableList"#
}

pub(crate) fn is_path_not_found_client_error(err: &ClientError) -> bool {
    matches!(
        err,
        ClientError::Rpc(RepoError::InvalidPatch(msg)) if msg == "path not found"
    )
}

/// Canonical schedule LoroDoc room id (`schedule-{scheduleId}`).
pub(crate) fn schedule_doc_id(schedule_id: &str) -> String {
    format!("{SCHEDULE_DOC_PREFIX}{schedule_id}")
}

/// Canonical preview-comment LoroDoc room id (`preview-comment-{targetId}`).
pub(crate) fn preview_comment_doc_id(target_id: &str) -> String {
    format!("{PREVIEW_COMMENT_DOC_PREFIX}{target_id}")
}

/// Canonical session Roost room id (`session-{sessionId}`).
pub(crate) fn session_roost_id(session_id: &SessionId) -> String {
    format!("{SESSION_DOC_PREFIX}{}", session_id.0)
}

/// Canonical session ephemeral presence room key.
pub(crate) fn session_presence_room(session_id: &SessionId) -> RoomKey {
    RoomKey::doc(session_doc_id(session_id))
}

/// Parses a `doc_id` from `repo-meta` into a `session_id`, ignoring legacy
/// `session-comment-*` tombstones per `packages/shared/src/loro-streams-routing.ts`.
pub(crate) fn parse_session_id_from_doc_id(doc_id: &str) -> Option<&str> {
    if doc_id.starts_with(LEGACY_SESSION_COMMENT_DOC_PREFIX) {
        return None;
    }
    doc_id
        .strip_prefix(SESSION_DOC_PREFIX)
        .filter(|sid| !sid.is_empty())
}

pub(crate) fn wire_value_from_json(value: &Value) -> PortResult<WireValue> {
    serde_json::from_value(value.clone()).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid wire value: {err}"),
        )
    })
}

pub(crate) fn json_from_wire_value(value: WireValue) -> PortResult<Value> {
    serde_json::to_value(value)
        .map_err(|err| PortError::new(PortErrorKind::Internal, format!("encode json value: {err}")))
}

pub(crate) fn wire_path_from_segments(segments: &[Value]) -> PortResult<WirePath> {
    serde_json::from_value(Value::Array(segments.to_vec())).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid json path: {err}"),
        )
    })
}

pub(crate) fn wire_patch_from_ops(ops: Value) -> PortResult<WirePatch> {
    serde_json::from_value(ops).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid json patch: {err}"),
        )
    })
}

pub(crate) fn flock_key(parts: &[&str]) -> FlockKey {
    parts
        .iter()
        .filter_map(|p| wire_value_from_json(&Value::String((*p).to_string())).ok())
        .collect()
}

pub(crate) fn flock_put(parts: &[&str], value: &Value) -> PortResult<FlockOp> {
    Ok(FlockOp::Put {
        key: flock_key(parts),
        value: wire_value_from_json(value)?,
    })
}

pub(crate) fn flock_delete(parts: &[&str]) -> FlockOp {
    FlockOp::Delete {
        key: flock_key(parts),
    }
}

pub(crate) fn flock_entry_key_strings(entry: &FlockEntry) -> Vec<String> {
    entry
        .key
        .iter()
        .filter_map(|k| serde_json::to_value(k).ok())
        .filter_map(|v| v.as_str().map(ToOwned::to_owned))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{is_incompatible_root_client_error, session_doc_schema, session_doc_schema_for_mq};
    use loro_repo_client::ClientError;
    use loro_repo_client::loro_repo_types::{DocNodeKind, DocRootContainerKind, RepoError};

    #[test]
    fn session_doc_schema_keeps_movable_list_and_legacy_variant_preserves_siblings() {
        let canonical = session_doc_schema();
        assert_eq!(
            canonical.roots.get("mq"),
            Some(&DocRootContainerKind::MovableList)
        );
        assert_eq!(canonical.default_string, Some(DocNodeKind::Value));

        let legacy = session_doc_schema_for_mq(DocRootContainerKind::List);
        assert_eq!(legacy.roots.get("mq"), Some(&DocRootContainerKind::List));
        assert_eq!(legacy.default_string, canonical.default_string);
        assert_eq!(legacy.cid_patterns, canonical.cid_patterns);
        for (name, kind) in &canonical.roots {
            if name != "mq" {
                assert_eq!(legacy.roots.get(name), Some(kind));
            }
        }
    }

    #[test]
    fn incompatible_root_matcher_accepts_only_legacy_list_mq_errors() {
        for msg in [
            r#"root container "mq" already exists with incompatible type List"#,
            r#"root container "mq" kind mismatch: stored List, requested MovableList"#,
            r#"root container "mq" kind mismatch: declared List, requested MovableList"#,
        ] {
            let err = ClientError::Rpc(RepoError::InvalidPatch(msg.to_string()));
            assert!(
                is_incompatible_root_client_error(&err),
                "expected match: {msg}"
            );
        }

        for non_legacy_msg in [
            r#"root container "mq" already exists with incompatible type Map"#,
            r#"root container "mq" already exists with incompatible type Text"#,
            r#"root container "session" already exists with incompatible type List"#,
            r#"root container "control" kind mismatch: stored List, requested Map"#,
            r#"root container "meta" already exists with incompatible type List"#,
            r#"root container "history" already exists with incompatible type MovableList"#,
            "path not found",
        ] {
            let err = ClientError::Rpc(RepoError::InvalidPatch(non_legacy_msg.to_string()));
            assert!(
                !is_incompatible_root_client_error(&err),
                "unexpected match for non-legacy-mq error: {non_legacy_msg}"
            );
        }
        assert!(!is_incompatible_root_client_error(&ClientError::Closed));
    }
}
