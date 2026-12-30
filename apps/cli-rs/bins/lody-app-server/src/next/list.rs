//! Pure session list visibility, projection, filtering, and ordering for Lody Next T1.

use chrono::DateTime;
use lody_app_protocol::next::*;
use serde_json::{Map, Value};
use std::cmp::Ordering;

const MAX_TITLE_BYTES: usize = 256;
const MAX_ID_BYTES: usize = 128;
const MAX_PROJECT_BYTES: usize = 256;
const MAX_STATUS_BYTES: usize = 64;

pub(super) use lody_app::local_roost::visible;
use lody_app::local_roost::{archived, status_str};

fn non_empty_str<'a>(obj: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    obj.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn truncate_utf8(raw: &str, max_bytes: usize) -> String {
    if raw.len() <= max_bytes {
        return raw.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    raw[..end].to_string()
}

fn parse_timestamp_ms(val: Option<&Value>) -> Option<u64> {
    match val? {
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                return Some(u64::try_from(i).unwrap_or(0));
            }
            let f = n.as_f64()?;
            if !f.is_finite() {
                return None;
            }
            Some(if f <= 0.0 { 0 } else { f as u64 })
        }
        Value::String(s) => DateTime::parse_from_rfc3339(s.trim())
            .ok()
            .map(|dt| u64::try_from(dt.timestamp_millis()).unwrap_or(0)),
        _ => None,
    }
}

fn basename(path: &str) -> Option<&str> {
    path.trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
}

fn extract_project(meta: &Map<String, Value>) -> (Option<&str>, Option<&str>) {
    let Some(obj) = meta.get("project").and_then(Value::as_object) else {
        return (None, None);
    };
    let kind = non_empty_str(obj, "kind").or_else(|| non_empty_str(obj, "type"));
    match kind {
        Some("local") => {
            let pid = non_empty_str(obj, "localProjectId")
                .or_else(|| non_empty_str(obj, "id"))
                .or_else(|| non_empty_str(obj, "projectId"));
            let pname = non_empty_str(obj, "name")
                .or_else(|| non_empty_str(obj, "projectName"))
                .or_else(|| non_empty_str(obj, "label"))
                .or_else(|| non_empty_str(obj, "rootPath").and_then(basename))
                .or(pid);
            (pid, pname)
        }
        Some("github") => {
            let repo = non_empty_str(obj, "repoFullName").or_else(|| non_empty_str(obj, "repo"));
            let pid = repo
                .or_else(|| non_empty_str(obj, "id"))
                .or_else(|| non_empty_str(obj, "projectId"));
            let pname = non_empty_str(obj, "name").or(repo).or(pid);
            (pid, pname)
        }
        _ => {
            let pid = non_empty_str(obj, "localProjectId")
                .or_else(|| non_empty_str(obj, "projectId"))
                .or_else(|| non_empty_str(obj, "repoFullName"))
                .or_else(|| non_empty_str(obj, "repo"));
            let pname = non_empty_str(obj, "name")
                .or_else(|| non_empty_str(obj, "projectName"))
                .or_else(|| non_empty_str(obj, "repoFullName"))
                .or_else(|| non_empty_str(obj, "repo"))
                .or(pid);
            (pid, pname)
        }
    }
}

/// Projects a visible flat session Meta row into a protocol [`Message`], applying `filter`.
/// Child sessions are excluded. Call [`visible`] first.
pub(super) fn row(id: &str, obj: &Map<String, Value>, filter: &SessionFilter) -> Option<Message> {
    if non_empty_str(obj, "parentSessionId").is_some()
        || non_empty_str(obj, "parentConversationId").is_some()
    {
        return None;
    }
    project(id, obj, filter)
}

pub(super) fn header(id: &str, obj: &Map<String, Value>) -> Option<Message> {
    project(
        id,
        obj,
        &SessionFilter {
            archived: archived(obj),
            ..SessionFilter::default()
        },
    )
}

fn project(id: &str, obj: &Map<String, Value>, filter: &SessionFilter) -> Option<Message> {
    let machine_id = non_empty_str(obj, "machineId")?;
    if let Some(req_mid) = filter
        .machine_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && req_mid != machine_id
    {
        return None;
    }
    let raw_status = status_str(obj.get("status"));
    let archived = archived(obj);
    if archived != filter.archived {
        return None;
    }

    let (raw_project_id, raw_project_name) = extract_project(obj);
    if let Some(req_pid) = filter
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && raw_project_id != Some(req_pid)
    {
        return None;
    }

    let active_turn_raw = non_empty_str(obj, "processingUserMsgId");
    let status = if archived {
        "archived".to_string()
    } else {
        match raw_status.map(str::to_ascii_lowercase).as_deref() {
            Some("running" | "busy" | "processing") => "running".to_string(),
            Some("waiting_permission" | "waiting") => "waiting_permission".to_string(),
            Some("error" | "failed") => "error".to_string(),
            None | Some("idle") if active_turn_raw.is_some() => "running".to_string(),
            None | Some("idle") => "idle".to_string(),
            Some(other) => truncate_utf8(other, MAX_STATUS_BYTES),
        }
    };
    if let Some(req_status) = filter
        .status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && !status.eq_ignore_ascii_case(req_status)
    {
        return None;
    }

    let raw_title = non_empty_str(obj, "title").unwrap_or(id);
    let needle = filter.search.trim().to_lowercase();
    if !needle.is_empty() {
        let title_hit = raw_title.to_lowercase().contains(&needle);
        let project_name_hit = raw_project_name.is_some_and(|p| p.to_lowercase().contains(&needle));
        let project_id_hit = raw_project_id.is_some_and(|p| p.to_lowercase().contains(&needle));
        if !title_hit && !project_name_hit && !project_id_hit {
            return None;
        }
    }

    let created_at = parse_timestamp_ms(obj.get("createdAt")).unwrap_or(0);
    let updated_at = parse_timestamp_ms(obj.get("lastMessageAt"))
        .or_else(|| parse_timestamp_ms(obj.get("updatedAt")))
        .or_else(|| parse_timestamp_ms(obj.get("lastRunningSeen")))
        .or_else(|| parse_timestamp_ms(obj.get("lastActivityAt")))
        .unwrap_or(created_at);
    let rev = obj
        .get("revision")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok())
        .unwrap_or(1);

    Some(Message {
        id: TurnId(id.to_string()),
        version: Revision(rev),
        body: truncate_utf8(raw_title, MAX_TITLE_BYTES),
        detail: Some(RowDetail::Session {
            machine_id: truncate_utf8(machine_id, MAX_ID_BYTES),
            project_id: raw_project_id.map(|p| truncate_utf8(p, MAX_PROJECT_BYTES)),
            project_name: raw_project_name.map(|p| truncate_utf8(p, MAX_PROJECT_BYTES)),
            updated_at,
            created_at,
            status,
            archived,
            active_turn_id: active_turn_raw.map(|t| truncate_utf8(t, MAX_ID_BYTES)),
        }),
    })
}

fn status_rank(status: &str) -> u8 {
    match status {
        "waiting_permission" => 0,
        "running" => 1,
        "error" => 2,
        "idle" => 3,
        "archived" => 4,
        _ => 5,
    }
}

fn folded(a: &str, b: &str) -> Ordering {
    a.chars()
        .flat_map(char::to_lowercase)
        .cmp(b.chars().flat_map(char::to_lowercase))
}

/// Group first, then newest first or ascending title, with stable id ties.
pub(super) fn order(a: &Message, b: &Message, sort: SessionSort, group: SessionGroup) -> Ordering {
    let by_id = || a.id.0.cmp(&b.id.0);
    let (
        Some(RowDetail::Session {
            status: sa,
            project_id: ia,
            project_name: pa,
            updated_at: ua,
            created_at: ca,
            ..
        }),
        Some(RowDetail::Session {
            status: sb,
            project_id: ib,
            project_name: pb,
            updated_at: ub,
            created_at: cb,
            ..
        }),
    ) = (&a.detail, &b.detail)
    else {
        return by_id();
    };
    let grouping = match group {
        SessionGroup::None => Ordering::Equal,
        SessionGroup::Project => match (pa.as_ref().or(ia.as_ref()), pb.as_ref().or(ib.as_ref())) {
            (Some(x), Some(y)) => folded(x, y).then_with(|| ia.cmp(ib)),
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (None, None) => Ordering::Equal,
        },
        SessionGroup::Status => (status_rank(sa), sa).cmp(&(status_rank(sb), sb)),
    };
    grouping
        .then_with(|| match sort {
            SessionSort::Updated => ub.cmp(ua),
            SessionSort::Created => cb.cmp(ca),
            SessionSort::Title => folded(&a.body, &b.body).then_with(|| a.body.cmp(&b.body)),
        })
        .then_with(by_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn base_meta() -> Map<String, Value> {
        json!({
            "userId": "local:owner",
            "machineId": "m-1",
            "title": "Fix Router",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "lastMessageAt": 1_767_225_660_000i64,
            "historyBackend":"roost",
            "isArchived": false,
            "status": { "type": "idle" },
            "project": {
                "kind": "local",
                "localProjectId": "proj-1",
                "name": "Lody Core"
            }
        })
        .as_object()
        .expect("base meta")
        .clone()
    }

    fn empty_filter() -> SessionFilter {
        SessionFilter {
            search: String::new(),
            archived: false,
            project_id: None,
            machine_id: None,
            status: None,
        }
    }

    #[test]
    fn visible_enforces_local_plaintext_owner_and_rejects_fenced_private_or_malformed_rows() {
        let ok = base_meta();
        assert!(visible("s-1", &ok, "local:owner", "m-1"));
        assert!(!visible("", &ok, "local:owner", "m-1"));
        assert!(!visible("ps1_other_secret", &ok, "local:owner", "m-1"));
        assert!(!visible("s-1", &ok, "local:other", "m-1"));
        assert!(!visible("s-1", &ok, "local:owner", "m-other"));

        let mut old = ok.clone();
        for status in [json!("archived"), json!({"type":"archived"})] {
            old.insert("status".into(), status);
            assert!(visible("s-1", &old, "local:owner", "m-1"));
            assert!(archived(&old));
            assert!(row("s-1", &old, &empty_filter()).is_none());
        }
        let mut owner_mismatch = ok.clone();
        owner_mismatch.insert("ownerUserId".to_string(), json!("local:other"));
        assert!(!visible("s-1", &owner_mismatch, "local:owner", "m-1"));

        let mut wrong_id = ok.clone();
        wrong_id.insert("id".to_string(), json!("s-other"));
        assert!(!visible("s-1", &wrong_id, "local:owner", "m-1"));

        for (key, value) in [
            ("historyBackend", json!("loro")),
            ("historyBackend", Value::Null),
            ("deleted", json!(true)),
            ("isDeleted", json!(true)),
            ("deleted", json!("yes")),
            ("importFence", json!({ "workspaceId": "ws-1" })),
            ("importFence", json!("bad")),
            ("encrypted", json!(true)),
            ("contentMode", json!("e2ee")),
            ("visibility", json!("private")),
            ("isPrivate", json!(true)),
            ("isArchived", json!("false")),
            ("project", json!("not-an-object")),
            ("status", json!(42)),
            ("status", json!("deleted")),
            ("status", json!({ "type": "deleted" })),
            ("createdAt", json!(true)),
        ] {
            let mut bad = ok.clone();
            bad.insert(key.to_string(), value);
            assert!(!visible("s-1", &bad, "local:owner", "m-1"), "{key}");
        }
    }

    #[test]
    fn row_projects_meta_filters_children_and_searches_case_insensitively() {
        let mut meta = base_meta();
        meta.insert("processingUserMsgId".to_string(), json!("turn-9"));
        let msg = row("s-1", &meta, &empty_filter()).expect("visible row");
        assert_eq!(msg.id.0, "s-1");
        assert_eq!(msg.body, "Fix Router");
        let Some(RowDetail::Session {
            machine_id,
            project_id,
            project_name,
            updated_at,
            created_at,
            status,
            archived,
            active_turn_id,
        }) = msg.detail
        else {
            panic!("expected session detail");
        };
        assert_eq!(machine_id, "m-1");
        assert_eq!(project_id.as_deref(), Some("proj-1"));
        assert_eq!(project_name.as_deref(), Some("Lody Core"));
        assert_eq!(created_at, 1_767_225_600_000);
        assert_eq!(updated_at, 1_767_225_660_000);
        assert_eq!(status, "running");
        assert!(!archived);
        assert_eq!(active_turn_id.as_deref(), Some("turn-9"));

        let mut search_proj = empty_filter();
        search_proj.search = "lody core".to_string();
        assert!(row("s-1", &meta, &search_proj).is_some());

        let mut search_title = empty_filter();
        search_title.search = "ROUTER".to_string();
        assert!(row("s-1", &meta, &search_title).is_some());

        let mut miss = empty_filter();
        miss.search = "missing".to_string();
        assert!(row("s-1", &meta, &miss).is_none());

        let mut child = meta.clone();
        child.insert("parentSessionId".to_string(), json!("s-parent"));
        assert!(row("s-child", &child, &empty_filter()).is_none());

        let mut nested = meta.clone();
        nested.insert("parentConversationId".to_string(), json!("s-parent"));
        assert!(row("s-nested", &nested, &empty_filter()).is_none());

        let mut long_meta = base_meta();
        long_meta.insert("title".to_string(), json!("好".repeat(200)));
        let capped = row("s-long", &long_meta, &empty_filter()).expect("capped row");
        assert!(capped.body.len() <= MAX_TITLE_BYTES);
    }

    #[test]
    fn order_groups_first_then_sorts_and_breaks_ties_by_id() {
        let make =
            |id: &str, title: &str, proj: Option<&str>, status: &str, upd: u64, crt: u64| Message {
                id: TurnId(id.to_string()),
                version: Revision(1),
                body: title.to_string(),
                detail: Some(RowDetail::Session {
                    machine_id: "m-1".to_string(),
                    project_id: proj.map(ToOwned::to_owned),
                    project_name: proj.map(ToOwned::to_owned),
                    updated_at: upd,
                    created_at: crt,
                    status: status.to_string(),
                    archived: status == "archived",
                    active_turn_id: None,
                }),
            };
        let mut items = [
            make("s-c", "zebra", None, "idle", 10, 300),
            make("s-b", "Beta", Some("alpha"), "running", 200, 100),
            make("s-a", "beta", Some("alpha"), "idle", 200, 200),
            make("s-d", "Alpha", Some("zeta"), "waiting_permission", 50, 50),
        ];

        items.sort_by(|a, b| order(a, b, SessionSort::Updated, SessionGroup::None));
        let ids: Vec<_> = items.iter().map(|m| m.id.0.as_str()).collect();
        assert_eq!(ids, vec!["s-a", "s-b", "s-d", "s-c"]);

        items.sort_by(|a, b| order(a, b, SessionSort::Created, SessionGroup::None));
        let ids: Vec<_> = items.iter().map(|m| m.id.0.as_str()).collect();
        assert_eq!(ids, vec!["s-c", "s-a", "s-b", "s-d"]);

        items.sort_by(|a, b| order(a, b, SessionSort::Title, SessionGroup::None));
        let ids: Vec<_> = items.iter().map(|m| m.id.0.as_str()).collect();
        assert_eq!(ids, vec!["s-d", "s-b", "s-a", "s-c"]);

        items.sort_by(|a, b| order(a, b, SessionSort::Updated, SessionGroup::Project));
        let ids: Vec<_> = items.iter().map(|m| m.id.0.as_str()).collect();
        assert_eq!(ids, vec!["s-a", "s-b", "s-d", "s-c"]);

        items.sort_by(|a, b| order(a, b, SessionSort::Updated, SessionGroup::Status));
        let ids: Vec<_> = items.iter().map(|m| m.id.0.as_str()).collect();
        assert_eq!(ids, vec!["s-d", "s-b", "s-a", "s-c"]);
    }
}
