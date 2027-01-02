use crate::extensions::lody_meta_keys;
use crate::quirks::ProviderId;
use lody_ports::AcpProtocolVersion;
use serde_json::{Value, json};

pub(crate) fn is_ask_user_question_permission_meta(meta: Option<&Value>) -> bool {
    let Some(meta) = meta.and_then(Value::as_object) else {
        return false;
    };
    if let Some(lody) = meta.get("lody").and_then(Value::as_object)
        && let Some(elic) = lody.get("elicitation").and_then(Value::as_object)
        && elic.get("version").and_then(Value::as_u64) == Some(1)
        && elic
            .get("questions")
            .and_then(Value::as_array)
            .is_some_and(|q| !q.is_empty())
    {
        return true;
    }
    if let Some(claude) = meta.get("claudeCode").and_then(Value::as_object)
        && let Some(ask) = claude.get("askUserQuestion").and_then(Value::as_object)
        && ask
            .get("questions")
            .and_then(Value::as_array)
            .is_some_and(|q| !q.is_empty())
    {
        return true;
    }
    if let Some(codex) = meta.get("codex").and_then(Value::as_object)
        && let Some(req) = codex.get("requestUserInput").and_then(Value::as_object)
        && req
            .get("questions")
            .and_then(Value::as_array)
            .is_some_and(|q| !q.is_empty())
    {
        return true;
    }
    false
}

/// Builds AskUserQuestion permission `_meta`, dual-writing V1 legacy Claude/Codex
/// compatibility keys alongside `lody.elicitation` for older renderers.
pub(crate) fn build_question_elicitation_meta(
    protocol_version: AcpProtocolVersion,
    provider: ProviderId,
    questions: &Value,
    allow_custom_answer: bool,
) -> Value {
    let lody_elic_val = json!({
        "version": 1,
        "questions": questions,
    });
    let mut meta = serde_json::Map::new();
    if protocol_version == AcpProtocolVersion::V2 {
        meta.insert(
            lody_meta_keys::ELICITATION.to_string(),
            lody_elic_val.clone(),
        );
    } else {
        let compat_payload = json!({
            "version": 1,
            "allowCustomAnswer": allow_custom_answer,
            "questions": questions,
        });
        match provider {
            ProviderId::Codex => {
                meta.insert(
                    "codex".to_string(),
                    json!({ "requestUserInput": compat_payload }),
                );
            }
            ProviderId::Claude => {
                meta.insert(
                    "claudeCode".to_string(),
                    json!({
                        "requestType": "askUserQuestion",
                        "askUserQuestion": compat_payload,
                    }),
                );
            }
            _ => {}
        }
    }
    meta.insert("lody".to_string(), json!({ "elicitation": lody_elic_val }));
    Value::Object(meta)
}
