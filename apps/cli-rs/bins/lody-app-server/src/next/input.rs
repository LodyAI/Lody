//! The window provides text and the observed turn. The daemon resolves the stored
//! Agent configuration. It never receives an executable from a window.
use super::{Host, attachments::Offer, port};
use lody_app::{AppResponse, VerifiedPrincipal};
use lody_app_protocol::next::*;
use lody_ports::data_plane::LocalQueueState;
use serde_json::{Value, json};

impl Host {
    pub(super) fn caller(&self) -> VerifiedPrincipal {
        VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(self.owner.user.clone()),
        }
    }

    /// Point query through the same authority and index used by the ordinary
    /// Desktop. Delivery tracking never substitutes for the authoritative lookup.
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
        Ok(self.prior(sid, id, text).await?.unwrap_or(Receipt::Unknown))
    }

    /// A missing reply, a withdrawn draft and an unresolved steer can all
    /// appear unknown to the window. Only a genuinely absent input can be new.
    pub(super) async fn prior(
        &self,
        sid: &SessionId,
        id: &str,
        text: Option<&str>,
    ) -> Result<Option<Receipt>, Error> {
        if id.trim().is_empty() || id.len() > 256 {
            return Err(Error::InvalidRequest);
        }
        let meta = self.session(sid)?;
        let mut state = LocalQueueState::Missing;
        let mut expected = None;
        if !lody_app::local_roost::archived(&meta) {
            let runtime = self
                .server
                .agent_subsystem
                .active_runtime()
                .ok_or(Error::Busy)?;
            let owner = self.owner.clone();
            let caller = self.caller();
            let session = sid.clone();
            let input = id.to_string();
            let original = text.map(str::to_owned);
            let dir = self.server.data_dir.clone();
            let scope = self.pending_scope(sid)?;
            let now = self.server.ports.clock.now_epoch_ms().as_u64();
            (state, expected) = tokio::task::spawn_blocking(move || {
                let expected = super::attachments::expected_config(&dir, &scope, &input, now)?;
                if let (Some(text), Some(config)) = (original.as_deref(), expected.as_ref())
                    && config["prompt"] != text
                {
                    return Err(Error::InvalidRequest);
                }
                let prompt = original.map(|text| json!({"prompt":text}));
                let state = runtime
                    .local_roost_input_state(
                        &caller,
                        &owner.machine,
                        &owner.ws,
                        &session,
                        &input,
                        expected.as_ref().or(prompt.as_ref()),
                    )
                    .map_err(port)?;
                Ok((state, expected))
            })
            .await
            .map_err(|_| Error::Unconfirmed)??;
            self.verify().await?;
            self.session(sid)?;
            if state == LocalQueueState::Queued {
                return Ok(Some(Receipt::Accepted));
            }
        }
        let Some(entry) = self.turn(sid, id).await? else {
            return Ok((state == LocalQueueState::Receipt).then_some(Receipt::Unknown));
        };
        if entry.get("role").and_then(Value::as_str) != Some("user")
            || entry.get("userId").and_then(Value::as_str) != Some(self.owner.user.0.as_str())
            || text.is_some_and(|t| {
                entry.pointer("/inputConfig/prompt").and_then(Value::as_str) != Some(t)
            })
        {
            return Err(Error::InvalidRequest);
        }
        if let Some(config) = expected {
            let actual = &entry["inputConfig"];
            for field in [
                "prompt",
                "cliType",
                "agentType",
                "agentConfigId",
                "modeId",
                "modelId",
                "configOptionValues",
                "inputBlocks",
            ] {
                if config.get(field) != actual.get(field) {
                    return Err(Error::Unconfirmed);
                }
            }
        }
        if matches!(
            entry["status"].as_str(),
            Some("delivery_unknown" | "pending_apply")
        ) {
            return Ok(Some(Receipt::Unknown));
        }
        Ok(Some(Receipt::Accepted))
    }

    pub(super) fn validate_input(&self, input: &Submit) -> Result<(), Error> {
        if let SendMode::Steer { expected_turn_id }
        | SendMode::InterruptAndSend { expected_turn_id } = &input.mode
            && (expected_turn_id.0.trim().is_empty()
                || expected_turn_id.0.len() > 256
                || expected_turn_id.0 == input.input_id.0)
        {
            return Err(Error::InvalidRequest);
        }
        let target = &input.target;
        let meta = self.session(&target.session_id)?;
        if lody_app::local_roost::archived(&meta)
            || (input.text.trim().is_empty() && input.attachments.is_empty())
            || uuid::Uuid::parse_str(&input.input_id.0)
                .ok()
                .is_none_or(|id| id.to_string() != input.input_id.0)
        {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }

    pub(super) async fn send(&self, input: Submit) -> Result<Receipt, Error> {
        self.validate_input(&input)?;
        let target = &input.target;
        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        let submission = runtime
            .local_roost_submission(&target.workspace_id, &target.session_id)
            .await;
        let prior = self
            .prior(&target.session_id, &input.input_id.0, Some(&input.text))
            .await?;
        if self
            .server
            .agent_subsystem
            .active_runtime()
            .is_none_or(|current| !std::sync::Arc::ptr_eq(&runtime, &current))
        {
            return Err(Error::Busy);
        }
        let caller = self.caller();
        let machine = &self.owner.machine;
        // Only the daemon can prove acceptance. A local frozen ID alone cannot
        // prove payload equality, nor that an interrupted offer did not land.
        let sid = &target.session_id;
        let id = &input.input_id;
        let offer = self.frozen_offer(&runtime, &input, prior).await?;
        self.verify().await?;
        self.session(sid)?;
        if self
            .server
            .agent_subsystem
            .active_runtime()
            .is_none_or(|current| !std::sync::Arc::ptr_eq(&runtime, &current))
        {
            return Err(Error::Unconfirmed);
        }
        let submission = match offer {
            Offer::Known(receipt) => return Ok(receipt),
            Offer::New { config, blocks } => submission.bind_local_input(config, blocks),
        };
        let tid = TurnId(input.input_id.0.clone());
        match input.mode {
            SendMode::Send {} => match submission
                .send(&caller, machine, &tid, &input.text)
                .await
                .map_err(port)?
            {
                AppResponse::SessionAccepted { .. } => {}
                _ => return Err(Error::Unconfirmed),
            },
            SendMode::Steer { expected_turn_id } => {
                if !submission
                    .steer(&caller, machine, tid, input.text, expected_turn_id)
                    .await
                    .map_err(port)?
                {
                    self.verify().await?;
                    self.session(sid)?;
                    self.record_receipt(sid, id, Receipt::Rejected).await;
                    return Ok(Receipt::Rejected);
                }
            }
            SendMode::Queue {} | SendMode::InterruptAndSend { .. } => {
                let expected = if let SendMode::InterruptAndSend { expected_turn_id } = input.mode {
                    Some(expected_turn_id)
                } else {
                    None
                };
                if !submission
                    .enqueue(&caller, machine, tid, input.text, expected)
                    .await
                    .map_err(port)?
                {
                    self.verify().await?;
                    self.session(sid)?;
                    self.record_receipt(sid, id, Receipt::Rejected).await;
                    return Ok(Receipt::Rejected);
                }
            }
        }
        self.verify().await?;
        self.session(&target.session_id)?;
        self.record_receipt(sid, id, Receipt::Accepted).await;
        self.verify().await?;
        Ok(Receipt::Accepted)
    }

    pub(super) async fn stop(&self, sid: SessionId, turn: TurnId) -> Result<bool, Error> {
        if turn.0.trim().is_empty() || turn.0.len() > 256 {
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
