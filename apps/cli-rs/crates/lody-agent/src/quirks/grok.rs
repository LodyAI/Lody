use crate::quirks::claude::is_ask_user_question_permission_meta;
use serde_json::{Value, json};

pub fn client_identifier(session_id: &str) -> String {
    format!("lody:{session_id}")
}

/// Evaluates Grok's `permission_mode === 'always-approve'` policy:
/// selects `allow_once` (never a lasting grant) for non-question tools,
/// and cancels queued pending requests that lack `allow_once`.
pub fn auto_permission_outcome(
    config_options: &[Value],
    request: &Value,
    pending: bool,
) -> Option<Value> {
    if is_ask_user_question_permission_meta(request.get("_meta")) {
        return None;
    }
    let permission_mode = config_options.iter().find(|opt| {
        opt.get("id")
            .or_else(|| opt.get("configId"))
            .and_then(Value::as_str)
            == Some("permission_mode")
    })?;
    if permission_mode.get("type").and_then(Value::as_str) != Some("select")
        || permission_mode.get("currentValue").and_then(Value::as_str) != Some("always-approve")
    {
        return None;
    }

    let allow_once = request
        .get("options")
        .and_then(Value::as_array)
        .and_then(|opts| {
            opts.iter()
                .find(|opt| opt.get("kind").and_then(Value::as_str) == Some("allow_once"))
        })
        .and_then(|opt| opt.get("optionId").and_then(Value::as_str));

    if let Some(option_id) = allow_once {
        return Some(json!({
            "outcome": "selected",
            "optionId": option_id,
        }));
    }

    if pending {
        return Some(json!({ "outcome": "cancelled" }));
    }

    None
}
