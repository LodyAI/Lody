//! Single-session live interaction handler (`Query::Interactions` and canonical
//! `interaction/respond` / `interaction/hold`) for authorized local and plaintext
//! cloud Desktop Next Roost sessions.

#[cfg(test)]
use super::parse;
use super::{Host, port};
use crate::next::source::{HistoryBackend, history_backend_for};
use crate::router_helpers::next_commands::{
    BindingEntry, BindingTarget, lookup_binding, sanitize_cloud_interaction_list,
    sanitize_interaction_list, valid_interaction_id as valid_id,
};
#[cfg(test)]
use crate::router_helpers::next_commands::{
    MAX_INTERACTION_ID_BYTES as MAX_ID_BYTES, MAX_INTERACTION_LIST_ITEMS_TEST as MAX_LIST_ITEMS,
    MAX_INTERACTION_NOTES_BYTES as MAX_NOTES_BYTES, ReplyInput,
    validate_interaction_reply as validate_reply,
};
use lody_app_protocol::commands::{
    InteractionHoldParams, InteractionHoldResult, InteractionRespondParams,
    InteractionRespondResult,
};
use lody_app_protocol::next::{Error, InteractionRow, SessionId, Target};
use lody_mobile_projection::next_interactions::{
    InteractionAction, InteractionActionResult, map_local_hold_result, map_local_respond_result,
    prepare_local_interaction_action, prepare_respond_action,
};
#[cfg(test)]
use lody_runtime::MAX_PERM_TITLE_BYTES;
#[cfg(test)]
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;

#[cfg(test)]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    session_id: SessionId,
    #[serde(flatten)]
    op: Op,
}

#[cfg(test)]
#[allow(dead_code)]
#[derive(Debug, Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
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
    async fn run_interaction_action(
        &self,
        target: Target,
        request_id: String,
        binding_token: String,
        action: InteractionAction,
    ) -> Result<InteractionActionResult, Error> {
        let host = self.require_host()?;
        host.check_target(&target)?;
        let sid = target.session_id;
        let is_cloud = host.is_cloud();
        if is_cloud {
            let (_, meta) = host.view_session_header(&sid)?;
            if history_backend_for(true, &meta)? != HistoryBackend::Roost {
                return Err(Error::Unsupported);
            }
            if lody_app::local_roost::archived(&meta) {
                return Err(Error::InvalidRequest);
            }
            let entry = host
                .resolve_binding(&sid, &request_id, &binding_token, true)
                .await?;
            let BindingTarget::Cloud {
                interaction_id,
                turn_id,
                machine_id,
                ..
            } = entry.target
            else {
                return Err(Error::Stale);
            };
            if target.machine_id.0 != machine_id {
                return Err(Error::Unauthorized);
            }
            host.verify().await?;
            host.session(&sid)?;
            let out = host
                .window
                .next_plaintext_cloud_interaction_action(
                    &host.owner.ws,
                    &sid,
                    &host.owner.user,
                    machine_id,
                    interaction_id,
                    turn_id,
                    entry.request_id,
                    action,
                )
                .await
                .map_err(port)?;
            host.verify().await?;
            host.session(&sid)?;
            return Ok(out);
        }

        if lody_app::local_roost::archived(&host.session(&sid)?) {
            return Err(Error::InvalidRequest);
        }
        let runtime = host
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        let entry = host
            .resolve_binding(&sid, &request_id, &binding_token, false)
            .await?;
        let BindingTarget::Local {
            tool_call_id,
            user_turn_id,
            assistant_id,
            generation,
        } = entry.target
        else {
            return Err(Error::Stale);
        };
        let (req_echo, target_tuple, decision) = prepare_local_interaction_action(
            entry.request_id,
            tool_call_id,
            user_turn_id,
            assistant_id,
            generation,
            action,
        )?;
        let is_reply = decision.is_some();
        host.verify().await?;
        host.session(&sid)?;
        if host
            .server
            .agent_subsystem
            .active_runtime()
            .is_none_or(|c| !Arc::ptr_eq(&runtime, &c))
        {
            return Err(Error::Busy);
        }
        let applied = runtime
            .local_roost_interaction_action(
                &host.caller(),
                &host.owner.machine,
                &host.owner.ws,
                &sid,
                target_tuple,
                decision,
            )
            .await
            .map_err(port)?;
        host.verify().await?;
        host.session(&sid)?;
        Ok(if is_reply {
            map_local_respond_result(req_echo, applied)
        } else {
            map_local_hold_result(req_echo, applied)
        })
    }

    pub(crate) async fn interaction_respond_canonical(
        &self,
        mut params: InteractionRespondParams,
    ) -> Result<InteractionRespondResult, Error> {
        let action = prepare_respond_action(&mut params, self.require_host()?.is_cloud())?;
        match self
            .run_interaction_action(
                params.target,
                params.request_id,
                params.binding_token,
                action,
            )
            .await?
        {
            InteractionActionResult::Respond(res) => Ok(res),
            InteractionActionResult::Hold(_) => Err(Error::Unconfirmed),
        }
    }

    pub(crate) async fn interaction_hold_canonical(
        &self,
        params: InteractionHoldParams,
    ) -> Result<InteractionHoldResult, Error> {
        params.validate()?;
        match self
            .run_interaction_action(
                params.target,
                params.request_id,
                params.binding_token,
                InteractionAction::Hold,
            )
            .await?
        {
            InteractionActionResult::Hold(res) => Ok(res),
            InteractionActionResult::Respond(_) => Err(Error::Unconfirmed),
        }
    }
}

impl Host {
    async fn resolve_binding(
        &self,
        sid: &SessionId,
        request_id: &str,
        binding_token: &str,
        cloud: bool,
    ) -> Result<BindingEntry, Error> {
        if let Some(found) = lookup_binding(
            &self.connection_id,
            self.scope,
            &sid.0,
            request_id,
            binding_token,
        ) {
            return Ok(found);
        }
        drop(self.list_interactions_sanitized_for(sid, cloud).await?);
        lookup_binding(
            &self.connection_id,
            self.scope,
            &sid.0,
            request_id,
            binding_token,
        )
        .ok_or(Error::Stale)
    }

    async fn list_interactions_sanitized_for(
        &self,
        sid: &SessionId,
        cloud: bool,
    ) -> Result<Value, Error> {
        if cloud {
            let page = self
                .window
                .next_plaintext_cloud_list_interactions(&self.owner.ws, sid, &self.owner.user)
                .await
                .map_err(port)?;
            self.verify().await?;
            self.session(sid)?;
            return sanitize_cloud_interaction_list(
                &page.session_id,
                &page.machine_id,
                page.pending,
                (&self.connection_id, self.scope),
            );
        }
        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        let (caller, owner, session, rt) = (
            self.caller(),
            self.owner.clone(),
            sid.clone(),
            Arc::clone(&runtime),
        );
        let page = tokio::task::spawn_blocking(move || {
            rt.local_roost_pending_permissions(&caller, &owner.machine, &owner.ws, &session)
        })
        .await
        .map_err(|_| Error::Unconfirmed)?
        .map_err(port)?;
        self.verify().await?;
        self.session(sid)?;
        if self
            .server
            .agent_subsystem
            .active_runtime()
            .is_none_or(|c| !Arc::ptr_eq(&runtime, &c))
        {
            return Err(Error::Busy);
        }
        sanitize_interaction_list(page, &sid.0, Some((&self.connection_id, self.scope)))
    }

    pub(crate) async fn list_interactions_canonical(
        &self,
        sid: &SessionId,
    ) -> Result<Vec<InteractionRow>, Error> {
        if !valid_id(&sid.0) {
            return Err(Error::InvalidRequest);
        }
        let cloud = self.is_cloud();
        if cloud {
            let (_, meta) = self.view_session_header(sid)?;
            if history_backend_for(true, &meta)? != HistoryBackend::Roost {
                return Err(Error::Unsupported);
            }
            if lody_app::local_roost::archived(&meta) {
                return Ok(Vec::new());
            }
        } else if lody_app::local_roost::archived(&self.session(sid)?) {
            return Ok(Vec::new());
        }
        InteractionRow::list_from_sanitized(
            &self.list_interactions_sanitized_for(sid, cloud).await?,
        )
    }
}

#[cfg(test)]
#[path = "interaction_tests.rs"]
mod tests;
