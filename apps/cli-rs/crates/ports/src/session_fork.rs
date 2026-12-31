//! `session/fork` Machine RPC contract, mirroring `SessionForkSpecSchema` and
//! `SessionForkResponseSchema` in `packages/shared/src/message-schemas.ts`.

use crate::error::PortResult;
use crate::identity::{VerifiedPrincipal, WorkspaceId};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Where the forked Session works.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum SessionForkTargetContext {
    /// Reuses the source working directory (child Tab / Side Chat placement).
    Shared,
    /// Creates an independent root Session for a non-worktree source.
    NewSession,
    /// Creates an independent Git worktree on a new branch for the target.
    NewWorktree { acknowledge_dirty_source: bool },
}

/// Validated `session/fork` request parameters.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionForkSpec {
    pub source_session_id: String,
    /// The completed assistant turn the fork ends at.
    pub source_turn_id: String,
    pub target_session_id: String,
    pub requested_by_user_id: String,
    pub target_context: Option<SessionForkTargetContext>,
    /// Only `side-panel` is accepted; absent means a child Tab.
    pub side_panel_placement: bool,
}

impl SessionForkSpec {
    /// Parses the strict TS schema: unknown keys, blank ids and a worktree fork with a
    /// placement are rejected.
    pub fn parse(params: &Value) -> Result<Self, String> {
        let obj = params
            .as_object()
            .ok_or_else(|| "params must be an object".to_string())?;
        const KEYS: [&str; 6] = [
            "sourceSessionId",
            "sourceTurnId",
            "targetSessionId",
            "requestedByUserId",
            "targetContext",
            "targetPlacement",
        ];
        if let Some(unknown) = obj.keys().find(|k| !KEYS.contains(&k.as_str())) {
            return Err(format!("unknown field '{unknown}'"));
        }
        let required = |key: &str| -> Result<String, String> {
            obj.get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .ok_or_else(|| format!("missing params.{key}"))
        };
        let target_context = match obj.get("targetContext") {
            None => None,
            Some(ctx) => {
                let ctx = ctx
                    .as_object()
                    .ok_or_else(|| "targetContext must be an object".to_string())?;
                match ctx.get("kind").and_then(Value::as_str) {
                    Some("shared") if ctx.len() == 1 => Some(SessionForkTargetContext::Shared),
                    Some("new-session") if ctx.len() == 1 => {
                        Some(SessionForkTargetContext::NewSession)
                    }
                    Some("new-worktree") => {
                        if ctx
                            .keys()
                            .any(|k| k != "kind" && k != "acknowledgeDirtySource")
                        {
                            return Err("unknown targetContext field".to_string());
                        }
                        let acknowledge_dirty_source = match ctx.get("acknowledgeDirtySource") {
                            None => false,
                            Some(Value::Bool(true)) => true,
                            Some(_) => {
                                return Err("acknowledgeDirtySource must be true".to_string());
                            }
                        };
                        Some(SessionForkTargetContext::NewWorktree {
                            acknowledge_dirty_source,
                        })
                    }
                    _ => return Err("invalid targetContext".to_string()),
                }
            }
        };
        let side_panel_placement = match obj.get("targetPlacement") {
            None => false,
            Some(Value::String(s)) if s == "side-panel" => true,
            Some(_) => return Err("invalid targetPlacement".to_string()),
        };
        if side_panel_placement
            && matches!(
                target_context,
                Some(
                    SessionForkTargetContext::NewWorktree { .. }
                        | SessionForkTargetContext::NewSession
                )
            )
        {
            return Err(
                "A standalone or new-worktree fork cannot use child-session placement.".to_string(),
            );
        }
        Ok(Self {
            source_session_id: required("sourceSessionId")?,
            source_turn_id: required("sourceTurnId")?,
            target_session_id: required("targetSessionId")?,
            requested_by_user_id: required("requestedByUserId")?,
            target_context,
            side_panel_placement,
        })
    }

    pub fn is_new_worktree(&self) -> bool {
        matches!(
            self.target_context,
            Some(SessionForkTargetContext::NewWorktree { .. })
        )
    }

    pub fn is_new_session(&self) -> bool {
        matches!(
            self.target_context,
            Some(SessionForkTargetContext::NewSession)
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SessionForkErrorCode {
    SourceSessionNotFound,
    SourceSessionArchived,
    SourceSessionBusy,
    SourceTurnNotForkable,
    SourceProjectNotWorktreeCapable,
    SourceWorktreeDirty,
    SourceHeadUnavailable,
    ForkUnavailable,
    TargetSessionConflict,
    MachineAccessDenied,
    AcpForkFailed,
    WorktreeCreateFailed,
    WorktreeSetupFailed,
    HistoryCloneFailed,
    TargetWriteFailed,
    InternalError,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SessionForkWarningCode {
    AttachmentUnavailable,
    HistoricalTurnDiffUnavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SessionForkDisposition {
    Accepted,
    ConfirmationRequired,
    Completed,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionForkWarning {
    pub code: SessionForkWarningCode,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionForkError {
    pub code: SessionForkErrorCode,
    pub message: String,
}

/// `session/fork_response` wire envelope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionForkResponse {
    #[serde(rename = "type")]
    pub kind: String,
    pub source_session_id: String,
    pub target_session_id: String,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disposition: Option<SessionForkDisposition>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub partial: bool,
    pub warnings: Vec<SessionForkWarning>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<SessionForkError>,
}

pub const SESSION_FORK_RESPONSE_TYPE: &str = "session/fork_response";

impl SessionForkResponse {
    /// Canonical failure envelope, like TS `sessionForkFailure`.
    pub fn failure(
        source_session_id: &str,
        target_session_id: &str,
        code: SessionForkErrorCode,
        message: impl Into<String>,
    ) -> Self {
        Self {
            kind: SESSION_FORK_RESPONSE_TYPE.to_string(),
            source_session_id: source_session_id.to_string(),
            target_session_id: target_session_id.to_string(),
            success: false,
            disposition: None,
            operation_id: None,
            reason: None,
            partial: false,
            warnings: Vec::new(),
            error: Some(SessionForkError {
                code,
                message: message.into(),
            }),
        }
    }

    pub fn completed(
        source_session_id: &str,
        target_session_id: &str,
        warnings: Vec<SessionForkWarning>,
    ) -> Self {
        Self {
            kind: SESSION_FORK_RESPONSE_TYPE.to_string(),
            source_session_id: source_session_id.to_string(),
            target_session_id: target_session_id.to_string(),
            success: true,
            disposition: Some(SessionForkDisposition::Completed),
            operation_id: Some(format!("session-fork:{target_session_id}")),
            reason: None,
            partial: !warnings.is_empty(),
            warnings,
            error: None,
        }
    }
}

/// Forks a completed Session owned by this machine into a new target Session.
pub trait SessionForkPort: Send + Sync {
    fn fork_session(
        &self,
        caller: &VerifiedPrincipal,
        workspace_id: &WorkspaceId,
        spec: &SessionForkSpec,
    ) -> PortResult<SessionForkResponse>;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn worktree_fork_rejects_child_placement_and_unknown_fields() {
        let base = json!({
            "sourceSessionId": "s",
            "sourceTurnId": "t",
            "targetSessionId": "x",
            "requestedByUserId": "u",
        });
        let mut worktree_with_placement = base.clone();
        worktree_with_placement["targetContext"] = json!({ "kind": "new-worktree" });
        worktree_with_placement["targetPlacement"] = json!("side-panel");
        assert!(SessionForkSpec::parse(&worktree_with_placement).is_err());

        let mut standalone = base.clone();
        standalone["targetContext"] = json!({ "kind": "new-session" });
        let parsed_standalone = SessionForkSpec::parse(&standalone).expect("new-session");
        assert!(parsed_standalone.is_new_session());
        assert!(!parsed_standalone.is_new_worktree());

        let mut standalone_with_placement = standalone.clone();
        standalone_with_placement["targetPlacement"] = json!("side-panel");
        assert!(SessionForkSpec::parse(&standalone_with_placement).is_err());

        let mut unknown = base.clone();
        unknown["extra"] = json!(1);
        assert!(SessionForkSpec::parse(&unknown).is_err());

        let failure = SessionForkResponse::failure(
            "s",
            "x",
            SessionForkErrorCode::SourceTurnNotForkable,
            "no",
        );
        let wire = serde_json::to_value(&failure).expect("serialize");
        assert_eq!(wire["type"], "session/fork_response");
        assert_eq!(wire["error"]["code"], "SOURCE_TURN_NOT_FORKABLE");
        assert_eq!(wire["partial"], false);
        assert!(wire.get("disposition").is_none());
    }
}
