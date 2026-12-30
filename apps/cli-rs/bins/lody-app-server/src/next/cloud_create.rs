//! A creation ticket belongs to one open plaintext workspace. A receipt lookup
//! may use another window, but can never consume a ticket or call submission.
use super::{Directory, Error, NextCloudReader, Window, reader_error, wire};
use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::Mutex;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(in crate::next::cloud) enum Request {
    #[serde(rename = "createOptions")]
    Options {
        workspace_id: String,
        scope_id: String,
        after: Option<String>,
        limit: Option<u8>,
    },
    #[serde(rename = "createSubmit")]
    Submit {
        workspace_id: String,
        scope_id: String,
        session_id: String,
        input_id: String,
        option_id: String,
        text: String,
    },
    #[serde(rename = "createReceipt")]
    Receipt {
        workspace_id: String,
        scope_id: String,
        session_id: String,
        input_id: String,
    },
}

impl Request {
    fn workspace(&self) -> (&str, &str) {
        match self {
            Self::Options {
                workspace_id,
                scope_id,
                ..
            }
            | Self::Submit {
                workspace_id,
                scope_id,
                ..
            }
            | Self::Receipt {
                workspace_id,
                scope_id,
                ..
            } => (workspace_id, scope_id),
        }
    }
}

// Native target binding, machine label, agent label and project label. Only
// the labels and a fresh per-ticket choice ID cross the app server boundary.
type Choices = Vec<(String, String, String, String)>;

#[async_trait]
pub(in crate::next::cloud) trait Creator: Send + Sync {
    async fn options(&self) -> Result<Choices, Error>;
    /// Returns `Ok(Some(machine_id))` strictly when the same verified proof
    /// confirmed `accepted`, or `Ok(None)` when the outcome is unknown.
    async fn submit(
        &self,
        session: &str,
        input: &str,
        binding: &str,
        text: &str,
    ) -> Result<Option<String>, Error>;
    /// Verifies the local creation proof once and returns the proof-bound
    /// machine ID when `accepted`, avoiding any post-acceptance lookup race.
    async fn receipt(&self, session: &str, input: &str) -> Result<Option<String>, Error>;
}

#[async_trait]
impl Creator for NextCloudReader {
    async fn options(&self) -> Result<Choices, Error> {
        self.cloud_create_options().await.map_err(reader_error)
    }

    async fn submit(
        &self,
        session: &str,
        input: &str,
        binding: &str,
        text: &str,
    ) -> Result<Option<String>, Error> {
        self.cloud_create_submit_target(session, input, binding, text)
            .await
            .map_err(reader_error)
    }

    async fn receipt(&self, session: &str, input: &str) -> Result<Option<String>, Error> {
        self.cloud_create_receipt_target(session, input)
            .await
            .map_err(reader_error)
    }
}

fn fresh() -> String {
    Uuid::new_v4().to_string()
}

struct Ticket {
    session: String,
    input: String,
    next: Option<String>,
    issued: Vec<(String, String)>,
}

#[derive(Default)]
pub(super) struct Draft(Mutex<Option<Ticket>>);

fn outcome(
    session: &str,
    input: &str,
    result: Result<Option<String>, Error>,
) -> Result<(Value, Option<(String, String)>), Error> {
    let (state, target) = match result {
        Ok(Some(machine)) => (
            "accepted",
            (!machine.trim().is_empty()).then(|| (session.to_owned(), machine)),
        ),
        Ok(None) | Err(Error::Unconfirmed) => ("unknown", None),
        Err(Error::Stale) => ("conflict", None),
        Err(err) => return Err(err),
    };
    Ok((
        wire(json!({"sessionId":session, "inputId":input, "state":state}))?,
        target,
    ))
}

impl Draft {
    async fn execute(
        &self,
        creator: &dyn Creator,
        request: Request,
    ) -> Result<(Value, Option<(String, String)>), Error> {
        match request {
            Request::Options { after, limit, .. } => {
                let limit = usize::from(limit.unwrap_or(20));
                if !(1..=20).contains(&limit) {
                    return Err(Error::InvalidRequest);
                }
                let mut pending = self.0.try_lock().map_err(|_| Error::Busy)?;
                let ticket = if let Some(token) = after {
                    pending
                        .as_mut()
                        .filter(|t| t.next.as_ref() == Some(&token))
                        .ok_or(Error::Stale)?
                } else {
                    pending.insert(Ticket {
                        session: fresh(),
                        input: fresh(),
                        next: None,
                        issued: Vec::new(),
                    })
                };
                let choices = creator.options().await?;
                let start = ticket.issued.len();
                if choices.len() > 512
                    || start > choices.len()
                    || ticket
                        .issued
                        .iter()
                        .zip(&choices)
                        .any(|((_, previous), row)| previous != &row.0)
                {
                    return Err(Error::Stale);
                }
                let mut items = Vec::new();
                let more = choices.len() > start + limit;
                for (binding, machine, agent, project) in
                    choices.into_iter().skip(start).take(limit)
                {
                    let option = fresh();
                    items.push(json!({
                        "optionId":option,"machineName":machine,"agentName":agent,"projectName":project,
                    }));
                    ticket.issued.push((option, binding));
                }
                ticket.next = more.then(fresh);
                Ok((
                    wire(json!({
                        "sessionId":ticket.session,"inputId":ticket.input,
                        "items":items,"next":ticket.next,
                    }))?,
                    None,
                ))
            }
            Request::Submit {
                session_id,
                input_id,
                option_id,
                text,
                ..
            } => {
                if text.len() > 8192 || text.trim().is_empty() {
                    return Err(Error::InvalidRequest);
                }
                let mut pending = self.0.try_lock().map_err(|_| Error::Busy)?;
                let ticket = pending
                    .as_ref()
                    .filter(|t| t.session == session_id && t.input == input_id)
                    .ok_or(Error::Stale)?;
                let binding = ticket
                    .issued
                    .iter()
                    .find(|(id, _)| id == &option_id)
                    .map(|(_, target)| target.clone())
                    .ok_or(Error::Stale)?;
                // Consumption precedes the first await. Dropping this future,
                // including on a lost connection, never restores the ticket.
                *pending = None;
                let result = creator
                    .submit(&session_id, &input_id, &binding, &text)
                    .await;
                outcome(&session_id, &input_id, result)
            }
            Request::Receipt {
                session_id,
                input_id,
                ..
            } => {
                for id in [&session_id, &input_id] {
                    if !Uuid::parse_str(id).is_ok_and(|v| v.to_string() == *id) {
                        return Err(Error::InvalidRequest);
                    }
                }
                let result = creator.receipt(&session_id, &input_id).await;
                outcome(&session_id, &input_id, result)
            }
        }
    }
}

impl Directory {
    pub(in crate::next::cloud) async fn create(
        self: &Arc<Self>,
        window: &Window,
        request: Request,
    ) -> Result<Value, Error> {
        let scope = window
            .selection
            .active
            .lock()
            .clone()
            .ok_or(Error::Closed)?;
        if scope.encrypted {
            return Err(Error::Unsupported);
        }
        if request.workspace() != (scope.workspace.0.as_str(), scope.id.as_str()) {
            return Err(Error::Stale);
        }
        let creator = scope.reader.creator().ok_or(Error::Unsupported)?;
        let flight = scope.flight.upgrade().ok_or(Error::Stale)?;
        let login = self.history_owner(window, &scope, &flight).await?;
        let expected_visibility = scope.history.visibility();
        let (result, accepted_target) = tokio::select! {
            biased;
            () = scope.cancel.cancelled() => return Err(Error::Closed),
            () = flight.invalidated() => return Err(Error::Stale),
            value = scope.creation.execute(creator, request) => value?,
        };
        self.confirm(&login).await?;
        if flight.stale() || scope.cancel.is_cancelled() {
            return Err(Error::Stale);
        }
        if let Some((session_id, machine)) = accepted_target {
            scope
                .history
                .remember_created(expected_visibility, session_id, machine);
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::next::cloud::Input;
    use parking_lot::Mutex as State;
    use tokio::sync::Notify;

    #[derive(Default)]
    struct Author {
        saved: State<Option<Value>>,
        recorded: Notify,
    }

    #[async_trait]
    impl Creator for Author {
        async fn options(&self) -> Result<Choices, Error> {
            Ok(vec![
                (
                    "private-A".into(),
                    "Office".into(),
                    "Agent".into(),
                    "One".into(),
                ),
                (
                    "private-B".into(),
                    "Office".into(),
                    "Agent".into(),
                    "Two".into(),
                ),
            ])
        }

        async fn submit(
            &self,
            session: &str,
            input: &str,
            binding: &str,
            text: &str,
        ) -> Result<Option<String>, Error> {
            *self.saved.lock() = Some(json!([session, input, binding, text]));
            self.recorded.notify_one();
            // The caller disconnects after the operation has committed.
            std::future::pending().await
        }

        async fn receipt(&self, session: &str, input: &str) -> Result<Option<String>, Error> {
            Ok(self
                .saved
                .lock()
                .as_ref()
                .filter(|row| row[0] == session && row[1] == input)
                .map(|_| "machine-trusted".to_owned()))
        }
    }

    fn request(value: Value) -> Request {
        let Input::Create(request) = serde_json::from_value(value).unwrap() else {
            panic!("cloud creation request routed outside its operation");
        };
        request
    }

    #[tokio::test]
    async fn lost_creation_reply_cannot_create_another_session_or_change_the_first_prompt() {
        let author = Author::default();
        let draft = Draft::default();
        let mut options = json!({
            "op":"createOptions","workspaceId":"space","scopeId":"scope","limit":1
        });
        let (page, granted) = draft
            .execute(&author, request(options.clone()))
            .await
            .unwrap();
        assert!(granted.is_none());
        let item = &page["items"][0];
        assert_eq!(
            item,
            &json!({
                "agentName":"Agent","machineName":"Office","projectName":"One",
                "optionId":item["optionId"],
            })
        );
        options["after"] = page["next"].clone();
        let (second, granted) = draft.execute(&author, request(options)).await.unwrap();
        assert!(granted.is_none());
        assert_eq!(second["sessionId"], page["sessionId"]);
        assert_eq!(second["items"][0]["projectName"], "Two");
        assert!(second["next"].is_null());
        let mut submit = json!({
            "op":"createSubmit","workspaceId":"space","scopeId":"scope",
            "sessionId":page["sessionId"],"inputId":page["inputId"],
            "optionId":item["optionId"],"text":"first",
        });
        for key in [
            "machineId",
            "project",
            "rootPath",
            "command",
            "args",
            "agentConfigId",
            "userId",
        ] {
            let mut forged = submit.clone();
            forged[key] = json!("other");
            assert!(serde_json::from_value::<Input>(forged).is_err());
        }
        let mut forged = submit.clone();
        forged["optionId"] = json!("private-B");
        assert_eq!(
            draft.execute(&author, request(forged)).await,
            Err(Error::Stale)
        );
        assert!(author.saved.lock().is_none());
        tokio::select! {
            biased;
            _ = draft.execute(&author, request(submit.clone())) => panic!("unexpected response"),
            () = author.recorded.notified() => {}
        }
        submit["text"] = json!("replacement");
        assert_eq!(
            draft.execute(&author, request(submit)).await,
            Err(Error::Stale)
        );
        let fresh_window = Draft::default();
        let mut lookup = json!({
            "op":"createReceipt","workspaceId":"space","scopeId":"new-scope",
            "sessionId":page["sessionId"],"inputId":page["inputId"],
        });
        let (reply, granted) = fresh_window
            .execute(&author, request(lookup.clone()))
            .await
            .unwrap();
        assert_eq!(reply["state"], "accepted");
        assert_eq!(
            granted,
            Some((
                page["sessionId"].as_str().unwrap().to_owned(),
                "machine-trusted".to_owned()
            ))
        );
        lookup["sessionId"] = json!(fresh());
        let (other, granted) = fresh_window
            .execute(&author, request(lookup))
            .await
            .unwrap();
        assert_eq!(other["state"], "unknown");
        assert!(granted.is_none());
        assert_eq!(
            *author.saved.lock(),
            Some(json!([
                page["sessionId"],
                page["inputId"],
                "private-A",
                "first",
            ]))
        );
    }
}
