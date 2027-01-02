#![forbid(unsafe_code)]

use crate::session::policy::allows_stale_acp_pre_event_retry;
use crate::types::{FrozenTurnInvocation, Generation, MAX_CHILD_DELEGATION_DEPTH, WarmAgentHandle};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

/// Pending user approval or AskUserQuestion prompt.
///
/// Invariant (`specs/permission-requests.md`): waiting for a person never times
/// out and never auto-resolves; pending requests close only on user reply,
/// explicit stop/cancellation, agent withdrawal, or turn completion.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingPermissionRequest {
    pub request_id: String,
    pub tool_call_id: String,
    pub requested_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum BufferedTurnOutput {
    TextChunk {
        text: String,
    },
    ThoughtChunk {
        text: String,
    },
    ToolStatus {
        tool_call_id: String,
        title: String,
        status: String,
    },
    ToolCallDetail {
        tool_call_id: String,
        title: Option<String>,
        status: String,
        kind: Option<String>,
        raw_input: Option<Value>,
        raw_output: Option<Value>,
        content: Option<Value>,
        #[serde(default)]
        meta: Option<Value>,
        #[serde(default)]
        locations: Vec<Value>,
        #[serde(default)]
        tool_name: Option<String>,
    },
    PlanUpdate {
        entries: Vec<Value>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum SteerFlightState {
    None,
    WaitingVerdict { replacement: FrozenTurnInvocation },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunningTurnState {
    pub invocation: FrozenTurnInvocation,
    pub agent: WarmAgentHandle,
    pub generation: Generation,
    pub started_at_ms: u64,
    pub last_output_at_ms: u64,
    pub current_action: Option<String>,
    pub user_turn_durable: bool,
    pub prompt_started: bool,
    pub produced_visible_output: bool,
    pub any_events_observed: bool,
    #[serde(default)]
    pub single_submission_only: bool,
    pub cancelling: bool,
    pub stale_acp_retries_used: u8,
    pub pending_permissions: BTreeMap<String, PendingPermissionRequest>,
    pub buffered_outputs: Vec<BufferedTurnOutput>,
    pub steer_flight: SteerFlightState,
}

impl RunningTurnState {
    pub fn new(
        invocation: FrozenTurnInvocation,
        agent: WarmAgentHandle,
        generation: Generation,
        started_at_ms: u64,
        user_turn_durable: bool,
        stale_acp_retries_used: u8,
    ) -> Self {
        Self {
            invocation,
            agent,
            generation,
            started_at_ms,
            last_output_at_ms: started_at_ms,
            current_action: Some("running".to_string()),
            user_turn_durable,
            prompt_started: true,
            produced_visible_output: false,
            any_events_observed: false,
            single_submission_only: false,
            cancelling: false,
            stale_acp_retries_used,
            pending_permissions: BTreeMap::new(),
            buffered_outputs: Vec::new(),
            steer_flight: SteerFlightState::None,
        }
    }

    pub fn can_retry_stale_acp_before_events(&self, workspace_encrypted: bool) -> bool {
        if self.single_submission_only {
            return false;
        }
        let events_observed = self.any_events_observed
            || self.produced_visible_output
            || !self.pending_permissions.is_empty()
            || !self.buffered_outputs.is_empty();
        allows_stale_acp_pre_event_retry(
            self.invocation.source,
            workspace_encrypted,
            self.invocation.from_inbox,
            events_observed,
            self.stale_acp_retries_used,
            self.cancelling,
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChildRejectReason {
    MaxDepthExceeded,
    DuplicateChildId,
    CollaborationStopped,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChildDelegationState {
    pub session_depth: u8,
    pub admitted_child_ids: BTreeSet<String>,
}

impl ChildDelegationState {
    pub fn with_depth(session_depth: u8) -> Self {
        Self {
            session_depth,
            admitted_child_ids: BTreeSet::new(),
        }
    }

    pub fn try_admit_child(&mut self, child_session_id: &str) -> Result<u8, ChildRejectReason> {
        if self.session_depth >= MAX_CHILD_DELEGATION_DEPTH {
            return Err(ChildRejectReason::MaxDepthExceeded);
        }
        if !self.admitted_child_ids.insert(child_session_id.to_string()) {
            return Err(ChildRejectReason::DuplicateChildId);
        }
        Ok(self.session_depth + 1)
    }
}
