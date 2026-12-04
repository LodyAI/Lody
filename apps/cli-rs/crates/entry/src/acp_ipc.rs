use lody_app::{
    AcpAuthMethodSummary, AcpAuthenticateOutcome, AcpAuthenticationProgress,
    AcpBinaryInstallOutcome, AcpBinaryProgress, AcpBinaryStatus, AcpCapabilityRefreshOutcome,
};
use serde_json::{Map, Value, json};

pub(crate) fn format_acp_binary_status_response(machine_id: &str, st: &AcpBinaryStatus) -> Value {
    let mut obj = Map::new();
    obj.insert(
        "type".to_string(),
        json!("machine/acp-binary-status_response"),
    );
    obj.insert("machineId".to_string(), json!(machine_id));
    obj.insert("agentType".to_string(), json!(st.agent_type));
    obj.insert("success".to_string(), json!(st.error.is_none()));
    obj.insert("status".to_string(), json!(st.status));
    if let Some(v) = &st.command {
        obj.insert("command".to_string(), json!(v));
    }
    if let Some(v) = &st.install_path {
        obj.insert("installPath".to_string(), json!(v));
    }
    if let Some(v) = &st.platform_arch {
        obj.insert("platformArch".to_string(), json!(v));
    }
    if let Some(v) = &st.version {
        obj.insert("version".to_string(), json!(v));
    }
    if let Some(v) = &st.current {
        obj.insert("current".to_string(), json!(v));
    }
    if let Some(v) = &st.required {
        obj.insert("required".to_string(), json!(v));
    }
    if let Some(v) = &st.error {
        obj.insert("error".to_string(), json!(v));
    }
    Value::Object(obj)
}

pub(crate) fn format_acp_binary_progress_response(
    machine_id: &str,
    prog: &AcpBinaryProgress,
) -> Value {
    let mut obj = Map::new();
    obj.insert("type".to_string(), json!("machine/acp-binary-progress"));
    obj.insert("machineId".to_string(), json!(machine_id));
    obj.insert("agentType".to_string(), json!(prog.agent_type));
    obj.insert("status".to_string(), json!(prog.status));
    if let Some(v) = prog.downloaded_bytes {
        obj.insert("downloadedBytes".to_string(), json!(v));
    }
    if let Some(v) = prog.total_bytes {
        obj.insert("totalBytes".to_string(), json!(v));
    }
    if let Some(v) = prog.percent {
        obj.insert("percent".to_string(), json!(v));
    }
    if let Some(v) = &prog.platform_arch {
        obj.insert("platformArch".to_string(), json!(v));
    }
    if let Some(v) = &prog.version {
        obj.insert("version".to_string(), json!(v));
    }
    if let Some(v) = &prog.current {
        obj.insert("current".to_string(), json!(v));
    }
    if let Some(v) = &prog.required {
        obj.insert("required".to_string(), json!(v));
    }
    if let Some(v) = &prog.command {
        obj.insert("command".to_string(), json!(v));
    }
    if let Some(v) = &prog.error {
        obj.insert("error".to_string(), json!(v));
    }
    Value::Object(obj)
}

pub(crate) fn format_acp_binary_install_response(
    machine_id: &str,
    out: &AcpBinaryInstallOutcome,
) -> Value {
    let mut obj = Map::new();
    obj.insert(
        "type".to_string(),
        json!("machine/acp-binary-install_response"),
    );
    obj.insert("machineId".to_string(), json!(machine_id));
    obj.insert("agentType".to_string(), json!(out.agent_type));
    obj.insert("success".to_string(), json!(out.success));
    if let Some(v) = &out.command {
        obj.insert("command".to_string(), json!(v));
    }
    if let Some(v) = &out.install_path {
        obj.insert("installPath".to_string(), json!(v));
    }
    if let Some(v) = &out.version {
        obj.insert("version".to_string(), json!(v));
    }
    if let Some(v) = &out.error {
        obj.insert("error".to_string(), json!(v));
    }
    Value::Object(obj)
}

pub(crate) fn format_acp_auth_method_summary(m: &AcpAuthMethodSummary) -> Value {
    let mut obj = Map::new();
    let method_type = match m.method_type.as_deref() {
        Some("env_var") => "env_var",
        Some("terminal") => "terminal",
        _ => "agent",
    };
    obj.insert("type".to_string(), json!(method_type));
    if !m.id.trim().is_empty() {
        obj.insert("id".to_string(), json!(m.id));
    }
    if !m.name.trim().is_empty() {
        obj.insert("name".to_string(), json!(m.name));
    }
    if let Some(v) = &m.description
        && !v.trim().is_empty()
    {
        obj.insert("description".to_string(), json!(v));
    }
    if let Some(args) = &m.args {
        obj.insert("args".to_string(), json!(args));
    }
    Value::Object(obj)
}

pub(crate) fn format_acp_capabilities_refresh_response(
    machine_id: &str,
    out: &AcpCapabilityRefreshOutcome,
) -> Value {
    let cli_type = match out.cli_type.as_str() {
        "builtin" | "registry" | "custom" => out.cli_type.as_str(),
        _ => "builtin",
    };
    let agent_type = if out.agent_type.trim().is_empty() {
        "custom"
    } else {
        out.agent_type.as_str()
    };
    let mut obj = Map::new();
    obj.insert(
        "type".to_string(),
        json!("machine/acp-capabilities-refresh_response"),
    );
    obj.insert("machineId".to_string(), json!(machine_id));
    obj.insert("configId".to_string(), json!(out.config_id));
    obj.insert("cliType".to_string(), json!(cli_type));
    obj.insert("agentType".to_string(), json!(agent_type));
    obj.insert("success".to_string(), json!(out.success));
    obj.insert("modes".to_string(), json!(out.modes));
    obj.insert("models".to_string(), json!(out.models));
    if out.success || !out.config_options.is_empty() {
        let summaries: Vec<Value> = out
            .config_options
            .iter()
            .map(|opt| {
                let mut item = Map::new();
                item.insert("id".to_string(), json!(opt.id));
                item.insert("name".to_string(), json!(opt.name));
                if let Some(cat) = &opt.category {
                    item.insert("category".to_string(), json!(cat));
                }
                item.insert("optionCount".to_string(), json!(opt.options.len()));
                Value::Object(item)
            })
            .collect();
        obj.insert("configOptions".to_string(), Value::Array(summaries));
    }
    if !out.available_commands.is_empty() {
        obj.insert("availableCommands".to_string(), json!(out.available_commands));
    }
    if out.auth_required {
        obj.insert("authRequired".to_string(), json!(true));
    }
    if !out.auth_methods.is_empty() {
        obj.insert(
            "authMethods".to_string(),
            Value::Array(
                out.auth_methods
                    .iter()
                    .map(format_acp_auth_method_summary)
                    .collect(),
            ),
        );
    }
    if let Some(v) = &out.error {
        obj.insert("error".to_string(), json!(v));
    }
    Value::Object(obj)
}

pub(crate) fn format_acp_authentication_progress(
    machine_id: &str,
    prog: &AcpAuthenticationProgress,
) -> Value {
    let agent_type = if prog.agent_type.trim().is_empty() {
        "custom"
    } else {
        prog.agent_type.as_str()
    };
    let mut obj = Map::new();
    obj.insert(
        "type".to_string(),
        json!("machine/acp-authentication-progress"),
    );
    obj.insert("machineId".to_string(), json!(machine_id));
    obj.insert("requestId".to_string(), json!(prog.request_id));
    obj.insert("agentType".to_string(), json!(agent_type));
    obj.insert("status".to_string(), json!(prog.status));
    if let Some(v) = &prog.stream
        && matches!(v.as_str(), "stdout" | "stderr")
    {
        obj.insert("stream".to_string(), json!(v));
    }
    if let Some(v) = &prog.authorization_url
        && !v.is_empty()
    {
        obj.insert("authorizationUrl".to_string(), json!(v));
    }
    if let Some(v) = &prog.user_code
        && !v.is_empty()
        && v.len() <= 128
    {
        obj.insert("userCode".to_string(), json!(v));
    }
    if let Some(v) = prog.accepts_authorization_code {
        obj.insert("acceptsAuthorizationCode".to_string(), json!(v));
    }
    if let Some(ms) = &prog.auth_methods {
        obj.insert(
            "authMethods".to_string(),
            Value::Array(ms.iter().map(format_acp_auth_method_summary).collect()),
        );
    }
    if let Some(v) = &prog.interaction_id {
        obj.insert("interactionId".to_string(), json!(v));
    }
    if let Some(v) = &prog.message {
        obj.insert("message".to_string(), json!(v));
    }
    if let Some(v) = &prog.form {
        obj.insert("form".to_string(), v.clone());
    }
    if let Some(v) = prog.expires_in_seconds
        && v > 0
    {
        obj.insert("expiresInSeconds".to_string(), json!(v));
    }
    if let Some(v) = &prog.runtime_name
        && !v.trim().is_empty()
    {
        obj.insert("runtimeName".to_string(), json!(v));
    }
    if let Some(v) = &prog.runtime_phase {
        obj.insert("runtimePhase".to_string(), json!(v));
    }
    if let Some(v) = prog.runtime_percent
        && v <= 100
    {
        obj.insert("runtimePercent".to_string(), json!(v));
    }
    if let Some(v) = &prog.output {
        obj.insert("output".to_string(), json!(v));
    }
    if let Some(v) = &prog.error {
        obj.insert("error".to_string(), json!(v));
    }
    Value::Object(obj)
}

pub(crate) fn format_acp_authenticate_response(
    machine_id: &str,
    out: &AcpAuthenticateOutcome,
) -> Value {
    let agent_type = if out.agent_type.trim().is_empty() {
        "custom"
    } else {
        out.agent_type.as_str()
    };
    let mut obj = Map::new();
    obj.insert(
        "type".to_string(),
        json!("machine/acp-authenticate_response"),
    );
    obj.insert("machineId".to_string(), json!(machine_id));
    obj.insert("requestId".to_string(), json!(out.request_id));
    obj.insert("agentType".to_string(), json!(agent_type));
    obj.insert("success".to_string(), json!(out.success));
    obj.insert("disposition".to_string(), json!(out.disposition));
    if let Some(v) = out.capabilities_refreshed {
        obj.insert("capabilitiesRefreshed".to_string(), json!(v));
    }
    if let Some(v) = out.auth_required {
        obj.insert("authRequired".to_string(), json!(v));
    }
    if let Some(ms) = &out.auth_methods {
        obj.insert(
            "authMethods".to_string(),
            Value::Array(ms.iter().map(format_acp_auth_method_summary).collect()),
        );
    }
    if let Some(v) = &out.error {
        obj.insert("error".to_string(), json!(v));
    }
    Value::Object(obj)
}
