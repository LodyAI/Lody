//! One observed session. No caller-provided machine or user enters this module.
#[path = "cloud_send.rs"]
mod send;

use super::{DesktopWindow, NextCloudReader, SessionMachineRecord, denied, stale};
use crate::desktop_workspace::{
    NextRoostPage,
    access::{AuthorizedSession, SessionAccess},
};
use lody_ports::{PortError, PortErrorKind, PortResult, SessionId};
use std::{
    collections::HashMap,
    sync::{Arc, OnceLock},
};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

const MAX_TAIL_READS: usize = 3;

/// Some standalone Rust sessions predate the Meta discriminator. For those
/// sessions only, a real local Roost revision or physical rows can establish
/// the read path. An empty room alone cannot distinguish a legacy Loro chat.
fn check_roost_backend(backend: Option<&str>, tail: Option<&NextRoostPage>) -> PortResult<()> {
    let supported = match backend {
        Some(value) => value.trim() == "roost",
        None => tail
            .is_none_or(|page| page.revision != 0 || page.scanned != 0 || !page.entries.is_empty()),
    };
    if !supported {
        return Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            "cloud_history_backend_unavailable",
        ));
    }
    Ok(())
}

/// Only these fields participate in the read grant and history routing.
/// Commands and continuations still require the exact observed revision.
#[derive(PartialEq, Eq)]
struct Binding {
    row: SessionMachineRecord,
    backend: Option<String>,
    archived: bool,
}

struct Snapshot {
    revision: u64,
    roost_revision: u64,
    changes: watch::Receiver<()>,
}

pub struct NextCloudHistory {
    reader: NextCloudReader,
    session: SessionId,
    machine: String,
    binding: Binding,
    changes: watch::Receiver<()>,
    snapshot: OnceLock<Snapshot>,
    stop: CancellationToken,
}

impl Drop for NextCloudHistory {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

impl NextCloudReader {
    fn history_binding(&self, session: &SessionId) -> PortResult<(u64, Binding)> {
        let (revision, fields) = self.meta.session(&session.0)?;
        let fields = fields.ok_or_else(denied)?;
        if fields.get("isDeleted").is_some_and(|v| v != false) {
            return Err(denied());
        }
        let row = SessionMachineRecord::from_meta_fields(session.0.clone(), &fields);
        let backend = fields
            .get("historyBackend")
            .filter(|v| !v.is_null())
            .map(|v| v.as_str().map(str::to_owned).ok_or_else(denied))
            .transpose()?;
        let archived = fields.get("isArchived").is_some_and(|v| v == true);
        Ok((
            revision,
            Binding {
                row,
                backend,
                archived,
            },
        ))
    }

    /// Opening a history never enumerates the workspace. Read the selected
    /// header directly and reapply the same restrictions as the list.
    async fn authorize_history(
        &self,
        session: &SessionId,
        machine: &str,
    ) -> PortResult<(Arc<DesktopWindow>, AuthorizedSession, (u64, Binding))> {
        let window = self.ready()?;
        window.next_cloud_identity(&self.server, &self.user).await?;
        let (_, binding) = self.history_binding(session)?;
        let row = &binding.row;
        if row.machine_id.as_deref() != Some(machine) || row.user_id.as_ref() != Some(&self.user.0)
        {
            return Err(denied());
        }
        let target = HashMap::from([(session.0.clone(), row.clone())]);
        let visibility = self
            .fetch_visibility(
                &window,
                &std::collections::HashSet::from([machine.to_owned()]),
            )
            .await?;
        if super::visible_in(&self.workspace, &self.user, &visibility, &target).is_empty() {
            return Err(denied());
        }
        let allowed = window
            .authorize_roost_session(self.workspace.clone(), session.clone(), SessionAccess::Read)
            .await?;
        window.next_cloud_identity(&self.server, &self.user).await?;
        self.ready()?;
        let checked = self.history_binding(session)?;
        if binding != checked.1 {
            return Err(denied());
        }
        Ok((window, allowed, checked))
    }

    pub async fn history(
        &self,
        session: SessionId,
        machine: &str,
        stop: CancellationToken,
    ) -> PortResult<NextCloudHistory> {
        let (window, allowed, (_, binding)) = self.authorize_history(&session, machine).await?;
        check_roost_backend(binding.backend.as_deref(), None)?;
        let changes = window
            .cloud_roost_observe(&allowed, stop.clone(), self.encrypted.is_some())
            .await?;
        Ok(NextCloudHistory {
            reader: self.clone(),
            session,
            machine: machine.to_owned(),
            binding,
            changes,
            snapshot: OnceLock::new(),
            stop,
        })
    }
}

impl NextCloudHistory {
    /// A stable page may already have a later update pending. Only the
    /// initial tail may be published under this weaker freshness condition.
    pub fn tail_authorized(&self) -> bool {
        !self.stop.is_cancelled()
            && self.changes.has_changed().is_ok()
            && self.reader.ready().is_ok()
            && self
                .reader
                .history_binding(&self.session)
                .is_ok_and(|(_, row)| row == self.binding)
    }

    pub fn current(&self) -> bool {
        let Some(snapshot) = self.snapshot.get() else {
            return false;
        };
        matches!(snapshot.changes.has_changed(), Ok(false))
            && !self.stop.is_cancelled()
            && self.reader.ready().is_ok()
            && self
                .reader
                .meta
                .session_changed_since(snapshot.revision, Some(&self.session.0))
                .is_ok_and(|(_, changed)| !changed)
    }

    pub async fn changed(&self) {
        let Some(snapshot) = self.snapshot.get() else {
            return;
        };
        let mut revision = snapshot.revision;
        let mut changes = snapshot.changes.clone();
        while self.current() {
            tokio::select! {
                () = self.stop.cancelled() => return,
                _ = changes.changed() => return,
                change = self.reader.meta.changed(revision) => {
                    if change.is_err() {
                        return;
                    }
                    revision = self.reader.meta.revision();
                }
            }
        }
    }

    pub async fn verify(&self) -> PortResult<()> {
        self.reader
            .authorize_history(&self.session, &self.machine)
            .await?;
        if !self.current() {
            return Err(stale());
        }
        Ok(())
    }

    pub async fn page(
        &self,
        reverse: bool,
        boundary: Option<&str>,
        limit: usize,
    ) -> PortResult<NextRoostPage> {
        let tail = reverse && boundary.is_none();
        if !tail && !self.current() {
            return Err(stale());
        }
        let (window, session, (_, binding)) = self
            .reader
            .authorize_history(&self.session, &self.machine)
            .await?;
        if binding != self.binding {
            return Err(denied());
        }
        let encrypted = self.reader.encrypted.is_some();
        if !tail {
            let page = window
                .cloud_roost_page(
                    &session,
                    reverse,
                    boundary,
                    limit,
                    encrypted,
                    &self.stop,
                    &self.reader.authority,
                    Some(self.snapshot.get().ok_or_else(stale)?.roost_revision),
                )
                .await?
                .ok_or_else(stale)?;
            self.verify().await?;
            return Ok(page);
        }
        // Only a proven cursor advance within the bounded tail read can
        // discard a torn page. No error, continuation or command is retried.
        for _ in 0..MAX_TAIL_READS {
            if !self.tail_authorized() {
                return Err(stale());
            }
            let mut changes = self.changes.clone();
            drop(changes.borrow_and_update());
            let Some(page) = window
                .cloud_roost_page(
                    &session,
                    true,
                    None,
                    limit,
                    encrypted,
                    &self.stop,
                    &self.reader.authority,
                    None,
                )
                .await?
            else {
                continue;
            };
            let (_, _, (revision, checked)) = self
                .reader
                .authorize_history(&self.session, &self.machine)
                .await?;
            if checked != self.binding || !self.tail_authorized() {
                return Err(denied());
            }
            check_roost_backend(checked.backend.as_deref(), Some(&page))?;
            // Never consume a wake after the page read. historyWait must
            // immediately invalidate that page if a newer turn has arrived.
            self.snapshot
                .set(Snapshot {
                    revision,
                    roost_revision: page.revision,
                    changes,
                })
                .map_err(|_| stale())?;
            return Ok(page);
        }
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "cloud_tail_moving",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn implicit_roost_requires_a_real_room_and_explicit_loro_never_uses_it() {
        let mut tail = NextRoostPage {
            entries: Vec::new(),
            scanned: 0,
            more: false,
            continuation: None,
            partial: true,
            revision: 0,
        };
        assert_eq!(
            check_roost_backend(None, Some(&tail)).unwrap_err().kind(),
            PortErrorKind::CapabilityUnavailable
        );
        assert!(check_roost_backend(Some("roost"), Some(&tail)).is_ok());
        tail.revision = 10;
        assert!(check_roost_backend(None, Some(&tail)).is_ok());
        assert!(check_roost_backend(Some("loro"), Some(&tail)).is_err());
        tail.revision = 0;
        tail.scanned = 1;
        assert!(check_roost_backend(None, Some(&tail)).is_ok());
    }
}
