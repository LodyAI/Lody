use clap::Args;
use lody_app::{ApplicationService, PortError, PortErrorKind, PortResult};
use serde_json::{Value, json};
use std::fmt;
use std::fs;
use std::io::{self, Read as _, Write};
use std::path::Path;

const MAX_OFFER_BYTES: usize = 32_768;
const UNAVAILABLE: &str = "e2ee_pairing_unavailable";

/// Arguments for the headless encrypted workspace pairing command.
#[derive(Args, Clone, PartialEq, Eq)]
#[command(about = "Pair this machine with an encrypted workspace using a desktop offer")]
pub struct PairArgs {
    /// Signed desktop offer. Use "-" to read it from stdin.
    #[arg(long, visible_alias = "e2ee-offer", value_name = "TOKEN")]
    offer: String,
    /// Write JSON progress to stderr and a single JSON receipt to stdout.
    #[arg(long)]
    json: bool,
}

impl fmt::Debug for PairArgs {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PairArgs")
            .field("json", &self.json)
            .finish_non_exhaustive()
    }
}

fn classify_pairing_error_code(message: &str) -> &str {
    match message {
        code @ ("e2ee_waiting_for_key"
        | "e2ee_pairing_claimed_by_another_machine"
        | "e2ee_pairing_expired_create_new_command"
        | "e2ee_pairing_cancelled_create_new_command"
        | "e2ee_pairing_conflict_create_new_command"
        | "e2ee_pairing_conflict"
        | "e2ee_pairing_superseded_create_new_command"
        | "e2ee_pairing_invalid_command"
        | "e2ee_binding_conflict"
        | "e2ee_member_removed"
        | "e2ee_pairing_unavailable_retry_same_command") => code,
        msg if msg.starts_with("e2ee_identity_lost") => "e2ee_identity_lost",
        _ => UNAVAILABLE,
    }
}

fn format_human_pairing_error(code: &str) -> &'static str {
    match code {
        "e2ee_waiting_for_key" => {
            "Waiting for the workspace key from an approving device. Keep this machine online and try again (e2ee_waiting_for_key)."
        }
        "e2ee_pairing_claimed_by_another_machine" => {
            "This pairing command was already claimed by another machine. Create a new machine pairing command in the desktop app (e2ee_pairing_claimed_by_another_machine)."
        }
        "e2ee_pairing_expired_create_new_command" => {
            "This pairing command has expired. Create a new machine pairing command in the desktop app and run it again (e2ee_pairing_expired_create_new_command)."
        }
        "e2ee_pairing_cancelled_create_new_command" => {
            "This pairing command was cancelled. Create a new machine pairing command in the desktop app and run it again (e2ee_pairing_cancelled_create_new_command)."
        }
        "e2ee_pairing_conflict_create_new_command" => {
            "This pairing command conflicts with another pairing attempt. Create a new machine pairing command in the desktop app and run it again (e2ee_pairing_conflict_create_new_command)."
        }
        "e2ee_pairing_conflict" => {
            "A pairing conflict occurred. Check the approving device and create a new machine pairing command if needed (e2ee_pairing_conflict)."
        }
        "e2ee_pairing_superseded_create_new_command" => {
            "This pairing command was replaced by a newer command. Run the latest command from the desktop app (e2ee_pairing_superseded_create_new_command)."
        }
        "e2ee_pairing_invalid_command" => {
            "The pairing offer is invalid. Copy a fresh command from the desktop app and run it again (e2ee_pairing_invalid_command)."
        }
        "e2ee_binding_conflict" => {
            "This machine is already bound to a different encrypted identity. Remove or reset the existing binding before pairing again (e2ee_binding_conflict)."
        }
        "e2ee_member_removed" => {
            "This account or machine no longer has access to the workspace. Ask a workspace admin to invite you again (e2ee_member_removed)."
        }
        "e2ee_identity_lost" => {
            "This machine's local E2EE identity was lost or cannot be reopened. Reset this machine's E2EE identity and pair again (e2ee_identity_lost)."
        }
        "e2ee_pairing_unavailable_retry_same_command" => {
            "Pairing service is temporarily unavailable or timed out. Retry with the same command (e2ee_pairing_unavailable_retry_same_command)."
        }
        _ => {
            "Pairing failed or is currently unavailable. Check your connection and retry (e2ee_pairing_unavailable)."
        }
    }
}

pub(crate) fn invalid_offer_input() -> PortError {
    PortError::new(
        PortErrorKind::InvalidInput,
        "e2ee_pairing_invalid_command (usage: lody machine pair --offer <TOKEN|-> [--json])",
    )
}

impl PairArgs {
    /// Render the pre-claim confirmation on the host's progress stream.
    pub fn write_confirmation(
        mut output: impl Write,
        json: bool,
        workspace: &str,
        machine: &str,
        protection: &str,
        summary: &str,
    ) -> PortResult<()> {
        let message = if json {
            json!({
                "status": "waitingForApproval",
                "workspaceId": workspace,
                "machineId": machine,
                "protection": protection,
                "confirmationSummary": summary,
            })
            .to_string()
        } else {
            format!(
                "Waiting for approval. Compare all eight groups on the approving device.\nWorkspace: {workspace}\nMachine: {machine:?}\nProtection: {protection}\nConfirmation summary:\n{summary}"
            )
        };
        writeln!(output, "{message}")
            .and_then(|()| output.flush())
            .map_err(|_| PortError::new(PortErrorKind::Internal, UNAVAILABLE))
    }

    pub(crate) fn execute(self, service: &dyn ApplicationService) -> PortResult<String> {
        let offer = if self.offer == "-" {
            let mut input = String::new();
            io::stdin()
                .lock()
                .take((MAX_OFFER_BYTES + 3) as u64)
                .read_to_string(&mut input)
                .map_err(|_| invalid_offer_input())?;
            input.truncate(input.trim_end_matches(['\r', '\n']).len());
            input
        } else {
            self.offer
        };
        if offer.is_empty()
            || offer.len() > MAX_OFFER_BYTES
            || !offer
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        {
            return Err(invalid_offer_input());
        }
        let receipt = service
            .pair_remote_machine_offer(&offer, self.json)
            .map_err(|error| {
                let code = classify_pairing_error_code(error.message());
                let message = if self.json {
                    code
                } else {
                    format_human_pairing_error(code)
                };
                PortError::with_code(error.code(), message)
            })?;
        if self.json {
            return Ok(receipt.to_string());
        }
        let mut output = "Paired. Current workspace key installed.".to_owned();
        if let Some(reference) = receipt["reference"].as_str()
            && let Some((account, workspace)) = reference.split_once('/')
            && [account, workspace].iter().all(|part| {
                (1..=128).contains(&part.len())
                    && part
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
            })
        {
            output.push_str("\nWorkspace: ");
            output.push_str(reference);
            output.push_str("\nResume with: lody daemon start --paired-workspace ");
            output.push_str(reference);
        }
        Ok(output)
    }
}

/// An encrypted workspace this machine joined through `lody pair --offer`, read from the signed
/// `remote-bootstrap.json` record under `<data_dir>/e2ee/<sha256(account)>/<workspace>/`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairedWorkspace {
    pub account_id: String,
    pub workspace_id: String,
}

impl PairedWorkspace {
    /// `account/workspace` reference printed by `lody pair --offer`.
    #[must_use]
    pub fn reference(&self) -> String {
        format!("{}/{}", self.account_id, self.workspace_id)
    }
}

/// Lists paired encrypted workspaces in stable order. Records whose directory does not match
/// their own `accountId`/`workspaceId` are ignored so a copied file cannot claim another account.
#[must_use]
pub fn list_paired_workspaces(data_dir: &Path) -> Vec<PairedWorkspace> {
    use sha2::Digest as _;
    let mut out = Vec::new();
    let Ok(accounts) = fs::read_dir(data_dir.join("e2ee")) else {
        return out;
    };
    for account_dir in accounts.flatten() {
        let Ok(workspaces) = fs::read_dir(account_dir.path()) else {
            continue;
        };
        for ws_dir in workspaces.flatten() {
            let Some(record) = fs::read_to_string(ws_dir.path().join("remote-bootstrap.json"))
                .ok()
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            else {
                continue;
            };
            let (Some(account_id), Some(workspace_id)) = (
                record.get("accountId").and_then(Value::as_str),
                record.get("workspaceId").and_then(Value::as_str),
            ) else {
                continue;
            };
            let account_hash = hex::encode(sha2::Sha256::digest(account_id.as_bytes()));
            if account_dir.file_name().to_str() == Some(account_hash.as_str())
                && ws_dir.file_name().to_str() == Some(workspace_id)
            {
                out.push(PairedWorkspace {
                    account_id: account_id.to_owned(),
                    workspace_id: workspace_id.to_owned(),
                });
            }
        }
    }
    out.sort_by(|a, b| (&a.account_id, &a.workspace_id).cmp(&(&b.account_id, &b.workspace_id)));
    out
}

/// Resolves `lody daemon start --paired-workspace <account/workspace>` against local pairing
/// records, failing with the next step instead of silently starting as a local-only daemon.
pub fn resolve_paired_workspace(data_dir: &Path, reference: &str) -> PortResult<PairedWorkspace> {
    let reference = reference.trim();
    list_paired_workspaces(data_dir)
        .into_iter()
        .find(|paired| paired.reference() == reference)
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::NotFound,
                format!(
                    "encrypted workspace '{reference}' is not paired on this machine; run `lody pair --offer <TOKEN>` with a machine command from the desktop app first"
                ),
            )
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::Digest as _;

    fn write_bootstrap(data_dir: &Path, dir_account: &str, account: &str, workspace: &str) {
        let dir = data_dir
            .join("e2ee")
            .join(hex::encode(sha2::Sha256::digest(dir_account.as_bytes())))
            .join(workspace);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("remote-bootstrap.json"),
            serde_json::json!({ "accountId": account, "workspaceId": workspace }).to_string(),
        )
        .unwrap();
    }

    /// DC-P0-5: a machine paired through `lody pair --offer` (no `credentials.json`) is identified
    /// by its signed bootstrap record instead of falling back to a `local:<hex>` identity, and a
    /// record copied under another account's directory never grants that account.
    #[test]
    fn paired_bootstrap_records_identify_machine_and_reject_misplaced_copies() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path();
        assert!(list_paired_workspaces(data_dir).is_empty());
        let missing = resolve_paired_workspace(data_dir, "acct_a/ws_1").unwrap_err();
        assert!(missing.message().contains("lody pair --offer"));

        write_bootstrap(data_dir, "acct_a", "acct_a", "ws_1");
        write_bootstrap(data_dir, "acct_a", "acct_evil", "ws_2");
        assert!(!data_dir.join("credentials.json").exists());
        assert_eq!(
            list_paired_workspaces(data_dir),
            vec![PairedWorkspace {
                account_id: "acct_a".to_string(),
                workspace_id: "ws_1".to_string(),
            }]
        );
        assert_eq!(
            resolve_paired_workspace(data_dir, " acct_a/ws_1 ")
                .unwrap()
                .account_id,
            "acct_a"
        );
        assert!(resolve_paired_workspace(data_dir, "acct_evil/ws_2").is_err());
    }

    #[test]
    fn preserves_identity_lost_and_formats_human_vs_json_pairing_errors() {
        let detail = "e2ee_identity_lost: /private/path/protection missing";
        assert_eq!(classify_pairing_error_code(detail), "e2ee_identity_lost");
        assert_eq!(
            classify_pairing_error_code("unexpected secret detail"),
            UNAVAILABLE
        );
        let human = format_human_pairing_error("e2ee_identity_lost");
        assert!(human.contains("e2ee_identity_lost"));
        assert!(human.contains("Reset"));
        assert!(!human.contains("/private/path"));
        let retry = format_human_pairing_error("e2ee_pairing_unavailable_retry_same_command");
        assert!(retry.contains("e2ee_pairing_unavailable_retry_same_command"));
        assert!(retry.contains("same command"));
    }
}
