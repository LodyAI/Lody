//! Conditional field updates for Desktop Next. The daemon discovers targets
//! on this same local engine, including child tabs not loaded in the sidebar.

use super::{
    ClientError, ClientRequest, DataPlaneRoom, DesktopWindow, FlockOp, MAX_CONFLICT_RETRIES,
    PortError, PortErrorKind, PortResult, RepoError, RoomKey, RpcResult, SESSION_DOC_PREFIX,
    WorkspaceId, existing_shared_meta, flock_key, is_native_session_doc_id, json_from_wire_value,
    map_client_err, resolve_writer, wire_value_from_json,
};
use loro_repo_client::loro_repo_types::WritePrecondition;
use serde_json::{Map, Value};
use std::collections::BTreeMap;

type Patches = BTreeMap<String, Map<String, Value>>;
const MAX_SAFE_INT_MS: u64 = 1u64 << 53;

fn field_ops(
    patches: Patches,
    model_root: Option<&str>,
    legacy: Option<&Value>,
) -> PortResult<Vec<FlockOp>> {
    let mut ops = Vec::new();
    for (id, patch) in patches {
        let doc = format!("{SESSION_DOC_PREFIX}{id}");
        if !is_native_session_doc_id(&doc) || model_root.is_some_and(|root| root != id) {
            return Err(PortError::new(PortErrorKind::Forbidden, "not a session"));
        }
        for (field, value) in patch {
            let allowed = if model_root.is_some() {
                matches!(
                    field.as_str(),
                    "agentConfigId"
                        | "cliType"
                        | "agentType"
                        | "modelId"
                        | "modeId"
                        | "configOptionValues"
                )
            } else {
                matches!(
                    field.as_str(),
                    "title"
                        | "titleSource"
                        | "isArchived"
                        | "status"
                        | "isPinned"
                        | "pinSectionId"
                        | "orderKey"
                        | "snoozedUntil"
                        | "settledAt"
                        | "lastReadAt"
                        | "unreadMessageAt"
                        | "lastSeenFailedUserMsgId"
                        | "parentConversationId"
                )
            };
            if !allowed {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "invalid session field",
                ));
            }
            if model_root.is_none()
                && field == "unreadMessageAt"
                && !value
                    .as_u64()
                    .is_some_and(|at| (1..=MAX_SAFE_INT_MS).contains(&at))
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "invalid unreadMessageAt",
                ));
            }
            if model_root.is_none()
                && field == "parentConversationId"
                && !(value.is_null()
                    || value.as_str().is_some_and(|s| {
                        !s.is_empty()
                            && s.trim() == s
                            && s.len() <= 128
                            && !s.chars().any(char::is_control)
                    }))
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "invalid parentConversationId",
                ));
            }
            if model_root.is_none()
                && field == "pinSectionId"
                && !(value.is_null()
                    || value.as_str().is_some_and(|s| {
                        !s.is_empty()
                            && s.trim() == s
                            && s.len() <= 200
                            && !s.chars().any(char::is_control)
                    }))
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "invalid pinSectionId",
                ));
            }
            if model_root.is_none()
                && field == "orderKey"
                && !value.as_str().is_some_and(|s| {
                    !s.is_empty()
                        && s.len() <= 512
                        && lody_mobile_projection::status_rules::is_pin_order_key(s)
                })
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "invalid orderKey",
                ));
            }
            if model_root.is_none()
                && matches!(field.as_str(), "snoozedUntil" | "settledAt")
                && !(value.is_null()
                    || value
                        .as_u64()
                        .is_some_and(|at| (1..=MAX_SAFE_INT_MS).contains(&at)))
            {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "invalid status timestamp",
                ));
            }
            let key = flock_key(&["m", &doc, &field])?;
            if model_root.is_some() && value.is_null() {
                if !matches!(field.as_str(), "modelId" | "modeId" | "configOptionValues") {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "required agent field",
                    ));
                }
                // A delete alone would reveal the old value underneath a
                // three-part field. Mask just that field in legacy sessions.
                if !legacy.is_some_and(|row| row.get(&field).is_some()) {
                    ops.push(FlockOp::Delete { key });
                    continue;
                }
            }
            ops.push(FlockOp::Put {
                key,
                value: wire_value_from_json(&value)?,
            });
        }
    }
    Ok(ops)
}

#[derive(Clone, Copy)]
enum EditMode {
    Session,
    ObservedRead,
    Model,
}

impl EditMode {
    const fn attempts(self) -> usize {
        match self {
            Self::Session => MAX_CONFLICT_RETRIES,
            Self::ObservedRead | Self::Model => 1,
        }
    }

    const fn is_model(self) -> bool {
        matches!(self, Self::Model)
    }
}

impl DesktopWindow {
    /// Capture a Meta transaction *before* daemon-side target discovery. A CAS
    /// conflict invalidates the selection, owner checks and every derived patch.
    /// The returned guard serializes lifecycle edits with local submissions.
    pub async fn next_edit_session<G, F, Fut>(
        &self,
        ws: &WorkspaceId,
        root: &str,
        prepare: F,
    ) -> PortResult<()>
    where
        F: Fn() -> Fut,
        Fut: Future<Output = PortResult<(Patches, G)>>,
    {
        self.conditional_session_edit(ws, root, EditMode::Session, prepare)
            .await
    }

    /// Single-attempt session CAS edit using the session allowlist (never the
    /// model allowlist). On conflict, returns `PortErrorKind::Conflict` without
    /// retrying so concurrent manual edits (e.g. `markUnread`) are never overwritten.
    pub async fn next_edit_session_once<G, F, Fut>(
        &self,
        ws: &WorkspaceId,
        root: &str,
        prepare: F,
    ) -> PortResult<()>
    where
        F: Fn() -> Fut,
        Fut: Future<Output = PortResult<(Patches, G)>>,
    {
        self.conditional_session_edit(ws, root, EditMode::ObservedRead, prepare)
            .await
    }

    /// Model picks refer to a particular session and capability snapshot.
    /// Never retry a failed CAS with a user's choice against a different one.
    pub async fn next_edit_session_model<G, F, Fut>(
        &self,
        ws: &WorkspaceId,
        root: &str,
        prepare: F,
    ) -> PortResult<()>
    where
        F: Fn() -> Fut,
        Fut: Future<Output = PortResult<(Map<String, Value>, G)>>,
    {
        self.conditional_session_edit(ws, root, EditMode::Model, || async {
            let (row, guard) = prepare().await?;
            Ok((BTreeMap::from([(root.to_owned(), row)]), guard))
        })
        .await
    }

    async fn conditional_session_edit<G, F, Fut>(
        &self,
        ws: &WorkspaceId,
        root: &str,
        mode: EditMode,
        prepare: F,
    ) -> PortResult<()>
    where
        F: Fn() -> Fut,
        Fut: Future<Output = PortResult<(Patches, G)>>,
    {
        let runtime = self.runtime();
        let closed = self.closed_token();
        let shared = existing_shared_meta(runtime, ws)
            .ok_or_else(|| PortError::capability_unavailable("active Meta observation"))?;
        let doc = format!("{SESSION_DOC_PREFIX}{root}");
        let attempts = mode.attempts();
        for _ in 0..attempts {
            self.authorize_workspace_write(ws).await?;
            if !lody_ports::is_local_workspace_id(&ws.0) || resolve_writer(runtime, ws)?.is_some() {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "not local plaintext",
                ));
            }
            let read = runtime
                .repo_client()
                .raw_call(ClientRequest::FlockGet {
                    namespace: ws.0.clone(),
                    room: RoomKey::meta(),
                    key: flock_key(&["e", &doc])?,
                })
                .await
                .map_err(map_client_err)?;
            let expected_room_tx_id = match read {
                RpcResult::FlockValue {
                    found: true,
                    value,
                    room_tx_id,
                    ..
                } if value.0.as_bool() == Some(true) => room_tx_id,
                _ => return Err(PortError::new(PortErrorKind::Forbidden, "missing session")),
            };
            let (patches, guard) = prepare().await?;
            let legacy = if mode.is_model()
                && patches
                    .get(root)
                    .is_some_and(|p| p.values().any(Value::is_null))
            {
                match runtime
                    .repo_client()
                    .raw_call(ClientRequest::FlockGet {
                        namespace: ws.0.clone(),
                        room: RoomKey::meta(),
                        key: flock_key(&["m", &doc])?,
                    })
                    .await
                    .map_err(map_client_err)?
                {
                    RpcResult::FlockValue {
                        found: true, value, ..
                    } => Some(json_from_wire_value(value)?),
                    RpcResult::FlockValue { found: false, .. } => None,
                    _ => {
                        return Err(PortError::new(
                            PortErrorKind::Internal,
                            "missing legacy Meta result",
                        ));
                    }
                }
            } else {
                None
            };
            let ops = field_ops(patches, mode.is_model().then_some(root), legacy.as_ref())?;
            self.require_attached(ws)?;
            if closed.is_cancelled() || shared.cancel.is_cancelled() {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "session window closed",
                ));
            }
            if ops.is_empty() {
                return Ok(());
            }
            let result = runtime
                .repo_client()
                .raw_call(ClientRequest::FlockBatch {
                    namespace: ws.0.clone(),
                    room: RoomKey::meta(),
                    ops,
                    precondition: Some(WritePrecondition::Cas {
                        expected_room_tx_id,
                    }),
                    writer: None,
                })
                .await;
            drop(guard);
            let tx = match result {
                Ok(RpcResult::Ack { tx_id, .. }) => tx_id,
                Err(ClientError::Rpc(RepoError::PreconditionFailed { .. })) => continue,
                Err(err) => return Err(map_client_err(err)),
                _ => return Err(PortError::new(PortErrorKind::Internal, "missing Meta ack")),
            };
            self.edited(ws, DataPlaneRoom::Meta);
            shared.wait_tx_visible(tx).await?;
            return Ok(());
        }
        Err(PortError::new(PortErrorKind::Conflict, "session changed"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn clearing_a_selection_does_not_restore_legacy_overrides_or_touch_another_session() {
        let patches = BTreeMap::from([(
            "one".to_owned(),
            Map::from_iter([
                ("modelId".to_owned(), Value::Null),
                ("modeId".to_owned(), Value::Null),
            ]),
        )]);
        assert!(field_ops(patches.clone(), Some("other"), None).is_err());
        assert!(field_ops(patches.clone(), None, None).is_err());
        let ops = field_ops(
            patches,
            Some("one"),
            Some(&json!({"modelId":"old","unrelated":"keep"})),
        )
        .unwrap();
        assert_eq!(ops.len(), 2);
        assert!(ops.iter().any(|op| matches!(op, FlockOp::Put { key, value }
            if key == &flock_key(&["m","session-one","modelId"]).unwrap()
             && json_from_wire_value(value.clone()).unwrap().is_null())));
        assert!(ops.iter().any(|op| matches!(op, FlockOp::Delete { key }
            if key == &flock_key(&["m","session-one","modeId"]).unwrap())));
    }

    #[test]
    fn unread_message_at_is_allowed_only_on_next_session_edit_with_safe_positive_int() {
        let valid = BTreeMap::from([(
            "one".to_owned(),
            Map::from_iter([
                ("lastReadAt".to_owned(), json!(999)),
                ("unreadMessageAt".to_owned(), json!(1000)),
            ]),
        )]);
        // Model edit path must stay closed to unreadMessageAt.
        assert!(field_ops(valid.clone(), Some("one"), None).is_err());
        let ops = field_ops(valid, None, None).expect("valid quiet unread ops");
        assert_eq!(ops.len(), 2);
        assert!(ops.iter().any(|op| matches!(op, FlockOp::Put { key, value }
            if key == &flock_key(&["m","session-one","unreadMessageAt"]).unwrap()
             && json_from_wire_value(value.clone()).unwrap() == json!(1000))));

        for bad in [
            Value::Null,
            json!(0),
            json!(-1),
            json!(1000.5),
            json!("1000"),
            json!(true),
            json!((1u64 << 53) + 1),
        ] {
            let patches = BTreeMap::from([(
                "one".to_owned(),
                Map::from_iter([("unreadMessageAt".to_owned(), bad)]),
            )]);
            assert!(field_ops(patches, None, None).is_err());
        }

        // lastMessageAt remains forbidden in session field_ops.
        let forbidden = BTreeMap::from([(
            "one".to_owned(),
            Map::from_iter([("lastMessageAt".to_owned(), json!(1000))]),
        )]);
        assert!(field_ops(forbidden, None, None).is_err());
    }

    #[test]
    fn parent_conversation_id_allows_null_detach_and_valid_session_id_only_on_session_edit() {
        let reparent = BTreeMap::from([(
            "child".to_owned(),
            Map::from_iter([("parentConversationId".to_owned(), json!("parent-1"))]),
        )]);
        assert!(field_ops(reparent.clone(), Some("child"), None).is_err());
        let ops = field_ops(reparent, None, None).expect("reparent allowed");
        assert_eq!(ops.len(), 1);
        assert!(matches!(&ops[0], FlockOp::Put { key, value }
            if key == &flock_key(&["m", "session-child", "parentConversationId"]).unwrap()
                && json_from_wire_value(value.clone()).unwrap() == json!("parent-1")));

        let detach = BTreeMap::from([(
            "child".to_owned(),
            Map::from_iter([("parentConversationId".to_owned(), Value::Null)]),
        )]);
        let ops = field_ops(detach, None, None).expect("null detach allowed");
        assert_eq!(ops.len(), 1);
        assert!(matches!(&ops[0], FlockOp::Put { key, value }
            if key == &flock_key(&["m", "session-child", "parentConversationId"]).unwrap()
                && json_from_wire_value(value.clone()).unwrap().is_null()));

        for bad in [
            json!(""),
            json!(" padded"),
            json!("bad\nid"),
            json!(123),
            json!(true),
            json!("a".repeat(129)),
        ] {
            let patches = BTreeMap::from([(
                "child".to_owned(),
                Map::from_iter([("parentConversationId".to_owned(), bad)]),
            )]);
            assert!(field_ops(patches, None, None).is_err());
        }
    }

    #[test]
    fn navigation_ordering_fields_validate_strictly_and_stay_closed_to_model_edit() {
        let valid = BTreeMap::from([(
            "one".to_owned(),
            Map::from_iter([
                ("pinSectionId".to_owned(), json!("sec-1")),
                ("orderKey".to_owned(), json!("A080")),
                ("snoozedUntil".to_owned(), Value::Null),
                ("settledAt".to_owned(), Value::Null),
            ]),
        )]);
        assert!(field_ops(valid.clone(), Some("one"), None).is_err());
        let ops = field_ops(valid, None, None).expect("valid navigation ordering ops");
        assert_eq!(ops.len(), 4);

        let clear_section = BTreeMap::from([(
            "one".to_owned(),
            Map::from_iter([
                ("pinSectionId".to_owned(), Value::Null),
                ("snoozedUntil".to_owned(), json!(1_760_000_000_000u64)),
                ("settledAt".to_owned(), json!(1_760_000_000_000u64)),
            ]),
        )]);
        assert_eq!(
            field_ops(clear_section, None, None)
                .expect("clear section and set timestamps")
                .len(),
            3
        );

        for (field, bad) in [
            ("pinSectionId", json!("")),
            ("pinSectionId", json!(" padded")),
            ("pinSectionId", json!("bad\nid")),
            ("pinSectionId", json!("a".repeat(201))),
            ("orderKey", Value::Null),
            ("orderKey", json!("")),
            ("orderKey", json!("00")),
            ("orderKey", json!("not-hex")),
            ("snoozedUntil", json!(0)),
            ("snoozedUntil", json!(-5)),
            ("snoozedUntil", json!("100")),
            ("settledAt", json!(0)),
            ("settledAt", json!((1u64 << 53) + 1)),
        ] {
            let patches = BTreeMap::from([(
                "one".to_owned(),
                Map::from_iter([(field.to_owned(), bad)]),
            )]);
            assert!(
                field_ops(patches, None, None).is_err(),
                "{field} must reject invalid value"
            );
        }
    }
}
