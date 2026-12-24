//! Loro documents: replica documents, Session reads and checked Session patches.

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
