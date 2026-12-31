use crate::ipc::{DaemonRunMetadata, send_unix_http_with_timeout};
use clap::{Args, Subcommand};
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde_json::{Map, Value};
use std::io::{BufRead, IsTerminal};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Matches TS `DAEMON_BUNDLE_TIMEOUT_MS` (1 hour): large bundles report only when finished.
pub(crate) const DAEMON_BUNDLE_TIMEOUT: Duration = Duration::from_secs(60 * 60);

/// Matches TS `PLAINTEXT_WARNING` in `apps/cli/src/commands/workspace-bundle.ts`.
pub const WORKSPACE_BUNDLE_PLAINTEXT_WARNING: &str = "The bundle contains every conversation and attachment in plain text. Anyone with the file can read it.";

const KIND_ORDER: &[(&str, &str)] = &[
    ("conversations", "Conversations"),
    ("schedules", "Schedules"),
    ("previewComments", "Preview comments"),
    ("catalog", "Projects, Agent Roles and MCP"),
    ("machines", "Machine settings"),
    ("other", "Other data"),
];

#[derive(Debug, Subcommand)]
pub(crate) enum WorkspaceSubcommand {
    /// Export a complete workspace bundle that can be imported again (owners and admins)
    Export(WorkspaceExportArgs),
    /// Merge a workspace bundle into a workspace (owners and admins)
    Import(WorkspaceImportArgs),
}

#[derive(Debug, Clone, PartialEq, Eq, Args)]
pub struct WorkspaceExportArgs {
    /// Bundle file to create (must not exist)
    #[arg(long, value_name = "FILE")]
    pub out: PathBuf,
    /// Workspace id, slug, or name
    #[arg(long, value_name = "SELECTOR")]
    pub workspace: Option<String>,
    /// Read the local cache without syncing first
    #[arg(long)]
    pub offline: bool,
    /// Print JSON output
    #[arg(long)]
    pub json: bool,
    /// Enable debug output
    #[arg(long)]
    pub debug: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Args)]
pub struct WorkspaceImportArgs {
    /// Bundle file
    #[arg(value_name = "FILE")]
    pub file: PathBuf,
    /// Target workspace id, slug, or name
    #[arg(long, value_name = "SELECTOR")]
    pub workspace: Option<String>,
    /// Show what would change without writing
    #[arg(long = "dry-run")]
    pub dry_run: bool,
    /// Import without asking for confirmation
    #[arg(long)]
    pub yes: bool,
    /// Print JSON output
    #[arg(long)]
    pub json: bool,
    /// Enable debug output
    #[arg(long)]
    pub debug: bool,
}

fn skip_reason_label(reason: &str) -> &str {
    match reason {
        "unrelated-same-id" => "same ID, unrelated history",
        "deleted-in-target" => "deleted in this workspace",
        "machine-room" => "machine settings stay with their machine",
        "roost-exists" => "this workspace already has this Roost conversation",
        other => other,
    }
}

fn kind_display_name(kind: &str) -> &str {
    KIND_ORDER
        .iter()
        .find(|(k, _)| *k == kind)
        .map(|(_, label)| *label)
        .unwrap_or(kind)
}

fn lowercase_first(value: &str) -> String {
    let mut chars = value.chars();
    match chars.next() {
        Some(first) => first.to_lowercase().chain(chars).collect(),
        None => String::new(),
    }
}

/// Formats an import plan identically to TS `formatImportPlan`.
pub fn format_import_plan(plan: &Value) -> String {
    let src = plan
        .get("sourceWorkspaceId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let dst = plan
        .get("targetWorkspaceId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut lines = vec![format!("From workspace {src} into {dst}")];
    let rooms = plan
        .get("rooms")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    for (kind, heading) in KIND_ORDER {
        let matching: Vec<&Value> = rooms
            .iter()
            .filter(|r| {
                r.get("kind").and_then(Value::as_str) == Some(*kind)
                    && r.get("counted").and_then(Value::as_bool) == Some(true)
            })
            .collect();
        if matching.is_empty() {
            continue;
        }
        let mut parts = Vec::new();
        for (pred, label) in [
            (
                matching
                    .iter()
                    .filter(|r| {
                        r.get("action").and_then(Value::as_str) == Some("merge")
                            && r.get("state").and_then(Value::as_str) == Some("new")
                    })
                    .count(),
                "new",
            ),
            (
                matching
                    .iter()
                    .filter(|r| {
                        r.get("action").and_then(Value::as_str) == Some("merge")
                            && r.get("state").and_then(Value::as_str) == Some("merge")
                    })
                    .count(),
                "updated",
            ),
            (
                matching
                    .iter()
                    .filter(|r| {
                        r.get("action").and_then(Value::as_str) == Some("merge")
                            && r.get("state").and_then(Value::as_str) == Some("unchanged")
                    })
                    .count(),
                "already here",
            ),
            (
                matching
                    .iter()
                    .filter(|r| r.get("action").and_then(Value::as_str) == Some("skip"))
                    .count(),
                "skipped",
            ),
        ] {
            if pred > 0 {
                parts.push(format!("{pred} {label}"));
            }
        }
        lines.push(format!("{heading}: {}", parts.join(", ")));
    }
    for room in rooms {
        if room.get("action").and_then(Value::as_str) != Some("skip") {
            continue;
        }
        let kind_name = lowercase_first(kind_display_name(
            room.get("kind").and_then(Value::as_str).unwrap_or("other"),
        ));
        let name = match room.get("label").and_then(Value::as_str) {
            Some(label) => format!("\"{label}\" ({kind_name})"),
            None => kind_name,
        };
        let detail = room
            .get("detail")
            .and_then(Value::as_str)
            .or_else(|| {
                room.get("reason")
                    .and_then(Value::as_str)
                    .map(skip_reason_label)
            })
            .unwrap_or("");
        lines.push(format!("Skipped {name}: {detail}"));
    }
    if let Some(gaps) = plan.get("gaps").and_then(Value::as_array) {
        for gap in gaps {
            let id = gap.get("id").and_then(Value::as_str).unwrap_or("");
            let kind = gap.get("kind").and_then(Value::as_str).unwrap_or("");
            let reason = gap.get("reason").and_then(Value::as_str).unwrap_or("");
            lines.push(format!("Not in this bundle: {id} ({kind}): {reason}"));
        }
    }
    lines.join("\n")
}

/// Resolves `--workspace` (or `LODY_WORKSPACE_ID`) against `workspace-catalog.json`.
pub(crate) fn resolve_workspace_target(
    data_dir: &Path,
    selector: Option<&str>,
    env_workspace: Option<&str>,
) -> PortResult<(String, Option<String>)> {
    let wanted = selector
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| env_workspace.map(str::trim).filter(|s| !s.is_empty()));
    let catalog_path = data_dir.join("workspace-catalog.json");
    let raw = match std::fs::read_to_string(&catalog_path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if let Some(ws) = wanted {
                return Ok((ws.to_string(), None));
            }
            return Ok(("local".to_string(), None));
        }
        Err(err) => {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("Failed to read workspace catalog: {err}"),
            ));
        }
    };
    let catalog: Value = serde_json::from_str(&raw).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("Invalid workspace catalog JSON: {err}"),
        )
    })?;
    let machine_id = catalog
        .pointer("/machine/machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let workspaces = catalog
        .get("workspaces")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let candidates: Vec<&Value> = workspaces
        .iter()
        .filter(|row| {
            let active = row
                .get("state")
                .and_then(Value::as_str)
                .is_none_or(|state| state == "active");
            if !active {
                return false;
            }
            let Some(wanted) = wanted else {
                return true;
            };
            ["workspaceId", "slug", "name"]
                .iter()
                .any(|field| row.get(*field).and_then(Value::as_str) == Some(wanted))
        })
        .collect();
    if candidates.len() != 1 {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Choose an active workspace with --workspace; start the daemon first",
        ));
    }
    let workspace_id = candidates[0]
        .get("workspaceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "Choose an active workspace with --workspace; start the daemon first",
            )
        })?;
    Ok((workspace_id.to_string(), machine_id))
}

/// Checks the workspace role recorded in `workspace-catalog.json`.
/// Only local single-user mode (`workspace_id == "local"`) defaults to `"owner"` when absent.
pub(crate) fn authorize_bundle_workspace_role(
    data_dir: &Path,
    workspace_id: &str,
    operation: &str,
) -> PortResult<()> {
    let forbidden = || {
        PortError::new(
            PortErrorKind::Forbidden,
            format!("Only workspace owners and admins can {operation} a workspace bundle"),
        )
    };
    let catalog_path = data_dir.join("workspace-catalog.json");
    let raw = match std::fs::read_to_string(&catalog_path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if workspace_id == "local" {
                return Ok(());
            }
            return Err(forbidden());
        }
        Err(err) => {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("Failed to read workspace catalog: {err}"),
            ));
        }
    };
    let Ok(catalog) = serde_json::from_str::<Value>(&raw) else {
        return Err(forbidden());
    };
    let entry = catalog
        .get("workspaces")
        .and_then(Value::as_array)
        .and_then(|rows| {
            rows.iter()
                .find(|row| row.get("workspaceId").and_then(Value::as_str) == Some(workspace_id))
        });
    let role = match entry {
        Some(row) => row.get("role").and_then(Value::as_str).unwrap_or(""),
        None if workspace_id == "local" => "owner",
        None => return Err(forbidden()),
    };
    if matches!(role, "owner" | "admin") {
        Ok(())
    } else {
        Err(forbidden())
    }
}

fn absolutize_path(path: &Path) -> PortResult<PathBuf> {
    if path.is_absolute() {
        Ok(path.to_path_buf())
    } else {
        let cwd = std::env::current_dir().map_err(|err| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("Failed to resolve current directory: {err}"),
            )
        })?;
        Ok(cwd.join(path))
    }
}

fn call_workspace_bundle(meta: &DaemonRunMetadata, payload: &Value) -> PortResult<Value> {
    let control = Path::new(&meta.control_socket_path);
    let (status, body) = send_unix_http_with_timeout(
        control,
        "POST",
        "/workspace-bundle",
        meta.token.as_deref(),
        &[],
        Some(payload),
        DAEMON_BUNDLE_TIMEOUT,
    )
    .map_err(|err| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("Failed to reach daemon /workspace-bundle: {err}"),
        )
    })?;
    let parsed: Value = serde_json::from_str(&body).map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("Invalid daemon response (HTTP {status}): {err}"),
        )
    })?;
    if parsed.get("ok").and_then(Value::as_bool) != Some(true) {
        let msg = parsed
            .get("error")
            .and_then(Value::as_str)
            .or_else(|| parsed.pointer("/error/message").and_then(Value::as_str))
            .unwrap_or("workspace bundle operation failed");
        return Err(PortError::new(PortErrorKind::Internal, msg.to_string()));
    }
    Ok(parsed
        .get("result")
        .cloned()
        .unwrap_or(Value::Object(Map::new())))
}

fn json_ok_with_fields(result: &Value) -> PortResult<String> {
    let mut obj = Map::new();
    obj.insert("ok".to_string(), Value::Bool(true));
    if let Some(map) = result.as_object() {
        for (k, v) in map {
            obj.insert(k.clone(), v.clone());
        }
    }
    serde_json::to_string(&Value::Object(obj))
        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))
}

pub(crate) fn execute_live_export(
    data_dir: &Path,
    meta: &DaemonRunMetadata,
    args: &WorkspaceExportArgs,
) -> PortResult<String> {
    let env_ws = lody_env::process_env_map()
        .get("LODY_WORKSPACE_ID")
        .cloned();
    let (workspace_id, machine_id) =
        resolve_workspace_target(data_dir, args.workspace.as_deref(), env_ws.as_deref())?;
    let out = absolutize_path(&args.out)?;
    let mut body = Map::new();
    body.insert("operation".to_string(), Value::String("export".to_string()));
    if let Some(mid) = machine_id {
        body.insert("machineId".to_string(), Value::String(mid));
    }
    body.insert("workspaceId".to_string(), Value::String(workspace_id));
    body.insert(
        "out".to_string(),
        Value::String(out.to_string_lossy().into_owned()),
    );
    if args.offline {
        body.insert("offline".to_string(), Value::Bool(true));
    }
    let result = call_workspace_bundle(meta, &Value::Object(body))?;
    if args.json {
        return json_ok_with_fields(&result);
    }
    let rooms = result.get("rooms").and_then(Value::as_u64).unwrap_or(0);
    let blobs = result.get("blobs").and_then(Value::as_u64).unwrap_or(0);
    let file = result.get("file").and_then(Value::as_str).unwrap_or("");
    let mut lines = vec![format!(
        "Exported {rooms} rooms and {blobs} files to {file}"
    )];
    if let Some(gaps) = result.get("gaps").and_then(Value::as_array) {
        for gap in gaps {
            let id = gap.get("id").and_then(Value::as_str).unwrap_or("");
            let kind = gap.get("kind").and_then(Value::as_str).unwrap_or("");
            let reason = gap.get("reason").and_then(Value::as_str).unwrap_or("");
            lines.push(format!("Not included: {id} ({kind}): {reason}"));
        }
    }
    Ok(lines.join("\n"))
}

fn format_import_report(outcome: &Value, json: bool) -> PortResult<String> {
    if json {
        return json_ok_with_fields(outcome);
    }
    let imported = outcome
        .pointer("/result/imported")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let skipped = outcome
        .pointer("/result/skipped")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let mut lines = vec![format!("Imported {imported} rooms; skipped {skipped}.")];
    if let Some(pending) = outcome.get("uploadPending").and_then(Value::as_array)
        && !pending.is_empty()
    {
        let names: Vec<&str> = pending.iter().filter_map(Value::as_str).collect();
        lines.push(format!(
            "Saved locally but not yet uploaded: {}. The daemon retries pending uploads automatically in the background.",
            names.join(", ")
        ));
    }
    Ok(lines.join("\n"))
}

/// Shows what the import will change and asks for confirmation. Goes to stderr, so `--json` keeps
/// stdout to the result.
fn ask_import_confirmation(out: &mut dyn std::io::Write, plan: &Value) -> PortResult<()> {
    write!(
        out,
        "{}\nMerge this bundle into the workspace? [y/N] ",
        format_import_plan(plan)
    )
    .and_then(|()| out.flush())
    .map_err(|err| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("Failed to ask for confirmation: {err}"),
        )
    })
}

pub(crate) fn execute_live_import(
    data_dir: &Path,
    meta: &DaemonRunMetadata,
    args: &WorkspaceImportArgs,
) -> PortResult<String> {
    let env_ws = lody_env::process_env_map()
        .get("LODY_WORKSPACE_ID")
        .cloned();
    let (workspace_id, machine_id) =
        resolve_workspace_target(data_dir, args.workspace.as_deref(), env_ws.as_deref())?;
    let file = absolutize_path(&args.file)?;
    let build_payload = |dry_run: bool| -> Value {
        let mut body = Map::new();
        body.insert("operation".to_string(), Value::String("import".to_string()));
        if let Some(mid) = &machine_id {
            body.insert("machineId".to_string(), Value::String(mid.clone()));
        }
        body.insert(
            "workspaceId".to_string(),
            Value::String(workspace_id.clone()),
        );
        body.insert(
            "file".to_string(),
            Value::String(file.to_string_lossy().into_owned()),
        );
        if dry_run {
            body.insert("dryRun".to_string(), Value::Bool(true));
        }
        Value::Object(body)
    };

    if args.yes && !args.dry_run {
        let outcome = call_workspace_bundle(meta, &build_payload(false))?;
        return format_import_report(&outcome, args.json);
    }

    let preview = call_workspace_bundle(meta, &build_payload(true))?;
    let plan = preview
        .get("plan")
        .cloned()
        .unwrap_or(Value::Object(Map::new()));
    if args.dry_run {
        if args.json {
            let mut obj = Map::new();
            obj.insert("ok".to_string(), Value::Bool(true));
            obj.insert("plan".to_string(), plan);
            return serde_json::to_string(&Value::Object(obj))
                .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()));
        }
        return Ok(format_import_plan(&plan));
    }

    if !std::io::stdin().is_terminal() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Pass --yes to import without confirmation.",
        ));
    }
    ask_import_confirmation(&mut std::io::stderr(), &plan)?;
    let mut answer = String::new();
    std::io::stdin()
        .lock()
        .read_line(&mut answer)
        .map_err(|err| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("Failed to read confirmation: {err}"),
            )
        })?;
    let confirmed = matches!(answer.trim().to_ascii_lowercase().as_str(), "y" | "yes");
    if !confirmed {
        return Ok("Nothing was imported.".to_string());
    }
    let outcome = call_workspace_bundle(meta, &build_payload(false))?;
    format_import_report(&outcome, args.json)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{DispatchPlan, OneShotAction, parse_cli_args};

    #[test]
    fn parses_workspace_export_and_import_flags_and_checks_role_and_selector() {
        let to_vec = |xs: &[&str]| xs.iter().map(|s| (*s).to_string()).collect::<Vec<_>>();
        let exp = parse_cli_args(&to_vec(&[
            "workspace",
            "export",
            "--out",
            "/tmp/a.lodybundle",
            "--workspace",
            "ws-1",
            "--offline",
            "--json",
        ]))
        .unwrap();
        assert_eq!(
            exp,
            DispatchPlan::OneShot(OneShotAction::WorkspaceExport(WorkspaceExportArgs {
                out: PathBuf::from("/tmp/a.lodybundle"),
                workspace: Some("ws-1".to_string()),
                offline: true,
                json: true,
                debug: false,
            }))
        );

        let imp = parse_cli_args(&to_vec(&[
            "workspace",
            "import",
            "/tmp/a.lodybundle",
            "--workspace",
            "my-slug",
            "--dry-run",
            "--yes",
            "--json",
        ]))
        .unwrap();
        assert_eq!(
            imp,
            DispatchPlan::OneShot(OneShotAction::WorkspaceImport(WorkspaceImportArgs {
                file: PathBuf::from("/tmp/a.lodybundle"),
                workspace: Some("my-slug".to_string()),
                dry_run: true,
                yes: true,
                json: true,
                debug: false,
            }))
        );

        let tmp = tempfile::tempdir().unwrap();
        let catalog = r#"{
            "machine": { "machineId": "m-cat" },
            "workspaces": [
                { "workspaceId": "ws_admin", "slug": "team-a", "name": "Team A", "role": "admin", "state": "active" },
                { "workspaceId": "ws_member", "slug": "team-b", "name": "Team B", "role": "member", "state": "active" }
            ]
        }"#;
        std::fs::write(tmp.path().join("workspace-catalog.json"), catalog).unwrap();

        assert_eq!(
            resolve_workspace_target(tmp.path(), Some("team-a"), None).unwrap(),
            ("ws_admin".to_string(), Some("m-cat".to_string()))
        );
        assert!(resolve_workspace_target(tmp.path(), None, None).is_err());
        assert!(authorize_bundle_workspace_role(tmp.path(), "ws_admin", "export").is_ok());
        let member_err =
            authorize_bundle_workspace_role(tmp.path(), "ws_member", "export").unwrap_err();
        assert_eq!(member_err.kind, PortErrorKind::Forbidden);

        // Hosted workspace missing from catalog must be refused; `local` still allowed.
        for op in ["export", "import"] {
            let missing_err =
                authorize_bundle_workspace_role(tmp.path(), "ws_missing", op).unwrap_err();
            assert_eq!(missing_err.kind, PortErrorKind::Forbidden);
        }
        assert!(authorize_bundle_workspace_role(tmp.path(), "local", "export").is_ok());

        let empty_tmp = tempfile::tempdir().unwrap();
        for op in ["export", "import"] {
            let no_cat_err =
                authorize_bundle_workspace_role(empty_tmp.path(), "ws_hosted", op).unwrap_err();
            assert_eq!(no_cat_err.kind, PortErrorKind::Forbidden);
        }
        assert!(authorize_bundle_workspace_role(empty_tmp.path(), "local", "import").is_ok());
    }

    #[test]
    fn interactive_import_shows_the_plan_and_the_question_before_reading_an_answer() {
        let plan = serde_json::json!({
            "sourceWorkspaceId": "ws-old",
            "targetWorkspaceId": "ws-new",
            "rooms": [],
        });
        let mut shown = Vec::new();
        ask_import_confirmation(&mut shown, &plan).unwrap();
        let shown = String::from_utf8(shown).unwrap();
        assert!(shown.starts_with("From workspace ws-old into ws-new"));
        assert!(shown.ends_with("Merge this bundle into the workspace? [y/N] "));
    }

    #[test]
    fn import_report_mentions_automatic_retry_not_nonexistent_sync_command() {
        let outcome = serde_json::json!({
            "result": { "imported": 2, "skipped": 0 },
            "uploadPending": ["session-s1"],
        });
        let report = format_import_report(&outcome, false).unwrap();
        assert!(!report.contains("lody sync"), "report: {report}");
        assert!(report.contains("session-s1"), "report: {report}");
        assert!(
            report.to_lowercase().contains("automatically"),
            "report: {report}"
        );
    }

    #[test]
    fn formats_import_plan_matching_ts_shape() {
        let plan: Value = serde_json::from_str(
            r#"{
                "sourceWorkspaceId": "ws_a",
                "targetWorkspaceId": "ws_b",
                "rooms": [
                    { "kind": "conversations", "counted": true, "action": "merge", "state": "new" },
                    { "kind": "conversations", "counted": true, "action": "skip", "reason": "unrelated-same-id", "label": "Chat 1" }
                ],
                "gaps": [
                    { "id": "session-x", "kind": "unreadable", "reason": "offline" }
                ]
            }"#,
        )
        .unwrap();
        let out = format_import_plan(&plan);
        assert_eq!(
            out,
            "From workspace ws_a into ws_b\n\
             Conversations: 1 new, 1 skipped\n\
             Skipped \"Chat 1\" (conversations): same ID, unrelated history\n\
             Not in this bundle: session-x (unreadable): offline"
        );
    }
}
