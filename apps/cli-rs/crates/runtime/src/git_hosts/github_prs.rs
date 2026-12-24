use super::mr_api::GitHostMrCommitSelection;
use super::protocol::{parse_iso_timestamp_ms, remote_repo_key, sanitize_secret_error};
use super::types::DEFAULT_GITHUB_BASE_URL;
use reqwest::{Client, redirect};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::time::Duration;
use url::Url;

const GH_CLI_TIMEOUT: Duration = Duration::from_secs(5);
const GH_API_TIMEOUT: Duration = Duration::from_secs(15);
const DEFAULT_GITHUB_API_BASE: &str = "https://api.github.com";
const DEFAULT_GITHUB_FILE_MAX_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone)]
pub enum GhTokenHarvest {
    Token(String),
    GhMissing,
    GhNotAuthenticated,
}

pub async fn harvest_local_gh_token() -> GhTokenHarvest {
    let mut cmd = tokio::process::Command::new("gh");
    cmd.args(["auth", "token", "--hostname", "github.com"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    match tokio::time::timeout(GH_CLI_TIMEOUT, cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => {
            let token = String::from_utf8_lossy(&out.stdout).trim().to_owned();
            if token.is_empty() {
                GhTokenHarvest::GhNotAuthenticated
            } else {
                GhTokenHarvest::Token(token)
            }
        }
        Ok(Err(err)) if err.kind() == std::io::ErrorKind::NotFound => GhTokenHarvest::GhMissing,
        _ => GhTokenHarvest::GhNotAuthenticated,
    }
}

pub enum GitHubPrFetchError {
    Auth,
    PermissionDenied,
    Other(String),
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
    Some(trimmed.chars().take(1024).collect())
}

fn map_gh_ci(state: Option<&str>) -> Option<&'static str> {
    match state.map(|s| s.to_ascii_uppercase()).as_deref() {
        Some("SUCCESS") => Some("s"),
        Some("FAILURE" | "ERROR") => Some("f"),
        Some("PENDING" | "EXPECTED") => Some("p"),
        _ => None,
    }
}

fn map_gh_merge(
    status: Option<&str>,
    mergeable: Option<&str>,
    in_queue: bool,
) -> Option<&'static str> {
    if in_queue {
        return Some("q");
    }
    match status.map(|s| s.to_ascii_uppercase()).as_deref() {
        Some("CLEAN" | "HAS_HOOKS" | "UNSTABLE") => Some("c"),
        Some("BLOCKED") => Some("b"),
        Some("DIRTY") => Some("d"),
        Some("BEHIND") => Some("h"),
        _ => match mergeable.map(|s| s.to_ascii_uppercase()).as_deref() {
            Some("MERGEABLE") => Some("c"),
            Some("CONFLICTING") => Some("d"),
            _ => None,
        },
    }
}

pub async fn fetch_github_repo_pull_requests(
    token: &str,
    repo_full_name: &str,
    states: Option<&str>,
    limit: Option<u32>,
    graphql_endpoint: Option<&str>,
) -> Result<Vec<Value>, GitHubPrFetchError> {
    let trimmed_repo = repo_full_name.trim();
    let Some((owner, name)) = trimmed_repo.split_once('/') else {
        return Ok(Vec::new());
    };
    let first = limit.unwrap_or(50).clamp(1, 50);
    let gql_states: Vec<&str> = match states {
        Some("merged") => vec!["MERGED"],
        Some("closed") => vec!["CLOSED"],
        Some("all") => vec!["OPEN", "MERGED", "CLOSED"],
        _ => vec!["OPEN"],
    };
    let query = r#"query RepoPullRequestsOverview($owner: String!, $name: String!, $first: Int!, $states: [PullRequestState!]) {
      repository(owner: $owner, name: $name) {
        nameWithOwner
        pullRequests(first: $first, states: $states, orderBy: { field: UPDATED_AT, direction: DESC }) {
          nodes {
            number title url state isDraft isInMergeQueue mergeStateStatus mergeable
            reviewDecision headRefName baseRefName updatedAt createdAt additions deletions
            comments { totalCount }
            author { login avatarUrl }
            commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
          }
        }
      }
    }"#;

    let client = Client::builder()
        .redirect(redirect::Policy::none())
        .timeout(GH_API_TIMEOUT)
        .build()
        .map_err(|err| GitHubPrFetchError::Other(err.to_string()))?;
    let endpoint = graphql_endpoint.unwrap_or("https://api.github.com/graphql");
    let res = client
        .post(endpoint)
        .header("Accept", "application/json")
        .header("User-Agent", "lody-cli")
        .header("Authorization", format!("Bearer {token}"))
        .json(&json!({
            "query": query,
            "variables": { "owner": owner, "name": name, "first": first, "states": gql_states },
        }))
        .send()
        .await
        .map_err(|err| {
            GitHubPrFetchError::Other(sanitize_secret_error(&err.to_string(), Some(token)))
        })?;

    let status = res.status().as_u16();
    if status == 401 {
        return Err(GitHubPrFetchError::Auth);
    }
    if status == 403 || status == 404 {
        return Err(GitHubPrFetchError::PermissionDenied);
    }
    if !res.status().is_success() {
        return Err(GitHubPrFetchError::Other(format!(
            "GitHub GraphQL HTTP {status}"
        )));
    }
    let body: Value = res
        .json()
        .await
        .map_err(|err| GitHubPrFetchError::Other(format!("Invalid GitHub JSON: {err}")))?;

    if let Some(errors) = body.get("errors").and_then(Value::as_array)
        && !errors.is_empty()
    {
        let denied = errors.iter().any(|e| {
            matches!(
                e.get("type").and_then(Value::as_str),
                Some("FORBIDDEN" | "NOT_FOUND")
            )
        });
        if denied {
            return Err(GitHubPrFetchError::PermissionDenied);
        }
    }

    let nodes = body
        .get("data")
        .and_then(|d| d.get("repository"))
        .and_then(|r| r.get("pullRequests"))
        .and_then(|p| p.get("nodes"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let repo_key = remote_repo_key("github", DEFAULT_GITHUB_BASE_URL, trimmed_repo);
    let mut out = Vec::new();
    for node in nodes {
        let Some(number) = node
            .get("number")
            .and_then(Value::as_u64)
            .filter(|&n| n > 0)
        else {
            continue;
        };
        let raw_state = node
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or("OPEN")
            .to_ascii_uppercase();
        let is_draft = node.get("isDraft").and_then(Value::as_bool) == Some(true);
        let in_queue = node.get("isInMergeQueue").and_then(Value::as_bool) == Some(true);
        let status = match raw_state.as_str() {
            "MERGED" => "merged",
            "CLOSED" => "closed",
            _ if is_draft => "draft",
            _ => "open",
        };
        let display_status = if status == "open" && in_queue {
            "queued"
        } else {
            status
        };
        let canonical_url = format!("{DEFAULT_GITHUB_BASE_URL}/{trimmed_repo}/pull/{number}");
        let url: String = canonical_url.chars().take(1024).collect();
        let key: String = canonical_url
            .to_ascii_lowercase()
            .chars()
            .take(1024)
            .collect();

        let ci = node
            .get("commits")
            .and_then(|c| c.get("nodes"))
            .and_then(Value::as_array)
            .and_then(|a| a.last())
            .and_then(|n| n.get("commit"))
            .and_then(|c| c.get("statusCheckRollup"))
            .and_then(|r| r.get("state"))
            .and_then(Value::as_str);
        let ci_compact = map_gh_ci(ci);
        let is_open = status == "open" || status == "draft";
        let merge_compact = if is_open {
            map_gh_merge(
                node.get("mergeStateStatus").and_then(Value::as_str),
                node.get("mergeable").and_then(Value::as_str),
                in_queue,
            )
        } else {
            None
        };

        let updated_at_ms =
            parse_iso_timestamp_ms(node.get("updatedAt").and_then(Value::as_str)).unwrap_or(0);
        let created_at_ms = parse_iso_timestamp_ms(node.get("createdAt").and_then(Value::as_str));

        let mut obj = Map::new();
        obj.insert("key".into(), json!(key));
        obj.insert("provider".into(), json!("github"));
        obj.insert("baseUrl".into(), json!(DEFAULT_GITHUB_BASE_URL));
        obj.insert("repoFullName".into(), json!(trimmed_repo));
        obj.insert("repoKey".into(), json!(repo_key));
        obj.insert("number".into(), json!(number));
        obj.insert("url".into(), json!(url));
        obj.insert(
            "title".into(),
            json!(
                node.get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .chars()
                    .take(1024)
                    .collect::<String>()
            ),
        );
        obj.insert("status".into(), json!(status));
        obj.insert("displayStatus".into(), json!(display_status));
        if let Some(login) = node
            .get("author")
            .and_then(|a| a.get("login"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            obj.insert(
                "authorLogin".into(),
                json!(login.chars().take(256).collect::<String>()),
            );
        }
        if let Some(av) = sanitize_http_url(
            node.get("author")
                .and_then(|a| a.get("avatarUrl"))
                .and_then(Value::as_str),
        ) {
            obj.insert("authorAvatarUrl".into(), json!(av));
        }
        if let Some(hr) = node
            .get("headRefName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            obj.insert(
                "headRefName".into(),
                json!(hr.chars().take(512).collect::<String>()),
            );
        }
        if let Some(br) = node
            .get("baseRefName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            obj.insert(
                "baseRefName".into(),
                json!(br.chars().take(512).collect::<String>()),
            );
        }
        obj.insert("updatedAtMs".into(), json!(updated_at_ms));
        if let Some(cm) = created_at_ms {
            obj.insert("createdAtMs".into(), json!(cm));
        }
        obj.insert("ci".into(), json!(ci_compact));
        obj.insert("merge".into(), json!(merge_compact));
        let review_decision = node
            .get("reviewDecision")
            .and_then(Value::as_str)
            .filter(|s| matches!(*s, "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED"));
        obj.insert("reviewDecision".into(), json!(review_decision));
        if let Some(cc) = node
            .get("comments")
            .and_then(|c| c.get("totalCount"))
            .and_then(Value::as_u64)
        {
            obj.insert("commentCount".into(), json!(cc));
        }
        if let Some(add) = node.get("additions").and_then(Value::as_u64) {
            obj.insert("additions".into(), json!(add));
        }
        if let Some(del) = node.get("deletions").and_then(Value::as_u64) {
            obj.insert("deletions".into(), json!(del));
        }
        out.push(Value::Object(obj));
    }
    Ok(out)
}

fn github_rest_client() -> Result<Client, GitHubPrFetchError> {
    Client::builder()
        .redirect(redirect::Policy::none())
        .timeout(GH_API_TIMEOUT)
        .build()
        .map_err(|err| GitHubPrFetchError::Other(err.to_string()))
}

async fn github_rest_get_json(
    client: &Client,
    token: &str,
    url: &str,
) -> Result<Value, GitHubPrFetchError> {
    let res = client
        .get(url)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .header("User-Agent", "lody-cli")
        .header("Authorization", format!("Bearer {token}"))
        .send()
        .await
        .map_err(|err| {
            GitHubPrFetchError::Other(sanitize_secret_error(&err.to_string(), Some(token)))
        })?;
    let status = res.status().as_u16();
    if status == 401 {
        return Err(GitHubPrFetchError::Auth);
    }
    if status == 403 || status == 404 {
        return Err(GitHubPrFetchError::PermissionDenied);
    }
    if !res.status().is_success() {
        return Err(GitHubPrFetchError::Other(format!(
            "GitHub REST HTTP {status}"
        )));
    }
    res.json::<Value>()
        .await
        .map_err(|err| GitHubPrFetchError::Other(format!("Invalid GitHub JSON: {err}")))
}

fn map_github_user(raw: Option<&Value>) -> Value {
    let Some(u) = raw.and_then(Value::as_object) else {
        return Value::Null;
    };
    let Some(login) = u.get("login").and_then(Value::as_str) else {
        return Value::Null;
    };
    json!({
        "login": login,
        "id": u.get("id").and_then(Value::as_u64).unwrap_or(0),
        "avatarUrl": u.get("avatar_url").and_then(Value::as_str).unwrap_or(""),
        "htmlUrl": u.get("html_url").and_then(Value::as_str).unwrap_or(""),
    })
}

fn normalize_author_association(raw: Option<&str>) -> &'static str {
    match raw {
        Some("COLLABORATOR") => "COLLABORATOR",
        Some("CONTRIBUTOR") => "CONTRIBUTOR",
        Some("FIRST_TIMER") => "FIRST_TIMER",
        Some("FIRST_TIME_CONTRIBUTOR") => "FIRST_TIME_CONTRIBUTOR",
        Some("MANNEQUIN") => "MANNEQUIN",
        Some("MEMBER") => "MEMBER",
        Some("OWNER") => "OWNER",
        _ => "NONE",
    }
}

fn normalize_mergeable_state(raw: Option<&str>) -> &'static str {
    match raw.map(|s| s.to_ascii_lowercase()).as_deref() {
        Some("clean") => "clean",
        Some("dirty") => "dirty",
        Some("blocked") => "blocked",
        Some("behind") => "behind",
        Some("unstable") => "unstable",
        Some("has_hooks") => "has_hooks",
        Some("draft") => "draft",
        _ => "unknown",
    }
}

fn normalize_review_state(raw: Option<&str>) -> &'static str {
    match raw.map(|s| s.to_ascii_lowercase()).as_deref() {
        Some("approved") => "approved",
        Some("changes_requested") => "changes_requested",
        Some("dismissed") => "dismissed",
        Some("pending") => "pending",
        _ => "commented",
    }
}

fn normalize_file_status(raw: Option<&str>) -> &'static str {
    match raw {
        Some("added") => "added",
        Some("removed") => "removed",
        Some("renamed") => "renamed",
        Some("copied") => "copied",
        Some("changed") => "changed",
        _ => "modified",
    }
}

fn build_review_threads(raw_comments: &[Value]) -> Vec<Value> {
    let mut roots: BTreeMap<u64, Vec<Value>> = BTreeMap::new();
    let mut reply_to_root: BTreeMap<u64, u64> = BTreeMap::new();
    for item in raw_comments {
        let Some(id) = item.get("id").and_then(Value::as_u64) else {
            continue;
        };
        let parent_id = item.get("in_reply_to_id").and_then(Value::as_u64);
        let root_id = parent_id
            .and_then(|pid| reply_to_root.get(&pid).copied().or(Some(pid)))
            .unwrap_or(id);
        reply_to_root.insert(id, root_id);
        roots.entry(root_id).or_default().push(item.clone());
    }

    let mut threads = Vec::new();
    for (root_id, items) in roots {
        let Some(first) = items.first() else {
            continue;
        };
        let line = first
            .get("line")
            .and_then(Value::as_u64)
            .or_else(|| first.get("original_line").and_then(Value::as_u64))
            .unwrap_or(1);
        let outdated = first.get("line").is_none() || first.get("line") == Some(&Value::Null);
        let side = match first.get("side").and_then(Value::as_str) {
            Some("LEFT") => "LEFT",
            _ => "RIGHT",
        };
        let subject_type = match first.get("subject_type").and_then(Value::as_str) {
            Some("file") => "file",
            _ => "line",
        };
        let comments: Vec<Value> = items
            .iter()
            .map(|c| {
                json!({
                    "id": c.get("id").and_then(Value::as_u64).unwrap_or(0),
                    "nodeId": c.get("node_id").and_then(Value::as_str).unwrap_or(""),
                    "body": c.get("body").and_then(Value::as_str).unwrap_or(""),
                    "user": map_github_user(c.get("user")),
                    "authorAssociation": normalize_author_association(
                        c.get("author_association").and_then(Value::as_str)
                    ),
                    "createdAt": c.get("created_at").and_then(Value::as_str).unwrap_or(""),
                    "updatedAt": c.get("updated_at").and_then(Value::as_str).unwrap_or(""),
                    "htmlUrl": c.get("html_url").and_then(Value::as_str).unwrap_or(""),
                    "commitId": c.get("commit_id").and_then(Value::as_str).unwrap_or(""),
                    "inReplyToId": c.get("in_reply_to_id").and_then(Value::as_u64),
                })
            })
            .collect();
        threads.push(json!({
            "id": root_id,
            "anchor": {
                "path": first.get("path").and_then(Value::as_str).unwrap_or(""),
                "line": line,
                "side": side,
                "startLine": first.get("start_line").and_then(Value::as_u64),
                "startSide": first.get("start_side").and_then(Value::as_str),
            },
            "comments": comments,
            "outdated": outdated,
            "diffHunk": first.get("diff_hunk").and_then(Value::as_str).unwrap_or(""),
            "subjectType": subject_type,
        }));
    }
    threads
}

fn summarize_check_runs(raw_runs: &[Value]) -> Value {
    let mut latest_by_name: BTreeMap<String, &Value> = BTreeMap::new();
    for run in raw_runs {
        let name = run
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("check")
            .to_owned();
        let id = run.get("id").and_then(Value::as_u64).unwrap_or(0);
        let replace = latest_by_name
            .get(&name)
            .map(|prev| id >= prev.get("id").and_then(Value::as_u64).unwrap_or(0))
            .unwrap_or(true);
        if replace {
            latest_by_name.insert(name, run);
        }
    }
    if latest_by_name.is_empty() {
        return json!({
            "status": "none",
            "conclusion": Value::Null,
            "total": 0,
            "runs": [],
        });
    }
    let mut runs = Vec::new();
    let mut any_in_progress = false;
    let mut any_queued = false;
    let mut any_failure = false;
    let mut any_cancelled = false;
    for run in latest_by_name.values() {
        let status = match run.get("status").and_then(Value::as_str) {
            Some("queued") => {
                any_queued = true;
                "queued"
            }
            Some("in_progress") => {
                any_in_progress = true;
                "in_progress"
            }
            _ => "completed",
        };
        let conclusion = run
            .get("conclusion")
            .and_then(Value::as_str)
            .map(|c| c.to_ascii_lowercase());
        if matches!(
            conclusion.as_deref(),
            Some("failure" | "timed_out" | "action_required")
        ) {
            any_failure = true;
        } else if matches!(conclusion.as_deref(), Some("cancelled" | "stale")) {
            any_cancelled = true;
        }
        runs.push(json!({
            "id": run.get("id").and_then(Value::as_u64).unwrap_or(0),
            "name": run.get("name").and_then(Value::as_str).unwrap_or("check"),
            "status": status,
            "conclusion": conclusion,
            "htmlUrl": run.get("html_url").and_then(Value::as_str),
            "startedAt": run.get("started_at").and_then(Value::as_str),
            "completedAt": run.get("completed_at").and_then(Value::as_str),
            "appName": run.get("app").and_then(|a| a.get("name")).and_then(Value::as_str),
        }));
    }
    let overall_status = if any_in_progress {
        "in_progress"
    } else if any_queued {
        "queued"
    } else {
        "completed"
    };
    let overall_conclusion = if overall_status != "completed" {
        Value::Null
    } else if any_failure {
        json!("failure")
    } else if any_cancelled {
        json!("cancelled")
    } else {
        json!("success")
    };
    json!({
        "status": overall_status,
        "conclusion": overall_conclusion,
        "total": runs.len(),
        "runs": runs,
    })
}

pub async fn fetch_github_pr_details(
    token: &str,
    repo_full_name: &str,
    pr_number: u64,
    rest_base_override: Option<&str>,
) -> Result<Value, GitHubPrFetchError> {
    let base = rest_base_override
        .unwrap_or(DEFAULT_GITHUB_API_BASE)
        .trim_end_matches('/');
    let client = github_rest_client()?;
    let pr_url = format!("{base}/repos/{repo_full_name}/pulls/{pr_number}");
    let pr = github_rest_get_json(&client, token, &pr_url).await?;

    let head_sha = pr
        .get("head")
        .and_then(|h| h.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let review_comments_url =
        format!("{base}/repos/{repo_full_name}/pulls/{pr_number}/comments?per_page=100");
    let reviews_url =
        format!("{base}/repos/{repo_full_name}/pulls/{pr_number}/reviews?per_page=100");
    let issue_comments_url =
        format!("{base}/repos/{repo_full_name}/issues/{pr_number}/comments?per_page=100");
    let check_runs_url =
        format!("{base}/repos/{repo_full_name}/commits/{head_sha}/check-runs?per_page=100");

    let (raw_review_comments, raw_reviews, raw_issue_comments, raw_check_runs) = tokio::join!(
        github_rest_get_json(&client, token, &review_comments_url),
        github_rest_get_json(&client, token, &reviews_url),
        github_rest_get_json(&client, token, &issue_comments_url),
        async {
            if head_sha.is_empty() {
                Ok(json!({ "check_runs": [] }))
            } else {
                github_rest_get_json(&client, token, &check_runs_url).await
            }
        }
    );

    let review_threads = match raw_review_comments {
        Ok(Value::Array(arr)) => build_review_threads(&arr),
        Err(GitHubPrFetchError::Auth) => return Err(GitHubPrFetchError::Auth),
        _ => Vec::new(),
    };
    let reviews = match raw_reviews {
        Ok(Value::Array(arr)) => arr
            .iter()
            .map(|r| {
                json!({
                    "id": r.get("id").and_then(Value::as_u64).unwrap_or(0),
                    "nodeId": r.get("node_id").and_then(Value::as_str).unwrap_or(""),
                    "body": r.get("body").and_then(Value::as_str).unwrap_or(""),
                    "state": normalize_review_state(r.get("state").and_then(Value::as_str)),
                    "user": map_github_user(r.get("user")),
                    "authorAssociation": normalize_author_association(
                        r.get("author_association").and_then(Value::as_str)
                    ),
                    "commitId": r.get("commit_id").and_then(Value::as_str),
                    "submittedAt": r.get("submitted_at").and_then(Value::as_str),
                    "htmlUrl": r.get("html_url").and_then(Value::as_str).unwrap_or(""),
                })
            })
            .collect::<Vec<_>>(),
        Err(GitHubPrFetchError::Auth) => return Err(GitHubPrFetchError::Auth),
        _ => Vec::new(),
    };
    let issue_comments = match raw_issue_comments {
        Ok(Value::Array(arr)) => arr
            .iter()
            .map(|c| {
                json!({
                    "id": c.get("id").and_then(Value::as_u64).unwrap_or(0),
                    "nodeId": c.get("node_id").and_then(Value::as_str).unwrap_or(""),
                    "body": c.get("body").and_then(Value::as_str).unwrap_or(""),
                    "user": map_github_user(c.get("user")),
                    "authorAssociation": normalize_author_association(
                        c.get("author_association").and_then(Value::as_str)
                    ),
                    "createdAt": c.get("created_at").and_then(Value::as_str).unwrap_or(""),
                    "updatedAt": c.get("updated_at").and_then(Value::as_str).unwrap_or(""),
                    "htmlUrl": c.get("html_url").and_then(Value::as_str).unwrap_or(""),
                    "issueUrl": c.get("issue_url").and_then(Value::as_str).unwrap_or(""),
                })
            })
            .collect::<Vec<_>>(),
        Err(GitHubPrFetchError::Auth) => return Err(GitHubPrFetchError::Auth),
        _ => Vec::new(),
    };
    let check_runs = match raw_check_runs {
        Ok(val) => {
            let runs = val
                .get("check_runs")
                .and_then(Value::as_array)
                .map(|a| a.as_slice())
                .unwrap_or(&[]);
            summarize_check_runs(runs)
        }
        Err(GitHubPrFetchError::Auth) => return Err(GitHubPrFetchError::Auth),
        _ => json!({ "status": "none", "conclusion": Value::Null, "total": 0, "runs": [] }),
    };

    let merged_at = pr.get("merged_at").and_then(Value::as_str);
    let merged = pr
        .get("merged")
        .and_then(Value::as_bool)
        .unwrap_or_else(|| merged_at.is_some());
    let state = match pr.get("state").and_then(Value::as_str) {
        Some("closed") => "closed",
        _ => "open",
    };

    let mut pull_request = Map::new();
    pull_request.insert(
        "number".into(),
        json!(
            pr.get("number")
                .and_then(Value::as_u64)
                .unwrap_or(pr_number)
        ),
    );
    pull_request.insert(
        "nodeId".into(),
        json!(pr.get("node_id").and_then(Value::as_str).unwrap_or("")),
    );
    pull_request.insert(
        "title".into(),
        json!(pr.get("title").and_then(Value::as_str).unwrap_or("")),
    );
    pull_request.insert(
        "body".into(),
        json!(pr.get("body").and_then(Value::as_str).unwrap_or("")),
    );
    pull_request.insert("state".into(), json!(state));
    pull_request.insert("merged".into(), json!(merged));
    pull_request.insert(
        "draft".into(),
        json!(pr.get("draft").and_then(Value::as_bool).unwrap_or(false)),
    );
    pull_request.insert(
        "htmlUrl".into(),
        json!(
            pr.get("html_url")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .unwrap_or_else(|| format!(
                    "{DEFAULT_GITHUB_BASE_URL}/{repo_full_name}/pull/{pr_number}"
                ))
        ),
    );
    pull_request.insert(
        "baseRef".into(),
        json!(
            pr.get("base")
                .and_then(|b| b.get("ref"))
                .and_then(Value::as_str)
                .unwrap_or("main")
        ),
    );
    if let Some(base_sha) = pr
        .get("base")
        .and_then(|b| b.get("sha"))
        .and_then(Value::as_str)
    {
        pull_request.insert("baseSha".into(), json!(base_sha));
    }
    pull_request.insert(
        "headRef".into(),
        json!(
            pr.get("head")
                .and_then(|h| h.get("ref"))
                .and_then(Value::as_str)
                .unwrap_or("")
        ),
    );
    pull_request.insert("headSha".into(), json!(head_sha));
    pull_request.insert("user".into(), map_github_user(pr.get("user")));
    pull_request.insert(
        "createdAt".into(),
        json!(pr.get("created_at").and_then(Value::as_str).unwrap_or("")),
    );
    pull_request.insert(
        "updatedAt".into(),
        json!(pr.get("updated_at").and_then(Value::as_str).unwrap_or("")),
    );
    pull_request.insert("mergedAt".into(), json!(merged_at));
    pull_request.insert(
        "closedAt".into(),
        json!(pr.get("closed_at").and_then(Value::as_str)),
    );
    pull_request.insert(
        "additions".into(),
        json!(pr.get("additions").and_then(Value::as_u64).unwrap_or(0)),
    );
    pull_request.insert(
        "deletions".into(),
        json!(pr.get("deletions").and_then(Value::as_u64).unwrap_or(0)),
    );
    pull_request.insert(
        "changedFiles".into(),
        json!(pr.get("changed_files").and_then(Value::as_u64).unwrap_or(0)),
    );
    pull_request.insert(
        "commits".into(),
        json!(pr.get("commits").and_then(Value::as_u64).unwrap_or(0)),
    );
    pull_request.insert(
        "mergeable".into(),
        pr.get("mergeable").cloned().unwrap_or(Value::Null),
    );
    pull_request.insert(
        "mergeableState".into(),
        json!(normalize_mergeable_state(
            pr.get("mergeable_state").and_then(Value::as_str)
        )),
    );

    Ok(json!({
        "pullRequest": Value::Object(pull_request),
        "reviewThreads": review_threads,
        "reviews": reviews,
        "issueComments": issue_comments,
        "checkRuns": check_runs,
    }))
}

pub struct GitHubPrChangesRequest<'a> {
    pub repo_full_name: &'a str,
    pub pr_number: u64,
    pub base_ref: &'a str,
    pub base_sha: Option<&'a str>,
    pub head_sha: &'a str,
    pub selection: Option<&'a GitHostMrCommitSelection>,
    pub rest_base_override: Option<&'a str>,
}

pub async fn fetch_github_pr_changes(
    token: &str,
    request: GitHubPrChangesRequest<'_>,
) -> Result<Value, GitHubPrFetchError> {
    let GitHubPrChangesRequest {
        repo_full_name,
        pr_number,
        base_ref,
        base_sha,
        head_sha,
        selection,
        rest_base_override,
    } = request;
    let base = rest_base_override
        .unwrap_or(DEFAULT_GITHUB_API_BASE)
        .trim_end_matches('/');
    let client = github_rest_client()?;
    let commits_url =
        format!("{base}/repos/{repo_full_name}/pulls/{pr_number}/commits?per_page=100");
    let raw_commits = github_rest_get_json(&client, token, &commits_url).await?;
    let commits: Vec<Value> = raw_commits
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|c| {
                    let message = c
                        .get("commit")
                        .and_then(|cm| cm.get("message"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .lines()
                        .next()
                        .unwrap_or("")
                        .to_owned();
                    let parent_sha = c
                        .get("parents")
                        .and_then(Value::as_array)
                        .and_then(|p| p.first())
                        .and_then(|p| p.get("sha"))
                        .and_then(Value::as_str);
                    json!({
                        "sha": c.get("sha").and_then(Value::as_str).unwrap_or(""),
                        "message": message,
                        "authorLogin": c.get("author").and_then(|a| a.get("login")).and_then(Value::as_str),
                        "authoredAt": c.get("commit").and_then(|cm| cm.get("author")).and_then(|a| a.get("date")).and_then(Value::as_str),
                        "htmlUrl": c.get("html_url").and_then(Value::as_str),
                        "parentSha": parent_sha,
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let fallback_from = base_sha.filter(|s| !s.is_empty()).unwrap_or(base_ref);
    let (from, to) = match selection {
        Some(GitHostMrCommitSelection::Commit { sha }) => commits
            .iter()
            .find(|c| c.get("sha").and_then(Value::as_str) == Some(sha.as_str()))
            .map(|c| {
                let parent = c
                    .get("parentSha")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(fallback_from);
                (parent.to_owned(), sha.clone())
            })
            .unwrap_or_else(|| (fallback_from.to_owned(), head_sha.to_owned())),
        Some(GitHostMrCommitSelection::Range { start_sha, end_sha }) => {
            let start_idx = commits
                .iter()
                .position(|c| c.get("sha").and_then(Value::as_str) == Some(start_sha.as_str()));
            let end_idx = commits
                .iter()
                .position(|c| c.get("sha").and_then(Value::as_str) == Some(end_sha.as_str()));
            match (start_idx, end_idx) {
                (Some(s), Some(e)) if s <= e => {
                    let parent = commits[s]
                        .get("parentSha")
                        .and_then(Value::as_str)
                        .filter(|p| !p.is_empty())
                        .unwrap_or(fallback_from);
                    (parent.to_owned(), end_sha.clone())
                }
                _ => (fallback_from.to_owned(), head_sha.to_owned()),
            }
        }
        _ => (fallback_from.to_owned(), head_sha.to_owned()),
    };

    let compare_url = format!("{base}/repos/{repo_full_name}/compare/{from}...{to}");
    let comparison = github_rest_get_json(&client, token, &compare_url).await?;
    let merge_base_sha = comparison
        .get("merge_base_commit")
        .and_then(|c| c.get("sha"))
        .and_then(Value::as_str);
    let files: Vec<Value> = comparison
        .get("files")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|f| {
                    json!({
                        "path": f.get("filename").and_then(Value::as_str).unwrap_or(""),
                        "previousPath": f.get("previous_filename").and_then(Value::as_str),
                        "status": normalize_file_status(f.get("status").and_then(Value::as_str)),
                        "additions": f.get("additions").and_then(Value::as_u64).unwrap_or(0),
                        "deletions": f.get("deletions").and_then(Value::as_u64).unwrap_or(0),
                        "changes": f.get("changes").and_then(Value::as_u64).unwrap_or(0),
                        "sha": f.get("sha").and_then(Value::as_str),
                        "blobUrl": f.get("blob_url").and_then(Value::as_str),
                        "rawUrl": f.get("raw_url").and_then(Value::as_str),
                        "patch": f.get("patch").and_then(Value::as_str),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    Ok(json!({
        "commits": commits,
        "files": files,
        "mergeBaseSha": merge_base_sha,
        "headSha": to,
    }))
}

async fn fetch_github_file_side(
    client: &Client,
    token: &str,
    base: &str,
    repo_full_name: &str,
    path: &str,
    commit_sha: &str,
) -> Result<String, Result<&'static str, GitHubPrFetchError>> {
    let mut url = Url::parse(&format!("{base}/repos/{repo_full_name}/contents"))
        .map_err(|err| Err(GitHubPrFetchError::Other(err.to_string())))?;
    {
        let mut segs = url.path_segments_mut().map_err(|_| {
            Err(GitHubPrFetchError::Other(
                "Invalid GitHub base URL".to_owned(),
            ))
        })?;
        for part in path.split('/').filter(|p| !p.is_empty()) {
            segs.push(part);
        }
    }
    url.query_pairs_mut().append_pair("ref", commit_sha);
    let res = client
        .get(url)
        .header("Accept", "application/vnd.github.raw")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .header("User-Agent", "lody-cli")
        .header("Authorization", format!("Bearer {token}"))
        .send()
        .await
        .map_err(|err| {
            Err(GitHubPrFetchError::Other(sanitize_secret_error(
                &err.to_string(),
                Some(token),
            )))
        })?;
    let status = res.status().as_u16();
    if status == 401 {
        return Err(Err(GitHubPrFetchError::Auth));
    }
    if status == 404 {
        return Err(Ok("missing"));
    }
    if status == 403 {
        let body = res.text().await.unwrap_or_default();
        if body.to_ascii_lowercase().contains("too large") {
            return Err(Ok("large"));
        }
        return Err(Ok("error"));
    }
    if !res.status().is_success() {
        return Err(Ok("error"));
    }
    let bytes = res.bytes().await.map_err(|_| Ok("error"))?;
    if bytes.len() > DEFAULT_GITHUB_FILE_MAX_BYTES {
        return Err(Ok("large"));
    }
    if bytes.contains(&0) {
        return Err(Ok("binary"));
    }
    String::from_utf8(bytes.to_vec()).map_err(|_| Ok("binary"))
}

pub struct GitHubPrFileContentRequest<'a> {
    pub repo_full_name: &'a str,
    pub path: &'a str,
    pub previous_path: Option<&'a str>,
    pub base_sha: &'a str,
    pub head_sha: &'a str,
    pub status: &'a str,
    pub rest_base_override: Option<&'a str>,
}

pub async fn fetch_github_pr_file_content(
    token: &str,
    request: GitHubPrFileContentRequest<'_>,
) -> Result<Value, GitHubPrFetchError> {
    let GitHubPrFileContentRequest {
        repo_full_name,
        path,
        previous_path,
        base_sha,
        head_sha,
        status,
        rest_base_override,
    } = request;
    let base = rest_base_override
        .unwrap_or(DEFAULT_GITHUB_API_BASE)
        .trim_end_matches('/');
    let client = github_rest_client()?;

    let old_fut = async {
        if status == "added" {
            Ok(String::new())
        } else {
            fetch_github_file_side(
                &client,
                token,
                base,
                repo_full_name,
                previous_path.unwrap_or(path),
                base_sha,
            )
            .await
        }
    };
    let new_fut = async {
        if status == "removed" {
            Ok(String::new())
        } else {
            fetch_github_file_side(&client, token, base, repo_full_name, path, head_sha).await
        }
    };

    let (old_res, new_res) = tokio::join!(old_fut, new_fut);
    match (old_res, new_res) {
        (Ok(old_text), Ok(new_text)) => Ok(json!({
            "status": "ready",
            "oldText": old_text,
            "newText": new_text,
        })),
        (Err(Err(auth_or_fatal)), _) | (_, Err(Err(auth_or_fatal))) => Err(auth_or_fatal),
        (Err(Ok(reason)), _) | (_, Err(Ok(reason))) => Ok(json!({
            "status": "unavailable",
            "reason": reason,
        })),
    }
}
