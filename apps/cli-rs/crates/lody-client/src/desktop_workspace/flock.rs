//! Named Flock documents, the file index view and Prompt Shortcut sync.

use super::{DesktopWindow, unsupported};
use lody_ports::PortResult;
use serde_json::Value;
use std::sync::Arc;

pub(super) async fn execute(
    _window: &Arc<DesktopWindow>,
    action: &str,
    _payload: Value,
) -> PortResult<Value> {
    Err(unsupported(action))
}
