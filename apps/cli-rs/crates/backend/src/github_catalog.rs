use crate::convex_client::ConvexAsyncClient;
use lody_ports::backend::{GithubReadCredential, GithubRepository};
use lody_ports::{PortError, PortErrorKind, PortResult, UserId, WorkspaceId};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
struct Reply {
    valid: bool,
    repositories: Vec<Repository>,
}

// Decode the required WorkspaceRepository fields, but never expose configuration
// scripts, private metadata or arbitrary response fields through discovery. Only
// `worktree_script` returns a script, to the machine that is about to run it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Repository {
    #[serde(rename = "id")]
    _id: f64,
    #[serde(rename = "name")]
    _name: String,
    private: bool,
    full_name: String,
    default_branch: Option<String>,
    #[serde(default)]
    worktree_setup: Option<serde_json::Value>,
    #[serde(default)]
    worktree_cleanup: Option<serde_json::Value>,
}

async fn enabled_repositories(
    client: &ConvexAsyncClient,
    token: &str,
    workspace: &WorkspaceId,
    requester: &UserId,
) -> PortResult<Vec<Repository>> {
    if workspace.0.trim().is_empty() || requester.0.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Missing GitHub catalog scope",
        ));
    }
    let value = client
        .call_convex(
            "query",
            "github:listWorkspaceRepositoriesForCliToken",
            json!({
                "cliToken": token,
                "workspaceId": workspace.0,
                "requesterUserId": requester.0,
                "enabledOnly": true,
            }),
        )
        .await
        .map_err(|err| {
            PortError::with_code(err.code(), "GitHub repository discovery failed")
                .with_disposition(err.disposition())
        })?;
    let invalid_reply =
        || PortError::new(PortErrorKind::Internal, "Invalid GitHub repository catalog");
    let reply: Reply = serde_json::from_value(value).map_err(|_| invalid_reply())?;
    if !reply.valid {
        return Err(PortError::auth_revoked(
            "GitHub repository discovery requires a valid login",
        ));
    }
    Ok(reply.repositories)
}

pub(crate) async fn authorize_checkout(
    client: &ConvexAsyncClient,
    token: &str,
    workspace: &WorkspaceId,
    requester: &UserId,
    repo: &str,
) -> PortResult<Option<GithubReadCredential>> {
    if !GithubRepository::valid_full_name(repo) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Invalid GitHub repository",
        ));
    }
    let selected = enabled_repositories(client, token, workspace, requester)
        .await?
        .into_iter()
        .find(|row| row.full_name.eq_ignore_ascii_case(repo))
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::Forbidden,
                "GitHub access denied. Enable this repository in the workspace.",
            )
        })?;
    if !selected.private {
        return Ok(None);
    }
    let unavailable = "GitHub repository credential unavailable. Check the workspace GitHub connection and retry.";
    let reply = client
        .call_convex(
            "action",
            "github:getAccessTokenByRepoNameForCli",
            json!({"workspaceId":workspace.0, "repoFullName":selected.full_name,"cliToken":token}),
        )
        .await
        .map_err(|err| {
            PortError::with_code(err.code(), unavailable).with_disposition(err.disposition())
        })?;
    if reply["success"] == false {
        return Err(match reply["errorCode"].as_str() {
            Some(
                "unauthorized"
                | "not_a_member"
                | "repo_not_linked"
                | "installation_not_found"
                | "repo_not_authorized",
            ) => PortError::new(
                PortErrorKind::Forbidden,
                "GitHub access denied. Grant the workspace GitHub App access to this repository.",
            ),
            _ => PortError::new(PortErrorKind::Unavailable, unavailable),
        });
    }
    let secret = reply["token"]
        .as_str()
        .filter(|s| {
            reply["success"] == true && !s.is_empty() && s.bytes().all(|c| c.is_ascii_graphic())
        })
        .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, unavailable))?;
    Ok(Some(GithubReadCredential {
        repository: selected.full_name,
        token: secret.to_owned(),
    }))
}

pub(crate) async fn worktree_script(
    client: &ConvexAsyncClient,
    token: &str,
    workspace: &WorkspaceId,
    requester: &UserId,
    repo: &str,
    phase: &str,
) -> PortResult<Option<serde_json::Value>> {
    Ok(enabled_repositories(client, token, workspace, requester)
        .await?
        .into_iter()
        .find(|row| row.full_name.eq_ignore_ascii_case(repo))
        .and_then(|row| match phase {
            "setup" => row.worktree_setup,
            "cleanup" => row.worktree_cleanup,
            _ => None,
        }))
}

pub(crate) async fn list_github_repositories(
    client: &ConvexAsyncClient,
    token: &str,
    workspace: &WorkspaceId,
    requester: &UserId,
    query: Option<&str>,
    limit: Option<usize>,
) -> PortResult<Vec<GithubRepository>> {
    let repositories = enabled_repositories(client, token, workspace, requester).await?;
    let invalid_reply =
        || PortError::new(PortErrorKind::Internal, "Invalid GitHub repository catalog");
    let needle = query.unwrap_or_default().trim().to_ascii_lowercase();
    repositories
        .into_iter()
        .filter(|repo| repo.full_name.to_ascii_lowercase().contains(&needle))
        .take(limit.unwrap_or(usize::MAX))
        .map(|repo| {
            if repo.full_name.trim().is_empty() {
                return Err(invalid_reply());
            }
            Ok(GithubRepository {
                full_name: repo.full_name,
                default_branch: repo.default_branch,
            })
        })
        .collect()
}

pub(crate) async fn probe_github_branches(
    client: &ConvexAsyncClient,
    token: &str,
    workspace: &WorkspaceId,
    requester: &UserId,
    repo: &str,
    branches: &[&str],
) -> PortResult<Vec<Option<bool>>> {
    if !GithubRepository::valid_full_name(repo) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Invalid GitHub repository",
        ));
    }
    if branches.is_empty() {
        return Ok(Vec::new());
    }
    let credential = authorize_checkout(client, token, workspace, requester, repo).await?;
    let repo_name = credential.as_ref().map_or(repo, |c| c.repository.as_str());
    let http = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|_| PortError::new(PortErrorKind::Unavailable, "HTTP client unavailable"))?;

    let mut results = Vec::with_capacity(branches.len());
    for branch in branches {
        let encoded_branch = branch
            .split('/')
            .map(lody_ports::encode_uri_component)
            .collect::<Vec<_>>()
            .join("/");
        let url = format!("https://api.github.com/repos/{repo_name}/branches/{encoded_branch}");
        let mut req = http
            .get(url)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .header("User-Agent", "Lody-CLI");
        if let Some(cred) = &credential {
            req = req.header("Authorization", format!("Bearer {}", cred.token));
        }
        let verdict = match req.send().await {
            Ok(resp) => match resp.status().as_u16() {
                200 => Some(true),
                404 => Some(false),
                _ => None,
            },
            Err(_) => None,
        };
        results.push(verdict);
    }
    Ok(results)
}
