//! Plaintext creation is authorized independently of history observation.
//! Project paths, credentials and provider commands stay on the target machine.
use super::{DesktopWindow, NextCloudReader, ResolvedVisibility, denied, stale};
use crate::{
    desktop_workspace::access::SessionAccess,
    rpc::cloud_create::{Access, Choices, Proof},
    runtime::LodyClientRuntime,
};
use lody_mobile_projection::validate_uuid_like;
use lody_ports::{PortError, PortErrorKind, PortResult, SessionId};
use parking_lot::Mutex;
use std::{
    collections::{BTreeSet, VecDeque},
    sync::{Arc, OnceLock, Weak},
};

struct Authorized {
    window: Arc<DesktopWindow>,
    machines: BTreeSet<String>,
}

impl Authorized {
    fn access<'a>(&'a self, reader: &'a NextCloudReader) -> Access<'a> {
        Access {
            runtime: self.window.runtime(),
            ws: &reader.workspace,
            owner: &reader.user.0,
            machines: &self.machines,
        }
    }
}

// The old Roost index does not capture the original deployment and route.
// Keep only an immutable binding and the input digest, never draft text.
// Eviction/restart means unknown, not permission to submit a second time.
struct Record {
    runtime: Weak<LodyClientRuntime>,
    server: String,
    user: String,
    workspace: String,
    session: String,
    input: String,
    proof: Proof,
}

fn records() -> &'static Mutex<VecDeque<Record>> {
    static RECORDS: OnceLock<Mutex<VecDeque<Record>>> = OnceLock::new();
    RECORDS.get_or_init(Mutex::default)
}

impl NextCloudReader {
    async fn creation_authority(&self, write: bool) -> PortResult<Authorized> {
        if self.encrypted.is_some() {
            return Err(denied());
        }
        let window = self.ready()?;
        window.next_cloud_identity(&self.server, &self.user).await?;
        let runtime = window.runtime();
        if !runtime.verified_plain_workspace(&self.workspace)
            || !runtime.namespace_has_remote(&self.workspace)
        {
            return Err(denied());
        }
        if write {
            if runtime.workspace_read_only_for(&self.workspace)
                || runtime.host_bridge_ref().remote_machine_rpc().is_none()
            {
                return Err(denied());
            }
            window.authorize_workspace_write(&self.workspace).await?;
        }
        let facts = runtime
            .control_backend()
            .workspace_visibility()
            .ok_or_else(denied)?
            .fetch_workspace_visibility(&self.workspace)
            .await?;
        let visible = ResolvedVisibility::from_cloud_facts(&self.user.0, &self.workspace.0, &facts);
        let machines = visible
            .owned_machine_ids
            .into_iter()
            .filter(|id| {
                facts
                    .machines
                    .iter()
                    .filter(|row| row.machine_id == *id)
                    .all(|row| row.owner_user_id == self.user.0)
            })
            .collect();
        self.ready()?;
        Ok(Authorized { window, machines })
    }

    pub async fn cloud_create_options(&self) -> PortResult<Choices> {
        let grant = self.creation_authority(true).await?;
        let backend = grant.window.runtime().control_backend();
        let choices = grant.access(self).options().await?;
        if !Arc::ptr_eq(&backend, &grant.window.runtime().control_backend()) {
            return Err(stale());
        }
        grant
            .window
            .next_cloud_identity(&self.server, &self.user)
            .await?;
        self.ready()?;
        Ok(choices)
    }

    fn remember_creation(
        &self,
        grant: &Authorized,
        session: &str,
        input: &str,
        proof: Proof,
    ) -> PortResult<()> {
        let mut all = records().lock();
        all.retain(|item| item.runtime.strong_count() != 0);
        if all
            .iter()
            .any(|item| item.session == session || item.input == input)
        {
            return Err(stale());
        }
        if all.len() >= 512 {
            all.pop_front();
        }
        all.push_back(Record {
            runtime: Arc::downgrade(grant.window.runtime()),
            server: self.server.0.clone(),
            user: self.user.0.clone(),
            workspace: self.workspace.0.clone(),
            session: session.to_owned(),
            input: input.to_owned(),
            proof,
        });
        Ok(())
    }

    /// Submits a first-turn creation and, if accepted under the same verified
    /// proof, returns the immutable target machine ID without re-reading the
    /// bounded `records()` ring buffer (preventing eviction races).
    pub async fn cloud_create_submit_target(
        &self,
        session: &str,
        input: &str,
        binding: &str,
        text: &str,
    ) -> PortResult<Option<String>> {
        if !validate_uuid_like(session)
            || !validate_uuid_like(input)
            || session == input
            || text.len() > 8192
            || text.trim().is_empty()
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid cloud creation",
            ));
        }
        let initial = self.creation_authority(true).await?;
        let initial_backend = initial.window.runtime().control_backend();
        let prepared = Box::pin(
            initial
                .access(self)
                .prepare(session, input, binding, text.trim()),
        )
        .await?;
        let writing = self.creation_authority(true).await?;
        if !Arc::ptr_eq(
            &initial_backend,
            &writing.window.runtime().control_backend(),
        ) {
            return Err(stale());
        }
        self.remember_creation(&writing, session, input, prepared.proof.clone())?;
        // Each stage runs at most once. In particular, losing a reply after
        // sealing cannot turn the operation into another catalog publication.
        if !matches!(
            Box::pin(writing.access(self).seal(&prepared)).await,
            Ok(true)
        ) {
            return Ok(None);
        }
        let publishing = self.creation_authority(true).await?;
        if !matches!(
            Box::pin(publishing.access(self).publish(&prepared)).await,
            Ok(true)
        ) {
            return Ok(None);
        }
        self.cloud_create_receipt_with_proof(session, input, Some(prepared.proof))
            .await
    }

    /// Verifies the local creation proof once and, when accepted, returns the
    /// proof-bound machine ID directly so callers never perform a second lookup.
    pub async fn cloud_create_receipt_target(
        &self,
        session: &str,
        input: &str,
    ) -> PortResult<Option<String>> {
        self.cloud_create_receipt_with_proof(session, input, None)
            .await
    }

    async fn cloud_create_receipt_with_proof(
        &self,
        session: &str,
        input: &str,
        known_proof: Option<Proof>,
    ) -> PortResult<Option<String>> {
        let grant = self.creation_authority(false).await?;
        let proof = match known_proof {
            Some(proof) => Some(proof),
            None => {
                let source = Arc::downgrade(grant.window.runtime());
                records()
                    .lock()
                    .iter()
                    .find(|item| {
                        item.runtime.ptr_eq(&source)
                            && item.server == self.server.0
                            && item.user == self.user.0
                            && item.workspace == self.workspace.0
                            && item.session == session
                            && item.input == input
                    })
                    .map(|item| item.proof.clone())
            }
        };
        let Some(proof) = proof else { return Ok(None) };
        if !grant.machines.contains(proof.machine_id()) {
            return Err(denied());
        }
        // Never open a guessed session or initialize a missing control room.
        // If our own verified creation proof exists but local Meta has not
        // arrived yet, report `Unavailable` (mapped to `Busy`) so callers retry
        // `createReceipt` only without resubmitting `createSubmit`.
        let (revision, fields) = self.meta.session(session)?;
        if fields.is_none() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "cloud_create_meta_pending",
            ));
        }
        grant
            .window
            .authorize_roost_session(
                self.workspace.clone(),
                SessionId(session.to_owned()),
                SessionAccess::Read,
            )
            .await?;
        let present = proof.receipt(&grant.access(self)).await?;
        self.ready()?;
        if self.meta.session_changed_since(revision, Some(session))?.1 {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "cloud_create_meta_pending",
            ));
        }
        Ok(present.then(|| proof.machine_id().to_owned()))
    }
}
