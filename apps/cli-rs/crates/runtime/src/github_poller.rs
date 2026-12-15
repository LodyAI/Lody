#![forbid(unsafe_code)]

use lody_ports::{
    ClockPort, GithubPollError, GithubPollerClientPort, GithubPullRequestSnapshot,
    GithubWorkflowRunItem, GithubWorkflowRunsSnapshot, VirtualClock,
};
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;

const DEFAULT_GITHUB_API_BASE: &str = "https://api.github.com";

pub struct HttpGithubPollerClient {
    api_base: String,
    proxy_url: Option<String>,
    timeout: Duration,
    clock: Arc<dyn ClockPort>,
}

impl Default for HttpGithubPollerClient {
    fn default() -> Self {
        Self::new(DEFAULT_GITHUB_API_BASE)
    }
}

impl HttpGithubPollerClient {
    pub fn new(api_base: impl Into<String>) -> Self {
        Self {
            api_base: api_base.into().trim_end_matches('/').to_string(),
            proxy_url: None,
            timeout: Duration::from_secs(15),
            clock: Arc::new(VirtualClock::default()),
        }
    }

    pub fn with_proxy_url(mut self, proxy_url: Option<String>) -> Self {
        self.proxy_url = proxy_url;
        self
    }

    pub fn with_clock(mut self, clock: Arc<dyn ClockPort>) -> Self {
        self.clock = clock;
        self
    }

    fn build_client(&self) -> Result<reqwest::Client, GithubPollError> {
        let mut builder = reqwest::Client::builder()
            .timeout(self.timeout)
            .user_agent("lody-cli-rs");
        if let Some(proxy_raw) = &self.proxy_url
            && let Ok(proxy) = reqwest::Proxy::all(proxy_raw)
        {
            builder = builder.proxy(proxy);
        }
        builder.build().map_err(|e| GithubPollError {
            kind: "network".to_string(),
            retry_after_ms: None,
            message: e.to_string(),
        })
    }

    fn execute_json_get(&self, url: &str, token: Option<&str>) -> Result<Value, GithubPollError> {
        let client = self.build_client()?;
        let url_owned = url.to_string();
        let token_owned = token.map(ToOwned::to_owned);
        let clock = Arc::clone(&self.clock);
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| GithubPollError {
                kind: "internal".to_string(),
                retry_after_ms: None,
                message: e.to_string(),
            })?;
        rt.block_on(async move {
            let mut req = client
                .get(&url_owned)
                .header("Accept", "application/vnd.github+json")
                .header("X-GitHub-Api-Version", "2022-11-28");
            if let Some(tok) = token_owned.filter(|t| !t.trim().is_empty()) {
                req = req.bearer_auth(tok);
            }
            let resp = req.send().await.map_err(|e| GithubPollError {
                kind: "network".to_string(),
                retry_after_ms: None,
                message: e.to_string(),
            })?;
            let status = resp.status();
            let now_ms = clock.now_epoch_ms().as_i64();
            let retry_after_ms = parse_retry_after_ms(resp.headers(), now_ms);
            let has_retry_after_header = resp.headers().contains_key("retry-after");
            if status.as_u16() == 429
                || (status.as_u16() == 403
                    && (resp
                        .headers()
                        .get("x-ratelimit-remaining")
                        .and_then(|v| v.to_str().ok())
                        == Some("0")
                        || has_retry_after_header))
            {
                return Err(GithubPollError {
                    kind: "rate_limited".to_string(),
                    retry_after_ms: retry_after_ms.or(Some(now_ms.saturating_add(60_000))),
                    message: format!("GitHub API rate limited ({status})"),
                });
            }
            if status.as_u16() == 401 || status.as_u16() == 403 {
                return Err(GithubPollError {
                    kind: "auth".to_string(),
                    retry_after_ms: None,
                    message: format!("GitHub API unauthorized ({status})"),
                });
            }
            if status.as_u16() == 404 || status.as_u16() == 410 {
                return Err(GithubPollError {
                    kind: "not_found".to_string(),
                    retry_after_ms: None,
                    message: format!("GitHub API HTTP {status}"),
                });
            }
            if !status.is_success() {
                return Err(GithubPollError {
                    kind: "http".to_string(),
                    retry_after_ms,
                    message: format!("GitHub API HTTP {status}"),
                });
            }
            resp.json::<Value>().await.map_err(|e| GithubPollError {
                kind: "decode".to_string(),
                retry_after_ms: None,
                message: e.to_string(),
            })
        })
    }
}

fn parse_retry_after_ms(headers: &reqwest::header::HeaderMap, now_ms: i64) -> Option<i64> {
    if let Some(secs) = headers
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<i64>().ok())
        .filter(|s| *s > 0)
    {
        return Some(now_ms.saturating_add(secs.saturating_mul(1_000)));
    }
    if let Some(reset_secs) = headers
        .get("x-ratelimit-reset")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<i64>().ok())
        .filter(|s| *s > 0)
    {
        return Some(reset_secs.saturating_mul(1_000));
    }
    None
}

fn parse_rfc3339_ms(raw: Option<&str>) -> Option<i64> {
    raw.and_then(|s| chrono::DateTime::parse_from_rfc3339(s.trim()).ok())
        .map(|dt| dt.timestamp_millis())
}

impl GithubPollerClientPort for HttpGithubPollerClient {
    fn fetch_pull_request(
        &self,
        repository: &str,
        pr_number: u64,
        token: Option<&str>,
    ) -> Result<GithubPullRequestSnapshot, GithubPollError> {
        let url = format!("{}/repos/{repository}/pulls/{pr_number}", self.api_base);
        let body = self.execute_json_get(&url, token)?;
        let state = body
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or("open")
            .to_string();
        let draft = body.get("draft").and_then(Value::as_bool).unwrap_or(false);
        let merged = body
            .get("merged")
            .and_then(Value::as_bool)
            .unwrap_or_else(|| body.get("merged_at").is_some_and(|v| !v.is_null()));
        let head_sha = body
            .pointer("/head/sha")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let branch = body
            .pointer("/head/ref")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let head_repository = body
            .pointer("/head/repo/full_name")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let updated_at_ms = parse_rfc3339_ms(body.get("updated_at").and_then(Value::as_str))
            .or_else(|| parse_rfc3339_ms(body.get("merged_at").and_then(Value::as_str)))
            .unwrap_or(0);
        let html_url = body
            .get("html_url")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("https://github.com/{repository}/pull/{pr_number}"));
        Ok(GithubPullRequestSnapshot {
            url: html_url,
            repository: repository.to_string(),
            pr_number,
            state,
            draft,
            merged,
            head_sha,
            branch,
            head_repository,
            updated_at_ms,
        })
    }

    fn fetch_workflow_runs(
        &self,
        repository: &str,
        head_sha: &str,
        token: Option<&str>,
    ) -> Result<GithubWorkflowRunsSnapshot, GithubPollError> {
        let url = format!(
            "{}/repos/{repository}/actions/runs?head_sha={head_sha}&per_page=100",
            self.api_base
        );
        let body = self.execute_json_get(&url, token)?;
        let total_count = body.get("total_count").and_then(Value::as_u64).unwrap_or(0);
        let raw_runs = body
            .get("workflow_runs")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut runs = Vec::with_capacity(raw_runs.len());
        for item in &raw_runs {
            if let Some(item_repo) = item
                .pointer("/repository/full_name")
                .and_then(Value::as_str)
                && !item_repo.eq_ignore_ascii_case(repository)
            {
                return Err(GithubPollError {
                    kind: "decode".to_string(),
                    retry_after_ms: None,
                    message: "workflow run repository mismatch".to_string(),
                });
            }
            let id = item.get("id").and_then(Value::as_u64).unwrap_or(0);
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("workflow")
                .to_string();
            let status = item
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("queued")
                .to_string();
            let conclusion = item
                .get("conclusion")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let html_url = item
                .get("html_url")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let run_attempt = item.get("run_attempt").and_then(Value::as_u64);
            let updated_at_ms = parse_rfc3339_ms(item.get("updated_at").and_then(Value::as_str));
            let head_repository = item
                .pointer("/head_repository/full_name")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let branch = item
                .get("head_branch")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let pr_numbers = item
                .get("pull_requests")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|p| p.get("number").and_then(Value::as_u64))
                        .collect()
                })
                .unwrap_or_default();
            runs.push(GithubWorkflowRunItem {
                id,
                name,
                status,
                conclusion,
                head_sha: head_sha.to_string(),
                html_url,
                run_attempt,
                updated_at_ms,
                head_repository,
                branch,
                pr_numbers,
            });
        }
        runs.sort_by_key(|r| (r.id, r.run_attempt.unwrap_or(0)));
        let gap = (total_count > runs.len() as u64)
            .then(|| format!("truncated:{}/{}", runs.len(), total_count));
        let now_ms = self.clock.now_epoch_ms().as_i64();
        let runs_json = serde_json::to_string(&runs).unwrap_or_default();
        let revision =
            lody_kernel::automation_identity(&[head_sha, gap.as_deref().unwrap_or(""), &runs_json]);
        Ok(GithubWorkflowRunsSnapshot {
            repository: repository.to_string(),
            head_sha: head_sha.to_string(),
            revision,
            gap,
            runs,
            observed_at_ms: now_ms,
        })
    }
}
