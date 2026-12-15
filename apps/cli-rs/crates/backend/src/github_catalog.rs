use crate::convex_client::ConvexAsyncClient;
use lody_ports::backend::GithubRepository;
use lody_ports::{PortError, PortErrorKind, PortResult, UserId, WorkspaceId};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
struct Reply {
    valid: bool,
    repositories: Vec<Repository>,
}

// Decode the required WorkspaceRepository fields, but never expose configuration
// scripts, private metadata or arbitrary response fields through discovery.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Repository {
    #[serde(rename = "id")]
    _id: f64,
    #[serde(rename = "name")]
    _name: String,
    #[serde(rename = "private")]
    _private: bool,
    full_name: String,
    default_branch: Option<String>,
}

pub(crate) async fn list_github_repositories(
    client: &ConvexAsyncClient,
    token: &str,
    workspace: &WorkspaceId,
    requester: &UserId,
    query: Option<&str>,
    limit: Option<usize>,
) -> PortResult<Vec<GithubRepository>> {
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
    let needle = query.unwrap_or_default().trim().to_ascii_lowercase();
    reply
        .repositories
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
