//! The window provides text and the observed turn. The daemon resolves the stored
//! Agent configuration. It never receives an executable from a window.
use super::{Host, attachments::Offer, port};
pub(super) use crate::router_helpers::next_commands::{
    compose_input, compose_submit, validate_quotes,
};
use crate::router_helpers::next_commands::{
    derive_session_title, run_config_override_json, validate_submit_extensions,
};
use lody_app::{AppResponse, VerifiedPrincipal};
use lody_app_protocol::next::*;
use lody_client::desktop_workspace::{
    PlaintextCloudCreateSource, PlaintextCloudCreateSubmitInput, PlaintextCloudReceipt,
    PlaintextCloudSubmitMode, cloud_turn_input,
};
use lody_mobile_projection::SendTurnResult;
use lody_ports::data_plane::LocalQueueState;
use serde_json::{Value, json};

impl Host {
    pub(crate) fn caller(&self) -> VerifiedPrincipal {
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

    pub(super) async fn lookup_for_target(
        &self,
        sid: &SessionId,
        expected_machine: Option<&MachineId>,
        id: &str,
        text: Option<&str>,
    ) -> Result<Receipt, Error> {
        if self.is_cloud() {
            let verdict = self
                .window
                .next_plaintext_cloud_receipt(
                    &self.owner.ws,
                    sid,
                    &self.owner.user,
                    expected_machine.map(|m| m.0.as_str()),
                    id,
                )
                .await
                .map_err(port)?;
            return Ok(match verdict {
                PlaintextCloudReceipt::Accepted => Receipt::Accepted,
                PlaintextCloudReceipt::Unknown => Receipt::Unknown,
            });
        }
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
        self.prior_with_run_config(sid, id, text, None).await
    }

    async fn prior_with_run_config(
        &self,
        sid: &SessionId,
        id: &str,
        text: Option<&str>,
        run_config_override: Option<Value>,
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
                let mut expected =
                    super::attachments::expected_config(&dir, &pending, &scope, &input, now)?;
                if let (Some(text), Some(config)) = (original.as_deref(), expected.as_ref())
                    && config["prompt"] != text
                {
                    return Err(Error::InvalidRequest);
                }
                if let (Some(config), Some(ov)) = (expected.as_mut(), run_config_override.as_ref())
                {
                    runtime
                        .apply_local_roost_run_config_override(
                            config,
                            ov,
                            &owner.ws,
                            &owner.machine,
                        )
                        .map_err(port)?;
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
                "agentRoleId",
                "agentRoleRevision",
                "modeId",
                "modelId",
                "configOptionValues",
                "mcpServerIds",
                "memory",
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
        ) || (entry["status"].as_str() == Some("prepared")
            && entry.get("queueRevisionId").is_some_and(Value::is_string))
        {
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
        validate_submit_extensions(input, self.is_cloud())?;
        validate_quotes(&input.quotes)?;
        let target = &input.target;
        if input.create_session.is_none() {
            let meta = self.session(&target.session_id)?;
            if lody_app::local_roost::archived(&meta) {
                return Err(Error::InvalidRequest);
            }
        }
        if (input.text.trim().is_empty() && input.attachments.is_empty() && input.quotes.is_empty())
            || uuid::Uuid::parse_str(&input.input_id.0)
                .ok()
                .is_none_or(|id| id.to_string() != input.input_id.0)
        {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }

    async fn ensure_created_session(
        &self,
        runtime: &std::sync::Arc<lody_runtime::DaemonRuntime>,
        input: &Submit,
    ) -> Result<(), Error> {
        let Some(create) = &input.create_session else {
            return Ok(());
        };
        let CreateSessionSource::Project { project_id } = &create.source else {
            return Err(Error::Unsupported);
        };
        let agent_config_id = input
            .run_config
            .as_ref()
            .and_then(|c| c.agent_config_id.as_deref())
            .ok_or(Error::InvalidRequest)?
            .to_owned();
        let title = derive_session_title(create, &input.text);
        let sid = input.target.session_id.clone();
        let project_id = project_id.0.clone();
        let caller = self.caller();
        let machine = self.owner.machine.clone();
        let ws = self.owner.ws.clone();
        let rt = std::sync::Arc::clone(runtime);
        let cancel = self.cancel.clone();
        tokio::task::spawn_blocking(move || {
            if cancel.is_cancelled() {
                return Err(Error::Closed);
            }
            rt.create_local_roost(
                &caller,
                &machine,
                &ws,
                &title,
                &project_id,
                &agent_config_id,
                &sid,
            )
            .map_err(port)
        })
        .await
        .map_err(|_| Error::Unconfirmed)??;
        loop {
            let (rev, session) = self
                .meta
                .session(&input.target.session_id.0)
                .map_err(port)?;
            if session.is_some() {
                break;
            }
            self.meta.changed(rev).await.map_err(port)?;
        }
        self.verify().await?;
        self.session(&input.target.session_id)?;
        Ok(())
    }

    async fn send_cloud_create(
        &self,
        input: &Submit,
        create: CreateSessionParams,
        composed: (String, String, Option<Value>),
        run_config_override: Option<Value>,
    ) -> Result<Receipt, Error> {
        let (prompt, display_text, text_block) = composed;
        let source = match &create.source {
            CreateSessionSource::Project { project_id } => {
                PlaintextCloudCreateSource::LocalProject {
                    project_id: project_id.0.clone(),
                }
            }
            CreateSessionSource::GithubRepo { repo_full_name } => {
                PlaintextCloudCreateSource::GithubRepo {
                    repo_full_name: repo_full_name.clone(),
                }
            }
            CreateSessionSource::ParentSession { parent_session_id } => {
                PlaintextCloudCreateSource::ParentSession {
                    parent_session_id: parent_session_id.clone(),
                }
            }
            CreateSessionSource::ProjectGroup { .. } => return Err(Error::Unsupported),
        };
        let run_config = input.run_config.as_ref();
        let agent_config_id = run_config
            .and_then(|c| c.agent_config_id.as_deref())
            .ok_or(Error::InvalidRequest)?
            .to_owned();
        let title = derive_session_title(&create, &display_text);
        let mut cfg = serde_json::Map::new();
        cfg.insert("prompt".to_owned(), Value::String(prompt.clone()));
        if let Some(text_block) = text_block {
            cfg.insert("inputBlocks".to_owned(), Value::Array(vec![text_block]));
        }
        if let Some(Value::Object(ov)) = run_config_override {
            for (k, v) in ov {
                cfg.insert(k, v);
            }
        }
        let started = std::time::Instant::now();
        let target = &input.target;
        let outcome = self
            .window
            .next_plaintext_cloud_create_and_submit(
                &self.owner.ws,
                &target.session_id,
                &self.owner.user,
                PlaintextCloudCreateSubmitInput {
                    target_machine_id: target.machine_id.clone(),
                    input_id: input.input_id.0.clone(),
                    source,
                    title,
                    base_branch: create.base_branch,
                    use_worktree: create.use_worktree.unwrap_or(false),
                    agent_config_id,
                    agent_role_id: run_config.and_then(|c| c.agent_role_id.clone()),
                    agent_role_revision: run_config.and_then(|c| c.agent_role_revision),
                    composed_text: prompt,
                    input_config: Value::Object(cfg),
                },
            )
            .await
            .map_err(port)?;
        let receipt = match outcome {
            SendTurnResult::Accepted { .. }
            | SendTurnResult::Uploaded { .. }
            | SendTurnResult::Queued { .. }
            | SendTurnResult::Prepared { .. } => Receipt::Accepted,
            SendTurnResult::Unknown { .. } => Receipt::Unknown,
            SendTurnResult::NotSent { .. } => Receipt::Rejected,
        };
        lody_telemetry::tracing::debug!(
            target: "lody_diagnostics::pipeline",
            stage = "input_submit",
            session_id = %target.session_id.0,
            input_id = %input.input_id.0,
            is_create = true,
            receipt = ?receipt,
            elapsed_ms = started.elapsed().as_millis() as u64,
            "pipeline stage"
        );
        if receipt == Receipt::Accepted {
            let sid = &target.session_id.0;
            drop(
                tokio::time::timeout(std::time::Duration::from_secs(3), async {
                    loop {
                        let Ok((rev, session)) = self.meta.session(sid) else {
                            break;
                        };
                        if session.is_some() {
                            break;
                        }
                        if self.meta.changed(rev).await.is_err() {
                            break;
                        }
                    }
                })
                .await,
            );
        }
        self.verify().await?;
        Ok(receipt)
    }

    pub(super) async fn send(
        &self,
        mut input: Submit,
    ) -> Result<Receipt, (Error, Option<&'static str>)> {
        let plain = |e: Error| (e, None);
        self.validate_input(&input).map_err(plain)?;
        let composed = compose_submit(&input).map_err(plain)?;
        let run_config_override = input
            .run_config
            .as_ref()
            .map(run_config_override_json)
            .transpose()
            .map_err(plain)?;
        if self.is_cloud() {
            if let Some(create) = input.create_session.take() {
                if !input.attachments.is_empty() {
                    return Err((Error::Unsupported, None));
                }
                if !matches!(input.mode, SendMode::Send {}) {
                    return Err((Error::InvalidRequest, None));
                }
                return self
                    .send_cloud_create(&input, create, composed, run_config_override)
                    .await
                    .map_err(plain);
            }
            let target = &input.target;
            let (sid, machine, id) = (&target.session_id, &target.machine_id, &input.input_id);
            let cloud_mode = match &input.mode {
                SendMode::Send {} => PlaintextCloudSubmitMode::Send,
                SendMode::Queue {} => PlaintextCloudSubmitMode::Queue,
                SendMode::Steer { expected_turn_id } => PlaintextCloudSubmitMode::Steer {
                    expected_turn_id: expected_turn_id.0.clone(),
                },
                SendMode::InterruptAndSend { expected_turn_id } => {
                    PlaintextCloudSubmitMode::InterruptAndSend {
                        expected_turn_id: expected_turn_id.0.clone(),
                    }
                }
            };
            let mut attachment_blocks = Vec::new();
            if !input.attachments.is_empty() {
                let prior = self
                    .lookup_for_target(sid, Some(machine), &id.0, None)
                    .await
                    .map_err(plain)?;
                if prior == Receipt::Accepted {
                    self.record_receipt_for_machine(sid, machine, id, prior)
                        .await;
                    return Ok(prior);
                }
                attachment_blocks =
                    match self.materialize_cloud_offer(&input).await.map_err(plain)? {
                        Offer::Known(receipt) => return Ok(receipt),
                        Offer::New { blocks, .. } => blocks,
                    };
            }
            let (prompt, _, text_block) = composed;
            let cfg = cloud_turn_input(&prompt, text_block, attachment_blocks, run_config_override);
            let started = std::time::Instant::now();
            let outcome = self
                .window
                .next_plaintext_cloud_submit(
                    &self.owner.ws,
                    sid,
                    &self.owner.user,
                    Some(&machine.0),
                    &id.0,
                    cloud_mode,
                    &prompt,
                    cfg,
                )
                .await
                .map_err(|e| {
                    let msg = lody_client::desktop_workspace::user_facing_cloud_input_error(&e);
                    (port(e), msg)
                })?;
            self.verify().await.map_err(plain)?;
            let receipt = match outcome {
                SendTurnResult::Accepted { .. }
                | SendTurnResult::Uploaded { .. }
                | SendTurnResult::Queued { .. }
                | SendTurnResult::Prepared { .. } => Receipt::Accepted,
                SendTurnResult::Unknown { .. } => Receipt::Unknown,
                SendTurnResult::NotSent { .. } => Receipt::Rejected,
            };
            lody_telemetry::tracing::debug!(
                target: "lody_diagnostics::pipeline",
                stage = "input_submit",
                session_id = %sid.0,
                input_id = %id.0,
                is_create = false,
                receipt = ?receipt,
                elapsed_ms = started.elapsed().as_millis() as u64,
                "pipeline stage"
            );
            if !input.attachments.is_empty() {
                self.record_receipt_for_machine(sid, machine, id, receipt)
                    .await;
            }
            return Ok(receipt);
        }
        self.send_local(input, composed, run_config_override)
            .await
            .map_err(plain)
    }

    async fn send_local(
        &self,
        input: Submit,
        composed: (String, String, Option<Value>),
        run_config_override: Option<Value>,
    ) -> Result<Receipt, Error> {
        let (prompt, _, text_block) = composed;
        let target = &input.target;
        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        self.ensure_created_session(&runtime, &input).await?;
        let agents = &self.server.agent_subsystem;
        let is_current = || {
            let current = agents.active_runtime();
            current.is_some_and(|current| std::sync::Arc::ptr_eq(&runtime, &current))
        };
        let submission = runtime
            .local_roost_submission(&target.workspace_id, &target.session_id)
            .await;
        let prior = self
            .prior_with_run_config(
                &target.session_id,
                &input.input_id.0,
                Some(&prompt),
                run_config_override.clone(),
            )
            .await?;
        if !is_current() {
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
        if !is_current() {
            return Err(Error::Unconfirmed);
        }
        let submission = match offer {
            Offer::Known(receipt) => return Ok(receipt),
            Offer::New { config, mut blocks } => {
                if let Some(text_block) = text_block {
                    blocks.insert(0, text_block);
                }
                let bound = submission.bind_local_input(config, blocks);
                match run_config_override {
                    Some(ov) => bound.with_run_config_override(ov),
                    None => bound,
                }
            }
        };
        let tid = TurnId(input.input_id.0.clone());
        let landed = match input.mode {
            SendMode::Send {} => match submission
                .send(&caller, machine, &tid, &prompt)
                .await
                .map_err(port)?
            {
                AppResponse::SessionAccepted { .. } => true,
                _ => return Err(Error::Unconfirmed),
            },
            SendMode::Steer { expected_turn_id } => submission
                .steer(&caller, machine, tid, prompt, expected_turn_id)
                .await
                .map_err(port)?,
            SendMode::Queue {} => submission
                .enqueue(&caller, machine, tid, prompt, None)
                .await
                .map_err(port)?,
            SendMode::InterruptAndSend { expected_turn_id } => submission
                .enqueue(&caller, machine, tid, prompt, Some(expected_turn_id))
                .await
                .map_err(port)?,
        };
        let receipt = if landed {
            Receipt::Accepted
        } else {
            Receipt::Rejected
        };
        self.verify().await?;
        self.session(&target.session_id)?;
        self.record_receipt(sid, id, receipt).await;
        self.verify().await?;
        Ok(receipt)
    }

    pub(super) async fn stop_for_target(
        &self,
        sid: SessionId,
        expected_machine: Option<MachineId>,
        turn: TurnId,
    ) -> Result<bool, Error> {
        if turn.0.trim().is_empty() || turn.0.len() > 256 {
            return Err(Error::InvalidRequest);
        }
        if lody_app::local_roost::archived(&self.session(&sid)?) {
            return Err(Error::InvalidRequest);
        }
        if self.is_cloud() {
            return self
                .window
                .next_plaintext_cloud_stop(
                    &self.owner.ws,
                    &sid,
                    &self.owner.user,
                    expected_machine.as_ref().map(|m| m.0.as_str()),
                    &turn.0,
                )
                .await
                .map_err(port);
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
    use crate::router_helpers::next_commands::{
        MAX_QUOTE_ID_BYTES, MAX_QUOTE_TEXT_BYTES, MAX_QUOTES,
    };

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

    #[test]
    fn compose_submit_keeps_display_text_clean_for_genui_notes() -> Result<(), Error> {
        let augmented = "Book Tuesday 10:00\n\n---\nLody interactive UI state (user-adjusted, host-generated):\n- `m1/genui@0`: {\"slot\":\"Tue 10:00\"}";
        let mut submit = Submit {
            target: Target {
                workspace_id: WorkspaceId("ws-1".into()),
                session_id: SessionId("s-1".into()),
                machine_id: MachineId("m-1".into()),
            },
            input_id: InputId("11111111-1111-4111-8111-111111111111".into()),
            text: "Book Tuesday 10:00".into(),
            prompt: Some(augmented.into()),
            attachments: Vec::new(),
            quotes: Vec::new(),
            run_config: None,
            create_session: None,
            mode: SendMode::Send {},
        };
        let (prompt, display_text, text_block) = compose_submit(&submit)?;
        assert_eq!(prompt, augmented);
        assert_eq!(display_text, "Book Tuesday 10:00");
        assert!(text_block.is_some());
        let cfg = cloud_turn_input(&prompt, text_block, Vec::new(), None);
        assert_eq!(cfg["prompt"], json!(augmented));
        assert_eq!(
            cfg["inputBlocks"],
            json!([{ "type": "text", "text": "Book Tuesday 10:00" }])
        );

        submit.prompt = Some("Book Tuesday 10:00".into());
        let (plain_prompt, _, plain_block) = compose_submit(&submit)?;
        assert_eq!(plain_prompt, "Book Tuesday 10:00");
        assert!(plain_block.is_none());
        Ok(())
    }
}
