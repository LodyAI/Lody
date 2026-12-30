//! Isolated provider-specific ACP compatibility quirks (`quirks/`).

pub mod antigravity;
pub mod claude;
pub mod codex;
pub mod devin;
pub mod grok;
pub mod kimi_pi;

use crate::extensions::{
    build_v1_auth_extension_meta, build_v1_client_extension_meta, build_v2_auth_extension_meta,
    build_v2_client_extension_meta, lody_meta_keys,
};
use lody_ports::AcpProtocolVersion;
use serde_json::{Value, json};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ProviderId {
    Claude,
    Codex,
    Grok,
    Devin,
    Antigravity,
    Kimi,
    Pi,
    Generic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum OpenPreference {
    Default,
    PreferResume,
}

impl ProviderId {
    /// Resolves a provider strictly from builtin/explicit registry IDs or the exact
    /// `"Antigravity ACP Server"` `agentInfo.name`, preventing custom configs from
    /// accidentally activating provider-specific workarounds.
    pub fn resolve(cli_type: &str, agent_type: &str, agent_info_name: Option<&str>) -> Self {
        if agent_info_name == Some(antigravity::ANTIGRAVITY_ACP_SERVER_NAME) {
            return Self::Antigravity;
        }
        match (cli_type, agent_type) {
            ("builtin", "antigravity") => Self::Antigravity,
            ("builtin", "grok") => Self::Grok,
            ("builtin", "codex") | ("registry", "codex-acp") => Self::Codex,
            ("builtin", "devin") | ("registry", "devin") => Self::Devin,
            ("builtin", "claude") | ("registry", "claude-acp" | "claude-p") => Self::Claude,
            ("builtin", "kimi") | ("registry", "kimi" | "kimi-code") => Self::Kimi,
            ("builtin", "pi") | ("registry", "pi-acp") => Self::Pi,
            _ => Self::Generic,
        }
    }

    pub fn from_adapter_id(adapter_id: &str, agent_info_name: Option<&str>) -> Self {
        let (cli_type, agent_type) = adapter_id.split_once(':').unwrap_or(("custom", adapter_id));
        Self::resolve(cli_type, agent_type, agent_info_name)
    }
}

pub(crate) struct ProviderQuirks {
    cli_type: String,
    agent_type: String,
    provider_id: ProviderId,
    antigravity: antigravity::AntigravityPlanTracker,
    devin: devin::DevinSubagentFilter,
    codex: codex::CodexRetryTracker,
    config_options: Vec<Value>,
}

impl ProviderQuirks {
    pub(crate) fn provider_id(&self) -> ProviderId {
        self.provider_id
    }

    pub(crate) fn from_adapter_id(adapter_id: &str) -> Self {
        let (cli_type, agent_type) = adapter_id.split_once(':').unwrap_or(("custom", adapter_id));
        let provider_id = ProviderId::resolve(cli_type, agent_type, None);
        Self {
            cli_type: cli_type.to_string(),
            agent_type: agent_type.to_string(),
            provider_id,
            antigravity: antigravity::AntigravityPlanTracker::new(),
            devin: devin::DevinSubagentFilter::default(),
            codex: codex::CodexRetryTracker::default(),
            config_options: Vec::new(),
        }
    }

    pub(crate) fn on_agent_info(&mut self, agent_info_name: Option<&str>) {
        self.provider_id = ProviderId::resolve(&self.cli_type, &self.agent_type, agent_info_name);
    }

    pub(crate) fn default_terminal_enabled(&self) -> bool {
        self.provider_id != ProviderId::Grok
    }

    pub(crate) fn open_preference(&self) -> OpenPreference {
        match self.provider_id {
            ProviderId::Kimi | ProviderId::Pi => kimi_pi::open_preference(),
            _ => OpenPreference::Default,
        }
    }

    pub(crate) fn uses_legacy_set_mode_only(&self, config_id: &str) -> bool {
        self.provider_id == ProviderId::Codex && codex::uses_legacy_set_mode_only(config_id)
    }

    pub(crate) fn grok_client_identifier(&self, session_id: &str) -> Option<String> {
        (self.provider_id == ProviderId::Grok).then(|| grok::client_identifier(session_id))
    }

    pub(crate) fn session_setup_meta(
        &self,
        protocol_version: AcpProtocolVersion,
        session_id: Option<&str>,
    ) -> Option<Value> {
        if protocol_version == AcpProtocolVersion::V1
            && let Some(sid) = session_id
            && let Some(cid) = self.grok_client_identifier(sid)
        {
            return Some(json!({ "clientIdentifier": cid }));
        }
        None
    }

    #[cfg(test)]
    pub(crate) fn v1_initialize_params(
        &self,
        include_auth_elicitation: bool,
        session_hint: Option<&str>,
    ) -> Value {
        self.v1_initialize_params_with_terminal(
            include_auth_elicitation,
            !include_auth_elicitation,
            session_hint,
        )
    }

    pub(crate) fn v1_initialize_params_with_terminal(
        &self,
        include_auth_elicitation: bool,
        terminal_enabled: bool,
        session_hint: Option<&str>,
    ) -> Value {
        // Probe, login, and standalone RPCs have no interactive terminal.
        let terminal =
            !include_auth_elicitation && terminal_enabled && self.default_terminal_enabled();
        let mut client_caps = serde_json::Map::new();
        client_caps.insert("terminal".to_string(), json!(terminal));
        client_caps.insert("plan".to_string(), json!({}));
        let fs_enabled = !include_auth_elicitation;
        client_caps.insert(
            "fs".to_string(),
            json!({ "readTextFile": fs_enabled, "writeTextFile": fs_enabled }),
        );
        client_caps.insert(
            "session".to_string(),
            json!({ "configOptions": { "boolean": {} } }),
        );

        if include_auth_elicitation {
            client_caps.insert(
                "auth".to_string(),
                json!({
                    "terminal": terminal,
                    "_meta": build_v1_auth_extension_meta(),
                }),
            );
            client_caps.insert("elicitation".to_string(), json!({ "form": {}, "url": {} }));
        } else {
            client_caps.insert("elicitation".to_string(), json!({ "form": {} }));
        }

        let mut caps_meta = match build_v1_client_extension_meta() {
            Value::Object(m) => m,
            _ => serde_json::Map::new(),
        };
        if self.provider_id == ProviderId::Devin
            && let Value::Object(devin_meta) = devin::client_capabilities_meta()
        {
            for (k, v) in devin_meta {
                caps_meta.insert(k, v);
            }
        }
        client_caps.insert("_meta".to_string(), Value::Object(caps_meta));

        let mut root = serde_json::Map::new();
        root.insert("protocolVersion".to_string(), json!(1));
        root.insert("clientCapabilities".to_string(), Value::Object(client_caps));
        root.insert(
            "clientInfo".to_string(),
            json!({
                "name": "lody",
                "title": "Lody",
                "version": "1",
            }),
        );
        if let Some(sid) = session_hint
            && let Some(cid) = self.grok_client_identifier(sid)
        {
            root.insert("_meta".to_string(), json!({ "clientIdentifier": cid }));
        }
        Value::Object(root)
    }

    #[cfg(test)]
    pub(crate) fn v2_initialize_params(
        &self,
        include_auth_elicitation: bool,
        session_hint: Option<&str>,
    ) -> Value {
        self.v2_initialize_params_with_terminal(
            include_auth_elicitation,
            !include_auth_elicitation,
            session_hint,
        )
    }

    pub(crate) fn v2_initialize_params_with_terminal(
        &self,
        include_auth_elicitation: bool,
        terminal_enabled: bool,
        session_hint: Option<&str>,
    ) -> Value {
        // Probe, login, and standalone RPCs have no interactive terminal.
        let terminal =
            !include_auth_elicitation && terminal_enabled && self.default_terminal_enabled();
        let mut caps = serde_json::Map::new();
        let mut auth = serde_json::Map::new();
        if terminal {
            auth.insert("terminal".to_string(), json!({}));
        }
        if include_auth_elicitation {
            auth.insert("_meta".to_string(), build_v2_auth_extension_meta());
            caps.insert("elicitation".to_string(), json!({ "form": {}, "url": {} }));
        } else {
            caps.insert("elicitation".to_string(), json!({ "form": {} }));
        }
        if !auth.is_empty() {
            caps.insert("auth".to_string(), Value::Object(auth));
        }
        caps.insert(
            "mcpTransports".to_string(),
            json!({ "acp": true, "http": true, "stdio": true }),
        );
        caps.insert(
            "session".to_string(),
            json!({
                "promptSuggestions": {},
                "commands": { "skill": {} },
            }),
        );
        let mut v2_meta = match build_v2_client_extension_meta() {
            Value::Object(m) => m,
            _ => serde_json::Map::new(),
        };
        if !include_auth_elicitation {
            v2_meta.insert(
                lody_meta_keys::ELICITATION.to_string(),
                json!({ "version": 1, "answerNotes": true }),
            );
        }
        caps.insert("_meta".to_string(), Value::Object(v2_meta));

        let v1_compat = self.v1_initialize_params_with_terminal(
            include_auth_elicitation,
            terminal_enabled,
            session_hint,
        );
        let mut root = serde_json::Map::new();
        root.insert("protocolVersion".to_string(), json!(2));
        root.insert(
            "info".to_string(),
            json!({
                "name": "lody",
                "title": "Lody",
                "version": "2.0.0",
            }),
        );
        root.insert("capabilities".to_string(), Value::Object(caps));
        if let Some(v1_caps) = v1_compat.get("clientCapabilities") {
            root.insert("clientCapabilities".to_string(), v1_caps.clone());
        }
        if let Some(v1_info) = v1_compat.get("clientInfo") {
            root.insert("clientInfo".to_string(), v1_info.clone());
        }
        if let Some(v1_meta) = v1_compat.get("_meta") {
            root.insert("_meta".to_string(), v1_meta.clone());
        }
        Value::Object(root)
    }

    pub(crate) fn update_config_options(&mut self, options: &[Value]) {
        self.config_options = options.to_vec();
    }

    pub(crate) fn live_config_options(&self) -> Vec<lody_ports::AcpLiveConfigOption> {
        self.config_options
            .iter()
            .filter_map(|opt| {
                let id = Self::config_option_id(opt)?.to_string();
                let current_value = opt.get("currentValue")?.clone();
                let category = opt
                    .get("category")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                Some(lody_ports::AcpLiveConfigOption {
                    id,
                    category,
                    current_value,
                })
            })
            .collect()
    }

    pub(crate) fn retain_config_option_value(&mut self, config_id: &str, value: &Value) {
        for opt in &mut self.config_options {
            let opt_id = Self::config_option_id(opt);
            let opt_cat = opt.get("category").and_then(Value::as_str);
            let matches_id = opt_id == Some(config_id);
            let matches_category = (config_id == "model" && opt_cat == Some("model"))
                || (config_id == "mode"
                    && (opt_cat == Some("mode")
                        || opt_cat == Some("_permission")
                        || opt_id == Some("permission_mode")));
            if (matches_id || matches_category)
                && let Some(obj) = opt.as_object_mut()
            {
                obj.insert("currentValue".to_string(), value.clone());
            }
        }
    }

    pub(crate) fn find_config_option_by_category(&self, category: &str) -> Option<&Value> {
        self.config_options.iter().find(|opt| {
            let opt_cat = opt.get("category").and_then(Value::as_str);
            let opt_id = Self::config_option_id(opt);
            opt_cat == Some(category)
                || opt_id == Some(category)
                || (category == "mode"
                    && (opt_cat == Some("_permission") || opt_id == Some("permission_mode")))
                || (category == "thought_level"
                    && matches!(
                        opt_id,
                        Some("thought_level" | "reasoning_effort" | "effort" | "thinking")
                    ))
        })
    }

    pub(crate) fn config_option_select_values(opt: &Value) -> Vec<String> {
        let Some(arr) = opt.get("options").and_then(Value::as_array) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for entry in arr {
            if let Some(children) = entry.get("options").and_then(Value::as_array) {
                for child in children {
                    if let Some(v) = child.get("value").and_then(Value::as_str) {
                        out.push(v.to_string());
                    }
                }
            } else if let Some(v) = entry.get("value").and_then(Value::as_str) {
                out.push(v.to_string());
            }
        }
        out
    }

    pub(crate) fn has_config_option(&self, config_id: &str) -> bool {
        self.config_options
            .iter()
            .any(|opt| Self::config_option_id(opt) == Some(config_id))
    }

    pub(crate) fn config_option_has_select_choice(opt: &Value, choice_value: &str) -> bool {
        let Some(arr) = opt.get("options").and_then(Value::as_array) else {
            return false;
        };
        arr.iter().any(|entry| {
            if let Some(children) = entry.get("options").and_then(Value::as_array) {
                children
                    .iter()
                    .any(|c| c.get("value").and_then(Value::as_str) == Some(choice_value))
            } else {
                entry.get("value").and_then(Value::as_str) == Some(choice_value)
            }
        })
    }

    pub(crate) fn config_option_id(opt: &Value) -> Option<&str> {
        opt.get("id")
            .or_else(|| opt.get("configId"))
            .and_then(Value::as_str)
    }

    pub(crate) fn update_current_mode(&mut self, mode_id: &str) {
        self.retain_config_option_value("mode", &json!(mode_id));
    }

    pub(crate) fn auto_permission_outcome(&self, request: &Value, pending: bool) -> Option<Value> {
        if self.provider_id == ProviderId::Grok {
            return grok::auto_permission_outcome(&self.config_options, request, pending);
        }
        None
    }

    /// Runs the provider-specific notification pipeline over a single `session/update` payload.
    /// Returns zero, one, or multiple normalized `update` objects to emit in order.
    pub(crate) fn transform_session_update(
        &mut self,
        session_id: &str,
        update: &Value,
    ) -> Vec<Value> {
        if self.provider_id == ProviderId::Devin && self.devin.should_drop_update(update) {
            return Vec::new();
        }

        let mut prefix = Vec::new();
        if self.provider_id == ProviderId::Codex {
            let (handled, synth) = self.codex.handle_session_info_retry(session_id, update);
            if handled {
                if let Some(s) = synth {
                    prefix.push(s);
                }
                return prefix;
            }
            if let Some((_, recovered)) = self.codex.check_recovery(update) {
                prefix.push(recovered);
            }
        }

        if self.provider_id == ProviderId::Antigravity {
            let kind = update
                .get("sessionUpdate")
                .or_else(|| update.get("type"))
                .and_then(Value::as_str)
                .unwrap_or("");
            match self.antigravity.translate(kind, update) {
                antigravity::PlanTranslation::Drop => return prefix,
                antigravity::PlanTranslation::Plan(entries) => {
                    prefix.push(json!({
                        "sessionUpdate": "plan",
                        "entries": entries,
                    }));
                    return prefix;
                }
                antigravity::PlanTranslation::Pass(normalized) => {
                    prefix.push(normalized);
                    return prefix;
                }
            }
        }

        prefix.push(update.clone());
        prefix
    }

    pub(crate) fn flush_turn_end(&mut self) -> Vec<Value> {
        if self.provider_id == ProviderId::Antigravity {
            self.antigravity.clear();
        }
        if self.provider_id == ProviderId::Codex
            && let Some((_, completed)) = self.codex.complete_active()
        {
            return vec![completed];
        }
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_id_resolve_rejects_custom_spoofing_and_legacy_antigravity_acp() {
        assert_eq!(
            ProviderId::resolve("builtin", "antigravity", None),
            ProviderId::Antigravity
        );
        assert_eq!(
            ProviderId::resolve("custom", "my-agy", Some("Antigravity ACP Server")),
            ProviderId::Antigravity
        );
        assert_eq!(
            ProviderId::resolve("registry", "antigravity-acp", Some("antigravity-acp")),
            ProviderId::Generic
        );
        assert_eq!(
            ProviderId::resolve("custom", "antigravity", None),
            ProviderId::Generic
        );
        assert_eq!(
            ProviderId::resolve("custom", "grok", None),
            ProviderId::Generic
        );
        assert_eq!(
            ProviderId::resolve("custom", "codex", None),
            ProviderId::Generic
        );
        assert_eq!(
            ProviderId::resolve("custom", "devin", None),
            ProviderId::Generic
        );
        assert_eq!(
            ProviderId::resolve("builtin", "grok", None),
            ProviderId::Grok
        );
        assert_eq!(
            ProviderId::resolve("registry", "codex-acp", None),
            ProviderId::Codex
        );
        assert_eq!(
            ProviderId::resolve("builtin", "kimi", None),
            ProviderId::Kimi
        );
        assert_eq!(ProviderId::resolve("builtin", "pi", None), ProviderId::Pi);
    }

    #[test]
    fn grok_disables_terminal_and_omits_v2_auth_terminal() {
        let grok = ProviderQuirks::from_adapter_id("builtin:grok");
        let v1 = grok.v1_initialize_params(true, Some("sess-1"));
        assert_eq!(v1["clientCapabilities"]["terminal"], false);
        assert_eq!(v1["clientCapabilities"]["auth"]["terminal"], false);
        assert_eq!(v1["_meta"]["clientIdentifier"], "lody:sess-1");

        let v2 = grok.v2_initialize_params(true, Some("sess-1"));
        assert!(v2["capabilities"]["auth"].get("terminal").is_none());
        assert_eq!(v2["clientCapabilities"]["terminal"], false);

        let claude = ProviderQuirks::from_adapter_id("builtin:claude");
        let claude_v2 = claude.v2_initialize_params(false, None);
        assert!(claude_v2["capabilities"]["auth"]["terminal"].is_object());
        assert_eq!(claude_v2["clientCapabilities"]["terminal"], true);

        let mini = ProviderQuirks::from_adapter_id("builtin:minimax");
        let probe = mini.v2_initialize_params(true, None);
        assert!(probe["capabilities"]["auth"].get("terminal").is_none());
        assert_eq!(probe["clientCapabilities"]["auth"]["terminal"], false);
        assert_eq!(probe["clientCapabilities"]["terminal"], false);
        assert!(probe["capabilities"]["elicitation"]["url"].is_object());
    }

    #[test]
    fn antigravity_tracker_respects_256_cap_and_run_update_steps_title() {
        let mut tracker = antigravity::AntigravityPlanTracker::new();
        for i in 0..260 {
            let update = json!({
                "sessionUpdate": "tool_call",
                "toolCallId": format!("tc-{i}"),
                "title": "Run update_steps",
                "status": "in_progress",
                "rawInput": { "steps": [{ "title": format!("Step {i}"), "status": "in_progress" }] }
            });
            match tracker.translate("tool_call", &update) {
                antigravity::PlanTranslation::Plan(entries) => {
                    assert_eq!(entries[0]["priority"], "medium");
                    assert_eq!(entries[0]["status"], "in_progress");
                }
                other => panic!("expected Plan for {i}, got {other:?}"),
            }
        }
        // tc-0..tc-3 evicted by 256 cap, tc-4 still tracked -> identical update drops.
        let dup_4 = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tc-4",
            "status": "in_progress",
            "rawInput": { "steps": [{ "title": "Step 4", "status": "in_progress" }] }
        });
        assert!(matches!(
            tracker.translate("tool_call_update", &dup_4),
            antigravity::PlanTranslation::Drop
        ));

        let dup_0 = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tc-0",
            "status": "in_progress",
            "rawInput": { "steps": [{ "title": "Step 0", "status": "in_progress" }] }
        });
        assert!(matches!(
            tracker.translate("tool_call_update", &dup_0),
            antigravity::PlanTranslation::Pass(_)
        ));
    }

    #[test]
    fn replays_all_synthetic_provider_quirks_jsonl_fixtures() {
        let parse_rows = |raw: &str| -> Vec<(Value, Vec<Value>)> {
            raw.lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .map(|line| {
                    let v: Value = serde_json::from_str(line).expect("valid fixture json");
                    let inp = v["in"].clone();
                    let out = v["out"].as_array().expect("out array").clone();
                    (inp, out)
                })
                .collect()
        };

        for (adapter_id, raw) in [
            (
                "builtin:devin",
                include_str!(
                    "../../../../../../packages/shared/src/acp/__fixtures__/provider-quirks/devin.jsonl"
                ),
            ),
            (
                "builtin:antigravity",
                include_str!(
                    "../../../../../../packages/shared/src/acp/__fixtures__/provider-quirks/antigravity.jsonl"
                ),
            ),
            (
                "builtin:codex",
                include_str!(
                    "../../../../../../packages/shared/src/acp/__fixtures__/provider-quirks/codex.jsonl"
                ),
            ),
        ] {
            let mut quirks = ProviderQuirks::from_adapter_id(adapter_id);
            for (idx, (inp, expected_out)) in parse_rows(raw).into_iter().enumerate() {
                let sid = inp["sessionId"].as_str().expect("sessionId");
                let actual_updates = quirks.transform_session_update(sid, &inp["update"]);
                let actual_notifications: Vec<Value> = actual_updates
                    .into_iter()
                    .map(|u| json!({ "sessionId": sid, "update": u }))
                    .collect();
                assert_eq!(
                    actual_notifications, expected_out,
                    "fixture mismatch for {adapter_id} row {idx}"
                );
            }
        }

        let grok_raw = include_str!(
            "../../../../../../packages/shared/src/acp/__fixtures__/provider-quirks/grok.jsonl"
        );
        let mut grok_quirks = ProviderQuirks::from_adapter_id("builtin:grok");
        for (idx, (inp, expected_out)) in parse_rows(grok_raw).into_iter().enumerate() {
            let config_options = inp["configOptions"].as_array().expect("configOptions");
            let pending = inp["pending"].as_bool().expect("pending");
            grok_quirks.update_config_options(config_options);
            let actual: Vec<Value> = grok_quirks
                .auto_permission_outcome(&inp["request"], pending)
                .into_iter()
                .collect();
            assert_eq!(actual, expected_out, "grok fixture mismatch row {idx}");
        }
    }
}

/// Some adapters report missing configuration as an internal JSON-RPC failure.
pub(crate) fn normalize_open_error(
    adapter: &str,
    failure: lody_ports::AcpFailure,
) -> lody_ports::AcpFailure {
    use lody_ports::AcpFailure;
    if adapter == "builtin:pi"
        && let AcpFailure::AgentRpc {
            method, code, data, ..
        } = &failure
        && matches!(
            method.as_str(),
            "session/new" | "session/options" | "session/load" | "session/resume"
        )
        && kimi_pi::missing_pi_credentials(*code, data.as_ref())
    {
        return AcpFailure::AuthRequired {
            method_hint: None,
            detail: kimi_pi::PI_MODEL_SETUP.to_owned(),
        };
    }
    failure
}

#[cfg(test)]
mod pi_setup_tests {
    use super::*;
    use lody_ports::AcpFailure;

    #[test]
    fn pi_missing_model_is_actionable_without_forwarding_agent_details() {
        let err = |method, details: &str| {
            AcpFailure::from_rpc_error(
                method,
                -32603,
                "Internal error",
                Some(json!({"details":details})),
            )
        };
        let details = "Pi has no configured model. Run pi /login or add provider API keys. private diagnostic";
        for method in ["session/new", "session/options"] {
            assert!(
                matches!(normalize_open_error("builtin:pi", err(method, details)),
                AcpFailure::AuthRequired { detail, .. } if detail == kimi_pi::PI_MODEL_SETUP)
            );
        }
        for (agent, method, detail) in [
            ("custom:pi", "session/new", details),
            ("builtin:pi", "session/prompt", details),
            ("builtin:pi", "session/new", "Initialization failed"),
        ] {
            assert!(matches!(
                normalize_open_error(agent, err(method, detail)),
                AcpFailure::AgentRpc { .. }
            ));
        }
    }
}
