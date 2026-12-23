use super::protocol::{parse_iso_timestamp_ms, remote_repo_key, sanitize_secret_error};
use super::types::DEFAULT_GITHUB_BASE_URL;
use reqwest::{Client, redirect};
use serde_json::{Map, Value, json};
use std::time::Duration;
use url::Url;

const GH_CLI_TIMEOUT: Duration = Duration::from_secs(5);
const GH_API_TIMEOUT: Duration = Duration::from_secs(15);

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
