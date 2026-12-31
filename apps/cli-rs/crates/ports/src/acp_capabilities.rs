use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AcpModelSelectState {
    Absent,
    Empty,
    Populated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AcpCatalogSummary {
    pub has_modes: bool,
    pub has_models: bool,
    pub has_config_options: bool,
    pub model_select: AcpModelSelectState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AcpCapabilityRegressionKind {
    EmptyCatalog,
    MissingModelCatalog,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DegradedAcpStartupReason {
    EmptyModelSelectOption,
    MissingCachedModelCatalog,
    MissingRequestedModelCatalog,
}

impl DegradedAcpStartupReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::EmptyModelSelectOption => "empty_model_select_option",
            Self::MissingCachedModelCatalog => "missing_cached_model_catalog",
            Self::MissingRequestedModelCatalog => "missing_requested_model_catalog",
        }
    }
}

impl AcpCatalogSummary {
    pub fn from_json(entry: &Value) -> Self {
        let Some(obj) = entry.as_object() else {
            return Self {
                has_modes: false,
                has_models: false,
                has_config_options: false,
                model_select: AcpModelSelectState::Absent,
            };
        };
        let has_modes = obj
            .get("modes")
            .and_then(Value::as_array)
            .is_some_and(|items| !items.is_empty());
        let has_models = obj
            .get("models")
            .and_then(Value::as_array)
            .is_some_and(|items| !items.is_empty());
        let options = obj.get("configOptions").and_then(Value::as_array);
        let has_config_options = options.is_some_and(|items| !items.is_empty());
        let mut model_select = AcpModelSelectState::Absent;
        if let Some(opts) = options {
            for opt in opts {
                if opt.get("category").and_then(Value::as_str) == Some("model")
                    && opt.get("type").and_then(Value::as_str) == Some("select")
                {
                    let populated = opt
                        .get("options")
                        .and_then(Value::as_array)
                        .is_some_and(|choices| !choices.is_empty());
                    if !populated {
                        model_select = AcpModelSelectState::Empty;
                        break;
                    }
                    model_select = AcpModelSelectState::Populated;
                }
            }
        }
        Self {
            has_modes,
            has_models,
            has_config_options,
            model_select,
        }
    }

    pub fn from_parts(
        has_modes: bool,
        has_models: bool,
        config_options: &[crate::execution::AcpConfigOptionSummary],
    ) -> Self {
        let mut model_select = AcpModelSelectState::Absent;
        for opt in config_options {
            if opt.category.as_deref() == Some("model") && opt.option_type == "select" {
                if opt.options.is_empty() {
                    model_select = AcpModelSelectState::Empty;
                    break;
                }
                model_select = AcpModelSelectState::Populated;
            }
        }
        Self {
            has_modes,
            has_models,
            has_config_options: !config_options.is_empty(),
            model_select,
        }
    }

    pub fn has_empty_model_select(self) -> bool {
        self.model_select == AcpModelSelectState::Empty
    }

    pub fn is_empty_catalog(self) -> bool {
        self.has_empty_model_select()
            || !(self.has_modes || self.has_models || self.has_config_options)
    }

    pub fn has_usable_model_catalog(self) -> bool {
        !self.has_empty_model_select()
            && (self.has_models || self.model_select == AcpModelSelectState::Populated)
    }

    /// Returns why replacing `existing` with `self` would regress a usable ACP capability
    /// snapshot, or `None` when the replacement is safe. Same-`sourceVersion` capability
    /// writes must never overwrite a usable row when this returns `Some`.
    pub fn regression_from(self, existing: Self) -> Option<AcpCapabilityRegressionKind> {
        if self.is_empty_catalog() && !existing.is_empty_catalog() {
            return Some(AcpCapabilityRegressionKind::EmptyCatalog);
        }
        if !self.has_usable_model_catalog() && existing.has_usable_model_catalog() {
            return Some(AcpCapabilityRegressionKind::MissingModelCatalog);
        }
        // Prevent a mode-only snapshot from overwriting a degraded empty-select row and
        // laundering its authority from degraded to authoritative.
        if self.model_select == AcpModelSelectState::Absent
            && !self.has_models
            && existing.has_empty_model_select()
        {
            return Some(AcpCapabilityRegressionKind::MissingModelCatalog);
        }
        None
    }
}

/// Whether an `acpCapability` entry reports no usable catalog — no model, mode or config
/// option at all, or a model select with no choices — as agents do when a network blip or
/// an auth lag kept them from reading it. Mirrors the TS `isEmptyAcpCapabilityCatalog`.
pub fn is_empty_acp_capability_catalog(entry: &Value) -> bool {
    AcpCatalogSummary::from_json(entry).is_empty_catalog()
}

/// Whether an `acpCapability` entry exposes at least one selectable model (via `models` or a
/// non-empty `model` select option) without advertising an empty `model` select.
/// Mirrors the TS `hasUsableAcpModelCatalog`.
pub fn has_usable_acp_model_catalog(entry: &Value) -> bool {
    AcpCatalogSummary::from_json(entry).has_usable_model_catalog()
}

/// Whether replacing `existing` with `incoming` would regress a usable ACP capability snapshot
/// into an empty catalog or drop its usable model catalog.
/// Mirrors the TS `classifyAcpCapabilityRegression`.
pub fn is_degraded_acp_capability_regression(incoming: &Value, existing: &Value) -> bool {
    AcpCatalogSummary::from_json(incoming)
        .regression_from(AcpCatalogSummary::from_json(existing))
        .is_some()
}

/// Classifies a freshly opened ACP session whose capabilities indicate a degraded startup.
/// `read_cached` is called only when live capabilities lack a usable model catalog.
pub fn classify_degraded_acp_startup(
    observed: &crate::execution::AcpObservedSessionCapabilities,
    cfg: &crate::execution::AgentConfigRecord,
    requested_model_id: Option<&str>,
    read_cached: impl FnOnce() -> Option<Value>,
) -> Option<DegradedAcpStartupReason> {
    let live = observed.catalog_summary();
    if live.has_empty_model_select() {
        return Some(DegradedAcpStartupReason::EmptyModelSelectOption);
    }
    if live.has_usable_model_catalog() {
        return None;
    }
    let cached = read_cached();
    let cached_matches_agent = cached
        .as_ref()
        .and_then(Value::as_object)
        .is_some_and(|obj| {
            let cli_matches =
                obj.get("cliType").and_then(Value::as_str) == Some(cfg.cli_type.as_str());
            let agent_matches =
                obj.get("agentType").and_then(Value::as_str) == Some(cfg.agent_type.as_str());
            if !cli_matches || !agent_matches {
                return false;
            }
            if cfg.cli_type != "custom" {
                return true;
            }
            let cached_src = obj
                .get("sourceVersion")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let live_src = Some(observed.source_version.trim()).filter(|s| !s.is_empty());
            match (cached_src, live_src) {
                (Some(c), Some(l)) => c == l,
                _ => true,
            }
        });
    let cached_summary = cached_matches_agent
        .then(|| cached.as_ref().map(AcpCatalogSummary::from_json))
        .flatten();
    if cached_summary.is_some_and(|s| s.has_usable_model_catalog() || s.has_empty_model_select()) {
        return Some(DegradedAcpStartupReason::MissingCachedModelCatalog);
    }
    let cached_is_trusted_model_less = cached_summary.is_some_and(|s| !s.is_empty_catalog());
    let has_requested_model = requested_model_id.is_some_and(|m| !m.trim().is_empty());
    let has_live_non_model = live.has_modes || live.has_config_options;
    if !cached_is_trusted_model_less && has_requested_model && has_live_non_model {
        return Some(DegradedAcpStartupReason::MissingRequestedModelCatalog);
    }
    None
}

#[cfg(test)]
mod acp_catalog_tests {
    use super::{
        AcpCapabilityRegressionKind, AcpCatalogSummary, DegradedAcpStartupReason,
        classify_degraded_acp_startup,
    };
    use crate::execution::{
        AcpConfigOptionChoice, AcpConfigOptionSummary, AcpModeSummary, AcpModelSummary,
        AcpObservedSessionCapabilities, AgentConfigRecord,
    };
    use serde_json::{Value, json};
    use std::collections::BTreeMap;

    fn cfg(cli_type: &str, agent_type: &str) -> AgentConfigRecord {
        AgentConfigRecord {
            id: "cfg-1".to_string(),
            cli_type: cli_type.to_string(),
            agent_type: agent_type.to_string(),
            name: "Test".to_string(),
            env: BTreeMap::new(),
            custom_acp: None,
            runtime_overrides: None,
        }
    }

    #[test]
    fn regression_from_distinguishes_empty_catalog_and_missing_models() {
        let mode_only = json!({
            "modes": [{ "id": "default", "name": "Default" }],
            "models": [],
            "configOptions": [{ "id": "mode", "name": "Mode", "category": "mode", "type": "select", "options": [{ "value": "default", "name": "Default" }] }],
        });
        let usable = json!({
            "modes": [{ "id": "default", "name": "Default" }],
            "models": [{ "modelId": "m1", "name": "Model 1" }],
        });
        let empty_select = json!({
            "modes": [{ "id": "default", "name": "Default" }],
            "models": [],
            "configOptions": [{ "id": "model", "name": "Model", "category": "model", "type": "select", "options": [] }],
        });
        assert_eq!(
            AcpCatalogSummary::from_json(&json!({ "modes": [], "models": [] }))
                .regression_from(AcpCatalogSummary::from_json(&usable)),
            Some(AcpCapabilityRegressionKind::EmptyCatalog)
        );
        assert_eq!(
            AcpCatalogSummary::from_json(&mode_only)
                .regression_from(AcpCatalogSummary::from_json(&usable)),
            Some(AcpCapabilityRegressionKind::MissingModelCatalog)
        );
        assert_eq!(
            AcpCatalogSummary::from_json(&mode_only)
                .regression_from(AcpCatalogSummary::from_json(&empty_select)),
            Some(AcpCapabilityRegressionKind::MissingModelCatalog)
        );
        assert_eq!(
            AcpCatalogSummary::from_json(&empty_select)
                .regression_from(AcpCatalogSummary::from_json(&empty_select)),
            None
        );
        assert_eq!(
            AcpCatalogSummary::from_json(&usable)
                .regression_from(AcpCatalogSummary::from_json(&empty_select)),
            None
        );
        assert_eq!(
            AcpCatalogSummary::from_json(&usable)
                .regression_from(AcpCatalogSummary::from_json(&usable)),
            None
        );
    }

    #[test]
    fn classify_degraded_acp_startup_covers_precedence_and_stubs() {
        let mode = AcpModeSummary {
            id: "default".to_string(),
            name: "Default".to_string(),
            description: None,
        };
        let empty_select = AcpConfigOptionSummary {
            id: "model".to_string(),
            name: "Model".to_string(),
            description: None,
            category: Some("model".to_string()),
            option_type: "select".to_string(),
            current_value: Value::Null,
            options: vec![],
        };
        let populated_select = AcpConfigOptionSummary {
            options: vec![AcpConfigOptionChoice {
                value: "m1".to_string(),
                name: "Model 1".to_string(),
                description: None,
                group: None,
            }],
            ..empty_select.clone()
        };
        let cached_builtin = json!({
            "cliType": "builtin",
            "agentType": "antigravity",
            "sourceVersion": "v1",
            "models": [{ "modelId": "m1", "name": "Model 1" }],
        });
        let cached_empty_select = json!({
            "cliType": "builtin",
            "agentType": "antigravity",
            "sourceVersion": "v1",
            "modes": [{ "id": "default", "name": "Default" }],
            "models": [],
            "configOptions": [{ "id": "model", "name": "Model", "category": "model", "type": "select", "options": [] }],
        });
        let cached_totally_empty = json!({
            "cliType": "builtin",
            "agentType": "antigravity",
            "sourceVersion": "v1",
            "modes": [],
            "models": [],
            "configOptions": [],
        });
        let cached_mode_only = json!({
            "cliType": "builtin",
            "agentType": "antigravity",
            "sourceVersion": "v1",
            "modes": [{ "id": "default", "name": "Default" }],
            "models": [],
        });

        // Empty model select always wins without reading cache.
        assert_eq!(
            classify_degraded_acp_startup(
                &AcpObservedSessionCapabilities {
                    models: vec![AcpModelSummary {
                        model_id: "m1".to_string(),
                        name: "Model 1".to_string(),
                        description: None,
                    }],
                    config_options: vec![empty_select],
                    ..Default::default()
                },
                &cfg("builtin", "antigravity"),
                None,
                || panic!("must not read cache when empty model select is present"),
            ),
            Some(DegradedAcpStartupReason::EmptyModelSelectOption)
        );
        // Populated model select is healthy without reading cache.
        assert_eq!(
            classify_degraded_acp_startup(
                &AcpObservedSessionCapabilities {
                    config_options: vec![populated_select],
                    ..Default::default()
                },
                &cfg("builtin", "antigravity"),
                Some("m1"),
                || panic!("must not read cache when live model select is populated"),
            ),
            None
        );
        // Missing catalog against matching cache.
        assert_eq!(
            classify_degraded_acp_startup(
                &AcpObservedSessionCapabilities {
                    modes: vec![mode.clone()],
                    source_version: "v1".to_string(),
                    ..Default::default()
                },
                &cfg("builtin", "antigravity"),
                None,
                || Some(cached_builtin.clone()),
            ),
            Some(DegradedAcpStartupReason::MissingCachedModelCatalog)
        );
        // Existing degraded empty-select cache must never mask a mode-only startup.
        for req_model in [None, Some("m1")] {
            assert_eq!(
                classify_degraded_acp_startup(
                    &AcpObservedSessionCapabilities {
                        modes: vec![mode.clone()],
                        source_version: "v1".to_string(),
                        ..Default::default()
                    },
                    &cfg("builtin", "antigravity"),
                    req_model,
                    || Some(cached_empty_select.clone()),
                ),
                Some(DegradedAcpStartupReason::MissingCachedModelCatalog)
            );
        }
        // Totally empty matching cache is not a trusted model-less baseline.
        assert_eq!(
            classify_degraded_acp_startup(
                &AcpObservedSessionCapabilities {
                    modes: vec![mode.clone()],
                    source_version: "v1".to_string(),
                    ..Default::default()
                },
                &cfg("builtin", "antigravity"),
                Some("m1"),
                || Some(cached_totally_empty),
            ),
            Some(DegradedAcpStartupReason::MissingRequestedModelCatalog)
        );
        // Trusted non-empty model-less baseline stays healthy even with requested model.
        assert_eq!(
            classify_degraded_acp_startup(
                &AcpObservedSessionCapabilities {
                    modes: vec![mode.clone()],
                    source_version: "v1".to_string(),
                    ..Default::default()
                },
                &cfg("builtin", "antigravity"),
                Some("m1"),
                || Some(cached_mode_only),
            ),
            None
        );
        // Custom agent cache with mismatched sourceVersion is ignored.
        assert_eq!(
            classify_degraded_acp_startup(
                &AcpObservedSessionCapabilities {
                    modes: vec![mode.clone()],
                    source_version: "src-b".to_string(),
                    ..Default::default()
                },
                &cfg("custom", "custom"),
                None,
                || Some(
                    json!({ "cliType": "custom", "agentType": "custom", "sourceVersion": "src-a", "models": [{ "modelId": "m1", "name": "Model 1" }] })
                ),
            ),
            None
        );
        // Requested model with non-empty modes flags degraded; empty stub does not.
        assert_eq!(
            classify_degraded_acp_startup(
                &AcpObservedSessionCapabilities {
                    modes: vec![mode],
                    ..Default::default()
                },
                &cfg("builtin", "antigravity"),
                Some("m1"),
                || None,
            ),
            Some(DegradedAcpStartupReason::MissingRequestedModelCatalog)
        );
        assert_eq!(
            classify_degraded_acp_startup(
                &AcpObservedSessionCapabilities::default(),
                &cfg("builtin", "antigravity"),
                Some("m1"),
                || None,
            ),
            None
        );
    }
}
