use clap::Args;
use lody_app::{ApplicationService, PortError, PortErrorKind, PortResult};
use serde_json::{Value, json};
use std::fmt;
use std::fs;
use std::io::{self, IsTerminal, Read as _, Write};
use std::path::Path;

const MAX_OFFER_BYTES: usize = 32_768;
const UNAVAILABLE: &str = "e2ee_pairing_unavailable";
const LABEL_WIDTH: usize = 12;
const BOX_TITLE: &str = "Verification Code";
const BOX_MIN_INNER_WIDTH: usize = 53;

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
    /// After pairing, start the daemon detached for this workspace, as
    /// `lody daemon start --paired-workspace <reference>` does. An approved machine whose
    /// workspace key has not arrived yet is started too: the daemon's own sync loop installs the
    /// key once a desktop delivers it.
    #[arg(long)]
    start: bool,
}

impl fmt::Debug for PairArgs {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PairArgs")
            .field("json", &self.json)
            .field("start", &self.start)
            .finish_non_exhaustive()
    }
}

/// How the follow-up daemon start of `lody pair --start` ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DaemonStart {
    /// `--start` was not given.
    NotRequested,
    Started,
    /// Pairing succeeded but the daemon did not come up; carries the reason.
    Failed(String),
}

/// A completed pairing: the receipt the machine controller returned, plus what the caller needs
/// to start the daemon and print the final output.
#[derive(Debug, Clone, PartialEq)]
pub struct PairOutcome {
    receipt: Value,
    json: bool,
    color: bool,
    start: bool,
}

impl PairOutcome {
    /// Whether the user asked for the daemon to be started after pairing.
    #[must_use]
    pub fn start_requested(&self) -> bool {
        self.start
    }

    /// `account/workspace` reference accepted by `lody daemon start --paired-workspace`.
    #[must_use]
    pub fn reference(&self) -> Option<&str> {
        valid_receipt_reference(&self.receipt)
    }

    /// Final stdout text: the human card, or the single JSON receipt.
    #[must_use]
    pub fn render(&self, daemon: &DaemonStart) -> String {
        if self.json {
            let mut receipt = self.receipt.clone();
            match daemon {
                DaemonStart::NotRequested => {}
                DaemonStart::Started => receipt["daemonStarted"] = json!(true),
                DaemonStart::Failed(reason) => {
                    receipt["daemonStarted"] = json!(false);
                    receipt["daemonError"] = json!(reason);
                }
            }
            return receipt.to_string();
        }
        format_human_pairing_success(&self.receipt, self.color, daemon)
    }
}

/// Coarse estimated location displayed on the pairing card.
#[derive(Debug, Clone, Copy, Default)]
pub struct PairingLocationView<'a> {
    pub city: Option<&'a str>,
    pub region: Option<&'a str>,
    pub country: Option<&'a str>,
}

/// Public confirmation metadata rendered while waiting for approval.
#[derive(Debug, Clone, Copy)]
pub struct PairConfirmationView<'a> {
    pub account_id: Option<&'a str>,
    pub workspace_id: &'a str,
    pub workspace_name: Option<&'a str>,
    pub account_email: Option<&'a str>,
    pub machine_id: &'a str,
    pub protection: &'a str,
    pub confirmation_summary: &'a str,
    pub location: Option<PairingLocationView<'a>>,
    pub expires_at: Option<u64>,
    pub now_ms: Option<u64>,
}

#[derive(Clone, Copy)]
struct AnsiStyle {
    color: bool,
}

impl AnsiStyle {
    const fn new(color: bool) -> Self {
        Self { color }
    }

    fn wrap(&self, code: &str, text: &str) -> String {
        if self.color {
            format!("\x1b[{code}m{text}\x1b[0m")
        } else {
            text.to_owned()
        }
    }

    fn bold(&self, text: &str) -> String {
        self.wrap("1", text)
    }

    fn dim(&self, text: &str) -> String {
        self.wrap("2", text)
    }

    fn cyan(&self, text: &str) -> String {
        self.wrap("36", text)
    }

    fn bold_cyan(&self, text: &str) -> String {
        self.wrap("1;36", text)
    }

    fn green(&self, text: &str) -> String {
        self.wrap("32", text)
    }

    fn bold_yellow(&self, text: &str) -> String {
        self.wrap("1;33", text)
    }

    fn red(&self, text: &str) -> String {
        self.wrap("31", text)
    }

    fn bold_red(&self, text: &str) -> String {
        self.wrap("1;31", text)
    }

    fn not_connected_badge(&self) -> String {
        if self.color {
            "\x1b[43;30;1m NOT CONNECTED \x1b[0m".to_owned()
        } else {
            "[ NOT CONNECTED ]".to_owned()
        }
    }
}

/// Whether styled ANSI output should be emitted for an interactive terminal.
#[must_use]
pub fn should_use_pairing_color(is_tty: bool) -> bool {
    if !is_tty {
        return false;
    }
    lody_env::HostEnv::from_process()
        .map(|env| env.terminal_color_allowed())
        .unwrap_or(true)
}

/// Escapes ASCII and C1 control characters (including ANSI escapes, CR, LF) so untrusted
/// server-reported strings cannot inject escape sequences or fake lines into the terminal.
#[must_use]
pub fn sanitize_terminal_text(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        let code = ch as u32;
        match ch {
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            _ if code <= 0x1f || (0x7f..=0x9f).contains(&code) => {
                out.push_str(&format!("\\x{code:02x}"));
            }
            _ => out.push(ch),
        }
    }
    out
}

/// Deduplicates and formats coarse estimated location as `City, Region, Country`.
#[must_use]
pub fn format_pairing_location(location: Option<PairingLocationView<'_>>) -> Option<String> {
    let loc = location?;
    let mut parts: Vec<String> = Vec::new();
    for raw in [loc.city, loc.region, loc.country].into_iter().flatten() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let safe = sanitize_terminal_text(trimmed);
        if !parts
            .iter()
            .any(|existing| existing.eq_ignore_ascii_case(&safe))
        {
            parts.push(safe);
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(", "))
    }
}

/// Formats remaining command validity (`29m left` / `<1m left`).
#[must_use]
pub fn format_pairing_expiry(expires_at: Option<u64>, now_ms: Option<u64>) -> Option<String> {
    let deadline = expires_at?;
    let now = now_ms?;
    let remaining_ms = deadline.checked_sub(now)?;
    if remaining_ms == 0 {
        return None;
    }
    if remaining_ms < 60_000 {
        return Some("<1m left".to_owned());
    }
    let minutes = remaining_ms.div_ceil(60_000);
    Some(format!("{minutes}m left"))
}

fn format_kv_row(style: AnsiStyle, label: &str, value: &str, secondary: Option<&str>) -> String {
    let padded = format!("{label:<LABEL_WIDTH$}");
    match secondary {
        Some(sec) => format!("  {}{value}  {}", style.dim(&padded), style.dim(sec)),
        None => format!("  {}{value}", style.dim(&padded)),
    }
}

/// Renders the 8-group verification code in a 2×4 grid inside a rounded Unicode card.
#[must_use]
pub fn format_verification_code_box(summary: &str, color: bool) -> String {
    let style = AnsiStyle::new(color);
    let safe = sanitize_terminal_text(summary.trim());
    let groups: Vec<&str> = safe.split_whitespace().collect();
    let mut rows: Vec<String> = Vec::new();
    if groups.len() == 8 {
        rows.push(groups[0..4].join("   "));
        rows.push(groups[4..8].join("   "));
    } else if groups.len() > 4 {
        for chunk in groups.chunks(4) {
            rows.push(chunk.join("   "));
        }
    } else {
        rows.push(safe);
    }

    let max_row_len = rows.iter().map(|r| r.chars().count()).max().unwrap_or(0);
    let title_prefix_len = format!("─ {BOX_TITLE} ").chars().count();
    let inner_width = BOX_MIN_INNER_WIDTH
        .max(max_row_len + 12)
        .max(title_prefix_len + 4);
    let top_dashes = "─".repeat(inner_width - title_prefix_len);
    let top = format!(
        "  {}{}{}",
        style.cyan("╭─ "),
        style.bold_cyan(BOX_TITLE),
        style.cyan(&format!(" {top_dashes}╮"))
    );
    let empty = format!(
        "  {}{}{}",
        style.cyan("│"),
        " ".repeat(inner_width),
        style.cyan("│")
    );
    let mut lines = Vec::with_capacity(rows.len() + 4);
    lines.push(top);
    lines.push(empty.clone());
    for row in rows {
        let row_len = row.chars().count();
        let pad_total = inner_width.saturating_sub(row_len);
        let pad_left = pad_total / 2;
        let pad_right = pad_total - pad_left;
        lines.push(format!(
            "  {}{}{}{}{}",
            style.cyan("│"),
            " ".repeat(pad_left),
            style.bold(&row),
            " ".repeat(pad_right),
            style.cyan("│")
        ));
    }
    lines.push(empty);
    lines.push(format!(
        "  {}",
        style.cyan(&format!("╰{}╯", "─".repeat(inner_width)))
    ));
    lines.join("\n")
}

/// Names whose workspace this command joins, printed before anything is claimed. The names
/// are unsigned, so they are labelled; without them the command's own IDs are shown.
#[must_use]
pub fn format_pairing_target(view: &PairConfirmationView<'_>, color: bool) -> String {
    let style = AnsiStyle::new(color);
    let named = |name: Option<&'_ str>| name.map(str::trim).is_some_and(|name| !name.is_empty());
    let row = |label: &str, name: Option<&str>, id: &str| {
        let shown = name
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or(id);
        format_kv_row(
            style,
            label,
            &style.bold(&sanitize_terminal_text(shown)),
            None,
        )
    };
    let note = if named(view.workspace_name) && named(view.account_email) {
        style.dim("Reported by the Lody server. Press Ctrl+C if this is not yours.")
    } else {
        format!(
            "{} Lody could not confirm these names. Press Ctrl+C if you did not create this command.",
            style.bold_yellow("!")
        )
    };
    [
        String::new(),
        format!("  {}", style.bold("Pairing this machine with")),
        row(
            "Account",
            view.account_email,
            view.account_id.unwrap_or("unknown"),
        ),
        row("Workspace", view.workspace_name, view.workspace_id),
        format!("  {note}"),
    ]
    .join("\n")
}

/// Renders the primary pairing verification view with status first so the user
/// immediately sees that this machine is waiting for approval in Lody.
#[must_use]
pub fn format_pairing_card(view: &PairConfirmationView<'_>, color: bool) -> String {
    let style = AnsiStyle::new(color);
    let safe_ws_id = sanitize_terminal_text(view.workspace_id);
    let safe_ws_name = view
        .workspace_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(sanitize_terminal_text);
    let safe_email = view
        .account_email
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("({})", sanitize_terminal_text(s)));

    let mut lines: Vec<String> = vec![
        String::new(),
        format!(
            "  {}  {}",
            style.not_connected_badge(),
            style.bold_yellow("Waiting for approval in Lody")
        ),
        String::new(),
        format_verification_code_box(view.confirmation_summary, color),
        String::new(),
    ];

    let ws_display = safe_ws_name.as_deref().unwrap_or(&safe_ws_id);
    lines.push(format_kv_row(
        style,
        "Workspace",
        &style.bold(ws_display),
        safe_email.as_deref(),
    ));

    if let Some(location_text) = format_pairing_location(view.location) {
        lines.push(format_kv_row(
            style,
            "Location",
            &style.bold(&location_text),
            Some("(estimated)"),
        ));
    }

    let key_storage = if view.protection == "file" {
        "Local file (0600)".to_owned()
    } else {
        sanitize_terminal_text(view.protection)
    };
    lines.push(format_kv_row(style, "Keys", &style.dim(&key_storage), None));
    lines.push(String::new());
    lines.join("\n")
}

/// Stateful progressive terminal renderer for `lody pair --offer` / `lody machine pair --offer`.
pub struct PairTerminalPrinter<W: Write> {
    output: W,
    json: bool,
    interactive: bool,
    color: bool,
    card_shown: bool,
    inline_active: bool,
    shown_location: Option<String>,
    shown_status: Option<&'static str>,
}

impl<W: Write> PairTerminalPrinter<W> {
    pub fn new(output: W, json: bool, interactive: bool, color: bool) -> Self {
        Self {
            output,
            json,
            interactive,
            color,
            card_shown: false,
            inline_active: false,
            shown_location: None,
            shown_status: None,
        }
    }

    fn clear_inline(&mut self) -> PortResult<()> {
        if self.inline_active {
            write!(self.output, "\r\x1b[2K")
                .and_then(|()| self.output.flush())
                .map_err(|_| PortError::new(PortErrorKind::Internal, UNAVAILABLE))?;
            self.inline_active = false;
        }
        Ok(())
    }

    fn write_line(&mut self, text: &str) -> PortResult<()> {
        self.clear_inline()?;
        writeln!(self.output, "{text}")
            .and_then(|()| self.output.flush())
            .map_err(|_| PortError::new(PortErrorKind::Internal, UNAVAILABLE))
    }

    fn write_status(&mut self, key: &'static str, text: &str) -> PortResult<()> {
        if self.shown_status == Some(key) {
            return Ok(());
        }
        self.shown_status = Some(key);
        if self.interactive {
            let style = AnsiStyle::new(self.color);
            write!(self.output, "\r\x1b[2K  {} {text}", style.cyan("…"))
                .and_then(|()| self.output.flush())
                .map_err(|_| PortError::new(PortErrorKind::Internal, UNAVAILABLE))?;
            self.inline_active = true;
            Ok(())
        } else {
            self.write_line(&format!("  {text}"))
        }
    }

    pub fn on_connecting(&mut self) -> PortResult<()> {
        if self.json {
            return Ok(());
        }
        if self.interactive {
            self.write_status("connecting", "Connecting to Lody...")?;
        }
        Ok(())
    }

    pub fn on_prepared(&mut self, view: &PairConfirmationView<'_>) -> PortResult<()> {
        if self.json {
            return PairArgs::write_confirmation_json(&mut self.output, view);
        }
        let target = format_pairing_target(view, self.color);
        self.write_line(&target)
    }

    pub fn on_retrying(&mut self, view: &PairConfirmationView<'_>) -> PortResult<()> {
        if self.json {
            return Ok(());
        }
        self.ensure_card(view)?;
        self.write_status("retrying", "Connection interrupted — retrying...")
    }

    pub fn on_claimed(&mut self, view: &PairConfirmationView<'_>) -> PortResult<()> {
        if self.json {
            return Ok(());
        }
        self.ensure_card(view)?;
        let text = match format_pairing_expiry(view.expires_at, view.now_ms) {
            Some(exp) => format!("Match this code in Lody to approve  ·  {exp}"),
            None => "Match this code in Lody to approve".to_owned(),
        };
        self.write_status("claimed", &text)
    }

    pub fn on_admitting(&mut self) -> PortResult<()> {
        if self.json {
            return Ok(());
        }
        self.write_status("admitting", "Recording approval in Lody...")
    }

    pub fn on_admitted(&mut self) -> PortResult<()> {
        if self.json {
            return Ok(());
        }
        self.write_status("admitted", "Approved — installing workspace key...")
    }

    pub fn finish(&mut self) -> PortResult<()> {
        self.clear_inline()
    }

    fn ensure_card(&mut self, view: &PairConfirmationView<'_>) -> PortResult<()> {
        let location = format_pairing_location(view.location);
        if !self.card_shown {
            self.card_shown = true;
            self.shown_location = location;
            let card = format_pairing_card(view, self.color);
            self.write_line(&card)?;
        } else if let Some(loc) = location
            && self.shown_location.as_deref() != Some(loc.as_str())
        {
            self.shown_location = Some(loc.clone());
            let style = AnsiStyle::new(self.color);
            let row = format_kv_row(style, "Location", &style.bold(&loc), Some("(estimated)"));
            self.write_line(&row)?;
        }
        Ok(())
    }
}

fn masked_pairing_diagnostic_code(message: &str) -> Option<&'static str> {
    const KNOWN_MASKED_CODES: &[&str] = &[
        "e2ee_device_unauthorized",
        "e2ee_device_revoked",
        "e2ee_unauthorized",
        "e2ee_account_mismatch",
        "e2ee_not_authenticated",
        "e2ee_invalid_credential",
        "e2ee_pairing_key_revoked",
        "e2ee_pairing_mac_invalid",
        "e2ee_pairing_forbidden",
        "e2ee_pairing_unavailable",
        "e2ee_not_found",
        "e2ee_workspace_missing",
        "e2ee_missing_group",
        "e2ee_invalid_input",
    ];
    message
        .split(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '_' | '-')))
        .find_map(|token| {
            KNOWN_MASKED_CODES
                .iter()
                .copied()
                .find(|&known| known == token)
        })
}

fn classify_pairing_error_code(message: &str) -> &str {
    let prefix = message
        .split([':', ' ', '\t', '\r', '\n'])
        .next()
        .unwrap_or("");
    match prefix {
        code @ ("e2ee_waiting_for_key"
        | "e2ee_pairing_claimed_by_another_machine"
        | "e2ee_pairing_expired_create_new_command"
        | "e2ee_pairing_cancelled_create_new_command"
        | "e2ee_pairing_conflict_create_new_command"
        | "e2ee_pairing_conflict"
        | "e2ee_pairing_superseded_create_new_command"
        | "e2ee_pairing_storage_incompatible"
        | "e2ee_pairing_storage_unconfirmed"
        | "e2ee_pairing_invalid_command"
        | "e2ee_binding_conflict"
        | "e2ee_member_removed"
        | "e2ee_identity_lost"
        | "e2ee_pairing_unavailable_retry_same_command") => code,
        _ => UNAVAILABLE,
    }
}

fn human_pairing_error_parts(code: &str) -> (&'static str, &'static str) {
    match code {
        "e2ee_waiting_for_key" => (
            "Waiting for workspace key",
            "This machine is approved, but no desktop has delivered the current workspace key yet.\nKeep this machine online and open the encrypted workspace in the Lody app (e2ee_waiting_for_key).",
        ),
        "e2ee_pairing_claimed_by_another_machine" => (
            "Pairing command already used",
            "This pairing command was already claimed by another machine.\nCreate a new machine pairing command in the Lody app (e2ee_pairing_claimed_by_another_machine).",
        ),
        "e2ee_pairing_expired_create_new_command" => (
            "Pairing command expired",
            "This pairing command has expired.\nCreate a new machine pairing command in the Lody app and run it again (e2ee_pairing_expired_create_new_command).",
        ),
        "e2ee_pairing_cancelled_create_new_command" => (
            "Pairing cancelled",
            "This pairing command was cancelled in the Lody app.\nCreate a new machine pairing command in the Lody app and run it again (e2ee_pairing_cancelled_create_new_command).",
        ),
        "e2ee_pairing_conflict_create_new_command" => (
            "Pairing conflict",
            "This pairing command conflicts with another pairing attempt.\nCreate a new machine pairing command in the Lody app and run it again (e2ee_pairing_conflict_create_new_command).",
        ),
        "e2ee_pairing_conflict" => (
            "Pairing conflict",
            "A pairing conflict occurred.\nCheck the approving device and create a new machine pairing command if needed (e2ee_pairing_conflict).",
        ),
        "e2ee_pairing_superseded_create_new_command" => (
            "Pairing superseded",
            "This pairing command was replaced by a newer command.\nRun the latest command from the Lody app (e2ee_pairing_superseded_create_new_command).",
        ),
        "e2ee_pairing_storage_incompatible" => (
            "Encrypted storage is incompatible with the Rust CLI",
            "This workspace does not use lody-ec. No pairing request was sent.\nKeep using the TypeScript CLI. For an existing pairing, run `lody start --paired-workspace <account/workspace>` with that CLI and the same profile (e2ee_pairing_storage_incompatible).",
        ),
        "e2ee_pairing_storage_unconfirmed" => (
            "Cannot confirm encrypted storage compatibility",
            "The server did not confirm lody-ec. No pairing request was sent.\nUse the TypeScript CLI with the same profile and run `lody start --paired-workspace <account/workspace>`. Ask the operator to check the pairing service before retrying (e2ee_pairing_storage_unconfirmed).",
        ),
        "e2ee_pairing_invalid_command" => (
            "Invalid pairing command",
            "The pairing offer is invalid.\nCopy a fresh command from the Lody app and run it again (e2ee_pairing_invalid_command).",
        ),
        "e2ee_binding_conflict" => (
            "Local encryption binding conflict",
            "This machine is already bound to a different encrypted identity.\nRemove or reset the existing binding before pairing again (e2ee_binding_conflict).",
        ),
        "e2ee_member_removed" => (
            "Workspace access removed",
            "This account or machine no longer has access to the workspace.\nAsk a workspace admin to invite you again (e2ee_member_removed).",
        ),
        "e2ee_identity_lost" => (
            "Local E2EE identity lost",
            "This machine's local E2EE identity was lost or cannot be reopened.\nReset this machine's E2EE identity and pair again (e2ee_identity_lost).",
        ),
        "e2ee_pairing_unavailable_retry_same_command" => (
            "Pairing temporarily unavailable",
            "Pairing service is temporarily unavailable or timed out.\nRetry with the same command (e2ee_pairing_unavailable_retry_same_command).",
        ),
        _ => (
            "Pairing failed",
            "Pairing failed or is currently unavailable.\nCheck your connection and retry (e2ee_pairing_unavailable).",
        ),
    }
}

fn format_human_pairing_error(code: &str, color: bool) -> String {
    let style = AnsiStyle::new(color);
    let (title, detail) = human_pairing_error_parts(code);
    let mut lines = vec![
        String::new(),
        format!("  {} {}", style.red("✗"), style.bold_red(title)),
        String::new(),
    ];
    for line in detail.lines() {
        lines.push(format!("    {line}"));
    }
    lines.join("\n")
}

pub(crate) fn invalid_offer_input() -> PortError {
    PortError::new(
        PortErrorKind::InvalidInput,
        "e2ee_pairing_invalid_command (usage: lody pair --offer <TOKEN|-> [--start] [--json])",
    )
}

fn invalid_offer_input_for(json: bool) -> PortError {
    if json {
        PortError::new(PortErrorKind::InvalidInput, "e2ee_pairing_invalid_command")
    } else {
        invalid_offer_input()
    }
}

impl PairArgs {
    fn write_confirmation_json(
        mut output: impl Write,
        view: &PairConfirmationView<'_>,
    ) -> PortResult<()> {
        let message = json!({
            "status": "waitingForApproval",
            "workspaceId": view.workspace_id,
            "machineId": view.machine_id,
            "protection": view.protection,
            "confirmationSummary": view.confirmation_summary,
        })
        .to_string();
        writeln!(output, "{message}")
            .and_then(|()| output.flush())
            .map_err(|_| PortError::new(PortErrorKind::Internal, UNAVAILABLE))
    }

    /// Render the pre-claim confirmation on the host's progress stream.
    pub fn write_confirmation(
        mut output: impl Write,
        json: bool,
        workspace: &str,
        machine: &str,
        protection: &str,
        summary: &str,
    ) -> PortResult<()> {
        let view = PairConfirmationView {
            account_id: None,
            workspace_id: workspace,
            workspace_name: None,
            account_email: None,
            machine_id: machine,
            protection,
            confirmation_summary: summary,
            location: None,
            expires_at: None,
            now_ms: None,
        };
        if json {
            return Self::write_confirmation_json(output, &view);
        }
        let card = format_pairing_card(&view, false);
        writeln!(output, "{card}")
            .and_then(|()| output.flush())
            .map_err(|_| PortError::new(PortErrorKind::Internal, UNAVAILABLE))
    }

    /// Whether `--start` was given. Only a caller that owns the one-shot runtime can honor it,
    /// after releasing that runtime's storage lease.
    #[must_use]
    pub fn start_requested(&self) -> bool {
        self.start
    }

    /// Resolves and validates the offer token once (reading stdin if `--offer -`), caching it
    /// in place so a subsequent [`Self::execute_outcome`] does not re-read stdin.
    pub fn resolve_offer_token(&mut self) -> PortResult<&str> {
        if self.offer == "-" {
            let mut input = String::new();
            io::stdin()
                .lock()
                .take((MAX_OFFER_BYTES + 3) as u64)
                .read_to_string(&mut input)
                .map_err(|_| invalid_offer_input_for(self.json))?;
            input.truncate(input.trim_end_matches(['\r', '\n']).len());
            self.offer = input;
        }
        if self.offer.is_empty()
            || self.offer.len() > MAX_OFFER_BYTES
            || !self
                .offer
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        {
            return Err(invalid_offer_input_for(self.json));
        }
        Ok(&self.offer)
    }

    /// Formats a pairing error using the same classification, masking, and human/JSON rendering
    /// rules as [`Self::execute_outcome`].
    pub fn format_pairing_error(&self, error: &PortError) -> PortError {
        let code = classify_pairing_error_code(error.message());
        if code == UNAVAILABLE {
            lody_telemetry::tracing::warn!(
                error_code = error.code().as_str(),
                error_kind = ?error.kind(),
                masked_code = masked_pairing_diagnostic_code(error.message()).unwrap_or("unknown"),
                "e2ee pairing masked failure"
            );
        }
        let message = if self.json {
            code.to_owned()
        } else {
            format_human_pairing_error(code, should_use_pairing_color(io::stderr().is_terminal()))
        };
        PortError::with_code(error.code(), message)
    }

    /// Pairs and returns the receipt without a daemon start; see [`Self::start_requested`].
    pub fn execute_outcome(mut self, service: &dyn ApplicationService) -> PortResult<PairOutcome> {
        let offer = self.resolve_offer_token()?.to_owned();
        let color = !self.json && should_use_pairing_color(io::stdout().is_terminal());
        let receipt = service
            .pair_remote_machine_offer(&offer, self.json)
            .map_err(|error| self.format_pairing_error(&error))?;
        Ok(PairOutcome {
            receipt,
            json: self.json,
            color,
            start: self.start,
        })
    }

    pub(crate) fn execute(self, service: &dyn ApplicationService) -> PortResult<String> {
        if self.start {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "`lody pair --start` is handled by the lody binary, which starts the daemon after pairing",
            ));
        }
        Ok(self
            .execute_outcome(service)?
            .render(&DaemonStart::NotRequested))
    }
}

/// `account/workspace` from a pairing receipt, only when both halves are safe path segments.
fn valid_receipt_reference(receipt: &Value) -> Option<&str> {
    receipt["reference"].as_str().filter(|reference| {
        reference
            .split_once('/')
            .is_some_and(|(account, workspace)| {
                [account, workspace].iter().all(|part| {
                    (1..=128).contains(&part.len())
                        && part
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
                })
            })
    })
}

fn format_human_pairing_success(receipt: &Value, color: bool, daemon: &DaemonStart) -> String {
    let style = AnsiStyle::new(color);
    let key_installed = receipt["keyInstalled"]
        .as_bool()
        .unwrap_or_else(|| receipt["activeEpoch"].is_number());
    let mut lines = if key_installed {
        vec![
            String::new(),
            format!(
                "  {} {} {}",
                style.green("✓"),
                style.bold("Paired"),
                style.dim("· workspace key installed")
            ),
            String::new(),
        ]
    } else {
        vec![
            String::new(),
            format!(
                "  {} {} {}",
                style.green("✓"),
                style.bold("Approved"),
                style.dim("· waiting for workspace key")
            ),
            String::new(),
            format!(
                "  {} Keep this workspace open in Lody to finish key delivery.",
                style.bold_yellow("!")
            ),
            String::new(),
        ]
    };

    let valid_ref = valid_receipt_reference(receipt);
    let workspace_name = receipt["workspaceName"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(sanitize_terminal_text);
    let account_email = receipt["accountEmail"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("({})", sanitize_terminal_text(s)));

    if let Some(name) = workspace_name {
        lines.push(format_kv_row(
            style,
            "Workspace",
            &style.bold(&name),
            account_email.as_deref(),
        ));
    } else if let Some(reference) = valid_ref {
        lines.push(format_kv_row(
            style,
            "Workspace",
            &style.bold(reference),
            account_email.as_deref(),
        ));
    }
    let start_command =
        valid_ref.map(|reference| format!("lody daemon start --paired-workspace {reference}"));
    match (daemon, start_command) {
        (DaemonStart::Started, _) => {
            lines.push(format_kv_row(style, "Daemon", "started", None));
        }
        (DaemonStart::Failed(_), command) => {
            lines.push(format_kv_row(style, "Daemon", "did not start", None));
            if let Some(command) = command {
                lines.push(format_kv_row(style, "Start", &command, None));
            }
        }
        (DaemonStart::NotRequested, Some(command)) => {
            lines.push(format_kv_row(style, "Start", &command, None));
        }
        (DaemonStart::NotRequested, None) => {}
    }

    lines.join("\n")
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
            let Some(record) = fs::read_to_string(ws_dir.path().join("rust-remote-bootstrap.json"))
                .or_else(|err| match err.kind() {
                    std::io::ErrorKind::NotFound => {
                        fs::read_to_string(ws_dir.path().join("remote-bootstrap.json"))
                    }
                    _ => Err(err),
                })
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
        for code in [
            "e2ee_pairing_storage_incompatible",
            "e2ee_pairing_storage_unconfirmed",
        ] {
            assert_eq!(classify_pairing_error_code(code), code);
            let guidance = format_human_pairing_error(code, false);
            assert!(guidance.contains("TypeScript CLI"));
            assert!(guidance.contains("lody start --paired-workspace"));
            assert!(!guidance.contains("Reset"));
        }
        let detail = "e2ee_identity_lost: /private/path/protection missing";
        assert_eq!(classify_pairing_error_code(detail), "e2ee_identity_lost");
        assert_eq!(
            classify_pairing_error_code("unexpected secret detail"),
            UNAVAILABLE
        );
        let masked_unauth = "convex mutation e2eeMachinePairing:complete failed: e2ee_device_unauthorized token=secret";
        assert_eq!(classify_pairing_error_code(masked_unauth), UNAVAILABLE);
        assert_eq!(
            masked_pairing_diagnostic_code(masked_unauth),
            Some("e2ee_device_unauthorized")
        );
        assert_eq!(
            masked_pairing_diagnostic_code("unexpected secret detail token=secret"),
            None
        );
        let human = format_human_pairing_error("e2ee_identity_lost", false);
        assert!(human.contains("e2ee_identity_lost"));
        assert!(human.contains("Reset"));
        assert!(!human.contains("/private/path"));
        let retry =
            format_human_pairing_error("e2ee_pairing_unavailable_retry_same_command", false);
        assert!(retry.contains("e2ee_pairing_unavailable_retry_same_command"));
        assert!(retry.contains("same command"));

        // Specific codes with appended details are preserved without leaking details.
        assert_eq!(
            classify_pairing_error_code("e2ee_pairing_claimed_by_another_machine: extra detail"),
            "e2ee_pairing_claimed_by_another_machine"
        );
        assert_eq!(
            classify_pairing_error_code("e2ee_pairing_conflict: corrupt prepared material"),
            "e2ee_pairing_conflict"
        );
        assert!(
            invalid_offer_input()
                .message()
                .contains("lody pair --offer")
        );
        assert_eq!(
            invalid_offer_input_for(true).message(),
            "e2ee_pairing_invalid_command"
        );
    }

    struct ReceiptService(Value);
    impl ApplicationService for ReceiptService {
        fn query(
            &self,
            _caller: &lody_app::VerifiedPrincipal,
            _query: lody_app::AppQuery,
        ) -> PortResult<lody_app::AppResponse> {
            unreachable!()
        }

        fn execute(
            &self,
            _caller: &lody_app::VerifiedPrincipal,
            _command: lody_app::AppCommand,
        ) -> PortResult<lody_app::AppResponse> {
            unreachable!()
        }

        fn pair_remote_machine_offer(&self, _offer: &str, _json: bool) -> PortResult<Value> {
            Ok(self.0.clone())
        }
    }

    #[test]
    fn awaiting_key_install_receipt_does_not_claim_key_is_installed() {
        let awaiting = PairArgs {
            offer: "valid_offer_token".to_owned(),
            json: false,
            start: false,
        }
        .execute(&ReceiptService(json!({
            "ok": true,
            "reference": "acct_a/ws_1",
            "activeEpoch": null,
            "keyInstalled": false,
        })))
        .unwrap();
        assert!(awaiting.contains("waiting for workspace key"));
        assert!(!awaiting.contains("workspace key installed"));

        let unlocked = PairArgs {
            offer: "valid_offer_token".to_owned(),
            json: false,
            start: false,
        }
        .execute(&ReceiptService(json!({
            "ok": true,
            "reference": "acct_a/ws_1",
            "activeEpoch": 1,
            "keyInstalled": true,
        })))
        .unwrap();
        assert!(unlocked.contains("workspace key installed"));
    }

    /// `lody pair --start` starts the daemon even while the workspace key has not arrived: the
    /// approved machine is already recorded, and the daemon's sync loop installs the key when a
    /// desktop delivers it. A failed start reports pairing as done and names the manual command.
    #[test]
    fn pair_start_outcome_names_the_reference_and_reports_the_daemon_state() {
        let awaiting_key = json!({
            "ok": true,
            "reference": "acct_a/ws_1",
            "activeEpoch": null,
            "keyInstalled": false,
        });
        let args = |json| PairArgs {
            offer: "valid_offer_token".to_owned(),
            json,
            start: true,
        };
        let outcome = args(false)
            .execute_outcome(&ReceiptService(awaiting_key.clone()))
            .unwrap();
        assert!(outcome.start_requested());
        assert_eq!(outcome.reference(), Some("acct_a/ws_1"));

        let started = outcome.render(&DaemonStart::Started);
        assert!(started.contains("waiting for workspace key"));
        assert!(started.contains("Daemon") && started.contains("started"));
        assert!(!started.contains("daemon start --paired-workspace"));
        let failed = outcome.render(&DaemonStart::Failed("boom".to_owned()));
        assert!(failed.contains("did not start"));
        assert!(failed.contains("lody daemon start --paired-workspace acct_a/ws_1"));
        assert!(
            outcome
                .render(&DaemonStart::NotRequested)
                .contains("lody daemon start --paired-workspace acct_a/ws_1")
        );

        let json_outcome = args(true)
            .execute_outcome(&ReceiptService(awaiting_key.clone()))
            .unwrap();
        let receipt = |daemon: &DaemonStart| -> Value {
            serde_json::from_str(&json_outcome.render(daemon)).unwrap()
        };
        assert_eq!(receipt(&DaemonStart::NotRequested), awaiting_key);
        assert_eq!(receipt(&DaemonStart::Started)["daemonStarted"], true);
        let failed = receipt(&DaemonStart::Failed("boom".to_owned()));
        assert_eq!(failed["daemonStarted"], false);
        assert_eq!(failed["daemonError"], "boom");
        assert_eq!(failed["reference"], "acct_a/ws_1");

        // A receipt without a usable reference can never be started by guessing a workspace.
        let unnamed = args(false)
            .execute_outcome(&ReceiptService(
                json!({ "ok": true, "reference": "../escape" }),
            ))
            .unwrap();
        assert_eq!(unnamed.reference(), None);
    }

    /// Protects the E2EE terminal UX contract: 8-group verification code is laid out in a 2x4
    /// bordered card, NOT CONNECTED waiting status is prominent, workspace/location are aligned,
    /// and untrusted control characters are escaped without leaking ANSI escapes in plain mode.
    #[test]
    fn formats_structured_pairing_card_with_code_box_location_and_sanitization() {
        let summary = "3f8a1c92 d40b7e11 9a2c4f80 1b6e3d55 7c0a9f24 6e8b1d43 2f5c8a71 e90d4b62";
        let view = PairConfirmationView {
            account_id: Some("acct-1"),
            workspace_id: "ws-1",
            workspace_name: Some("Acme\x1b[31m Engineering\nInjected"),
            account_email: Some("alice@acme.com"),
            machine_id: "m-1",
            protection: "file",
            confirmation_summary: summary,
            location: Some(PairingLocationView {
                city: Some("Frankfurt"),
                region: Some("Hesse"),
                country: Some("DE"),
            }),
            expires_at: None,
            now_ms: None,
        };
        let plain = format_pairing_card(&view, false);
        assert!(!plain.contains('\x1b'));
        assert!(plain.contains("Acme\\x1b[31m Engineering\\nInjected"));
        assert!(plain.contains("(alice@acme.com)"));
        assert!(plain.contains("Frankfurt, Hesse, DE  (estimated)"));
        assert!(plain.contains("Verification Code"));
        assert!(plain.contains("3f8a1c92   d40b7e11   9a2c4f80   1b6e3d55"));
        assert!(plain.contains("7c0a9f24   6e8b1d43   2f5c8a71   e90d4b62"));
        assert!(plain.contains("[ NOT CONNECTED ]  Waiting for approval in Lody"));
        assert!(plain.contains("Local file (0600)"));

        let styled = format_pairing_card(&view, true);
        assert!(styled.contains("\x1b[43;30;1m NOT CONNECTED \x1b[0m"));
    }

    /// Protects progressive printer output: verification card is emitted once with location,
    /// repeated claimed polls do not spam duplicate lines, and JSON mode stays a single line.
    #[test]
    fn terminal_printer_deduplicates_polls_and_preserves_json_mode() {
        let summary = "3f8a1c92 d40b7e11 9a2c4f80 1b6e3d55 7c0a9f24 6e8b1d43 2f5c8a71 e90d4b62";
        let view = PairConfirmationView {
            account_id: Some("acct-1"),
            workspace_id: "ws-1",
            workspace_name: Some("Acme"),
            account_email: Some("alice@acme.com"),
            machine_id: "m-1",
            protection: "file",
            confirmation_summary: summary,
            location: Some(PairingLocationView {
                city: Some("Helsinki"),
                region: None,
                country: Some("FI"),
            }),
            expires_at: Some(1_800_000),
            now_ms: Some(60_000),
        };
        let mut buf = Vec::new();
        {
            let mut printer = PairTerminalPrinter::new(&mut buf, false, false, false);
            printer.on_connecting().unwrap();
            printer.on_prepared(&view).unwrap();
            printer.on_claimed(&view).unwrap();
            printer.on_claimed(&view).unwrap();
            printer.on_admitting().unwrap();
            printer.on_admitted().unwrap();
            printer.finish().unwrap();
        }
        let text = String::from_utf8(buf).unwrap();
        assert_eq!(text.matches("3f8a1c92   d40b7e11").count(), 1);
        assert_eq!(
            text.matches("Match this code in Lody to approve").count(),
            1
        );
        assert!(text.contains("29m left"));
        assert!(text.contains("Helsinki, FI  (estimated)"));
        assert!(text.contains("Recording approval in Lody..."));
        assert!(text.contains("Approved — installing workspace key..."));
    }

    /// Protects install Spec decision 13: the terminal names the account and workspace before
    /// the claim, or prints the command's IDs with a warning when no names are available.
    #[test]
    fn terminal_printer_names_the_target_before_the_claim() {
        let prepared = |workspace_name, account_email| {
            let mut buf = Vec::new();
            PairTerminalPrinter::new(&mut buf, false, false, false)
                .on_prepared(&PairConfirmationView {
                    account_id: Some("acct-1"),
                    workspace_id: "ws-1",
                    workspace_name,
                    account_email,
                    machine_id: "m-1",
                    protection: "file",
                    confirmation_summary: "3f8a1c92",
                    location: None,
                    expires_at: None,
                    now_ms: None,
                })
                .unwrap();
            String::from_utf8(buf).unwrap()
        };
        let named = prepared(Some("Acme\x1b[31m"), Some("alice@acme.com"));
        assert!(named.contains("Acme\\x1b[31m"));
        assert!(named.contains("alice@acme.com"));
        assert!(named.contains("Reported by the Lody server"));
        let unnamed = prepared(None, None);
        assert!(unnamed.contains("acct-1") && unnamed.contains("ws-1"));
        assert!(unnamed.contains("could not confirm"));
    }
}
