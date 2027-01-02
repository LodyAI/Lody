use crate::e2ee::VerifiedNamespaceEncryption;
use lody_ports::{
    MachineId, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{
    DocNodeKind, DocRootContainerKind, DocSchema, EphemeralEntryWire, EphemeralOrigin, FlockEntry,
    FlockKey, FlockOp, RemoteConfig, RemoteShardUrls, RepoError, RoomKey, RoomKind, RouteTail,
    StreamRouteRule, WirePatch, WirePath, WirePatternSeg, WireValue,
};
use loro_repo_client::{ClientError, DocHandle, Namespace, Observed};
use serde_json::Value;
use std::collections::BTreeMap;

pub(crate) const DEFAULT_REMOTE_ID: &str = "default";
pub(crate) const LODY_STREAMS_BUCKET_ID: &str = "lody";
pub(crate) const LODY_E2EE_STREAMS_BUCKET_ID: &str = "lody-ec";
const DEFAULT_FILE_INDEX_TTL_SECONDS: u64 = 180 * 86_400;
const EXCLUDE_DOC_PREFIXES: [&str; 2] = ["session-comment-", "shortcut-working:"];
const EXCLUDE_FLOCK_PREFIXES: [&str; 2] = ["lody-migrations", "shortcut-local:"];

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
    DocSchema {
        roots: BTreeMap::from([
            ("session".to_string(), DocRootContainerKind::Map),
            ("history".to_string(), DocRootContainerKind::List),
            ("mq".to_string(), DocRootContainerKind::MovableList),
            ("meta".to_string(), DocRootContainerKind::Map),
            ("control".to_string(), DocRootContainerKind::Map),
            ("humanInputReceipts".to_string(), DocRootContainerKind::Map),
            ("inputQueue".to_string(), DocRootContainerKind::List),
            ("inputQueueOffers".to_string(), DocRootContainerKind::Map),
            ("inputQueueHeads".to_string(), DocRootContainerKind::Map),
            ("inputQueueClaims".to_string(), DocRootContainerKind::Map),
            ("inputQueueReceipts".to_string(), DocRootContainerKind::Map),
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

/// Opens a session [`DocHandle`] with the canonical `MovableList`-backed `mq` schema.
pub(crate) fn session_doc(ns: &Namespace, session_id: &SessionId) -> DocHandle {
    let schema = session_doc_schema();
    let roots = schema.roots.clone();
    ns.doc(session_doc_id(session_id), Some(schema))
        .with_root_containers(roots)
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

/// Canonical session Roost room id (`{workspaceId}:sh:{sessionId}`).
pub(crate) fn session_roost_id(workspace_id: &WorkspaceId, session_id: &SessionId) -> String {
    format!("{}:sh:{}", workspace_id.0, session_id.0)
}

fn route_exact(kind: RoomKind, match_exact: &str, stream_id: String) -> StreamRouteRule {
    StreamRouteRule {
        kind,
        match_exact: Some(match_exact.to_string()),
        strip_prefix: None,
        stream_id,
        ttl_seconds: None,
        bucket: None,
        skip: false,
        tail: None,
        reject_rest_contains: None,
    }
}

fn route_prefix(
    kind: RoomKind,
    strip_prefix: &str,
    stream_id: String,
    ttl_seconds: Option<u64>,
) -> StreamRouteRule {
    StreamRouteRule {
        kind,
        match_exact: None,
        strip_prefix: Some(strip_prefix.to_string()),
        stream_id,
        ttl_seconds,
        bucket: None,
        skip: false,
        tail: None,
        reject_rest_contains: None,
    }
}

fn route_skip(kind: RoomKind, prefix: &str) -> StreamRouteRule {
    StreamRouteRule {
        kind,
        match_exact: None,
        strip_prefix: Some(prefix.to_string()),
        stream_id: String::new(),
        ttl_seconds: None,
        bucket: None,
        skip: true,
        tail: None,
        reject_rest_contains: None,
    }
}

fn route_catch_all(kind: RoomKind) -> StreamRouteRule {
    StreamRouteRule {
        kind,
        match_exact: None,
        strip_prefix: None,
        stream_id: "{id}".to_string(),
        ttl_seconds: None,
        bucket: None,
        skip: false,
        tail: None,
        reject_rest_contains: None,
    }
}

/// Canonical Durable Streams route table for a Lody workspace remote (including `{ws}:sh:{sid}` RoostStream).
pub(crate) fn lody_workspace_routes(workspace_id: &str) -> Vec<StreamRouteRule> {
    let mut rules = Vec::with_capacity(21);
    rules.push(StreamRouteRule {
        kind: RoomKind::Meta,
        match_exact: None,
        strip_prefix: None,
        stream_id: format!("{workspace_id}:meta"),
        ttl_seconds: None,
        bucket: None,
        skip: false,
        tail: None,
        reject_rest_contains: None,
    });
    for prefix in EXCLUDE_DOC_PREFIXES {
        rules.push(route_skip(RoomKind::LoroDoc, prefix));
    }
    rules.push(route_prefix(
        RoomKind::LoroDoc,
        "session-",
        format!("{workspace_id}:s:{{rest}}"),
        None,
    ));
    rules.push(route_prefix(
        RoomKind::LoroDoc,
        "schedule-",
        format!("{workspace_id}:schedule:{{rest}}"),
        None,
    ));
    rules.push(route_prefix(
        RoomKind::LoroDoc,
        "preview-comment-",
        format!("{workspace_id}:pc:{{rest}}"),
        None,
    ));
    rules.push(StreamRouteRule {
        kind: RoomKind::LoroDoc,
        match_exact: None,
        strip_prefix: Some("today-".to_string()),
        stream_id: format!("{workspace_id}:td:{{head}}:{{tail}}"),
        ttl_seconds: None,
        bucket: None,
        skip: false,
        tail: Some(RouteTail {
            len: 10,
            sep: "-".to_string(),
        }),
        reject_rest_contains: None,
    });
    rules.push(route_catch_all(RoomKind::LoroDoc));

    for prefix in EXCLUDE_FLOCK_PREFIXES {
        rules.push(route_skip(RoomKind::Flock, prefix));
    }
    rules.push(route_prefix(
        RoomKind::Flock,
        &format!("{workspace_id}:fi:"),
        format!("{workspace_id}:fi:{{rest}}"),
        Some(DEFAULT_FILE_INDEX_TTL_SECONDS),
    ));
    rules.push(route_prefix(
        RoomKind::Flock,
        &format!("{workspace_id}:fis:"),
        format!("{workspace_id}:fis:{{rest}}"),
        Some(DEFAULT_FILE_INDEX_TTL_SECONDS),
    ));
    rules.push(route_exact(
        RoomKind::Flock,
        "scheduleRegistry",
        format!("{workspace_id}:sr"),
    ));
    rules.push(route_exact(
        RoomKind::Flock,
        "workspace",
        format!("{workspace_id}:wf:workspace"),
    ));
    rules.push(route_prefix(
        RoomKind::Flock,
        "mf:",
        format!("{workspace_id}:mf:{{rest}}"),
        None,
    ));
    rules.push(route_prefix(
        RoomKind::Flock,
        "fi:",
        format!("{workspace_id}:fi:{{rest}}"),
        Some(DEFAULT_FILE_INDEX_TTL_SECONDS),
    ));
    rules.push(route_prefix(
        RoomKind::Flock,
        "fis:",
        format!("{workspace_id}:fis:{{rest}}"),
        Some(DEFAULT_FILE_INDEX_TTL_SECONDS),
    ));
    rules.push(route_catch_all(RoomKind::Flock));
    rules.push(StreamRouteRule {
        kind: RoomKind::RoostStream,
        match_exact: None,
        strip_prefix: Some(format!("{workspace_id}:sh:")),
        stream_id: format!("{workspace_id}:sh:{{rest}}"),
        ttl_seconds: None,
        bucket: None,
        skip: false,
        tail: None,
        reject_rest_contains: Some(":".to_string()),
    });
    rules
}

const LORO_STREAMS_LARGE_POST_SHARD_MIN_BYTES: u64 = 64 * 1024;

/// Builds [`RemoteShardUrls`] from a validated runtime-injected `shardHostSuffix`,
/// matching TS `getLoroStreamsShardUrls` (`packages/shared/src/loro-streams-routing.ts`).
pub(crate) fn shard_urls_from_suffix(shard_host_suffix: Option<&str>) -> Option<RemoteShardUrls> {
    let suffix = shard_host_suffix.and_then(lody_ports::normalize_streams_shard_host_suffix)?;
    let origins = |class: &str, ids: &[&str]| -> Vec<String> {
        ids.iter()
            .map(|id| format!("https://{class}-{id}.{suffix}"))
            .collect()
    };
    let presence = (1..=32)
        .map(|i| format!("https://presence-{i:02}.{suffix}"))
        .collect();
    Some(RemoteShardUrls {
        bootstrap: origins("control", &["a", "b", "c"]),
        catchup: origins("control", &["a", "b", "c"]),
        large_post: origins("write", &["a", "b", "c", "d"]),
        other: origins("api", &["a", "b"]),
        presence,
        large_post_min_bytes: LORO_STREAMS_LARGE_POST_SHARD_MIN_BYTES,
    })
}

/// The one engine remote of a cloud workspace, on every client and on the standalone daemon.
///
/// Changing the id, bucket or routes makes the engine upload every room again, and a second
/// remote for the same workspace would upload everything twice.
pub(crate) fn workspace_remote_config(
    workspace_id: &WorkspaceId,
    security_mode: &WorkspaceSecurityMode,
    base_url: String,
    auth_token: Option<String>,
    shard_host_suffix: Option<&str>,
) -> PortResult<RemoteConfig> {
    let verified = VerifiedNamespaceEncryption::from_security_mode(workspace_id, security_mode)?;
    let (encrypted, bucket, aad_domain) = verified.remote_security_config();
    Ok(RemoteConfig {
        remote_id: DEFAULT_REMOTE_ID.to_string(),
        base_url,
        encrypted,
        bucket: Some(bucket.to_string()),
        space: None,
        snapshot_zstd: true,
        paused: false,
        auth_token,
        routes: lody_workspace_routes(&workspace_id.0),
        shard_urls: shard_urls_from_suffix(shard_host_suffix),
        aad_domain,
    })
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
    use super::*;

    #[test]
    fn session_roost_id_and_routes_match_daemon_contract() {
        let ws = WorkspaceId("ws-42".to_string());
        let sid = SessionId("sess-abc".to_string());
        let roost_id = session_roost_id(&ws, &sid);
        assert_eq!(roost_id, "ws-42:sh:sess-abc");

        let routes = lody_workspace_routes(&ws.0);
        assert!(routes.iter().any(|r| {
            r.kind == RoomKind::RoostStream
                && r.strip_prefix.as_deref() == Some("ws-42:sh:")
                && r.stream_id == "ws-42:sh:{rest}"
        }));
    }
}

#[derive(Default)]
pub(crate) struct PresenceRows(BTreeMap<(EphemeralOrigin, String), Value>);

impl PresenceRows {
    /// Decodes a wire ephemeral snapshot/list directly into `(key, json_value)` pairs.
    pub(crate) fn from_wire_entries(entries: &[EphemeralEntryWire]) -> Vec<(String, Value)> {
        entries
            .iter()
            .filter_map(|entry| {
                entry
                    .value
                    .clone()
                    .and_then(|wire| json_from_wire_value(wire).ok())
                    .map(|val| (entry.key.clone(), val))
            })
            .collect()
    }

    pub(crate) fn apply_entries(
        &mut self,
        event: Observed<Vec<EphemeralEntryWire>, Vec<EphemeralEntryWire>>,
    ) -> bool {
        let entries = match event {
            Observed::Snapshot(entries) => {
                self.0.clear();
                entries
            }
            Observed::Delta(entries) => entries,
            Observed::Invalidated => return false,
        };
        for entry in entries {
            let key = (entry.origin, entry.key);
            if let Some(value) = entry.value.and_then(|wire| json_from_wire_value(wire).ok()) {
                self.0.insert(key, value);
            } else {
                self.0.remove(&key);
            }
        }
        true
    }

    pub(crate) fn snapshot_map(&self) -> serde_json::Map<String, Value> {
        let mut map = serde_json::Map::with_capacity(self.0.len());
        for ((_, key), value) in &self.0 {
            map.insert(key.clone(), value.clone());
        }
        map
    }

    pub(crate) fn apply(
        &mut self,
        event: Observed<Vec<EphemeralEntryWire>, Vec<EphemeralEntryWire>>,
    ) -> Option<Vec<(String, Value)>> {
        if !self.apply_entries(event) {
            return None;
        }
        Some(
            self.0
                .iter()
                .map(|((_, key), value)| (key.clone(), value.clone()))
                .collect(),
        )
    }
}

#[cfg(test)]
mod presence_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn presence_patches_preserve_other_keys_and_origins_until_replaced() {
        let mut rows = PresenceRows::default();
        let machine = EphemeralEntryWire {
            key: "machine".into(),
            origin: EphemeralOrigin::Remote {
                remote_id: "peer".into(),
            },
            value: Some(wire_value_from_json(&json!("online")).unwrap()),
        };
        let local = EphemeralEntryWire {
            origin: EphemeralOrigin::Local,
            ..machine.clone()
        };
        rows.apply(Observed::Snapshot(vec![machine, local.clone()]))
            .unwrap();
        let remove = EphemeralEntryWire {
            value: None,
            ..local.clone()
        };
        let other = EphemeralEntryWire {
            key: "session".into(),
            ..local
        };
        let current = rows.apply(Observed::Delta(vec![remove, other])).unwrap();
        assert_eq!(current.len(), 2);
        assert!(current.contains(&("machine".into(), json!("online"))));
        assert!(rows.apply(Observed::Snapshot(vec![])).unwrap().is_empty());
    }

    #[test]
    fn shard_urls_from_suffix_matches_ts_shard_pool_layout() {
        assert!(shard_urls_from_suffix(None).is_none());
        assert!(shard_urls_from_suffix(Some("https://invalid.example")).is_none());

        let shards = shard_urls_from_suffix(Some("Streams.Example.Test")).expect("valid shards");
        assert_eq!(
            shards.bootstrap,
            vec![
                "https://control-a.streams.example.test",
                "https://control-b.streams.example.test",
                "https://control-c.streams.example.test",
            ]
        );
        assert_eq!(shards.catchup, shards.bootstrap);
        assert_eq!(
            shards.large_post,
            vec![
                "https://write-a.streams.example.test",
                "https://write-b.streams.example.test",
                "https://write-c.streams.example.test",
                "https://write-d.streams.example.test",
            ]
        );
        assert_eq!(
            shards.other,
            vec![
                "https://api-a.streams.example.test",
                "https://api-b.streams.example.test",
            ]
        );
        assert_eq!(shards.large_post_min_bytes, 64 * 1024);
        assert_eq!(shards.presence.len(), 32);
        assert_eq!(
            shards.presence.first().map(String::as_str),
            Some("https://presence-01.streams.example.test")
        );
        assert_eq!(
            shards.presence.last().map(String::as_str),
            Some("https://presence-32.streams.example.test")
        );
    }
}
