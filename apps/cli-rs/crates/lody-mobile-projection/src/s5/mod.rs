//! Pure L1 Wave `S5` contract DTOs and helpers covering:
//! - 21 E2EE workflow & state event contracts (`e2ee*`, `e2eeStateChanged`),
//! - Collaboration & discovery RPC contracts,
//! - Schedules, settings, snooze presets, and status view command planning,
//! - Remote Code Collab file/diff RPC contracts & path traversal guards.

pub mod e2ee;
pub mod files;
pub mod ops;

pub use e2ee::*;
pub use files::*;
pub use ops::*;

use crate::s3_s4::{is_s3_s4_supported_method, s3_s4_supported_methods};

/// New JSON-RPC methods introduced in Wave `S5-A` (46 methods).
pub const S5_NEW_METHODS: [&str; 46] = [
    // 22 E2EE methods
    "e2eeStatus",
    "e2eeRefresh",
    "e2eeCreateWorkspace",
    "e2eeAutoPair",
    "e2eePairStart",
    "e2eePairPoll",
    "e2eePairListPending",
    "e2eePairApprove",
    "e2eeInviteCreate",
    "e2eeInviteJoin",
    "e2eeInviteListPending",
    "e2eeInviteDecide",
    "e2eeInviteRevoke",
    "e2eeMachineOffer",
    "e2eeMachineSharingList",
    "e2eeMachineSharingUpdate",
    "e2eeManageList",
    "e2eeLedgerHistory",
    "e2eeManageAction",
    "e2eeMemberRetire",
    "e2eeRecovery",
    "e2eeReplaceCheckpoint",
    // 10 Collab & Discovery methods
    "parentConversationCandidates",
    "mentionCatalog",
    "promptShortcuts",
    "conversationMarkdown",
    "conversationShareMessages",
    "sessionSharing",
    "sessionAutomation",
    "sessionPreview",
    "sessionWorkspacePath",
    "unlinkPullRequest",
    // 8 Settings & Schedules methods
    "schedules",
    "scheduleDetail",
    "scheduleCommand",
    "machineSettings",
    "projectSettings",
    "remoteSettings",
    "snoozePresets",
    "statusViewCommand",
    // 6 Code Collab remote file/diff RPC methods
    "listDir",
    "readFile",
    "readFileChunk",
    "fileDiff",
    "workspaceChanges",
    "turnDiff",
];

/// Agent provider and proposal methods the client answers beyond Wave `S5-A`.
pub const PROVIDER_PROPOSAL_METHODS: [&str; 6] = [
    "agentProviderOperation",
    "agentProviderDetail",
    "agentProviderProbe",
    "agentProviderAuth",
    "inspectProposal",
    "decideProposal",
];

/// Returns every runtime JSON-RPC method `hello` and `capabilities` advertise.
pub fn s5_supported_methods() -> Vec<String> {
    let mut methods = s3_s4_supported_methods();
    methods.extend(
        S5_NEW_METHODS
            .iter()
            .chain(PROVIDER_PROPOSAL_METHODS.iter())
            .map(|m| (*m).to_string()),
    );
    methods
}

/// Returns `true` if `method` is advertised by [`s5_supported_methods`].
pub fn is_s5_supported_method(method: &str) -> bool {
    is_s3_s4_supported_method(method)
        || S5_NEW_METHODS.contains(&method)
        || PROVIDER_PROPOSAL_METHODS.contains(&method)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn e2ee_recovery_secrets_cross_the_rpc_boundary_but_stay_out_of_debug() {
        let input: E2eeRecoveryParams = serde_json::from_value(serde_json::json!({
            "operation": "vaultRestore",
            "fileBase64": "synthetic-file",
            "password": "synthetic-password",
            "newPassword": "synthetic-new",
            "bundleJson": "synthetic-bundle"
        }))
        .expect("recovery request");
        let result = E2eeRecoveryResult {
            ok: true,
            recovery_file_b64: input.file_base64.clone(),
            bundle_json: input.bundle_json.clone(),
            ..Default::default()
        };
        assert!(!format!("{input:?} {result:?}").contains("synthetic-"));
        let wire = serde_json::to_value(result).expect("recovery response");
        assert_eq!(wire["recoveryFileB64"], "synthetic-file");
    }

    #[test]
    fn s5_supported_methods_contains_all_e2ee_ops_and_code_collab_without_duplicates() {
        let methods = s5_supported_methods();
        let unique: std::collections::BTreeSet<&str> = methods.iter().map(String::as_str).collect();
        assert_eq!(unique.len(), methods.len());
        assert_eq!(methods.len(), 40 + 46 + 6);
        for m in S5_NEW_METHODS
            .iter()
            .chain(PROVIDER_PROPOSAL_METHODS.iter())
        {
            assert!(is_s5_supported_method(m), "missing {m}");
        }
        assert!(!is_s5_supported_method("androidEmulatorControl"));
        assert!(!is_s5_supported_method("iosSimulatorControl"));
    }

    #[test]
    fn path_validation_rejects_traversal_and_nul() {
        assert!(validate_relative_file_path("../secret", false).is_err());
        assert!(validate_relative_file_path("src/../../etc/passwd", false).is_err());
        assert!(validate_relative_file_path("src\\main.rs", false).is_err());
        assert!(validate_relative_file_path("a\0b", false).is_err());
        assert!(validate_relative_file_path(".", false).is_err());
        assert_eq!(
            validate_relative_file_path("src/main.rs", false).expect("valid"),
            "src/main.rs"
        );
        assert_eq!(validate_relative_file_path("", true).expect("root"), "");
    }
}
