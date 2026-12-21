use lody_ports::AcpConfigOptionSummary;
use serde_json::Value;

const EMPTY_MODEL_CATALOG: &str = "empty-model-catalog";
const EMPTY_CORE_SELECT: &str = "empty-core-select";
const EMPTY_BUILTIN_CATALOG: &str = "empty-builtin-catalog";
const EMPTY_CATALOG_OVERWRITE: &str = "empty-catalog-overwrite";
const STATIC_BUILTIN_AGENTS: [&str; 5] = ["claude", "codex", "kimi", "grok", "deepseek"];

fn is_core_select_option(option: &Value) -> bool {
    option.get("id").and_then(Value::as_str) == Some("permission_mode")
        || matches!(
            option.get("category").and_then(Value::as_str),
            Some("model" | "mode" | "_permission")
        )
}

fn has_empty_select_option_json(config_options: Option<&Value>, core_only: bool) -> bool {
    config_options
        .and_then(Value::as_array)
        .is_some_and(|options| {
            options.iter().any(|option| {
                if option.get("type").and_then(Value::as_str) != Some("select") {
                    return false;
                }
                let empty_choices = option
                    .get("options")
                    .and_then(Value::as_array)
                    .is_none_or(Vec::is_empty);
                empty_choices && (!core_only || is_core_select_option(option))
            })
        })
}

pub(crate) fn has_empty_model_select_option_json(config_options: Option<&Value>) -> bool {
    config_options
        .and_then(Value::as_array)
        .is_some_and(|options| {
            options.iter().any(|option| {
                option.get("type").and_then(Value::as_str) == Some("select")
                    && option.get("category").and_then(Value::as_str) == Some("model")
                    && option
                        .get("options")
                        .and_then(Value::as_array)
                        .is_none_or(Vec::is_empty)
            })
        })
}

pub(crate) fn has_empty_core_select_option_json(config_options: Option<&Value>) -> bool {
    has_empty_select_option_json(config_options, true)
}

fn has_catalog(entry: &Value) -> bool {
    ["modes", "models", "configOptions"].iter().any(|field| {
        entry
            .get(*field)
            .and_then(Value::as_array)
            .is_some_and(|values| !values.is_empty())
    })
}

fn get_acp_capability_degradation_reason_with_context(
    entry: &Value,
    runtime_overridden: Option<bool>,
) -> Option<&'static str> {
    let config_options = entry.get("configOptions");
    if has_empty_model_select_option_json(config_options) {
        return Some(EMPTY_MODEL_CATALOG);
    }
    if has_empty_core_select_option_json(config_options) {
        return Some(EMPTY_CORE_SELECT);
    }
    let cli = entry.get("cliType").and_then(Value::as_str).unwrap_or("");
    let agent = entry.get("agentType").and_then(Value::as_str).unwrap_or("");
    let source = entry
        .get("sourceVersion")
        .and_then(Value::as_str)
        .unwrap_or("");
    let overridden = runtime_overridden.unwrap_or_else(|| source.contains("+override:"));
    if cli == "builtin"
        && STATIC_BUILTIN_AGENTS.contains(&agent)
        && !overridden
        && !has_catalog(entry)
    {
        return Some(EMPTY_BUILTIN_CATALOG);
    }
    None
}

#[cfg(test)]
pub(crate) fn get_acp_capability_degradation_reason(entry: &Value) -> Option<&'static str> {
    get_acp_capability_degradation_reason_with_context(entry, None)
}

/// Shared Machine Flock rows project custom commands and runtime override paths
/// out of sourceVersion, matching TS `publishedSourceVersion`.
pub(crate) fn project_acp_source_version_for_shared(
    source_version: &str,
    cli_type: Option<&str>,
) -> String {
    if cli_type == Some("custom") || source_version.starts_with("custom:") {
        return "custom:".to_string();
    }
    source_version
        .split_once("+override:")
        .map_or(source_version, |(base, _)| base)
        .to_string()
}

/// Shared Machine Flock rows never carry login command arguments; they stay on
/// the machine-private side (or the direct RPC response), matching TS projection.
pub(crate) fn project_auth_methods_for_shared(auth_methods: &Value) -> Value {
    let Some(items) = auth_methods.as_array() else {
        return auth_methods.clone();
    };
    Value::Array(
        items
            .iter()
            .map(|item| {
                let Some(object) = item.as_object() else {
                    return item.clone();
                };
                let mut projected = object.clone();
                projected.remove("args");
                Value::Object(projected)
            })
            .collect(),
    )
}

/// Mirrors the shared TypeScript overwrite assessment at the engine's actual
/// read-modify-write transaction boundary.
#[cfg(test)]
pub(crate) fn assess_acp_capability_overwrite(
    existing: Option<&Value>,
    incoming: &Value,
    launch_inputs_changed: bool,
    runtime_overridden: Option<bool>,
) -> Result<(), &'static str> {
    assess_acp_capability_overwrite_projected(
        existing,
        incoming,
        incoming,
        launch_inputs_changed,
        runtime_overridden,
    )
}

/// Absolute degradation uses the raw observation and trusted override context;
/// relative same-source protection compares the projected shared-row form.
pub(crate) fn assess_acp_capability_overwrite_projected(
    existing: Option<&Value>,
    raw_incoming: &Value,
    projected_incoming: &Value,
    launch_inputs_changed: bool,
    runtime_overridden: Option<bool>,
) -> Result<(), &'static str> {
    if let Some(reason) =
        get_acp_capability_degradation_reason_with_context(raw_incoming, runtime_overridden)
    {
        return Err(reason);
    }
    let Some(existing) = existing else {
        return Ok(());
    };
    if launch_inputs_changed {
        return Ok(());
    }
    let same_source = existing.get("cliType").and_then(Value::as_str)
        == projected_incoming.get("cliType").and_then(Value::as_str)
        && existing.get("agentType").and_then(Value::as_str)
            == projected_incoming.get("agentType").and_then(Value::as_str)
        && existing.get("sourceVersion").and_then(Value::as_str)
            == projected_incoming
                .get("sourceVersion")
                .and_then(Value::as_str);
    if !same_source {
        return Ok(());
    }
    if get_acp_capability_degradation_reason_with_context(existing, runtime_overridden).is_some()
        || !has_catalog(existing)
        || has_catalog(projected_incoming)
    {
        return Ok(());
    }
    Err(EMPTY_CATALOG_OVERWRITE)
}

/// Raw observations must identify a model with choices; already-stripped
/// per-model shapes may be empty, but never contain an empty core select.
pub(crate) fn is_usable_observed_model_config_options_summary(
    options: &[AcpConfigOptionSummary],
    require_model_selector: bool,
) -> bool {
    if require_model_selector {
        let model_selector = options.iter().find(|option| {
            option.category.as_deref() == Some("model") && option.option_type == "select"
        });
        if model_selector.is_none_or(|option| option.options.is_empty()) {
            return false;
        }
    }
    !options.iter().any(|option| {
        option.option_type == "select"
            && option.options.is_empty()
            && (option.id == "permission_mode"
                || matches!(
                    option.category.as_deref(),
                    Some("model" | "mode" | "_permission")
                ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn model_option(options: Value) -> Value {
        json!({
            "id": "model",
            "name": "Model",
            "category": "model",
            "type": "select",
            "currentValue": "model-a",
            "options": options
        })
    }

    #[test]
    fn classifies_explicit_degradation_and_allows_minimal_custom_entries() {
        let empty_model = json!({
            "cliType": "builtin",
            "agentType": "codex",
            "sourceVersion": "codex-1",
            "modes": [],
            "models": [],
            "configOptions": [model_option(json!([]))]
        });
        assert_eq!(
            get_acp_capability_degradation_reason(&empty_model),
            Some(EMPTY_MODEL_CATALOG)
        );

        let empty_mode = json!({
            "cliType": "custom",
            "agentType": "custom",
            "modes": [],
            "models": [],
            "configOptions": [{
                "id": "mode",
                "name": "Mode",
                "category": "mode",
                "type": "select",
                "currentValue": "default",
                "options": []
            }]
        });
        assert_eq!(
            get_acp_capability_degradation_reason(&empty_mode),
            Some(EMPTY_CORE_SELECT)
        );

        let empty_builtin = json!({
            "cliType": "builtin",
            "agentType": "claude",
            "modes": [],
            "models": []
        });
        assert_eq!(
            get_acp_capability_degradation_reason(&empty_builtin),
            Some(EMPTY_BUILTIN_CATALOG)
        );
        let overridden = json!({
            "cliType": "builtin",
            "agentType": "claude",
            "sourceVersion": "claude-1+override:{\"claudePath\":\"/x\"}",
            "modes": [],
            "models": []
        });
        assert_eq!(get_acp_capability_degradation_reason(&overridden), None);

        let minimal_custom = json!({
            "cliType": "custom",
            "agentType": "custom",
            "modes": [],
            "models": []
        });
        assert_eq!(get_acp_capability_degradation_reason(&minimal_custom), None);
        let projected_override = json!({
            "cliType": "builtin",
            "agentType": "claude",
            "sourceVersion": "claude-1",
            "modes": [],
            "models": []
        });
        assert!(
            assess_acp_capability_overwrite(None, &projected_override, false, Some(true)).is_ok()
        );
        assert_eq!(
            assess_acp_capability_overwrite(None, &projected_override, false, Some(false)),
            Err(EMPTY_BUILTIN_CATALOG)
        );
        let boolean_only = json!({
            "cliType": "custom",
            "agentType": "custom",
            "configOptions": [{
                "id": "plan",
                "name": "Plan",
                "type": "boolean",
                "currentValue": false,
                "options": []
            }]
        });
        assert_eq!(get_acp_capability_degradation_reason(&boolean_only), None);
    }

    #[test]
    fn rejects_relative_empty_overwrites_but_accepts_reductions_and_new_sources() {
        let healthy = json!({
            "cliType": "registry",
            "agentType": "opencode",
            "sourceVersion": "opencode@1",
            "modes": [{"id": "default", "name": "Default"}],
            "models": [{"modelId": "model-a", "name": "Model A"}]
        });
        let empty_same_source = json!({
            "cliType": "registry",
            "agentType": "opencode",
            "sourceVersion": "opencode@1",
            "modes": [],
            "models": []
        });
        assert_eq!(
            assess_acp_capability_overwrite(Some(&healthy), &empty_same_source, false, None),
            Err(EMPTY_CATALOG_OVERWRITE)
        );
        assert_eq!(
            assess_acp_capability_overwrite(Some(&healthy), &empty_same_source, true, None),
            Ok(())
        );
        let new_source = json!({
            "cliType": "registry",
            "agentType": "opencode",
            "sourceVersion": "opencode@2",
            "modes": [],
            "models": []
        });
        assert_eq!(
            assess_acp_capability_overwrite(Some(&healthy), &new_source, false, None),
            Ok(())
        );
        let reduced = json!({
            "cliType": "registry",
            "agentType": "opencode",
            "sourceVersion": "opencode@1",
            "modes": [{"id": "default", "name": "Default"}],
            "models": []
        });
        assert_eq!(
            assess_acp_capability_overwrite(Some(&healthy), &reduced, false, None),
            Ok(())
        );
        assert_eq!(
            assess_acp_capability_overwrite(None, &empty_same_source, false, None),
            Ok(())
        );
    }

    #[test]
    fn validates_observed_shapes_without_requiring_a_stripped_model_selector() {
        let summary = |vi_json: Value| -> AcpConfigOptionSummary {
            serde_json::from_value(vi_json).expect("summary")
        };
        assert!(is_usable_observed_model_config_options_summary(&[], false));
        assert!(!is_usable_observed_model_config_options_summary(
            &[summary(json!({
                "id": "permission_mode",
                "name": "Permissions",
                "category": "_permission",
                "type": "select",
                "currentValue": "ask",
                "options": []
            }))],
            false
        ));
        assert!(!is_usable_observed_model_config_options_summary(&[], true));
        assert!(is_usable_observed_model_config_options_summary(
            &[summary(model_option(
                json!([{ "value": "model-a", "name": "Model A" }])
            ))],
            true
        ));
    }
}
