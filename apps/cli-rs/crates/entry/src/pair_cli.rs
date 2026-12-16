use clap::Args;
use lody_app::{ApplicationService, PortError, PortErrorKind, PortResult};
use serde_json::json;
use std::fmt;
use std::io::{self, Read as _, Write};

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
                let code = match error.message() {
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
                    _ => UNAVAILABLE,
                };
                PortError::with_code(error.code(), code)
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
        }
        Ok(output)
    }
}
