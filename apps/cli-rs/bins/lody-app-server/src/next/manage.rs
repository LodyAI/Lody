//! Session management on the authenticated local window. A renderer can name a
//! session and one action, never a Meta key, owner, clock or mutation target set.

use super::{Error, Host, SessionId, parse, port};
use lody_app::local_roost;
use lody_ports::{PortError, PortErrorKind};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{collections::BTreeMap, sync::Arc};

#[path = "organize.rs"]
mod organize;

#[derive(Deserialize)]
#[serde(
    tag = "action",
    deny_unknown_fields,
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Action {
    Rename {
        session_id: SessionId,
        title: String,
    },
    Archive {
        session_id: SessionId,
        archived: bool,
    },
    MarkRead {
        session_id: SessionId,
        /// Optional observed tail proof (`Page.revision` + tail `Row.{id, version}`).
        /// Omitted preserves unconditional manual `markRead`.
        #[serde(default)]
        seen_tail: Option<organize::SeenTail>,
    },
    MarkUnread {
        session_id: SessionId,
    },
    AcknowledgeFailure {
        session_id: SessionId,
        failed_user_msg_id: String,
    },
    Pin {
        session_id: SessionId,
        pinned: bool,
    },
    Batch {
        session_ids: Vec<SessionId>,
        operation: organize::BatchOp,
    },
    Related {
        session_id: SessionId,
    },
}

impl Action {
    fn session_id(&self) -> Result<&SessionId, Error> {
        if let Self::Rename { title, .. } = self {
            let title = title.trim();
            if title.is_empty() || title.len() > 256 || title.chars().count() > 200 {
                return Err(Error::InvalidRequest);
            }
        }
        if let Self::AcknowledgeFailure {
            failed_user_msg_id, ..
        } = self
            && (failed_user_msg_id.is_empty()
                || failed_user_msg_id.len() > 128
                || failed_user_msg_id.trim() != failed_user_msg_id
                || failed_user_msg_id.chars().any(char::is_control))
        {
            return Err(Error::InvalidRequest);
        }
        if let Self::MarkRead {
            seen_tail: Some(seen),
            ..
        } = self
            && !seen.is_valid()
        {
            return Err(Error::InvalidRequest);
        }
        let id = match self {
            Self::Rename { session_id, .. }
            | Self::Archive { session_id, .. }
            | Self::MarkRead { session_id, .. }
            | Self::MarkUnread { session_id }
            | Self::AcknowledgeFailure { session_id, .. }
            | Self::Pin { session_id, .. }
            | Self::Related { session_id } => session_id,
            Self::Batch { .. } => return Err(Error::InvalidRequest),
        };
        if !organize::valid_session_id(&id.0) {
            return Err(Error::InvalidRequest);
        }
        Ok(id)
    }

    #[cfg(test)]
    fn patch(&self, meta: &Map<String, Value>, now_ms: u64) -> Map<String, Value> {
        self.try_patch(meta, now_ms).expect("test patch succeeds")
    }

    fn try_patch(
        &self,
        meta: &Map<String, Value>,
        now_ms: u64,
    ) -> Result<Map<String, Value>, Error> {
        if let Self::MarkUnread { .. } = self {
            return organize::mark_unread_patch(meta, now_ms);
        }
        if let Self::MarkRead {
            seen_tail: None, ..
        } = self
        {
            return organize::manual_mark_read_patch(meta, now_ms);
        }
        let mut patch = Map::new();
        let mut set = |field: &str, value: Value| {
            if meta.get(field) != Some(&value) {
                patch.insert(field.to_owned(), value);
            }
        };
        match self {
            Self::Rename { title, .. } => {
                set("title", json!(title.trim()));
                set("titleSource", json!("user"));
            }
            Self::Archive { archived, .. } => {
                set("isArchived", json!(archived));
                // A legacy archived status would override isArchived=false.
                if *archived
                    || local_roost::status_str(meta.get("status"))
                        .is_some_and(|s| s.eq_ignore_ascii_case("archived"))
                {
                    set("status", json!({ "type": "idle" }));
                }
            }
            Self::Pin { pinned, .. } => set("isPinned", json!(pinned)),
            Self::AcknowledgeFailure {
                failed_user_msg_id, ..
            } => {
                if local_roost::archived(meta) {
                    return Err(Error::InvalidRequest);
                }
                let current_failed = meta
                    .get("lastFailedUserMsgId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .ok_or(Error::Stale)?;
                if current_failed != failed_user_msg_id.as_str() {
                    return Err(Error::Stale);
                }
                set("lastSeenFailedUserMsgId", json!(failed_user_msg_id));
            }
            Self::MarkRead { .. }
            | Self::MarkUnread { .. }
            | Self::Batch { .. }
            | Self::Related { .. } => {
                return Err(Error::InvalidRequest);
            }
        }
        Ok(patch)
    }
}

impl Host {
    pub(super) async fn manage(&self, data: Value) -> Result<Value, Error> {
        if super::terminate::is_action(&data) {
            return Box::pin(self.terminate(data)).await;
        }
        let action: Action = parse(data)?;
        match action {
            Action::Batch {
                session_ids,
                operation,
            } => organize::batch(self, session_ids, operation).await,
            Action::Related { session_id } => organize::related(self, &session_id).await,
            other => {
                let root = other.session_id()?;
                self.session(root)?;
                self.apply_session_action(root, &other).await?;
                self.session(root)?;
                Ok(Value::Bool(true))
            }
        }
    }

    async fn apply_session_action(&self, root: &SessionId, action: &Action) -> Result<(), Error> {
        let lifecycle = matches!(action, Action::Archive { .. });
        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        let patch_err = Arc::new(Mutex::new(None::<Error>));
        let is_seen_tail = matches!(
            action,
            Action::MarkRead {
                seen_tail: Some(_),
                ..
            }
        );
        let prepare = || {
            let runtime = Arc::clone(&runtime);
            let patch_err = Arc::clone(&patch_err);
            async move {
                let edit = runtime
                    .prepare_local_session_edit(
                        self.caller(),
                        self.owner.machine.clone(),
                        self.owner.ws.clone(),
                        root.clone(),
                        lifecycle,
                    )
                    .await?;
                if self.cancel.is_cancelled()
                    || !self
                        .server
                        .agent_subsystem
                        .active_runtime()
                        .is_some_and(|active| Arc::ptr_eq(&active, &runtime))
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "local runtime changed",
                    ));
                }
                let mut patches = BTreeMap::new();
                if let Action::MarkRead {
                    seen_tail: Some(seen),
                    ..
                } = action
                {
                    let Some(root_meta) = edit.sessions.get(&root.0) else {
                        *patch_err.lock() = Some(Error::Stale);
                        return Err(PortError::new(PortErrorKind::Conflict, "session missing"));
                    };
                    if !organize::is_idle_unarchived(root_meta) {
                        *patch_err.lock() = Some(Error::Stale);
                        return Err(PortError::new(PortErrorKind::Conflict, "session not idle"));
                    }
                    let raw =
                        Box::pin(
                            self.window
                                .next_roost_page(&self.owner.ws, root, true, None, 1),
                        )
                        .await?;
                    if self.cancel.is_cancelled()
                        || !self
                            .server
                            .agent_subsystem
                            .active_runtime()
                            .is_some_and(|active| Arc::ptr_eq(&active, &runtime))
                    {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "local runtime changed",
                        ));
                    }
                    let tail_ts_ms = match organize::verify_seen_tail(seen, &raw) {
                        Ok(ts) => ts,
                        Err(err) => {
                            *patch_err.lock() = Some(err);
                            return Err(PortError::new(
                                PortErrorKind::Conflict,
                                "seen tail changed",
                            ));
                        }
                    };
                    match organize::seen_tail_read_patch(root_meta, tail_ts_ms) {
                        Ok(patch) => {
                            patches.insert(root.0.clone(), patch);
                        }
                        Err(err) => {
                            *patch_err.lock() = Some(err);
                            return Err(PortError::new(
                                PortErrorKind::Conflict,
                                "session patch rejected",
                            ));
                        }
                    }
                } else {
                    for (id, meta) in &edit.sessions {
                        match action.try_patch(meta, edit.now_ms) {
                            Ok(patch) => {
                                patches.insert(id.clone(), patch);
                            }
                            Err(err) => {
                                *patch_err.lock() = Some(err);
                                return Err(PortError::new(
                                    PortErrorKind::InvalidInput,
                                    "session patch rejected",
                                ));
                            }
                        }
                    }
                }
                Ok((patches, edit))
            }
        };
        let edit_result = if is_seen_tail {
            // Single-attempt CAS: on conflict, never retry and overwrite a manual `markUnread`.
            self.window
                .next_edit_session_once(&self.owner.ws, &root.0, prepare)
                .await
        } else {
            self.window
                .next_edit_session(&self.owner.ws, &root.0, prepare)
                .await
        };
        match edit_result {
            Ok(()) => Ok(()),
            Err(err) => match patch_err.lock().take() {
                Some(exact) => Err(exact),
                None if is_seen_tail && err.kind == PortErrorKind::Conflict => Err(Error::Stale),
                None => Err(port(err)),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rename_sets_human_title_without_overwriting_other_session_fields() {
        let command = json!({"action":"rename","sessionId":"s","title":"  新标题  "});
        let action: Action = parse(command.clone()).unwrap();
        assert_eq!(action.session_id().unwrap().0, "s");
        let mut meta = json!({"title":"Auto","titleSource":"agent","opaque":{"marker":1}});
        let fields = meta.as_object_mut().unwrap();
        fields.extend(action.patch(fields, 1));
        assert_eq!(
            meta,
            json!({"title":"新标题","titleSource":"user","opaque":{"marker":1}})
        );
        let mut forged = command;
        forged["machineId"] = json!("other");
        assert!(parse::<Action>(forged).is_err());
        for invalid in ["  ".to_string(), "中".repeat(86), "a".repeat(201)] {
            let rename = Action::Rename {
                session_id: SessionId("s".into()),
                title: invalid,
            };
            assert!(matches!(rename.session_id(), Err(Error::InvalidRequest)));
        }
    }

    #[test]
    fn restoring_a_legacy_archive_does_not_reopen_closed_tabs_or_clear_pin_sections() {
        let action: Action =
            parse(json!({"action":"archive","sessionId":"s","archived":false})).unwrap();
        let mut meta = json!({"isArchived":true,"status":{"type":"archived"},"isTabClosed":true,"pinSectionId":"work"});
        let fields = meta.as_object_mut().unwrap();
        fields.extend(action.patch(fields, 1));
        assert!(!local_roost::archived(fields));
        assert_eq!(fields["isTabClosed"], true);
        assert_eq!(fields["pinSectionId"], "work");
        assert!(action.patch(fields, 2).is_empty());
    }

    #[test]
    fn read_receipt_preserves_quiet_messages_and_never_moves_backwards() {
        let action: Action = parse(json!({"action":"markRead","sessionId":"s"})).unwrap();
        let mut meta =
            json!({"lastReadAt":90,"unreadMessageAt":null,"lastMessageAt":80,"snoozedUntil":120});
        let fields = meta.as_object_mut().unwrap();
        assert!(action.patch(fields, 100).is_empty());
        fields.insert("lastReadAt".into(), json!(110.5));
        assert!(action.patch(fields, 100).is_empty());
        fields.insert("lastFailedUserMsgId".into(), json!("err"));
        fields.insert("lastHandledUserMsgId".into(), json!("err"));
        fields.extend(action.patch(fields, 130));
        assert_eq!(fields["lastReadAt"], 120);
        assert_eq!(fields["lastSeenFailedUserMsgId"], "err");
        assert!(fields["unreadMessageAt"].is_null());
        fields.insert("unreadMessageAt".into(), json!(150));
        assert_eq!(action.patch(fields, 160)["lastReadAt"], 150);

        let seen_cmd = json!({
            "action": "markRead",
            "sessionId": "s",
            "seenTail": { "revision": 7, "id": "m-1", "version": 42 }
        });
        let seen_action: Action = parse(seen_cmd.clone()).unwrap();
        assert!(matches!(
            seen_action.try_patch(fields, 160),
            Err(Error::InvalidRequest)
        ));
        let mut forged = seen_cmd;
        forged["seenTail"]["extra"] = json!(true);
        assert!(parse::<Action>(forged).is_err());
    }

    #[test]
    fn acknowledge_failure_matches_exact_id_without_advancing_last_read_at() {
        let cmd = json!({"action":"acknowledgeFailure","sessionId":"s","failedUserMsgId":"err-1"});
        let action: Action = parse(cmd.clone()).unwrap();
        assert_eq!(action.session_id().unwrap().0, "s");
        for extra in ["userId", "machineId", "lastReadAt"] {
            let mut forged = cmd.clone();
            forged[extra] = json!("bad");
            assert!(parse::<Action>(forged).is_err());
        }
        for bad_id in [
            "".to_owned(),
            " err-1 ".to_owned(),
            "err\n1".to_owned(),
            "x".repeat(257),
        ] {
            let bad = Action::AcknowledgeFailure {
                session_id: SessionId("s".into()),
                failed_user_msg_id: bad_id,
            };
            assert!(matches!(bad.session_id(), Err(Error::InvalidRequest)));
        }

        let mut meta = json!({
            "lastReadAt": 50,
            "lastMessageAt": 200,
            "lastFailedUserMsgId": "err-1",
            "lastHandledUserMsgId": "newer-ok"
        });
        let fields = meta.as_object_mut().unwrap();
        let patch = action.try_patch(fields, 300).unwrap();
        assert_eq!(patch.len(), 1);
        assert_eq!(patch["lastSeenFailedUserMsgId"], "err-1");
        assert!(!patch.contains_key("lastReadAt"));
        fields.extend(patch);
        assert_eq!(fields["lastReadAt"], 50);
        assert_eq!(fields["lastFailedUserMsgId"], "err-1");
        assert!(action.try_patch(fields, 301).unwrap().is_empty());

        let stale = Action::AcknowledgeFailure {
            session_id: SessionId("s".into()),
            failed_user_msg_id: "err-other".into(),
        };
        assert!(matches!(stale.try_patch(fields, 302), Err(Error::Stale)));

        let missing = json!({"lastReadAt": 50});
        assert!(matches!(
            action.try_patch(missing.as_object().unwrap(), 302),
            Err(Error::Stale)
        ));

        let archived = json!({"isArchived": true, "lastFailedUserMsgId": "err-1"});
        assert!(matches!(
            action.try_patch(archived.as_object().unwrap(), 302),
            Err(Error::InvalidRequest)
        ));
    }
}
