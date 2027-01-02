//! Local drafts. Pagination reads a bounded preview, and each action names
//! the original Loro container and input. The window cannot submit row data.

use super::{Host, port};
#[cfg(test)]
use super::{parse, wire};
#[cfg(test)]
use crate::router_helpers::next_commands::{
    MAX_EDIT_TEXT_BYTES, is_hex64, parse_wire_edit_token, stored_queue_token, valid_request_id,
};
use crate::router_helpers::next_commands::{
    bind_wire_edit_token, build_canonical_queue_edit, map_edit_err, valid_queue_id as valid,
};
use lody_app_protocol::commands::{
    QueueEditParams, QueueEditResult, QueueMoveParams, QueueMoveResult, QueuePromoteParams,
    QueuePromoteResult, QueueWithdrawOutcome, QueueWithdrawParams, QueueWithdrawResult,
};
#[cfg(test)]
use lody_app_protocol::next::ScopeId;
use lody_app_protocol::next::{Error, InputId, SessionId, TurnId};
#[cfg(test)]
use lody_ports::PortErrorKind;
#[cfg(test)]
use lody_ports::data_plane::LocalDraftSaveContent;
use lody_ports::data_plane::{LocalDraftChange, LocalDraftEdit};
#[cfg(test)]
use serde::Deserialize;
use serde_json::Value;

#[cfg(test)]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    session_id: SessionId,
    #[serde(flatten)]
    action: Action,
}

#[cfg(test)]
#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Action {
    List {
        after: Option<String>,
    },
    Withdraw {
        queue_item_id: String,
        input_id: InputId,
    },
    Move {
        queue_item_id: String,
        input_id: InputId,
        before_queue_item_id: Option<String>,
    },
    Send {
        queue_item_id: String,
        input_id: InputId,
    },
    EditStart {
        queue_item_id: String,
        input_id: InputId,
        #[serde(default)]
        request_id: Option<String>,
    },
    EditSave {
        queue_item_id: String,
        input_id: InputId,
        edit_token: String,
        expected_version: String,
        text: String,
    },
    EditCancel {
        queue_item_id: String,
        input_id: InputId,
        edit_token: String,
    },
}

impl super::Connection {
    pub(crate) async fn queue_move_canonical(
        &self,
        params: QueueMoveParams,
    ) -> Result<QueueMoveResult, Error> {
        let host = self.require_host()?;
        params.validate()?;
        host.check_target(&params.target)?;
        let moved = host
            .queue_change_checked_for_target(
                &params.target.session_id,
                Some(&params.target.machine_id),
                params.queue_item_id.clone(),
                params.input_id.clone(),
                LocalDraftChange::Move {
                    before: params.before_queue_item_id,
                },
            )
            .await?;
        Ok(QueueMoveResult {
            moved,
            queue_item_id: params.queue_item_id,
            input_id: params.input_id,
        })
    }

    pub(crate) async fn queue_promote_canonical(
        &self,
        params: QueuePromoteParams,
    ) -> Result<QueuePromoteResult, Error> {
        let host = self.require_host()?;
        params.validate()?;
        host.check_target(&params.target)?;
        let promoted = host
            .queue_change_checked_for_target(
                &params.target.session_id,
                Some(&params.target.machine_id),
                params.queue_item_id.clone(),
                params.input_id.clone(),
                LocalDraftChange::Promote {
                    interrupt_expected_turn_id: params.interrupt_expected_turn_id.clone(),
                },
            )
            .await?;
        Ok(QueuePromoteResult {
            promoted,
            queue_item_id: params.queue_item_id,
            input_id: params.input_id,
            interrupted_turn_id: promoted
                .then_some(params.interrupt_expected_turn_id)
                .flatten(),
            queue_paused: false,
        })
    }

    pub(crate) async fn queue_withdraw_canonical(
        &self,
        params: QueueWithdrawParams,
    ) -> Result<QueueWithdrawResult, Error> {
        let host = self.require_host()?;
        params.validate()?;
        host.check_target(&params.target)?;
        let changed = host
            .queue_change_checked_for_target(
                &params.target.session_id,
                Some(&params.target.machine_id),
                params.queue_item_id.clone(),
                params.input_id.clone(),
                LocalDraftChange::Withdraw,
            )
            .await?;
        let outcome = if changed {
            QueueWithdrawOutcome::Withdrawn
        } else if host.is_cloud() {
            match host
                .lookup_for_target(
                    &params.target.session_id,
                    Some(&params.target.machine_id),
                    &params.input_id.0,
                    None,
                )
                .await
            {
                Ok(lody_app_protocol::next::Receipt::Accepted) => QueueWithdrawOutcome::Started,
                Ok(lody_app_protocol::next::Receipt::Unknown) => QueueWithdrawOutcome::Unconfirmed,
                Ok(_) => QueueWithdrawOutcome::Missing,
                Err(_) => QueueWithdrawOutcome::Unconfirmed,
            }
        } else {
            match host
                .turn(&params.target.session_id, &params.input_id.0)
                .await
            {
                Ok(Some(_)) => QueueWithdrawOutcome::Started,
                Ok(None) => QueueWithdrawOutcome::Missing,
                Err(_) => QueueWithdrawOutcome::Unconfirmed,
            }
        };
        Ok(QueueWithdrawResult {
            queue_item_id: params.queue_item_id,
            input_id: params.input_id,
            outcome,
        })
    }

    pub(crate) async fn queue_edit_canonical(
        &self,
        params: QueueEditParams,
    ) -> Result<QueueEditResult, Error> {
        let host = self.require_host()?;
        params.validate()?;
        host.check_target(&params.target)?;
        let target_machine = params.target.machine_id.clone();
        let (sid, cid, input_id, nonce_out, edit) =
            build_canonical_queue_edit(&host.connection_id, host.scope, params)?;
        let value = host
            .queue_edit_checked_for_target(
                &sid,
                Some(&target_machine),
                cid,
                input_id,
                edit,
                nonce_out,
            )
            .await?;
        serde_json::from_value(value).map_err(|_| Error::Unconfirmed)
    }
}

impl Host {
    fn queue_runtime(
        &self,
        sid: &SessionId,
    ) -> Result<std::sync::Arc<lody_runtime::DaemonRuntime>, Error> {
        if !valid(&sid.0) || lody_app::local_roost::archived(&self.session(sid)?) {
            return Err(Error::InvalidRequest);
        }
        self.server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)
    }

    async fn check_runtime_still_active(
        &self,
        sid: &SessionId,
        runtime: &std::sync::Arc<lody_runtime::DaemonRuntime>,
    ) -> Result<(), Error> {
        self.verify().await?;
        self.session(sid)?;
        if self
            .server
            .agent_subsystem
            .active_runtime()
            .is_none_or(|current| !std::sync::Arc::ptr_eq(runtime, &current))
        {
            return Err(Error::Busy);
        }
        Ok(())
    }

    async fn queue_change_checked_for_target(
        &self,
        sid: &SessionId,
        expected_machine: Option<&lody_app_protocol::next::MachineId>,
        cid: String,
        input_id: InputId,
        change: LocalDraftChange,
    ) -> Result<bool, Error> {
        if self.is_cloud() {
            if !valid(&sid.0) || lody_app::local_roost::archived(&self.session(sid)?) {
                return Err(Error::InvalidRequest);
            }
            let changed = self
                .window
                .next_plaintext_cloud_queue_change(
                    &self.owner.ws,
                    sid,
                    &self.owner.user,
                    expected_machine.map(|m| m.0.as_str()),
                    &cid,
                    &input_id.0,
                    change,
                )
                .await
                .map_err(port)?;
            self.verify().await?;
            self.session(sid)?;
            return Ok(changed);
        }
        self.queue_change_checked(sid, cid, input_id, change).await
    }

    async fn queue_change_checked(
        &self,
        sid: &SessionId,
        cid: String,
        input_id: InputId,
        change: LocalDraftChange,
    ) -> Result<bool, Error> {
        let runtime = self.queue_runtime(sid)?;
        let submission = runtime.local_roost_submission(&self.owner.ws, sid).await;
        self.check_runtime_still_active(sid, &runtime).await?;
        let changed = submission
            .change_queue(
                &self.caller(),
                &self.owner.machine,
                TurnId(input_id.0),
                cid,
                change,
            )
            .await
            .map_err(port)?;
        self.verify().await?;
        self.session(sid)?;
        Ok(changed)
    }

    async fn queue_edit_checked_for_target(
        &self,
        sid: &SessionId,
        expected_machine: Option<&lody_app_protocol::next::MachineId>,
        cid: String,
        input_id: InputId,
        edit: LocalDraftEdit,
        nonce_out: Option<String>,
    ) -> Result<Value, Error> {
        if self.is_cloud() {
            if !valid(&sid.0) || lody_app::local_roost::archived(&self.session(sid)?) {
                return Err(Error::InvalidRequest);
            }
            let is_start = matches!(edit, LocalDraftEdit::Start { .. });
            let mut value = self
                .window
                .next_plaintext_cloud_queue_edit(
                    &self.owner.ws,
                    sid,
                    &self.owner.user,
                    expected_machine.map(|m| m.0.as_str()),
                    &cid,
                    &input_id.0,
                    edit,
                )
                .await
                .map_err(|err| map_edit_err(err, is_start))?;
            if let Some(nonce) = nonce_out {
                let started_at = value
                    .get("editingStartedAt")
                    .and_then(Value::as_u64)
                    .ok_or(Error::Unconfirmed)?;
                let obj = value.as_object_mut().ok_or(Error::Unconfirmed)?;
                obj.insert(
                    "editToken".to_owned(),
                    Value::String(bind_wire_edit_token(&nonce, started_at)),
                );
            }
            self.verify().await?;
            self.session(sid)?;
            return Ok(value);
        }
        self.queue_edit_checked(sid, cid, input_id, edit, nonce_out)
            .await
    }

    async fn queue_edit_checked(
        &self,
        sid: &SessionId,
        cid: String,
        input_id: InputId,
        edit: LocalDraftEdit,
        nonce_out: Option<String>,
    ) -> Result<Value, Error> {
        let is_start = matches!(edit, LocalDraftEdit::Start { .. });
        let runtime = self.queue_runtime(sid)?;
        let submission = runtime.local_roost_submission(&self.owner.ws, sid).await;
        self.check_runtime_still_active(sid, &runtime).await?;
        let mut value = submission
            .edit_queue(
                &self.caller(),
                &self.owner.machine,
                TurnId(input_id.0),
                cid,
                edit,
            )
            .await
            .map_err(|err| map_edit_err(err, is_start))?;
        if let Some(nonce) = nonce_out {
            let started_at = value
                .get("editingStartedAt")
                .and_then(Value::as_u64)
                .ok_or(Error::Unconfirmed)?;
            let obj = value.as_object_mut().ok_or(Error::Unconfirmed)?;
            obj.insert(
                "editToken".to_owned(),
                Value::String(bind_wire_edit_token(&nonce, started_at)),
            );
        }
        self.verify().await?;
        self.session(sid)?;
        Ok(value)
    }

    #[cfg(test)]
    pub(super) async fn queue(&self, data: Value) -> Result<Value, Error> {
        let Request {
            session_id: sid,
            action,
        } = parse(data)?;
        let runtime = self.queue_runtime(&sid)?;
        let caller = self.caller();
        if let Action::List { after } = action {
            let cursor = after
                .map(|raw| {
                    let (scope, session, cid): (ScopeId, SessionId, String) =
                        serde_json::from_str(&raw).map_err(|_| Error::InvalidRequest)?;
                    if scope != self.scope || session != sid || !valid(&cid) {
                        return Err(Error::Stale);
                    }
                    Ok(cid)
                })
                .transpose()?;
            let (owner, session) = (self.owner.clone(), sid.clone());
            let mut page = tokio::task::spawn_blocking(move || {
                runtime.local_roost_queue_page(
                    &caller,
                    &owner.machine,
                    &owner.ws,
                    &session,
                    cursor.as_deref(),
                )
            })
            .await
            .map_err(|_| Error::Unconfirmed)?
            .map_err(|err| {
                if err.kind == PortErrorKind::Conflict {
                    Error::Stale
                } else {
                    port(err)
                }
            })?;
            self.verify().await?;
            self.session(&sid)?;
            if let Some(cid) = page["next"].as_str() {
                page["next"] = Value::String(
                    serde_json::to_string(&(self.scope, &sid, cid))
                        .map_err(|_| Error::Unconfirmed)?,
                );
            }
            return wire(page);
        }
        let mut start_nonce = None;
        let (cid, input, change) = match action {
            Action::List { .. } => return Err(Error::InvalidRequest),
            Action::Withdraw {
                queue_item_id,
                input_id,
            } => (queue_item_id, input_id, Ok(LocalDraftChange::Withdraw)),
            Action::Move {
                queue_item_id,
                input_id,
                before_queue_item_id: before,
            } => {
                if before
                    .as_deref()
                    .is_some_and(|id| !valid(id) || id == queue_item_id)
                {
                    return Err(Error::InvalidRequest);
                }
                (
                    queue_item_id,
                    input_id,
                    Ok(LocalDraftChange::Move { before }),
                )
            }
            Action::Send {
                queue_item_id,
                input_id,
            } => (queue_item_id, input_id, Ok(LocalDraftChange::Send)),
            Action::EditStart {
                queue_item_id,
                input_id,
                request_id,
            } => {
                if request_id
                    .as_deref()
                    .is_some_and(|id| !valid_request_id(id))
                {
                    return Err(Error::InvalidRequest);
                }
                let allow_replay = request_id.is_some();
                let nonce = request_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                let edit_token = stored_queue_token(&self.connection_id, self.scope, &nonce);
                start_nonce = Some(nonce);
                (
                    queue_item_id,
                    input_id,
                    Err(LocalDraftEdit::Start {
                        edit_token,
                        allow_replay,
                    }),
                )
            }
            Action::EditSave {
                queue_item_id,
                input_id,
                edit_token,
                expected_version,
                text,
            } => {
                let (raw_token, expected_started_at) = parse_wire_edit_token(&edit_token)?;
                if !is_hex64(&expected_version) || text.len() > MAX_EDIT_TEXT_BYTES {
                    return Err(Error::InvalidRequest);
                }
                (
                    queue_item_id,
                    input_id,
                    Err(LocalDraftEdit::Save {
                        edit_token: stored_queue_token(&self.connection_id, self.scope, &raw_token),
                        expected_started_at,
                        expected_version,
                        content: LocalDraftSaveContent {
                            text,
                            ..Default::default()
                        },
                    }),
                )
            }
            Action::EditCancel {
                queue_item_id,
                input_id,
                edit_token,
            } => {
                let (raw_token, expected_started_at) = parse_wire_edit_token(&edit_token)?;
                (
                    queue_item_id,
                    input_id,
                    Err(LocalDraftEdit::Cancel {
                        edit_token: stored_queue_token(&self.connection_id, self.scope, &raw_token),
                        expected_started_at,
                    }),
                )
            }
        };
        if !valid(&cid) || !valid(&input.0) {
            return Err(Error::InvalidRequest);
        }
        let result = match change {
            Ok(draft_change) => Value::Bool(
                self.queue_change_checked(&sid, cid, input, draft_change)
                    .await?,
            ),
            Err(draft_edit) => {
                self.queue_edit_checked(&sid, cid, input, draft_edit, start_nonce)
                    .await?
            }
        };
        wire(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::next::test_support::{TestHostAction::Queue, Window, seed_session, server};
    use lody_ports::{DataPlaneSyncPort as _, data_plane::LocalQueueOp};
    use serde_json::json;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn desktop_queue_lock_fences_competing_windows_and_released_tokens() {
        let home = tempfile::tempdir().expect("isolated home");
        let state = server(home.path()).await;
        let sid = "edit-queue";
        let ws = seed_session(&state, sid);
        let hub = state.owned_engine_hub.as_ref().expect("real engine");
        hub.local_roost_queue_op(
            &ws,
            sid,
            "local:owner",
            "input",
            LocalQueueOp::Enqueue {
                item: &json!({"userTurnId":"input","userId":"local:owner","task":"before",
                    "paused":true,"acpSessionConfig":{"prompt":"before","modelId":"chosen"}}),
                first: false,
            },
        )
        .expect("seed paused draft");
        let left = Window::attach(&state, "queue-left").await;
        let right = Window::attach(&state, "queue-right").await;
        let list = json!({"action":"list","sessionId":sid});
        let first = left.request(Queue, list.clone()).await;
        let item = &first["value"]["items"][0];
        assert_eq!(item["text"], "before", "{first}");
        let start = json!({
            "action":"editStart", "sessionId":sid, "inputId":"input",
            "queueItemId":item["queueItemId"],"requestId":"same-request"
        });
        let (a, b) = tokio::join!(
            left.request(Queue, start.clone()),
            right.request(Queue, start.clone())
        );
        let (winner, other, response, denied) = if a["value"].is_object() {
            (&left, &right, a, b)
        } else {
            (&right, &left, b, a)
        };
        assert_eq!(denied["error"], "busy", "{denied}");
        let lease = &response["value"];
        assert_eq!(lease["text"], "before", "{response}");
        assert!(lease.get("acpSessionConfig").is_none());
        let mut save = json!({
            "action":"editSave","sessionId":sid,"inputId":"input","queueItemId":item["queueItemId"],
            "editToken":lease["editToken"],"expectedVersion":lease["version"],"text":"after"
        });
        let cancel = json!({
            "action":"editCancel","sessionId":sid,"inputId":"input","queueItemId":item["queueItemId"],
            "editToken":lease["editToken"]
        });
        assert_eq!(other.request(Queue, cancel.clone()).await["error"], "stale");
        assert_eq!(other.request(Queue, save.clone()).await["error"], "stale");
        let mut wrong = save.clone();
        wrong["expectedVersion"] = json!("0".repeat(64));
        assert_eq!(winner.request(Queue, wrong).await["error"], "stale");
        let unchanged = other.request(Queue, list.clone()).await;
        let observed = &unchanged["value"]["items"][0];
        assert_eq!(observed["text"], "before", "{unchanged}");
        assert_eq!(observed["editing"], true);
        assert!(observed.get("editToken").is_none());
        assert_eq!(
            winner.request(Queue, cancel).await["value"]["editing"],
            false
        );
        let reacquired = other.request(Queue, start).await;
        let fresh = &reacquired["value"];
        assert_eq!(fresh["text"], "before", "{reacquired}");
        assert_eq!(winner.request(Queue, save.clone()).await["error"], "stale");
        save["editToken"] = fresh["editToken"].clone();
        save["expectedVersion"] = fresh["version"].clone();
        let saved = other.request(Queue, save.clone()).await;
        assert_eq!(saved["value"]["text"], "after", "{saved}");
        assert_eq!(other.request(Queue, save).await["error"], "stale");
        let confirmed = winner.request(Queue, list).await;
        let row = &confirmed["value"]["items"][0];
        assert_eq!(row["text"], "after", "{confirmed}");
        assert_eq!(row["editing"], false);
        assert_eq!(row["paused"], true);
        drop((left, right));
        state.agent_subsystem.shutdown().await;
        state.shutdown_storage().await;
    }

    #[test]
    fn parses_closed_edit_actions_and_rejects_forged_fields() {
        let valid_ver = "a".repeat(64);
        assert!(parse::<Request>(json!({"sessionId":"s-1","action":"editStart","queueItemId":"cid-1","inputId":"in-1"})).is_ok());
        assert!(parse::<Request>(json!({"sessionId":"s-1","action":"editSave","queueItemId":"cid-1","inputId":"in-1","editToken":"tok-1","expectedVersion":valid_ver,"text":"updated"})).is_ok());
        assert!(parse::<Request>(json!({"sessionId":"s-1","action":"editCancel","queueItemId":"cid-1","inputId":"in-1","editToken":"tok-1"})).is_ok());
        for bad in [
            json!({"sessionId":"s-1","action":"editSave","queueItemId":"cid-1","inputId":"in-1","editToken":"tok-1","expectedVersion":valid_ver,"text":"x","paused":false}),
            json!({"sessionId":"s-1","action":"editStart","queueItemId":"cid-1","inputId":"in-1","editingStartedAt":1}),
        ] {
            assert!(parse::<Request>(bad).is_err());
        }
        assert!(!is_hex64("short"));
        assert!(!is_hex64(&"A".repeat(64)));
        assert!(is_hex64(&valid_ver));
        let bound = bind_wire_edit_token("r1:abcdef", 1735600000000);
        assert_eq!(
            parse_wire_edit_token(&bound),
            Ok(("r1:abcdef".to_owned(), 1735600000000))
        );
        assert!(parse_wire_edit_token("tok-without-ts").is_err());
        assert!(parse_wire_edit_token("tok.notanumber").is_err());
        assert_ne!(
            stored_queue_token("first", ScopeId(1), "same"),
            stored_queue_token("other", ScopeId(1), "same")
        );
        assert!(valid_request_id("req-1"));
        assert!(!valid_request_id(" req-1"));
        assert!(!valid_request_id("req\n1"));
    }
}
