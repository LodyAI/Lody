use super::protocol::{GitLabConnectionTestResult, GitLabUnreachableReason};
use super::store::GitHostStore;
use super::transport::GitLabTransport;
use super::types::{
    DEFAULT_GITLAB_BASE_URL, DiscoveredGitHostCandidate, DiscoveredGitHostProbeStatus,
    DiscoveredGitHostSource, GitHostAuthMode, GitHostInstanceSource, GitHostKind,
    GitLabInstanceConfig, LocalProjectDiscoveryHint, RemoteScheme, derive_git_host_instance_id,
    normalize_git_host_base_url, normalize_user_git_host_url, parse_git_remote_url,
};
use futures_util::stream::{self, StreamExt};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

const DEFAULT_PROBE_TIMEOUT_MS: u64 = 5_000;
const DEFAULT_DISCOVERY_BUDGET_MS: u64 = 15_000;
const GIT_REMOTE_TIMEOUT: Duration = Duration::from_millis(2_500);

const SKIPPED_NON_GITLAB_HOSTS: [&str; 7] = [
    "github.com",
    "bitbucket.org",
    "source.developers.google.com",
    "gitee.com",
    "codeberg.org",
    "gitea.com",
    "git.sr.ht",
];

const SKIPPED_NON_GITLAB_SUFFIXES: [&str; 3] = ["codeup.aliyun.com", "coding.net", "dev.azure.com"];

pub fn is_skipped_non_gitlab_host(hostname: &str) -> bool {
    let lower = hostname.trim().to_ascii_lowercase();
    let bare = lower.strip_prefix("www.").unwrap_or(&lower);
    if bare.is_empty() {
        return false;
    }
    if SKIPPED_NON_GITLAB_HOSTS.contains(&bare) {
        return true;
    }
    SKIPPED_NON_GITLAB_SUFFIXES
        .iter()
        .any(|suffix| bare == *suffix || bare.ends_with(&format!(".{suffix}")))
}

fn is_explicit_source(source: DiscoveredGitHostSource) -> bool {
    matches!(
        source,
        DiscoveredGitHostSource::Glab | DiscoveredGitHostSource::Env
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SshConfigHostEntry {
    pub alias: String,
    pub host_name: String,
}

pub fn parse_ssh_config_hosts(content: &str) -> Vec<SshConfigHostEntry> {
    let mut entries = Vec::new();
    let mut current_aliases: Vec<String> = Vec::new();
    let mut current_host_name: Option<String> = None;

    let flush = |aliases: &mut Vec<String>,
                 host_name: &mut Option<String>,
                 out: &mut Vec<SshConfigHostEntry>| {
        if let Some(hn) = host_name.take() {
            let lower_hn = hn.to_ascii_lowercase();
            for alias in aliases.drain(..) {
                out.push(SshConfigHostEntry {
                    alias: alias.to_ascii_lowercase(),
                    host_name: lower_hn.clone(),
                });
            }
        } else {
            aliases.clear();
        }
    };

    for raw_line in content.lines() {
        let without_comment = match raw_line.find('#') {
            Some(idx) => &raw_line[..idx],
            None => raw_line,
        };
        let line = without_comment.trim();
        if line.is_empty() {
            continue;
        }
        let split_pos = line.find(|c: char| c.is_whitespace() || c == '=');
        let Some(pos) = split_pos else {
            continue;
        };
        let key = line[..pos].trim().to_ascii_lowercase();
        let value = line[pos..]
            .trim_start_matches(|c: char| c.is_whitespace() || c == '=')
            .trim();
        if value.is_empty() {
            continue;
        }
        if key == "host" {
            flush(&mut current_aliases, &mut current_host_name, &mut entries);
            current_aliases = value
                .split_whitespace()
                .filter(|tok| !tok.is_empty() && !tok.contains(['*', '?', '!']))
                .map(ToOwned::to_owned)
                .collect();
        } else if key == "hostname" && !current_aliases.is_empty() {
            let cleaned = value.trim_matches(|c| c == '\'' || c == '"').trim();
            if !cleaned.is_empty() && !cleaned.contains(['*', '?']) {
                current_host_name = Some(cleaned.to_owned());
            }
        }
    }
    flush(&mut current_aliases, &mut current_host_name, &mut entries);
    entries
}

async fn read_git_remote_urls(root_path: &str) -> Vec<String> {
    let mut cmd = tokio::process::Command::new("git");
    cmd.args(["remote", "-v"])
        .current_dir(root_path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let output = match tokio::time::timeout(GIT_REMOTE_TIMEOUT, cmd.output()).await {
        Ok(Ok(out)) if out.status.success() => out,
        _ => return Vec::new(),
    };
    let text = String::from_utf8_lossy(&output.stdout);
    let mut urls = Vec::new();
    let mut seen = HashSet::new();
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        let _name = parts.next();
        let Some(url) = parts.next() else {
            continue;
        };
        let Some(kind) = parts.next() else {
            continue;
        };
        if (kind == "(fetch)" || kind == "(push)") && seen.insert(url.to_owned()) {
            urls.push(url.to_owned());
        }
    }
    urls
}

enum ParsedRemoteCandidate {
    Explicit {
        base_url: String,
    },
    Ssh {
        host: String,
        hostname: String,
        mapped_host: Option<String>,
        effective_host: String,
        ssh_alias: Option<String>,
    },
}

fn derive_candidate_from_remote_url(
    remote_url: &str,
    ssh_alias_to_host: &HashMap<String, String>,
) -> Option<ParsedRemoteCandidate> {
    let parsed = parse_git_remote_url(remote_url)?;
    if is_skipped_non_gitlab_host(&parsed.hostname) {
        return None;
    }
    match parsed.scheme {
        RemoteScheme::Http | RemoteScheme::Https => {
            let scheme = match parsed.scheme {
                RemoteScheme::Http => "http",
                _ => "https",
            };
            let origin = format!("{scheme}://{}", parsed.host);
            let segments: Vec<&str> = parsed.path.split('/').filter(|s| !s.is_empty()).collect();
            if segments.len() >= 3 && segments[0].eq_ignore_ascii_case("gitlab") {
                let candidate = format!("{origin}/{}", segments[0]);
                if let Some(base_url) = normalize_git_host_base_url(&candidate) {
                    return Some(ParsedRemoteCandidate::Explicit { base_url });
                }
            }
            normalize_git_host_base_url(&origin)
                .map(|base_url| ParsedRemoteCandidate::Explicit { base_url })
        }
        RemoteScheme::Ssh | RemoteScheme::Scp => {
            let mapped_host = ssh_alias_to_host.get(&parsed.hostname).cloned();
            let effective_host = mapped_host
                .clone()
                .unwrap_or_else(|| parsed.hostname.clone());
            if is_skipped_non_gitlab_host(&effective_host) {
                return None;
            }
            let ssh_alias = mapped_host
                .as_deref()
                .filter(|m| *m != parsed.hostname.as_str())
                .map(|_| parsed.hostname.clone());
            Some(ParsedRemoteCandidate::Ssh {
                host: parsed.host,
                hostname: parsed.hostname,
                mapped_host,
                effective_host,
                ssh_alias,
            })
        }
    }
}

struct SshMatchTarget {
    base_url: String,
    base_hostname: String,
    ssh_hosts: HashSet<String>,
}

fn extract_base_hostname(base_url: &str) -> Option<String> {
    url::Url::parse(base_url)
        .ok()?
        .host_str()
        .map(str::to_ascii_lowercase)
        .filter(|h| !h.is_empty())
}

fn to_ssh_match_target(base_url: &str, ssh_hosts: Option<&[String]>) -> Option<SshMatchTarget> {
    let base_hostname = extract_base_hostname(base_url)?;
    let normalized_ssh_hosts: HashSet<String> = ssh_hosts
        .unwrap_or(&[])
        .iter()
        .map(|entry| entry.trim().to_ascii_lowercase())
        .filter(|entry| !entry.is_empty())
        .collect();
    Some(SshMatchTarget {
        base_url: base_url.to_owned(),
        base_hostname,
        ssh_hosts: normalized_ssh_hosts,
    })
}

fn matches_ssh_target(
    target: &SshMatchTarget,
    host: Option<&str>,
    hostname: &str,
    mapped_host: Option<&str>,
) -> bool {
    if hostname == target.base_hostname {
        return true;
    }
    if mapped_host.is_some_and(|mapped| mapped == target.base_hostname) {
        return true;
    }
    if host.is_some_and(|h| target.ssh_hosts.contains(h)) {
        return true;
    }
    if target.ssh_hosts.contains(hostname) {
        return true;
    }
    if mapped_host.is_some_and(|mapped| target.ssh_hosts.contains(mapped)) {
        return true;
    }
    false
}

fn collect_matching_base_urls(
    targets: &[SshMatchTarget],
    host: Option<&str>,
    hostname: &str,
    mapped_host: Option<&str>,
) -> Vec<String> {
    let mut matched = Vec::new();
    let mut seen = HashSet::new();
    for target in targets {
        if matches_ssh_target(target, host, hostname, mapped_host)
            && seen.insert(target.base_url.clone())
        {
            matched.push(target.base_url.clone());
        }
    }
    matched
}

struct CandidateAccumulator {
    id: String,
    base_url: String,
    display_name: Option<String>,
    ssh_hosts: BTreeSet<String>,
    sources: Vec<DiscoveredGitHostSource>,
    project_names: BTreeSet<String>,
    has_credential: bool,
}

fn add_candidate(
    map: &mut BTreeMap<String, CandidateAccumulator>,
    base_url: &str,
    sources: &[DiscoveredGitHostSource],
    display_name: Option<String>,
    ssh_host: Option<String>,
    project_name: Option<String>,
    has_credential: bool,
) {
    let Some(normalized) = normalize_git_host_base_url(base_url) else {
        return;
    };
    let Some(id) = derive_git_host_instance_id(GitHostKind::Gitlab, &normalized) else {
        return;
    };
    let acc = map
        .entry(id.clone())
        .or_insert_with(|| CandidateAccumulator {
            id,
            base_url: normalized,
            display_name: None,
            ssh_hosts: BTreeSet::new(),
            sources: Vec::new(),
            project_names: BTreeSet::new(),
            has_credential: false,
        });
    for &src in sources {
        if !acc.sources.contains(&src) {
            acc.sources.push(src);
        }
    }
    if acc.display_name.is_none() && display_name.is_some() {
        acc.display_name = display_name;
    }
    if let Some(host) = ssh_host {
        acc.ssh_hosts.insert(host);
    }
    if let Some(proj) = project_name {
        acc.project_names.insert(proj);
    }
    if has_credential {
        acc.has_credential = true;
    }
}

pub async fn discover_gitlab_host_candidates(
    store: &GitHostStore,
    transport: &GitLabTransport,
    local_projects: &[LocalProjectDiscoveryHint],
    probe: bool,
) -> Vec<DiscoveredGitHostCandidate> {
    discover_gitlab_host_candidates_with_budget(
        store,
        transport,
        local_projects,
        probe,
        DEFAULT_PROBE_TIMEOUT_MS,
        DEFAULT_DISCOVERY_BUDGET_MS,
    )
    .await
}

pub async fn discover_gitlab_host_candidates_with_budget(
    store: &GitHostStore,
    transport: &GitLabTransport,
    local_projects: &[LocalProjectDiscoveryHint],
    probe: bool,
    probe_timeout_ms: u64,
    total_budget_ms: u64,
) -> Vec<DiscoveredGitHostCandidate> {
    let budget_cancel = CancellationToken::new();
    let budget_timer = if probe {
        let cancel = budget_cancel.clone();
        Some(lody_task_scope::spawn_tracked_named(
            "runtime.git_host_discovery_budget",
            async move {
                tokio::time::sleep(Duration::from_millis(total_budget_ms)).await;
                cancel.cancel();
            },
        ))
    } else {
        None
    };
    let resolved = discover_gitlab_host_candidates_inner(
        store,
        transport,
        local_projects,
        probe,
        probe_timeout_ms,
        budget_cancel,
        None,
    )
    .await;
    if let Some(timer) = budget_timer {
        timer.abort();
    }
    resolved
}

#[cfg(test)]
pub(crate) async fn discover_gitlab_host_candidates_with_cancel_hook(
    store: &GitHostStore,
    transport: &GitLabTransport,
    local_projects: &[LocalProjectDiscoveryHint],
    probe: bool,
    probe_timeout_ms: u64,
    budget_cancel: CancellationToken,
    on_probe_settled: tokio::sync::mpsc::UnboundedSender<String>,
) -> Vec<DiscoveredGitHostCandidate> {
    discover_gitlab_host_candidates_inner(
        store,
        transport,
        local_projects,
        probe,
        probe_timeout_ms,
        budget_cancel,
        Some(on_probe_settled),
    )
    .await
}

async fn discover_gitlab_host_candidates_inner(
    store: &GitHostStore,
    transport: &GitLabTransport,
    local_projects: &[LocalProjectDiscoveryHint],
    probe: bool,
    probe_timeout_ms: u64,
    budget_cancel: CancellationToken,
    on_probe_settled: Option<tokio::sync::mpsc::UnboundedSender<String>>,
) -> Vec<DiscoveredGitHostCandidate> {
    let ssh_text = match store.home_dir() {
        Some(home) => fs::read_to_string(home.join(".ssh").join("config")).unwrap_or_default(),
        None => String::new(),
    };
    let ssh_entries = parse_ssh_config_hosts(&ssh_text);
    let mut ssh_alias_to_host: HashMap<String, String> = HashMap::new();
    for entry in &ssh_entries {
        ssh_alias_to_host
            .entry(entry.alias.clone())
            .or_insert_with(|| entry.host_name.clone());
    }

    let mut candidates: BTreeMap<String, CandidateAccumulator> = BTreeMap::new();

    for entry in store.list_glab_hosts(true) {
        let display_name = if entry.config.base_url == DEFAULT_GITLAB_BASE_URL {
            Some("GitLab".to_owned())
        } else {
            entry.config.display_name.or(Some(entry.raw_host))
        };
        add_candidate(
            &mut candidates,
            &entry.config.base_url,
            &[DiscoveredGitHostSource::Glab],
            display_name,
            None,
            None,
            entry.inline_token.is_some(),
        );
    }

    if let Some(env_host) = store.env_var(lody_env::keys::GITLAB_HOST)
        && let Some(normalized_env_url) = normalize_user_git_host_url(&env_host)
    {
        let dummy = GitLabInstanceConfig {
            id: String::new(),
            kind: GitHostKind::Gitlab,
            display_name: None,
            base_url: normalized_env_url.clone(),
            ssh_hosts: None,
            auth_mode: GitHostAuthMode::Auto,
            env_var: None,
            tls: None,
        };
        let has_cred = store.resolve_env_token(&dummy).is_some();
        add_candidate(
            &mut candidates,
            &normalized_env_url,
            &[DiscoveredGitHostSource::Env],
            None,
            None,
            None,
            has_cred,
        );
    }

    let remote_results: Vec<(String, Vec<String>)> = stream::iter(local_projects.iter())
        .map(|proj| async move {
            let urls = read_git_remote_urls(&proj.root_path).await;
            (proj.name.clone(), urls)
        })
        .buffer_unordered(6)
        .collect()
        .await;

    struct PendingSshRemote {
        project_name: String,
        host: String,
        hostname: String,
        mapped_host: Option<String>,
        effective_host: String,
        ssh_alias: Option<String>,
    }

    let mut pending_ssh_remotes: Vec<PendingSshRemote> = Vec::new();
    for (project_name, remotes) in remote_results {
        for remote_url in remotes {
            match derive_candidate_from_remote_url(&remote_url, &ssh_alias_to_host) {
                Some(ParsedRemoteCandidate::Explicit { base_url }) => {
                    add_candidate(
                        &mut candidates,
                        &base_url,
                        &[DiscoveredGitHostSource::LocalProject],
                        None,
                        None,
                        Some(project_name.clone()),
                        false,
                    );
                }
                Some(ParsedRemoteCandidate::Ssh {
                    host,
                    hostname,
                    mapped_host,
                    effective_host,
                    ssh_alias,
                }) => {
                    pending_ssh_remotes.push(PendingSshRemote {
                        project_name: project_name.clone(),
                        host,
                        hostname,
                        mapped_host,
                        effective_host,
                        ssh_alias,
                    });
                }
                None => {}
            }
        }
    }

    let stored_entries = store.list_entries(false);
    let manual_targets: Vec<SshMatchTarget> = stored_entries
        .iter()
        .filter(|e| e.source == GitHostInstanceSource::Manual)
        .filter_map(|e| to_ssh_match_target(&e.config.base_url, e.config.ssh_hosts.as_deref()))
        .collect();
    let mut secondary_targets: Vec<SshMatchTarget> = stored_entries
        .iter()
        .filter(|e| e.source != GitHostInstanceSource::Manual)
        .filter_map(|e| to_ssh_match_target(&e.config.base_url, e.config.ssh_hosts.as_deref()))
        .collect();
    for acc in candidates.values() {
        let ssh_hosts: Vec<String> = acc.ssh_hosts.iter().cloned().collect();
        if let Some(target) = to_ssh_match_target(&acc.base_url, Some(&ssh_hosts)) {
            secondary_targets.push(target);
        }
    }

    let resolve_ssh_base_urls = |host: Option<&str>,
                                 hostname: &str,
                                 mapped_host: Option<&str>,
                                 fallback_host: &str|
     -> Vec<String> {
        let manual_matches =
            collect_matching_base_urls(&manual_targets, host, hostname, mapped_host);
        if !manual_matches.is_empty() {
            return manual_matches;
        }
        let secondary_matches =
            collect_matching_base_urls(&secondary_targets, host, hostname, mapped_host);
        if !secondary_matches.is_empty() {
            return secondary_matches;
        }
        normalize_git_host_base_url(&format!("https://{fallback_host}"))
            .into_iter()
            .collect()
    };

    for pending in pending_ssh_remotes {
        let base_urls = resolve_ssh_base_urls(
            Some(&pending.host),
            &pending.hostname,
            pending.mapped_host.as_deref(),
            &pending.effective_host,
        );
        let sources: &[DiscoveredGitHostSource] = if pending.ssh_alias.is_some() {
            &[
                DiscoveredGitHostSource::LocalProject,
                DiscoveredGitHostSource::SshConfig,
            ]
        } else {
            &[DiscoveredGitHostSource::LocalProject]
        };
        let candidate_ssh_host = pending.ssh_alias.as_deref().unwrap_or(&pending.hostname);
        for base_url in base_urls {
            let ssh_host = extract_base_hostname(&base_url)
                .filter(|base_hostname| candidate_ssh_host != base_hostname)
                .map(|_| candidate_ssh_host.to_owned());
            add_candidate(
                &mut candidates,
                &base_url,
                sources,
                None,
                ssh_host,
                Some(pending.project_name.clone()),
                false,
            );
        }
    }

    for entry in &ssh_entries {
        if entry.host_name == "gitlab.com"
            || entry.host_name == "www.gitlab.com"
            || is_skipped_non_gitlab_host(&entry.host_name)
        {
            continue;
        }
        if entry.alias.contains("gitlab") || entry.host_name.contains("gitlab") {
            let base_urls =
                resolve_ssh_base_urls(None, &entry.alias, Some(&entry.host_name), &entry.host_name);
            for base_url in base_urls {
                let ssh_host = extract_base_hostname(&base_url)
                    .filter(|base_hostname| entry.alias != *base_hostname)
                    .map(|_| entry.alias.clone());
                add_candidate(
                    &mut candidates,
                    &base_url,
                    &[DiscoveredGitHostSource::SshConfig],
                    None,
                    ssh_host,
                    None,
                    false,
                );
            }
        }
    }

    let manual_ids: HashSet<String> = stored_entries
        .iter()
        .filter(|e| e.source == GitHostInstanceSource::Manual)
        .map(|e| e.config.id.clone())
        .collect();
    let stored_by_id: HashMap<String, _> = stored_entries
        .into_iter()
        .map(|e| (e.config.id.clone(), e))
        .collect();

    let all_candidates: Vec<CandidateAccumulator> = candidates.into_values().collect();

    let mut resolved: Vec<DiscoveredGitHostCandidate> = stream::iter(all_candidates)
        .map(|acc| {
            let already_configured = manual_ids.contains(&acc.id);
            let existing = stored_by_id.get(&acc.id).cloned();
            let cancel = budget_cancel.clone();
            let settled_tx = on_probe_settled.clone();
            async move {
                let instance_config = match existing.as_ref() {
                    Some(e) => e.config.clone(),
                    None => GitLabInstanceConfig {
                        id: acc.id.clone(),
                        kind: GitHostKind::Gitlab,
                        display_name: acc.display_name.clone(),
                        base_url: acc.base_url.clone(),
                        ssh_hosts: if acc.ssh_hosts.is_empty() {
                            None
                        } else {
                            Some(acc.ssh_hosts.iter().cloned().collect())
                        },
                        auth_mode: GitHostAuthMode::Auto,
                        env_var: None,
                        tls: None,
                    },
                };
                let raw_token = store.resolve_raw_token(&instance_config).await;
                let has_credential = acc.has_credential
                    || existing.as_ref().is_some_and(|e| e.has_token)
                    || raw_token.is_some();

                let mut probe_status = DiscoveredGitHostProbeStatus::Unprobed;
                let mut account = None;
                let mut server_version = None;
                let mut error = None;

                if probe {
                    let result = if cancel.is_cancelled() {
                        GitLabConnectionTestResult::Unreachable {
                            reason: GitLabUnreachableReason::NetworkOrHttp,
                            server_version: None,
                            error: "Discovery probe timed out.".to_owned(),
                        }
                    } else {
                        tokio::select! {
                            biased;
                            () = cancel.cancelled() => GitLabConnectionTestResult::Unreachable {
                                reason: GitLabUnreachableReason::NetworkOrHttp,
                                server_version: None,
                                error: "Discovery probe timed out.".to_owned(),
                            },
                            res = transport.test_connection(
                                &instance_config,
                                raw_token.as_deref(),
                                Some(probe_timeout_ms),
                            ) => {
                                if let Some(tx) = settled_tx.as_ref() {
                                    drop(tx.send(instance_config.base_url.clone()));
                                }
                                res
                            },
                        }
                    };
                    server_version = result.server_version().map(ToOwned::to_owned);
                    match result {
                        GitLabConnectionTestResult::Connected { account: acct, .. } => {
                            probe_status = DiscoveredGitHostProbeStatus::GitlabReady;
                            account = Some(acct);
                        }
                        GitLabConnectionTestResult::Unauthenticated { error: err, .. } => {
                            probe_status = DiscoveredGitHostProbeStatus::GitlabAuthRequired;
                            error = Some(err);
                        }
                        GitLabConnectionTestResult::Unreachable {
                            reason: GitLabUnreachableReason::NotGitLab,
                            error: err,
                            ..
                        } => {
                            let explicit = existing.is_some()
                                || acc.sources.iter().copied().any(is_explicit_source);
                            if !explicit {
                                return None;
                            }
                            probe_status = DiscoveredGitHostProbeStatus::Unreachable;
                            error = Some(err);
                        }
                        GitLabConnectionTestResult::Unreachable {
                            reason: GitLabUnreachableReason::TlsError,
                            error: err,
                            ..
                        } => {
                            probe_status = DiscoveredGitHostProbeStatus::TlsError;
                            error = Some(err);
                        }
                        GitLabConnectionTestResult::Unreachable {
                            reason: GitLabUnreachableReason::NetworkOrHttp,
                            error: err,
                            ..
                        } => {
                            probe_status = DiscoveredGitHostProbeStatus::Unreachable;
                            error = Some(err);
                        }
                    }
                }

                Some(DiscoveredGitHostCandidate {
                    id: acc.id,
                    kind: GitHostKind::Gitlab,
                    base_url: acc.base_url,
                    display_name: acc.display_name,
                    ssh_hosts: acc.ssh_hosts.into_iter().collect(),
                    sources: acc.sources,
                    project_names: acc.project_names.into_iter().collect(),
                    has_credential,
                    probe_status,
                    account,
                    server_version,
                    error,
                    already_configured,
                })
            }
        })
        .buffer_unordered(4)
        .collect::<Vec<Option<DiscoveredGitHostCandidate>>>()
        .await
        .into_iter()
        .flatten()
        .collect();

    resolved.sort_by(|a, b| {
        a.already_configured
            .cmp(&b.already_configured)
            .then_with(|| a.probe_status.sort_rank().cmp(&b.probe_status.sort_rank()))
            .then_with(|| b.project_names.len().cmp(&a.project_names.len()))
            .then_with(|| a.base_url.cmp(&b.base_url))
    });
    resolved
}
