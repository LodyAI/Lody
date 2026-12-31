//! Single-session live interaction handler (`nextInteraction` and canonical
//! `interaction/respond`) for authorized local plaintext Desktop Next sessions.

use super::{Host, parse, port, wire};
use crate::router_helpers::next_commands::{
    ReplyInput, lookup_binding, sanitize_interaction_list, valid_interaction_id as valid_id,
    validate_interaction_reply as validate_reply,
};
#[cfg(test)]
use crate::router_helpers::next_commands::{
    MAX_INTERACTION_ID_BYTES as MAX_ID_BYTES, MAX_INTERACTION_LIST_ITEMS as MAX_LIST_ITEMS,
    MAX_INTERACTION_NOTES_BYTES as MAX_NOTES_BYTES,
};
use lody_app_protocol::commands::{
    InteractionAnswer, InteractionRespondOutcome, InteractionRespondParams,
    InteractionRespondResult,
};
use lody_app_protocol::next::{Error, InteractionRow, SessionId};
#[cfg(test)]
use lody_runtime::MAX_PERM_TITLE_BYTES;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    session_id: SessionId,
    #[serde(flatten)]
    op: Op,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
enum Op {
    List {},
    Reply {
        request_id: String,
        tool_call_id: String,
        user_turn_id: String,
        assistant_id: String,
        generation: u64,
        cancelled: bool,
        #[serde(default)]
        selected_option_id: Option<String>,
        #[serde(default)]
        notes: Option<String>,
    },
}

#[cfg(test)]
fn sanitize_list_response(page: Value, expected_session_id: &str) -> Result<Value, Error> {
    sanitize_interaction_list(page, expected_session_id, None)
}

impl super::Connection {
    pub(crate) async fn interaction_respond_canonical(
        &self,
        params: InteractionRespondParams,
    ) -> Result<InteractionRespondResult, Error> {
        let host = self.current_host().ok_or(Error::Closed)?;
        params.validate()?;
        host.check_target(&params.target)?;
        let sid = params.target.session_id;
        if lody_app::local_roost::archived(&host.session(&sid)?) {
            return Err(Error::InvalidRequest);
        }
        let (cancelled, selected_option_id) = match params.answer {
            InteractionAnswer::Select { mut option_ids } => {
                if option_ids.len() != 1 {
                    return Err(Error::Unsupported);
                }
                (false, option_ids.pop())
            }
            InteractionAnswer::Cancel {} | InteractionAnswer::Decline {} => (true, None),
        };
        let runtime = host.server.agent_subsystem.active_runtime().ok_or(Error::Busy)?;
        let entry = match lookup_binding(&host.connection_id, host.scope, &sid.0, &params.request_id, &params.binding_token) {
            Some(found) => found,
            None => {
                let (caller, owner, session, rt) = (host.caller(), host.owner.clone(), sid.clone(), Arc::clone(&runtime));
                let page = tokio::task::spawn_blocking(move || {
                    rt.local_roost_pending_permissions(&caller, &owner.machine, &owner.ws, &session)
                })
                .await
                .map_err(|_| Error::Unconfirmed)?
                .map_err(port)?;
                drop(sanitize_interaction_list(page, &sid.0, Some((&host.connection_id, host.scope)))?);
                lookup_binding(&host.connection_id, host.scope, &sid.0, &params.request_id, &params.binding_token)
                    .ok_or(Error::Stale)?
            }
        };
        let validated = validate_reply(ReplyInput {
            request_id: entry.request_id,
            tool_call_id: entry.tool_call_id,
            user_turn_id: entry.user_turn_id,
            assistant_id: entry.assistant_id,
            generation: entry.generation,
            cancelled,
            selected_option_id,
            notes: params.notes,
        })?;
        let req_id_echo = validated.decision.request_id.clone();
        host.verify().await?;
        host.session(&sid)?;
        if host.server.agent_subsystem.active_runtime().is_none_or(|c| !Arc::ptr_eq(&runtime, &c)) {
            return Err(Error::Busy);
        }
        let accepted = runtime
            .local_roost_reply_permission(
                &host.caller(),
                &host.owner.machine,
                &host.owner.ws,
                &sid,
                validated.user_turn_id,
                validated.assistant_id,
                validated.generation,
                validated.tool_call_id,
                validated.decision,
            )
            .await
            .map_err(port)?;
        host.verify().await?;
        host.session(&sid)?;
        Ok(InteractionRespondResult {
            request_id: req_id_echo,
            outcome: if accepted { InteractionRespondOutcome::Accepted } else { InteractionRespondOutcome::Stale },
        })
    }
}

impl Host {
    async fn list_interactions_sanitized(&self, sid: &SessionId) -> Result<Value, Error> {
        let runtime = self.server.agent_subsystem.active_runtime().ok_or(Error::Busy)?;
        let caller = self.caller();
        let (owner, session, rt) = (self.owner.clone(), sid.clone(), Arc::clone(&runtime));
        let page = tokio::task::spawn_blocking(move || {
            rt.local_roost_pending_permissions(&caller, &owner.machine, &owner.ws, &session)
        })
        .await
        .map_err(|_| Error::Unconfirmed)?
        .map_err(port)?;
        self.verify().await?;
        self.session(sid)?;
        if self.server.agent_subsystem.active_runtime().is_none_or(|c| !Arc::ptr_eq(&runtime, &c)) {
            return Err(Error::Busy);
        }
        sanitize_interaction_list(page, &sid.0, Some((&self.connection_id, self.scope)))
    }

    pub(super) async fn list_interactions_canonical(&self, sid: &SessionId) -> Result<Vec<InteractionRow>, Error> {
        if !valid_id(&sid.0) {
            return Err(Error::InvalidRequest);
        }
        if lody_app::local_roost::archived(&self.session(sid)?) {
            return Ok(Vec::new());
        }
        let sanitized = self.list_interactions_sanitized(sid).await?;
        InteractionRow::list_from_sanitized(&sanitized)
    }

    pub(super) async fn interaction(&self, request: Value) -> Result<Value, Error> {
        let Request { session_id: sid, op } = parse(request)?;
        if !valid_id(&sid.0) || lody_app::local_roost::archived(&self.session(&sid)?) {
            return Err(Error::InvalidRequest);
        }
        match op {
            Op::List {} => wire(self.list_interactions_sanitized(&sid).await?),
            Op::Reply { request_id, tool_call_id, user_turn_id, assistant_id, generation, cancelled, selected_option_id, notes } => {
                let runtime = self.server.agent_subsystem.active_runtime().ok_or(Error::Busy)?;
                let caller = self.caller();
                let validated = validate_reply(ReplyInput {
                    request_id, tool_call_id, user_turn_id, assistant_id, generation, cancelled, selected_option_id, notes,
                })?;
                let req_id_echo = validated.decision.request_id.clone();
                self.verify().await?;
                self.session(&sid)?;
                if self.server.agent_subsystem.active_runtime().is_none_or(|c| !Arc::ptr_eq(&runtime, &c)) {
                    return Err(Error::Busy);
                }
                let accepted = runtime
                    .local_roost_reply_permission(
                        &caller, &self.owner.machine, &self.owner.ws, &sid,
                        validated.user_turn_id, validated.assistant_id, validated.generation,
                        validated.tool_call_id, validated.decision,
                    )
                    .await
                    .map_err(port)?;
                self.verify().await?;
                self.session(&sid)?;
                if !accepted {
                    return Err(Error::Stale);
                }
                wire(json!({ "sessionId": sid.0, "requestId": req_id_echo, "accepted": true }))
            }
        }
    }
}

#[cfg(test)]
#[path = "interaction_tests.rs"]
mod tests;
