use crate::extensions::lody_meta_keys;
use crate::quirks::ProviderId;
use lody_ports::AcpProtocolVersion;
use serde_json::{Value, json};

pub fn is_ask_user_question_permission_meta(meta: Option<&Value>) -> bool {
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

/// Dual-writes V1 legacy Claude/Codex AskUserQuestion compatibility metadata alongside `lody.elicitation`.
pub fn build_v1_legacy_question_compat_meta(
    provider: ProviderId,
    questions: &Value,
    allow_custom_answer: bool,
    auto_resolve_at_ms: Option<u64>,
) -> serde_json::Map<String, Value> {
    let mut out = serde_json::Map::new();
    match provider {
        ProviderId::Codex => {
            let mut inner = serde_json::Map::new();
            inner.insert("version".to_string(), json!(1));
            inner.insert("allowCustomAnswer".to_string(), json!(allow_custom_answer));
            inner.insert("questions".to_string(), questions.clone());
            if let Some(ts) = auto_resolve_at_ms {
                inner.insert("autoResolveAt".to_string(), json!(ts));
            }
            out.insert(
                "codex".to_string(),
                json!({ "requestUserInput": Value::Object(inner) }),
            );
        }
        ProviderId::Claude => {
            out.insert(
                "claudeCode".to_string(),
                json!({
                    "requestType": "askUserQuestion",
                    "askUserQuestion": {
                        "version": 1,
                        "allowCustomAnswer": allow_custom_answer,
                        "questions": questions,
                    }
                }),
            );
        }
        _ => {}
    }
    out
}

pub fn build_question_elicitation_meta(
    protocol_version: AcpProtocolVersion,
    provider: ProviderId,
    questions: &Value,
    allow_custom_answer: bool,
    auto_resolve_at_ms: Option<u64>,
) -> Value {
    let mut lody_elicitation = serde_json::Map::new();
    lody_elicitation.insert("version".to_string(), json!(1));
    lody_elicitation.insert("questions".to_string(), questions.clone());
    if let Some(ms) = auto_resolve_at_ms {
        lody_elicitation.insert("autoResolveAtEpochSeconds".to_string(), json!(ms / 1000));
    }
    let lody_elic_val = Value::Object(lody_elicitation);

    let mut meta = serde_json::Map::new();
    if protocol_version == AcpProtocolVersion::V2 {
        meta.insert(
            lody_meta_keys::ELICITATION.to_string(),
            lody_elic_val.clone(),
        );
    } else {
        for (k, v) in build_v1_legacy_question_compat_meta(
            provider,
            questions,
            allow_custom_answer,
            auto_resolve_at_ms,
        ) {
            meta.insert(k, v);
        }
    }
    meta.insert("lody".to_string(), json!({ "elicitation": lody_elic_val }));
    Value::Object(meta)
}
