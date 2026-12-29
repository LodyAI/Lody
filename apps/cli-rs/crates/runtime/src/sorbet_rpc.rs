//! `sorbet/*` requests from this machine's owner outside the encrypted gateway, and the
//! follow-up work after a Sorbet sign-in. Missing bundled-adapter errors are preserved
//! verbatim (they carry only the static adapter filename, no store paths, URLs, or keys);
//! all other failures carry the TS daemon's fixed messages.

use crate::DaemonRuntime;
use crate::sorbet_bridge::{
    execute_sorbet_control_command, unseal_sorbet_rpc_secrets, validate_sorbet_config_in_flock,
};
use lody_agent::{SorbetControlCommand, SorbetControlResult};
use lody_ports::{
    AcpFailure, MissingRuntime, PortError, PortErrorKind, PortResult, VerifiedPrincipal,
    WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::Value;

fn failure_message(method: &str) -> &'static str {
    if method.starts_with("sorbet/host-settings-") {
        "Sorbet host settings operation failed"
    } else if method.starts_with("sorbet/plugins-") {
        "Sorbet plugins operation failed"
    } else if method == "sorbet/credentials-list" {
        "Sorbet credentials operation failed"
    } else {
        "Sorbet provider operation failed"
    }
}

fn map_control_error(method: &str, err: PortError) -> PortError {
    if let Some(AcpFailure::RuntimeMissing(MissingRuntime::BundledAdapter { file })) =
        err.acp_failure()
    {
        lody_telemetry::tracing::warn!(
            method,
            kind = ?err.kind,
            adapter = %file,
            "sorbet request failed: bundled adapter missing"
        );
        return err;
    }
    lody_telemetry::tracing::warn!(
        method,
        kind = ?err.kind,
        code = err.code.as_str(),
        "sorbet request failed"
    );
    PortError::new(err.kind, failure_message(method))
}

pub(crate) fn control_sorbet(
    runtime: &DaemonRuntime,
    caller: &VerifiedPrincipal,
    workspace_id: &WorkspaceId,
    method: &str,
    params: &Value,
) -> PortResult<Value> {
    runtime.ensure_not_shutting_down()?;
    if !matches!(
        caller,
        VerifiedPrincipal::LocalHost { .. } | VerifiedPrincipal::ConnectedMember { .. }
    ) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Sorbet credentials scope mismatch",
        ));
    }
    let dp = runtime.data_plane.as_ref().ok_or_else(|| {
        PortError::new(
            PortErrorKind::Unavailable,
            "local data plane is not attached to runtime",
        )
    })?;
    let machine_id = &runtime.deps.machine_id;
    validate_sorbet_config_in_flock(dp.as_ref(), workspace_id, machine_id, method, params)
        .map_err(|err| PortError::new(err.kind, "Sorbet credentials configuration unavailable"))?;
    // Keys are only accepted through sign-in, so no request here may carry one.
    let secrets =
        unseal_sorbet_rpc_secrets(workspace_id, machine_id, method, "", params, |_| Ok(None))?;
    runtime
        .block_on_sync(
            "tokio runtime unavailable for Sorbet control",
            execute_sorbet_control_command(
                runtime.e2ee_gateway.sorbet_control(),
                &runtime.store_mirror_sink,
                workspace_id,
                method,
                params,
                secrets,
            ),
        )
        .map_err(|err| map_control_error(method, err))
}

/// Loads the models of a custom Provider that just got its key, before the caller probes
/// Sorbet, then publishes the changed store. The sign-in itself already succeeded.
pub(crate) fn after_sorbet_sign_in(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    method_id: Option<&str>,
) {
    let sorbet = runtime.e2ee_gateway.sorbet_control();
    let signed_in = method_id
        .and_then(|id| id.strip_prefix("sorbet:"))
        .and_then(|id| id.rsplit_once(':'))
        .map(|(provider_id, _)| provider_id.to_owned());
    runtime
        .block_on_sync("tokio runtime unavailable for Sorbet control", async {
            let listed = sorbet.execute(SorbetControlCommand::ProvidersList).await?;
            if let SorbetControlResult::ProvidersList { providers } = listed {
                // Without a method id the user chose from a list, so refresh every custom one.
                for provider in providers
                    .iter()
                    .filter(|p| signed_in.as_ref().is_none_or(|id| *id == p.id))
                {
                    sorbet
                        .execute(SorbetControlCommand::ProvidersRefresh {
                            provider_id: Some(provider.id.clone()),
                        })
                        .await
                        .log_warn_if_err("sorbet_rpc.refresh_custom_models");
                }
            }
            if let Some(mirror) = sorbet.read_store_mirror().await? {
                runtime
                    .store_mirror_sink
                    .sync_workspace_mirror(workspace_id, &mirror)?;
            }
            Ok(())
        })
        .log_warn_if_err("sorbet_rpc.after_sign_in");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn map_control_error_preserves_missing_bundled_adapter_and_scrubs_other_errors() {
        let missing = AcpFailure::RuntimeMissing(MissingRuntime::BundledAdapter {
            file: "sorbet-control.js".to_string(),
        });
        let original = PortError::from(missing.clone());
        let mapped = map_control_error("sorbet/credentials-list", original.clone());
        assert_eq!(mapped, original);
        assert_eq!(mapped.kind, PortErrorKind::Unavailable);
        assert!(mapped.message.contains("sorbet-control.js"));
        assert_eq!(mapped.acp_failure(), Some(&missing));

        let cases = [
            (
                "sorbet/host-settings-get",
                "Sorbet host settings operation failed",
            ),
            ("sorbet/plugins-scan", "Sorbet plugins operation failed"),
            (
                "sorbet/credentials-list",
                "Sorbet credentials operation failed",
            ),
            ("sorbet/providers-list", "Sorbet provider operation failed"),
        ];
        for (method, expected_message) in cases {
            let err = PortError::new(
                PortErrorKind::Unavailable,
                "secret sk-123 at /private/store/sorbet.json",
            );
            let mapped = map_control_error(method, err);
            assert_eq!(mapped.kind, PortErrorKind::Unavailable);
            assert_eq!(mapped.message, expected_message);
            assert!(!mapped.message.contains("sk-123"));
            assert!(!mapped.message.contains("/private/store"));
        }
    }
}
