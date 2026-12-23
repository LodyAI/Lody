//! Collects per-turn file-change evidence reported by the Agent via ACP tool calls
//! (and `fs/write_text_file` once wired), matching `apps/cli/src/lib/acp/history.ts`.

use lody_ports::{TurnFileEvidenceEvent, TurnFileReplacement};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};

const V2_LEGACY_DIFFS_META_KEY: &str = "ai.lody/v2_diffs";

#[derive(Default)]
struct DiffBlockAcc {
    old_text: Option<String>,
    new_text: String,
    is_create: bool,
}

#[derive(Default)]
struct ToolEvidenceAcc {
    kind: Option<String>,
    raw_input: Option<Map<String, Value>>,
    locations: Vec<Value>,
    replacement: Option<TurnFileReplacement>,
    diffs_by_path: BTreeMap<String, DiffBlockAcc>,
    /// Index in `events` of the StandardDiff emitted per path by this tool call.
    /// Repeated updates for the same `(tool_call_id, path)` overwrite that slot in place so
    /// the latest content wins while preserving chronological tool-call order.
    emitted_diff_indices: BTreeMap<String, usize>,
    v2_diffs: Option<Vec<Value>>,
}

#[derive(Default)]
pub(crate) struct TurnFileEvidenceCollector {
    per_tool: BTreeMap<String, ToolEvidenceAcc>,
    events: Vec<TurnFileEvidenceEvent>,
}

impl TurnFileEvidenceCollector {
    pub(crate) fn clear(&mut self) {
        self.per_tool.clear();
        self.events.clear();
    }

    #[allow(dead_code)]
    pub(crate) fn record_write_text_file(
        &mut self,
        path: String,
        old_text: Option<String>,
        new_text: String,
    ) {
        if path.trim().is_empty() {
            return;
        }
        self.events.push(TurnFileEvidenceEvent::WriteTextFile {
            path,
            old_text,
            new_text,
        });
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn record_tool_call_detail(
        &mut self,
        tool_call_id: &str,
        status: &str,
        kind: Option<&str>,
        raw_input: Option<&Value>,
        raw_output: Option<&Value>,
        content: Option<&Value>,
        meta: Option<&Value>,
        locations: &[Value],
    ) {
        let acc = self.per_tool.entry(tool_call_id.to_string()).or_default();
        if let Some(k) = kind.filter(|k| !k.is_empty()) {
            acc.kind = Some(k.to_string());
        }
        let raw_input_obj = raw_input.and_then(Value::as_object);
        if let Some(obj) = raw_input_obj {
            acc.raw_input = Some(obj.clone());
            if let Some(rep) = extract_edit_replacement(obj) {
                acc.replacement = Some(rep);
            }
        }
        if !locations.is_empty() {
            acc.locations = locations.to_vec();
        }
        let update_v2_diffs = read_v2_diffs_from_meta(meta);
        if let Some(ref diffs) = update_v2_diffs {
            acc.v2_diffs = Some(diffs.clone());
        }

        // Only omission reuses the earlier list; an explicit list replaces it wholly.
        if let Some(content_val) = content {
            acc.diffs_by_path.clear();
            if let Some(items) = content_val.as_array() {
                for item in items {
                    if item.get("type").and_then(Value::as_str) != Some("diff") {
                        continue;
                    }
                    let Some(path) = item.get("path").and_then(Value::as_str) else {
                        continue;
                    };
                    let Some(new_text) = item.get("newText").and_then(Value::as_str) else {
                        continue;
                    };
                    let old_val = item.get("oldText");
                    let old_text = match old_val {
                        Some(Value::String(s)) => Some(s.clone()),
                        Some(Value::Null) | None => None,
                        _ => continue,
                    };
                    let is_create = old_text.is_none();
                    acc.diffs_by_path.insert(
                        path.to_string(),
                        DiffBlockAcc {
                            old_text: old_text.clone(),
                            new_text: new_text.to_string(),
                            is_create,
                        },
                    );
                    let ev = TurnFileEvidenceEvent::StandardDiff {
                        path: path.to_string(),
                        old_text,
                        new_text: new_text.to_string(),
                    };
                    if let Some(&idx) = acc.emitted_diff_indices.get(path) {
                        self.events[idx] = ev;
                    } else {
                        let idx = self.events.len();
                        acc.emitted_diff_indices.insert(path.to_string(), idx);
                        self.events.push(ev);
                    }
                }
            }
        }

        if status != "completed" {
            return;
        }

        let effective_v2 = update_v2_diffs.as_deref().or_else(|| {
            content
                .is_none()
                .then_some(acc.v2_diffs.as_deref())
                .flatten()
        });
        let v2_evidence = effective_v2
            .map(edit_evidence_from_v2_diffs)
            .unwrap_or_default();

        let mut seen_paths: BTreeSet<String> = BTreeSet::new();
        let mut emitted = Vec::new();

        // Codex apply_patch reports its change map on rawOutput (rawInput on begin).
        if let Some(raw_changes) = raw_output.or(raw_input) {
            for ev in edit_evidence_from_raw_changes(raw_changes) {
                if seen_paths.insert(ev_primary_path(&ev).to_string()) {
                    emitted.push(ev);
                }
            }
        }

        let replacement = raw_input_obj
            .and_then(extract_edit_replacement)
            .or_else(|| acc.replacement.clone());
        let v2_len = v2_evidence.len();
        for mut item in v2_evidence {
            if !seen_paths.insert(ev_primary_path(&item).to_string()) {
                continue;
            }
            if v2_len == 1
                && let Some(ref rep) = replacement
                && let TurnFileEvidenceEvent::Update {
                    replacement: ref mut slot,
                    ..
                } = item
            {
                *slot = Some(rep.clone());
            }
            emitted.push(item);
        }

        for (diff_path, diff_acc) in &acc.diffs_by_path {
            if !seen_paths.insert(diff_path.clone()) {
                continue;
            }
            // Skip duplicate gap event when this tool call already emitted a strong StandardDiff
            // for the same path. Only emit if repairing a null-oldText create with a replacement.
            if acc.emitted_diff_indices.contains_key(diff_path)
                && !(diff_acc.is_create && replacement.is_some())
            {
                continue;
            }
            if diff_acc.is_create && replacement.is_none() {
                emitted.push(TurnFileEvidenceEvent::Add {
                    path: diff_path.clone(),
                });
            } else {
                let content_diff = diff_acc.old_text.as_ref().map(|old| TurnFileReplacement {
                    old_text: old.clone(),
                    new_text: diff_acc.new_text.clone(),
                });
                emitted.push(TurnFileEvidenceEvent::Update {
                    path: diff_path.clone(),
                    unified_diff: None,
                    content_diff,
                    replacement: replacement.clone(),
                });
            }
        }

        if emitted.is_empty() && acc.kind.as_deref() == Some("edit") {
            let eff_input = raw_input_obj.or(acc.raw_input.as_ref());
            let raw_output_obj = raw_output.and_then(Value::as_object);
            let input_path = non_empty_field(eff_input, "path")
                .or_else(|| non_empty_field(raw_output_obj, "path"))
                .or_else(|| {
                    let locs = if !locations.is_empty() {
                        locations
                    } else {
                        acc.locations.as_slice()
                    };
                    locs.iter()
                        .find_map(|loc| loc.get("path").and_then(Value::as_str))
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                });
            if let Some(path) = input_path {
                let single_edit = eff_input
                    .and_then(|obj| obj.get("edits"))
                    .and_then(Value::as_array)
                    .and_then(|list| {
                        let pairs: Vec<TurnFileReplacement> = list
                            .iter()
                            .filter_map(|entry| {
                                let o = entry.as_object()?;
                                Some(TurnFileReplacement {
                                    old_text: o.get("oldText")?.as_str()?.to_string(),
                                    new_text: o.get("newText")?.as_str()?.to_string(),
                                })
                            })
                            .collect();
                        (pairs.len() == 1).then(|| pairs[0].clone())
                    })
                    .or(replacement);
                emitted.push(TurnFileEvidenceEvent::Update {
                    path,
                    unified_diff: None,
                    content_diff: None,
                    replacement: single_edit,
                });
            }
        }

        self.events.extend(emitted);
    }

    pub(crate) fn take_events(&mut self) -> Vec<TurnFileEvidenceEvent> {
        self.per_tool.clear();
        std::mem::take(&mut self.events)
    }
}

fn ev_primary_path(ev: &TurnFileEvidenceEvent) -> &str {
    match ev {
        TurnFileEvidenceEvent::WriteTextFile { path, .. }
        | TurnFileEvidenceEvent::StandardDiff { path, .. }
        | TurnFileEvidenceEvent::Add { path }
        | TurnFileEvidenceEvent::Update { path, .. }
        | TurnFileEvidenceEvent::Delete { path, .. }
        | TurnFileEvidenceEvent::Move { path, .. } => path.as_str(),
    }
}

fn non_empty_field(map: Option<&Map<String, Value>>, key: &str) -> Option<String> {
    map.and_then(|m| m.get(key))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn extract_edit_replacement(raw_input: &Map<String, Value>) -> Option<TurnFileReplacement> {
    if let (Some(old), Some(new)) = (
        raw_input.get("old_string").and_then(Value::as_str),
        raw_input.get("new_string").and_then(Value::as_str),
    ) {
        return Some(TurnFileReplacement {
            old_text: old.to_string(),
            new_text: new.to_string(),
        });
    }
    if let (Some(old), Some(new)) = (
        raw_input.get("oldText").and_then(Value::as_str),
        raw_input.get("newText").and_then(Value::as_str),
    ) {
        return Some(TurnFileReplacement {
            old_text: old.to_string(),
            new_text: new.to_string(),
        });
    }
    None
}

fn edit_evidence_from_raw_changes(raw_value: &Value) -> Vec<TurnFileEvidenceEvent> {
    let Some(changes) = raw_value.get("changes").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (entry_path, change) in changes {
        if entry_path.is_empty() {
            continue;
        }
        let Some(record) = change.as_object() else {
            continue;
        };
        let unified_diff = record
            .get("unified_diff")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        if let Some(move_path) = record
            .get("move_path")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            out.push(TurnFileEvidenceEvent::Move {
                path: entry_path.clone(),
                move_path: move_path.to_string(),
                unified_diff,
            });
            continue;
        }
        match record
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("update")
        {
            "add" => out.push(TurnFileEvidenceEvent::Add {
                path: entry_path.clone(),
            }),
            "delete" => out.push(TurnFileEvidenceEvent::Delete {
                path: entry_path.clone(),
                unified_diff,
                deleted_text: None,
            }),
            _ => out.push(TurnFileEvidenceEvent::Update {
                path: entry_path.clone(),
                unified_diff,
                content_diff: None,
                replacement: None,
            }),
        }
    }
    out
}

fn read_v2_diffs_from_meta(meta: Option<&Value>) -> Option<Vec<Value>> {
    let raw = meta?
        .as_object()?
        .get(V2_LEGACY_DIFFS_META_KEY)?
        .as_array()?;
    let diffs: Vec<Value> = raw
        .iter()
        .filter(|entry| {
            let Some(obj) = entry.as_object() else {
                return false;
            };
            (obj.get("kind").and_then(Value::as_str) == Some("git_patch")
                && obj.get("patch").is_some_and(Value::is_string))
                || (obj.get("kind").and_then(Value::as_str) == Some("changes")
                    && obj.get("changes").is_some_and(Value::is_array))
        })
        .cloned()
        .collect();
    Some(diffs)
}

fn strip_git_prefix(path: &str, prefix: &str) -> String {
    path.strip_prefix(prefix).unwrap_or(path).to_string()
}

fn normalize_patch_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches('"');
    if trimmed.is_empty() || trimmed == "/dev/null" {
        return None;
    }
    Some(trimmed.replace('\\', "/"))
}

fn parse_git_patch_headers(patch_text: &str) -> Vec<TurnFileEvidenceEvent> {
    let mut out = Vec::new();
    let mut current_old: Option<String> = None;
    let mut current_new: Option<String> = None;
    let mut rename_from: Option<String> = None;
    let mut rename_to: Option<String> = None;
    let mut section_lines: Vec<&str> = Vec::new();

    let flush = |out: &mut Vec<TurnFileEvidenceEvent>,
                 old: &mut Option<String>,
                 new: &mut Option<String>,
                 rfrom: &mut Option<String>,
                 rto: &mut Option<String>,
                 lines: &mut Vec<&str>| {
        let unified_diff = (!lines.is_empty()).then(|| lines.join("\n"));
        lines.clear();
        if let (Some(f), Some(t)) = (rfrom.take(), rto.take())
            && f != t
        {
            out.push(TurnFileEvidenceEvent::Move {
                path: f,
                move_path: t,
                unified_diff,
            });
            *old = None;
            *new = None;
            return;
        }
        *rfrom = None;
        *rto = None;
        match (old.take(), new.take()) {
            (None, Some(n)) => out.push(TurnFileEvidenceEvent::Add { path: n }),
            (Some(o), None) => out.push(TurnFileEvidenceEvent::Delete {
                path: o,
                unified_diff,
                deleted_text: None,
            }),
            (Some(o), Some(n)) if o != n => out.push(TurnFileEvidenceEvent::Move {
                path: o,
                move_path: n,
                unified_diff,
            }),
            (Some(o), Some(_)) => out.push(TurnFileEvidenceEvent::Update {
                path: o,
                unified_diff,
                content_diff: None,
                replacement: None,
            }),
            (None, None) => {}
        }
    };

    for line in patch_text.split('\n') {
        let header = line.strip_suffix('\r').unwrap_or(line);
        if header.starts_with("diff --git ") {
            flush(
                &mut out,
                &mut current_old,
                &mut current_new,
                &mut rename_from,
                &mut rename_to,
                &mut section_lines,
            );
            section_lines.push(line);
            continue;
        }
        section_lines.push(line);
        if let Some(rest) = header.strip_prefix("rename from ") {
            rename_from = normalize_patch_path(rest);
        } else if let Some(rest) = header.strip_prefix("rename to ") {
            rename_to = normalize_patch_path(rest);
        } else if let Some(rest) = header.strip_prefix("--- ") {
            current_old = normalize_patch_path(rest).map(|p| strip_git_prefix(&p, "a/"));
        } else if let Some(rest) = header.strip_prefix("+++ ") {
            current_new = normalize_patch_path(rest).map(|p| strip_git_prefix(&p, "b/"));
        }
    }
    flush(
        &mut out,
        &mut current_old,
        &mut current_new,
        &mut rename_from,
        &mut rename_to,
        &mut section_lines,
    );
    out
}

fn edit_evidence_from_v2_diffs(diffs: &[Value]) -> Vec<TurnFileEvidenceEvent> {
    let mut out = Vec::new();
    for diff in diffs {
        let Some(obj) = diff.as_object() else {
            continue;
        };
        match obj.get("kind").and_then(Value::as_str) {
            Some("changes") => {
                let Some(changes) = obj.get("changes").and_then(Value::as_array) else {
                    continue;
                };
                for ch in changes {
                    let Some(c) = ch.as_object() else {
                        continue;
                    };
                    match c.get("type").and_then(Value::as_str) {
                        Some("create") => {
                            if let Some(p) = c.get("path").and_then(Value::as_str) {
                                out.push(TurnFileEvidenceEvent::Add {
                                    path: p.to_string(),
                                });
                            }
                        }
                        Some("delete") => {
                            if let Some(p) = c.get("path").and_then(Value::as_str) {
                                let deleted_text = c
                                    .get("oldText")
                                    .and_then(Value::as_str)
                                    .filter(|s| !s.is_empty())
                                    .map(ToOwned::to_owned);
                                out.push(TurnFileEvidenceEvent::Delete {
                                    path: p.to_string(),
                                    unified_diff: None,
                                    deleted_text,
                                });
                            }
                        }
                        Some("modify") => {
                            if let Some(p) = c.get("path").and_then(Value::as_str) {
                                let content_diff = match (
                                    c.get("oldText").and_then(Value::as_str),
                                    c.get("newText").and_then(Value::as_str),
                                ) {
                                    (Some(o), Some(n)) if o != n => Some(TurnFileReplacement {
                                        old_text: o.to_string(),
                                        new_text: n.to_string(),
                                    }),
                                    _ => None,
                                };
                                out.push(TurnFileEvidenceEvent::Update {
                                    path: p.to_string(),
                                    unified_diff: None,
                                    content_diff,
                                    replacement: None,
                                });
                            }
                        }
                        Some("rename") => {
                            if let (Some(old_p), Some(new_p)) = (
                                c.get("oldPath").and_then(Value::as_str),
                                c.get("newPath").and_then(Value::as_str),
                            ) {
                                out.push(TurnFileEvidenceEvent::Move {
                                    path: old_p.to_string(),
                                    move_path: new_p.to_string(),
                                    unified_diff: None,
                                });
                            }
                        }
                        _ => {}
                    }
                }
            }
            Some("git_patch") => {
                if let Some(patch) = obj.get("patch").and_then(Value::as_str) {
                    out.extend(parse_git_patch_headers(patch));
                }
            }
            _ => {}
        }
    }
    out
}
