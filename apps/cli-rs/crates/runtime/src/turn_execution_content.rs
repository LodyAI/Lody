use lody_ports::{PortError, PortErrorKind, PortResult};
use serde_json::{Map, Value, json};

/// Returns `true` when `input_config` is a complete composer turn that a member signs
/// directly (`isMemberSignableInput` in `packages/shared/src/e2ee-execution-intent.ts`).
pub(crate) fn is_member_signable_input(input_config: &Value) -> bool {
    let Some(obj) = input_config.as_object() else {
        return false;
    };
    let has_agent = ["cliType", "agentType"].iter().all(|k| {
        obj.get(*k)
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
    });
    if !has_agent {
        return false;
    }
    let has_blocks = obj
        .get("inputBlocks")
        .and_then(Value::as_array)
        .is_some_and(|arr| !arr.is_empty());
    let has_prompt = obj
        .get("prompt")
        .and_then(Value::as_str)
        .is_some_and(|p| !p.trim().is_empty());
    has_blocks || has_prompt
}

/// Canonical JSON string binding what a turn runs (`turnExecutionContent` in
/// `packages/shared/src/e2ee-execution-intent.ts`). Omits `resume` so promotion does not
/// perturb the digest, expands prompt-only complete inputs to a single text block, and leaves
/// empty `configOptionValues`/`mcpServerIds` omitted.
pub(crate) fn turn_execution_content(input_config: &Value) -> PortResult<String> {
    let invalid = |msg: &str| PortError::new(PortErrorKind::InvalidInput, msg);
    let config = input_config
        .as_object()
        .ok_or_else(|| invalid("e2ee_intent_input_invalid"))?;
    let complete = ["cliType", "agentType"].iter().all(|k| {
        config
            .get(*k)
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
    });
    let input = if complete {
        let mut chosen = Map::new();
        for key in [
            "prompt",
            "agentConfigId",
            "cliType",
            "agentType",
            "modeId",
            "modelId",
            "memory",
            "agentRoleId",
            "agentRoleRevision",
            "agentRoleSnapshot",
            "issuePRMentions",
            "_lodyAutomation",
        ] {
            if let Some(v) = config.get(key).filter(|v| !v.is_null()) {
                chosen.insert(key.to_string(), v.clone());
            }
        }
        let blocks = match config.get("inputBlocks").and_then(Value::as_array) {
            Some(blocks) if !blocks.is_empty() => Value::Array(blocks.clone()),
            _ => match config.get("prompt").and_then(Value::as_str) {
                Some(p) if !p.trim().is_empty() => json!([{ "type": "text", "text": p }]),
                _ => return Err(invalid("e2ee_intent_input_empty")),
            },
        };
        chosen.insert("inputBlocks".to_string(), blocks);
        for key in ["configOptionValues", "mcpServerIds"] {
            let non_empty = match config.get(key) {
                Some(Value::Object(m)) => !m.is_empty(),
                Some(Value::Array(a)) => !a.is_empty(),
                _ => false,
            };
            if non_empty {
                chosen.insert(key.to_string(), config[key].clone());
            }
        }
        Value::Object(chosen)
    } else {
        let mut chosen = config.clone();
        chosen.remove("resume");
        Value::Object(chosen)
    };
    lody_core::canonical_intent_json(&json!({ "v": 1, "input": input }))
}

#[cfg(test)]
mod tests {
    use super::{is_member_signable_input, turn_execution_content};
    use serde_json::json;

    #[test]
    fn turn_execution_content_strips_resume_and_ignores_empty_maps() {
        let a = json!({
            "cliType": "builtin",
            "agentType": "claude",
            "prompt": "Hi",
            "inputBlocks": [{ "type": "text", "text": "Hi" }],
            "configOptionValues": {},
            "mcpServerIds": [],
            "resume": true,
        });
        let b = json!({
            "cliType": "builtin",
            "agentType": "claude",
            "prompt": "Hi",
        });
        assert_eq!(
            turn_execution_content(&a).unwrap(),
            turn_execution_content(&b).unwrap()
        );
        assert!(is_member_signable_input(&a));
        assert!(!is_member_signable_input(&json!({ "prompt": "no agent" })));
    }
}
