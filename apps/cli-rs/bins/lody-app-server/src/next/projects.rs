//! Bounded local project workflow for the experimental Desktop Next adapter.
//!
//! Enforces the same owner-checked default local plaintext workspace boundary as
//! `local_conversation.rs`, strips raw filesystem paths from renderer responses,
//! and only accepts local directory paths through explicit host-side chooser helpers.
use super::{Host, port};
use lody_app::{AppQuery, AppResponse, VerifiedPrincipal};
use lody_app_protocol::next::*;
use lody_ports::{PortError, PortErrorKind, PortResult};
use lody_runtime::DaemonRuntime;
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::Path;

const MAX_ID_BYTES: usize = 128;
const MAX_NAME_BYTES: usize = 256;
const MAX_BRANCH_QUERY_BYTES: usize = 128;
const MAX_PAGE_LIMIT: u16 = 50;

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum ProjectRequest {
    Machine {},
    List {
        #[serde(default)]
        after: Option<String>,
        #[serde(default)]
        limit: Option<u16>,
    },
    Detail {
        #[serde(rename = "projectId")]
        project_id: String,
        #[serde(rename = "includeBranches", default)]
        include_branches: bool,
        #[serde(rename = "branchQuery", default)]
        branch_query: Option<String>,
        #[serde(rename = "branchCursor", default)]
        branch_cursor: Option<String>,
        #[serde(rename = "branchLimit", default)]
        branch_limit: Option<u16>,
    },
    PreflightRemove {
        #[serde(rename = "projectId")]
        project_id: String,
    },
    Remove {
        #[serde(rename = "projectId")]
        project_id: String,
        #[serde(rename = "confirmToken")]
        confirm_token: String,
    },
    Archive {
        #[serde(rename = "projectId")]
        project_id: String,
    },
    Enable {
        #[serde(rename = "projectId")]
        project_id: String,
    },
    Stop {
        #[serde(rename = "projectId")]
        project_id: String,
    },
}

fn valid_id(raw: &str) -> Result<&str, Error> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_ID_BYTES || trimmed.contains('\0') {
        return Err(Error::InvalidRequest);
    }
    Ok(trimmed)
}

fn valid_cursor(raw: Option<&str>) -> Result<Option<&str>, Error> {
    match raw {
        None => Ok(None),
        Some(value) => {
            if value.trim().is_empty() || value.len() > MAX_ID_BYTES || value.contains('\0') {
                return Err(Error::InvalidRequest);
            }
            Ok(Some(value))
        }
    }
}

fn valid_limit(raw: Option<u16>) -> Result<Option<usize>, Error> {
    match raw {
        None => Ok(None),
        Some(value) if (1..=MAX_PAGE_LIMIT).contains(&value) => Ok(Some(usize::from(value))),
        Some(_) => Err(Error::InvalidRequest),
    }
}

fn valid_branch_query(raw: Option<&str>) -> Result<Option<&str>, Error> {
    match raw {
        None => Ok(None),
        Some(value) if value.len() <= MAX_BRANCH_QUERY_BYTES && !value.contains('\0') => {
            Ok(Some(value))
        }
        Some(_) => Err(Error::InvalidRequest),
    }
}

fn valid_chosen_path(path: &Path) -> Result<(), Error> {
    let raw = path.to_string_lossy();
    if !path.is_absolute() || raw.trim().is_empty() || raw.contains('\0') {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn valid_optional_name(name: Option<&str>) -> Result<Option<String>, Error> {
    match name {
        None => Ok(None),
        Some(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() || trimmed.len() > MAX_NAME_BYTES || trimmed.contains('\0') {
                return Err(Error::InvalidRequest);
            }
            Ok(Some(trimmed.to_string()))
        }
    }
}

fn valid_confirm_token(raw: &str) -> Result<&str, Error> {
    if raw.len() != 64 || !raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(Error::InvalidRequest);
    }
    Ok(raw)
}

fn parse_request(data: Value) -> Result<ProjectRequest, Error> {
    let req: ProjectRequest = super::parse(data)?;
    match &req {
        ProjectRequest::Machine {} => {}
        ProjectRequest::List { after, limit } => {
            valid_cursor(after.as_deref())?;
            valid_limit(*limit)?;
        }
        ProjectRequest::Detail {
            project_id,
            branch_query,
            branch_cursor,
            branch_limit,
            ..
        } => {
            valid_id(project_id)?;
            valid_branch_query(branch_query.as_deref())?;
            valid_cursor(branch_cursor.as_deref())?;
            valid_limit(*branch_limit)?;
        }
        ProjectRequest::Remove {
            project_id,
            confirm_token,
        } => {
            valid_id(project_id)?;
            valid_confirm_token(confirm_token)?;
        }
        ProjectRequest::PreflightRemove { project_id }
        | ProjectRequest::Archive { project_id }
        | ProjectRequest::Enable { project_id }
        | ProjectRequest::Stop { project_id } => {
            valid_id(project_id)?;
        }
    }
    Ok(req)
}

fn project_port_read(e: PortError) -> Error {
    use crate::router_helpers::next_wire::{
        DomainConflictPolicy::StaleOnNotFound, OpAccess::Read, port_op,
    };
    port_op("projects.read", Read, StaleOnNotFound, e)
}
fn project_port_write(e: PortError) -> Error {
    use crate::router_helpers::next_wire::{
        DomainConflictPolicy::StaleOnNotFound, OpAccess::Write, port_op,
    };
    port_op("projects.write", Write, StaleOnNotFound, e)
}
#[cfg(test)]
fn project_port(e: PortError) -> Error {
    project_port_read(e)
}

fn capabilities() -> Value {
    json!({
        "projects": true,
        "createViaDialog": true,
        "remove": true,
        "archive": false,
        "enable": false,
        "stop": false,
    })
}

impl Host {
    async fn run_local_project<F>(&self, op: F) -> Result<Value, Error>
    where
        F: FnOnce(
                &DaemonRuntime,
                &VerifiedPrincipal,
                &MachineId,
                &WorkspaceId,
            ) -> PortResult<Value>
            + Send
            + 'static,
    {
        self.verify().await?;
        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        let caller = self.caller();
        let machine = self.owner.machine.clone();
        let ws = self.owner.ws.clone();
        let cancel = self.cancel.clone();
        let result = tokio::task::spawn_blocking(move || {
            if cancel.is_cancelled() {
                return Err(Error::Closed);
            }
            op(&runtime, &caller, &machine, &ws).map_err(project_port_write)
        })
        .await
        .map_err(|_| Error::Unconfirmed)??;
        self.verify().await?;
        super::wire(result)
    }

    /// Renderer-facing K3 local machine/project handler.
    ///
    /// Never accepts filesystem paths, shell commands, or executables from `data`.
    /// Project creation requires the trusted main-process dialog helpers below.
    pub(super) async fn projects(&self, data: Value) -> Result<Value, Error> {
        let req = parse_request(data)?;
        match req {
            ProjectRequest::Machine {} => {
                self.verify().await?;
                let runtime = self
                    .server
                    .agent_subsystem
                    .active_runtime()
                    .ok_or(Error::Busy)?;
                let status = runtime
                    .query_async(&self.caller(), AppQuery::DaemonStatus)
                    .await
                    .map_err(project_port_read)?;
                let AppResponse::DaemonStatus(view) = status else {
                    return Err(Error::Unconfirmed);
                };
                if view.machine_id != self.owner.machine {
                    self.revoke();
                    return Err(Error::Unauthorized);
                }
                let active_turns = runtime.active_agent_turns().await;
                self.verify().await?;
                super::wire(json!({
                    "machineId": self.owner.machine,
                    "workspaceId": self.owner.ws,
                    "daemonEnabled": true,
                    "connected": view.connected,
                    "activeProfileId": view.active_profile_id,
                    "storageLeaseMode": view.storage_lease_mode,
                    "activeAgentTurns": active_turns,
                    "capabilities": capabilities(),
                }))
            }
            ProjectRequest::List { after, limit } => {
                let limit = limit.map(usize::from);
                self.run_local_project(move |runtime, caller, machine, ws| {
                    runtime.local_projects_page(caller, machine, ws, after.as_deref(), limit)
                })
                .await
            }
            ProjectRequest::Detail {
                project_id,
                include_branches,
                branch_query,
                branch_cursor,
                branch_limit,
            } => {
                let branch_limit = branch_limit.map(usize::from);
                self.run_local_project(move |runtime, caller, machine, ws| {
                    runtime.local_project_detail(
                        caller,
                        machine,
                        ws,
                        &project_id,
                        include_branches,
                        branch_query.as_deref(),
                        branch_cursor.as_deref(),
                        branch_limit,
                    )
                })
                .await
            }
            ProjectRequest::PreflightRemove { project_id } => {
                self.run_local_project(move |runtime, caller, machine, ws| {
                    runtime.preflight_local_project_removal(caller, machine, ws, &project_id)
                })
                .await
            }
            ProjectRequest::Remove {
                project_id,
                confirm_token,
            } => {
                self.run_local_project(move |runtime, caller, machine, ws| {
                    runtime.remove_local_project(caller, machine, ws, &project_id, &confirm_token)
                })
                .await
            }
            // The local project store has no archive/enabled/stopped state yet.
            ProjectRequest::Archive { .. }
            | ProjectRequest::Enable { .. }
            | ProjectRequest::Stop { .. } => {
                self.verify().await?;
                Err(Error::Unsupported)
            }
        }
    }

    /// Trusted main-process chooser helper: inspect an exact directory selected by the OS dialog.
    ///
    /// Do not pass renderer-supplied paths into this method.
    pub(super) async fn prepare_chosen_project(
        &self,
        selected_path: &Path,
        inspect: bool,
    ) -> Result<Value, Error> {
        valid_chosen_path(selected_path)?;
        let selected_path = selected_path.to_path_buf();
        self.run_local_project(move |runtime, caller, machine, ws| {
            runtime.prepare_local_project_add(caller, machine, ws, &selected_path, inspect)
        })
        .await
    }

    /// Trusted main-process chooser helper: register an exact directory selected by the OS dialog.
    ///
    /// Do not pass renderer-supplied paths into this method.
    pub(super) async fn register_chosen_project(
        &self,
        selected_path: &Path,
        name: Option<&str>,
    ) -> Result<Value, Error> {
        valid_chosen_path(selected_path)?;
        let name = valid_optional_name(name)?;
        let selected_path = selected_path.to_path_buf();
        self.run_local_project(move |runtime, caller, machine, ws| {
            runtime.register_local_project(caller, machine, ws, &selected_path, name.as_deref())
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_renderer_supplied_paths_commands_and_unknown_fields() {
        for payload in [
            json!({ "action": "list", "rootPath": "/tmp/evil" }),
            json!({ "action": "list", "limit": 0 }),
            json!({ "action": "list", "limit": 51 }),
            json!({ "action": "list", "after": "   " }),
            json!({ "action": "detail", "projectId": "p1", "rootPath": "/tmp/evil" }),
            json!({ "action": "detail", "projectId": "p1", "path": "/tmp/evil" }),
            json!({ "action": "detail", "projectId": "" }),
            json!({ "action": "detail", "projectId": "p1", "branchLimit": 99 }),
            json!({ "action": "register", "rootPath": "/tmp/evil" }),
            json!({ "action": "prepareAdd", "rootPath": "/tmp/evil" }),
            json!({ "action": "browse", "homeDir": "/Users/alice" }),
            json!({ "action": "createDirectory", "parentPath": "/tmp", "name": "x" }),
            json!({ "action": "machine", "command": "id" }),
            json!({ "action": "remove", "projectId": "p1" }),
            json!({ "action": "remove", "projectId": "p1", "confirmToken": "short" }),
            json!({ "action": "remove", "projectId": "p1", "confirmToken": "A".repeat(64) }),
            json!({ "action": "remove", "projectId": "p1", "confirmToken": "a".repeat(64), "deleteFiles": true }),
        ] {
            assert_eq!(
                parse_request(payload.clone()).unwrap_err(),
                Error::InvalidRequest,
                "payload must be rejected: {payload}"
            );
        }
    }

    #[test]
    fn accepts_closed_valid_project_requests() {
        assert!(matches!(
            parse_request(json!({ "action": "machine" })).expect("machine"),
            ProjectRequest::Machine {}
        ));
        assert!(matches!(
            parse_request(json!({ "action": "list", "after": "p1", "limit": 20 })).expect("list"),
            ProjectRequest::List { .. }
        ));
        assert!(matches!(
            parse_request(json!({
                "action": "detail",
                "projectId": "local-project-123",
                "includeBranches": true,
                "branchQuery": "main",
                "branchCursor": "feat/a",
                "branchLimit": 10
            }))
            .expect("detail"),
            ProjectRequest::Detail { .. }
        ));
        assert!(matches!(
            parse_request(json!({ "action": "preflightRemove", "projectId": "p1" }))
                .expect("preflight"),
            ProjectRequest::PreflightRemove { .. }
        ));
        assert!(matches!(
            parse_request(json!({
                "action": "remove",
                "projectId": "p1",
                "confirmToken": "a".repeat(64)
            }))
            .expect("remove"),
            ProjectRequest::Remove { .. }
        ));
        for action in ["archive", "enable", "stop"] {
            assert!(
                parse_request(json!({ "action": action, "projectId": "p1" })).is_ok(),
                "{action} parses so Host::projects can fail explicitly with Unsupported"
            );
        }
    }

    #[test]
    fn validates_dialog_path_and_optional_name_strictly() {
        assert_eq!(
            valid_chosen_path(Path::new("relative/dir")),
            Err(Error::InvalidRequest)
        );
        assert_eq!(valid_chosen_path(Path::new("")), Err(Error::InvalidRequest));
        assert!(valid_chosen_path(Path::new("/tmp/project")).is_ok());

        assert_eq!(valid_optional_name(None), Ok(None));
        assert_eq!(valid_optional_name(Some("   ")), Err(Error::InvalidRequest));
        assert_eq!(
            valid_optional_name(Some(&"a".repeat(MAX_NAME_BYTES + 1))),
            Err(Error::InvalidRequest)
        );
        assert_eq!(
            valid_optional_name(Some("  My Project  ")),
            Ok(Some("My Project".to_string()))
        );
    }

    #[test]
    fn maps_not_found_to_stale_and_preserves_capability_honesty() {
        assert_eq!(
            project_port(PortError::new(PortErrorKind::NotFound, "missing")),
            Error::Stale
        );
        assert_eq!(
            project_port(PortError::new(PortErrorKind::Conflict, "changed")),
            Error::Stale
        );
        assert_eq!(
            project_port(PortError::new(PortErrorKind::Forbidden, "denied")),
            Error::Unauthorized
        );
        assert_eq!(
            project_port(PortError::new(PortErrorKind::InvalidInput, "bad")),
            Error::InvalidRequest
        );
        assert_eq!(
            project_port(PortError::new(PortErrorKind::Unavailable, "down")),
            Error::Busy
        );
        let caps = capabilities();
        assert_eq!(caps["createViaDialog"], json!(true));
        assert_eq!(caps["remove"], json!(true));
        assert_eq!(caps["archive"], json!(false));
        assert_eq!(caps["enable"], json!(false));
        assert_eq!(caps["stop"], json!(false));
    }
}
