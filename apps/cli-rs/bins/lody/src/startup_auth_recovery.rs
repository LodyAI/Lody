use lody_backend::{
    CLI_EXIT_CODE_AUTH_FAILURE, CLI_EXIT_CODE_RETRYABLE_STARTUP, ExplicitCredentialRevocation,
    RejectedCredentialCleanupResult, clear_rejected_cloud_credentials,
};
use lody_env::HostEnv;
use std::path::Path;

/// Exit code and human-readable reason for startup auth recovery,
/// matching `apps/cli/src/commands/start-auth-recovery.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct RejectedCredentialRecovery {
    pub(crate) exit_code: u8,
    pub(crate) reason: &'static str,
}

pub(crate) fn is_electron_managed_host(host_env: &HostEnv) -> bool {
    if host_env
        .local_supervisor_identity()
        .is_some_and(|id| id.launch_mode == "electron")
    {
        return true;
    }
    host_env.is_electron_bootstrap()
}

pub(crate) fn auth_failure_exit_code_for_host(host_env: &HostEnv) -> u8 {
    if host_env.local_supervisor_identity().is_some() {
        CLI_EXIT_CODE_AUTH_FAILURE as u8
    } else {
        1
    }
}

pub(crate) fn resolve_bootstrap_login_failure(
    electron_managed: bool,
    auth_failure_exit_code: u8,
) -> RejectedCredentialRecovery {
    if electron_managed {
        return RejectedCredentialRecovery {
            exit_code: CLI_EXIT_CODE_RETRYABLE_STARTUP as u8,
            reason: "Electron bootstrap failed; request fresh supervisor preparation",
        };
    }
    RejectedCredentialRecovery {
        exit_code: auth_failure_exit_code,
        reason: "Electron bootstrap login failed",
    }
}

pub(crate) fn resolve_rejected_credential_recovery(
    cleanup: RejectedCredentialCleanupResult,
    electron_managed: bool,
    auth_failure_exit_code: u8,
) -> RejectedCredentialRecovery {
    match cleanup {
        RejectedCredentialCleanupResult::NotCurrent => RejectedCredentialRecovery {
            exit_code: CLI_EXIT_CODE_RETRYABLE_STARTUP as u8,
            reason: "CLI credential was rotated by another process",
        },
        RejectedCredentialCleanupResult::Failed => RejectedCredentialRecovery {
            exit_code: auth_failure_exit_code,
            reason: "failed to clear rejected CLI credential",
        },
        RejectedCredentialCleanupResult::Cleared if electron_managed => {
            RejectedCredentialRecovery {
                exit_code: CLI_EXIT_CODE_RETRYABLE_STARTUP as u8,
                reason: "rejected CLI credential cleared; request fresh Electron bootstrap session",
            }
        }
        RejectedCredentialCleanupResult::Cleared => RejectedCredentialRecovery {
            exit_code: auth_failure_exit_code,
            reason: "CLI credential rejected; run `lody login`",
        },
    }
}

pub(crate) fn recover_rejected_startup_credential(
    data_dir: &Path,
    revocation: &ExplicitCredentialRevocation,
    paired_workspace: bool,
    electron_managed: bool,
    auth_failure_exit_code: u8,
) -> RejectedCredentialRecovery {
    if paired_workspace {
        return RejectedCredentialRecovery {
            exit_code: auth_failure_exit_code,
            reason: "Machine access revoked; pair again",
        };
    }
    let cleanup = clear_rejected_cloud_credentials(data_dir, revocation);
    resolve_rejected_credential_recovery(cleanup, electron_managed, auth_failure_exit_code)
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::PortError;
    use std::fs;

    fn revoked_proof(token: &str) -> ExplicitCredentialRevocation {
        ExplicitCredentialRevocation::from_port_error(token, &PortError::auth_revoked("revoked"))
            .expect("explicit revocation proof")
    }

    #[test]
    fn compare_and_clear_removes_only_matching_rejected_credential() {
        let dir = tempfile::tempdir().expect("tempdir");
        let creds_path = dir.path().join("credentials.json");
        fs::write(&creds_path, r#"{"token":"tok_old"}"#).expect("write old creds");

        // Mismatched token (credential already rotated) -> preserve file and exit 44.
        let rotated = recover_rejected_startup_credential(
            dir.path(),
            &revoked_proof("tok_stale"),
            false,
            false,
            2,
        );
        assert_eq!(rotated.exit_code, CLI_EXIT_CODE_RETRYABLE_STARTUP as u8);
        assert!(creds_path.exists());

        // Matching token in electron-managed mode -> clear file and exit 44.
        let cleared_electron = recover_rejected_startup_credential(
            dir.path(),
            &revoked_proof("tok_old"),
            false,
            true,
            2,
        );
        assert_eq!(
            cleared_electron.exit_code,
            CLI_EXIT_CODE_RETRYABLE_STARTUP as u8
        );
        assert!(!creds_path.exists());

        // Matching token in standalone daemon mode -> clear file and exit auth_failure_exit_code.
        fs::write(&creds_path, r#"{"token":"tok_bad"}"#).expect("write bad creds");
        let cleared_daemon = recover_rejected_startup_credential(
            dir.path(),
            &revoked_proof("tok_bad"),
            false,
            false,
            2,
        );
        assert_eq!(cleared_daemon.exit_code, 2);
        assert!(!creds_path.exists());
    }

    #[test]
    fn paired_workspace_and_bootstrap_failure_exit_codes_match_ts() {
        let dir = tempfile::tempdir().expect("tempdir");
        let creds_path = dir.path().join("credentials.json");
        fs::write(&creds_path, r#"{"token":"tok_keep"}"#).expect("write creds");

        let paired = recover_rejected_startup_credential(
            dir.path(),
            &revoked_proof("tok_keep"),
            true,
            true,
            2,
        );
        assert_eq!(paired.exit_code, 2);
        assert!(creds_path.exists());

        assert_eq!(
            resolve_bootstrap_login_failure(true, 2).exit_code,
            CLI_EXIT_CODE_RETRYABLE_STARTUP as u8
        );
        assert_eq!(resolve_bootstrap_login_failure(false, 2).exit_code, 2);
        assert_eq!(
            resolve_rejected_credential_recovery(RejectedCredentialCleanupResult::Failed, true, 2)
                .exit_code,
            2
        );
    }
}
