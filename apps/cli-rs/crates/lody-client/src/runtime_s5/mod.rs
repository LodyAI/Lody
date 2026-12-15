//! Wave `S5-A` runtime JSON-RPC handlers covering all 21 `e2ee*` workflows,
//! collaboration/discovery, settings/schedules, and Code Collab remote file/diff RPCs.

mod collab_discovery;
mod files_collab;
mod settings_schedules;

use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::runtime::LodyClientRuntime;

pub(crate) async fn handle_runtime_call(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    method: &str,
    params: Value,
) -> PortResult<Value> {
    if method.starts_with("e2ee") && lody_mobile_projection::is_s5_supported_method(method) {
        return Box::pin(runtime.e2ee_engine().execute_s5_rpc(method, params)).await;
    }

    match method {
        // Collab & Discovery (10)
        "parentConversationCandidates" => {
            collab_discovery::handle_parent_conversation_candidates(
                runtime,
                effective_workspace,
                params,
            )
            .await
        }
        "mentionCatalog" => {
            collab_discovery::handle_mention_catalog(runtime, effective_workspace, params).await
        }
        "promptShortcuts" => {
            collab_discovery::handle_prompt_shortcuts(runtime, effective_workspace, params).await
        }
        "conversationMarkdown" => {
            collab_discovery::handle_conversation_markdown(runtime, effective_workspace, params)
                .await
        }
        "conversationShareMessages" => {
            collab_discovery::handle_conversation_share_messages(
                runtime,
                effective_workspace,
                params,
            )
            .await
        }
        "sessionSharing" => {
            collab_discovery::handle_session_sharing(runtime, effective_workspace, params).await
        }
        "sessionAutomation" => {
            collab_discovery::handle_session_automation(runtime, effective_workspace, params).await
        }
        "sessionPreview" => {
            collab_discovery::handle_session_preview(runtime, effective_workspace, params).await
        }
        "sessionWorkspacePath" => {
            collab_discovery::handle_session_workspace_path(runtime, effective_workspace, params)
                .await
        }
        "unlinkPullRequest" => {
            collab_discovery::handle_unlink_pull_request(runtime, effective_workspace, params).await
        }
        // Settings, Schedules, Snooze & StatusView (8)
        "schedules" => {
            settings_schedules::handle_schedules(runtime, effective_workspace, params).await
        }
        "scheduleDetail" => {
            settings_schedules::handle_schedule_detail(runtime, effective_workspace, params).await
        }
        "scheduleCommand" => {
            settings_schedules::handle_schedule_command(runtime, effective_workspace, params).await
        }
        "machineSettings" => {
            settings_schedules::handle_machine_settings(runtime, effective_workspace, params).await
        }
        "projectSettings" => {
            settings_schedules::handle_project_settings(runtime, effective_workspace, params).await
        }
        "remoteSettings" => {
            settings_schedules::handle_remote_settings(runtime, effective_workspace, params).await
        }
        "snoozePresets" => {
            let now_ms =
                i64::try_from(runtime.clock_ref().now_epoch_ms().as_u64()).unwrap_or(i64::MAX);
            encode_result(
                "snoozePresets",
                lody_mobile_projection::build_snooze_presets(now_ms),
            )
        }
        "statusViewCommand" => {
            settings_schedules::handle_status_view_command(runtime, effective_workspace, params)
                .await
        }
        // Code Collab Remote RPC (6)
        "listDir" => files_collab::handle_list_dir(runtime, effective_workspace, params).await,
        "readFile" => files_collab::handle_read_file(runtime, effective_workspace, params).await,
        "readFileChunk" => {
            files_collab::handle_read_file_chunk(runtime, effective_workspace, params).await
        }
        "fileDiff" => files_collab::handle_file_diff(runtime, effective_workspace, params).await,
        "workspaceChanges" => {
            files_collab::handle_workspace_changes(runtime, effective_workspace, params).await
        }
        "turnDiff" => files_collab::handle_turn_diff(runtime, effective_workspace, params).await,
        other => Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            format!("unsupported_method: {other}"),
        )),
    }
}

pub(super) fn decode_params<T: DeserializeOwned>(method: &str, params: Value) -> PortResult<T> {
    serde_json::from_value(params).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid_params: {method}: {err}"),
        )
    })
}

pub(super) fn encode_result<T: Serialize>(method: &str, value: T) -> PortResult<Value> {
    serde_json::to_value(value).map_err(|err| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!("serialize runtime {method} result: {err}"),
            err,
        )
    })
}
