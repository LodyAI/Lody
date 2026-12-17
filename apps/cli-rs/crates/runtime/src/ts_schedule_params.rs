use crate::DaemonRuntime;
use lody_app::{UserId, WorkspaceId};
use lody_ports::backend::GithubRepository;
use lody_ports::{DataPlaneRoom, DataPlaneSyncPort, LocalProjectId};
use serde_json::{Map, Value, json};
use std::collections::BTreeSet;

/// Matches TS `SCHEDULE_DUE_SOON_WINDOW_MS` (90 seconds).
pub(crate) const SCHEDULE_DUE_SOON_WINDOW_MS: i64 = 90_000;

/// Keeps a managed cloud host awake when a scheduled task's next due slot is imminent.
pub(crate) fn mark_tonbo_hold_if_due_soon(
    runtime: &DaemonRuntime,
    next_slot_ms: Option<i64>,
    now_ms: i64,
) {
    if next_slot_ms.is_some_and(|next| next <= now_ms.saturating_add(SCHEDULE_DUE_SOON_WINDOW_MS)) {
        runtime.tonbo_hold.mark_activity("schedule-due-soon");
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ResolvedScheduleProjectMeta {
    Local(Value),
    Github {
        project: Value,
        repo_full_name: String,
        base_branch: String,
    },
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ResolvedScheduleAgentOverrides {
    pub mode_id: Option<String>,
    pub model_id: Option<String>,
    pub config_option_values: Option<Map<String, Value>>,
}

pub(crate) fn raw_definition_local_project_id(raw_definition: &Value) -> Option<LocalProjectId> {
    let project = raw_definition.get("project")?.as_object()?;
    if project.get("kind").and_then(Value::as_str) != Some("local") {
        return None;
    }
    project
        .get("localProjectId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| LocalProjectId(s.to_string()))
}

pub(crate) fn is_github_schedule_project(raw_definition: &Value) -> bool {
    raw_definition
        .get("project")
        .and_then(Value::as_object)
        .and_then(|obj| obj.get("kind"))
        .and_then(Value::as_str)
        == Some("github")
}

fn parse_github_project_ref(raw_definition: &Value) -> Option<(&str, &str)> {
    let obj = raw_definition.get("project")?.as_object()?;
    if obj.get("kind").and_then(Value::as_str) != Some("github") {
        return None;
    }
    let repo = obj
        .get("repoFullName")
        .and_then(Value::as_str)
        .filter(|name| GithubRepository::valid_full_name(name))?;
    let branch = obj
        .get("branch")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|b| !b.is_empty() && !b.starts_with('-') && !b.contains(['\0', '\r', '\n']))?;
    Some((repo, branch))
}

/// Authorizes a `kind: "github"` schedule project against the workspace's enabled
/// GitHub repository catalog for `owner_user_id`. Fails closed in pure-local mode.
pub(crate) async fn authorize_and_resolve_github_project(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    owner_user_id: &UserId,
    is_connected: bool,
    raw_definition: &Value,
) -> Result<Option<ResolvedScheduleProjectMeta>, &'static str> {
    if !is_github_schedule_project(raw_definition) {
        return Ok(None);
    }
    let Some((repo, branch)) = parse_github_project_ref(raw_definition) else {
        return Err("PROJECT_UNAVAILABLE");
    };
    if !is_connected {
        return Err("PROJECT_UNAVAILABLE");
    }
    let repos = runtime
        .github_repositories(workspace_id, owner_user_id, Some(repo), None)
        .await
        .map_err(|_| "PROJECT_UNAVAILABLE")?;
    let Some(matched) = repos
        .into_iter()
        .find(|entry| entry.full_name.eq_ignore_ascii_case(repo))
    else {
        return Err("PROJECT_UNAVAILABLE");
    };
    let canonical_repo = matched.full_name;
    let base_branch = branch.to_string();
    Ok(Some(ResolvedScheduleProjectMeta::Github {
        project: json!({
            "kind": "github",
            "repoFullName": canonical_repo,
            "branch": base_branch,
        }),
        repo_full_name: canonical_repo,
        base_branch,
    }))
}

/// Resolves a `kind: "local"` schedule project against the owning machine's Flock / project store.
/// Returns `Ok(None)` when the schedule has no project (chat-only) or uses a `github` project
/// (which is resolved asynchronously by `authorize_and_resolve_github_project`).
pub(crate) fn resolve_schedule_local_project_meta(
    runtime: &DaemonRuntime,
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    raw_definition: &Value,
) -> Result<Option<ResolvedScheduleProjectMeta>, &'static str> {
    let Some(project_val) = raw_definition.get("project") else {
        return Ok(None);
    };
    let Some(obj) = project_val.as_object() else {
        return Err("PROJECT_UNAVAILABLE");
    };
    match obj.get("kind").and_then(Value::as_str) {
        Some("github") => Ok(None),
        Some("local") => {
            let Some(pid) = obj
                .get("localProjectId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return Err("PROJECT_UNAVAILABLE");
            };

            let (name, root_path) = match dp.read_local_project_entry(workspace_id, machine_id, pid)
            {
                Ok(Some(entry)) => {
                    let name = entry
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(pid)
                        .to_string();
                    let Some(root_path) = entry
                        .get("rootPath")
                        .or_else(|| entry.get("path"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                    else {
                        return Err("PROJECT_UNAVAILABLE");
                    };
                    (name, root_path)
                }
                _ => {
                    let store_match = runtime
                        .deps
                        .projects
                        .for_workspace(workspace_id)
                        .and_then(|s| s.list_projects().ok())
                        .and_then(|all| all.into_iter().find(|p| p.project_id.0 == pid));
                    let Some(rec) = store_match else {
                        return Err("PROJECT_UNAVAILABLE");
                    };
                    (rec.name, rec.root_path.to_string_lossy().to_string())
                }
            };

            let mut proj_map = Map::from_iter([
                ("kind".to_string(), json!("local")),
                ("localProjectId".to_string(), json!(pid)),
                ("name".to_string(), json!(name)),
                ("rootPath".to_string(), json!(root_path)),
            ]);
            if let Some(use_wt) = obj.get("useWorktree").and_then(Value::as_bool) {
                proj_map.insert("useWorktree".to_string(), json!(use_wt));
            }
            for key in ["branch", "githubRepoFullName"] {
                if let Some(val) = obj
                    .get(key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    proj_map.insert(key.to_string(), json!(val));
                }
            }
            Ok(Some(ResolvedScheduleProjectMeta::Local(Value::Object(
                proj_map,
            ))))
        }
        _ => Err("PROJECT_UNAVAILABLE"),
    }
}

pub(crate) fn apply_resolved_project_to_meta(
    meta_obj: &mut Map<String, Value>,
    project: Option<ResolvedScheduleProjectMeta>,
) {
    match project {
        None => {}
        Some(ResolvedScheduleProjectMeta::Local(val)) => {
            meta_obj.insert("project".to_string(), val);
        }
        Some(ResolvedScheduleProjectMeta::Github {
            project,
            repo_full_name,
            base_branch,
        }) => {
            meta_obj.insert("project".to_string(), project);
            meta_obj.insert("repoFullName".to_string(), Value::String(repo_full_name));
            meta_obj.insert("baseBranch".to_string(), Value::String(base_branch));
        }
    }
}

fn project_mcp_key(project: Option<&Value>, machine_id: &str) -> Option<String> {
    let obj = project?.as_object()?;
    match obj.get("kind").and_then(Value::as_str)? {
        "local" => {
            let machine = machine_id.trim();
            let id = obj.get("localProjectId")?.as_str()?.trim();
            if machine.is_empty() || id.is_empty() {
                return None;
            }
            serde_json::to_string(&["v1", "local", machine, id]).ok()
        }
        "github" => {
            let repo = obj
                .get("repoFullName")?
                .as_str()?
                .trim()
                .to_ascii_lowercase();
            if repo.is_empty() {
                return None;
            }
            serde_json::to_string(&["v1", "github", repo.as_str()]).ok()
        }
        _ => None,
    }
}

fn parse_mcp_default_ids(val: Option<&Value>) -> Option<Vec<String>> {
    let ids = val?.as_object()?.get("ids")?.as_array()?;
    let mut out = Vec::with_capacity(ids.len());
    for entry in ids {
        let s = entry.as_str()?.trim();
        if s.is_empty() {
            return None;
        }
        out.push(s.to_string());
    }
    Some(out)
}

/// Resolves the concrete MCP server selection frozen into a scheduled run:
/// - Explicit `definition.mcpServerIds` (including `[]` and non-empty lists) is trimmed
///   and deduplicated preserving order without re-applying defaults.
/// - Omitted `definition.mcpServerIds` inherits project default -> machine default ->
///   workspace `enabledByDefault`.
pub(crate) fn resolve_schedule_mcp_server_ids(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    raw_definition: &Value,
) -> Vec<String> {
    if let Some(explicit) = raw_definition.get("mcpServerIds").and_then(Value::as_array) {
        let mut seen = BTreeSet::new();
        return explicit
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .filter(|s| seen.insert((*s).to_string()))
            .map(ToOwned::to_owned)
            .collect();
    }
    let wf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:wf", workspace_id.0),
    };
    let rows = dp
        .flock_scan_prefix(workspace_id, &wf_room, &["mcpServer"])
        .unwrap_or_default();
    let mut available = BTreeSet::new();
    let mut enabled_by_default = Vec::new();
    for (key, val) in rows {
        if key.len() != 2 || key[0] != "mcpServer" {
            continue;
        }
        let Some(obj) = val.as_object() else {
            continue;
        };
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(key[1].as_str());
        if id.is_empty() {
            continue;
        }
        available.insert(id.to_string());
        if obj.get("enabledByDefault").and_then(Value::as_bool) == Some(true) {
            enabled_by_default.push(id.to_string());
        }
    }
    if available.is_empty() {
        return Vec::new();
    }
    let project_override = project_mcp_key(raw_definition.get("project"), machine_id)
        .and_then(|key| {
            dp.flock_get_value(workspace_id, &wf_room, &["projectMcpDefault", &key])
                .ok()
                .flatten()
        })
        .and_then(|val| parse_mcp_default_ids(Some(&val)));
    let machine_override = if project_override.is_none() && !machine_id.trim().is_empty() {
        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{}", workspace_id.0, machine_id.trim()),
        };
        dp.flock_get_value(workspace_id, &mf_room, &["mcpDefault"])
            .ok()
            .flatten()
            .and_then(|val| parse_mcp_default_ids(Some(&val)))
    } else {
        None
    };
    let selected = project_override
        .or(machine_override)
        .unwrap_or(enabled_by_default);
    let mut seen = BTreeSet::new();
    selected
        .into_iter()
        .filter(|id| available.contains(id) && seen.insert(id.clone()))
        .collect()
}

fn is_sensitive_acp_config_id(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    lower.contains("api_key")
        || lower.contains("api-key")
        || lower.contains("apikey")
        || lower.contains("auth")
        || lower.contains("bearer")
        || lower.contains("credential")
        || lower.contains("password")
        || lower.contains("passwd")
        || lower.contains("secret")
        || lower.contains("token")
}

fn is_fast_mode_config_id(id: &str) -> bool {
    matches!(id, "fast" | "fast-mode")
}

fn select_option_contains_value(opt: &Value, expected: &Value) -> bool {
    let Some(options) = opt.get("options").and_then(Value::as_array) else {
        return true;
    };
    if options.is_empty() {
        return true;
    }
    for entry in options {
        if let Some(group_items) = entry.get("options").and_then(Value::as_array) {
            if group_items.iter().any(|c| c.get("value") == Some(expected)) {
                return true;
            }
        } else if entry.get("value") == Some(expected) {
            return true;
        }
    }
    false
}

fn capability_options_for_model<'a>(capability: &'a Value, model_id: Option<&str>) -> &'a [Value] {
    if let Some(mid) = model_id
        && let Some(arr) = capability
            .get("observedModelConfigOptions")
            .and_then(Value::as_object)
            .and_then(|map| map.get(mid))
            .and_then(Value::as_array)
    {
        return arr.as_slice();
    }
    capability
        .get("configOptions")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

/// Projects legacy stringified ACP booleans (`"true"`/`"false"`) at the Schedule-to-Session
/// boundary without mutating the persisted definition, and validates `modeId`, `modelId`,
/// and `configOptionValues` against cached `acpCapability` when advertised.
pub(crate) fn normalize_and_validate_schedule_agent_overrides(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    config_id: &str,
    raw_definition: &Value,
) -> Result<ResolvedScheduleAgentOverrides, &'static str> {
    let Some(agent_obj) = raw_definition.get("agent").and_then(Value::as_object) else {
        return Err("OWNER_OR_AGENT_UNAVAILABLE");
    };
    let mode_id = match agent_obj.get("modeId") {
        None => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => return Err("OWNER_OR_AGENT_UNAVAILABLE"),
    };
    let model_id = match agent_obj.get("modelId") {
        None => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => return Err("OWNER_OR_AGENT_UNAVAILABLE"),
    };
    let raw_config_opts = match agent_obj.get("configOptionValues") {
        None => None,
        Some(Value::Object(map)) => {
            if map.len() > 50 {
                return Err("OWNER_OR_AGENT_UNAVAILABLE");
            }
            for (k, v) in map {
                if k.is_empty() || k.len() > 100 || is_sensitive_acp_config_id(k) {
                    return Err("OWNER_OR_AGENT_UNAVAILABLE");
                }
                match v {
                    Value::Bool(_) => {}
                    Value::String(s) if s.len() <= 1024 => {}
                    _ => return Err("OWNER_OR_AGENT_UNAVAILABLE"),
                }
            }
            Some(map)
        }
        _ => return Err("OWNER_OR_AGENT_UNAVAILABLE"),
    };

    let mf_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{}", workspace_id.0, machine_id.trim()),
    };
    let capability = dp
        .flock_get_value(workspace_id, &mf_room, &["acpCapability", config_id])
        .ok()
        .flatten();

    let cap_base_opts: &[Value] = capability
        .as_ref()
        .and_then(|c| c.get("configOptions"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    // Step 1: Legacy boolean normalization (`normalizeLegacyScheduleAgent`).
    let normalized_opts = raw_config_opts.map(|opts| {
        let mut out = Map::with_capacity(opts.len());
        for (id, value) in opts {
            let opt = cap_base_opts
                .iter()
                .find(|o| o.get("id").and_then(Value::as_str) == Some(id.as_str()));
            let is_boolean = opt.and_then(|o| o.get("type")).and_then(Value::as_str)
                == Some("boolean")
                || (opt.is_none() && is_fast_mode_config_id(id));
            let projected = match value {
                Value::String(s) if is_boolean && (s == "true" || s == "false") => {
                    Value::Bool(s == "true")
                }
                other => other.clone(),
            };
            out.insert(id.clone(), projected);
        }
        out
    });

    // Step 2: Validate against advertised capabilities if cached.
    if let Some(cap) = capability.as_ref() {
        if let Some(ref mode) = mode_id {
            let mode_opt = cap_base_opts
                .iter()
                .find(|o| o.get("category").and_then(Value::as_str) == Some("mode"));
            let mode_ok = if let Some(opt) = mode_opt {
                select_option_contains_value(opt, &Value::String(mode.clone()))
            } else if let Some(modes) = cap.get("modes").and_then(Value::as_array)
                && !modes.is_empty()
            {
                modes
                    .iter()
                    .any(|m| m.get("id").and_then(Value::as_str) == Some(mode.as_str()))
            } else {
                true
            };
            if !mode_ok {
                return Err("PERMISSION_UNAVAILABLE");
            }
        }

        if let Some(ref model) = model_id {
            let model_opt = cap_base_opts
                .iter()
                .find(|o| o.get("category").and_then(Value::as_str) == Some("model"));
            let model_ok = if let Some(opt) = model_opt {
                select_option_contains_value(opt, &Value::String(model.clone()))
            } else if let Some(models) = cap.get("models").and_then(Value::as_array)
                && !models.is_empty()
            {
                models.iter().any(|m| {
                    m.get("modelId")
                        .or_else(|| m.get("id"))
                        .and_then(Value::as_str)
                        == Some(model.as_str())
                })
            } else {
                true
            };
            if !model_ok {
                return Err("OWNER_OR_AGENT_UNAVAILABLE");
            }
        }

        if let Some(ref opts) = normalized_opts {
            let effective_model_id = model_id.as_deref().or_else(|| {
                cap_base_opts
                    .iter()
                    .find(|o| o.get("category").and_then(Value::as_str) == Some("model"))
                    .and_then(|o| o.get("id").and_then(Value::as_str))
                    .and_then(|id| opts.get(id).and_then(Value::as_str))
            });
            let cap_opts = capability_options_for_model(cap, effective_model_id);
            for (id, value) in opts {
                let Some(opt) = cap_opts
                    .iter()
                    .find(|o| o.get("id").and_then(Value::as_str) == Some(id.as_str()))
                else {
                    continue;
                };
                let opt_type = opt.get("type").and_then(Value::as_str).unwrap_or("");
                let category = opt.get("category").and_then(Value::as_str).unwrap_or("");
                if opt_type == "boolean" {
                    if !value.is_boolean() {
                        return Err("OWNER_OR_AGENT_UNAVAILABLE");
                    }
                } else if opt_type == "select" && !select_option_contains_value(opt, value) {
                    if matches!(category, "mode" | "_permission") {
                        return Err("PERMISSION_UNAVAILABLE");
                    }
                    return Err("OWNER_OR_AGENT_UNAVAILABLE");
                }
            }
        }
    }

    Ok(ResolvedScheduleAgentOverrides {
        mode_id,
        model_id,
        config_option_values: normalized_opts,
    })
}

pub(crate) fn apply_agent_overrides_to_input_config(
    input_cfg: &mut Map<String, Value>,
    overrides: &ResolvedScheduleAgentOverrides,
) {
    if let Some(ref mode_id) = overrides.mode_id {
        input_cfg.insert("modeId".to_string(), Value::String(mode_id.clone()));
    }
    if let Some(ref model_id) = overrides.model_id {
        input_cfg.insert("modelId".to_string(), Value::String(model_id.clone()));
    }
    if let Some(ref opts) = overrides.config_option_values {
        input_cfg.insert(
            "configOptionValues".to_string(),
            Value::Object(opts.clone()),
        );
    }
}
