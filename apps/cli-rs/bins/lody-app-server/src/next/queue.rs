//! Local drafts. Pagination reads a bounded preview, and each action names
//! the original Loro container and input. The window cannot submit row data.

use super::{Host, parse, port, wire};
use lody_app_protocol::next::{Error, InputId, ScopeId, SessionId, TurnId};
use lody_ports::{PortErrorKind, data_plane::LocalDraftChange};
use serde::Deserialize;
use serde_json::Value;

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
}

fn valid(id: &str) -> bool {
    !id.trim().is_empty() && id.len() <= 256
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
            } => (queue_item_id, input_id, LocalDraftChange::Withdraw),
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
                (queue_item_id, input_id, LocalDraftChange::Move { before })
            }
            Action::Send {
                queue_item_id,
                input_id,
            } => (queue_item_id, input_id, LocalDraftChange::Send),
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
        let changed = submission
            .change_queue(&caller, &self.owner.machine, TurnId(input.0), cid, change)
            .await
            .map_err(port)?;
        self.verify().await?;
        self.session(&sid)?;
        wire(changed)
    }
}
