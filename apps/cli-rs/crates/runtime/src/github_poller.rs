#![forbid(unsafe_code)]

use lody_ports::{
    ClockPort, GithubMergeQueueFailure, GithubPollError, GithubPollerClientPort,
    GithubPullRequestSnapshot, GithubWorkflowRunItem, GithubWorkflowRunsSnapshot, VirtualClock,
};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

const DEFAULT_GITHUB_API_BASE: &str = "https://api.github.com";

const PR_GRAPHQL_FIELDS: &str = r#"number
      url
      state
      isDraft
      updatedAt
      headRefName
      headRefOid
      headRepository { nameWithOwner }
      mergeable
      mergeStateStatus
      isMergeQueueEnabled
      isInMergeQueue
      mergeQueueEntry {
        id
        state
        headCommit {
          oid
          statusCheckRollup {
            state
          }
        }
      }
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              state
            }
          }
        }
      }
      timelineItems(
        last: 1
        itemTypes: [
          PULL_REQUEST_COMMIT
          HEAD_REF_FORCE_PUSHED_EVENT
          ADDED_TO_MERGE_QUEUE_EVENT
          REMOVED_FROM_MERGE_QUEUE_EVENT
        ]
      ) {
        nodes {
          __typename
          ... on RemovedFromMergeQueueEvent {
            reason
            beforeCommit {
              oid
              statusCheckRollup {
                state
              }
            }
          }
        }
      }"#;

pub struct HttpGithubPollerClient {
    api_base: String,
    proxy_url: Option<String>,
    ca_bundle_path: Option<PathBuf>,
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
            ca_bundle_path: None,
            timeout: Duration::from_secs(15),
            clock: Arc::new(VirtualClock::default()),
        }
    }

    pub fn with_proxy_url(mut self, proxy_url: Option<String>) -> Self {
        self.proxy_url = proxy_url;
        self
    }

    pub fn with_ca_bundle(mut self, ca_bundle_path: Option<PathBuf>) -> Self {
        self.ca_bundle_path = ca_bundle_path;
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
        if let Some(ca_path) = &self.ca_bundle_path {
            let pem = std::fs::read(ca_path).map_err(|e| GithubPollError {
                kind: "network".to_string(),
                retry_after_ms: None,
                message: format!("failed to read custom CA bundle: {e}"),
            })?;
            let certs =
                reqwest::Certificate::from_pem_bundle(&pem).map_err(|e| GithubPollError {
                    kind: "network".to_string(),
                    retry_after_ms: None,
                    message: format!("failed to parse custom CA bundle: {e}"),
                })?;
            for cert in certs {
                builder = builder.add_root_certificate(cert);
            }
        }
        builder.build().map_err(|e| GithubPollError {
            kind: "network".to_string(),
            retry_after_ms: None,
            message: e.to_string(),
        })
    }

    fn execute_json_request(
        &self,
        method: reqwest::Method,
        url: &str,
        body: Option<&Value>,
        token: Option<&str>,
    ) -> Result<Value, GithubPollError> {
        let client = self.build_client()?;
        let url_owned = url.to_string();
        let body_owned = body.cloned();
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
                .request(method, &url_owned)
                .header("Accept", "application/vnd.github+json")
                .header("X-GitHub-Api-Version", "2022-11-28");
            if let Some(tok) = token_owned.filter(|t| !t.trim().is_empty()) {
                req = req.bearer_auth(tok);
            }
            if let Some(payload) = body_owned {
                req = req.json(&payload);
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
            if status.as_u16() == 401 {
                return Err(GithubPollError {
                    kind: "token_invalid".to_string(),
                    retry_after_ms: None,
                    message: format!("GitHub API unauthorized ({status})"),
                });
            }
            if status.as_u16() == 403 {
                return Err(GithubPollError {
                    kind: "auth".to_string(),
                    retry_after_ms: None,
                    message: format!("GitHub API forbidden ({status})"),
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

    fn execute_json_get(&self, url: &str, token: Option<&str>) -> Result<Value, GithubPollError> {
        self.execute_json_request(reqwest::Method::GET, url, None, token)
    }

    fn fetch_pull_request_graphql(
        &self,
        repository: &str,
        pr_number: u64,
        token: &str,
    ) -> Result<GithubPullRequestSnapshot, GithubPollError> {
        let Some((owner, name)) = repository.split_once('/') else {
            return Err(GithubPollError {
                kind: "decode".to_string(),
                retry_after_ms: None,
                message: format!("invalid repository name: {repository}"),
            });
        };
        let query = format!(
            "query PrPollSingle($owner: String!, $name: String!, $number: Int!) {{\n\
               repository(owner: $owner, name: $name) {{\n\
                 pullRequest(number: $number) {{\n\
                   {PR_GRAPHQL_FIELDS}\n\
                 }}\n\
               }}\n\
             }}"
        );
        let payload = json!({
            "query": query,
            "variables": {
                "owner": owner,
                "name": name,
                "number": pr_number,
            }
        });
        let url = format!("{}/graphql", self.api_base);
        let body =
            self.execute_json_request(reqwest::Method::POST, &url, Some(&payload), Some(token))?;
        check_graphql_errors(&body)?;
        let Some(node) = body.pointer("/data/repository/pullRequest") else {
            return Err(GithubPollError {
                kind: "not_found".to_string(),
                retry_after_ms: None,
                message: format!("PR {repository}#{pr_number} not found in GraphQL response"),
            });
        };
        if node.is_null() {
            return Err(GithubPollError {
                kind: "not_found".to_string(),
                retry_after_ms: None,
                message: format!("PR {repository}#{pr_number} not found"),
            });
        }
        parse_graphql_pull_request_node(repository, pr_number, node)
    }

    fn discover_pull_requests_graphql(
        &self,
        repository: &str,
        branches: &[String],
        token: &str,
    ) -> Result<std::collections::HashMap<String, Vec<GithubPullRequestSnapshot>>, GithubPollError>
    {
        let Some((owner, name)) = repository.split_once('/') else {
            return Err(GithubPollError {
                kind: "decode".to_string(),
                retry_after_ms: None,
                message: format!("invalid repository name: {repository}"),
            });
        };
        let mut var_defs = vec!["$owner: String!".to_owned(), "$name: String!".to_owned()];
        let mut variables = serde_json::Map::new();
        variables.insert("owner".to_owned(), json!(owner));
        variables.insert("name".to_owned(), json!(name));
        let mut selections = Vec::with_capacity(branches.len() * 2);
        for (idx, branch) in branches.iter().enumerate() {
            let var_name = format!("b{idx}");
            var_defs.push(format!("${var_name}: String!"));
            variables.insert(var_name.clone(), json!(branch));
            selections.push(format!(
                "d{idx}o: pullRequests(first: 1, states: [OPEN], headRefName: ${var_name}, orderBy: {{field: UPDATED_AT, direction: DESC}}) {{ nodes {{ {PR_GRAPHQL_FIELDS} }} }}"
            ));
            selections.push(format!(
                "d{idx}t: pullRequests(first: 1, states: [MERGED, CLOSED], headRefName: ${var_name}, orderBy: {{field: UPDATED_AT, direction: DESC}}) {{ nodes {{ {PR_GRAPHQL_FIELDS} }} }}"
            ));
        }
        let query = format!(
            "query PrDiscoverBranches({}) {{\n\
               repository(owner: $owner, name: $name) {{\n\
                 {}\n\
               }}\n\
             }}",
            var_defs.join(", "),
            selections.join("\n                 ")
        );
        let payload = json!({
            "query": query,
            "variables": Value::Object(variables),
        });
        let url = format!("{}/graphql", self.api_base);
        let body =
            self.execute_json_request(reqwest::Method::POST, &url, Some(&payload), Some(token))?;
        check_graphql_errors(&body)?;
        let Some(repo_node) = body.pointer("/data/repository").filter(|v| !v.is_null()) else {
            return Err(GithubPollError {
                kind: "not_found".to_string(),
                retry_after_ms: None,
                message: format!("repository {repository} not found in GraphQL response"),
            });
        };
        let mut results = std::collections::HashMap::with_capacity(branches.len());
        for (idx, branch) in branches.iter().enumerate() {
            let mut out = Vec::new();
            let mut seen = std::collections::HashSet::new();
            for alias in [format!("d{idx}o"), format!("d{idx}t")] {
                let Some(nodes) = repo_node
                    .get(&alias)
                    .and_then(|v| v.get("nodes"))
                    .and_then(Value::as_array)
                else {
                    continue;
                };
                for node in nodes {
                    let Some(pr_num) = node
                        .get("number")
                        .and_then(Value::as_u64)
                        .filter(|n| *n > 0)
                    else {
                        continue;
                    };
                    if let Ok(snap) = parse_graphql_pull_request_node(repository, pr_num, node)
                        && snap.branch.as_deref() == Some(branch.as_str())
                        && snap
                            .head_repository
                            .as_deref()
                            .is_none_or(|hr| hr.eq_ignore_ascii_case(repository))
                        && seen.insert(snap.pr_number)
                    {
                        out.push(snap);
                    }
                }
            }
            results.insert(branch.clone(), out);
        }
        Ok(results)
    }

    fn discover_pull_requests_rest(
        &self,
        repository: &str,
        branch: &str,
        token: Option<&str>,
    ) -> Result<Vec<GithubPullRequestSnapshot>, GithubPollError> {
        let Some((owner, _)) = repository.split_once('/') else {
            return Err(GithubPollError {
                kind: "decode".to_string(),
                retry_after_ms: None,
                message: format!("invalid repository name: {repository}"),
            });
        };
        let head = encode_uri_component(&format!("{owner}:{branch}"));
        let url = format!(
            "{}/repos/{repository}/pulls?state=all&head={head}&sort=updated&direction=desc&per_page=10",
            self.api_base
        );
        let body = self.execute_json_get(&url, token)?;
        let Some(items) = body.as_array() else {
            return Err(GithubPollError {
                kind: "decode".to_string(),
                retry_after_ms: None,
                message: "GitHub REST pulls response was not an array".to_string(),
            });
        };
        let mut newest_open: Option<GithubPullRequestSnapshot> = None;
        let mut newest_terminal: Option<GithubPullRequestSnapshot> = None;
        for item in items {
            let Some(pr_num) = item
                .get("number")
                .and_then(Value::as_u64)
                .filter(|n| *n > 0)
            else {
                continue;
            };
            let snap = parse_rest_pull_request_item(repository, pr_num, item);
            if snap.branch.as_deref() != Some(branch) {
                continue;
            }
            if snap
                .head_repository
                .as_deref()
                .is_some_and(|hr| !hr.eq_ignore_ascii_case(repository))
            {
                continue;
            }
            let is_terminal = snap.merged || snap.state != "open";
            let slot = if is_terminal {
                &mut newest_terminal
            } else {
                &mut newest_open
            };
            if slot.as_ref().is_none_or(|cur| {
                (snap.updated_at_ms, snap.pr_number) > (cur.updated_at_ms, cur.pr_number)
            }) {
                *slot = Some(snap);
            }
        }
        let mut out = Vec::new();
        if let Some(open) = newest_open {
            out.push(open);
        }
        if let Some(term) = newest_terminal
            && out.iter().all(|s| s.pr_number != term.pr_number)
        {
            out.push(term);
        }
        Ok(out)
    }

    fn fetch_pull_request_rest(
        &self,
        repository: &str,
        pr_number: u64,
        token: Option<&str>,
    ) -> Result<GithubPullRequestSnapshot, GithubPollError> {
        let url = format!("{}/repos/{repository}/pulls/{pr_number}", self.api_base);
        let body = self.execute_json_get(&url, token)?;
        Ok(parse_rest_pull_request_item(repository, pr_number, &body))
    }
}

fn encode_uri_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() * 2);
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn check_graphql_errors(body: &Value) -> Result<(), GithubPollError> {
    if let Some(errors) = body.get("errors").and_then(Value::as_array) {
        for err in errors {
            let err_type = err.get("type").and_then(Value::as_str).unwrap_or("");
            let msg = err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("GraphQL error")
                .to_string();
            match err_type {
                "RATE_LIMITED" => {
                    return Err(GithubPollError {
                        kind: "rate_limited".to_string(),
                        retry_after_ms: None,
                        message: msg,
                    });
                }
                "BAD_CREDENTIALS" | "UNAUTHENTICATED" => {
                    return Err(GithubPollError {
                        kind: "token_invalid".to_string(),
                        retry_after_ms: None,
                        message: msg,
                    });
                }
                "FORBIDDEN" => {
                    return Err(GithubPollError {
                        kind: "auth".to_string(),
                        retry_after_ms: None,
                        message: msg,
                    });
                }
                "NOT_FOUND" => {
                    return Err(GithubPollError {
                        kind: "not_found".to_string(),
                        retry_after_ms: None,
                        message: msg,
                    });
                }
                _ => {}
            }
        }
    }
    Ok(())
}

fn parse_rest_pull_request_item(
    repository: &str,
    pr_number: u64,
    body: &Value,
) -> GithubPullRequestSnapshot {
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
    let merge_state = match body.get("mergeable_state").and_then(Value::as_str) {
        Some("clean") => Some("c".to_string()),
        Some("blocked") => Some("b".to_string()),
        Some("dirty") => Some("d".to_string()),
        Some("behind") => Some("h".to_string()),
        Some("unstable") => Some("u".to_string()),
        _ => {
            if body.get("mergeable").and_then(Value::as_bool) == Some(false) {
                Some("d".to_string())
            } else {
                None
            }
        }
    };
    GithubPullRequestSnapshot {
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
        ci_state: None,
        ci_state_unknown: true,
        head_ci_state: None,
        merge_state,
        merge_queue_enabled: false,
        queued_for_merge: false,
        merge_queue_failure: None,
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

fn map_status_check_rollup_state(state: Option<&str>) -> Option<&'static str> {
    match state {
        Some("SUCCESS") => Some("s"),
        Some("FAILURE") => Some("f"),
        Some("PENDING") => Some("p"),
        Some("ERROR") => Some("e"),
        Some("EXPECTED") => Some("x"),
        _ => None,
    }
}

fn map_merge_state(
    merge_state_status: Option<&str>,
    mergeable: Option<&str>,
) -> Option<&'static str> {
    match merge_state_status {
        Some("CLEAN") => Some("c"),
        Some("BLOCKED") => Some("b"),
        Some("DIRTY") => Some("d"),
        Some("BEHIND") => Some("h"),
        Some("UNSTABLE" | "HAS_HOOKS") => Some("u"),
        Some("DRAFT") => None,
        _ => (mergeable == Some("CONFLICTING")).then_some("d"),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MergeQueueRemovalClass {
    FailedChecks,
    Conflicts,
}

fn classify_merge_queue_removal(
    reason: Option<&str>,
    before_commit_rollup: Option<&str>,
    base_merge_state: Option<&str>,
) -> Option<MergeQueueRemovalClass> {
    let normalized = reason.unwrap_or("").trim().to_ascii_lowercase();
    if matches!(
        normalized.as_str(),
        "merged"
            | "already_merged"
            | "manual"
            | "dequeued"
            | "removed_by_user"
            | "closed"
            | "converted_to_draft"
            | "head_ref_updated"
            | "head_ref_deleted"
            | "base_ref_changed"
            | "reviews_changed"
            | "review_required"
            | "missing_approvals"
            | "branch_protection"
            | "stack_out_of_order"
            | "stack_invalidated"
    ) {
        return None;
    }
    if normalized == "invalid_merge_commit" || normalized.contains("conflict") {
        return Some(MergeQueueRemovalClass::Conflicts);
    }
    if normalized == "unmergeable" {
        return (!matches!(base_merge_state, Some("b" | "h")))
            .then_some(MergeQueueRemovalClass::FailedChecks);
    }
    if normalized == "ci_failed"
        || normalized.contains("ci_fail")
        || normalized.contains("ci_error")
        || normalized.contains("failed_check")
        || normalized.contains("check_fail")
        || normalized.contains("checks_fail")
        || normalized.contains("required_status_checks")
        || normalized.contains("build_fail")
        || normalized == "timeout"
        || normalized.contains("timed_out")
        || normalized.contains("timeout")
        || normalized == "failed_to_merge"
        || normalized == "merge_failed"
        || matches!(before_commit_rollup, Some("f" | "e"))
    {
        return Some(MergeQueueRemovalClass::FailedChecks);
    }
    None
}

pub(crate) fn parse_graphql_pull_request_node(
    repository: &str,
    pr_number: u64,
    node: &Value,
) -> Result<GithubPullRequestSnapshot, GithubPollError> {
    let raw_state = node.get("state").and_then(Value::as_str).unwrap_or("OPEN");
    let draft = node
        .get("isDraft")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let merged = raw_state == "MERGED";
    let state = match raw_state {
        "MERGED" | "CLOSED" => "closed".to_string(),
        _ => "open".to_string(),
    };
    let is_open = raw_state == "OPEN" && !draft;
    let url = node
        .get("url")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| format!("https://github.com/{repository}/pull/{pr_number}"));
    let head_sha = node
        .get("headRefOid")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let branch = node
        .get("headRefName")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let head_repository = node
        .pointer("/headRepository/nameWithOwner")
        .and_then(Value::as_str)
        .map(|s| s.to_ascii_lowercase());
    let updated_at_ms =
        parse_rfc3339_ms(node.get("updatedAt").and_then(Value::as_str)).unwrap_or(0);

    let rollup_state = node
        .pointer("/commits/nodes/0/commit/statusCheckRollup/state")
        .and_then(Value::as_str);
    let base_ci_state = map_status_check_rollup_state(rollup_state).map(ToOwned::to_owned);
    let mut ci_state = base_ci_state.clone();
    let mut merge_state = map_merge_state(
        node.get("mergeStateStatus").and_then(Value::as_str),
        node.get("mergeable").and_then(Value::as_str),
    )
    .map(ToOwned::to_owned);
    let merge_queue_enabled = node
        .get("isMergeQueueEnabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut queued_for_merge = false;
    let mut merge_queue_failure = None;

    if is_open {
        let mq_entry = node.get("mergeQueueEntry").filter(|v| !v.is_null());
        let in_queue = node
            .get("isInMergeQueue")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || mq_entry.is_some();
        if in_queue {
            // Conflicts take precedence over queued state so auto-delivery resolves them.
            if merge_state.as_deref() != Some("d") {
                queued_for_merge = true;
                let mq_state = mq_entry
                    .and_then(|e| e.get("state"))
                    .and_then(Value::as_str);
                let mq_rollup = map_status_check_rollup_state(
                    mq_entry
                        .and_then(|e| e.pointer("/headCommit/statusCheckRollup/state"))
                        .and_then(Value::as_str),
                );
                let mq_head_oid = mq_entry
                    .and_then(|e| e.pointer("/headCommit/oid"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned);
                if matches!(mq_rollup, Some("f" | "e")) || mq_state == Some("UNMERGEABLE") {
                    ci_state = Some(if mq_rollup == Some("e") { "e" } else { "f" }.to_string());
                    merge_queue_failure = Some(GithubMergeQueueFailure {
                        commit_sha: mq_head_oid,
                        reason: None,
                    });
                }
            }
        } else if let Some(latest_event) = node
            .pointer("/timelineItems/nodes")
            .and_then(Value::as_array)
            .and_then(|nodes| nodes.last())
            && latest_event.get("__typename").and_then(Value::as_str)
                == Some("RemovedFromMergeQueueEvent")
        {
            let before_rollup = map_status_check_rollup_state(
                latest_event
                    .pointer("/beforeCommit/statusCheckRollup/state")
                    .and_then(Value::as_str),
            );
            let reason = latest_event.get("reason").and_then(Value::as_str);
            let normalized_reason = reason.unwrap_or("").trim().to_ascii_lowercase();
            match classify_merge_queue_removal(reason, before_rollup, merge_state.as_deref()) {
                Some(MergeQueueRemovalClass::Conflicts) => {
                    merge_state = Some("d".to_string());
                }
                Some(MergeQueueRemovalClass::FailedChecks) => {
                    ci_state = Some(if before_rollup == Some("e") { "e" } else { "f" }.to_string());
                    let mq_reason = (!normalized_reason.is_empty()
                        && normalized_reason != "failed_checks"
                        && normalized_reason != "ci_failed")
                        .then_some(normalized_reason);
                    merge_queue_failure = Some(GithubMergeQueueFailure {
                        commit_sha: latest_event
                            .pointer("/beforeCommit/oid")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(ToOwned::to_owned),
                        reason: mq_reason,
                    });
                }
                None => {}
            }
        }
    }

    let head_ci_state = merge_queue_failure
        .is_some()
        .then_some(base_ci_state)
        .flatten();
    Ok(GithubPullRequestSnapshot {
        url,
        repository: repository.to_string(),
        pr_number: node
            .get("number")
            .and_then(Value::as_u64)
            .unwrap_or(pr_number),
        state,
        draft,
        merged,
        head_sha,
        branch,
        head_repository,
        updated_at_ms,
        ci_state,
        ci_state_unknown: false,
        head_ci_state,
        merge_state,
        merge_queue_enabled,
        queued_for_merge,
        merge_queue_failure,
    })
}

impl GithubPollerClientPort for HttpGithubPollerClient {
    fn fetch_pull_request(
        &self,
        repository: &str,
        pr_number: u64,
        token: Option<&str>,
    ) -> Result<GithubPullRequestSnapshot, GithubPollError> {
        if let Some(tok) = token.filter(|t| !t.trim().is_empty()) {
            match self.fetch_pull_request_graphql(repository, pr_number, tok) {
                Ok(snap) => return Ok(snap),
                Err(err) if matches!(err.kind.as_str(), "not_found" | "http") => {
                    // Fall back to REST when talking to mock servers or endpoints without GraphQL.
                }
                Err(err) => return Err(err),
            }
        }
        self.fetch_pull_request_rest(repository, pr_number, token)
    }

    fn discover_pull_requests_by_branch(
        &self,
        repository: &str,
        branch: &str,
        token: Option<&str>,
    ) -> Result<Vec<GithubPullRequestSnapshot>, GithubPollError> {
        let trimmed = branch.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }
        let mut map =
            self.discover_pull_requests_by_branches(repository, &[trimmed.to_owned()], token)?;
        Ok(map.remove(trimmed).unwrap_or_default())
    }

    fn discover_pull_requests_by_branches(
        &self,
        repository: &str,
        branches: &[String],
        token: Option<&str>,
    ) -> Result<std::collections::HashMap<String, Vec<GithubPullRequestSnapshot>>, GithubPollError>
    {
        let mut clean: Vec<String> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for b in branches {
            let t = b.trim();
            if !t.is_empty() && seen.insert(t.to_owned()) {
                clean.push(t.to_owned());
            }
        }
        if clean.is_empty() {
            return Ok(std::collections::HashMap::new());
        }
        if let Some(tok) = token.filter(|t| !t.trim().is_empty()) {
            match self.discover_pull_requests_graphql(repository, &clean, tok) {
                Ok(map) => return Ok(map),
                Err(err) if matches!(err.kind.as_str(), "not_found" | "http") => {
                    // Fall back to REST when talking to mock servers or endpoints without GraphQL.
                }
                Err(err) => return Err(err),
            }
        }
        let mut out = std::collections::HashMap::with_capacity(clean.len());
        for branch in clean {
            out.insert(
                branch.clone(),
                self.discover_pull_requests_rest(repository, &branch, token)?,
            );
        }
        Ok(out)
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

#[cfg(test)]
mod tests {
    use super::*;

    fn base_pr_node() -> Value {
        json!({
            "number": 42,
            "url": "https://github.com/owner/repo/pull/42",
            "state": "OPEN",
            "isDraft": false,
            "updatedAt": "2026-12-19T17:10:22Z",
            "headRefName": "feat/x",
            "headRefOid": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "headRepository": { "nameWithOwner": "owner/repo" },
            "mergeable": "MERGEABLE",
            "mergeStateStatus": "CLEAN",
            "isInMergeQueue": false,
            "mergeQueueEntry": null,
            "commits": { "nodes": [{ "commit": { "statusCheckRollup": { "state": "SUCCESS" } } }] },
            "timelineItems": { "nodes": [] }
        })
    }

    #[test]
    fn projects_in_queue_merge_queue_check_failure_and_conflicts() {
        let mut node = base_pr_node();
        node["isInMergeQueue"] = json!(true);
        node["mergeQueueEntry"] = json!({
            "id": "mq-1",
            "state": "UNMERGEABLE",
            "headCommit": {
                "oid": "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
                "statusCheckRollup": { "state": "FAILURE" }
            }
        });
        let snap = parse_graphql_pull_request_node("owner/repo", 42, &node).expect("parse");
        assert!(snap.queued_for_merge);
        assert_eq!(snap.ci_state.as_deref(), Some("f"));
        assert_eq!(
            snap.merge_queue_failure
                .as_ref()
                .and_then(|f| f.commit_sha.as_deref()),
            Some("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef")
        );

        let mut dirty = base_pr_node();
        dirty["isInMergeQueue"] = json!(true);
        dirty["mergeStateStatus"] = json!("DIRTY");
        dirty["mergeQueueEntry"] = json!({ "id": "mq-2", "state": "UNMERGEABLE" });
        let snap_dirty = parse_graphql_pull_request_node("owner/repo", 42, &dirty).expect("parse");
        assert!(!snap_dirty.queued_for_merge);
        assert_eq!(snap_dirty.merge_state.as_deref(), Some("d"));
        assert!(snap_dirty.merge_queue_failure.is_none());
    }

    #[test]
    fn projects_ejected_merge_queue_check_failure_when_pr_checks_passed() {
        let mut node = base_pr_node();
        node["timelineItems"] = json!({
            "nodes": [{
                "__typename": "RemovedFromMergeQueueEvent",
                "reason": "failed_checks",
                "beforeCommit": {
                    "oid": "492301670def7bdc5bee501d8b44f34e2bb8c30c",
                    "statusCheckRollup": { "state": "FAILURE" }
                }
            }]
        });
        let snap = parse_graphql_pull_request_node("owner/repo", 42, &node).expect("parse");
        assert!(!snap.queued_for_merge);
        assert_eq!(snap.ci_state.as_deref(), Some("f"));
        assert_eq!(
            snap.merge_queue_failure
                .as_ref()
                .and_then(|f| f.commit_sha.as_deref()),
            Some("492301670def7bdc5bee501d8b44f34e2bb8c30c")
        );
    }

    #[test]
    fn ignores_manual_merge_queue_removal_and_maps_conflicts() {
        let mut manual = base_pr_node();
        manual["timelineItems"] = json!({
            "nodes": [{
                "__typename": "RemovedFromMergeQueueEvent",
                "reason": "manual",
                "beforeCommit": { "oid": "1111", "statusCheckRollup": { "state": "FAILURE" } }
            }]
        });
        let snap = parse_graphql_pull_request_node("owner/repo", 42, &manual).expect("parse");
        assert_eq!(snap.ci_state.as_deref(), Some("s"));
        assert!(snap.merge_queue_failure.is_none());

        let mut conflict = base_pr_node();
        conflict["timelineItems"] = json!({
            "nodes": [{
                "__typename": "RemovedFromMergeQueueEvent",
                "reason": "merge_conflict",
                "beforeCommit": null
            }]
        });
        let snap_c = parse_graphql_pull_request_node("owner/repo", 42, &conflict).expect("parse");
        assert_eq!(snap_c.merge_state.as_deref(), Some("d"));
        assert!(snap_c.merge_queue_failure.is_none());
    }

    #[test]
    fn classifies_timeout_preserves_policy_blocks_and_tracks_merge_queue_enabled() {
        let mut timeout = base_pr_node();
        timeout["isMergeQueueEnabled"] = json!(true);
        timeout["mergeStateStatus"] = json!("BEHIND");
        timeout["timelineItems"] = json!({
            "nodes": [{
                "__typename": "RemovedFromMergeQueueEvent",
                "reason": "timeout",
                "beforeCommit": { "oid": "5555", "statusCheckRollup": { "state": "PENDING" } }
            }]
        });
        let snap = parse_graphql_pull_request_node("owner/repo", 42, &timeout).expect("parse");
        assert!(snap.merge_queue_enabled);
        assert_eq!(snap.merge_state.as_deref(), Some("h"));
        assert_eq!(snap.ci_state.as_deref(), Some("f"));
        assert_eq!(snap.head_ci_state.as_deref(), Some("s"));
        assert_eq!(
            snap.merge_queue_failure,
            Some(GithubMergeQueueFailure {
                commit_sha: Some("5555".to_string()),
                reason: Some("timeout".to_string()),
            })
        );

        let mut blocked = base_pr_node();
        blocked["mergeStateStatus"] = json!("BLOCKED");
        blocked["timelineItems"] = json!({
            "nodes": [{
                "__typename": "RemovedFromMergeQueueEvent",
                "reason": "unmergeable",
                "beforeCommit": { "oid": "6666", "statusCheckRollup": { "state": "SUCCESS" } }
            }]
        });
        let snap_b = parse_graphql_pull_request_node("owner/repo", 42, &blocked).expect("parse");
        assert_eq!(snap_b.ci_state.as_deref(), Some("s"));
        assert!(!snap_b.ci_state_unknown);
        assert_eq!(snap_b.merge_state.as_deref(), Some("b"));
        assert!(snap_b.merge_queue_failure.is_none());

        let rest_snap = parse_rest_pull_request_item(
            "owner/repo",
            42,
            &json!({
                "html_url": "https://github.com/owner/repo/pull/42",
                "state": "open",
                "draft": false,
                "merged": false,
                "updated_at": "2026-12-19T17:10:22Z",
                "head": { "sha": "abc", "ref": "feat/x", "repo": { "full_name": "owner/repo" } },
                "mergeable_state": "clean"
            }),
        );
        assert!(rest_snap.ci_state_unknown);
        assert!(rest_snap.ci_state.is_none());
        let rest_cp = crate::pr_poller_runner::build_github_pr_checkpoint(&rest_snap, 1_000);
        assert_eq!(rest_cp["data"]["checks"], "pending");

        let mut no_ci_node = base_pr_node();
        no_ci_node["commits"] = json!({ "nodes": [{ "commit": { "statusCheckRollup": null } }] });
        let no_ci_snap =
            parse_graphql_pull_request_node("owner/repo", 42, &no_ci_node).expect("parse");
        assert!(!no_ci_snap.ci_state_unknown);
        let no_ci_cp = crate::pr_poller_runner::build_github_pr_checkpoint(&no_ci_snap, 1_000);
        assert_eq!(no_ci_cp["data"]["checks"], "none");
    }
}
