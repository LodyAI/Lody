//! The window provides text and the observed turn. The daemon resolves the stored
//! Agent configuration. It never receives an executable from a window.
use super::{Host, attachments::Offer, port};
use lody_app::{AppResponse, VerifiedPrincipal};
use lody_app_protocol::next::*;
use lody_client::{MessageQuoteInput, append_message_quotes};
use lody_ports::data_plane::LocalQueueState;
use serde_json::{Map, Value, json};
use std::collections::HashSet;

const MAX_QUOTES: usize = 8;
const MAX_QUOTE_ID_BYTES: usize = 256;
const MAX_QUOTE_TEXT_BYTES: usize = 8192;

pub(super) struct ComposedInput {
    pub(super) prompt: String,
    pub(super) text_block: Option<Value>,
}

/// Validates user-supplied quote snapshots. Quotes never grant permissions or
/// substitute for authoritative history lookups.
pub(super) fn validate_quotes(quotes: &[Quote]) -> Result<(), Error> {
    if quotes.len() > MAX_QUOTES {
        return Err(Error::InvalidRequest);
    }
    let mut seen = HashSet::with_capacity(quotes.len());
    let mut total_bytes = 0usize;
    for quote in quotes {
        if quote.id.is_empty()
            || quote.id.trim() != quote.id
            || quote.id.len() > MAX_QUOTE_ID_BYTES
            || quote.id.chars().any(char::is_control)
            || !seen.insert(quote.id.as_str())
        {
            return Err(Error::InvalidRequest);
        }
        if quote.text.trim().is_empty() {
            return Err(Error::InvalidRequest);
        }
        total_bytes = total_bytes
            .checked_add(quote.text.len())
            .ok_or(Error::InvalidRequest)?;
        if total_bytes > MAX_QUOTE_TEXT_BYTES {
            return Err(Error::InvalidRequest);
        }
    }
    Ok(())
}

/// Composes the authoritative prompt and canonical text block (using existing
/// `spans` key matching `turns_helpers.rs` and `loro_prompt_references.rs`).
/// When `quotes` is empty, preserves existing behavior byte-for-byte.
pub(super) fn compose_input(text: &str, quotes: &[Quote]) -> Result<ComposedInput, Error> {
    if quotes.is_empty() {
        let text_block = (!text.trim().is_empty()).then(|| json!({"type":"text","text":text}));
        return Ok(ComposedInput {
            prompt: text.to_owned(),
            text_block,
        });
    }
    validate_quotes(quotes)?;
    let quote_inputs: Vec<MessageQuoteInput> = quotes
        .iter()
        .map(|q| MessageQuoteInput {
            id: q.id.clone(),
            text: q.text.clone(),
            comment: None,
        })
        .collect();
    let (prompt, spans) = append_message_quotes(text.trim(), Vec::new(), &quote_inputs);
    let mut block = Map::new();
    block.insert("type".to_owned(), json!("text"));
    block.insert("text".to_owned(), json!(prompt));
    if !spans.is_empty() {
        block.insert(
            "spans".to_owned(),
            serde_json::to_value(&spans).map_err(|_| Error::Unconfirmed)?,
        );
    }
    Ok(ComposedInput {
        prompt,
        text_block: Some(Value::Object(block)),
    })
}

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
            let pending = std::sync::Arc::clone(&self.server.next_pending);
            let scope = self.pending_scope(sid)?;
            let now = self.server.ports.clock.now_epoch_ms().as_u64();
            (state, expected) = tokio::task::spawn_blocking(move || {
                let expected =
                    super::attachments::expected_config(&dir, &pending, &scope, &input, now)?;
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
        validate_quotes(&input.quotes)?;
        let target = &input.target;
        let meta = self.session(&target.session_id)?;
        if lody_app::local_roost::archived(&meta)
            || (input.text.trim().is_empty()
                && input.attachments.is_empty()
                && input.quotes.is_empty())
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
        let composed = compose_input(&input.text, &input.quotes)?;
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
            .prior(
                &target.session_id,
                &input.input_id.0,
                Some(&composed.prompt),
            )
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
            Offer::New { config, mut blocks } => {
                if !input.quotes.is_empty()
                    && let Some(text_block) = composed.text_block.clone()
                {
                    blocks.insert(0, text_block);
                }
                submission.bind_local_input(config, blocks)
            }
        };
        let tid = TurnId(input.input_id.0.clone());
        match input.mode {
            SendMode::Send {} => match submission
                .send(&caller, machine, &tid, &composed.prompt)
                .await
                .map_err(port)?
            {
                AppResponse::SessionAccepted { .. } => {}
                _ => return Err(Error::Unconfirmed),
            },
            SendMode::Steer { expected_turn_id } => {
                if !submission
                    .steer(&caller, machine, tid, composed.prompt, expected_turn_id)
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
                    .enqueue(&caller, machine, tid, composed.prompt, expected)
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

#[cfg(test)]
mod tests {
    use super::*;

    fn quote(id: &str, text: &str) -> Quote {
        Quote {
            id: id.to_owned(),
            text: text.to_owned(),
        }
    }

    #[test]
    fn validate_quotes_enforces_count_id_duplication_and_utf8_bounds() {
        assert!(validate_quotes(&[]).is_ok());
        let ok: Vec<Quote> = (0..MAX_QUOTES)
            .map(|i| quote(&format!("m-{i}"), "quoted"))
            .collect();
        assert!(validate_quotes(&ok).is_ok());

        let mut too_many = ok.clone();
        too_many.push(quote("m-extra", "x"));
        assert_eq!(validate_quotes(&too_many), Err(Error::InvalidRequest));

        assert_eq!(
            validate_quotes(&[quote("m-1", "a"), quote("m-1", "b")]),
            Err(Error::InvalidRequest)
        );
        assert_eq!(
            validate_quotes(&[quote("", "a")]),
            Err(Error::InvalidRequest)
        );
        assert_eq!(
            validate_quotes(&[quote(" m-1 ", "a")]),
            Err(Error::InvalidRequest)
        );
        assert_eq!(
            validate_quotes(&[quote(&"x".repeat(MAX_QUOTE_ID_BYTES + 1), "a")]),
            Err(Error::InvalidRequest)
        );
        assert_eq!(
            validate_quotes(&[quote("m-1", "   ")]),
            Err(Error::InvalidRequest)
        );
        assert!(validate_quotes(&[quote("m-1", &"a".repeat(MAX_QUOTE_TEXT_BYTES))]).is_ok());
        assert_eq!(
            validate_quotes(&[quote("m-1", &"a".repeat(MAX_QUOTE_TEXT_BYTES + 1))]),
            Err(Error::InvalidRequest)
        );
    }

    #[test]
    fn compose_input_preserves_plain_text_and_builds_quote_spans() -> Result<(), Error> {
        let plain = compose_input("hello", &[])?;
        assert_eq!(plain.prompt, "hello");
        assert_eq!(
            plain.text_block,
            Some(json!({"type": "text", "text": "hello"}))
        );

        let quoted = compose_input("Check:", &[quote("m-42", "line 1\nline 2")])?;
        assert!(quoted.prompt.starts_with("Check:\n\n"));
        assert!(quoted.prompt.contains("> line 1\n> line 2"));
        let block = quoted.text_block.expect("text block");
        assert_eq!(block["type"], json!("text"));
        assert_eq!(block["text"], json!(quoted.prompt));
        let spans = block["spans"].as_array().expect("spans array");
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0]["kind"], json!("message_quote"));
        assert_eq!(spans[0]["target"], json!("m-42"));

        let quote_only = compose_input("   ", &[quote("m-7", "only quote")])?;
        assert!(!quote_only.prompt.trim().is_empty());
        assert!(quote_only.text_block.is_some());
        Ok(())
    }
}
