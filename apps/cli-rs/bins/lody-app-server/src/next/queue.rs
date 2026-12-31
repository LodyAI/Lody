//! Local drafts. Pagination reads a bounded preview, and each action names
//! the original Loro container and input. The window cannot submit row data.

use super::{Host, parse, port, wire};
use lody_app_protocol::next::{Error, InputId, ScopeId, SessionId, TurnId};
use lody_ports::{
    PortErrorKind,
    data_plane::{LocalDraftChange, LocalDraftEdit},
};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

const MAX_EDIT_TEXT_BYTES: usize = 32 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    session_id: SessionId,
    #[serde(flatten)]
    action: Action,
}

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

fn valid(id: &str) -> bool {
    !id.is_empty() && id.trim() == id && id.len() <= 256 && !id.chars().any(char::is_control)
}

fn valid_request_id(id: &str) -> bool {
    !id.trim().is_empty()
        && id.len() <= 128
        && id.trim() == id
        && !id.bytes().any(|b| b < 0x20 || b == 0x7f)
}

fn is_hex64(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

// Send only the nonce and observed start time. The stored lock is also
// bound to the authenticated connection, so another window cannot take it.
fn stored_token(connection: &str, scope: ScopeId, nonce: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(connection.as_bytes());
    hasher.update([0]);
    hasher.update(scope.0.to_be_bytes());
    hasher.update(nonce.as_bytes());
    hex::encode(hasher.finalize())
}

fn bind_wire_edit_token(nonce: &str, started_at: u64) -> String {
    format!("{nonce}.{started_at}")
}

fn parse_wire_edit_token(bound: &str) -> Result<(String, u64), Error> {
    let (token, started_raw) = bound.rsplit_once('.').ok_or(Error::InvalidRequest)?;
    if !valid_request_id(token)
        || started_raw.is_empty()
        || !started_raw.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(Error::InvalidRequest);
    }
    let started_at = started_raw
        .parse::<u64>()
        .map_err(|_| Error::InvalidRequest)?;
    Ok((token.to_owned(), started_at))
}

impl Host {
    pub(super) async fn queue(&self, data: Value) -> Result<Value, Error> {
        let Request {
            session_id: sid,
            action,
        } = parse(data)?;
        if !valid(&sid.0) || lody_app::local_roost::archived(&self.session(&sid)?) {
            return Err(Error::InvalidRequest);
        }
        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        let caller = self.caller();
        let mut start_nonce = None;
        let (cid, input, change) = match action {
            Action::List { after } => {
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
                let owner = self.owner.clone();
                let session = sid.clone();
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
                let edit_token = stored_token(&self.connection_id, self.scope, &nonce);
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
                        edit_token: stored_token(&self.connection_id, self.scope, &raw_token),
                        expected_started_at, expected_version,
                        content: lody_ports::data_plane::LocalDraftSaveContent { text, ..Default::default() },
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
                        edit_token: stored_token(&self.connection_id, self.scope, &raw_token),
                        expected_started_at,
                    }),
                )
            }
        };
        if !valid(&cid) || !valid(&input.0) {
            return Err(Error::InvalidRequest);
        }
        let submission = runtime.local_roost_submission(&self.owner.ws, &sid).await;
        self.verify().await?;
        self.session(&sid)?;
        if self
            .server
            .agent_subsystem
            .active_runtime()
            .is_none_or(|current| !std::sync::Arc::ptr_eq(&runtime, &current))
        {
            return Err(Error::Busy);
        }
        let result = match change {
            Ok(draft_change) => {
                let changed = submission
                    .change_queue(
                        &caller,
                        &self.owner.machine,
                        TurnId(input.0),
                        cid,
                        draft_change,
                    )
                    .await
                    .map_err(port)?;
                Value::Bool(changed)
            }
            Err(draft_edit) => {
                let is_start = matches!(draft_edit, LocalDraftEdit::Start { .. });
                let mut value = submission
                    .edit_queue(
                        &caller,
                        &self.owner.machine,
                        TurnId(input.0),
                        cid,
                        draft_edit,
                    )
                    .await
                    .map_err(|err| match err.kind {
                        PortErrorKind::NotFound => Error::Stale,
                        PortErrorKind::Conflict if is_start => Error::Busy,
                        PortErrorKind::Conflict => Error::Stale,
                        PortErrorKind::CapabilityUnavailable => Error::Unsupported,
                        PortErrorKind::InvalidInput => Error::InvalidRequest,
                        PortErrorKind::Forbidden => Error::Unauthorized,
                        _ => port(err),
                    })?;
                if let Some(nonce) = start_nonce {
                    let started_at = value
                        .get("editingStartedAt")
                        .and_then(Value::as_u64)
                        .ok_or(Error::Unconfirmed)?;
                    value["editToken"] = Value::String(bind_wire_edit_token(&nonce, started_at));
                }
                value
            }
        };
        self.verify().await?;
        self.session(&sid)?;
        wire(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::next::{
        DesktopNextAction::Queue,
        test_support::{Window, seed_session, server},
    };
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
        assert!(
            parse::<Request>(json!({
                "sessionId": "s-1",
                "action": "editStart",
                "queueItemId": "cid-1",
                "inputId": "in-1"
            }))
            .is_ok()
        );
        assert!(
            parse::<Request>(json!({
                "sessionId": "s-1",
                "action": "editSave",
                "queueItemId": "cid-1",
                "inputId": "in-1",
                "editToken": "tok-1",
                "expectedVersion": valid_ver,
                "text": "updated"
            }))
            .is_ok()
        );
        assert!(
            parse::<Request>(json!({
                "sessionId": "s-1",
                "action": "editCancel",
                "queueItemId": "cid-1",
                "inputId": "in-1",
                "editToken": "tok-1"
            }))
            .is_ok()
        );
        for bad in [
            json!({
                "sessionId": "s-1",
                "action": "editSave",
                "queueItemId": "cid-1",
                "inputId": "in-1",
                "editToken": "tok-1",
                "expectedVersion": valid_ver,
                "text": "x",
                "paused": false
            }),
            json!({
                "sessionId": "s-1",
                "action": "editStart",
                "queueItemId": "cid-1",
                "inputId": "in-1",
                "editingStartedAt": 1
            }),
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
            stored_token("first", ScopeId(1), "same"),
            stored_token("other", ScopeId(1), "same")
        );
        assert!(valid_request_id("req-1"));
        assert!(!valid_request_id(" req-1"));
        assert!(!valid_request_id("req\n1"));
    }
}
