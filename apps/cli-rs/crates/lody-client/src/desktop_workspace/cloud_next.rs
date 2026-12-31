//! Read-only desktop cloud projection. Directory lookups never open a room.
//! An explicit open shares the runtime's namespace with other desktop windows,
//! while dropping this reader releases only its projection and subscriptions.
#[path = "cloud_create.rs"]
mod create;
#[path = "cloud_encrypted.rs"]
mod encrypted;
#[path = "cloud_history.rs"]
mod history;
#[path = "cloud_index.rs"]
mod index;
pub use history::NextCloudHistory;

use super::{
    DesktopWindow, NextMeta,
    access::{DESKTOP_WINDOW_ACCESS, WorkspaceAccessMode},
    visibility::{ResolvedVisibility, SessionMachineRecord},
};
use lody_core::ServerId;
#[cfg(test)]
use lody_core::WorkspaceVisibilityFacts;
use lody_ports::{
    PlatformCapability, PortError, PortErrorKind, PortResult, UserId, WorkspaceId,
    WorkspaceSecurityMode, names_local_workspace,
};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Weak},
};
use tokio::sync::watch;

/// No raw Meta, repository, history or mutation handle leaves this projection.
#[derive(Clone)]
pub struct NextCloudReader {
    window: Weak<DesktopWindow>,
    meta: NextMeta,
    index: Arc<index::CloudIndex>,
    server: ServerId,
    user: UserId,
    workspace: WorkspaceId,
    authority: watch::Receiver<u64>,
    encrypted: Option<Arc<encrypted::Authorization>>,
}

pub struct NextCloudPage {
    pub revision: u64,
    pub visibility: [u8; 32],
    /// Session, title, verified machine. The last value stays inside Rust.
    pub titles: Vec<(String, String, String)>,
    pub next: Option<usize>,
}

const FIRST_PAGE_MAX_RETRIES: usize = 2;

enum AttemptError {
    /// Local Meta revision moved without an authorization failure.
    /// Safe to retry only on the first page within `FIRST_PAGE_MAX_RETRIES`.
    RevisionMoved,
    /// Authorization failure, stale continuation, or non-retryable error.
    Fatal(PortError),
}

fn denied() -> PortError {
    PortError::new(PortErrorKind::Forbidden, "cloud_reader_unverified")
}

fn stale() -> PortError {
    PortError::new(PortErrorKind::Conflict, "cloud_reader_stale")
}

fn busy() -> PortError {
    PortError::new(PortErrorKind::Unavailable, "cloud_reader_busy")
}

fn finish_attempt(
    offset: usize,
    attempt: usize,
    max_retries: usize,
    err: AttemptError,
) -> Option<PortError> {
    let budget = if offset == 0 { max_retries } else { 0 };
    match err {
        AttemptError::Fatal(e) => Some(e),
        AttemptError::RevisionMoved if attempt < budget => None,
        AttemptError::RevisionMoved => Some(if offset == 0 { busy() } else { stale() }),
    }
}

async fn run_page_attempts<T, F, Fut>(
    offset: usize,
    max_retries: usize,
    mut attempt_fn: F,
) -> PortResult<T>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, AttemptError>>,
{
    let budget = if offset == 0 { max_retries } else { 0 };
    for attempt in 0..=budget {
        match attempt_fn().await {
            Ok(page) => return Ok(page),
            Err(err) => {
                if let Some(fatal) = finish_attempt(offset, attempt, max_retries, err) {
                    return Err(fatal);
                }
            }
        }
    }
    Err(if offset == 0 { busy() } else { stale() })
}

impl DesktopWindow {
    /// Couples outstanding directory and admission reads to the same access
    /// invalidations as desktop document observations, without opening a room.
    pub fn next_cloud_access_changes(&self) -> tokio::sync::watch::Receiver<u64> {
        self.subscribe_access_changes()
    }

    /// A directory row alone never establishes plaintext eligibility. Keep the
    /// engine's retained encrypted identity authoritative, including on reconnect.
    pub fn next_cloud_mode(&self, workspace: &WorkspaceId) -> WorkspaceSecurityMode {
        let runtime = self.runtime();
        if self.closed_token().is_cancelled() || runtime.is_local_only_workspace(workspace) {
            return WorkspaceSecurityMode::Unknown;
        }
        runtime.e2ee_engine().workspace_security_mode(workspace)
    }

    /// An explicit access check may resolve an unopened workspace after the
    /// host verifies its descriptor, retained identity and live owner. This
    /// shared operation must not own a window or attach a content remote.
    pub fn next_cloud_resolve_mode(
        &self,
        server: &ServerId,
        user: &UserId,
        workspace: &WorkspaceId,
    ) -> impl Future<Output = PortResult<()>> + Send + use<> {
        let runtime = Arc::downgrade(self.runtime());
        let (server, user, workspace) = (server.clone(), user.clone(), workspace.clone());
        async move {
            let runtime = runtime.upgrade().ok_or_else(denied)?;
            let backend = runtime.control_backend();
            if names_local_workspace(&workspace.0)
                || runtime.is_local_only_workspace(&workspace)
                || runtime.read_only_offline()
                || backend.profile().server_id != server
                || backend.auth_and_access().current_user_id().await?.as_ref() != Some(&user)
                || !Arc::ptr_eq(&backend, &runtime.control_backend())
            {
                return Err(denied());
            }
            runtime
                .e2ee_engine()
                .resolve_unknown_mode(&workspace)
                .await?;
            if !runtime.verified_plain_workspace(&workspace)
                || !Arc::ptr_eq(&backend, &runtime.control_backend())
            {
                return Err(denied());
            }
            Ok(())
        }
    }

    /// Match the runtime's authenticated principal to an independently verified
    /// host session. Never accept an offline cached identity for this path.
    pub async fn next_cloud_identity(&self, server: &ServerId, user: &UserId) -> PortResult<()> {
        let backend = self.runtime().control_backend();
        if self.closed_token().is_cancelled()
            || &backend.profile().server_id != server
            || !backend.profile().supports(PlatformCapability::CloudSync)
            || backend.auth_and_access().current_user_id().await?.as_ref() != Some(user)
            || !Arc::ptr_eq(&backend, &self.runtime().control_backend())
        {
            return Err(denied());
        }
        self.access.reconcile_account(Some(&user.0));
        Ok(())
    }

    /// The app-server validates the catalog, retained binding, live role and
    /// descriptor first. Resolve new mode pins only through the existing engine.
    pub async fn next_cloud_open(
        self: &Arc<Self>,
        server: &ServerId,
        user: &UserId,
        workspace: &WorkspaceId,
    ) -> PortResult<NextCloudReader> {
        if names_local_workspace(&workspace.0) || self.runtime().read_only_offline() {
            return Err(denied());
        }
        self.next_cloud_identity(server, user).await?;
        let authority = self.subscribe_access_changes();
        let runtime = self.runtime();
        if self.next_cloud_mode(workspace) == WorkspaceSecurityMode::Unknown {
            runtime
                .e2ee_engine()
                .resolve_unknown_mode(workspace)
                .await?;
        }
        if self.next_cloud_mode(workspace) != WorkspaceSecurityMode::Plaintext
            || authority.has_changed().unwrap_or(true)
        {
            return Err(denied());
        }
        match self.resolve_workspace_access_mode(workspace).await? {
            WorkspaceAccessMode::PlaintextCloud { account_id, .. } if account_id == user.0 => {}
            _ => return Err(denied()),
        }
        // Same path as desktopWorkspace.available. No catalog attachment,
        // active selection change, role override or daemon ownership change.
        runtime.ensure_workspace_connected(workspace, None).await?;
        if !runtime.workspace_remote_attached(workspace)
            || self.next_cloud_mode(workspace) != WorkspaceSecurityMode::Plaintext
            || authority.has_changed().unwrap_or(true)
        {
            return Err(denied());
        }
        let meta = self.next_meta(workspace).await?;
        let reader = NextCloudReader {
            window: Arc::downgrade(self),
            meta,
            index: Arc::new(index::CloudIndex::new()),
            server: server.clone(),
            user: user.clone(),
            workspace: workspace.clone(),
            authority,
            encrypted: None,
        };
        reader.ready()?;
        Ok(reader)
    }
}

impl NextCloudReader {
    fn ready(&self) -> PortResult<Arc<DesktopWindow>> {
        let window = self.window.upgrade().ok_or_else(denied)?;
        let runtime = window.runtime();
        let mode = window.next_cloud_mode(&self.workspace);
        let authorized = match &self.encrypted {
            Some(access) => access.current(&mode),
            None => mode == WorkspaceSecurityMode::Plaintext,
        };
        if self.authority.has_changed().unwrap_or(true)
            || !self.meta.is_ready()
            || runtime.read_only_offline()
            || runtime.is_workspace_receive_halted(&self.workspace)
            || runtime.control_backend().profile().server_id != self.server
            || !runtime.workspace_remote_attached(&self.workspace)
            || !authorized
        {
            return Err(denied());
        }
        Ok(window)
    }

    async fn fetch_visibility(
        &self,
        window: &DesktopWindow,
        wanted: &HashSet<String>,
    ) -> PortResult<ResolvedVisibility> {
        if let Some(access) = &self.encrypted {
            let wanted_refs: HashSet<&str> = wanted.iter().map(String::as_str).collect();
            return access.visibility(window, &wanted_refs).await;
        }
        let backend = window.runtime().control_backend();
        let facts = backend
            .workspace_visibility()
            .ok_or_else(denied)?
            .fetch_workspace_visibility(&self.workspace)
            .await?;
        Ok(ResolvedVisibility::from_cloud_facts(
            &self.user.0,
            &self.workspace.0,
            &facts,
        ))
    }

    fn collect_titles(
        &self,
        revision: u64,
        slice: Vec<(String, String)>,
    ) -> Result<Vec<(String, String, String)>, AttemptError> {
        let mut titles = Vec::with_capacity(slice.len());
        for (id, machine) in slice {
            let (at, fields) = self.meta.session(&id).map_err(AttemptError::Fatal)?;
            if at != revision {
                return Err(AttemptError::RevisionMoved);
            }
            let fields = fields.ok_or(AttemptError::RevisionMoved)?;
            let title = fields
                .get("title")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&id);
            let title = title.chars().take(128).collect();
            titles.push((id, title, machine));
        }
        Ok(titles)
    }

    async fn page_attempt(
        &self,
        offset: usize,
        limit: usize,
    ) -> Result<NextCloudPage, AttemptError> {
        let window = self.ready().map_err(AttemptError::Fatal)?;
        window
            .next_cloud_identity(&self.server, &self.user)
            .await
            .map_err(AttemptError::Fatal)?;
        let (revision, wanted) = self
            .index
            .sync(&self.meta, &self.user)
            .map_err(AttemptError::Fatal)?;
        // Always re-fetch visibility on every attempt so a concurrent member or
        // machine revocation during a RevisionMoved retry is never masked.
        let resolved = self
            .fetch_visibility(&window, &wanted)
            .await
            .map_err(AttemptError::Fatal)?;
        self.ready().map_err(AttemptError::Fatal)?;
        if self.meta.revision() != revision {
            return Err(AttemptError::RevisionMoved);
        }
        let (visibility, slice, next) = match self.index.page_slice(
            revision,
            &self.workspace,
            &self.user,
            &resolved,
            offset,
            limit,
        ) {
            Ok(out) => out,
            Err(err) if offset == 0 && err.kind == PortErrorKind::Conflict => {
                return Err(AttemptError::RevisionMoved);
            }
            Err(err) => return Err(AttemptError::Fatal(err)),
        };
        let titles = self.collect_titles(revision, slice)?;
        window
            .next_cloud_identity(&self.server, &self.user)
            .await
            .map_err(AttemptError::Fatal)?;
        self.ready().map_err(AttemptError::Fatal)?;
        if self.meta.revision() != revision {
            return Err(AttemptError::RevisionMoved);
        }
        if let Some(access) = &self.encrypted {
            let wanted_refs: HashSet<&str> = wanted.iter().map(String::as_str).collect();
            access
                .record_list(revision, &wanted_refs, &resolved, visibility)
                .map_err(AttemptError::Fatal)?;
        }
        Ok(NextCloudPage {
            revision,
            visibility,
            titles,
            next,
        })
    }

    /// Recompute authorization over the complete set via the incremental Meta
    /// index. Apply pagination only afterwards. On `offset == 0`, coalesce at
    /// most `FIRST_PAGE_MAX_RETRIES` pure local Meta revision moves (at most 3
    /// attempts total, re-fetching visibility on every attempt; returns
    /// `Unavailable`/`busy` under persistent churn). Continuations fail strictly
    /// with `Conflict`/`stale`, and authorization failures never retry.
    pub async fn page(&self, offset: usize, limit: usize) -> PortResult<NextCloudPage> {
        if !(1..=40).contains(&limit) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid cloud page size",
            ));
        }
        run_page_attempts(offset, FIRST_PAGE_MAX_RETRIES, || {
            self.page_attempt(offset, limit)
        })
        .await
    }

    /// The idle list shares the workspace's existing Meta observation. Machine
    /// revocation need not change a Meta document, so it also needs the same
    /// bounded authorization renewal as a visible history.
    pub async fn sessions_wait(
        &self,
        revision: u64,
        visibility: [u8; 32],
    ) -> PortResult<(u64, bool)> {
        if self.encrypted.is_some() {
            return Err(denied());
        }
        self.ready()?;
        let mut authority = self.authority.clone();
        let changed = async {
            let mut at = revision;
            loop {
                self.meta.changed(at).await?;
                let (current, touched) = self.meta.session_changed_since(at, None)?;
                if touched {
                    return Ok::<(), PortError>(());
                }
                at = current;
            }
        };
        tokio::select! {
            biased;
            _ = authority.changed() => return Err(denied()),
            () = tokio::time::sleep(std::time::Duration::from_secs(5)) => {}
            result = changed => result?,
        }
        let window = self.ready()?;
        window.next_cloud_identity(&self.server, &self.user).await?;
        let resolved = self.fetch_visibility(&window, &HashSet::new()).await?;
        window.next_cloud_identity(&self.server, &self.user).await?;
        self.ready()?;
        let (checked, current) =
            self.index
                .sync_and_hash(&self.meta, &self.workspace, &self.user, &resolved)?;
        Ok((checked, current != visibility))
    }
}

/// Only the authorized session-to-machine bindings affect this fingerprint.
/// Changes to titles, active turns and latest-message pointers are content.
fn bindings(
    ids: &[String],
    records: &HashMap<String, SessionMachineRecord>,
) -> PortResult<[u8; 32]> {
    let mut hash = Sha256::new();
    for id in ids {
        let machine = records
            .get(id)
            .and_then(|row| row.machine_id.as_deref())
            .ok_or_else(denied)?;
        for field in [id.as_str(), machine] {
            hash.update((field.len() as u64).to_be_bytes());
            hash.update(field.as_bytes());
        }
    }
    Ok(hash.finalize().into())
}

#[cfg(test)]
fn visible_ids(
    workspace: &WorkspaceId,
    user: &UserId,
    facts: &WorkspaceVisibilityFacts,
    records: &HashMap<String, SessionMachineRecord>,
) -> Vec<String> {
    let visibility = ResolvedVisibility::from_cloud_facts(&user.0, &workspace.0, facts);
    visible_in(workspace, user, &visibility, records)
}

fn visible_in(
    workspace: &WorkspaceId,
    user: &UserId,
    visibility: &ResolvedVisibility,
    records: &HashMap<String, SessionMachineRecord>,
) -> Vec<String> {
    let own: Vec<_> = records
        .values()
        .filter(|record| {
            // An author field in shared Meta is never proof of machine ownership.
            // Restrict this first projection to the caller's control-plane machines.
            record.user_id.as_ref() == Some(&user.0)
                && record
                    .machine_id
                    .as_ref()
                    .is_some_and(|id| !id.is_empty() && visibility.owned_machine_ids.contains(id))
                && record.parent_session_id.is_none()
                && record.id.as_deref().is_some_and(|id| {
                    id.len() <= 256
                        && !id.contains(['/', '\\'])
                        && !id.chars().any(char::is_control)
                })
        })
        .cloned()
        .collect();
    let allowed = DesktopWindow::readable_with_visibility(
        workspace,
        &own,
        records,
        DESKTOP_WINDOW_ACCESS,
        None,
        &user.0,
        visibility,
    );
    let mut ids: Vec<_> = allowed.into_iter().collect();
    ids.sort_unstable();
    ids
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_core::VisibleMachineRecord;
    use serde_json::json;

    #[test]
    fn encrypted_list_retains_turn_updates_but_loses_reassigned_or_hidden_sessions() {
        let ws = WorkspaceId("workspace".to_owned());
        let user = UserId("alice".to_owned());
        let mut vis = ResolvedVisibility::default();
        vis.owned_machine_ids
            .extend(["first".to_owned(), "second".to_owned()]);
        let snapshot = |fields: serde_json::Value| {
            let record = SessionMachineRecord::from_meta_fields(
                "session".to_owned(),
                fields.as_object().unwrap(),
            );
            let rows = HashMap::from([("session".to_owned(), record)]);
            bindings(&visible_in(&ws, &user, &vis, &rows), &rows).unwrap()
        };
        let mut row = json!({"machineId":"first", "userId":"alice", "title":"before"});
        let original = snapshot(row.clone());
        row["title"] = json!("updated");
        row["latestUserMsgId"] = json!("input");
        row["processingUserMsgId"] = json!("input");
        assert_eq!(snapshot(row.clone()), original);
        for (key, value) in [
            ("machineId", "second"),
            ("machineId", "unowned"),
            ("userId", "another"),
            ("parentSessionId", "parent"),
        ] {
            let mut rebound = row.clone();
            rebound[key] = json!(value);
            assert_ne!(snapshot(rebound), original);
        }
        assert_ne!(bindings(&[], &HashMap::new()).unwrap(), original);
    }

    #[test]
    fn shared_meta_cannot_invent_identity_or_keep_a_revoked_machine_visible() {
        let ws = WorkspaceId("workspace".to_owned());
        let user = UserId("alice".to_owned());
        let mut records = HashMap::new();
        for (id, machine, author) in [
            ("own", "mine", "alice"),
            ("private-team", "mine", "bob"),
            ("spoofed", "unlisted", "alice"),
            ("shared", "shared", "alice"),
            (
                "ps1_00000000000000000000000000000000_hidden",
                "mine",
                "alice",
            ),
        ] {
            let fields = json!({"machineId":machine,"userId":author});
            records.insert(
                id.to_owned(),
                SessionMachineRecord::from_meta_fields(id.to_owned(), fields.as_object().unwrap()),
            );
        }
        let mut facts = WorkspaceVisibilityFacts {
            machines: ["mine", "shared"]
                .into_iter()
                .map(|id| VisibleMachineRecord {
                    machine_id: id.to_owned(),
                    owner_user_id: if id == "mine" { "alice" } else { "bob" }.to_owned(),
                    shared_with_team: true,
                    updated_at: 100,
                })
                .collect(),
            local_projects: Vec::new(),
            session_access: Vec::new(),
        };
        assert_eq!(visible_ids(&ws, &user, &facts, &records), ["own"]);
        facts.machines.clear();
        assert!(visible_ids(&ws, &user, &facts, &records).is_empty());
    }

    #[tokio::test]
    async fn first_page_retries_reverify_every_attempt_and_respect_bounds() {
        let mut attempts = 0usize;
        let out = run_page_attempts(0, FIRST_PAGE_MAX_RETRIES, || {
            attempts += 1;
            let cur = attempts;
            async move {
                if cur == 1 {
                    Err(AttemptError::RevisionMoved)
                } else {
                    Ok(cur)
                }
            }
        })
        .await;
        assert_eq!(out.unwrap(), 2);
        assert_eq!(attempts, 2);

        // Persistent moves stop after exactly 1 + FIRST_PAGE_MAX_RETRIES (= 3) attempts.
        let mut churn = 0usize;
        let err = run_page_attempts::<(), _, _>(0, FIRST_PAGE_MAX_RETRIES, || {
            churn += 1;
            async move { Err(AttemptError::RevisionMoved) }
        })
        .await
        .unwrap_err();
        assert_eq!(err.kind, PortErrorKind::Unavailable);
        assert_eq!(churn, FIRST_PAGE_MAX_RETRIES + 1);
        assert_eq!(churn, 3);

        // Continuations never retry and return Conflict (stale).
        let mut cont = 0usize;
        let err = run_page_attempts::<(), _, _>(40, FIRST_PAGE_MAX_RETRIES, || {
            cont += 1;
            async move { Err(AttemptError::RevisionMoved) }
        })
        .await
        .unwrap_err();
        assert_eq!(err.kind, PortErrorKind::Conflict);
        assert_eq!(cont, 1);

        // Fatal authorization errors never retry even at offset 0.
        let mut auth = 0usize;
        let err = run_page_attempts::<(), _, _>(0, FIRST_PAGE_MAX_RETRIES, || {
            auth += 1;
            async move { Err(AttemptError::Fatal(denied())) }
        })
        .await
        .unwrap_err();
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(auth, 1);
    }
}
