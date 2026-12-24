use crate::DaemonDependencies;
use crate::kernel_action_exec::SessionSlot;
use crate::session_history_sink::LoroHistorySink;
use lody_ports::{
    ClockPort, DataPlaneRoom, DataPlaneSyncPort, DiffCaptureScope, DiffStorePort,
    LoroMetaSessionInfo, LoroSessionDocMutation, SessionId, TurnDiffBaseline, TurnDiffRoot,
    TurnDiffSummary, TurnFileEvidenceEvent, TurnId, WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::Mutex;
use serde_json::{Map, Value, json};
use std::collections::BTreeSet;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

const MAX_PARENT_HOPS: usize = 16;
const MEMBER_STORE_PREFIX: &str = "/lody-roots/";
const MEMBER_WIRE_PREFIX: &str = "\0lody-root:";

/// Converts a diff-store path (`/lody-roots/member:<id>/<rel>`) to the TS wire path
/// (`\0lody-root:member:<id>/<rel>`), leaving `main` paths unchanged.
pub(crate) fn store_path_to_wire_file_path(stored_path: &str) -> String {
    if let Some(rest) = stored_path.strip_prefix(MEMBER_STORE_PREFIX) {
        format!("{MEMBER_WIRE_PREFIX}{rest}")
    } else {
        stored_path.to_string()
    }
}

pub(crate) fn wire_file_diff_from_summary(summary: &TurnDiffSummary) -> Vec<Value> {
    summary
        .files
        .iter()
        .map(|file| {
            json!({
                "filePath": store_path_to_wire_file_path(&file.relative_path),
                "add": file.additions,
                "del": file.deletions,
            })
        })
        .collect()
}

fn non_empty_str(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn sanitize_safe_segment(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains(['/', '\\', '\0'])
        || trimmed.contains("..")
    {
        return None;
    }
    Some(trimmed.to_string())
}

fn sanitize_worktree_session_segment(session_id: &str) -> Option<String> {
    let safe = sanitize_safe_segment(session_id)?;
    let filtered: String = safe
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    (filtered == session_id && !filtered.is_empty()).then_some(filtered)
}

fn validate_relative_member_path(rel_path: &str) -> Option<String> {
    if rel_path.is_empty() || rel_path.contains('\0') || rel_path.starts_with('/') {
        return None;
    }
    let mut normalized = Vec::new();
    for component in Path::new(rel_path).components() {
        match component {
            Component::Normal(part) => {
                let s = part.to_str()?;
                if s.is_empty() || s == ".git" {
                    return None;
                }
                normalized.push(s.to_string());
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    (!normalized.is_empty()).then(|| normalized.join("/"))
}

fn resolve_contained_member_dir(group_root: &Path, member_rel_path: &str) -> Option<PathBuf> {
    let expected_rel = validate_relative_member_path(member_rel_path)?;
    let canonical_root = std::fs::canonicalize(group_root).ok()?;
    let canonical_member = std::fs::canonicalize(canonical_root.join(&expected_rel)).ok()?;
    if !canonical_member.is_dir() {
        return None;
    }
    let rel = canonical_member.strip_prefix(&canonical_root).ok()?;
    let rel_posix = rel
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => s.to_str().map(ToOwned::to_owned),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/");
    (rel_posix == expected_rel).then_some(canonical_member)
}

fn verified_worktree(data_dir: Option<&Path>, path: &Path) -> Option<PathBuf> {
    let base = data_dir?;
    let suffix = path.strip_prefix(base.join("repos")).ok()?;
    let resolved = std::fs::canonicalize(path).ok()?;
    let expected = std::fs::canonicalize(base).ok()?.join("repos").join(suffix);
    (resolved.is_dir() && resolved == expected).then_some(resolved)
}

fn resolve_owner_meta_fields(
    data_plane: &dyn DataPlaneSyncPort,
    expected_machine_id: &str,
    workspace_id: &WorkspaceId,
    start_session_id: &str,
) -> Option<(String, Map<String, Value>)> {
    let mut visited = BTreeSet::new();
    let mut current_sid = start_session_id.to_string();
    for _ in 0..MAX_PARENT_HOPS {
        if !visited.insert(current_sid.clone()) {
            return None;
        }
        let fields = data_plane
            .read_session_meta_fields_map(workspace_id, &current_sid)
            .ok()??;
        let deleted = fields
            .get("deleted")
            .or_else(|| fields.get("isDeleted"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || fields.get("deletedAt").is_some_and(|v| !v.is_null());
        if deleted || fields.get("machineId").and_then(Value::as_str) != Some(expected_machine_id) {
            return None;
        }
        if let Some(parent_sid) = non_empty_str(fields.get("parentSessionId")) {
            current_sid = parent_sid;
            continue;
        }
        return Some((current_sid, fields));
    }
    None
}

/// Resolves writable diff roots for a turn (`member:<id>` for multi-repo `projectRun`
/// sessions, or `main` pointing at `cwd`).
pub(crate) fn resolve_turn_diff_roots(
    data_plane: &dyn DataPlaneSyncPort,
    machine_id: &str,
    data_dir: Option<&Path>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    cwd: &Path,
) -> (Vec<TurnDiffRoot>, bool) {
    if let Some((owner_sid, fields)) =
        resolve_owner_meta_fields(data_plane, machine_id, workspace_id, session_id)
        && let Some(project_run) = fields.get("projectRun").and_then(Value::as_object)
    {
        let group_root = non_empty_str(project_run.get("root"))
            .and_then(|root| sanitize_safe_segment(&root))
            .and_then(|safe_root| {
                let safe_sid = sanitize_worktree_session_segment(&owner_sid)?;
                data_dir.map(|dir| {
                    dir.join("repos")
                        .join(safe_root)
                        .join("worktrees")
                        .join(safe_sid)
                })
            })
            .and_then(|root| verified_worktree(data_dir, &root));
        let mut roots = Vec::new();
        if let (Some(group_root), Some(members)) = (
            group_root,
            project_run.get("members").and_then(Value::as_object),
        ) {
            for (member_id, member) in members {
                let Some(member_obj) = member.as_object() else {
                    continue;
                };
                if matches!(
                    non_empty_str(member_obj.get("access")).as_deref(),
                    Some("additional" | "link")
                ) {
                    continue;
                }
                let Some(member_rel) = non_empty_str(member_obj.get("path")) else {
                    continue;
                };
                if let Some(dir) = resolve_contained_member_dir(&group_root, &member_rel) {
                    roots.push(TurnDiffRoot {
                        root_id: format!("member:{member_id}"),
                        path: dir,
                    });
                }
            }
        }
        return (roots, true);
    }

    (
        vec![TurnDiffRoot {
            root_id: "main".to_string(),
            path: cwd.to_path_buf(),
        }],
        false,
    )
}

/// Starts a lightweight pre-turn Git baseline capture without delaying turn start.
/// Turn finalization uses the baseline only if it already finished by the time the turn ends.
pub(crate) fn start_baseline_capture_for_turn_start(
    deps: &Arc<DaemonDependencies>,
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    data_dir: Option<&Path>,
    workspace_id: &WorkspaceId,
    meta: &LoroMetaSessionInfo,
    cwd: &Path,
    slot: &Arc<Mutex<SessionSlot>>,
) {
    let (tx, rx) = tokio::sync::oneshot::channel();
    {
        let mut guard = slot.lock();
        guard.turn_file_evidence.clear();
        guard.turn_diff_baseline_rx = Some(rx);
    }

    let diff_store = Arc::clone(&deps.diff_store);
    let dp = Arc::clone(data_plane);
    let machine_id = deps.machine_id.0.clone();
    let dir_owned = data_dir.map(Path::to_path_buf);
    let ws = workspace_id.clone();
    let sid = meta.session_id.clone();
    let cwd_owned = cwd.to_path_buf();

    drop(tokio::task::spawn_blocking(move || {
        let (roots, is_project_run) = resolve_turn_diff_roots(
            dp.as_ref(),
            &machine_id,
            dir_owned.as_deref(),
            &ws,
            &sid,
            &cwd_owned,
        );
        let baseline = diff_store.capture_turn_baseline(&roots);
        if tx.send((baseline, is_project_run)).is_err() {
            lody_telemetry::tracing::debug!("turn_file_diff.baseline_dropped");
        }
    }));
}

/// Writes non-empty `fileDiff` onto `assistant_id` in place (Loro) or via Roost CAS.
/// Never fails the turn; errors are logged and ignored.
pub(crate) async fn persist_assistant_file_diff(
    sink: &LoroHistorySink,
    assistant_id: &str,
    file_diff: Vec<Value>,
) {
    if assistant_id.is_empty() || file_diff.is_empty() {
        return;
    }
    let mutation = LoroSessionDocMutation::SetAssistantFileDiff {
        assistant_id: assistant_id.to_string(),
        file_diff,
    };
    let task = if let Some(write) = sink.writer.clone() {
        tokio::task::spawn_blocking(move || write(&mutation))
    } else {
        let dp = Arc::clone(&sink.data_plane);
        let ws = sink.workspace_id.clone();
        let sid = sink.session_id.clone();
        let is_roost = sink.is_roost;
        tokio::task::spawn_blocking(move || {
            dp.mutate_loro_session_doc(&ws, &sid, is_roost, &mutation)
        })
    };
    match task.await {
        Ok(Ok(_)) => {
            if let Some(push) = sink.push_sink.read().clone() {
                push.notify_room_updated(
                    &sink.workspace_id.0,
                    DataPlaneRoom::Doc {
                        doc_id: format!("session-{}", sink.session_id),
                    },
                );
            }
            if sink.is_roost
                && let Some(cb) = sink.roost_mutated.read().clone()
            {
                cb(&sink.workspace_id, &sink.session_id);
            }
        }
        Ok(Err(err)) => {
            lody_telemetry::tracing::warn!(
                workspace_id = %sink.workspace_id.0,
                session_id = %sink.session_id,
                assistant_id = %assistant_id,
                error = %err,
                "turn_file_diff.persist_failed"
            );
        }
        Err(err) => {
            lody_telemetry::tracing::warn!(
                workspace_id = %sink.workspace_id.0,
                session_id = %sink.session_id,
                assistant_id = %assistant_id,
                error = %err,
                "turn_file_diff.persist_join_failed"
            );
        }
    }
}

/// Captures the turn diff only for paths reported in `evidence` (keyed under `assistant_id`
/// so UI clicks resolve it) and writes `fileDiff` onto the assistant entry when at least one
/// file changed. No reported evidence means no `fileDiff` and no Git/SQLite work.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn capture_and_persist_turn_file_diff(
    diff_store: Arc<dyn DiffStorePort>,
    data_plane: Arc<dyn DataPlaneSyncPort>,
    machine_id: String,
    data_dir: Option<PathBuf>,
    workspace_id: WorkspaceId,
    session_id: String,
    assistant_id: String,
    workdir: Option<PathBuf>,
    baseline_rx: Option<tokio::sync::oneshot::Receiver<(TurnDiffBaseline, bool)>>,
    evidence: Vec<TurnFileEvidenceEvent>,
    scope: DiffCaptureScope,
    clock: Arc<dyn ClockPort>,
    sink: LoroHistorySink,
    slot: Arc<Mutex<SessionSlot>>,
) {
    if assistant_id.is_empty() || evidence.is_empty() {
        return;
    }
    let Some(cwd) = workdir else {
        return;
    };
    let finished_baseline = baseline_rx.and_then(|mut rx| rx.try_recv().ok());
    if let Some((ref baseline, true)) = finished_baseline
        && !baseline.roots.is_empty()
    {
        slot.lock().state.has_worktree_or_project = true;
    }
    let baseline = finished_baseline.map(|(b, _)| b);

    let sid = SessionId(session_id.clone());
    let tid = TurnId(assistant_id.clone());
    let now_ms = clock.now_epoch_ms().as_i64();

    let captured = tokio::task::spawn_blocking(move || {
        let (roots, _) = resolve_turn_diff_roots(
            data_plane.as_ref(),
            &machine_id,
            data_dir.as_deref(),
            &workspace_id,
            &session_id,
            &cwd,
        );
        diff_store.capture_turn_snapshot_with_evidence(
            &workspace_id,
            &sid,
            &tid,
            &roots,
            baseline.as_ref(),
            &evidence,
            &scope,
            now_ms,
        )
    })
    .await;

    let Some(res) = captured.warn_on_err("turn_file_diff.capture_join") else {
        return;
    };
    let summary = match res {
        Ok(summary) => summary,
        Err(err) => {
            lody_telemetry::tracing::debug!(error = %err, "turn_file_diff.capture_failed");
            return;
        }
    };
    if summary.files.is_empty() || slot.lock().ownership_lost {
        return;
    }
    let wire_entries = wire_file_diff_from_summary(&summary);
    persist_assistant_file_diff(&sink, &assistant_id, wire_entries).await;
}
