//! K9 read-only local workflow resource browser (`nextWorkflow`).
//!
//! Strictly local plaintext owner (`is_local_workspace_id` + `Host::verify()`).
//! Delegates directly to `Host::catalog` (`role`, `shortcut`) and `Host::schedule`
//! (`list`). The hand-rolled YAML subset / `preview` path was removed so Next
//! never emits incompatible v1 `originKey` or `revision` hashes; recipe parsing
//! and `recipeZip` remain owned by `portable.ts`.

use super::{Host, parse, wire};
use lody_app_protocol::next::Error;
use lody_ports::is_local_workspace_id;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const MAX_QUERY_LIMIT: u16 = 50;
const DEFAULT_QUERY_LIMIT: u16 = 20;

fn present_non_null<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum WorkflowResourceKind {
    Role,
    Prompt,
    Schedule,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum WorkflowRequest {
    #[serde(rename_all = "camelCase")]
    Resources {
        kind: WorkflowResourceKind,
        #[serde(default, deserialize_with = "present_non_null")]
        after: Option<String>,
        #[serde(default, deserialize_with = "present_non_null")]
        offset: Option<u32>,
        #[serde(default, deserialize_with = "present_non_null")]
        limit: Option<u16>,
    },
}

fn validate_resources_query(
    kind: WorkflowResourceKind,
    after: Option<String>,
    offset: Option<u32>,
    limit: Option<u16>,
) -> Result<(u16, Option<String>, Option<u32>), Error> {
    let page_limit = limit.unwrap_or(DEFAULT_QUERY_LIMIT);
    if !(1..=MAX_QUERY_LIMIT).contains(&page_limit) {
        return Err(Error::InvalidRequest);
    }
    match kind {
        WorkflowResourceKind::Role | WorkflowResourceKind::Prompt => {
            if offset.is_some() {
                return Err(Error::InvalidRequest);
            }
            if let Some(ref cursor) = after
                && (cursor.is_empty()
                    || cursor.trim() != cursor
                    || cursor.len() > 256
                    || cursor.bytes().any(|b| b < 0x20 || b == 0x7f))
            {
                return Err(Error::InvalidRequest);
            }
            Ok((page_limit, after, None))
        }
        WorkflowResourceKind::Schedule => {
            if after.is_some() {
                return Err(Error::InvalidRequest);
            }
            Ok((page_limit, None, offset))
        }
    }
}

impl Host {
    /// Executes one bounded, read-only local workflow resource query (`nextWorkflow`).
    pub(super) async fn workflow(&self, data: Value) -> Result<Value, Error> {
        let WorkflowRequest::Resources {
            kind,
            after,
            offset,
            limit,
        } = parse(data)?;
        if !is_local_workspace_id(&self.owner.ws.0) {
            return Err(Error::Unauthorized);
        }
        let (page_limit, cursor, off) = validate_resources_query(kind, after, offset, limit)?;
        self.verify().await?;
        let page = match kind {
            WorkflowResourceKind::Role => {
                let mut payload = json!({
                    "action": "list",
                    "kind": "role",
                    "limit": page_limit,
                });
                if let Some(c) = cursor {
                    payload["after"] = Value::String(c);
                }
                self.catalog(payload).await?
            }
            WorkflowResourceKind::Prompt => {
                let mut payload = json!({
                    "action": "list",
                    "kind": "shortcut",
                    "limit": page_limit,
                });
                if let Some(c) = cursor {
                    payload["after"] = Value::String(c);
                }
                self.catalog(payload).await?
            }
            WorkflowResourceKind::Schedule => {
                let mut payload = json!({
                    "op": "list",
                    "limit": page_limit,
                });
                if let Some(o) = off {
                    payload["offset"] = json!(o);
                }
                self.schedule(payload).await?
            }
        };
        self.verify().await?;
        wire(json!({
            "op": "resources",
            "kind": kind,
            "readOnly": true,
            "page": page,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_resources_pagination_and_rejects_preview_and_null_optionals() {
        assert_eq!(
            validate_resources_query(
                WorkflowResourceKind::Role,
                Some("r1".into()),
                None,
                Some(10)
            ),
            Ok((10, Some("r1".into()), None))
        );
        assert_eq!(
            validate_resources_query(WorkflowResourceKind::Prompt, None, None, None),
            Ok((DEFAULT_QUERY_LIMIT, None, None))
        );
        assert_eq!(
            validate_resources_query(WorkflowResourceKind::Schedule, None, Some(20), Some(50)),
            Ok((50, None, Some(20)))
        );

        assert_eq!(
            validate_resources_query(WorkflowResourceKind::Role, None, Some(0), None),
            Err(Error::InvalidRequest)
        );
        assert_eq!(
            validate_resources_query(WorkflowResourceKind::Schedule, Some("c".into()), None, None),
            Err(Error::InvalidRequest)
        );
        assert_eq!(
            validate_resources_query(WorkflowResourceKind::Role, None, None, Some(0)),
            Err(Error::InvalidRequest)
        );
        assert_eq!(
            validate_resources_query(WorkflowResourceKind::Role, None, None, Some(51)),
            Err(Error::InvalidRequest)
        );
        assert_eq!(
            validate_resources_query(
                WorkflowResourceKind::Prompt,
                Some(" bad".into()),
                None,
                None
            ),
            Err(Error::InvalidRequest)
        );

        for bad in [
            json!({ "op": "preview", "folder": "kit", "files": { "README.md": "---\n" } }),
            json!({ "op": "resources", "kind": "role", "limit": null }),
            json!({ "op": "resources", "kind": "role", "extra": 1 }),
            json!({ "op": "install", "folder": "kit" }),
        ] {
            assert_eq!(
                parse::<WorkflowRequest>(bad).err(),
                Some(Error::InvalidRequest)
            );
        }
    }
}
