#![forbid(unsafe_code)]

//! GitHub Bot Trigger connector plugin (`issue.opened`, `issue.commented`, `pr.opened`,
//! `pr.review_requested`, `workflow_run.failed`, `release.published`).
//!
//! Mirrors `apps/cli/src/automations/connectors/github.ts`, reusing the daemon's
//! `pr_github_credentials` resolver (managed cloud GitHub App token + ambient fallback).

use crate::DaemonRuntime;
use crate::pr_github_credentials::{
    GithubPollCredentialSource, invalidate_github_poll_credential, resolve_github_poll_credential,
};
use chrono::SecondsFormat;
use lody_ports::WorkspaceId;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

const MAX_SEEN_KEYS: usize = 240;
const MAX_MULTI_REPO_SEEN_KEYS: usize = 1_000;
const REQUEST_TIMEOUT_SECS: u64 = 12;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NormalizedTriggerEvent {
    pub dedup_key: String,
    pub event_kind: String,
    pub occurred_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_bot: Option<bool>,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clean_body: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_ref_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitHubConnectorCursor {
    pub seeded_at: i64,
    #[serde(default)]
    pub repo_stream_since: BTreeMap<String, i64>,
    #[serde(default)]
    pub etags: BTreeMap<String, String>,
    #[serde(default)]
    pub seen_keys: Vec<String>,
}

#[derive(Debug, Clone)]
pub(crate) enum GithubFetchOutcome {
    NotModified,
    Data { data: Value, etag: Option<String> },
}

#[derive(Debug, Clone)]
pub(crate) struct BotTriggerGithubError {
    pub message: String,
    pub status: u16,
    pub retry_after_ms: Option<u64>,
}

pub(crate) type GithubFetchFuture =
    Pin<Box<dyn Future<Output = Result<GithubFetchOutcome, BotTriggerGithubError>> + Send>>;

pub(crate) trait BotTriggerGithubFetcher: Send + Sync {
    fn fetch_json(
        &self,
        token: &str,
        path: &str,
        etag: Option<&str>,
        now_ms: i64,
    ) -> GithubFetchFuture;
}

pub(crate) struct ReqwestBotTriggerGithubFetcher {
    base_url: String,
}

impl Default for ReqwestBotTriggerGithubFetcher {
    fn default() -> Self {
        Self {
            base_url: "https://api.github.com".to_string(),
        }
    }
}

fn parse_retry_after_header(
    retry_after: Option<&str>,
    ratelimit_remaining: Option<&str>,
    ratelimit_reset: Option<&str>,
    now_ms: i64,
) -> Option<u64> {
    if let Some(raw) = retry_after.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(secs) = raw.parse::<u64>() {
            return Some(secs.saturating_mul(1_000));
        }
        if let Ok(dt) = chrono::DateTime::parse_from_rfc2822(raw) {
            let diff = dt.timestamp_millis().saturating_sub(now_ms).max(0);
            return Some(u64::try_from(diff).unwrap_or(0));
        }
    }
    if ratelimit_remaining.map(str::trim) == Some("0")
        && let Some(reset_secs) = ratelimit_reset
            .map(str::trim)
            .and_then(|s| s.parse::<i64>().ok())
    {
        let diff = reset_secs
            .saturating_mul(1_000)
            .saturating_sub(now_ms)
            .max(0);
        return Some(u64::try_from(diff).unwrap_or(0));
    }
    None
}

impl BotTriggerGithubFetcher for ReqwestBotTriggerGithubFetcher {
    fn fetch_json(
        &self,
        token: &str,
        path: &str,
        etag: Option<&str>,
        now_ms: i64,
    ) -> GithubFetchFuture {
        let url = format!("{}{}", self.base_url.trim_end_matches('/'), path);
        let token = token.to_string();
        let path_owned = path.to_string();
        let etag_owned = etag.map(ToOwned::to_owned);
        Box::pin(async move {
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
                .build()
                .map_err(|e| BotTriggerGithubError {
                    message: format!("HTTP client error: {e}"),
                    status: 0,
                    retry_after_ms: None,
                })?;
            let mut req = client
                .get(&url)
                .header("Accept", "application/vnd.github+json")
                .header("Authorization", format!("Bearer {token}"))
                .header("X-GitHub-Api-Version", "2022-11-28")
                .header("User-Agent", "Lody-Bot-Connector");
            if let Some(ref et) = etag_owned {
                req = req.header("If-None-Match", et);
            }
            let resp = req.send().await.map_err(|e| BotTriggerGithubError {
                message: format!("GitHub request failed on {path_owned}: {e}"),
                status: 0,
                retry_after_ms: None,
            })?;
            let status = resp.status().as_u16();
            if status == 304 {
                return Ok(GithubFetchOutcome::NotModified);
            }
            if status == 401 {
                return Err(BotTriggerGithubError {
                    message: format!(
                        "GitHub authentication expired or unauthorized on {path_owned}"
                    ),
                    status: 401,
                    retry_after_ms: None,
                });
            }
            if status == 403 || status == 429 {
                let retry_after = resp
                    .headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok());
                let rem = resp
                    .headers()
                    .get("x-ratelimit-remaining")
                    .and_then(|v| v.to_str().ok());
                let reset = resp
                    .headers()
                    .get("x-ratelimit-reset")
                    .and_then(|v| v.to_str().ok());
                let retry_after_ms = parse_retry_after_header(retry_after, rem, reset, now_ms);
                return Err(BotTriggerGithubError {
                    message: format!("GitHub API {status} on {path_owned}"),
                    status,
                    retry_after_ms,
                });
            }
            if !(200..300).contains(&status) {
                return Err(BotTriggerGithubError {
                    message: format!("GitHub API {status} on {path_owned}"),
                    status,
                    retry_after_ms: None,
                });
            }
            let next_etag = resp
                .headers()
                .get("etag")
                .and_then(|v| v.to_str().ok())
                .map(ToOwned::to_owned);
            let data: Value = resp.json().await.map_err(|e| BotTriggerGithubError {
                message: format!("Invalid JSON from GitHub on {path_owned}: {e}"),
                status,
                retry_after_ms: None,
            })?;
            Ok(GithubFetchOutcome::Data {
                data,
                etag: next_etag,
            })
        })
    }
}

fn parse_iso_ms(raw: Option<&str>) -> Option<i64> {
    let s = raw?.trim();
    if s.is_empty() {
        return None;
    }
    chrono::DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

fn format_iso_ms(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
        .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".to_string())
}

fn is_bot_login(login: Option<&str>, user_type: Option<&str>) -> bool {
    let Some(login) = login.filter(|s| !s.is_empty()) else {
        return false;
    };
    if user_type.is_some_and(|t| t.eq_ignore_ascii_case("bot")) {
        return true;
    }
    let lower = login.to_ascii_lowercase();
    lower.ends_with("[bot]") || lower == "dependabot" || lower == "github-actions"
}

fn strip_html_comments(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        if let Some(end_rel) = rest[start + 4..].find("-->") {
            rest = &rest[start + 4 + end_rel + 3..];
        } else {
            rest = "";
            break;
        }
    }
    out.push_str(rest);
    out
}

fn clean_body_text(raw: Option<&str>) -> Option<String> {
    let s = raw?;
    let stripped = strip_html_comments(s).replace("\r\n", "\n");
    let trimmed = stripped.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(1_600).collect())
}

fn extract_label_names(raw: Option<&Value>) -> Vec<String> {
    let Some(arr) = raw.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut names = Vec::new();
    for item in arr {
        if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            names.push(s.to_ascii_lowercase());
        } else if let Some(s) = item
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            names.push(s.to_ascii_lowercase());
        }
    }
    names
}

fn matches_label_filter(item_labels: &[String], required: &[String]) -> bool {
    if required.is_empty() {
        return true;
    }
    let present: HashSet<&str> = item_labels.iter().map(String::as_str).collect();
    required
        .iter()
        .map(|l| l.trim().to_ascii_lowercase())
        .filter(|l| !l.is_empty())
        .any(|l| present.contains(l.as_str()))
}

fn parse_github_config_fields(
    config: &Value,
) -> (Vec<String>, HashSet<String>, Vec<String>, bool, u64) {
    let repos: Vec<String> = config
        .get("repoFullNames")
        .and_then(Value::as_array)
        .map(|arr| {
            let mut seen = HashSet::new();
            let mut out = Vec::new();
            for v in arr {
                if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty())
                    && seen.insert(s.to_ascii_lowercase())
                {
                    out.push(s.to_string());
                }
            }
            out
        })
        .unwrap_or_default();
    let events: HashSet<String> = config
        .get("events")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let labels: Vec<String> = config
        .get("labels")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let exclude_bots = config
        .get("excludeBots")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let poll_interval_sec = config
        .get("pollIntervalSec")
        .and_then(Value::as_u64)
        .unwrap_or(60)
        .clamp(30, 3_600);
    (repos, events, labels, exclude_bots, poll_interval_sec)
}

pub(crate) fn github_poll_interval_ms(config: &Value) -> i64 {
    let (_, _, _, _, sec) = parse_github_config_fields(config);
    i64::try_from(sec.saturating_mul(1_000)).unwrap_or(60_000)
}

pub(crate) fn seed_github_cursor(config: &Value, now_ms: i64) -> GitHubConnectorCursor {
    let (repos, events, _, _, _) = parse_github_config_fields(config);
    let mut repo_stream_since = BTreeMap::new();
    for kind in &events {
        for repo in &repos {
            repo_stream_since.insert(format!("{repo}:{kind}"), now_ms);
        }
    }
    GitHubConnectorCursor {
        seeded_at: now_ms,
        repo_stream_since,
        etags: BTreeMap::new(),
        seen_keys: Vec::new(),
    }
}

pub(crate) struct GitHubPollResult {
    pub events: Vec<NormalizedTriggerEvent>,
    pub next_cursor: GitHubConnectorCursor,
    pub retry_after_ms: Option<u64>,
    pub partial_error: Option<String>,
}

pub(crate) async fn check_github_connector_auth(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    suggested_repos: Vec<String>,
) -> Value {
    let repo_hint = suggested_repos.first().map(String::as_str).unwrap_or("");
    let cred = resolve_github_poll_credential(runtime, workspace_id, repo_hint, false).await;
    let mut out = Map::new();
    match cred {
        None => {
            out.insert("status".to_string(), json!("needs_auth"));
        }
        Some(c) => {
            let (status, source) = match c.source {
                GithubPollCredentialSource::AmbientGh => ("local_cli", "gh"),
                GithubPollCredentialSource::AmbientEnv => ("connected", "env"),
                GithubPollCredentialSource::Managed { .. } => ("connected", "managed"),
            };
            out.insert("status".to_string(), json!(status));
            out.insert("source".to_string(), json!(source));
        }
    }
    out.insert(
        "hints".to_string(),
        json!({ "suggestedRepos": suggested_repos }),
    );
    Value::Object(out)
}

fn percent_encode_iso(iso: &str) -> String {
    iso.replace(':', "%3A")
}

fn extract_trailing_issue_number(url: &str) -> Option<u64> {
    let idx = url.rfind("/issues/")?;
    let tail = &url[idx + "/issues/".len()..];
    (!tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()))
        .then(|| tail.parse::<u64>().ok())
        .flatten()
}

fn record_github_event(
    repo: &str,
    kind: &str,
    ev: NormalizedTriggerEvent,
    seen: &mut HashSet<String>,
    cursor: &mut GitHubConnectorCursor,
    collected: &mut Vec<NormalizedTriggerEvent>,
) {
    if !seen.insert(ev.dedup_key.clone()) {
        return;
    }
    cursor.seen_keys.push(ev.dedup_key.clone());
    let key = format!("{repo}:{kind}");
    let prev_max = cursor
        .repo_stream_since
        .get(&key)
        .copied()
        .unwrap_or(cursor.seeded_at);
    if ev.occurred_at > prev_max {
        cursor.repo_stream_since.insert(key, ev.occurred_at);
    }
    collected.push(ev);
}

pub(crate) async fn poll_github_delta(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    config: &Value,
    prev_cursor: Option<&Value>,
    now_ms: i64,
) -> Result<GitHubPollResult, BotTriggerGithubError> {
    let (repos, wanted_events, labels, exclude_bots, _) = parse_github_config_fields(config);
    let is_multi_repo = repos.len() > 1;

    let mut cursor: GitHubConnectorCursor = prev_cursor
        .and_then(|v| serde_json::from_value::<GitHubConnectorCursor>(v.clone()).ok())
        .unwrap_or_else(|| seed_github_cursor(config, now_ms));
    if cursor.seeded_at == 0 {
        cursor.seeded_at = now_ms;
    }
    for kind in &wanted_events {
        for repo in &repos {
            cursor
                .repo_stream_since
                .entry(format!("{repo}:{kind}"))
                .or_insert(now_ms);
        }
    }

    let mut seen: HashSet<String> = cursor.seen_keys.iter().cloned().collect();
    let mut collected: Vec<NormalizedTriggerEvent> = Vec::new();
    let mut repo_errors: Vec<BotTriggerGithubError> = Vec::new();
    let mut succeeded_repos = 0usize;
    let fetcher = &runtime.bot_trigger_github_fetcher;

    for repo in &repos {
        let Some(cred) = resolve_github_poll_credential(runtime, workspace_id, repo, false).await
        else {
            repo_errors.push(BotTriggerGithubError {
                message: format!(
                    "GitHub credential unavailable for {repo}. Connect GitHub in Settings or run \"gh auth login\"."
                ),
                status: 0,
                retry_after_ms: None,
            });
            continue;
        };

        let repo_prefix = if is_multi_repo {
            format!("{repo} ")
        } else {
            String::new()
        };
        let token = cred.token_str().to_string();

        let mut poll_repo = async || -> Result<(), BotTriggerGithubError> {
            if wanted_events.contains("issue.opened") {
                let since_ms = cursor
                    .repo_stream_since
                    .get(&format!("{repo}:issue.opened"))
                    .copied()
                    .unwrap_or(cursor.seeded_at);
                let path = format!(
                    "/repos/{repo}/issues?state=all&sort=created&direction=desc&per_page=20"
                );
                let etag_key = format!("{repo}:issues");
                let etag = cursor.etags.get(&etag_key).map(String::as_str);
                if let GithubFetchOutcome::Data { data, etag: next } =
                    fetcher.fetch_json(&token, &path, etag, now_ms).await?
                {
                    if let Some(et) = next {
                        cursor.etags.insert(etag_key, et);
                    }
                    if let Some(items) = data.as_array() {
                        for item in items {
                            if item.get("pull_request").is_some_and(|v| !v.is_null()) {
                                continue;
                            }
                            let Some(created_ms) =
                                parse_iso_ms(item.get("created_at").and_then(Value::as_str))
                            else {
                                continue;
                            };
                            if created_ms < since_ms {
                                continue;
                            }
                            let login = item.pointer("/user/login").and_then(Value::as_str);
                            let user_type = item.pointer("/user/type").and_then(Value::as_str);
                            let is_bot = is_bot_login(login, user_type);
                            if exclude_bots && is_bot {
                                continue;
                            }
                            if !matches_label_filter(
                                &extract_label_names(item.get("labels")),
                                &labels,
                            ) {
                                continue;
                            }
                            let number = item.get("number").and_then(Value::as_u64).unwrap_or(0);
                            let title = item
                                .get("title")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned)
                                .unwrap_or_else(|| format!("Issue #{number}"));
                            record_github_event(
                                repo,
                                "issue.opened",
                                NormalizedTriggerEvent {
                                    dedup_key: format!("github:{repo}:issue.opened:{number}"),
                                    event_kind: "issue.opened".to_string(),
                                    occurred_at: created_ms,
                                    actor: login.map(ToOwned::to_owned),
                                    is_bot: Some(is_bot),
                                    title: format!("[{repo_prefix}Issue #{number}] {title}"),
                                    clean_body: clean_body_text(
                                        item.get("body").and_then(Value::as_str),
                                    ),
                                    url: item
                                        .get("html_url")
                                        .and_then(Value::as_str)
                                        .map(ToOwned::to_owned),
                                    external_ref_label: Some(format!("{repo}#{number}")),
                                    subject_key: (number > 0)
                                        .then(|| format!("gh:{repo}#{number}")),
                                },
                                &mut seen,
                                &mut cursor,
                                &mut collected,
                            );
                        }
                    }
                }
            }

            if wanted_events.contains("issue.commented") {
                let since_ms = cursor
                    .repo_stream_since
                    .get(&format!("{repo}:issue.commented"))
                    .copied()
                    .unwrap_or(cursor.seeded_at);
                let since_iso = percent_encode_iso(&format_iso_ms(since_ms));
                let path = format!(
                    "/repos/{repo}/issues/comments?sort=created&direction=desc&since={since_iso}&per_page=20"
                );
                let etag_key = format!("{repo}:comments");
                let etag = cursor.etags.get(&etag_key).map(String::as_str);
                if let GithubFetchOutcome::Data { data, etag: next } =
                    fetcher.fetch_json(&token, &path, etag, now_ms).await?
                {
                    if let Some(et) = next {
                        cursor.etags.insert(etag_key, et);
                    }
                    if let Some(items) = data.as_array() {
                        for item in items {
                            let Some(created_ms) =
                                parse_iso_ms(item.get("created_at").and_then(Value::as_str))
                            else {
                                continue;
                            };
                            if created_ms < since_ms {
                                continue;
                            }
                            let login = item.pointer("/user/login").and_then(Value::as_str);
                            let user_type = item.pointer("/user/type").and_then(Value::as_str);
                            let is_bot = is_bot_login(login, user_type);
                            if exclude_bots && is_bot {
                                continue;
                            }
                            let comment_id = item
                                .get("id")
                                .and_then(|v| {
                                    v.as_u64()
                                        .map(|n| n.to_string())
                                        .or_else(|| v.as_str().map(ToOwned::to_owned))
                                })
                                .unwrap_or_else(|| created_ms.to_string());
                            let issue_url =
                                item.get("issue_url").and_then(Value::as_str).unwrap_or("");
                            let issue_num = extract_trailing_issue_number(issue_url).unwrap_or(0);
                            let num_label = if issue_num > 0 {
                                format!("#{issue_num}")
                            } else {
                                "comment".to_string()
                            };
                            record_github_event(
                                repo,
                                "issue.commented",
                                NormalizedTriggerEvent {
                                    dedup_key: format!(
                                        "github:{repo}:issue.commented:{comment_id}"
                                    ),
                                    event_kind: "issue.commented".to_string(),
                                    occurred_at: created_ms,
                                    actor: login.map(ToOwned::to_owned),
                                    is_bot: Some(is_bot),
                                    title: format!(
                                        "New comment on {repo}{num_label} by @{}",
                                        login.unwrap_or("unknown")
                                    ),
                                    clean_body: clean_body_text(
                                        item.get("body").and_then(Value::as_str),
                                    ),
                                    url: item
                                        .get("html_url")
                                        .and_then(Value::as_str)
                                        .map(ToOwned::to_owned),
                                    external_ref_label: Some(format!("{repo}{num_label}")),
                                    subject_key: (issue_num > 0)
                                        .then(|| format!("gh:{repo}#{issue_num}")),
                                },
                                &mut seen,
                                &mut cursor,
                                &mut collected,
                            );
                        }
                    }
                }
            }

            if wanted_events.contains("pr.opened") || wanted_events.contains("pr.review_requested")
            {
                let path = format!(
                    "/repos/{repo}/pulls?state=open&sort=updated&direction=desc&per_page=20"
                );
                let etag_key = format!("{repo}:pulls");
                let etag = cursor.etags.get(&etag_key).map(String::as_str);
                if let GithubFetchOutcome::Data { data, etag: next } =
                    fetcher.fetch_json(&token, &path, etag, now_ms).await?
                {
                    if let Some(et) = next {
                        cursor.etags.insert(etag_key, et);
                    }
                    let pr_opened_since = cursor
                        .repo_stream_since
                        .get(&format!("{repo}:pr.opened"))
                        .copied()
                        .unwrap_or(cursor.seeded_at);
                    let pr_rev_since = cursor
                        .repo_stream_since
                        .get(&format!("{repo}:pr.review_requested"))
                        .copied()
                        .unwrap_or(cursor.seeded_at);
                    if let Some(items) = data.as_array() {
                        for item in items {
                            let login = item.pointer("/user/login").and_then(Value::as_str);
                            let user_type = item.pointer("/user/type").and_then(Value::as_str);
                            let is_bot = is_bot_login(login, user_type);
                            if exclude_bots && is_bot {
                                continue;
                            }
                            if !matches_label_filter(
                                &extract_label_names(item.get("labels")),
                                &labels,
                            ) {
                                continue;
                            }
                            let number = item.get("number").and_then(Value::as_u64).unwrap_or(0);
                            let title = item
                                .get("title")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned)
                                .unwrap_or_else(|| format!("PR #{number}"));
                            if wanted_events.contains("pr.opened")
                                && let Some(created_ms) =
                                    parse_iso_ms(item.get("created_at").and_then(Value::as_str))
                                && created_ms >= pr_opened_since
                            {
                                record_github_event(
                                    repo,
                                    "pr.opened",
                                    NormalizedTriggerEvent {
                                        dedup_key: format!("github:{repo}:pr.opened:{number}"),
                                        event_kind: "pr.opened".to_string(),
                                        occurred_at: created_ms,
                                        actor: login.map(ToOwned::to_owned),
                                        is_bot: Some(is_bot),
                                        title: format!("[{repo_prefix}PR #{number}] {title}"),
                                        clean_body: clean_body_text(
                                            item.get("body").and_then(Value::as_str),
                                        ),
                                        url: item
                                            .get("html_url")
                                            .and_then(Value::as_str)
                                            .map(ToOwned::to_owned),
                                        external_ref_label: Some(format!("{repo}#{number}")),
                                        subject_key: (number > 0)
                                            .then(|| format!("gh:{repo}#{number}")),
                                    },
                                    &mut seen,
                                    &mut cursor,
                                    &mut collected,
                                );
                            }
                            if wanted_events.contains("pr.review_requested")
                                && let Some(updated_ms) =
                                    parse_iso_ms(item.get("updated_at").and_then(Value::as_str))
                                && updated_ms >= pr_rev_since
                            {
                                let mut reviewers: Vec<String> = item
                                    .get("requested_reviewers")
                                    .and_then(Value::as_array)
                                    .map(|arr| {
                                        arr.iter()
                                            .filter_map(|r| {
                                                r.get("login")
                                                    .and_then(Value::as_str)
                                                    .filter(|s| !s.is_empty())
                                                    .map(ToOwned::to_owned)
                                            })
                                            .collect()
                                    })
                                    .unwrap_or_default();
                                if !reviewers.is_empty() {
                                    reviewers.sort();
                                    let mentions = reviewers
                                        .iter()
                                        .map(|r| format!("@{r}"))
                                        .collect::<Vec<_>>()
                                        .join(", ");
                                    record_github_event(
                                        repo,
                                        "pr.review_requested",
                                        NormalizedTriggerEvent {
                                            dedup_key: format!(
                                                "github:{repo}:pr.review_requested:{number}:{}",
                                                reviewers.join(",")
                                            ),
                                            event_kind: "pr.review_requested".to_string(),
                                            occurred_at: updated_ms,
                                            actor: login.map(ToOwned::to_owned),
                                            is_bot: Some(is_bot),
                                            title: format!(
                                                "[Review requested: {mentions}] {repo_prefix}PR #{number}: {title}"
                                            ),
                                            clean_body: clean_body_text(
                                                item.get("body").and_then(Value::as_str),
                                            ),
                                            url: item
                                                .get("html_url")
                                                .and_then(Value::as_str)
                                                .map(ToOwned::to_owned),
                                            external_ref_label: Some(format!("{repo}#{number}")),
                                            subject_key: (number > 0)
                                                .then(|| format!("gh:{repo}#{number}")),
                                        },
                                        &mut seen,
                                        &mut cursor,
                                        &mut collected,
                                    );
                                }
                            }
                        }
                    }
                }
            }

            if wanted_events.contains("workflow_run.failed") {
                let since_ms = cursor
                    .repo_stream_since
                    .get(&format!("{repo}:workflow_run.failed"))
                    .copied()
                    .unwrap_or(cursor.seeded_at);
                let path = format!("/repos/{repo}/actions/runs?status=failure&per_page=15");
                let etag_key = format!("{repo}:workflows");
                let etag = cursor.etags.get(&etag_key).map(String::as_str);
                if let GithubFetchOutcome::Data { data, etag: next } =
                    fetcher.fetch_json(&token, &path, etag, now_ms).await?
                {
                    if let Some(et) = next {
                        cursor.etags.insert(etag_key, et);
                    }
                    if let Some(runs) = data.get("workflow_runs").and_then(Value::as_array) {
                        for run in runs {
                            let Some(updated_ms) =
                                parse_iso_ms(run.get("updated_at").and_then(Value::as_str))
                            else {
                                continue;
                            };
                            if updated_ms < since_ms {
                                continue;
                            }
                            let login = run.pointer("/actor/login").and_then(Value::as_str);
                            let user_type = run.pointer("/actor/type").and_then(Value::as_str);
                            let is_bot = is_bot_login(login, user_type);
                            if exclude_bots && is_bot {
                                continue;
                            }
                            let run_id = run
                                .get("id")
                                .and_then(Value::as_u64)
                                .map(|n| n.to_string())
                                .unwrap_or_else(|| updated_ms.to_string());
                            let attempt =
                                run.get("run_attempt").and_then(Value::as_u64).unwrap_or(1);
                            let name = run
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("Workflow");
                            let branch =
                                run.get("head_branch").and_then(Value::as_str).unwrap_or("");
                            let linked_pr = run
                                .get("pull_requests")
                                .and_then(Value::as_array)
                                .and_then(|arr| {
                                    arr.iter()
                                        .filter_map(|p| p.get("number").and_then(Value::as_u64))
                                        .find(|n| *n > 0)
                                });
                            let ci_subject = if let Some(pr_num) = linked_pr {
                                format!("gh:{repo}#{pr_num}")
                            } else if !branch.is_empty() {
                                let b: String = branch.chars().take(100).collect();
                                format!("ci:{repo}:{b}")
                            } else {
                                let n: String = name.chars().take(100).collect();
                                format!("ci:{repo}:{n}")
                            };
                            let branch_suffix = if branch.is_empty() {
                                String::new()
                            } else {
                                format!(" ({branch})")
                            };
                            record_github_event(
                                repo,
                                "workflow_run.failed",
                                NormalizedTriggerEvent {
                                    dedup_key: format!(
                                        "github:{repo}:workflow_run.failed:{run_id}:{attempt}"
                                    ),
                                    event_kind: "workflow_run.failed".to_string(),
                                    occurred_at: updated_ms,
                                    actor: login.map(ToOwned::to_owned),
                                    is_bot: Some(is_bot),
                                    title: format!(
                                        "[{repo_prefix}CI Failed] {name}{branch_suffix}"
                                    ),
                                    clean_body: run
                                        .get("display_title")
                                        .and_then(Value::as_str)
                                        .map(|s| s.chars().take(600).collect()),
                                    url: run
                                        .get("html_url")
                                        .and_then(Value::as_str)
                                        .map(ToOwned::to_owned),
                                    external_ref_label: Some(match linked_pr {
                                        Some(n) => format!("{repo}#{n}"),
                                        None => format!("{repo} CI"),
                                    }),
                                    subject_key: Some(ci_subject),
                                },
                                &mut seen,
                                &mut cursor,
                                &mut collected,
                            );
                        }
                    }
                }
            }

            if wanted_events.contains("release.published") {
                let since_ms = cursor
                    .repo_stream_since
                    .get(&format!("{repo}:release.published"))
                    .copied()
                    .unwrap_or(cursor.seeded_at);
                let path = format!("/repos/{repo}/releases?per_page=10");
                let etag_key = format!("{repo}:releases");
                let etag = cursor.etags.get(&etag_key).map(String::as_str);
                if let GithubFetchOutcome::Data { data, etag: next } =
                    fetcher.fetch_json(&token, &path, etag, now_ms).await?
                {
                    if let Some(et) = next {
                        cursor.etags.insert(etag_key, et);
                    }
                    if let Some(rels) = data.as_array() {
                        for rel in rels {
                            if rel.get("draft").and_then(Value::as_bool) == Some(true) {
                                continue;
                            }
                            let Some(published_ms) =
                                parse_iso_ms(rel.get("published_at").and_then(Value::as_str))
                            else {
                                continue;
                            };
                            if published_ms < since_ms {
                                continue;
                            }
                            let tag = rel
                                .get("tag_name")
                                .and_then(Value::as_str)
                                .unwrap_or("release");
                            let rel_name = rel
                                .get("name")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .unwrap_or(tag);
                            let author = rel.pointer("/author/login").and_then(Value::as_str);
                            let tag_bounded: String = tag.chars().take(100).collect();
                            record_github_event(
                                repo,
                                "release.published",
                                NormalizedTriggerEvent {
                                    dedup_key: format!("github:{repo}:release.published:{tag}"),
                                    event_kind: "release.published".to_string(),
                                    occurred_at: published_ms,
                                    actor: author.map(ToOwned::to_owned),
                                    is_bot: None,
                                    title: format!("[{repo_prefix}Release {tag}] {rel_name}"),
                                    clean_body: clean_body_text(
                                        rel.get("body").and_then(Value::as_str),
                                    ),
                                    url: rel
                                        .get("html_url")
                                        .and_then(Value::as_str)
                                        .map(ToOwned::to_owned),
                                    external_ref_label: Some(format!("{repo}@{tag}")),
                                    subject_key: Some(format!("release:{repo}:{tag_bounded}")),
                                },
                                &mut seen,
                                &mut cursor,
                                &mut collected,
                            );
                        }
                    }
                }
            }

            Ok(())
        };

        match poll_repo().await {
            Ok(()) => succeeded_repos += 1,
            Err(err) => {
                if err.status == 401 {
                    invalidate_github_poll_credential(runtime, workspace_id, repo, &cred);
                }
                repo_errors.push(err);
            }
        }
    }

    let max_retry_after = repo_errors.iter().filter_map(|e| e.retry_after_ms).max();
    if succeeded_repos == 0 && !repo_errors.is_empty() {
        let mut first = repo_errors[0].clone();
        if let Some(ra) = max_retry_after {
            first.retry_after_ms = Some(ra);
        }
        return Err(first);
    }

    let max_seen = MAX_MULTI_REPO_SEEN_KEYS.min(MAX_SEEN_KEYS.max(repos.len() * 120));
    if cursor.seen_keys.len() > max_seen {
        let keep_from = cursor.seen_keys.len() - max_seen;
        cursor.seen_keys = cursor.seen_keys.split_off(keep_from);
    }

    collected.sort_by_key(|e| e.occurred_at);
    let partial_error = if repo_errors.is_empty() {
        None
    } else {
        let joined = repo_errors
            .iter()
            .map(|e| e.message.as_str())
            .collect::<Vec<_>>()
            .join("; ");
        Some(joined.chars().take(500).collect())
    };

    Ok(GitHubPollResult {
        events: collected,
        next_cursor: cursor,
        retry_after_ms: max_retry_after,
        partial_error,
    })
}
