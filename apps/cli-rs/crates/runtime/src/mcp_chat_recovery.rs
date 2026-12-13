use crate::DaemonRuntime;
use crate::loro_session_runner::LoroSessionRunner;
use lody_ports::{
    DataPlaneSyncPort, LoroPendingUserTurn, LoroSessionDocMutation, PortResult, UserId, WorkspaceId,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

pub(super) struct ExistingChatRecoveryParams<'a> {
    pub(super) data_plane: &'a Arc<dyn DataPlaneSyncPort>,
    pub(super) workspace_id: &'a WorkspaceId,
    pub(super) target_sid: &'a str,
    pub(super) user_turn_id: &'a str,
    pub(super) requester_uid: &'a UserId,
    pub(super) prompt: &'a str,
    pub(super) agent_config_id: &'a str,
    pub(super) cli_type: &'a str,
    pub(super) agent_type: &'a str,
    pub(super) mode_id: Option<&'a str>,
    pub(super) model_id: Option<&'a str>,
    pub(super) config_option_values: Option<&'a Value>,
    pub(super) mcp_server_ids: Option<&'a [String]>,
    pub(super) entry_input_config: Option<&'a Value>,
    pub(super) entry_status: Option<&'a str>,
    pub(super) is_remote: bool,
    pub(super) is_roost: bool,
    pub(super) is_latest_user_turn: bool,
    pub(super) meta_latest_matches: bool,
    pub(super) now_ms: i64,
    pub(super) local_runner_opt: Option<&'a Arc<LoroSessionRunner>>,
}

impl DaemonRuntime {
    pub(super) async fn recover_existing_chat_entry(
        &self,
        params: ExistingChatRecoveryParams<'_>,
    ) -> PortResult<()> {
        let update_meta_activation = || -> PortResult<()> {
            let mut meta_patch = BTreeMap::new();
            meta_patch.insert("latestUserMsgId".to_string(), json!(params.user_turn_id));
            meta_patch.insert("lastMessageAt".to_string(), json!(params.now_ms));
            meta_patch.insert("lastActivityAt".to_string(), json!(params.now_ms));
            params.data_plane.update_loro_session_meta_fields(
                params.workspace_id,
                params.target_sid,
                &meta_patch,
            )
        };

        if params.is_remote {
            return match params.entry_status {
                Some("pending_apply") => {
                    match params.data_plane.mutate_loro_session_doc(
                        params.workspace_id,
                        params.target_sid,
                        params.is_roost,
                        &LoroSessionDocMutation::PromotePendingApplyUserTurn {
                            turn_id: params.user_turn_id.to_string(),
                        },
                    ) {
                        Ok(Some(_))
                            if !params.meta_latest_matches && params.is_latest_user_turn =>
                        {
                            update_meta_activation()
                        }
                        Ok(_) => Ok(()),
                        Err(err) => Err(err),
                    }
                }
                Some("pending" | "seen")
                    if !params.meta_latest_matches && params.is_latest_user_turn =>
                {
                    update_meta_activation()
                }
                _ => Ok(()),
            };
        }

        if params.is_roost
            && (params.entry_status == Some("pending_apply")
                || (matches!(params.entry_status, Some("pending" | "seen"))
                    && !params.meta_latest_matches
                    && params.is_latest_user_turn))
            && let Some(runner) = params.local_runner_opt
        {
            let stored_cov = params
                .entry_input_config
                .and_then(|cfg| cfg.get("configOptionValues"))
                .filter(|v| v.is_object())
                .or(params.config_option_values)
                .and_then(Value::as_object)
                .map(|obj| obj.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
                .unwrap_or_default();
            let stored_mode = params
                .entry_input_config
                .and_then(|cfg| cfg.get("modeId"))
                .and_then(Value::as_str)
                .or(params.mode_id)
                .map(ToOwned::to_owned);
            let stored_model = params
                .entry_input_config
                .and_then(|cfg| cfg.get("modelId"))
                .and_then(Value::as_str)
                .or(params.model_id)
                .map(ToOwned::to_owned);
            let stored_mcp = params
                .entry_input_config
                .and_then(|cfg| cfg.get("mcpServerIds"))
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(ToOwned::to_owned)
                        .collect()
                })
                .unwrap_or_else(|| {
                    params
                        .mcp_server_ids
                        .map(<[String]>::to_vec)
                        .unwrap_or_default()
                });
            let recovery_turn = LoroPendingUserTurn {
                turn_id: params.user_turn_id.to_string(),
                user_id: Some(params.requester_uid.0.clone()),
                prompt: params.prompt.to_string(),
                input_blocks: Vec::new(),
                mcp_server_ids: stored_mcp,
                agent_config_id: Some(params.agent_config_id.to_string()),
                cli_type: Some(params.cli_type.to_string()),
                agent_type: Some(params.agent_type.to_string()),
                mode_id: stored_mode,
                model_id: stored_model,
                config_option_values: stored_cov,
                status: params.entry_status.unwrap_or("pending_apply").to_string(),
            };
            runner
                .recover_local_pre_acp_steer(params.workspace_id, params.target_sid, &recovery_turn)
                .await?;
        }
        Ok(())
    }
}
