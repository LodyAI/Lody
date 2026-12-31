//! Opt-in local Next new-session composer draft store (`<data_dir>/next-composer/v1/`).

use super::{Host, MachineId, UserId, WorkspaceId, local_file, parse, wire};
use lody_app_protocol::next::Error;
use lody_ports::is_local_workspace_id;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;

const STORE_LABEL: &str = "next-composer";
const CREATE_STORE_LABEL: &str = "next-create";
const STORE_VERSION: u32 = 1;
const STORE_VERSION_DIR: &str = "v1";
const MAX_TITLE_CHARS: usize = 64;
const MAX_TITLE_BYTES: usize = 256;
const MAX_FILE_BYTES: u64 = 8 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
struct ComposerScope {
    owner_user_id: UserId,
    workspace_id: WorkspaceId,
    machine_id: MachineId,
}

impl ComposerScope {
    fn new(
        owner_user_id: UserId,
        workspace_id: WorkspaceId,
        machine_id: MachineId,
    ) -> Result<Self, Error> {
        if !is_local_workspace_id(&workspace_id.0) {
            return Err(Error::Unauthorized);
        }
        for raw in [
            owner_user_id.0.as_str(),
            workspace_id.0.as_str(),
            machine_id.0.as_str(),
        ] {
            if !local_file::is_valid_id(raw) {
                return Err(Error::InvalidRequest);
            }
        }
        Ok(Self {
            owner_user_id,
            workspace_id,
            machine_id,
        })
    }

    fn digest_hex(&self) -> Result<String, Error> {
        local_file::scope_digest_hex(&[
            self.owner_user_id.0.as_str(),
            self.workspace_id.0.as_str(),
            self.machine_id.0.as_str(),
        ])
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ComposerDraft {
    pub title: String,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub agent_config_id: Option<String>,
}

impl ComposerDraft {
    fn validate(&self) -> Result<(), Error> {
        if self.title.len() > MAX_TITLE_BYTES
            || self.title.chars().count() > MAX_TITLE_CHARS
            || local_file::has_ctl_chars(&self.title)
        {
            return Err(Error::InvalidRequest);
        }
        for field in [self.project_id.as_deref(), self.agent_config_id.as_deref()] {
            if let Some(raw) = field
                && !local_file::is_valid_id(raw)
            {
                return Err(Error::InvalidRequest);
            }
        }
        Ok(())
    }

    fn is_empty(&self) -> bool {
        self.title.is_empty() && self.project_id.is_none() && self.agent_config_id.is_none()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct ComposerSnapshot {
    revision: u64,
    draft: Option<ComposerDraft>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PendingCreateAttempt {
    pub session_id: String,
    pub title: String,
    pub agent_config_id: String,
    pub project_id: String,
}

impl PendingCreateAttempt {
    fn validate(&self) -> Result<(), Error> {
        if !is_canonical_uuid_v4(&self.session_id)
            || self.title.is_empty()
            || self.title.trim() != self.title
            || self.title.len() > MAX_TITLE_BYTES
            || self.title.chars().count() > MAX_TITLE_CHARS
            || local_file::has_ctl_chars(&self.title)
            || !local_file::is_valid_id(&self.agent_config_id)
            || !local_file::is_valid_id(&self.project_id)
        {
            return Err(Error::InvalidRequest);
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct PendingCreateResponse {
    attempt: Option<PendingCreateAttempt>,
}

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum ComposerAction {
    Load,
    Save {
        expected_revision: u64,
        draft: ComposerDraft,
    },
    Clear {
        expected_revision: u64,
    },
    PendingCreate,
    ReserveCreate {
        attempt: PendingCreateAttempt,
    },
    ForgetCreate {
        session_id: String,
    },
}

enum CreateAction {
    Pending,
    Reserve(PendingCreateAttempt),
    Forget(String),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredScope {
    owner_user_id: String,
    workspace_id: String,
    machine_id: String,
}

impl StoredScope {
    fn from_scope(scope: &ComposerScope) -> Self {
        Self {
            owner_user_id: scope.owner_user_id.0.clone(),
            workspace_id: scope.workspace_id.0.clone(),
            machine_id: scope.machine_id.0.clone(),
        }
    }

    fn matches(&self, scope: &ComposerScope) -> bool {
        self.owner_user_id == scope.owner_user_id.0
            && self.workspace_id == scope.workspace_id.0
            && self.machine_id == scope.machine_id.0
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredRecord {
    version: u32,
    scope: StoredScope,
    revision: u64,
    draft: Option<ComposerDraft>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredCreateRecord {
    version: u32,
    scope: StoredScope,
    attempt: PendingCreateAttempt,
}

fn is_canonical_uuid_v4(raw: &str) -> bool {
    uuid::Uuid::parse_str(raw)
        .is_ok_and(|id| id.get_version() == Some(uuid::Version::Random) && id.to_string() == raw)
}

impl Host {
    fn composer_scope(&self) -> Result<ComposerScope, Error> {
        ComposerScope::new(
            self.owner.user.clone(),
            self.owner.ws.clone(),
            self.owner.machine.clone(),
        )
    }

    /// Handles `nextComposer` (`load`/`save`/`clear` and `pendingCreate`/`reserveCreate`/`forgetCreate`).
    pub(super) async fn composer(&self, data: Value) -> Result<Value, Error> {
        let action: ComposerAction = parse(data)?;
        self.verify().await?;
        let scope = self.composer_scope()?;
        let data_dir = self.server.data_dir.clone();
        let value = tokio::task::spawn_blocking(move || match action {
            ComposerAction::Load | ComposerAction::Save { .. } | ComposerAction::Clear { .. } => {
                execute(&data_dir, &scope, action).and_then(wire)
            }
            ComposerAction::PendingCreate => {
                execute_create(&data_dir, &scope, CreateAction::Pending).and_then(wire)
            }
            ComposerAction::ReserveCreate { attempt } => {
                execute_create(&data_dir, &scope, CreateAction::Reserve(attempt)).and_then(wire)
            }
            ComposerAction::ForgetCreate { session_id } => {
                execute_create(&data_dir, &scope, CreateAction::Forget(session_id)).and_then(wire)
            }
        })
        .await
        .map_err(|_| Error::Unconfirmed)??;
        self.verify().await?;
        Ok(value)
    }
}

fn execute(
    data_dir: &Path,
    scope: &ComposerScope,
    action: ComposerAction,
) -> Result<ComposerSnapshot, Error> {
    let digest = scope.digest_hex()?;
    let root_dir = data_dir.join(STORE_LABEL).join(STORE_VERSION_DIR);
    let lock = local_file::path_lock(&local_file::json_path(&root_dir, &digest));
    let _guard = lock.lock();
    let current = load_record(&root_dir, &digest, scope)?;

    match action {
        ComposerAction::PendingCreate
        | ComposerAction::ReserveCreate { .. }
        | ComposerAction::ForgetCreate { .. } => Err(Error::InvalidRequest),
        ComposerAction::Load => Ok(current),
        ComposerAction::Save {
            expected_revision,
            draft,
        } => {
            draft.validate()?;
            if current.revision != expected_revision {
                return Err(Error::Stale);
            }
            let normalized = (!draft.is_empty()).then_some(draft);
            if current.draft == normalized {
                return Ok(current);
            }
            let next_rev = current.revision.checked_add(1).ok_or(Error::Busy)?;
            save_record(&root_dir, &digest, scope, next_rev, &normalized)?;
            Ok(ComposerSnapshot {
                revision: next_rev,
                draft: normalized,
            })
        }
        ComposerAction::Clear { expected_revision } => {
            if current.revision != expected_revision {
                return Err(Error::Stale);
            }
            if current.draft.is_none() {
                return Ok(current);
            }
            let next_rev = current.revision.checked_add(1).ok_or(Error::Busy)?;
            // Persist a tombstone so a stale window cannot resurrect a cleared draft.
            save_record(&root_dir, &digest, scope, next_rev, &None)?;
            Ok(ComposerSnapshot {
                revision: next_rev,
                draft: None,
            })
        }
    }
}

fn load_record(
    root_dir: &Path,
    digest: &str,
    scope: &ComposerScope,
) -> Result<ComposerSnapshot, Error> {
    let Some(record): Option<StoredRecord> =
        local_file::read_json(root_dir, digest, MAX_FILE_BYTES, STORE_LABEL)?
    else {
        return Ok(ComposerSnapshot {
            revision: 0,
            draft: None,
        });
    };
    if record.version != STORE_VERSION || record.revision == 0 {
        return Err(Error::Unconfirmed);
    }
    if !record.scope.matches(scope) {
        return Err(Error::Unauthorized);
    }
    if let Some(ref draft) = record.draft {
        draft.validate().map_err(|_| Error::Unconfirmed)?;
        if draft.is_empty() {
            return Err(Error::Unconfirmed);
        }
    }
    Ok(ComposerSnapshot {
        revision: record.revision,
        draft: record.draft,
    })
}

fn save_record(
    root_dir: &Path,
    digest: &str,
    scope: &ComposerScope,
    revision: u64,
    draft: &Option<ComposerDraft>,
) -> Result<(), Error> {
    let record = StoredRecord {
        version: STORE_VERSION,
        scope: StoredScope::from_scope(scope),
        revision,
        draft: draft.clone(),
    };
    local_file::write_json(root_dir, digest, &record, MAX_FILE_BYTES, STORE_LABEL)
}

fn execute_create(
    data_dir: &Path,
    scope: &ComposerScope,
    action: CreateAction,
) -> Result<PendingCreateResponse, Error> {
    let digest = scope.digest_hex()?;
    let root_dir = data_dir.join(CREATE_STORE_LABEL).join(STORE_VERSION_DIR);
    let lock = local_file::path_lock(&local_file::json_path(&root_dir, &digest));
    let _guard = lock.lock();
    let current = load_create_record(&root_dir, &digest, scope)?;

    match action {
        CreateAction::Pending => Ok(PendingCreateResponse { attempt: current }),
        CreateAction::Reserve(attempt) => {
            attempt.validate()?;
            if let Some(existing) = current {
                if existing == attempt {
                    return Ok(PendingCreateResponse {
                        attempt: Some(existing),
                    });
                }
                return Err(Error::Stale);
            }
            let record = StoredCreateRecord {
                version: STORE_VERSION,
                scope: StoredScope::from_scope(scope),
                attempt: attempt.clone(),
            };
            local_file::write_json(
                &root_dir,
                &digest,
                &record,
                MAX_FILE_BYTES,
                CREATE_STORE_LABEL,
            )?;
            Ok(PendingCreateResponse {
                attempt: Some(attempt),
            })
        }
        CreateAction::Forget(session_id) => {
            if !is_canonical_uuid_v4(&session_id) {
                return Err(Error::InvalidRequest);
            }
            let Some(existing) = current else {
                return Ok(PendingCreateResponse { attempt: None });
            };
            if existing.session_id != session_id {
                return Ok(PendingCreateResponse {
                    attempt: Some(existing),
                });
            }
            remove_create_file(&root_dir, &digest)?;
            Ok(PendingCreateResponse { attempt: None })
        }
    }
}

fn load_create_record(
    root_dir: &Path,
    digest: &str,
    scope: &ComposerScope,
) -> Result<Option<PendingCreateAttempt>, Error> {
    let Some(record): Option<StoredCreateRecord> =
        local_file::read_json(root_dir, digest, MAX_FILE_BYTES, CREATE_STORE_LABEL)?
    else {
        return Ok(None);
    };
    if record.version != STORE_VERSION {
        return Err(Error::Unconfirmed);
    }
    if !record.scope.matches(scope) {
        return Err(Error::Unauthorized);
    }
    record.attempt.validate().map_err(|_| Error::Unconfirmed)?;
    Ok(Some(record.attempt))
}

fn remove_create_file(root_dir: &Path, digest: &str) -> Result<(), Error> {
    let path = local_file::json_path(root_dir, digest);
    local_file::reject_symlink_if_present(&path)?;
    match std::fs::remove_file(&path) {
        Ok(()) => {
            #[cfg(unix)]
            {
                let dir = std::fs::File::open(root_dir).map_err(|_| Error::Unconfirmed)?;
                dir.sync_all().map_err(|_| Error::Unconfirmed)?;
            }
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(Error::Unconfirmed),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn scope(owner: &str, ws: &str, machine: &str) -> ComposerScope {
        ComposerScope::new(
            UserId(owner.to_owned()),
            WorkspaceId(ws.to_owned()),
            MachineId(machine.to_owned()),
        )
        .expect("valid scope")
    }

    fn draft(
        title: &str,
        project_id: Option<&str>,
        agent_config_id: Option<&str>,
    ) -> ComposerDraft {
        ComposerDraft {
            title: title.to_owned(),
            project_id: project_id.map(str::to_owned),
            agent_config_id: agent_config_id.map(str::to_owned),
        }
    }

    #[test]
    fn save_retry_clear_and_multi_window_cas_are_isolated() {
        let dir = tempfile::tempdir().expect("temp dir");
        let a = scope("local:alice", "lw_alpha", "m_1");
        let b = scope("local:bob", "lw_alpha", "m_1");

        let initial = execute(dir.path(), &a, ComposerAction::Load).expect("initial load");
        assert_eq!(initial.revision, 0);
        assert_eq!(initial.draft, None);
        assert!(
            !dir.path().join(STORE_LABEL).exists(),
            "load must not create dir"
        );

        let d1 = draft("Hello", Some("proj-1"), Some("agent-1"));
        let saved = execute(
            dir.path(),
            &a,
            ComposerAction::Save {
                expected_revision: 0,
                draft: d1.clone(),
            },
        )
        .expect("save");
        assert_eq!(saved.revision, 1);
        assert_eq!(saved.draft.as_ref(), Some(&d1));

        let retried = execute(
            dir.path(),
            &a,
            ComposerAction::Save {
                expected_revision: 1,
                draft: d1.clone(),
            },
        )
        .expect("retry save");
        assert_eq!(retried.revision, 1);

        assert_eq!(
            execute(
                dir.path(),
                &a,
                ComposerAction::Save {
                    expected_revision: 0,
                    draft: draft("Stale", None, None),
                },
            ),
            Err(Error::Stale)
        );

        assert_eq!(
            execute(dir.path(), &b, ComposerAction::Load)
                .expect("bob load")
                .revision,
            0
        );

        let cleared = execute(
            dir.path(),
            &a,
            ComposerAction::Clear {
                expected_revision: 1,
            },
        )
        .expect("clear");
        assert_eq!(cleared.revision, 2);
        assert_eq!(cleared.draft, None);
        assert_eq!(
            execute(
                dir.path(),
                &a,
                ComposerAction::Clear {
                    expected_revision: 2,
                },
            )
            .expect("idempotent clear")
            .revision,
            2
        );
        assert_eq!(
            execute(
                dir.path(),
                &a,
                ComposerAction::Save {
                    expected_revision: 1,
                    draft: d1,
                },
            ),
            Err(Error::Stale)
        );
    }

    #[test]
    fn rejects_non_local_scope_bounds_corruption_and_symlinks() {
        let dir = tempfile::tempdir().expect("temp dir");
        assert_eq!(
            ComposerScope::new(
                UserId("u1".into()),
                WorkspaceId("ws_cloud".into()),
                MachineId("m_1".into()),
            ),
            Err(Error::Unauthorized)
        );

        let a = scope("local:alice", "lw_alpha", "m_1");
        assert_eq!(
            execute(
                dir.path(),
                &a,
                ComposerAction::Save {
                    expected_revision: 0,
                    draft: draft(&"x".repeat(MAX_TITLE_CHARS + 1), None, None),
                },
            ),
            Err(Error::InvalidRequest)
        );
        assert_eq!(
            execute(
                dir.path(),
                &a,
                ComposerAction::Save {
                    expected_revision: 0,
                    draft: draft("ok", Some(" bad "), None),
                },
            ),
            Err(Error::InvalidRequest)
        );

        let root = dir.path().join(STORE_LABEL).join(STORE_VERSION_DIR);
        fs::create_dir_all(&root).expect("mkdir");
        let path = local_file::json_path(&root, &a.digest_hex().expect("digest"));
        fs::write(&path, b"{corrupt").expect("write corrupt");
        assert_eq!(
            execute(dir.path(), &a, ComposerAction::Load),
            Err(Error::Unconfirmed)
        );

        #[cfg(unix)]
        {
            fs::remove_file(&path).expect("rm corrupt");
            let target = dir.path().join("outside.json");
            fs::write(&target, b"{}").expect("write outside");
            std::os::unix::fs::symlink(&target, &path).expect("symlink");
            assert_eq!(
                execute(dir.path(), &a, ComposerAction::Load),
                Err(Error::Unauthorized)
            );
        }
    }

    fn attempt(id: u128, title: &str, project_id: &str, agent_id: &str) -> PendingCreateAttempt {
        PendingCreateAttempt {
            session_id: uuid::Builder::from_random_bytes(id.to_be_bytes())
                .into_uuid()
                .to_string(),
            title: title.to_owned(),
            agent_config_id: agent_id.to_owned(),
            project_id: project_id.to_owned(),
        }
    }

    #[test]
    fn pending_create_persists_across_restart_conflicts_and_forgets_by_id() {
        let dir = tempfile::tempdir().expect("temp dir");
        let a = scope("local:alice", "lw_alpha", "m_1");
        let b = scope("local:bob", "lw_alpha", "m_1");

        let empty = execute_create(dir.path(), &a, CreateAction::Pending).expect("empty pending");
        assert_eq!(empty.attempt, None);
        assert!(
            !dir.path().join(CREATE_STORE_LABEL).exists(),
            "pendingCreate must not create dir"
        );

        let a1 = attempt(1, "New chat", "proj-1", "agent-1");
        assert_eq!(
            execute_create(dir.path(), &a, CreateAction::Reserve(a1.clone()))
                .expect("reserve")
                .attempt
                .as_ref(),
            Some(&a1)
        );
        // Same ID + identical payload is idempotent; different payload or ID is Stale.
        assert_eq!(
            execute_create(dir.path(), &a, CreateAction::Reserve(a1.clone()))
                .expect("idempotent reserve")
                .attempt
                .as_ref(),
            Some(&a1)
        );
        let mut altered = a1.clone();
        altered.title = "Changed".to_owned();
        assert_eq!(
            execute_create(dir.path(), &a, CreateAction::Reserve(altered)),
            Err(Error::Stale)
        );
        let a2 = attempt(2, "New chat", "proj-1", "agent-1");
        assert_eq!(
            execute_create(dir.path(), &a, CreateAction::Reserve(a2.clone())),
            Err(Error::Stale)
        );

        // Simulated restart and cross-owner isolation.
        assert_eq!(
            execute_create(dir.path(), &a, CreateAction::Pending)
                .expect("reopen pending")
                .attempt
                .as_ref(),
            Some(&a1)
        );
        assert_eq!(
            execute_create(dir.path(), &b, CreateAction::Pending)
                .expect("bob pending")
                .attempt,
            None
        );

        // Forget with mismatched ID leaves existing intact; matching ID removes it; missing is idempotent.
        assert_eq!(
            execute_create(dir.path(), &a, CreateAction::Forget(a2.session_id.clone()),)
                .expect("mismatch forget")
                .attempt
                .as_ref(),
            Some(&a1)
        );
        assert_eq!(
            execute_create(dir.path(), &a, CreateAction::Forget(a1.session_id.clone()),)
                .expect("forget")
                .attempt,
            None
        );
        assert_eq!(
            execute_create(dir.path(), &a, CreateAction::Forget(a1.session_id.clone()),)
                .expect("idempotent forget")
                .attempt,
            None
        );
        assert_eq!(
            execute_create(dir.path(), &a, CreateAction::Pending)
                .expect("post-forget pending")
                .attempt,
            None
        );
    }

    #[test]
    fn pending_create_rejects_invalid_inputs_corruption_and_symlinks() {
        let dir = tempfile::tempdir().expect("temp dir");
        let a = scope("local:alice", "lw_alpha", "m_1");

        let mut bad_uuid = attempt(3, "Title", "proj-1", "agent-1");
        bad_uuid.session_id = uuid::Uuid::from_u128(3).to_string(); // version 0, not v4
        assert_eq!(
            execute_create(dir.path(), &a, CreateAction::Reserve(bad_uuid)),
            Err(Error::InvalidRequest)
        );
        assert_eq!(
            execute_create(
                dir.path(),
                &a,
                CreateAction::Reserve(attempt(4, " padded ", "p", "a"))
            ),
            Err(Error::InvalidRequest)
        );
        assert_eq!(
            execute_create(
                dir.path(),
                &a,
                CreateAction::Reserve(attempt(5, "", "p", "a"))
            ),
            Err(Error::InvalidRequest)
        );
        assert_eq!(
            execute_create(
                dir.path(),
                &a,
                CreateAction::Forget("not-a-uuid".to_owned())
            ),
            Err(Error::InvalidRequest)
        );

        let root = dir.path().join(CREATE_STORE_LABEL).join(STORE_VERSION_DIR);
        fs::create_dir_all(&root).expect("mkdir");
        let path = local_file::json_path(&root, &a.digest_hex().expect("digest"));
        fs::write(&path, b"{bad").expect("write corrupt");
        assert_eq!(
            execute_create(dir.path(), &a, CreateAction::Pending),
            Err(Error::Unconfirmed)
        );

        #[cfg(unix)]
        {
            fs::remove_file(&path).expect("rm corrupt");
            let target = dir.path().join("outside-create.json");
            fs::write(&target, b"{}").expect("write outside");
            std::os::unix::fs::symlink(&target, &path).expect("symlink");
            assert_eq!(
                execute_create(dir.path(), &a, CreateAction::Pending),
                Err(Error::Unauthorized)
            );
        }
    }
}
