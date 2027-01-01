//! Plaintext-free ledger of frozen local Next submissions (`<data_dir>/next-pending/v1/`).
//! Kept separate from `operations.sqlite3` (`operations` is owned by MCP expiry/TS schema;
//! `inbox_inputs` lacks owner in its PK and drives the legacy inbox actor).

use super::local_file;
use lody_app_protocol::commands::{
    InputAbandonParams, InputAbandonResult, InputRetryParams, InputRetryResult,
};
use lody_app_protocol::next::{
    Error, InputId, InputKey, MachineId, Receipt, SessionId, Target, WorkspaceId,
};
use lody_ports::UserId;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const STORE_LABEL: &str = "next-pending";
const LEDGER_VERSION: u32 = 1;
const LEDGER_VERSION_DIR: &str = "v1";
const MAX_FILE_BYTES: u64 = 512 * 1024;
const MAX_UNRESOLVED_ENTRIES: usize = 512;
const MAX_TOMBSTONE_ENTRIES: usize = 128;
const MAX_RESOLVED_RETAINED: usize = 64;
const MAX_STORED_ENTRIES: usize =
    MAX_UNRESOLVED_ENTRIES + MAX_TOMBSTONE_ENTRIES + MAX_RESOLVED_RETAINED;
#[cfg(test)]
const MAX_PAGE_LIMIT: usize = 64;
#[cfg(test)]
const DEFAULT_PAGE_LIMIT: usize = 20;
#[cfg(test)]
const CURSOR_SCOPE_HEX_LEN: usize = 16;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct PendingScope {
    owner_user_id: UserId,
    workspace_id: WorkspaceId,
    machine_id: MachineId,
    session_id: SessionId,
}

impl PendingScope {
    pub(super) fn new(
        owner_user_id: UserId,
        workspace_id: WorkspaceId,
        machine_id: MachineId,
        session_id: SessionId,
    ) -> Result<Self, Error> {
        let scope = Self {
            owner_user_id,
            workspace_id,
            machine_id,
            session_id,
        };
        scope.validate()?;
        Ok(scope)
    }

    fn validate(&self) -> Result<(), Error> {
        for raw in [
            self.owner_user_id.0.as_str(),
            self.workspace_id.0.as_str(),
            self.machine_id.0.as_str(),
            self.session_id.0.as_str(),
        ] {
            if !local_file::is_valid_id(raw) {
                return Err(Error::InvalidRequest);
            }
        }
        Ok(())
    }

    pub(super) fn digest_hex(&self) -> Result<String, Error> {
        local_file::scope_digest_hex(&[
            self.owner_user_id.0.as_str(),
            self.workspace_id.0.as_str(),
            self.machine_id.0.as_str(),
            self.session_id.0.as_str(),
        ])
    }

    pub(super) fn matches_input(&self, input: &lody_app_protocol::next::Submit) -> bool {
        input.target.workspace_id == self.workspace_id
            && input.target.machine_id == self.machine_id
            && input.target.session_id == self.session_id
            && is_canonical_input_id(&input.input_id.0)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum PendingState {
    InFlight,
    Unconfirmed,
    /// Hidden from the UI while kept as a bounded anti-replay tombstone.
    Dismissed,
    Confirmed {
        receipt: Receipt,
    },
}

impl PendingState {
    fn is_unresolved(self) -> bool {
        matches!(self, Self::InFlight | Self::Unconfirmed)
    }

    fn lookup_receipt(self) -> Receipt {
        match self {
            Self::Confirmed { receipt } if receipt != Receipt::Unknown => receipt,
            _ => Receipt::Unknown,
        }
    }

    #[cfg(test)]
    fn unresolved_label(self) -> Option<&'static str> {
        match self {
            Self::InFlight => Some("inFlight"),
            Self::Unconfirmed => Some("unconfirmed"),
            Self::Dismissed | Self::Confirmed { .. } => None,
        }
    }
}

#[cfg(test)]
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PendingItem {
    pub input_id: InputId,
    pub session_id: SessionId,
    pub recorded_at_ms: u64,
    pub updated_at_ms: u64,
    pub state: &'static str,
}

#[cfg(test)]
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct PendingPageQuery {
    pub limit: Option<usize>,
    pub cursor: Option<String>,
}

#[cfg(test)]
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PendingPage {
    pub items: Vec<PendingItem>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
    pub total_unresolved: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum DismissOutcome {
    Removed,
    AlreadyConfirmed(Receipt),
    NotFound,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredScope {
    owner_user_id: String,
    workspace_id: String,
    machine_id: String,
    session_id: String,
}

impl StoredScope {
    fn from_scope(scope: &PendingScope) -> Self {
        Self {
            owner_user_id: scope.owner_user_id.0.clone(),
            workspace_id: scope.workspace_id.0.clone(),
            machine_id: scope.machine_id.0.clone(),
            session_id: scope.session_id.0.clone(),
        }
    }

    fn matches(&self, scope: &PendingScope) -> bool {
        self.owner_user_id == scope.owner_user_id.0
            && self.workspace_id == scope.workspace_id.0
            && self.machine_id == scope.machine_id.0
            && self.session_id == scope.session_id.0
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredEntry {
    input_id: String,
    session_id: String,
    recorded_at_ms: u64,
    updated_at_ms: u64,
    state: PendingState,
    /// Old ID-only records remain available to lookup, never to re-offer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    binding: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredLedger {
    version: u32,
    scope: StoredScope,
    entries: Vec<StoredEntry>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PendingEntryStatus {
    Unresolved,
    Dismissed,
    Confirmed(Receipt),
}

/// Read-only per-scope snapshot loaded once under the ledger file lock.
pub(super) struct PendingSnapshot {
    entries: BTreeMap<String, StoredEntry>,
}

impl PendingSnapshot {
    pub(super) fn lookup(
        &self,
        input_id: &str,
        expected: &str,
    ) -> Result<Option<PendingEntryStatus>, Error> {
        let id = validate_input_id(input_id)?;
        let Some(entry) = self.entries.get(&id) else {
            return Ok(None);
        };
        match entry.binding.as_deref() {
            Some(stored) if stored == expected => Ok(Some(match entry.state {
                PendingState::InFlight | PendingState::Unconfirmed => {
                    PendingEntryStatus::Unresolved
                }
                PendingState::Dismissed => PendingEntryStatus::Dismissed,
                PendingState::Confirmed { receipt } => PendingEntryStatus::Confirmed(receipt),
            })),
            Some(_) => Err(Error::InvalidRequest),
            None => Err(Error::Unconfirmed),
        }
    }
}

/// Sync-only store; invoke from `tokio::task::spawn_blocking`.
pub(crate) struct NextPendingStore {
    root_dir: PathBuf,
}

impl NextPendingStore {
    pub(crate) fn new(data_dir: &Path) -> Self {
        Self {
            root_dir: data_dir.join(STORE_LABEL).join(LEDGER_VERSION_DIR),
        }
    }

    #[cfg(test)]
    pub(super) fn freeze(
        &self,
        scope: &PendingScope,
        input_id: &str,
        now_ms: u64,
    ) -> Result<Option<Receipt>, Error> {
        self.freeze_bound(scope, input_id, now_ms, None)
    }

    pub(super) fn snapshot(&self, scope: &PendingScope) -> Result<PendingSnapshot, Error> {
        scope.validate()?;
        let digest = scope.digest_hex()?;
        let lock = local_file::path_lock(&local_file::json_path(&self.root_dir, &digest));
        let _guard = lock.lock();
        let entries = self.load_entries(scope, &digest)?;
        Ok(PendingSnapshot { entries })
    }

    pub(super) fn binding(
        &self,
        scope: &PendingScope,
        input_id: &str,
        expected: &str,
    ) -> Result<Option<Receipt>, Error> {
        let Some(status) = self.snapshot(scope)?.lookup(input_id, expected)? else {
            return Ok(None);
        };
        Ok(Some(match status {
            PendingEntryStatus::Confirmed(receipt) => receipt,
            PendingEntryStatus::Unresolved | PendingEntryStatus::Dismissed => Receipt::Unknown,
        }))
    }

    /// Returns `Ok(None)` only when reserved by this call.
    pub(super) fn freeze_bound(
        &self,
        scope: &PendingScope,
        input_id: &str,
        now_ms: u64,
        binding: Option<String>,
    ) -> Result<Option<Receipt>, Error> {
        scope.validate()?;
        let canonical_id = validate_input_id(input_id)?;
        let digest = scope.digest_hex()?;

        let lock = local_file::path_lock(&local_file::json_path(&self.root_dir, &digest));
        let _guard = lock.lock();
        let mut entries = self.load_entries(scope, &digest)?;
        if let Some(existing) = entries.get(&canonical_id) {
            return Ok(Some(existing.state.lookup_receipt()));
        }
        let unresolved = entries.values().filter(|e| e.state.is_unresolved()).count();
        if unresolved >= MAX_UNRESOLVED_ENTRIES {
            return Err(Error::Busy);
        }
        entries.insert(
            canonical_id.clone(),
            StoredEntry {
                input_id: canonical_id,
                session_id: scope.session_id.0.clone(),
                recorded_at_ms: now_ms,
                updated_at_ms: now_ms,
                state: PendingState::InFlight,
                binding,
            },
        );
        prune_bounded(&mut entries);
        self.save_entries(scope, &digest, &entries)?;
        Ok(None)
    }

    /// Monotonically updates a tracked entry (including dismissed tombstones
    /// receiving a late confirmed receipt). Ignores untracked IDs.
    pub(super) fn settle(
        &self,
        scope: &PendingScope,
        input_id: &str,
        result: Receipt,
        now_ms: u64,
    ) -> Result<(), Error> {
        scope.validate()?;
        let canonical_id = validate_input_id(input_id)?;
        let digest = scope.digest_hex()?;

        let lock = local_file::path_lock(&local_file::json_path(&self.root_dir, &digest));
        let _guard = lock.lock();
        let mut entries = self.load_entries(scope, &digest)?;
        let Some(entry) = entries.get_mut(&canonical_id) else {
            return Ok(());
        };
        let next = merge_state(entry.state, result);
        if next == entry.state {
            return Ok(());
        }
        entry.state = next;
        entry.updated_at_ms = entry.updated_at_ms.max(now_ms);
        prune_bounded(&mut entries);
        self.save_entries(scope, &digest, &entries)
    }

    /// Lists unresolved entries ordered by `(recorded_at_ms DESC, input_id DESC)`.
    #[cfg(test)]
    pub(super) fn list_unresolved(
        &self,
        scope: &PendingScope,
        query: &PendingPageQuery,
    ) -> Result<PendingPage, Error> {
        scope.validate()?;
        let limit = query.limit.unwrap_or(DEFAULT_PAGE_LIMIT);
        if limit == 0 || limit > MAX_PAGE_LIMIT {
            return Err(Error::InvalidRequest);
        }
        let digest = scope.digest_hex()?;
        let cursor_prefix = digest
            .get(..CURSOR_SCOPE_HEX_LEN)
            .ok_or(Error::InvalidRequest)?;
        let after = match query.cursor.as_deref() {
            None => None,
            Some(raw) => Some(decode_cursor(raw, cursor_prefix)?),
        };

        let lock = local_file::path_lock(&local_file::json_path(&self.root_dir, &digest));
        let _guard = lock.lock();
        let entries = self.load_entries(scope, &digest)?;
        let mut rows: Vec<(&StoredEntry, &'static str)> = entries
            .values()
            .filter_map(|e| e.state.unresolved_label().map(|label| (e, label)))
            .collect();
        let total_unresolved = rows.len();
        rows.sort_by(|(a, _), (b, _)| {
            b.recorded_at_ms
                .cmp(&a.recorded_at_ms)
                .then_with(|| b.input_id.cmp(&a.input_id))
        });

        let iter = rows.into_iter().filter(|(e, _)| match &after {
            None => true,
            Some((ts, id)) => {
                e.recorded_at_ms < *ts
                    || (e.recorded_at_ms == *ts && e.input_id.as_str() < id.as_str())
            }
        });
        let mut page_rows: Vec<(&StoredEntry, &'static str)> = iter.take(limit + 1).collect();
        let has_more = page_rows.len() > limit;
        if has_more {
            page_rows.truncate(limit);
        }
        let next_cursor = if has_more {
            page_rows
                .last()
                .map(|(last, _)| encode_cursor(cursor_prefix, last))
        } else {
            None
        };
        let items = page_rows
            .into_iter()
            .map(|(e, state)| PendingItem {
                input_id: InputId(e.input_id.clone()),
                session_id: SessionId(e.session_id.clone()),
                recorded_at_ms: e.recorded_at_ms,
                updated_at_ms: e.updated_at_ms,
                state,
            })
            .collect();
        Ok(PendingPage {
            items,
            next_cursor,
            has_more,
            total_unresolved,
        })
    }

    /// Hides an unresolved entry from the UI list while keeping a bounded
    /// tombstone; refuses to overwrite an already-confirmed receipt.
    pub(super) fn dismiss_at(
        &self,
        scope: &PendingScope,
        input_id: &str,
        now_ms: u64,
    ) -> Result<DismissOutcome, Error> {
        scope.validate()?;
        let canonical_id = validate_input_id(input_id)?;
        let digest = scope.digest_hex()?;

        let lock = local_file::path_lock(&local_file::json_path(&self.root_dir, &digest));
        let _guard = lock.lock();
        let mut entries = self.load_entries(scope, &digest)?;
        let Some(entry) = entries.get_mut(&canonical_id) else {
            return Ok(DismissOutcome::NotFound);
        };
        match entry.state {
            PendingState::Confirmed { receipt } => {
                return Ok(DismissOutcome::AlreadyConfirmed(receipt));
            }
            PendingState::Dismissed => return Ok(DismissOutcome::Removed),
            PendingState::InFlight | PendingState::Unconfirmed => {
                entry.state = PendingState::Dismissed;
                entry.updated_at_ms = entry.updated_at_ms.max(now_ms);
            }
        }
        prune_bounded(&mut entries);
        self.save_entries(scope, &digest, &entries)?;
        Ok(DismissOutcome::Removed)
    }

    fn load_entries(
        &self,
        scope: &PendingScope,
        digest: &str,
    ) -> Result<BTreeMap<String, StoredEntry>, Error> {
        let Some(ledger): Option<StoredLedger> =
            local_file::read_json(&self.root_dir, digest, MAX_FILE_BYTES, STORE_LABEL)?
        else {
            return Ok(BTreeMap::new());
        };
        if ledger.version != LEDGER_VERSION {
            return Err(Error::Unconfirmed);
        }
        if !ledger.scope.matches(scope) {
            return Err(Error::Unauthorized);
        }
        if ledger.entries.len() > MAX_STORED_ENTRIES {
            return Err(Error::Unconfirmed);
        }
        let mut map = BTreeMap::new();
        let mut seen = HashSet::with_capacity(ledger.entries.len());
        let mut unresolved = 0usize;
        let mut tombstones = 0usize;
        let mut resolved = 0usize;
        for entry in ledger.entries {
            if !is_canonical_input_id(&entry.input_id)
                || entry.session_id != scope.session_id.0
                || matches!(
                    entry.state,
                    PendingState::Confirmed {
                        receipt: Receipt::Unknown
                    }
                )
                || !seen.insert(entry.input_id.clone())
            {
                return Err(Error::Unconfirmed);
            }
            match entry.state {
                PendingState::InFlight | PendingState::Unconfirmed => unresolved += 1,
                PendingState::Dismissed => tombstones += 1,
                PendingState::Confirmed { .. } => resolved += 1,
            }
            map.insert(entry.input_id.clone(), entry);
        }
        if unresolved > MAX_UNRESOLVED_ENTRIES
            || tombstones > MAX_TOMBSTONE_ENTRIES
            || resolved > MAX_RESOLVED_RETAINED
        {
            return Err(Error::Unconfirmed);
        }
        Ok(map)
    }

    fn save_entries(
        &self,
        scope: &PendingScope,
        digest: &str,
        entries: &BTreeMap<String, StoredEntry>,
    ) -> Result<(), Error> {
        let ledger = StoredLedger {
            version: LEDGER_VERSION,
            scope: StoredScope::from_scope(scope),
            entries: entries.values().cloned().collect(),
        };
        local_file::write_json(&self.root_dir, digest, &ledger, MAX_FILE_BYTES, STORE_LABEL)
    }
}

impl super::Connection {
    async fn resolve_input_op(
        &self,
        target: &Target,
        id: &InputId,
    ) -> Result<(Arc<super::Host>, PendingScope, InputKey), Error> {
        let host = self.require_host()?;
        host.check_target(target)?;
        host.verify().await?;
        if !host.is_cloud() {
            host.session(&target.session_id)?;
        }
        let scope = host.pending_scope_for(&target.session_id, &target.machine_id)?;
        let key = InputKey {
            target: target.clone(),
            input_id: id.clone(),
        };
        Ok((host, scope, key))
    }

    pub(crate) async fn input_retry_canonical(
        &self,
        p: InputRetryParams,
    ) -> Result<InputRetryResult, Error> {
        p.validate()?;
        let (host, scope, key) = self.resolve_input_op(&p.target, &p.input_id).await?;
        let (sid, machine, id) = (
            &key.target.session_id,
            &key.target.machine_id,
            &key.input_id,
        );
        let raw = id.0.as_str();
        let receipt = if host.is_cloud() {
            let r = host
                .lookup_for_target(sid, Some(machine), raw, None)
                .await?;
            if r != Receipt::Unknown {
                host.record_receipt_for_machine(sid, machine, id, r).await;
            }
            r
        } else {
            let prior = host.prior(sid, raw, None).await?;
            let (store, raw_id) = (Arc::clone(&host.server.next_pending), raw.to_owned());
            let tracked = tokio::task::spawn_blocking(move || {
                Ok::<_, Error>(
                    store
                        .snapshot(&scope)?
                        .entries
                        .get(&raw_id)
                        .map(|e| e.state),
                )
            })
            .await
            .map_err(|_| Error::Unconfirmed)??;
            match (prior, tracked) {
                (Some(r), _) if r != Receipt::Unknown => {
                    host.record_receipt(sid, id, r).await;
                    r
                }
                (_, Some(PendingState::Confirmed { receipt })) => receipt,
                (Some(Receipt::Unknown), _) | (_, Some(_)) => Receipt::Unknown,
                _ => return Err(Error::NotFound),
            }
        };
        Ok(InputRetryResult {
            key,
            receipt,
            retried: false,
        })
    }

    pub(crate) async fn input_abandon_canonical(
        &self,
        p: InputAbandonParams,
    ) -> Result<InputAbandonResult, Error> {
        p.validate()?;
        let (host, scope, key) = self.resolve_input_op(&p.target, &p.input_id).await?;
        let (sid, machine) = (&key.target.session_id, &key.target.machine_id);
        let (cloud, raw_id) = (host.is_cloud(), key.input_id.0.clone());
        if cloud {
            match host
                .lookup_for_target(sid, Some(machine), &raw_id, None)
                .await
            {
                Ok(receipt) if !matches!(receipt, Receipt::Unknown | Receipt::Abandoned) => {
                    return Ok(InputAbandonResult {
                        key,
                        abandoned: false,
                        receipt,
                    });
                }
                Ok(_) | Err(Error::Busy | Error::Unconfirmed) => {}
                Err(err) => return Err(err),
            }
        }
        let store = Arc::clone(&host.server.next_pending);
        let dir = host.server.data_dir.clone();
        let now_ms = host.server.ports.clock.now_epoch_ms().as_u64();
        let outcome = tokio::task::spawn_blocking(move || {
            let outcome = store.dismiss_at(&scope, &raw_id, now_ms)?;
            if outcome == DismissOutcome::Removed {
                super::attachments::release(&dir, &store, &scope, &raw_id, now_ms)?;
            }
            Ok::<_, Error>(outcome)
        })
        .await
        .map_err(|_| Error::Unconfirmed)??;
        host.verify().await?;
        if !cloud {
            host.session(sid)?;
        }
        let (abandoned, receipt) = match outcome {
            DismissOutcome::Removed => (true, Receipt::Abandoned),
            DismissOutcome::AlreadyConfirmed(r) => (false, r),
            DismissOutcome::NotFound if cloud => (true, Receipt::Abandoned),
            DismissOutcome::NotFound => (false, Receipt::Unknown),
        };
        Ok(InputAbandonResult {
            key,
            abandoned,
            receipt,
        })
    }
}

fn validate_input_id(raw: &str) -> Result<String, Error> {
    if raw.is_empty() || raw.len() > local_file::MAX_ID_BYTES || !is_canonical_input_id(raw) {
        return Err(Error::InvalidRequest);
    }
    Ok(raw.to_owned())
}

fn is_canonical_input_id(raw: &str) -> bool {
    uuid::Uuid::parse_str(raw).is_ok_and(|parsed| parsed.to_string() == raw)
}

fn merge_state(current: PendingState, candidate: Receipt) -> PendingState {
    if candidate == Receipt::Unknown {
        return match current {
            PendingState::InFlight => PendingState::Unconfirmed,
            other => other,
        };
    }
    match current {
        PendingState::Confirmed { receipt } => {
            // In the single-slot v1 desktop ledger, `Accepted` may be locally
            // abandoned before ordering is released, and `Abandoned` is terminal.
            let next = if receipt == Receipt::Accepted && candidate == Receipt::Abandoned {
                Receipt::Abandoned
            } else {
                lody_app_service::delivery::advance_receipt(receipt, candidate)
            };
            PendingState::Confirmed { receipt: next }
        }
        _ => PendingState::Confirmed { receipt: candidate },
    }
}

fn prune_kind(
    entries: &mut BTreeMap<String, StoredEntry>,
    cap: usize,
    matches: impl Fn(PendingState) -> bool,
) {
    let mut candidates: Vec<(u64, String)> = entries
        .values()
        .filter(|e| matches(e.state))
        .map(|e| (e.updated_at_ms, e.input_id.clone()))
        .collect();
    if candidates.len() <= cap {
        return;
    }
    candidates.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let drop_count = candidates.len() - cap;
    for (_, id) in candidates.into_iter().take(drop_count) {
        entries.remove(&id);
    }
}

fn prune_bounded(entries: &mut BTreeMap<String, StoredEntry>) {
    prune_kind(entries, MAX_TOMBSTONE_ENTRIES, |s| {
        matches!(s, PendingState::Dismissed)
    });
    prune_kind(entries, MAX_RESOLVED_RETAINED, |s| {
        matches!(s, PendingState::Confirmed { .. })
    });
}

#[cfg(test)]
fn encode_cursor(scope_prefix: &str, entry: &StoredEntry) -> String {
    format!("{scope_prefix}:{}:{}", entry.recorded_at_ms, entry.input_id)
}

#[cfg(test)]
fn decode_cursor(raw: &str, expected_prefix: &str) -> Result<(u64, String), Error> {
    let mut parts = raw.split(':');
    let prefix = parts.next().ok_or(Error::Stale)?;
    let ts_raw = parts.next().ok_or(Error::Stale)?;
    let id = parts.next().ok_or(Error::Stale)?;
    if parts.next().is_some() || prefix != expected_prefix || !is_canonical_input_id(id) {
        return Err(Error::Stale);
    }
    let ts = ts_raw.parse::<u64>().map_err(|_| Error::Stale)?;
    Ok((ts, id.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn scope(owner: &str, ws: &str, machine: &str, session: &str) -> PendingScope {
        PendingScope::new(
            UserId(owner.to_owned()),
            WorkspaceId(ws.to_owned()),
            MachineId(machine.to_owned()),
            SessionId(session.to_owned()),
        )
        .expect("valid scope")
    }

    fn id(n: u128) -> String {
        uuid::Uuid::from_u128(n).to_string()
    }

    fn ledger_path(store: &NextPendingStore, scope: &PendingScope) -> PathBuf {
        local_file::json_path(&store.root_dir, &scope.digest_hex().expect("digest"))
    }

    #[test]
    fn freeze_reopen_settle_and_dismiss_preserve_confirmed_receipts() {
        let dir = tempfile::tempdir().expect("tempdir");
        let s = scope("local:owner", "local", "m-1", "sess-1");
        let input_id = id(0xab); // Exercise canonical lowercase UUID validation.

        let store = NextPendingStore::new(dir.path());
        assert_eq!(store.freeze(&s, &input_id, 1_000), Ok(None));
        assert_eq!(
            store.freeze(&s, &input_id.to_ascii_uppercase(), 2_000),
            Err(Error::InvalidRequest)
        );
        assert_eq!(
            store.freeze(&s, &uuid::Uuid::from_u128(1).simple().to_string(), 2_000),
            Err(Error::InvalidRequest)
        );
        assert_eq!(
            store.freeze(&s, &input_id, 2_000),
            Ok(Some(Receipt::Unknown))
        );
        drop(store);

        let reopened = NextPendingStore::new(dir.path());
        let page = reopened
            .list_unresolved(&s, &PendingPageQuery::default())
            .expect("list");
        assert_eq!(page.total_unresolved, 1);
        assert_eq!(page.items[0].input_id.0, input_id);
        assert_eq!(page.items[0].state, "inFlight");

        let raw: serde_json::Value =
            serde_json::from_slice(&fs::read(ledger_path(&reopened, &s)).expect("read"))
                .expect("json");
        assert_eq!(raw["entries"][0].as_object().expect("obj").len(), 5);

        reopened
            .settle(&s, &input_id, Receipt::Unknown, 2_500)
            .expect("settle unknown");
        assert_eq!(
            reopened
                .list_unresolved(&s, &PendingPageQuery::default())
                .expect("list")
                .items[0]
                .state,
            "unconfirmed"
        );

        reopened
            .settle(&s, &input_id, Receipt::Accepted, 3_000)
            .expect("accept");
        assert_eq!(
            reopened.freeze(&s, &input_id, 3_500),
            Ok(Some(Receipt::Accepted))
        );
        assert_eq!(
            reopened
                .list_unresolved(&s, &PendingPageQuery::default())
                .expect("list")
                .total_unresolved,
            0
        );
        reopened
            .settle(&s, &input_id, Receipt::Unknown, 4_000)
            .expect("no downgrade");
        assert_eq!(
            reopened.dismiss_at(&s, &input_id, 5_000),
            Ok(DismissOutcome::AlreadyConfirmed(Receipt::Accepted))
        );
        // `Accepted` can still move forward to `SavedInOrder` -> `Taken`, and once
        // ordered/taken, late `Rejected`/`Abandoned` must not overwrite it.
        reopened
            .settle(&s, &input_id, Receipt::SavedInOrder, 5_000)
            .expect("saved in order");
        reopened
            .settle(&s, &input_id, Receipt::Rejected, 5_100)
            .expect("late reject blocked after saved");
        reopened
            .settle(&s, &input_id, Receipt::Abandoned, 5_200)
            .expect("late abandon blocked after saved");
        assert_eq!(
            reopened.freeze(&s, &input_id, 5_300),
            Ok(Some(Receipt::SavedInOrder))
        );
        reopened
            .settle(&s, &input_id, Receipt::Taken, 5_500)
            .expect("upgrade to taken");
        reopened
            .settle(&s, &input_id, Receipt::Rejected, 6_000)
            .expect("late reject blocked after taken");
        reopened
            .settle(&s, &input_id, Receipt::Abandoned, 7_000)
            .expect("late abandon blocked after taken");
        assert_eq!(
            reopened.freeze(&s, &input_id, 8_000),
            Ok(Some(Receipt::Taken))
        );

        // `Accepted` before ordering is released may still transition to `Rejected`
        // or `Abandoned` (e.g. queued input withdrawn), with no lateral terminal flip.
        let withdrawn_id = id(0xac);
        assert_eq!(reopened.freeze(&s, &withdrawn_id, 8_100), Ok(None));
        reopened
            .settle(&s, &withdrawn_id, Receipt::Accepted, 8_200)
            .expect("accept withdrawn");
        reopened
            .settle(&s, &withdrawn_id, Receipt::Rejected, 8_300)
            .expect("withdraw accepted as rejected");
        reopened
            .settle(&s, &withdrawn_id, Receipt::Abandoned, 8_400)
            .expect("no lateral terminal flip");
        reopened
            .settle(&s, &withdrawn_id, Receipt::Taken, 8_500)
            .expect("no reopen after rejected");
        assert_eq!(
            reopened.freeze(&s, &withdrawn_id, 8_600),
            Ok(Some(Receipt::Rejected))
        );

        let abandoned_id = id(0xad);
        assert_eq!(reopened.freeze(&s, &abandoned_id, 8_700), Ok(None));
        reopened
            .settle(&s, &abandoned_id, Receipt::Accepted, 8_800)
            .expect("accept abandoned");
        reopened
            .settle(&s, &abandoned_id, Receipt::Abandoned, 8_900)
            .expect("abandon accepted before ordering");
        reopened
            .settle(&s, &abandoned_id, Receipt::Rejected, 8_950)
            .expect("no lateral terminal flip");
        assert_eq!(
            reopened.freeze(&s, &abandoned_id, 8_990),
            Ok(Some(Receipt::Abandoned))
        );

        let untracked = id(999);
        reopened
            .settle(&s, &untracked, Receipt::Unknown, 9_000)
            .expect("untracked ignored");
        assert_eq!(
            reopened
                .list_unresolved(&s, &PendingPageQuery::default())
                .expect("list")
                .total_unresolved,
            0
        );
    }

    #[test]
    fn dismiss_keeps_tombstone_blocks_replay_and_accepts_late_receipt() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = NextPendingStore::new(dir.path());
        let s = scope("local:owner", "local", "m-1", "sess-1");
        let input_id = id(7);

        store.freeze(&s, &input_id, 10).expect("freeze");
        assert_eq!(
            store.dismiss_at(&s, &input_id, 20),
            Ok(DismissOutcome::Removed)
        );
        assert_eq!(
            store.dismiss_at(&s, &input_id, 25),
            Ok(DismissOutcome::Removed)
        );
        assert!(ledger_path(&store, &s).exists());
        assert_eq!(
            store
                .list_unresolved(&s, &PendingPageQuery::default())
                .expect("list")
                .total_unresolved,
            0
        );
        assert_eq!(store.freeze(&s, &input_id, 30), Ok(Some(Receipt::Unknown)));

        store
            .settle(&s, &input_id, Receipt::Unknown, 40)
            .expect("settle unknown");
        assert_eq!(
            store
                .list_unresolved(&s, &PendingPageQuery::default())
                .expect("still hidden")
                .total_unresolved,
            0
        );
        drop(store);

        let reopened = NextPendingStore::new(dir.path());
        assert_eq!(
            reopened.freeze(&s, &input_id, 45),
            Ok(Some(Receipt::Unknown))
        );
        reopened
            .settle(&s, &input_id, Receipt::Accepted, 50)
            .expect("late confirm");
        assert_eq!(
            reopened.freeze(&s, &input_id, 60),
            Ok(Some(Receipt::Accepted))
        );
        assert_eq!(
            reopened.dismiss_at(&s, &input_id, 5_000),
            Ok(DismissOutcome::AlreadyConfirmed(Receipt::Accepted))
        );
    }

    fn seed_ledger(store: &NextPendingStore, scope: &PendingScope, entries: Vec<StoredEntry>) {
        let digest = scope.digest_hex().expect("digest");
        let ordered: BTreeMap<String, StoredEntry> = entries
            .into_iter()
            .map(|entry| (entry.input_id.clone(), entry))
            .collect();
        store
            .save_entries(scope, &digest, &ordered)
            .expect("seed ledger");
    }

    fn seeded_entry(scope: &PendingScope, n: u64, state: PendingState) -> StoredEntry {
        StoredEntry {
            input_id: id(u128::from(n)),
            session_id: scope.session_id.0.clone(),
            recorded_at_ms: n,
            updated_at_ms: n,
            state,
            binding: None,
        }
    }

    #[test]
    fn tombstone_and_rejected_retention_are_bounded_without_blocking() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = NextPendingStore::new(dir.path());
        let s = scope("local:owner", "local", "m-1", "sess-1");
        let other = scope("local:owner", "local", "m-1", "sess-2");

        // Prefill to one below the tombstone cap to avoid hundreds of redundant fsyncs,
        // then exercise the final entries across the cap through the real API.
        let prefill_tombstones = (0..(MAX_TOMBSTONE_ENTRIES - 1))
            .map(|i| {
                let ts = u64::try_from(i + 1).expect("u64");
                seeded_entry(&s, ts, PendingState::Dismissed)
            })
            .collect();
        seed_ledger(&store, &s, prefill_tombstones);

        for i in (MAX_TOMBSTONE_ENTRIES - 1)..(MAX_TOMBSTONE_ENTRIES + 5) {
            let cur = id(u128::try_from(i + 1).expect("u128"));
            let ts = u64::try_from(i + 1).expect("u64");
            assert_eq!(store.freeze(&s, &cur, ts), Ok(None));
            assert_eq!(store.dismiss_at(&s, &cur, ts), Ok(DismissOutcome::Removed));
        }
        assert_eq!(
            store
                .list_unresolved(&s, &PendingPageQuery::default())
                .expect("empty ui")
                .total_unresolved,
            0
        );
        let newest_tombstone = id(u128::try_from(MAX_TOMBSTONE_ENTRIES + 5).expect("u128"));
        assert_eq!(
            store.freeze(&s, &newest_tombstone, 10_000),
            Ok(Some(Receipt::Unknown))
        );

        let mut combined: Vec<StoredEntry> = store
            .load_entries(&s, &s.digest_hex().expect("digest"))
            .expect("reload tombstones")
            .into_values()
            .collect();
        for i in 0..(MAX_RESOLVED_RETAINED - 1) {
            let ts = u64::try_from(10_000 + i).expect("u64");
            combined.push(seeded_entry(
                &s,
                ts,
                PendingState::Confirmed {
                    receipt: Receipt::Rejected,
                },
            ));
        }
        seed_ledger(&store, &s, combined);

        for i in (MAX_RESOLVED_RETAINED - 1)..(MAX_RESOLVED_RETAINED + 5) {
            let cur = id(u128::try_from(10_000 + i).expect("u128"));
            let ts = u64::try_from(10_000 + i).expect("u64");
            assert_eq!(store.freeze(&s, &cur, ts), Ok(None));
            store
                .settle(&s, &cur, Receipt::Rejected, ts)
                .expect("rejected");
        }
        let entries = store
            .load_entries(&s, &s.digest_hex().expect("digest"))
            .expect("bounded reload");
        let tombstones = entries
            .values()
            .filter(|e| matches!(e.state, PendingState::Dismissed))
            .count();
        let resolved = entries
            .values()
            .filter(|e| matches!(e.state, PendingState::Confirmed { .. }))
            .count();
        assert_eq!(tombstones, MAX_TOMBSTONE_ENTRIES);
        assert_eq!(resolved, MAX_RESOLVED_RETAINED);
        assert_eq!(store.freeze(&s, &id(90_000), 90_000), Ok(None));
        assert_eq!(store.freeze(&other, &id(90_001), 90_001), Ok(None));
    }

    #[test]
    fn scope_isolation_session_locks_and_cursor_binding() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = NextPendingStore::new(dir.path());
        let a = scope("local:a", "local", "m-1", "sess-1");
        let b_owner = scope("local:b", "local", "m-1", "sess-1");
        let b_ws = scope("local:a", "local-2", "m-1", "sess-1");
        let b_machine = scope("local:a", "local", "m-2", "sess-1");
        let b_session = scope("local:a", "local", "m-1", "sess-2");

        store.freeze(&a, &id(10), 100).expect("a1");
        store.freeze(&a, &id(11), 200).expect("a2");
        store.freeze(&b_session, &id(10), 300).expect("b1");

        for other in [&b_owner, &b_ws, &b_machine] {
            assert_eq!(
                store
                    .list_unresolved(other, &PendingPageQuery::default())
                    .expect("empty")
                    .total_unresolved,
                0
            );
        }

        let p1 = store
            .list_unresolved(
                &a,
                &PendingPageQuery {
                    limit: Some(1),
                    cursor: None,
                },
            )
            .expect("page 1");
        assert_eq!(p1.items[0].input_id.0, id(11));
        let cursor = p1.next_cursor.expect("cursor");

        assert_eq!(
            store.list_unresolved(
                &b_session,
                &PendingPageQuery {
                    limit: Some(1),
                    cursor: Some(cursor),
                }
            ),
            Err(Error::Stale)
        );
    }

    #[test]
    fn unresolved_cap_and_corrupt_or_symlink_ledgers_fail_closed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = NextPendingStore::new(dir.path());
        let s = scope("local:owner", "local", "m-1", "sess-1");

        // Prefill to one below the unresolved cap, then hit the real cap via freeze.
        let prefill_unresolved = (0..(MAX_UNRESOLVED_ENTRIES - 1))
            .map(|i| {
                let n = u64::try_from(i + 1).expect("u64");
                StoredEntry {
                    recorded_at_ms: u64::try_from(i).expect("u64"),
                    updated_at_ms: u64::try_from(i).expect("u64"),
                    ..seeded_entry(&s, n, PendingState::InFlight)
                }
            })
            .collect();
        seed_ledger(&store, &s, prefill_unresolved);
        let last_idx = MAX_UNRESOLVED_ENTRIES - 1;
        store
            .freeze(
                &s,
                &id(u128::try_from(last_idx + 1).expect("u128")),
                u64::try_from(last_idx).expect("u64"),
            )
            .expect("within cap");
        assert_eq!(store.freeze(&s, &id(99_999), 99_999), Err(Error::Busy));
        assert_eq!(
            store.list_unresolved(
                &s,
                &PendingPageQuery {
                    limit: Some(MAX_PAGE_LIMIT + 1),
                    cursor: None,
                }
            ),
            Err(Error::InvalidRequest)
        );

        let bad = scope("local:owner", "local", "m-1", "sess-bad");
        let path = ledger_path(&store, &bad);
        fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        fs::write(&path, b"{bad").expect("corrupt");
        assert_eq!(
            store.list_unresolved(&bad, &PendingPageQuery::default()),
            Err(Error::Unconfirmed)
        );
        assert_eq!(store.freeze(&bad, &id(1), 1), Err(Error::Unconfirmed));

        let wrong = StoredLedger {
            version: LEDGER_VERSION,
            scope: StoredScope::from_scope(&scope("local:other", "local", "m-1", "sess-bad")),
            entries: Vec::new(),
        };
        fs::write(&path, serde_json::to_vec(&wrong).expect("json")).expect("wrong scope");
        assert_eq!(
            store.list_unresolved(&bad, &PendingPageQuery::default()),
            Err(Error::Unauthorized)
        );

        #[cfg(unix)]
        {
            let linked = scope("local:owner", "local", "m-1", "sess-link");
            let link_path = ledger_path(&store, &linked);
            let target = dir.path().join("outside.json");
            fs::write(&target, b"{}").expect("target");
            std::os::unix::fs::symlink(&target, &link_path).expect("symlink");
            assert_eq!(
                store.list_unresolved(&linked, &PendingPageQuery::default()),
                Err(Error::Unauthorized)
            );
        }
    }
}
