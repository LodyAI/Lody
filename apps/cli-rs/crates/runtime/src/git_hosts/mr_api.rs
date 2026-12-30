use super::protocol::{
    classify_gitlab_ci_status, classify_gitlab_mergeability, map_gitlab_merge_request_status,
    normalize_repo_path_segments, parse_iso_timestamp_ms, parse_next_page_header, remote_repo_key,
    sniff_looks_like_text,
};
use super::transport::{GitLabHttpError, GitLabTransport, build_gitlab_project_api_base};
use super::types::GitLabInstanceConfig;
use http::HeaderMap;
use lody_ports::encode_uri_component;
use reqwest::Method;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use url::Url;

const MAX_FILE_PATCH_BYTES: usize = 256 * 1024;
const MAX_CHANGES_TOTAL_BYTES: usize = 1_500_000;
const MAX_RAW_FILE_BYTES: usize = 512 * 1024;
const MAX_PIPELINE_JOB_PAGES: usize = 5;
const DEFAULT_MR_DIFFS_PER_PAGE: u32 = 100;
const FALLBACK_MR_DIFFS_PER_PAGE: u32 = 20;
const MAX_MR_DIFF_PAGES: usize = 20;
const MAX_MR_COMMIT_PAGES: usize = 5;
const MAX_MR_DEPLOYMENT_PAGES: usize = 2;
const MAX_MR_ENVIRONMENTS: usize = 5;

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum GitHostMrCommitSelection {
    All,
    Commit {
        sha: String,
    },
    #[serde(rename_all = "camelCase")]
    Range {
        start_sha: String,
        end_sha: String,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum GitHostMrActionInput {
    Comment {
        body: String,
    },
    #[serde(rename_all = "camelCase")]
    Reply {
        discussion_id: String,
        body: String,
    },
    #[serde(rename_all = "camelCase")]
    ResolveDiscussion {
        discussion_id: String,
        resolved: bool,
    },
    Approve,
    Unapprove,
    Merge {
        method: String,
        #[serde(default)]
        sha: Option<String>,
    },
    SetState {
        state: String,
    },
    MarkReady,
    DeleteBranch {
        branch: String,
    },
}

fn json_str<'a>(val: &'a Value, key: &str) -> Option<&'a str> {
    val.get(key).and_then(Value::as_str)
}

fn json_nonempty_str(val: &Value, key: &str) -> Option<String> {
    json_str(val, key)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn json_i64(val: &Value, key: &str) -> Option<i64> {
    match val.get(key) {
        Some(Value::Number(n)) => n.as_i64(),
        Some(Value::String(s)) => Result::ok(s.trim().parse::<i64>()),
        _ => None,
    }
}

fn positive_project_id(val: Option<&Value>) -> Option<i64> {
    val.and_then(Value::as_i64).filter(|&id| id > 0)
}

fn resolve_source_project_api_base(
    instance: &GitLabInstanceConfig,
    default_base: &str,
    raw_source: Option<&Value>,
    raw_target: Option<&Value>,
) -> Option<String> {
    if matches!(raw_source, Some(Value::Null)) {
        return None;
    }
    let Some(source_id) = positive_project_id(raw_source) else {
        return Some(default_base.to_owned());
    };
    if let Some(target_id) = positive_project_id(raw_target)
        && source_id == target_id
    {
        return Some(default_base.to_owned());
    }
    Some(format!("{}/api/v4/projects/{source_id}", instance.base_url))
}

async fn optional_rest_json(
    transport: &GitLabTransport,
    instance: &GitLabInstanceConfig,
    token: &str,
    url: &str,
    fallback: Value,
) -> Result<(Value, HeaderMap), GitLabHttpError> {
    match transport
        .rest_json(instance, token, Method::GET, url, None)
        .await
    {
        Ok((data, headers, _)) => Ok((data, headers)),
        Err(err) if err.status == 401 => Err(err),
        Err(_) => Ok((fallback, HeaderMap::new())),
    }
}

async fn fetch_paginated_rest_array(
    transport: &GitLabTransport,
    instance: &GitLabInstanceConfig,
    token: &str,
    endpoint_base: &str,
    per_page: u32,
    max_pages: usize,
    optional: bool,
) -> Result<(Vec<Value>, bool), GitLabHttpError> {
    let mut items = Vec::new();
    let mut page: Option<u32> = Some(1);
    let mut truncated = false;
    let sep = if endpoint_base.contains('?') {
        '&'
    } else {
        '?'
    };
    for fetched in 0.. {
        let Some(current_page) = page else {
            break;
        };
        if fetched >= max_pages {
            truncated = true;
            break;
        }
        let url = if current_page == 1 {
            format!("{endpoint_base}{sep}per_page={per_page}")
        } else {
            format!("{endpoint_base}{sep}per_page={per_page}&page={current_page}")
        };
        let (data, headers) = if optional {
            optional_rest_json(transport, instance, token, &url, Value::Array(Vec::new())).await?
        } else {
            let (d, h, _) = transport
                .rest_json(instance, token, Method::GET, &url, None)
                .await?;
            (d, h)
        };
        let Some(arr) = data.as_array() else {
            break;
        };
        if arr.is_empty() {
            break;
        }
        items.extend(arr.iter().cloned());
        page = parse_next_page_header(&headers, current_page);
    }
    Ok((items, truncated))
}

async fn fetch_diffs_with_small_page_fallback(
    transport: &GitLabTransport,
    instance: &GitLabInstanceConfig,
    token: &str,
    endpoint_base: &str,
) -> Result<(Vec<Value>, bool), GitLabHttpError> {
    match fetch_paginated_rest_array(
        transport,
        instance,
        token,
        endpoint_base,
        DEFAULT_MR_DIFFS_PER_PAGE,
        MAX_MR_DIFF_PAGES,
        false,
    )
    .await
    {
        Ok(res) => Ok(res),
        Err(err) if err.status == 500 => {
            fetch_paginated_rest_array(
                transport,
                instance,
                token,
                endpoint_base,
                FALLBACK_MR_DIFFS_PER_PAGE,
                MAX_MR_DIFF_PAGES,
                false,
            )
            .await
        }
        Err(err) => Err(err),
    }
}

fn map_gitlab_user(raw: Option<&Value>) -> Value {
    let Some(u) = raw.filter(|v| v.is_object()) else {
        return Value::Null;
    };
    let Some(login) = json_nonempty_str(u, "username") else {
        return Value::Null;
    };
    let id = json_i64(u, "id").unwrap_or(0);
    json!({
        "login": login,
        "id": id,
        "avatarUrl": json_str(u, "avatar_url").unwrap_or(""),
        "htmlUrl": json_str(u, "web_url").unwrap_or(""),
    })
}

fn map_job_to_check_run(raw: &Value) -> Option<(i64, String, Value)> {
    if !raw.is_object() {
        return None;
    }
    let id = json_i64(raw, "id")?;
    let name = json_nonempty_str(raw, "name")?;
    let allow_failure = raw.get("allow_failure").and_then(Value::as_bool) == Some(true);
    let (status, conclusion) =
        match classify_gitlab_ci_status(json_str(raw, "status"), allow_failure) {
            Some(c) => (c.status, c.conclusion),
            None => ("completed", Some("neutral")),
        };
    let html_url = json_nonempty_str(raw, "web_url").or_else(|| {
        raw.get("downstream_pipeline")
            .and_then(|d| json_nonempty_str(d, "web_url"))
    });
    let run = json!({
        "id": id,
        "name": name,
        "status": status,
        "conclusion": conclusion,
        "htmlUrl": html_url,
        "startedAt": json_str(raw, "started_at"),
        "completedAt": json_str(raw, "finished_at"),
        "appName": json_nonempty_str(raw, "stage"),
    });
    Some((id, name, run))
}

fn is_internal_gitlab_job_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    let Some(idx) = lower.find("/-/jobs/") else {
        return false;
    };
    let rest = &lower[idx + "/-/jobs/".len()..];
    let digits_len = rest.bytes().take_while(u8::is_ascii_digit).count();
    if digits_len == 0 {
        return false;
    }
    matches!(
        rest.as_bytes().get(digits_len),
        None | Some(b'/') | Some(b'?') | Some(b'#')
    )
}

fn map_commit_status_to_check_run(raw: &Value) -> Option<(i64, String, Value)> {
    if !raw.is_object() {
        return None;
    }
    if let Some(target) = json_str(raw, "target_url")
        && is_internal_gitlab_job_url(target)
    {
        return None;
    }
    let id = json_i64(raw, "id")?;
    let name = json_nonempty_str(raw, "name")?;
    let allow_failure = raw.get("allow_failure").and_then(Value::as_bool) == Some(true);
    let (status, conclusion) =
        match classify_gitlab_ci_status(json_str(raw, "status"), allow_failure) {
            Some(c) => (c.status, c.conclusion),
            None => ("completed", Some("neutral")),
        };
    let run = json!({
        "id": id,
        "name": name,
        "status": status,
        "conclusion": conclusion,
        "htmlUrl": json_nonempty_str(raw, "target_url"),
        "startedAt": json_str(raw, "started_at"),
        "completedAt": json_str(raw, "finished_at"),
        "appName": json_nonempty_str(raw, "description"),
    });
    Some((id, name, run))
}

fn summarize_check_runs(runs: Vec<Value>, fallback_pipeline_status: Option<&str>) -> Value {
    if runs.is_empty() {
        return match classify_gitlab_ci_status(fallback_pipeline_status, false) {
            Some(c) if c.conclusion != Some("skipped") => json!({
                "status": c.status,
                "conclusion": c.conclusion,
                "total": 0,
                "runs": [],
            }),
            _ => json!({
                "status": "none",
                "conclusion": null,
                "total": 0,
                "runs": [],
            }),
        };
    }
    let has_in_progress = runs
        .iter()
        .any(|r| json_str(r, "status") == Some("in_progress"));
    let has_queued = runs.iter().any(|r| json_str(r, "status") == Some("queued"));
    let mut status = if has_in_progress {
        "in_progress"
    } else if has_queued {
        "queued"
    } else {
        "completed"
    };
    let decisive: Vec<&Value> = runs
        .iter()
        .filter(|r| {
            !matches!(
                json_str(r, "conclusion"),
                Some("skipped" | "neutral" | "cancelled")
            )
        })
        .collect();
    let pool: Vec<&Value> = if decisive.is_empty() {
        runs.iter().collect()
    } else {
        decisive
    };
    let has_failure = pool
        .iter()
        .any(|r| matches!(json_str(r, "conclusion"), Some("failure" | "timed_out")));
    let has_action_required = pool
        .iter()
        .any(|r| json_str(r, "conclusion") == Some("action_required"));
    let has_cancelled = pool
        .iter()
        .any(|r| json_str(r, "conclusion") == Some("cancelled"));
    let mut conclusion = if status != "completed" {
        None
    } else if has_failure {
        Some("failure")
    } else if has_action_required {
        Some("action_required")
    } else if has_cancelled {
        Some("cancelled")
    } else {
        Some("success")
    };

    if let Some(p) = classify_gitlab_ci_status(fallback_pipeline_status, false) {
        if status == "completed" && matches!(p.status, "in_progress" | "queued") {
            status = p.status;
            conclusion = None;
        } else if status == "completed"
            && conclusion == Some("success")
            && matches!(p.conclusion, Some("failure" | "action_required"))
        {
            conclusion = p.conclusion;
        }
    }
    json!({
        "status": status,
        "conclusion": conclusion,
        "total": runs.len(),
        "runs": runs,
    })
}

fn parse_discussions(discussions: &[Value], mr_url: &str) -> (Vec<Value>, Vec<Value>) {
    let mut issue_comments = Vec::new();
    let mut review_threads = Vec::new();

    for disc in discussions {
        if !disc.is_object() {
            continue;
        }
        let discussion_id = match disc.get("id") {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Number(n)) => n.to_string(),
            _ => String::new(),
        };
        let Some(raw_notes) = disc.get("notes").and_then(Value::as_array) else {
            continue;
        };
        let notes: Vec<&Value> = raw_notes
            .iter()
            .filter(|n| {
                n.is_object()
                    && n.get("system").and_then(Value::as_bool) != Some(true)
                    && n.get("body").and_then(Value::as_str).is_some()
            })
            .collect();
        if notes.is_empty() {
            continue;
        }

        let first = notes[0];
        let position = first.get("position").filter(|v| v.is_object());
        if let Some(pos) = position
            && (json_str(pos, "new_path").is_some() || json_str(pos, "old_path").is_some())
        {
            let file_path = json_nonempty_str(pos, "new_path")
                .or_else(|| json_nonempty_str(pos, "old_path"))
                .unwrap_or_default();
            let new_line = pos.get("new_line").and_then(Value::as_i64);
            let old_line = pos.get("old_line").and_then(Value::as_i64);
            let side = if new_line.is_some() { "RIGHT" } else { "LEFT" };
            let line = new_line.or(old_line).unwrap_or(1);
            let first_id = json_i64(first, "id").unwrap_or(0);
            let resolvable = notes
                .iter()
                .any(|n| n.get("resolvable").and_then(Value::as_bool) == Some(true));
            let resolved = resolvable
                && notes.iter().all(|n| {
                    n.get("resolvable").and_then(Value::as_bool) != Some(true)
                        || n.get("resolved").and_then(Value::as_bool) == Some(true)
                });
            let subject_type = if new_line.is_none() && old_line.is_none() {
                "file"
            } else {
                "line"
            };
            let comments: Vec<Value> = notes
                .iter()
                .enumerate()
                .map(|(idx, note)| {
                    let note_id = json_i64(note, "id").unwrap_or((idx + 1) as i64);
                    let node_id = if discussion_id.is_empty() {
                        note_id.to_string()
                    } else {
                        discussion_id.clone()
                    };
                    let mut obj = Map::new();
                    obj.insert("id".into(), json!(note_id));
                    obj.insert("nodeId".into(), json!(node_id));
                    obj.insert("pullRequestReviewId".into(), Value::Null);
                    obj.insert("path".into(), json!(file_path));
                    obj.insert("diffHunk".into(), json!(""));
                    obj.insert("body".into(), json!(json_str(note, "body").unwrap_or("")));
                    obj.insert("user".into(), map_gitlab_user(note.get("author")));
                    obj.insert("authorAssociation".into(), json!("NONE"));
                    obj.insert(
                        "createdAt".into(),
                        json!(json_str(note, "created_at").unwrap_or("")),
                    );
                    obj.insert(
                        "updatedAt".into(),
                        json!(json_str(note, "updated_at").unwrap_or("")),
                    );
                    obj.insert("htmlUrl".into(), json!(format!("{mr_url}#note_{note_id}")));
                    if idx > 0 {
                        obj.insert("inReplyToId".into(), json!(first_id));
                    }
                    obj.insert(
                        "commitId".into(),
                        json!(json_str(pos, "head_sha").unwrap_or("")),
                    );
                    obj.insert(
                        "originalCommitId".into(),
                        json!(json_str(pos, "base_sha").unwrap_or("")),
                    );
                    obj.insert("line".into(), json!(new_line.or(old_line)));
                    obj.insert("originalLine".into(), json!(old_line));
                    obj.insert("side".into(), json!(side));
                    obj.insert("startLine".into(), Value::Null);
                    obj.insert("originalStartLine".into(), Value::Null);
                    obj.insert("startSide".into(), Value::Null);
                    obj.insert("subjectType".into(), json!(subject_type));
                    Value::Object(obj)
                })
                .collect();

            let mut thread = Map::new();
            thread.insert("id".into(), json!(first_id));
            if !discussion_id.is_empty() {
                thread.insert("discussionId".into(), json!(discussion_id));
            }
            thread.insert("resolvable".into(), json!(resolvable));
            thread.insert("resolved".into(), json!(resolved));
            thread.insert(
                "anchor".into(),
                json!({ "path": file_path, "line": line, "side": side }),
            );
            thread.insert("comments".into(), Value::Array(comments));
            thread.insert("outdated".into(), json!(false));
            thread.insert("diffHunk".into(), json!(""));
            thread.insert("subjectType".into(), json!(subject_type));
            review_threads.push(Value::Object(thread));
            continue;
        }

        for note in notes {
            let note_id = json_i64(note, "id").unwrap_or(0);
            let node_id = if discussion_id.is_empty() {
                note_id.to_string()
            } else {
                discussion_id.clone()
            };
            issue_comments.push(json!({
                "id": note_id,
                "nodeId": node_id,
                "body": json_str(note, "body").unwrap_or(""),
                "user": map_gitlab_user(note.get("author")),
                "authorAssociation": "NONE",
                "createdAt": json_str(note, "created_at").unwrap_or(""),
                "updatedAt": json_str(note, "updated_at").unwrap_or(""),
                "htmlUrl": format!("{mr_url}#note_{note_id}"),
                "issueUrl": mr_url,
            }));
        }
    }

    (issue_comments, review_threads)
}

fn sanitize_http_url(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = match Url::parse(trimmed) {
        Ok(u) => u,
        Err(_) => return None,
    };
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }
    Some(parsed.to_string())
}

fn resolve_safe_avatar_url(raw: Option<&str>, base_url: &str) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = if trimmed.starts_with('/') && !trimmed.starts_with("//") {
        let base = match Url::parse(base_url) {
            Ok(u) => u,
            Err(_) => return None,
        };
        match base.join(trimmed) {
            Ok(u) => u,
            Err(_) => return None,
        }
    } else {
        match Url::parse(trimmed) {
            Ok(u) => u,
            Err(_) => return None,
        }
    };
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }
    Some(parsed.to_string().chars().take(1024).collect())
}

fn count_diff_patch_stats(patch: &str) -> (u64, u64) {
    let mut additions = 0u64;
    let mut deletions = 0u64;
    for line in patch.lines() {
        if line.starts_with("+++") || line.starts_with("---") || line.starts_with("@@") {
            continue;
        }
        if line.starts_with('+') {
            additions += 1;
        } else if line.starts_with('-') {
            deletions += 1;
        }
    }
    (additions, deletions)
}

fn map_gitlab_diff_file(raw: &Value) -> Option<(Value, usize)> {
    if !raw.is_object() {
        return None;
    }
    let new_path = json_str(raw, "new_path").unwrap_or("");
    let old_path = json_str(raw, "old_path").unwrap_or("");
    let path = if !new_path.is_empty() {
        new_path
    } else {
        old_path
    };
    if path.is_empty() {
        return None;
    }
    let status = if raw.get("new_file").and_then(Value::as_bool) == Some(true) {
        "added"
    } else if raw.get("deleted_file").and_then(Value::as_bool) == Some(true) {
        "removed"
    } else if raw.get("renamed_file").and_then(Value::as_bool) == Some(true) {
        "renamed"
    } else {
        "modified"
    };
    let raw_diff = json_str(raw, "diff");
    let patch = raw_diff.filter(|d| d.len() <= MAX_FILE_PATCH_BYTES);
    let patch_bytes = patch.map_or(0, str::len);
    let (additions, deletions) = raw_diff.map_or((0, 0), count_diff_patch_stats);
    let previous_path = if status == "renamed" && !old_path.is_empty() && old_path != new_path {
        Some(old_path)
    } else {
        None
    };
    let val = json!({
        "path": path,
        "previousPath": previous_path,
        "status": status,
        "additions": additions,
        "deletions": deletions,
        "changes": additions + deletions,
        "sha": null,
        "blobUrl": null,
        "rawUrl": null,
        "patch": patch,
    });
    Some((val, patch_bytes))
}

pub async fn list_gitlab_projects(
    transport: &GitLabTransport,
    instance: &GitLabInstanceConfig,
    token: &str,
    query: Option<&str>,
    page: Option<u32>,
    per_page: Option<u32>,
) -> Result<(Vec<Value>, Option<u32>), GitLabHttpError> {
    let page_num = page.unwrap_or(1);
    let per_page_num = per_page.unwrap_or(30);
    let mut url = format!(
        "{}/api/v4/projects?membership=true&simple=true&order_by=last_activity_at&sort=desc&page={page_num}&per_page={per_page_num}",
        instance.base_url
    );
    if let Some(q) = query.map(str::trim).filter(|s| !s.is_empty()) {
        url.push_str("&search=");
        url.push_str(&encode_uri_component(q));
    }
    let (data, headers, _) = transport
        .rest_json(instance, token, Method::GET, &url, None)
        .await?;
    let mut repos = Vec::new();
    if let Some(arr) = data.as_array() {
        for raw in arr {
            let Some(repo_path) = json_nonempty_str(raw, "path_with_namespace") else {
                continue;
            };
            let name = json_nonempty_str(raw, "name").unwrap_or_else(|| {
                repo_path
                    .rsplit('/')
                    .next()
                    .unwrap_or(&repo_path)
                    .to_owned()
            });
            let mut obj = Map::new();
            obj.insert("instanceId".into(), json!(instance.id));
            obj.insert(
                "remoteRepo".into(),
                json!({
                    "provider": "gitlab",
                    "baseUrl": instance.base_url,
                    "repoPath": repo_path,
                }),
            );
            obj.insert("name".into(), json!(name));
            obj.insert(
                "defaultBranch".into(),
                json!(json_nonempty_str(raw, "default_branch")),
            );
            if let Some(vis) = json_nonempty_str(raw, "visibility") {
                obj.insert("visibility".into(), json!(vis));
            }
            if let Some(act) = json_nonempty_str(raw, "last_activity_at") {
                obj.insert("lastActivityAt".into(), json!(act));
            }
            if let Some(web) = json_nonempty_str(raw, "web_url") {
                obj.insert("webUrl".into(), json!(web));
            }
            repos.push(Value::Object(obj));
        }
    }
    let next_page = parse_next_page_header(&headers, page_num);
    Ok((repos, next_page))
}

pub async fn list_gitlab_branches(
    transport: &GitLabTransport,
    instance: &GitLabInstanceConfig,
    token: &str,
    repo_path: &str,
    query: Option<&str>,
    page: Option<u32>,
    per_page: Option<u32>,
) -> Result<Value, GitLabHttpError> {
    let base = build_gitlab_project_api_base(instance, repo_path);
    let page_num = page.unwrap_or(1);
    let per_page_num = per_page.unwrap_or(50);
    let mut branches_url =
        format!("{base}/repository/branches?page={page_num}&per_page={per_page_num}");
    if let Some(q) = query.map(str::trim).filter(|s| !s.is_empty()) {
        branches_url.push_str("&search=");
        branches_url.push_str(&encode_uri_component(q));
    }
    let (branches_res, project_res) = tokio::join!(
        transport.rest_json(instance, token, Method::GET, &branches_url, None),
        async {
            if page_num == 1 {
                optional_rest_json(transport, instance, token, &base, Value::Null).await
            } else {
                Ok((Value::Null, HeaderMap::new()))
            }
        }
    );
    let (branches_data, branches_headers, _) = branches_res?;
    let (project_data, _) = project_res?;
    let raw_branches = branches_data.as_array().cloned().unwrap_or_default();
    let default_from_branches = raw_branches.iter().find_map(|b| {
        if b.get("default").and_then(Value::as_bool) == Some(true) {
            json_nonempty_str(b, "name")
        } else {
            None
        }
    });
    let default_branch =
        json_nonempty_str(&project_data, "default_branch").or(default_from_branches);

    let query_lower = query
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);
    let mut branch_names = Vec::new();
    let mut seen = HashSet::new();
    if let Some(ref def) = default_branch
        && query_lower
            .as_deref()
            .is_none_or(|q| def.to_ascii_lowercase().contains(q))
    {
        seen.insert(def.clone());
        branch_names.push(def.clone());
    }
    for raw in &raw_branches {
        if let Some(name) = json_nonempty_str(raw, "name")
            && seen.insert(name.clone())
        {
            branch_names.push(name);
        }
    }
    let next_page = parse_next_page_header(&branches_headers, page_num);
    let mut out = Map::new();
    out.insert("defaultBranch".into(), json!(default_branch));
    out.insert("branches".into(), json!(branch_names));
    if let Some(np) = next_page {
        out.insert("nextPage".into(), json!(np));
    }
    Ok(Value::Object(out))
}

/// Exact branch existence probe against GitLab REST API (`200 => Some(true)`, `404 => Some(false)`).
pub async fn gitlab_branch_exists(
    transport: &GitLabTransport,
    instance: &GitLabInstanceConfig,
    token: &str,
    repo_path: &str,
    branch: &str,
) -> Option<bool> {
    let base = build_gitlab_project_api_base(instance, repo_path);
    let url = format!(
        "{base}/repository/branches/{}",
        encode_uri_component(branch)
    );
    match transport.rest_raw(instance, token, Method::GET, &url).await {
        Ok(res) if res.status().as_u16() == 200 => Some(true),
        Ok(res) if res.status().as_u16() == 404 => Some(false),
        _ => None,
    }
}

pub async fn fetch_gitlab_mr_details(
    transport: &GitLabTransport,
    instance: &GitLabInstanceConfig,
    token: &str,
    viewer_user_id: Option<&str>,
    repo_path: &str,
    mr_number: u64,
) -> Result<Value, GitLabHttpError> {
    let base = build_gitlab_project_api_base(instance, repo_path);
    let mr_base = format!("{base}/merge_requests/{mr_number}");
    let disc_url = format!("{mr_base}/discussions?per_page=100");
    let approvals_url = format!("{mr_base}/approvals");
    let commits_url = format!("{mr_base}/commits?per_page=1");

    let (mr_res, disc_res, approvals_res, commits_res) = tokio::join!(
        transport.rest_json(instance, token, Method::GET, &mr_base, None),
        optional_rest_json(
            transport,
            instance,
            token,
            &disc_url,
            Value::Array(Vec::new())
        ),
        optional_rest_json(transport, instance, token, &approvals_url, Value::Null),
        optional_rest_json(
            transport,
            instance,
            token,
            &commits_url,
            Value::Array(Vec::new())
        ),
    );
    let (mr, _, _) = mr_res?;
    let (discussions_val, _) = disc_res?;
    let (approvals_val, _) = approvals_res?;
    let (commits_val, commits_headers) = commits_res?;

    let raw_state = json_str(&mr, "state")
        .unwrap_or("opened")
        .to_ascii_lowercase();
    let merged = raw_state == "merged";
    let draft = mr.get("draft").and_then(Value::as_bool) == Some(true)
        || mr.get("work_in_progress").and_then(Value::as_bool) == Some(true);
    let mr_url = json_nonempty_str(&mr, "web_url").unwrap_or_else(|| {
        format!(
            "{}/{repo_path}/-/merge_requests/{mr_number}",
            instance.base_url
        )
    });
    let diff_refs = mr.get("diff_refs").filter(|v| v.is_object());
    let head_pipeline = mr.get("head_pipeline").filter(|v| v.is_object());
    let head_pipeline_id = head_pipeline.and_then(|hp| match hp.get("id") {
        Some(Value::Number(n)) => Some(n.to_string()),
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim().to_owned()),
        _ => None,
    });
    let head_ref = json_str(&mr, "source_branch").unwrap_or("").to_owned();
    let target_ref = json_str(&mr, "target_branch").unwrap_or("").to_owned();
    let commit_sha = diff_refs
        .and_then(|d| json_nonempty_str(d, "head_sha"))
        .or_else(|| json_nonempty_str(&mr, "sha"))
        .unwrap_or_default();

    let head_pid = positive_project_id(head_pipeline.and_then(|hp| hp.get("project_id")));
    let target_pid = positive_project_id(mr.get("target_project_id"));
    let deployments_base = match (head_pid, target_pid) {
        (Some(hp), Some(tp)) if hp != tp => format!("{}/api/v4/projects/{hp}", instance.base_url),
        _ => base.clone(),
    };
    let deployments_page1_url = format!(
        "{deployments_base}/deployments?order_by=id&sort=desc&per_page={DEFAULT_MR_DIFFS_PER_PAGE}"
    );

    let checks_fut = async {
        let fallback_status = head_pipeline.and_then(|hp| json_str(hp, "status"));
        let jobs_and_bridges_fut = async {
            if let Some(ref pid) = head_pipeline_id {
                let jobs_url = format!("{base}/pipelines/{}/jobs", encode_uri_component(pid));
                let bridges_url = format!(
                    "{base}/pipelines/{}/bridges?per_page=50",
                    encode_uri_component(pid)
                );
                let (jobs_res, bridges_res) = tokio::join!(
                    fetch_paginated_rest_array(
                        transport,
                        instance,
                        token,
                        &jobs_url,
                        DEFAULT_MR_DIFFS_PER_PAGE,
                        MAX_PIPELINE_JOB_PAGES,
                        true,
                    ),
                    optional_rest_json(
                        transport,
                        instance,
                        token,
                        &bridges_url,
                        Value::Array(Vec::new())
                    ),
                );
                let (jobs, _) = jobs_res?;
                let (bridges_val, _) = bridges_res?;
                let bridges = bridges_val.as_array().cloned().unwrap_or_default();
                Ok::<_, GitLabHttpError>(
                    jobs.into_iter()
                        .chain(bridges)
                        .filter_map(|item| map_job_to_check_run(&item))
                        .collect::<Vec<_>>(),
                )
            } else {
                Ok(Vec::new())
            }
        };
        let ext_statuses_fut = async {
            if !commit_sha.is_empty() {
                let url = format!(
                    "{base}/repository/commits/{}/statuses?per_page=100",
                    encode_uri_component(&commit_sha)
                );
                optional_rest_json(transport, instance, token, &url, Value::Array(Vec::new()))
                    .await
                    .map(|(v, _)| v)
            } else {
                Ok(Value::Array(Vec::new()))
            }
        };
        let (jobs_res, ext_res) = tokio::join!(jobs_and_bridges_fut, ext_statuses_fut);
        let jobs_and_bridges = jobs_res?;
        let ext_statuses = ext_res?;

        let mut head_ids = HashSet::new();
        let mut seen_names = HashSet::new();
        let mut runs = Vec::new();
        for (id, name, run) in jobs_and_bridges {
            head_ids.insert(id);
            seen_names.insert(name.to_ascii_lowercase());
            runs.push(run);
        }
        if let Some(arr) = ext_statuses.as_array() {
            for raw in arr {
                if let Some((id, name, run)) = map_commit_status_to_check_run(raw) {
                    let lower = name.to_ascii_lowercase();
                    if !head_ids.contains(&id) && seen_names.insert(lower) {
                        runs.push(run);
                    }
                }
            }
        }
        Ok::<_, GitLabHttpError>((summarize_check_runs(runs, fallback_status), head_ids))
    };

    let branch_exists_fut = async {
        if merged && !head_ref.is_empty() {
            match resolve_source_project_api_base(
                instance,
                &base,
                mr.get("source_project_id"),
                mr.get("target_project_id"),
            ) {
                None => Some(false),
                Some(source_base) => {
                    let url = format!(
                        "{source_base}/repository/branches/{}",
                        encode_uri_component(&head_ref)
                    );
                    match transport.rest_raw(instance, token, Method::GET, &url).await {
                        Ok(res) if res.status().as_u16() == 200 => Some(true),
                        Ok(res) if res.status().as_u16() == 404 => Some(false),
                        _ => None,
                    }
                }
            }
        } else {
            None
        }
    };

    let deployments_p1_fut = optional_rest_json(
        transport,
        instance,
        token,
        &deployments_page1_url,
        Value::Array(Vec::new()),
    );

    let (checks_res, branch_exists, deployments_p1_res) =
        tokio::join!(checks_fut, branch_exists_fut, deployments_p1_fut);
    let (check_runs, head_job_ids) = checks_res?;
    let (deployments_p1_val, deployments_p1_headers) = deployments_p1_res?;

    let environments = fetch_mr_environments(
        transport,
        instance,
        token,
        &deployments_base,
        &mr,
        head_pipeline,
        head_pipeline_id.as_deref(),
        &head_job_ids,
        &commit_sha,
        &head_ref,
        &target_ref,
        mr_number,
        merged,
        &deployments_p1_val,
        &deployments_p1_headers,
    )
    .await?;

    let (mergeable, mergeable_state) = if raw_state == "merged" || raw_state == "closed" {
        (None, "unknown")
    } else {
        let c = classify_gitlab_mergeability(
            json_str(&mr, "detailed_merge_status"),
            json_str(&mr, "merge_status"),
            mr.get("has_conflicts").and_then(Value::as_bool) == Some(true),
            draft,
        );
        (c.mergeable, c.mergeable_state)
    };

    let commits_count = commits_headers
        .get("x-total")
        .and_then(|v| Result::ok(v.to_str().unwrap_or_default().trim().parse::<u64>()))
        .unwrap_or_else(|| commits_val.as_array().map_or(0, |a| a.len() as u64));

    let changed_files = match mr.get("changes_count") {
        Some(Value::Number(n)) => n.as_u64().unwrap_or(0),
        Some(Value::String(s)) => s.trim().parse::<u64>().unwrap_or(0),
        _ => 0,
    };

    let base_sha = diff_refs.and_then(|d| json_nonempty_str(d, "base_sha"));
    let mut pr_obj = Map::new();
    pr_obj.insert(
        "number".into(),
        json!(json_i64(&mr, "iid").unwrap_or(mr_number as i64)),
    );
    pr_obj.insert(
        "nodeId".into(),
        json!(
            json_i64(&mr, "id")
                .map(|id| id.to_string())
                .unwrap_or_else(|| mr_number.to_string())
        ),
    );
    pr_obj.insert(
        "title".into(),
        json!(json_str(&mr, "title").unwrap_or(&format!("!{mr_number}"))),
    );
    pr_obj.insert(
        "body".into(),
        json!(json_str(&mr, "description").unwrap_or("")),
    );
    pr_obj.insert(
        "state".into(),
        json!(if raw_state == "opened" || raw_state == "locked" {
            "open"
        } else {
            "closed"
        }),
    );
    pr_obj.insert("merged".into(), json!(merged));
    pr_obj.insert("draft".into(), json!(draft));
    pr_obj.insert("htmlUrl".into(), json!(mr_url));
    pr_obj.insert("baseRef".into(), json!(target_ref));
    if let Some(bs) = base_sha {
        pr_obj.insert("baseSha".into(), json!(bs));
    }
    pr_obj.insert("headRef".into(), json!(head_ref));
    pr_obj.insert("headSha".into(), json!(commit_sha));
    pr_obj.insert("user".into(), map_gitlab_user(mr.get("author")));
    pr_obj.insert(
        "createdAt".into(),
        json!(json_str(&mr, "created_at").unwrap_or("")),
    );
    pr_obj.insert(
        "updatedAt".into(),
        json!(json_str(&mr, "updated_at").unwrap_or("")),
    );
    pr_obj.insert("mergedAt".into(), json!(json_str(&mr, "merged_at")));
    pr_obj.insert("closedAt".into(), json!(json_str(&mr, "closed_at")));
    pr_obj.insert("additions".into(), json!(0));
    pr_obj.insert("deletions".into(), json!(0));
    pr_obj.insert("changedFiles".into(), json!(changed_files));
    pr_obj.insert("commits".into(), json!(commits_count));
    pr_obj.insert("mergeable".into(), json!(mergeable));
    pr_obj.insert("mergeableState".into(), json!(mergeable_state));

    let (issue_comments, review_threads) = parse_discussions(
        discussions_val.as_array().map_or(&[], Vec::as_slice),
        &mr_url,
    );

    let mut reviews = Vec::new();
    let mut approved_by_viewer = false;
    if let Some(approved_by) = approvals_val.get("approved_by").and_then(Value::as_array) {
        for (i, entry) in approved_by.iter().enumerate() {
            let user_val = map_gitlab_user(entry.get("user").or(Some(entry)));
            if user_val.is_null() {
                continue;
            }
            let uid = json_i64(&user_val, "id").unwrap_or(0);
            if let Some(viewer_id) = viewer_user_id
                && uid.to_string() == viewer_id
            {
                approved_by_viewer = true;
            }
            let rid = if uid > 0 { uid } else { (i + 1) as i64 };
            reviews.push(json!({
                "id": rid,
                "nodeId": format!("approval-{rid}"),
                "body": "",
                "state": "approved",
                "user": user_val,
                "authorAssociation": "NONE",
                "commitId": if commit_sha.is_empty() { Value::Null } else { json!(commit_sha) },
                "submittedAt": json_nonempty_str(&mr, "updated_at"),
                "htmlUrl": mr_url,
            }));
        }
    }

    let mut out = Map::new();
    out.insert("pullRequest".into(), Value::Object(pr_obj));
    out.insert("reviewThreads".into(), Value::Array(review_threads));
    let approvals_count = reviews.len();
    out.insert("reviews".into(), Value::Array(reviews));
    out.insert("issueComments".into(), Value::Array(issue_comments));
    out.insert("checkRuns".into(), check_runs);
    if !environments.is_empty() {
        out.insert("environments".into(), Value::Array(environments));
    }
    out.insert("approvedByViewer".into(), json!(approved_by_viewer));
    out.insert("approvalsCount".into(), json!(approvals_count));
    out.insert("mergeMethods".into(), json!(["merge", "squash", "rebase"]));
    if let Some(exists) = branch_exists {
        out.insert("branchExists".into(), json!(exists));
    }
    Ok(Value::Object(out))
}

type DeploymentCandidate = (i64, String, Option<String>, Option<String>, Option<String>);

fn extract_mr_deployment_candidates(
    deployments_val: &Value,
    head_pipeline_id: Option<&str>,
    head_job_ids: &HashSet<i64>,
    matching_shas: &HashSet<String>,
    matching_refs: &HashSet<String>,
) -> Vec<DeploymentCandidate> {
    let mut seen_env_ids = HashSet::new();
    let mut candidates = Vec::new();
    let Some(arr) = deployments_val.as_array() else {
        return candidates;
    };
    for d in arr {
        if candidates.len() >= MAX_MR_ENVIRONMENTS {
            break;
        }
        let Some(env) = d.get("environment").filter(|v| v.is_object()) else {
            continue;
        };
        let Some(env_id) = positive_project_id(env.get("id")) else {
            continue;
        };
        let Some(name) = json_nonempty_str(env, "name") else {
            continue;
        };
        if seen_env_ids.contains(&env_id) {
            continue;
        }
        let status = json_str(d, "status").map(|s| s.trim().to_ascii_lowercase());
        if matches!(status.as_deref(), Some("canceled" | "skipped")) {
            continue;
        }
        let deployable = d.get("deployable").filter(|v| v.is_object());
        let deployable_id = deployable.and_then(|dep| json_i64(dep, "id"));
        let deployable_pid = deployable
            .and_then(|dep| dep.get("pipeline"))
            .and_then(|p| match p.get("id") {
                Some(Value::Number(n)) => Some(n.to_string()),
                Some(Value::String(s)) => Some(s.clone()),
                _ => None,
            });
        let sha = json_str(d, "sha").unwrap_or("");
        let git_ref = json_str(d, "ref").unwrap_or("");
        let matched = (head_pipeline_id.is_some() && deployable_pid.as_deref() == head_pipeline_id)
            || deployable_id.is_some_and(|id| head_job_ids.contains(&id))
            || (!sha.is_empty() && matching_shas.contains(sha))
            || (!git_ref.is_empty() && matching_refs.contains(git_ref));
        if !matched {
            continue;
        }
        seen_env_ids.insert(env_id);
        candidates.push((
            env_id,
            name,
            sanitize_http_url(json_str(env, "external_url")),
            status,
            json_nonempty_str(d, "updated_at").or_else(|| json_nonempty_str(d, "created_at")),
        ));
    }
    candidates
}

#[allow(clippy::too_many_arguments)]
async fn fetch_mr_environments(
    transport: &GitLabTransport,
    instance: &GitLabInstanceConfig,
    token: &str,
    deployments_base: &str,
    mr: &Value,
    head_pipeline: Option<&Value>,
    head_pipeline_id: Option<&str>,
    head_job_ids: &HashSet<i64>,
    commit_sha: &str,
    head_ref: &str,
    target_ref: &str,
    mr_number: u64,
    merged: bool,
    deployments_page1_val: &Value,
    deployments_page1_headers: &HeaderMap,
) -> Result<Vec<Value>, GitLabHttpError> {
    let mut matching_shas = HashSet::new();
    if !commit_sha.is_empty() {
        matching_shas.insert(commit_sha.to_owned());
    }
    if let Some(sha) = head_pipeline.and_then(|hp| json_nonempty_str(hp, "sha")) {
        matching_shas.insert(sha);
    }
    if merged {
        if let Some(sha) = json_nonempty_str(mr, "merge_commit_sha") {
            matching_shas.insert(sha);
        }
        if let Some(sha) = json_nonempty_str(mr, "squash_commit_sha") {
            matching_shas.insert(sha);
        }
    }
    let mr_iid = json_i64(mr, "iid").unwrap_or(mr_number as i64);
    let mut matching_refs = HashSet::from([
        format!("refs/merge-requests/{mr_iid}/head"),
        format!("refs/merge-requests/{mr_iid}/merge"),
        format!("refs/merge-requests/{mr_iid}/train"),
    ]);
    if !merged && !head_ref.is_empty() && head_ref != target_ref {
        matching_refs.insert(head_ref.to_owned());
    }

    let mut candidates = extract_mr_deployment_candidates(
        deployments_page1_val,
        head_pipeline_id,
        head_job_ids,
        &matching_shas,
        &matching_refs,
    );
    if candidates.is_empty() && MAX_MR_DEPLOYMENT_PAGES > 1 {
        let mut next_page = parse_next_page_header(deployments_page1_headers, 1);
        let mut fetched = 1usize;
        while let Some(page) = next_page {
            if fetched >= MAX_MR_DEPLOYMENT_PAGES {
                break;
            }
            fetched += 1;
            let next_url = format!(
                "{deployments_base}/deployments?order_by=id&sort=desc&per_page={DEFAULT_MR_DIFFS_PER_PAGE}&page={page}"
            );
            let (next_val, next_headers) = optional_rest_json(
                transport,
                instance,
                token,
                &next_url,
                Value::Array(Vec::new()),
            )
            .await?;
            if next_val.as_array().is_none_or(Vec::is_empty) {
                break;
            }
            candidates = extract_mr_deployment_candidates(
                &next_val,
                head_pipeline_id,
                head_job_ids,
                &matching_shas,
                &matching_refs,
            );
            if !candidates.is_empty() {
                break;
            }
            next_page = parse_next_page_header(&next_headers, page);
        }
    }

    let env_futs = candidates.into_iter().map(
        |(env_id, name, fallback_url, status, updated_at)| async move {
            let env_url = format!("{deployments_base}/environments/{env_id}");
            let (detail, _) =
                optional_rest_json(transport, instance, token, &env_url, Value::Null).await?;
            if json_str(&detail, "state").is_some_and(|s| s.eq_ignore_ascii_case("stopped")) {
                return Ok::<_, GitLabHttpError>(None);
            }
            let Some(url) = sanitize_http_url(json_str(&detail, "external_url")).or(fallback_url)
            else {
                return Ok(None);
            };
            let final_name = json_nonempty_str(&detail, "name").unwrap_or(name);
            Ok(Some(json!({
                "id": env_id,
                "name": final_name,
                "url": url,
                "status": status,
                "updatedAt": updated_at,
            })))
        },
    );

    let mut envs = Vec::new();
    for res in futures_util::future::join_all(env_futs).await {
        if let Some(env_val) = res? {
            envs.push(env_val);
        }
    }
    Ok(envs)
}

pub async fn fetch_gitlab_mr_changes(
    transport: &GitLabTransport,
    instance: &GitLabInstanceConfig,
    token: &str,
    repo_path: &str,
    mr_number: u64,
    selection: Option<GitHostMrCommitSelection>,
) -> Result<Value, GitLabHttpError> {
    let base = build_gitlab_project_api_base(instance, repo_path);
    let mr_base = format!("{base}/merge_requests/{mr_number}");
    let commits_base = format!("{mr_base}/commits");
    let (mr_res, commits_res) = tokio::join!(
        transport.rest_json(instance, token, Method::GET, &mr_base, None),
        fetch_paginated_rest_array(
            transport,
            instance,
            token,
            &commits_base,
            DEFAULT_MR_DIFFS_PER_PAGE,
            MAX_MR_COMMIT_PAGES,
            true,
        ),
    );
    let (mr, _, _) = mr_res?;
    let (mut raw_commits, _) = commits_res?;
    raw_commits.reverse();

    let mut commits = Vec::new();
    for c in &raw_commits {
        let Some(sha) = json_nonempty_str(c, "id") else {
            continue;
        };
        let parent_sha = c
            .get("parent_ids")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        commits.push(json!({
            "sha": sha,
            "message": json_nonempty_str(c, "message").or_else(|| json_nonempty_str(c, "title")).unwrap_or_default(),
            "authorLogin": json_nonempty_str(c, "author_name").or_else(|| json_nonempty_str(c, "committer_name")),
            "authoredAt": json_nonempty_str(c, "authored_date").or_else(|| json_nonempty_str(c, "created_at")),
            "htmlUrl": json_nonempty_str(c, "web_url"),
            "parentSha": parent_sha,
        }));
    }

    let diff_refs = mr.get("diff_refs").filter(|v| v.is_object());
    let mut merge_base_sha = diff_refs.and_then(|d| {
        json_nonempty_str(d, "base_sha").or_else(|| json_nonempty_str(d, "start_sha"))
    });
    let mut head_sha = diff_refs
        .and_then(|d| json_nonempty_str(d, "head_sha"))
        .or_else(|| json_nonempty_str(&mr, "sha"));

    let mut truncated = false;
    let raw_diffs = match selection.unwrap_or(GitHostMrCommitSelection::All) {
        GitHostMrCommitSelection::Commit { sha } => {
            if let Some(found) = commits
                .iter()
                .find(|c| json_str(c, "sha") == Some(sha.as_str()))
                && let Some(parent) = json_nonempty_str(found, "parentSha")
            {
                merge_base_sha = Some(parent);
            }
            head_sha = Some(sha.clone());
            let url = format!(
                "{base}/repository/commits/{}/diff",
                encode_uri_component(&sha)
            );
            let (items, t) =
                fetch_diffs_with_small_page_fallback(transport, instance, token, &url).await?;
            if t {
                truncated = true;
            }
            items
        }
        GitHostMrCommitSelection::Range { start_sha, end_sha } => {
            let from_ref = commits
                .iter()
                .find(|c| json_str(c, "sha") == Some(start_sha.as_str()))
                .and_then(|c| json_nonempty_str(c, "parentSha"))
                .unwrap_or(start_sha);
            let url = format!(
                "{base}/repository/compare?from={}&to={}",
                encode_uri_component(&from_ref),
                encode_uri_component(&end_sha)
            );
            let (data, _, _) = transport
                .rest_json(instance, token, Method::GET, &url, None)
                .await?;
            merge_base_sha = Some(from_ref);
            head_sha = Some(end_sha);
            data.get("diffs")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        }
        GitHostMrCommitSelection::All => {
            let diffs_url = format!("{mr_base}/diffs");
            match fetch_diffs_with_small_page_fallback(transport, instance, token, &diffs_url).await
            {
                Ok((items, t)) => {
                    if t {
                        truncated = true;
                    }
                    items
                }
                Err(err) if err.status == 404 || err.status == 405 => {
                    let changes_url = format!("{mr_base}/changes");
                    let (data, _, _) = transport
                        .rest_json(instance, token, Method::GET, &changes_url, None)
                        .await?;
                    data.get("changes")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default()
                }
                Err(err) => return Err(err),
            }
        }
    };

    let mut files = Vec::new();
    let mut total_bytes = 0usize;
    for raw_file in &raw_diffs {
        let Some((mut mapped, patch_bytes)) = map_gitlab_diff_file(raw_file) else {
            continue;
        };
        if total_bytes + patch_bytes > MAX_CHANGES_TOTAL_BYTES {
            if let Some(obj) = mapped.as_object_mut() {
                obj.insert("patch".into(), Value::Null);
            }
            truncated = true;
        } else {
            total_bytes += patch_bytes;
        }
        files.push(mapped);
    }

    let mut out = Map::new();
    out.insert("commits".into(), Value::Array(commits));
    out.insert("files".into(), Value::Array(files));
    out.insert("mergeBaseSha".into(), json!(merge_base_sha));
    out.insert("headSha".into(), json!(head_sha));
    if truncated {
        out.insert("truncated".into(), json!(true));
    }
    Ok(Value::Object(out))
}

async fn fetch_raw_file_at_sha(
    transport: &GitLabTransport,
    instance: &GitLabInstanceConfig,
    token: &str,
    base: &str,
    file_path: &str,
    sha: &str,
) -> Result<String, &'static str> {
    let url = format!(
        "{base}/repository/files/{}/raw?ref={}",
        encode_uri_component(file_path),
        encode_uri_component(sha)
    );
    let res = transport
        .rest_raw(instance, token, Method::GET, &url)
        .await
        .map_err(|_| "error")?;
    let status = res.status().as_u16();
    if status == 404 {
        return Err("missing");
    }
    if !res.status().is_success() {
        return Err("error");
    }
    if let Some(len) = res
        .headers()
        .get(http::header::CONTENT_LENGTH)
        .and_then(|v| Result::ok(v.to_str().unwrap_or_default().trim().parse::<usize>()))
        && len > MAX_RAW_FILE_BYTES
    {
        return Err("large");
    }
    let bytes = res.bytes().await.map_err(|_| "error")?;
    if bytes.len() > MAX_RAW_FILE_BYTES {
        return Err("large");
    }
    if !sniff_looks_like_text(&bytes) {
        return Err("binary");
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

#[allow(clippy::too_many_arguments)]
pub async fn fetch_gitlab_file_pair(
    transport: &GitLabTransport,
    instance: &GitLabInstanceConfig,
    token: &str,
    repo_path: &str,
    path: &str,
    previous_path: Option<&str>,
    base_sha: &str,
    head_sha: &str,
    status: &str,
) -> Value {
    let base = build_gitlab_project_api_base(instance, repo_path);
    let old_path = previous_path.unwrap_or(path);
    let (old_res, new_res) = tokio::join!(
        async {
            if status == "added" {
                Ok(String::new())
            } else {
                fetch_raw_file_at_sha(transport, instance, token, &base, old_path, base_sha).await
            }
        },
        async {
            if status == "removed" {
                Ok(String::new())
            } else {
                fetch_raw_file_at_sha(transport, instance, token, &base, path, head_sha).await
            }
        }
    );
    match (old_res, new_res) {
        (Ok(old_text), Ok(new_text)) => json!({
            "status": "ready",
            "oldText": old_text,
            "newText": new_text,
        }),
        (Err(reason), _) | (_, Err(reason)) => json!({
            "status": "unavailable",
            "reason": reason,
        }),
    }
}

fn strip_draft_prefixes(title: &str) -> String {
    let mut current = title.trim_start();
    loop {
        let lower = current.to_ascii_lowercase();
        let matched = ["draft:", "wip:", "[draft]", "(draft)", "[wip]"]
            .iter()
            .find(|prefix| lower.starts_with(*prefix))
            .copied();
        match matched {
            Some(prefix) => current = current[prefix.len()..].trim_start(),
            None => break,
        }
    }
    let cleaned = current.trim();
    if cleaned.is_empty() {
        title.to_owned()
    } else {
        cleaned.to_owned()
    }
}

fn is_eligible_for_merge_train_retry(project: &Value, mr: &Value) -> bool {
    if project.get("merge_trains_enabled").and_then(Value::as_bool) != Some(true) || !mr.is_object()
    {
        return false;
    }
    if json_str(mr, "state")
        .map(str::to_ascii_lowercase)
        .as_deref()
        != Some("opened")
    {
        return false;
    }
    if mr.get("draft").and_then(Value::as_bool) == Some(true)
        || mr.get("work_in_progress").and_then(Value::as_bool) == Some(true)
        || mr.get("has_conflicts").and_then(Value::as_bool) == Some(true)
    {
        return false;
    }
    if let Some(detailed) = json_nonempty_str(mr, "detailed_merge_status") {
        let lower = detailed.to_ascii_lowercase();
        return lower == "mergeable" || lower == "ci_still_running";
    }
    json_str(mr, "merge_status").is_some_and(|s| s.eq_ignore_ascii_case("can_be_merged"))
}

pub async fn perform_gitlab_mr_action(
    transport: &GitLabTransport,
    instance: &GitLabInstanceConfig,
    token: &str,
    repo_path: &str,
    mr_number: u64,
    action: GitHostMrActionInput,
) -> Result<Value, GitLabHttpError> {
    let base = build_gitlab_project_api_base(instance, repo_path);
    let mr_base = format!("{base}/merge_requests/{mr_number}");
    match action {
        GitHostMrActionInput::Comment { body } => {
            transport
                .rest_json(
                    instance,
                    token,
                    Method::POST,
                    &format!("{mr_base}/notes"),
                    Some(&json!({ "body": body })),
                )
                .await?;
            Ok(json!({ "ok": true }))
        }
        GitHostMrActionInput::Reply {
            discussion_id,
            body,
        } => {
            transport
                .rest_json(
                    instance,
                    token,
                    Method::POST,
                    &format!(
                        "{mr_base}/discussions/{}/notes",
                        encode_uri_component(&discussion_id)
                    ),
                    Some(&json!({ "body": body })),
                )
                .await?;
            Ok(json!({ "ok": true }))
        }
        GitHostMrActionInput::ResolveDiscussion {
            discussion_id,
            resolved,
        } => {
            transport
                .rest_json(
                    instance,
                    token,
                    Method::PUT,
                    &format!(
                        "{mr_base}/discussions/{}",
                        encode_uri_component(&discussion_id)
                    ),
                    Some(&json!({ "resolved": resolved })),
                )
                .await?;
            Ok(json!({ "ok": true }))
        }
        GitHostMrActionInput::Approve => {
            transport
                .rest_json(
                    instance,
                    token,
                    Method::POST,
                    &format!("{mr_base}/approve"),
                    Some(&json!({})),
                )
                .await?;
            Ok(json!({ "ok": true }))
        }
        GitHostMrActionInput::Unapprove => {
            transport
                .rest_json(
                    instance,
                    token,
                    Method::POST,
                    &format!("{mr_base}/unapprove"),
                    Some(&json!({})),
                )
                .await?;
            Ok(json!({ "ok": true }))
        }
        GitHostMrActionInput::Merge { method, sha } => {
            if method == "rebase" {
                transport
                    .rest_json(
                        instance,
                        token,
                        Method::PUT,
                        &format!("{mr_base}/rebase"),
                        None,
                    )
                    .await?;
                return Ok(json!({
                    "ok": true,
                    "merged": false,
                    "message": "Rebase scheduled on GitLab.",
                }));
            }
            let mut merge_body = Map::new();
            merge_body.insert("squash".into(), json!(method == "squash"));
            if let Some(s) = sha.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                merge_body.insert("sha".into(), json!(s));
            }
            let mut retried = false;
            let data = match transport
                .rest_json(
                    instance,
                    token,
                    Method::PUT,
                    &format!("{mr_base}/merge"),
                    Some(&Value::Object(merge_body.clone())),
                )
                .await
            {
                Ok((d, _, _)) => d,
                Err(err) if err.status == 405 => {
                    let (proj_res, mr_res) = tokio::join!(
                        optional_rest_json(transport, instance, token, &base, Value::Null),
                        optional_rest_json(transport, instance, token, &mr_base, Value::Null),
                    );
                    let (proj, _) = proj_res?;
                    let (mr_val, _) = mr_res?;
                    if !is_eligible_for_merge_train_retry(&proj, &mr_val) {
                        return Err(err);
                    }
                    merge_body.insert("auto_merge".into(), json!(true));
                    merge_body.insert("merge_when_pipeline_succeeds".into(), json!(true));
                    let (d, _, _) = transport
                        .rest_json(
                            instance,
                            token,
                            Method::PUT,
                            &format!("{mr_base}/merge"),
                            Some(&Value::Object(merge_body)),
                        )
                        .await?;
                    retried = true;
                    d
                }
                Err(err) => return Err(err),
            };
            let raw_state = json_str(&data, "state").unwrap_or("").to_ascii_lowercase();
            let is_merged = if raw_state.is_empty() {
                true
            } else {
                raw_state == "merged"
            };
            let queued = !is_merged
                && (retried
                    || data.get("auto_merge_enabled").and_then(Value::as_bool) == Some(true));
            let merge_sha = json_nonempty_str(&data, "merge_commit_sha")
                .or_else(|| json_nonempty_str(&data, "squash_commit_sha"));
            let mut out = Map::new();
            out.insert("ok".into(), json!(true));
            out.insert("merged".into(), json!(is_merged));
            if queued {
                out.insert("queued".into(), json!(true));
                out.insert(
                    "message".into(),
                    json!("Merge queued on GitLab (merge train)."),
                );
            }
            if let Some(s) = merge_sha {
                out.insert("sha".into(), json!(s));
            }
            Ok(Value::Object(out))
        }
        GitHostMrActionInput::SetState { state } => {
            let state_event = if state == "closed" { "close" } else { "reopen" };
            transport
                .rest_json(
                    instance,
                    token,
                    Method::PUT,
                    &mr_base,
                    Some(&json!({ "state_event": state_event })),
                )
                .await?;
            Ok(json!({ "ok": true }))
        }
        GitHostMrActionInput::MarkReady => {
            let (current, _, _) = transport
                .rest_json(instance, token, Method::GET, &mr_base, None)
                .await?;
            let title = json_str(&current, "title").unwrap_or("");
            let cleaned = strip_draft_prefixes(title);
            transport
                .rest_json(
                    instance,
                    token,
                    Method::PUT,
                    &mr_base,
                    Some(&json!({ "title": cleaned })),
                )
                .await?;
            Ok(json!({ "ok": true }))
        }
        GitHostMrActionInput::DeleteBranch { branch } => {
            let (mr_data, _, _) = transport
                .rest_json(instance, token, Method::GET, &mr_base, None)
                .await?;
            let Some(source_base) = resolve_source_project_api_base(
                instance,
                &base,
                mr_data.get("source_project_id"),
                mr_data.get("target_project_id"),
            ) else {
                return Err(GitLabHttpError {
                    status: 404,
                    message: "Source fork project for this merge request no longer exists."
                        .to_owned(),
                });
            };
            transport
                .rest_json(
                    instance,
                    token,
                    Method::DELETE,
                    &format!(
                        "{source_base}/repository/branches/{}",
                        encode_uri_component(&branch)
                    ),
                    None,
                )
                .await?;
            Ok(json!({ "ok": true }))
        }
    }
}

pub async fn list_gitlab_merge_requests(
    transport: &GitLabTransport,
    instance: &GitLabInstanceConfig,
    token: &str,
    repo_path: &str,
    states: Option<&str>,
    limit: Option<u32>,
) -> Result<Vec<Value>, GitLabHttpError> {
    let base = build_gitlab_project_api_base(instance, repo_path);
    let gitlab_state = match states {
        Some("merged") => "merged",
        Some("closed") => "closed",
        Some("all") => "all",
        _ => "opened",
    };
    let per_page = limit.unwrap_or(50).clamp(1, 50);
    let url = format!(
        "{base}/merge_requests?state={gitlab_state}&order_by=updated_at&sort=desc&per_page={per_page}&with_merge_status_recheck=false"
    );
    let (data, _, _) = transport
        .rest_json(instance, token, Method::GET, &url, None)
        .await?;

    let canonical_repo_path = match normalize_repo_path_segments(repo_path) {
        Some(segs) => segs.join("/"),
        None => repo_path.trim().trim_matches('/').to_owned(),
    };
    let repo_key = remote_repo_key("gitlab", &instance.base_url, &canonical_repo_path);

    let mut summaries = Vec::new();
    if let Some(arr) = data.as_array() {
        for mr in arr {
            let Some(iid) = json_i64(mr, "iid").filter(|&n| n > 0) else {
                continue;
            };
            let Some(status) = map_gitlab_merge_request_status(
                json_str(mr, "state"),
                mr.get("draft").and_then(Value::as_bool) == Some(true),
                mr.get("work_in_progress").and_then(Value::as_bool) == Some(true),
            ) else {
                continue;
            };
            let canonical_url = format!(
                "{}/{canonical_repo_path}/-/merge_requests/{iid}",
                instance.base_url
            );
            let url: String = canonical_url.chars().take(1024).collect();
            let key: String = canonical_url
                .to_ascii_lowercase()
                .chars()
                .take(1024)
                .collect();

            let head_pipeline = mr.get("head_pipeline").filter(|v| v.is_object());
            let ci = classify_gitlab_ci_status(
                head_pipeline.and_then(|hp| json_str(hp, "status")),
                false,
            )
            .and_then(|c| c.compact_state);

            let is_open = status == "open" || status == "draft";
            let merge = if is_open {
                classify_gitlab_mergeability(
                    json_str(mr, "detailed_merge_status"),
                    json_str(mr, "merge_status"),
                    mr.get("has_conflicts").and_then(Value::as_bool) == Some(true),
                    status == "draft",
                )
                .compact_state
            } else {
                None
            };

            let author = mr.get("author").filter(|v| v.is_object());
            let author_login = author
                .and_then(|a| json_nonempty_str(a, "username"))
                .map(|s| s.chars().take(256).collect::<String>());
            let author_avatar_url = author.and_then(|a| {
                resolve_safe_avatar_url(json_str(a, "avatar_url"), &instance.base_url)
            });
            let head_ref = json_nonempty_str(mr, "source_branch")
                .map(|s| s.chars().take(512).collect::<String>());
            let base_ref = json_nonempty_str(mr, "target_branch")
                .map(|s| s.chars().take(512).collect::<String>());
            let created_at_ms = parse_iso_timestamp_ms(json_str(mr, "created_at"));
            let updated_at_ms = parse_iso_timestamp_ms(json_str(mr, "updated_at"))
                .or(created_at_ms)
                .unwrap_or(0);
            let comment_count = mr.get("user_notes_count").and_then(Value::as_u64);

            let mut obj = Map::new();
            obj.insert("key".into(), json!(key));
            obj.insert("provider".into(), json!("gitlab"));
            obj.insert("baseUrl".into(), json!(instance.base_url));
            obj.insert("repoFullName".into(), json!(canonical_repo_path));
            obj.insert("repoKey".into(), json!(repo_key));
            obj.insert("number".into(), json!(iid));
            obj.insert("url".into(), json!(url));
            obj.insert(
                "title".into(),
                json!(
                    json_str(mr, "title")
                        .unwrap_or("")
                        .trim()
                        .chars()
                        .take(1024)
                        .collect::<String>()
                ),
            );
            obj.insert("status".into(), json!(status));
            obj.insert("displayStatus".into(), json!(status));
            if let Some(al) = author_login {
                obj.insert("authorLogin".into(), json!(al));
            }
            if let Some(av) = author_avatar_url {
                obj.insert("authorAvatarUrl".into(), json!(av));
            }
            if let Some(hr) = head_ref {
                obj.insert("headRefName".into(), json!(hr));
            }
            if let Some(br) = base_ref {
                obj.insert("baseRefName".into(), json!(br));
            }
            obj.insert("updatedAtMs".into(), json!(updated_at_ms));
            if let Some(cm) = created_at_ms {
                obj.insert("createdAtMs".into(), json!(cm));
            }
            obj.insert("ci".into(), json!(ci));
            obj.insert("merge".into(), json!(merge));
            obj.insert("reviewDecision".into(), Value::Null);
            if let Some(cc) = comment_count {
                obj.insert("commentCount".into(), json!(cc));
            }
            summaries.push(Value::Object(obj));
        }
    }
    Ok(summaries)
}
