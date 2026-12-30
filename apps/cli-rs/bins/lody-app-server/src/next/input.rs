//! T1 exposes only text and a targeted stop. The daemon resolves the stored
//! Agent configuration. It never receives an executable from a window.
use super::{Host, port};
use lody_app::{AppResponse, VerifiedPrincipal};
use lody_app_protocol::next::*;
use serde_json::{Value, json};

impl Host {
    pub(super) fn caller(&self) -> VerifiedPrincipal {
        VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(self.owner.user.clone()),
        }
    }

    /// Point query through the same authority and index used by the ordinary
    /// Desktop. No alternate transcript, receipt journal or automatic replay.
    pub(super) async fn turn(&self, sid: &SessionId, id: &str) -> Result<Option<Value>, Error> {
        if id.trim().is_empty() || id.len() > 256 {
            return Err(Error::InvalidRequest);
        }
        self.session(sid)?;
        let response = self
            .window
            .execute(
                "roostReadTurns",
                json!({
                    "workspaceId":self.owner.ws,"sessionId":sid,"turnIds":[id]
                }),
            )
            .await
            .map_err(port)?;
        self.verify().await?;
        self.session(sid)?;
        match response.pointer("/0/state").and_then(Value::as_str) {
            Some("ready") => response
                .pointer("/0/turn")
                .filter(|v| v.get("id").and_then(Value::as_str) == Some(id))
                .cloned()
                .map(Some)
                .ok_or(Error::Unconfirmed),
            Some("missing") => Ok(None),
            _ => Err(Error::Unconfirmed),
        }
    }

    pub(super) async fn lookup(
        &self,
        sid: &SessionId,
        id: &str,
        text: Option<&str>,
    ) -> Result<Receipt, Error> {
        let Some(entry) = self.turn(sid, id).await? else {
            return Ok(Receipt::Unknown);
        };
        if entry.get("role").and_then(Value::as_str) != Some("user")
            || entry.get("userId").and_then(Value::as_str) != Some(self.owner.user.0.as_str())
            || text.is_some_and(|t| {
                entry.pointer("/inputConfig/prompt").and_then(Value::as_str) != Some(t)
            })
        {
            return Err(Error::InvalidRequest);
        }
        // Stored input is evidence of admission only, not an Agent result.
        Ok(Receipt::Accepted)
    }

    pub(super) async fn send(&self, input: Submit) -> Result<Receipt, Error> {
        if !matches!(input.mode, SendMode::Send {}) {
            return Err(Error::Unsupported);
        }
        let target = input.target;
        let meta = self.session(&target.session_id)?;
        if lody_app::local_roost::archived(&meta)
            || input.text.trim().is_empty()
            || uuid::Uuid::parse_str(&input.input_id.0).is_err()
        {
            return Err(Error::InvalidRequest);
        }
        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        let submission = runtime
            .local_roost_submission(&target.workspace_id, &target.session_id)
            .await;
        let prior = self
            .lookup(&target.session_id, &input.input_id.0, Some(&input.text))
            .await?;
        if prior != Receipt::Unknown {
            return Ok(prior);
        }
        let result = submission
            .send(
                &self.caller(),
                &self.owner.machine,
                &TurnId(input.input_id.0),
                &input.text,
            )
            .await
            .map_err(port)?;
        match result {
            AppResponse::SessionAccepted { .. } => Ok(Receipt::Accepted),
            _ => Err(Error::Unconfirmed),
        }
    }

    pub(super) async fn stop(&self, sid: SessionId, turn: TurnId) -> Result<bool, Error> {
        if turn.0.trim().is_empty() {
            return Err(Error::InvalidRequest);
        }
        if lody_app::local_roost::archived(&self.session(&sid)?) {
            return Err(Error::InvalidRequest);
        }
        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        runtime
            .stop_local_roost(
                &self.caller(),
                &self.owner.machine,
                &self.owner.ws,
                &sid,
                &turn,
            )
            .await
            .map_err(port)
    }
}
