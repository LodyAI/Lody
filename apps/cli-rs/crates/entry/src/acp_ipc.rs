use lody_app::{
    AcpAuthMethodSummary, AcpAuthenticateOutcome, AcpAuthenticationProgress,
    AcpBinaryInstallOutcome, AcpBinaryProgress, AcpBinaryStatus, AcpCapabilityRefreshOutcome,
};
use lody_wire::{
    AcpConfigOptionBriefWire, MachineAcpAuthenticateResponse,
    MachineAcpAuthenticationProgressEvent, MachineAcpBinaryInstallResponse,
    MachineAcpBinaryProgressEvent, MachineAcpBinaryRuntimeUpdate, MachineAcpBinaryStatusResponse,
    MachineAcpCapabilitiesRefreshResponse,
};
use serde_json::Value;

fn to_value_or_null<T: serde::Serialize>(val: &T) -> Value {
    serde_json::to_value(val).unwrap_or(Value::Null)
}

pub(crate) fn format_acp_binary_status_response(
    machine_id: &str,
    st: &AcpBinaryStatus,
    include_runtime_update: bool,
) -> Value {
    let runtime_update = if include_runtime_update {
        st.runtime_update
            .as_ref()
            .map(|ru| MachineAcpBinaryRuntimeUpdate {
                target_version: ru.target_version.clone(),
                phase: ru.phase.clone(),
                percent: ru.percent,
            })
    } else {
        None
    };
    to_value_or_null(&MachineAcpBinaryStatusResponse {
        kind: "machine/acp-binary-status_response".to_string(),
        machine_id: machine_id.to_string(),
        agent_type: st.agent_type.clone(),
        success: st.error.is_none(),
        status: st.status.clone(),
        command: st.command.clone(),
        platform_arch: st.platform_arch.clone(),
        install_path: st.install_path.clone(),
        version: st.version.clone(),
        runtime_update,
        current: st.current.clone(),
        required: st.required.clone(),
        error: st.error.clone(),
    })
}

pub(crate) fn format_acp_binary_progress_response(
    machine_id: &str,
    prog: &AcpBinaryProgress,
) -> Value {
    to_value_or_null(&MachineAcpBinaryProgressEvent {
        kind: "machine/acp-binary-progress".to_string(),
        machine_id: machine_id.to_string(),
        agent_type: prog.agent_type.clone(),
        status: prog.status.clone(),
        downloaded_bytes: prog.downloaded_bytes,
        total_bytes: prog.total_bytes,
        percent: prog.percent.map(f64::from),
        platform_arch: prog.platform_arch.clone(),
        version: prog.version.clone(),
        current: prog.current.clone(),
        required: prog.required.clone(),
        command: prog.command.clone(),
        error: prog.error.clone(),
        config_id: None,
        model_id: None,
        model_name: None,
        model_index: None,
        model_count: None,
    })
}

pub(crate) fn format_acp_binary_install_response(
    machine_id: &str,
    out: &AcpBinaryInstallOutcome,
) -> Value {
    to_value_or_null(&MachineAcpBinaryInstallResponse {
        kind: "machine/acp-binary-install_response".to_string(),
        machine_id: machine_id.to_string(),
        agent_type: out.agent_type.clone(),
        success: out.success,
        command: out.command.clone(),
        install_path: out.install_path.clone(),
        version: out.version.clone(),
        error: out.error.clone(),
    })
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
    let config_options = if out.success || !out.config_options.is_empty() {
        Some(
            out.config_options
                .iter()
                .map(|opt| AcpConfigOptionBriefWire {
                    id: opt.id.clone(),
                    name: opt.name.clone(),
                    category: opt.category.clone(),
                    option_count: opt.options.len(),
                })
                .collect(),
        )
    } else {
        None
    };
    let available_commands =
        (!out.available_commands.is_empty()).then(|| out.available_commands.clone());
    let auth_methods = (!out.auth_methods.is_empty()).then(|| {
        out.auth_methods
            .iter()
            .map(AcpAuthMethodSummary::normalized)
            .collect()
    });

    to_value_or_null(&MachineAcpCapabilitiesRefreshResponse {
        kind: "machine/acp-capabilities-refresh_response".to_string(),
        machine_id: machine_id.to_string(),
        config_id: out.config_id.clone(),
        cli_type: cli_type.to_string(),
        agent_type: agent_type.to_string(),
        success: out.success,
        modes: Some(out.modes.clone()),
        default_mode_id: None,
        models: Some(out.models.clone()),
        default_model_id: None,
        commands: None,
        available_commands,
        config_options,
        config_options_by_model: None,
        auth_required: out.auth_required.then_some(true),
        auth_methods,
        error: out.error.clone(),
    })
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
    to_value_or_null(&MachineAcpAuthenticationProgressEvent {
        kind: "machine/acp-authentication-progress".to_string(),
        machine_id: machine_id.to_string(),
        request_id: prog.request_id.clone(),
        agent_type: agent_type.to_string(),
        status: prog.status.clone(),
        stream: prog
            .stream
            .as_ref()
            .filter(|v| matches!(v.as_str(), "stdout" | "stderr"))
            .cloned(),
        authorization_url: prog
            .authorization_url
            .as_ref()
            .filter(|v| !v.is_empty())
            .cloned(),
        user_code: prog
            .user_code
            .as_ref()
            .filter(|v| !v.is_empty() && v.len() <= 128)
            .cloned(),
        accepts_authorization_code: prog.accepts_authorization_code,
        auth_methods: prog
            .auth_methods
            .as_ref()
            .map(|ms| ms.iter().map(AcpAuthMethodSummary::normalized).collect()),
        interaction_id: prog.interaction_id.clone(),
        message: prog.message.clone(),
        form: prog.form.clone(),
        expires_in_seconds: prog.expires_in_seconds.filter(|v| *v > 0),
        runtime_name: prog
            .runtime_name
            .as_ref()
            .filter(|v| !v.trim().is_empty())
            .cloned(),
        runtime_phase: prog.runtime_phase.clone(),
        runtime_percent: prog.runtime_percent.filter(|v| *v <= 100).map(f64::from),
        output: prog.output.clone(),
        error: prog.error.clone(),
    })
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
    to_value_or_null(&MachineAcpAuthenticateResponse {
        kind: "machine/acp-authenticate_response".to_string(),
        machine_id: machine_id.to_string(),
        request_id: out.request_id.clone(),
        agent_type: agent_type.to_string(),
        success: out.success,
        disposition: out.disposition.clone(),
        capabilities_refreshed: out.capabilities_refreshed,
        auth_required: out.auth_required,
        auth_methods: out
            .auth_methods
            .as_ref()
            .map(|ms| ms.iter().map(AcpAuthMethodSummary::normalized).collect()),
        error: out.error.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::format_acp_binary_status_response;
    use lody_app::AcpBinaryStatus;
    use lody_ports::AcpRuntimeUpdate;
    use serde_json::json;

    #[test]
    fn runtime_update_only_included_when_requested() {
        let status = AcpBinaryStatus {
            agent_type: "claude".to_string(),
            status: "installed".to_string(),
            command: Some("/bin/claude".to_string()),
            install_path: Some("/bin/claude".to_string()),
            platform_arch: Some("darwin-arm64".to_string()),
            version: Some("1.0.0".to_string()),
            runtime_update: Some(AcpRuntimeUpdate {
                target_version: "1.1.0".to_string(),
                phase: "downloading".to_string(),
                percent: Some(55),
            }),
            current: None,
            required: None,
            error: None,
        };

        let without = format_acp_binary_status_response("m1", &status, false);
        assert!(without.get("runtimeUpdate").is_none());

        let with = format_acp_binary_status_response("m1", &status, true);
        assert_eq!(
            with["runtimeUpdate"],
            json!({
                "targetVersion": "1.1.0",
                "phase": "downloading",
                "percent": 55,
            })
        );
    }
}
