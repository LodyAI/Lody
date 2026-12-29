#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};

/// Pure classification of an ACP update used to determine whether a turn
/// produced any user-visible output (aligned with TS `isVisibleACPUpdate`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum AcpOutputObservation {
    MessageText { text: String },
    MessageNonText,
    ThoughtText { text: String },
    ToolCall { tool_call_id: String },
    PlanMarkdown { content: String },
    PlanEntries { count: usize },
    SubagentOutput { child: Box<AcpOutputObservation> },
    Other,
}

pub(super) fn is_visible_text(text: &str) -> bool {
    !text.trim().is_empty()
}

/// Returns `true` when an ACP update materializes user-visible output in session
/// history, preventing false `Silent` classification on tool-only, rich-block,
/// or trimmed-non-empty turns while treating whitespace-only output as invisible.
pub fn is_visible_acp_update(update: &AcpOutputObservation) -> bool {
    match update {
        AcpOutputObservation::MessageText { text } | AcpOutputObservation::ThoughtText { text } => {
            is_visible_text(text)
        }
        AcpOutputObservation::MessageNonText => true,
        AcpOutputObservation::ToolCall { tool_call_id } => !tool_call_id.is_empty(),
        AcpOutputObservation::PlanMarkdown { content } => !content.trim().is_empty(),
        AcpOutputObservation::PlanEntries { count } => *count > 0,
        AcpOutputObservation::SubagentOutput { child } => {
            if matches!(child.as_ref(), AcpOutputObservation::MessageNonText) {
                return false;
            }
            is_visible_acp_update(child)
        }
        AcpOutputObservation::Other => false,
    }
}
