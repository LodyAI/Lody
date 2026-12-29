use serde_json::{Value, json};

fn normalized_turn_input_config_for_identity(cfg: Option<&Value>) -> Value {
    let Some(obj) = cfg.and_then(Value::as_object) else {
        return json!({});
    };
    let mut out = serde_json::Map::new();
    for key in [
        "prompt",
        "inputBlocks",
        "agentConfigId",
        "cliType",
        "agentType",
        "modeId",
        "modelId",
        "configOptionValues",
        "mcpServerIds",
    ] {
        if let Some(val) = obj.get(key)
            && !val.is_null()
        {
            out.insert(key.to_string(), val.clone());
        }
    }
    Value::Object(out)
}

pub(super) fn prepared_entry_conflicts(existing: &Value, expected: &Value) -> bool {
    existing.get("role") != expected.get("role")
        || existing.get("items") != expected.get("items")
        || normalized_turn_input_config_for_identity(existing.get("inputConfig"))
            != normalized_turn_input_config_for_identity(expected.get("inputConfig"))
}
