use lody_ports::PortResult;
use serde_json::Value;

/// Returns `true` when `input_config` is a complete composer turn that a member signs
/// directly (`isMemberSignableInput` in `packages/shared/src/e2ee-execution-intent.ts`).
///
/// Delegates to `lody_core::is_member_signable_input` as the single source of truth.
pub(crate) fn is_member_signable_input(input_config: &Value) -> bool {
    lody_core::is_member_signable_input(input_config)
}

/// Canonical JSON string binding what a turn runs (`turnExecutionContent` in
/// `packages/shared/src/e2ee-execution-intent.ts`).
///
/// Delegates to `lody_core::turn_execution_content` as the single source of truth so
/// client and daemon agree byte-for-byte (including explicit `"agentRoleId": null`).
pub(crate) fn turn_execution_content(input_config: &Value) -> PortResult<String> {
    lody_core::turn_execution_content(input_config, None, None)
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

    #[test]
    fn turn_execution_content_preserves_explicit_null_agent_role_id() {
        let base = json!({
            "cliType": "builtin",
            "agentType": "claude",
            "prompt": "Hi",
        });
        let cleared = json!({
            "cliType": "builtin",
            "agentType": "claude",
            "prompt": "Hi",
            "agentRoleId": null,
            "agentRoleRevision": 3,
            "agentRoleSnapshot": {
                "id": "role-1",
                "revision": 3,
                "name": "Reviewer",
                "emoji": "R",
            },
        });
        let base_json = turn_execution_content(&base).unwrap();
        let cleared_json = turn_execution_content(&cleared).unwrap();
        assert_ne!(base_json, cleared_json);
        assert!(cleared_json.contains(r#""agentRoleId":null"#));
        assert!(!cleared_json.contains("agentRoleRevision"));
        assert!(!cleared_json.contains("agentRoleSnapshot"));
    }

    #[test]
    fn runtime_turn_execution_content_matches_ts_golden_vectors_byte_for_byte() {
        let raw =
            include_str!("../../lody-core/tests/fixtures/e2ee-intent-normalization-vectors.json");
        let parsed: serde_json::Value = serde_json::from_str(raw).expect("parse TS golden vectors");
        for tc in parsed["turnCases"].as_array().expect("turnCases") {
            let name = tc["name"].as_str().unwrap_or("");
            let input_cfg: serde_json::Value =
                if let Some(raw_json) = tc["inputConfigJson"].as_str() {
                    serde_json::from_str(raw_json).expect("parse inputConfigJson")
                } else {
                    tc["inputConfig"].clone()
                };
            assert_eq!(
                is_member_signable_input(&input_cfg),
                tc["isMemberSignable"].as_bool().unwrap(),
                "runtime is_member_signable_input mismatch for {name}"
            );
            if tc.get("derivedFrom").is_some() || tc.get("scheduleRun").is_some() {
                continue;
            }
            let expected = tc["canonicalContent"].as_str().expect("canonicalContent");
            let actual = turn_execution_content(&input_cfg).unwrap_or_else(|e| {
                panic!("runtime turn_execution_content failed for {name}: {e}")
            });
            assert_eq!(actual, expected, "runtime turn JSON mismatch for {name}");
        }
    }
}
