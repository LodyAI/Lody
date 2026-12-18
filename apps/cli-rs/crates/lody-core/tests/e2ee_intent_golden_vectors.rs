use lody_core::{
    canonicalize_permission_response_prompt, is_member_signable_input, permission_prompt_binding,
    permission_response_content, turn_execution_content,
};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NormalizationVectors {
    generated_from: String,
    turn_cases: Vec<TurnCase>,
    permission_cases: Vec<PermissionCase>,
    rejected_permission_cases: Vec<RejectedPermissionCase>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TurnCase {
    name: String,
    input_config: Value,
    #[serde(default)]
    derived_from: Option<Value>,
    #[serde(default)]
    schedule_run: Option<Value>,
    is_member_signable: bool,
    canonical_content: Option<String>,
    digest_hex: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PermissionCase {
    name: String,
    item: Value,
    outcome: Value,
    expected_binding: Option<Value>,
    canonical_content: Option<String>,
    digest_hex: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RejectedPermissionCase {
    name: String,
    #[serde(default)]
    prompt: Option<Value>,
    #[serde(default)]
    prompt_json: Option<String>,
    #[serde(default)]
    outcome: Option<Value>,
    #[serde(default)]
    outcome_json: Option<String>,
    ts_content_is_undefined: bool,
}

fn sha256_hex(s: &str) -> String {
    hex::encode(Sha256::digest(s.as_bytes()))
}

#[test]
fn lody_core_matches_ts_e2ee_execution_intent_golden_vectors_byte_for_byte() {
    let raw = include_str!("fixtures/e2ee-intent-normalization-vectors.json");
    let vectors: NormalizationVectors =
        serde_json::from_str(raw).expect("parse TS-generated golden vectors");
    assert_eq!(
        vectors.generated_from,
        "packages/shared/src/e2ee-execution-intent.ts"
    );
    assert!(vectors.turn_cases.len() >= 15);
    assert!(vectors.permission_cases.len() >= 3);
    assert!(vectors.rejected_permission_cases.len() >= 4);

    for tc in &vectors.turn_cases {
        assert_eq!(
            is_member_signable_input(&tc.input_config),
            tc.is_member_signable,
            "is_member_signable_input mismatch for {}",
            tc.name
        );
        let got = turn_execution_content(
            &tc.input_config,
            tc.derived_from.as_ref(),
            tc.schedule_run.as_ref(),
        );
        match (&tc.canonical_content, &tc.digest_hex) {
            (Some(expected_json), Some(expected_hex)) => {
                let actual_json =
                    got.unwrap_or_else(|e| panic!("turn case {} failed: {e}", tc.name));
                assert_eq!(
                    actual_json, *expected_json,
                    "canonical JSON mismatch for {}",
                    tc.name
                );
                assert_eq!(
                    sha256_hex(&actual_json),
                    *expected_hex,
                    "SHA-256 digest mismatch for {}",
                    tc.name
                );
            }
            _ => {
                assert!(got.is_err(), "expected error for turn case {}", tc.name);
            }
        }
    }

    for pc in &vectors.permission_cases {
        let binding_res = permission_prompt_binding(&pc.item);
        match (&pc.expected_binding, &pc.canonical_content, &pc.digest_hex) {
            (Some(expected_binding), Some(expected_json), Some(expected_hex)) => {
                let actual_binding =
                    binding_res.unwrap_or_else(|e| panic!("binding {} failed: {e}", pc.name));
                assert_eq!(
                    actual_binding, *expected_binding,
                    "permission prompt binding mismatch for {}",
                    pc.name
                );
                let actual_json = permission_response_content(&pc.outcome, &actual_binding)
                    .unwrap_or_else(|e| panic!("response content {} failed: {e}", pc.name));
                assert_eq!(
                    actual_json, *expected_json,
                    "permission response canonical JSON mismatch for {}",
                    pc.name
                );
                assert_eq!(
                    sha256_hex(&actual_json),
                    *expected_hex,
                    "permission response SHA-256 mismatch for {}",
                    pc.name
                );
            }
            _ => {
                assert!(
                    binding_res.is_err(),
                    "expected permission_prompt_binding error for {}",
                    pc.name
                );
            }
        }
    }

    for rc in &vectors.rejected_permission_cases {
        assert!(
            rc.ts_content_is_undefined,
            "fixture sanity check for {}",
            rc.name
        );
        if let Some(ref raw_prompt) = rc.prompt_json {
            let prompt_val: Value = serde_json::from_str(raw_prompt).expect("parse raw prompt");
            assert!(
                canonicalize_permission_response_prompt(&prompt_val).is_err(),
                "expected canonicalize_permission_response_prompt error for {}",
                rc.name
            );
            continue;
        }
        let prompt = rc.prompt.as_ref().expect("prompt");
        let outcome = if let Some(ref raw_outcome) = rc.outcome_json {
            serde_json::from_str(raw_outcome).expect("parse raw outcome")
        } else {
            rc.outcome.clone().expect("outcome")
        };
        assert!(
            permission_response_content(&outcome, prompt).is_err(),
            "expected permission_response_content error for {}",
            rc.name
        );
    }

    // Invalid or null `memory` / `_lodyAutomation` must fail closed just like TS Zod `.parse`.
    for bad_cfg in [
        serde_json::json!({ "cliType": "builtin", "agentType": "claude-code", "prompt": "hi", "memory": null }),
        serde_json::json!({ "cliType": "builtin", "agentType": "claude-code", "prompt": "hi", "memory": { "providerId": "", "memoryId": "m1" } }),
        serde_json::json!({ "cliType": "builtin", "agentType": "claude-code", "prompt": "hi", "_lodyAutomation": null }),
        serde_json::json!({ "cliType": "builtin", "agentType": "claude-code", "prompt": "hi", "_lodyAutomation": { "invocationId": "" } }),
    ] {
        assert!(!is_member_signable_input(&bad_cfg));
        assert!(turn_execution_content(&bad_cfg, None, None).is_err());
    }
}
