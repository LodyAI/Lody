use loro_repo_types::{RoomKind, RouteTail, StreamRouteRule};

/// Durable Streams app bucket for Lody workspaces.
pub const LODY_STREAMS_BUCKET_ID: &str = "lody";

/// Default retention TTL (180 days) for Code Collab file-index streams (`fi:*`, `fis:*`).
pub const DEFAULT_FILE_INDEX_TTL_SECONDS: u64 = 180 * 86_400;

const EXCLUDE_DOC_PREFIXES: [&str; 2] = ["session-comment-", "shortcut-working:"];
const EXCLUDE_FLOCK_PREFIXES: [&str; 2] = ["lody-migrations", "shortcut-local:"];

fn rule_exact(kind: RoomKind, match_exact: &str, stream_id: String) -> StreamRouteRule {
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

fn rule_prefix(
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

fn rule_skip(kind: RoomKind, prefix: &str) -> StreamRouteRule {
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

fn rule_catch_all(kind: RoomKind) -> StreamRouteRule {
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

/// Canonical Durable Streams route table for a Lody workspace remote, matching TS
/// `createLodyWorkspaceRoutes` without Roost history streams (owned by A2).
pub fn lody_workspace_routes(workspace_id: &str) -> Vec<StreamRouteRule> {
    let mut rules = Vec::with_capacity(20);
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
        rules.push(rule_skip(RoomKind::LoroDoc, prefix));
    }
    rules.push(rule_prefix(
        RoomKind::LoroDoc,
        "session-",
        format!("{workspace_id}:s:{{rest}}"),
        None,
    ));
    rules.push(rule_prefix(
        RoomKind::LoroDoc,
        "schedule-",
        format!("{workspace_id}:schedule:{{rest}}"),
        None,
    ));
    rules.push(rule_prefix(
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
    rules.push(rule_catch_all(RoomKind::LoroDoc));

    for prefix in EXCLUDE_FLOCK_PREFIXES {
        rules.push(rule_skip(RoomKind::Flock, prefix));
    }
    rules.push(rule_prefix(
        RoomKind::Flock,
        &format!("{workspace_id}:fi:"),
        format!("{workspace_id}:fi:{{rest}}"),
        Some(DEFAULT_FILE_INDEX_TTL_SECONDS),
    ));
    rules.push(rule_prefix(
        RoomKind::Flock,
        &format!("{workspace_id}:fis:"),
        format!("{workspace_id}:fis:{{rest}}"),
        Some(DEFAULT_FILE_INDEX_TTL_SECONDS),
    ));
    rules.push(rule_exact(
        RoomKind::Flock,
        "scheduleRegistry",
        format!("{workspace_id}:sr"),
    ));
    rules.push(rule_exact(
        RoomKind::Flock,
        "workspace",
        format!("{workspace_id}:wf:workspace"),
    ));
    rules.push(rule_prefix(
        RoomKind::Flock,
        "mf:",
        format!("{workspace_id}:mf:{{rest}}"),
        None,
    ));
    rules.push(rule_prefix(
        RoomKind::Flock,
        "fi:",
        format!("{workspace_id}:fi:{{rest}}"),
        Some(DEFAULT_FILE_INDEX_TTL_SECONDS),
    ));
    rules.push(rule_prefix(
        RoomKind::Flock,
        "fis:",
        format!("{workspace_id}:fis:{{rest}}"),
        Some(DEFAULT_FILE_INDEX_TTL_SECONDS),
    ));
    rules.push(rule_catch_all(RoomKind::Flock));
    rules
}

/// Optional Roost stream route rule exposed for A2's Roost sync integration:
/// maps `{workspace_id}:sh:{sessionId}` while rejecting sub-streams containing `:`.
pub fn lody_workspace_roost_route(workspace_id: &str) -> StreamRouteRule {
    StreamRouteRule {
        kind: RoomKind::RoostStream,
        match_exact: None,
        strip_prefix: Some(format!("{workspace_id}:sh:")),
        stream_id: format!("{workspace_id}:sh:{{rest}}"),
        ttl_seconds: None,
        bucket: None,
        skip: false,
        tail: None,
        reject_rest_contains: Some(":".to_string()),
    }
}
