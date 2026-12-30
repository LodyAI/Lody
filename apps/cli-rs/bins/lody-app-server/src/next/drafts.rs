//! Per-connection, memory-only composer draft store for Lody Next (`specs/rust-app-server-protocol.zh.md` §10.3).
//!
//! Each `Host` owns its own `drafts: DraftStore` field. Drafts never touch disk,
//! never broadcast across windows, and are wiped on disconnect or revocation.

use super::{Host, wire};
use lody_app_protocol::next::{Error, MESSAGE_BYTES, SessionId, check_size};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

const MAX_SESSION_ID_BYTES: usize = 256;
const MAX_REVISION_BYTES: usize = 64;
/// Raw UTF-8 ceiling kept below half of `MESSAGE_BYTES` so escaped JSON still fits.
const MAX_DRAFT_BODY_BYTES: usize = 32 * 1024;
/// Escaped JSON ceiling for the full response payload inside `MESSAGE_BYTES`.
const MAX_DRAFT_JSON_BYTES: u32 = MESSAGE_BYTES - 1024;
const MAX_DRAFT_SESSIONS: usize = 64;
const MAX_TOTAL_DRAFT_BYTES: usize = 512 * 1024;

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum DraftRequest {
    Load {
        #[serde(rename = "sessionId")]
        session_id: SessionId,
    },
    Save {
        #[serde(rename = "sessionId")]
        session_id: SessionId,
        #[serde(rename = "expectedRevision")]
        expected_revision: String,
        body: String,
    },
    Clear {
        #[serde(rename = "sessionId")]
        session_id: SessionId,
        #[serde(rename = "expectedRevision")]
        expected_revision: String,
    },
}

impl DraftRequest {
    fn session_id(&self) -> &SessionId {
        match self {
            Self::Load { session_id }
            | Self::Save { session_id, .. }
            | Self::Clear { session_id, .. } => session_id,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
enum DraftResponse {
    Ok { revision: String, body: String },
    Saved { revision: String },
    Cleared { revision: String },
    Conflict { revision: String, body: String },
}

#[derive(Clone, Debug)]
struct Entry {
    revision: String,
    body: String,
}

#[derive(Default)]
struct Inner {
    entries: HashMap<String, Entry>,
    total_bytes: usize,
}

/// Private per-connection, memory-only draft map with CAS revisions and hard caps.
#[derive(Default)]
pub(super) struct DraftStore {
    inner: Mutex<Inner>,
}

impl DraftStore {
    /// Drops all drafts held by this connection (called on close/revocation).
    pub(super) fn clear_all(&self) {
        let mut inner = self.inner.lock();
        inner.entries.clear();
        inner.total_bytes = 0;
    }

    fn load(&self, session_id: &SessionId) -> DraftResponse {
        let inner = self.inner.lock();
        match inner.entries.get(&session_id.0) {
            Some(entry) => DraftResponse::Ok {
                revision: entry.revision.clone(),
                body: entry.body.clone(),
            },
            None => DraftResponse::Ok {
                revision: String::new(),
                body: String::new(),
            },
        }
    }

    fn save(
        &self,
        session_id: &SessionId,
        expected_revision: &str,
        body: &str,
    ) -> Result<DraftResponse, Error> {
        validate_body(body)?;
        let mut inner = self.inner.lock();
        if let Some(current) = inner.entries.get(&session_id.0) {
            if current.revision != expected_revision {
                return Ok(DraftResponse::Conflict {
                    revision: current.revision.clone(),
                    body: current.body.clone(),
                });
            }
            let old_len = current.body.len();
            if body.is_empty() {
                inner.entries.remove(&session_id.0);
                inner.total_bytes = inner.total_bytes.saturating_sub(old_len);
                return Ok(DraftResponse::Cleared {
                    revision: String::new(),
                });
            }
            let next_total = inner
                .total_bytes
                .saturating_sub(old_len)
                .checked_add(body.len())
                .ok_or(Error::BudgetTooSmall)?;
            if next_total > MAX_TOTAL_DRAFT_BYTES {
                return Err(Error::BudgetTooSmall);
            }
            let revision = fresh_revision();
            inner.entries.insert(
                session_id.0.clone(),
                Entry {
                    revision: revision.clone(),
                    body: body.to_owned(),
                },
            );
            inner.total_bytes = next_total;
            return Ok(DraftResponse::Saved { revision });
        }

        if !expected_revision.is_empty() {
            return Ok(DraftResponse::Conflict {
                revision: String::new(),
                body: String::new(),
            });
        }
        if body.is_empty() {
            return Ok(DraftResponse::Cleared {
                revision: String::new(),
            });
        }
        if inner.entries.len() >= MAX_DRAFT_SESSIONS {
            return Err(Error::BudgetTooSmall);
        }
        let next_total = inner
            .total_bytes
            .checked_add(body.len())
            .ok_or(Error::BudgetTooSmall)?;
        if next_total > MAX_TOTAL_DRAFT_BYTES {
            return Err(Error::BudgetTooSmall);
        }
        let revision = fresh_revision();
        inner.entries.insert(
            session_id.0.clone(),
            Entry {
                revision: revision.clone(),
                body: body.to_owned(),
            },
        );
        inner.total_bytes = next_total;
        Ok(DraftResponse::Saved { revision })
    }

    fn clear(&self, session_id: &SessionId, expected_revision: &str) -> DraftResponse {
        let mut inner = self.inner.lock();
        let Some(current) = inner.entries.get(&session_id.0) else {
            return if expected_revision.is_empty() {
                DraftResponse::Cleared {
                    revision: String::new(),
                }
            } else {
                DraftResponse::Conflict {
                    revision: String::new(),
                    body: String::new(),
                }
            };
        };
        if current.revision != expected_revision {
            return DraftResponse::Conflict {
                revision: current.revision.clone(),
                body: current.body.clone(),
            };
        }
        let removed_len = current.body.len();
        inner.entries.remove(&session_id.0);
        inner.total_bytes = inner.total_bytes.saturating_sub(removed_len);
        DraftResponse::Cleared {
            revision: String::new(),
        }
    }
}

impl Host {
    /// Handles per-window, memory-only `nextDrafts` (`load` / `save` / `clear`)
    /// after verifying the active owner and session visibility.
    pub(super) async fn drafts(&self, data: Value) -> Result<Value, Error> {
        let req: DraftRequest = serde_json::from_value(data).map_err(|_| Error::InvalidRequest)?;
        validate_session_id(req.session_id())?;
        match &req {
            DraftRequest::Load { .. } => {}
            DraftRequest::Save {
                expected_revision,
                body,
                ..
            } => {
                validate_revision(expected_revision)?;
                validate_body(body)?;
            }
            DraftRequest::Clear {
                expected_revision, ..
            } => {
                validate_revision(expected_revision)?;
            }
        }

        self.verify().await?;
        self.session(req.session_id())?;
        if self.cancel.is_cancelled() {
            return Err(Error::Closed);
        }

        let response = match req {
            DraftRequest::Load { session_id } => self.drafts.load(&session_id),
            DraftRequest::Save {
                session_id,
                expected_revision,
                body,
            } => self.drafts.save(&session_id, &expected_revision, &body)?,
            DraftRequest::Clear {
                session_id,
                expected_revision,
            } => self.drafts.clear(&session_id, &expected_revision),
        };
        wire(response)
    }
}

fn fresh_revision() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

fn validate_session_id(id: &SessionId) -> Result<(), Error> {
    if id.0.is_empty()
        || id.0.len() > MAX_SESSION_ID_BYTES
        || id.0.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn validate_revision(rev: &str) -> Result<(), Error> {
    if rev.len() > MAX_REVISION_BYTES
        || (!rev.is_empty() && !rev.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn validate_body(body: &str) -> Result<(), Error> {
    if body.len() > MAX_DRAFT_BODY_BYTES {
        return Err(Error::BudgetTooSmall);
    }
    let probe = DraftResponse::Ok {
        revision: "0".repeat(32),
        body: body.to_owned(),
    };
    check_size(&probe, MAX_DRAFT_JSON_BYTES)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sid(s: &str) -> SessionId {
        SessionId(s.to_string())
    }

    #[test]
    fn windows_are_isolated_and_clear_all_wipes_memory() {
        let win_a = DraftStore::default();
        let win_b = DraftStore::default();
        let session = sid("s1");

        let rev_a = match win_a.save(&session, "", "alpha").expect("save a") {
            DraftResponse::Saved { revision } => revision,
            other => panic!("unexpected {other:?}"),
        };
        let rev_b = match win_b.save(&session, "", "beta").expect("save b") {
            DraftResponse::Saved { revision } => revision,
            other => panic!("unexpected {other:?}"),
        };
        assert_eq!(
            win_a.load(&session),
            DraftResponse::Ok {
                revision: rev_a,
                body: "alpha".to_string(),
            }
        );
        assert_eq!(
            win_b.load(&session),
            DraftResponse::Ok {
                revision: rev_b.clone(),
                body: "beta".to_string(),
            }
        );

        win_a.clear_all();
        assert_eq!(
            win_a.load(&session),
            DraftResponse::Ok {
                revision: String::new(),
                body: String::new(),
            }
        );
        assert_eq!(
            win_b.load(&session),
            DraftResponse::Ok {
                revision: rev_b,
                body: "beta".to_string(),
            }
        );
        assert_eq!(
            validate_session_id(&sid("bad\0id")),
            Err(Error::InvalidRequest)
        );
    }

    #[test]
    fn cas_conflicts_preserve_existing_draft_and_empty_save_clears() {
        let store = DraftStore::default();
        let session = sid("s1");

        assert_eq!(
            store.clear(&session, "deadbeef"),
            DraftResponse::Conflict {
                revision: String::new(),
                body: String::new(),
            }
        );
        let rev1 = match store.save(&session, "", "first").expect("save") {
            DraftResponse::Saved { revision } => revision,
            other => panic!("unexpected {other:?}"),
        };
        assert_eq!(
            store.save(&session, "", "stale").expect("conflict"),
            DraftResponse::Conflict {
                revision: rev1.clone(),
                body: "first".to_string(),
            }
        );
        assert_eq!(
            store.clear(&session, "deadbeef"),
            DraftResponse::Conflict {
                revision: rev1.clone(),
                body: "first".to_string(),
            }
        );
        assert_eq!(
            store.save(&session, &rev1, "").expect("empty save clears"),
            DraftResponse::Cleared {
                revision: String::new(),
            }
        );
        assert_eq!(
            store.clear(&session, ""),
            DraftResponse::Cleared {
                revision: String::new(),
            }
        );
    }

    #[test]
    fn enforces_body_escaped_json_session_count_and_total_byte_limits() {
        let store = DraftStore::default();
        assert_eq!(
            store.save(&sid("big"), "", &"a".repeat(MAX_DRAFT_BODY_BYTES + 1)),
            Err(Error::BudgetTooSmall)
        );
        assert_eq!(
            store.save(&sid("esc"), "", &"\u{0000}".repeat(20_000)),
            Err(Error::BudgetTooSmall)
        );

        let chunk = "x".repeat(MAX_DRAFT_BODY_BYTES);
        let max_chunks = MAX_TOTAL_DRAFT_BYTES / MAX_DRAFT_BODY_BYTES;
        for i in 0..max_chunks {
            store
                .save(&sid(&format!("b-{i}")), "", &chunk)
                .expect("within total bytes");
        }
        assert_eq!(
            store.save(&sid("b-overflow"), "", "y"),
            Err(Error::BudgetTooSmall)
        );

        store.clear_all();
        for i in 0..MAX_DRAFT_SESSIONS {
            store
                .save(&sid(&format!("s-{i}")), "", "x")
                .expect("within session count");
        }
        assert_eq!(
            store.save(&sid("s-overflow"), "", "x"),
            Err(Error::BudgetTooSmall)
        );
    }
}
