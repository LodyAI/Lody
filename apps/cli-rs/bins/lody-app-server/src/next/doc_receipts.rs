//! A bounded local journal of operation identities, never text or updates.
//! Its entries are preparation evidence, not a claim that a write succeeded.
//! If an entry expires or cannot be read, the renderer cannot resubmit it.

use super::super::local_file::{json_path, path_lock, read_json, scope_digest_hex, write_json};
use super::{Binding, Change, Error, Host};
use lody_client::desktop_workspace::next_doc::Evidence;
use serde::{Deserialize, Serialize};
use std::{collections::VecDeque, path::PathBuf};
use uuid::Uuid;

type Records = VecDeque<Record>;
const MAX_RECORDS: usize = 512;
const MAX_BYTES: u64 = 160 * 1024;
const STORE: &str = "document receipts";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    id: String,
    fingerprint: String,
    anchor: String,
    evidence: Evidence,
}

pub(super) fn fingerprint(handle: &str, version: &str, change: &Change) -> Result<String, Error> {
    let intent = serde_json::to_string(change).map_err(|_| Error::InvalidRequest)?;
    scope_digest_hex(&[handle, version, &intent])
}

#[derive(Clone)]
pub(super) struct Receipts {
    root: PathBuf,
    digest: String,
}

impl Receipts {
    pub(super) fn new(host: &Host, binding: Binding, date: &str) -> Result<Self, Error> {
        let binding = match binding {
            Binding::DailyOutline => "dailyOutline",
        };
        Ok(Self {
            root: host.server.data_dir.join("next-docs").join("v1"),
            digest: scope_digest_hex(&[
                &host.owner.ws.0,
                &host.owner.user.0,
                &host.owner.machine.0,
                binding,
                date,
            ])?,
        })
    }

    fn records(&self) -> Result<Records, Error> {
        let records =
            read_json::<Records>(&self.root, &self.digest, MAX_BYTES, STORE)?.unwrap_or_default();
        if records.len() > MAX_RECORDS {
            return Err(Error::Unconfirmed);
        }
        Ok(records)
    }

    async fn find(&self, ids: Vec<String>) -> Result<Vec<Record>, Error> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        if ids.len() > 16
            || ids
                .iter()
                .any(|id| !Uuid::parse_str(id).is_ok_and(|v| v.to_string() == *id))
        {
            return Err(Error::InvalidRequest);
        }
        let store = self.clone();
        tokio::task::spawn_blocking(move || {
            let lock = path_lock(&json_path(&store.root, &store.digest));
            let _guard = lock.lock();
            Ok(store
                .records()?
                .into_iter()
                .filter(|record| ids.contains(&record.id))
                .collect())
        })
        .await
        .map_err(|_| Error::Unconfirmed)?
    }

    pub(super) async fn lookup(&self, ids: Vec<String>) -> Result<Vec<(String, Evidence)>, Error> {
        Ok(self
            .find(ids)
            .await?
            .into_iter()
            .map(|record| (record.id, record.evidence))
            .collect())
    }

    pub(super) async fn duplicate(
        &self,
        id: &str,
        fingerprint: &str,
    ) -> Result<(String, Evidence), Error> {
        self.find(vec![id.to_owned()])
            .await?
            .into_iter()
            .find(|record| record.fingerprint == fingerprint)
            .map(|record| (record.anchor, record.evidence))
            .ok_or(Error::Stale)
    }

    /// Reserve before the first engine import, including when the request
    /// is cancelled halfway through. A duplicate can only look up its result.
    pub(super) async fn reserve(
        &self,
        id: &str,
        fingerprint: String,
        anchor: &str,
        evidence: Evidence,
    ) -> Result<(), Error> {
        let store = self.clone();
        let record = Record {
            id: id.to_owned(),
            fingerprint,
            anchor: anchor.to_owned(),
            evidence,
        };
        tokio::task::spawn_blocking(move || {
            let lock = path_lock(&json_path(&store.root, &store.digest));
            let _guard = lock.lock();
            let mut records = store.records()?;
            if records.iter().any(|known| known.id == record.id) {
                return Err(Error::Stale);
            }
            if records.len() == MAX_RECORDS {
                records.pop_front();
            }
            records.push_back(record);
            write_json(&store.root, &store.digest, &records, MAX_BYTES, STORE)
        })
        .await
        .map_err(|_| Error::Unconfirmed)?
    }
}
