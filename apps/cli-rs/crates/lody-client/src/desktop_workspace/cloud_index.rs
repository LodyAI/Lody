//! Incremental, reader-scoped Meta directory index for `NextCloudReader`.
//!
//! Uses `NextMeta::visit_since` for delta updates, falls back to one
//! `NextMeta::visit` cut only on cold start or log gaps, and keeps
//! authorization strictly behind `DesktopWindow::readable_with_visibility`.
//! Owned directly by `NextCloudReader` (no global static cache).

use super::{
    DESKTOP_WINDOW_ACCESS, DesktopWindow, NextMeta, ResolvedVisibility, SessionMachineRecord,
    bindings, denied, stale,
};
use lody_ports::{PortResult, UserId, WorkspaceId};
use parking_lot::Mutex;
use serde_json::{Map, Value};
use std::collections::{BTreeSet, HashMap, HashSet};

const MAX_DIRTY_IDS: usize = 256;

pub(super) trait MetaSource {
    fn visit(&self, f: impl FnMut(&str, &Map<String, Value>)) -> PortResult<u64>;
    fn visit_since(
        &self,
        since: u64,
        f: impl FnMut(&str, Option<&Map<String, Value>>),
    ) -> PortResult<Option<u64>>;
}

impl MetaSource for NextMeta {
    fn visit(&self, f: impl FnMut(&str, &Map<String, Value>)) -> PortResult<u64> {
        NextMeta::visit(self, f)
    }

    fn visit_since(
        &self,
        since: u64,
        f: impl FnMut(&str, Option<&Map<String, Value>>),
    ) -> PortResult<Option<u64>> {
        NextMeta::visit_since(self, since, f)
    }
}

#[derive(Default)]
struct AuthorizedView {
    visibility: ResolvedVisibility,
    ids: BTreeSet<String>,
    /// Cached SHA-256 over sorted `(id, machine_id)` pairs matching `ids`.
    /// Cleared only when membership or a visible session's machine changes.
    bindings: Option<[u8; 32]>,
    dirty_ids: HashSet<String>,
}

#[derive(Default)]
struct IndexState {
    user: Option<UserId>,
    workspace: Option<WorkspaceId>,
    revision: Option<u64>,
    records: HashMap<String, SessionMachineRecord>,
    /// Eligible own root candidates grouped by `machine_id`. Its keys also
    /// serve as the exact `wanted` machine set (excluding children, invalid
    /// IDs, foreign owners, and empty machine IDs).
    by_machine: HashMap<String, BTreeSet<String>>,
    cached: Option<AuthorizedView>,
}

#[cfg(test)]
#[derive(Default)]
struct Metrics {
    visit_calls: usize,
    visit_since_calls: usize,
    delta_entries: usize,
    authorize_records: usize,
    hash_calls: usize,
}

pub(super) struct CloudIndex {
    state: Mutex<IndexState>,
    #[cfg(test)]
    metrics: Mutex<Metrics>,
}

impl Default for CloudIndex {
    fn default() -> Self {
        Self::new()
    }
}

type VisibleSlice = ([u8; 32], Vec<(String, String)>, Option<usize>);

impl CloudIndex {
    pub(super) fn new() -> Self {
        Self {
            state: Mutex::new(IndexState::default()),
            #[cfg(test)]
            metrics: Mutex::default(),
        }
    }

    pub(super) fn sync(
        &self,
        meta: &NextMeta,
        user: &UserId,
    ) -> PortResult<(u64, HashSet<String>)> {
        self.sync_with(meta, user)
    }

    pub(super) fn page_slice(
        &self,
        revision: u64,
        workspace: &WorkspaceId,
        user: &UserId,
        visibility: &ResolvedVisibility,
        offset: usize,
        limit: usize,
    ) -> PortResult<VisibleSlice> {
        let mut st = self.state.lock();
        if st.revision != Some(revision) {
            return Err(stale());
        }
        let hash = self.ensure_authorized(&mut st, workspace, user, visibility)?;
        let cached = st.cached.as_ref().ok_or_else(stale)?;
        let len = cached.ids.len();
        if offset > len {
            return Err(stale());
        }
        let end = offset.saturating_add(limit).min(len);
        let mut rows = Vec::with_capacity(end - offset);
        for id in cached.ids.iter().skip(offset).take(end - offset) {
            let machine = st
                .records
                .get(id)
                .and_then(|row| row.machine_id.clone())
                .ok_or_else(denied)?;
            rows.push((id.clone(), machine));
        }
        Ok((hash, rows, (end < len).then_some(end)))
    }

    pub(super) fn sync_and_hash(
        &self,
        meta: &NextMeta,
        workspace: &WorkspaceId,
        user: &UserId,
        visibility: &ResolvedVisibility,
    ) -> PortResult<(u64, [u8; 32])> {
        self.sync_and_hash_with(meta, workspace, user, visibility)
    }

    fn sync_with(
        &self,
        meta: &impl MetaSource,
        user: &UserId,
    ) -> PortResult<(u64, HashSet<String>)> {
        let mut st = self.state.lock();
        let revision = self.sync_locked(&mut st, meta, user)?;
        let wanted = st.by_machine.keys().cloned().collect();
        Ok((revision, wanted))
    }

    fn sync_and_hash_with(
        &self,
        meta: &impl MetaSource,
        workspace: &WorkspaceId,
        user: &UserId,
        visibility: &ResolvedVisibility,
    ) -> PortResult<(u64, [u8; 32])> {
        let mut st = self.state.lock();
        let revision = self.sync_locked(&mut st, meta, user)?;
        let hash = self.ensure_authorized(&mut st, workspace, user, visibility)?;
        Ok((revision, hash))
    }

    fn sync_locked(
        &self,
        st: &mut IndexState,
        meta: &impl MetaSource,
        user: &UserId,
    ) -> PortResult<u64> {
        if st.user.as_ref().is_some_and(|bound| bound != user) {
            return Err(denied());
        }
        if let Some(since) = st.revision {
            #[cfg(test)]
            let mut delta_count = 0usize;
            #[cfg(test)]
            {
                self.metrics.lock().visit_since_calls += 1;
            }
            let mut touched = false;
            let res = meta.visit_since(since, |id, fields| {
                touched = true;
                #[cfg(test)]
                {
                    delta_count += 1;
                }
                let next =
                    fields.map(|map| SessionMachineRecord::from_meta_fields(id.to_owned(), map));
                apply_record_change(st, &user.0, id, next);
            });
            match res {
                Ok(Some(new_rev)) => {
                    #[cfg(test)]
                    {
                        self.metrics.lock().delta_entries += delta_count;
                    }
                    st.revision = Some(new_rev);
                    return Ok(new_rev);
                }
                Ok(None) => {}
                Err(err) => {
                    if touched {
                        *st = IndexState {
                            user: Some(user.clone()),
                            workspace: st.workspace.clone(),
                            ..IndexState::default()
                        };
                    }
                    return Err(err);
                }
            }
        }
        // Cold start or delta log gap: rebuild once from one atomic Meta cut.
        let mut fresh = IndexState {
            user: Some(user.clone()),
            workspace: st.workspace.clone(),
            ..IndexState::default()
        };
        #[cfg(test)]
        {
            self.metrics.lock().visit_calls += 1;
        }
        let rev = meta.visit(|id, fields| {
            let rec = SessionMachineRecord::from_meta_fields(id.to_owned(), fields);
            apply_record_change(&mut fresh, &user.0, id, Some(rec));
        })?;
        fresh.revision = Some(rev);
        *st = fresh;
        Ok(rev)
    }

    fn ensure_authorized(
        &self,
        st: &mut IndexState,
        workspace: &WorkspaceId,
        user: &UserId,
        visibility: &ResolvedVisibility,
    ) -> PortResult<[u8; 32]> {
        if st.user.as_ref().is_some_and(|bound| bound != user)
            || st
                .workspace
                .as_ref()
                .is_some_and(|bound| bound != workspace)
        {
            return Err(denied());
        }
        if st.user.is_none() {
            st.user = Some(user.clone());
        }
        if st.workspace.is_none() {
            st.workspace = Some(workspace.clone());
        }
        let same_vis = st
            .cached
            .as_ref()
            .is_some_and(|cached| cached.visibility == *visibility);
        if !same_vis {
            let mut ids = BTreeSet::new();
            let mut batch = Vec::new();
            for machine_id in &visibility.owned_machine_ids {
                if let Some(candidates) = st.by_machine.get(machine_id) {
                    for id in candidates {
                        if let Some(rec) = st.records.get(id) {
                            batch.push(rec.clone());
                        }
                    }
                }
            }
            if !batch.is_empty() {
                #[cfg(test)]
                {
                    self.metrics.lock().authorize_records += batch.len();
                }
                let allowed = DesktopWindow::readable_with_visibility(
                    workspace,
                    &batch,
                    &st.records,
                    DESKTOP_WINDOW_ACCESS,
                    None,
                    &user.0,
                    visibility,
                );
                ids.extend(allowed);
            }
            st.cached = Some(AuthorizedView {
                visibility: visibility.clone(),
                ids,
                bindings: None,
                dirty_ids: HashSet::new(),
            });
        } else if let Some(cached) = st.cached.as_mut()
            && !cached.dirty_ids.is_empty()
        {
            let dirty: Vec<String> = cached.dirty_ids.drain().collect();
            let mut batch = Vec::new();
            let mut check_ids = Vec::new();
            for id in dirty {
                match st.records.get(&id) {
                    Some(rec) if is_eligible_own(rec, &user.0, visibility) => {
                        batch.push(rec.clone());
                        check_ids.push(id);
                    }
                    _ => {
                        if cached.ids.remove(&id) {
                            cached.bindings = None;
                        }
                    }
                }
            }
            if !batch.is_empty() {
                #[cfg(test)]
                {
                    self.metrics.lock().authorize_records += batch.len();
                }
                let allowed = DesktopWindow::readable_with_visibility(
                    workspace,
                    &batch,
                    &st.records,
                    DESKTOP_WINDOW_ACCESS,
                    None,
                    &user.0,
                    visibility,
                );
                for id in check_ids {
                    if allowed.contains(&id) {
                        if cached.ids.insert(id) {
                            cached.bindings = None;
                        }
                    } else if cached.ids.remove(&id) {
                        cached.bindings = None;
                    }
                }
            }
        }

        let cached = st.cached.as_mut().ok_or_else(stale)?;
        if let Some(hash) = cached.bindings {
            return Ok(hash);
        }
        #[cfg(test)]
        {
            self.metrics.lock().hash_calls += 1;
        }
        let sorted_ids: Vec<String> = cached.ids.iter().cloned().collect();
        let hash = bindings(&sorted_ids, &st.records)?;
        cached.bindings = Some(hash);
        Ok(hash)
    }
}

fn is_valid_id(id: &str) -> bool {
    id.len() <= 256 && !id.contains(['/', '\\']) && !id.chars().any(char::is_control)
}

fn is_eligible_own(
    record: &SessionMachineRecord,
    user_id: &str,
    visibility: &ResolvedVisibility,
) -> bool {
    record.user_id.as_deref() == Some(user_id)
        && record
            .machine_id
            .as_deref()
            .is_some_and(|id| !id.is_empty() && visibility.owned_machine_ids.contains(id))
        && record.parent_session_id.is_none()
        && record.id.as_deref().is_some_and(is_valid_id)
}

fn candidate_machine<'a>(record: &'a SessionMachineRecord, user_id: &str) -> Option<&'a str> {
    if record.user_id.as_deref() != Some(user_id) || record.parent_session_id.is_some() {
        return None;
    }
    if !record.id.as_deref().is_some_and(is_valid_id) {
        return None;
    }
    record.machine_id.as_deref().filter(|id| !id.is_empty())
}

fn apply_record_change(
    st: &mut IndexState,
    user_id: &str,
    id: &str,
    next: Option<SessionMachineRecord>,
) {
    let old = st.records.get(id);
    if old == next.as_ref() {
        return;
    }
    let old_machine = old.and_then(|r| r.machine_id.clone());
    let next_machine = next.as_ref().and_then(|r| r.machine_id.clone());
    let (was_eligible, now_eligible) = match st.cached.as_ref() {
        Some(cached) => (
            old.is_some_and(|r| is_eligible_own(r, user_id, &cached.visibility)),
            next.as_ref()
                .is_some_and(|r| is_eligible_own(r, user_id, &cached.visibility)),
        ),
        None => (false, false),
    };
    if let Some(prev) = st.records.remove(id)
        && let Some(machine) = candidate_machine(&prev, user_id)
    {
        let mut empty = false;
        if let Some(set) = st.by_machine.get_mut(machine) {
            set.remove(id);
            empty = set.is_empty();
        }
        if empty {
            st.by_machine.remove(machine);
        }
    }
    if let Some(record) = next {
        if let Some(machine) = candidate_machine(&record, user_id) {
            st.by_machine
                .entry(machine.to_owned())
                .or_default()
                .insert(id.to_owned());
        }
        st.records.insert(id.to_owned(), record);
    }
    if let Some(cached) = st.cached.as_mut() {
        let was_visible = cached.ids.contains(id);
        if was_visible && old_machine != next_machine {
            cached.bindings = None;
        }
        if was_visible || was_eligible || now_eligible {
            if cached.dirty_ids.len() >= MAX_DIRTY_IDS {
                st.cached = None;
            } else {
                cached.dirty_ids.insert(id.to_owned());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::visible_in;
    use super::*;
    use serde_json::json;
    use std::collections::BTreeMap;

    struct FakeMeta {
        revision: u64,
        docs: BTreeMap<String, Map<String, Value>>,
        log: Vec<(u64, String)>,
        floor: u64,
    }

    impl FakeMeta {
        fn new(rev: u64) -> Self {
            Self {
                revision: rev,
                docs: BTreeMap::new(),
                log: Vec::new(),
                floor: rev,
            }
        }

        fn put(&mut self, id: &str, fields: Value) {
            self.revision += 1;
            self.docs
                .insert(id.to_owned(), fields.as_object().unwrap().clone());
            self.log.push((self.revision, id.to_owned()));
        }

        fn remove(&mut self, id: &str) {
            self.revision += 1;
            self.docs.remove(id);
            self.log.push((self.revision, id.to_owned()));
        }

        fn reset_gap(&mut self) {
            self.revision += 1;
            self.floor = self.revision;
            self.log.clear();
        }
    }

    impl MetaSource for FakeMeta {
        fn visit(&self, mut f: impl FnMut(&str, &Map<String, Value>)) -> PortResult<u64> {
            for (id, fields) in &self.docs {
                f(id, fields);
            }
            Ok(self.revision)
        }

        fn visit_since(
            &self,
            since: u64,
            mut f: impl FnMut(&str, Option<&Map<String, Value>>),
        ) -> PortResult<Option<u64>> {
            if since < self.floor || since > self.revision {
                return Ok(None);
            }
            let mut changed = BTreeSet::new();
            for (rev, id) in &self.log {
                if *rev > since {
                    changed.insert(id.clone());
                }
            }
            for id in changed {
                f(&id, self.docs.get(&id));
            }
            Ok(Some(self.revision))
        }
    }

    fn reference_hash(
        ws: &WorkspaceId,
        user: &UserId,
        vis: &ResolvedVisibility,
        meta: &FakeMeta,
    ) -> (Vec<String>, [u8; 32]) {
        let records: HashMap<_, _> = meta
            .docs
            .iter()
            .map(|(id, fields)| {
                (
                    id.clone(),
                    SessionMachineRecord::from_meta_fields(id.clone(), fields),
                )
            })
            .collect();
        let ids = visible_in(ws, user, vis, &records);
        let hash = bindings(&ids, &records).unwrap();
        (ids, hash)
    }

    #[test]
    fn large_directory_paginates_and_updates_incrementally_with_gap_and_auth_guards() {
        let ws = WorkspaceId("ws-cloud".to_owned());
        let user = UserId("alice".to_owned());
        let mut vis = ResolvedVisibility::default();
        vis.owned_machine_ids
            .extend(["m1".to_owned(), "m2".to_owned()]);

        let mut meta = FakeMeta::new(1);
        for i in 0..1_200_usize {
            let machine = if i % 2 == 0 { "m1" } else { "m2" };
            meta.docs.insert(
                format!("s-{i:04}"),
                json!({ "machineId": machine, "userId": "alice", "title": format!("T{i}") })
                    .as_object()
                    .unwrap()
                    .clone(),
            );
        }
        // Noise: foreign owner, unowned machine, child tab.
        meta.docs.insert(
            "bob-1".to_owned(),
            json!({ "machineId": "m1", "userId": "bob", "title": "Secret" })
                .as_object()
                .unwrap()
                .clone(),
        );
        meta.docs.insert(
            "unowned-1".to_owned(),
            json!({ "machineId": "m-other", "userId": "alice", "title": "No" })
                .as_object()
                .unwrap()
                .clone(),
        );
        meta.docs.insert(
            "child-1".to_owned(),
            json!({
                "machineId": "noise-child-m",
                "userId": "alice",
                "parentSessionId": "s-0000",
                "title": "Child"
            })
            .as_object()
            .unwrap()
            .clone(),
        );
        meta.docs.insert(
            "empty-m".to_owned(),
            json!({ "machineId": "", "userId": "alice", "title": "Empty" })
                .as_object()
                .unwrap()
                .clone(),
        );
        meta.docs.insert(
            "bad/id".to_owned(),
            json!({ "machineId": "noise-bad-id-m", "userId": "alice", "title": "Bad" })
                .as_object()
                .unwrap()
                .clone(),
        );

        let index = CloudIndex::new();
        let (rev1, wanted1) = index.sync_with(&meta, &user).unwrap();
        assert_eq!(
            wanted1,
            HashSet::from(["m1".into(), "m2".into(), "m-other".into()])
        );
        // Cross-account and cross-workspace reuse fail closed.
        assert_eq!(
            index
                .sync_with(&meta, &UserId("bob".to_owned()))
                .unwrap_err()
                .kind,
            lody_ports::PortErrorKind::Forbidden
        );
        let (hash1, page1, next1) = index.page_slice(rev1, &ws, &user, &vis, 0, 40).unwrap();
        assert_eq!(
            index
                .page_slice(
                    rev1,
                    &WorkspaceId("ws-other".to_owned()),
                    &user,
                    &vis,
                    0,
                    40
                )
                .unwrap_err()
                .kind,
            lody_ports::PortErrorKind::Forbidden
        );
        let (ref_ids1, ref_hash1) = reference_hash(&ws, &user, &vis, &meta);
        assert_eq!(hash1, ref_hash1);
        assert_eq!(page1.len(), 40);
        assert_eq!(next1, Some(40));
        assert_eq!(index.metrics.lock().visit_calls, 1);
        assert_eq!(index.metrics.lock().authorize_records, 1_200);
        assert_eq!(index.metrics.lock().hash_calls, 1);

        // Page 2 with zero changes: zero visit, zero authorize, zero hash.
        let (rev1b, _) = index.sync_with(&meta, &user).unwrap();
        let (hash1b, page2, next2) = index.page_slice(rev1b, &ws, &user, &vis, 40, 40).unwrap();
        assert_eq!(hash1b, ref_hash1);
        assert_eq!(page2.len(), 40);
        assert_eq!(page2[0].0, ref_ids1[40]);
        assert_eq!(next2, Some(80));
        assert_eq!(index.metrics.lock().visit_calls, 1);
        assert_eq!(index.metrics.lock().authorize_records, 1_200);
        assert_eq!(index.metrics.lock().hash_calls, 1);

        // Single content/title edit: delta sees 1 entry, zero authorize, zero hash.
        meta.put(
            "s-0500",
            json!({ "machineId": "m1", "userId": "alice", "title": "Renamed" }),
        );
        let (rev2, hash2) = index.sync_and_hash_with(&meta, &ws, &user, &vis).unwrap();
        assert_eq!(hash2, ref_hash1);
        assert_eq!(index.metrics.lock().visit_calls, 1);
        assert_eq!(index.metrics.lock().delta_entries, 1);
        assert_eq!(index.metrics.lock().authorize_records, 1_200);
        assert_eq!(index.metrics.lock().hash_calls, 1);
        assert_eq!(rev2, meta.revision);

        // Burst of >MAX_DIRTY_IDS foreign/unowned/child mutations never evicts cache or re-hashes.
        for i in 0..300_usize {
            meta.put(
                &format!("noise-{i}"),
                json!({ "machineId": "m1", "userId": "bob", "title": "Other" }),
            );
            meta.put(
                &format!("child-noise-{i}"),
                json!({
                    "machineId": "m1",
                    "userId": "alice",
                    "parentSessionId": "s-0000",
                    "title": "Child"
                }),
            );
        }
        let (_, hash_after_noise) = index.sync_and_hash_with(&meta, &ws, &user, &vis).unwrap();
        assert_eq!(hash_after_noise, ref_hash1);
        assert_eq!(index.metrics.lock().visit_calls, 1);
        assert_eq!(index.metrics.lock().authorize_records, 1_200);
        assert_eq!(index.metrics.lock().hash_calls, 1);

        // Continuous append of 5 visible sessions authorizes only 1 record per revision.
        for i in 0..5_usize {
            meta.put(
                &format!("append-{i}"),
                json!({ "machineId": "m1", "userId": "alice", "title": "Appended" }),
            );
            let (_, hash_app) = index.sync_and_hash_with(&meta, &ws, &user, &vis).unwrap();
            let (_, ref_app) = reference_hash(&ws, &user, &vis, &meta);
            assert_eq!(hash_app, ref_app);
        }
        assert_eq!(index.metrics.lock().visit_calls, 1);
        assert_eq!(index.metrics.lock().authorize_records, 1_205);
        assert_eq!(index.metrics.lock().hash_calls, 6);

        // Deleting a foreign session triggers zero re-authorization and zero re-hash.
        meta.remove("noise-0");
        let (_, hash_del_noise) = index.sync_and_hash_with(&meta, &ws, &user, &vis).unwrap();
        let (_, ref_del_noise) = reference_hash(&ws, &user, &vis, &meta);
        assert_eq!(hash_del_noise, ref_del_noise);
        assert_eq!(index.metrics.lock().authorize_records, 1_205);
        assert_eq!(index.metrics.lock().hash_calls, 6);

        // Single machine reassignment: authorizes only 1 record, updates hash.
        meta.put(
            "s-0500",
            json!({ "machineId": "m2", "userId": "alice", "title": "Renamed" }),
        );
        let (_, hash3) = index.sync_and_hash_with(&meta, &ws, &user, &vis).unwrap();
        let (_, ref_hash3) = reference_hash(&ws, &user, &vis, &meta);
        assert_eq!(hash3, ref_hash3);
        assert_ne!(hash3, hash2);
        assert_eq!(index.metrics.lock().visit_calls, 1);
        assert_eq!(index.metrics.lock().authorize_records, 1_206);
        assert_eq!(index.metrics.lock().hash_calls, 7);

        // Deleting a visible session removes directly without calling readable_with_visibility.
        meta.remove("append-0");
        let (_, hash_del_vis) = index.sync_and_hash_with(&meta, &ws, &user, &vis).unwrap();
        let (_, ref_del_vis) = reference_hash(&ws, &user, &vis, &meta);
        assert_eq!(hash_del_vis, ref_del_vis);
        assert_eq!(index.metrics.lock().authorize_records, 1_206);
        assert_eq!(index.metrics.lock().hash_calls, 8);

        // Revoking machine m2 hides all m2 sessions immediately.
        let mut vis_m1_only = ResolvedVisibility::default();
        vis_m1_only.owned_machine_ids.insert("m1".to_owned());
        let (hash4, slice4, _) = index
            .page_slice(meta.revision, &ws, &user, &vis_m1_only, 0, 40)
            .unwrap();
        let (ref_ids4, ref_hash4) = reference_hash(&ws, &user, &vis_m1_only, &meta);
        assert_eq!(hash4, ref_hash4);
        assert!(slice4.iter().all(|(_, m)| m == "m1"));
        assert_eq!(slice4[0].0, ref_ids4[0]);

        // Gap resets delta log and rebuilds once cleanly.
        meta.remove("s-0000");
        meta.reset_gap();
        let (rev5, hash5) = index
            .sync_and_hash_with(&meta, &ws, &user, &vis_m1_only)
            .unwrap();
        let (_, ref_hash5) = reference_hash(&ws, &user, &vis_m1_only, &meta);
        assert_eq!(rev5, meta.revision);
        assert_eq!(hash5, ref_hash5);
        assert_eq!(index.metrics.lock().visit_calls, 2);
    }

    #[test]
    fn first_page_coalesces_delta_moves_and_fails_busy_or_denied_without_over_scanning() {
        use super::super::{AttemptError, FIRST_PAGE_MAX_RETRIES, finish_attempt};

        let ws = WorkspaceId("ws-cloud".to_owned());
        let user = UserId("alice".to_owned());
        let mut vis = ResolvedVisibility::default();
        vis.owned_machine_ids
            .extend(["m1".to_owned(), "m2".to_owned()]);

        let mut meta = FakeMeta::new(1);
        for i in 0..400_usize {
            meta.docs.insert(
                format!("s-{i:04}"),
                json!({ "machineId": "m1", "userId": "alice", "title": format!("T{i}") })
                    .as_object()
                    .unwrap()
                    .clone(),
            );
        }
        let index = CloudIndex::new();
        let mut fetched: Option<(ResolvedVisibility, HashSet<String>)> = None;
        let mut vis_fetches = 0usize;
        let mut settled = None;

        // First page survives 2 concurrent baseline deltas via visit_since only.
        for attempt in 0..=FIRST_PAGE_MAX_RETRIES {
            let (rev, wanted) = index.sync_with(&meta, &user).unwrap();
            let needs_fetch = match &fetched {
                Some((_, prior)) => !wanted.is_subset(prior),
                None => true,
            };
            if needs_fetch {
                vis_fetches += 1;
                fetched = Some((vis.clone(), wanted.clone()));
            }
            if attempt == 0 {
                // Content-only edit during attempt 0.
                meta.put(
                    "s-0010",
                    json!({ "machineId": "m1", "userId": "alice", "title": "Renamed" }),
                );
            } else if attempt == 1 {
                // New session on a new machine during attempt 1 triggers re-fetch.
                meta.put(
                    "s-new",
                    json!({ "machineId": "m2", "userId": "alice", "title": "New" }),
                );
            }
            if meta.revision != rev {
                assert!(
                    finish_attempt(
                        0,
                        attempt,
                        FIRST_PAGE_MAX_RETRIES,
                        AttemptError::RevisionMoved,
                    )
                    .is_none()
                );
                continue;
            }
            let (hash, slice, _) = index.page_slice(rev, &ws, &user, &vis, 0, 40).unwrap();
            settled = Some((rev, hash, slice));
            break;
        }

        let (rev_ok, hash_ok, slice_ok) = settled.expect("first page settles on attempt 2");
        let (_, ref_hash) = reference_hash(&ws, &user, &vis, &meta);
        assert_eq!(rev_ok, meta.revision);
        assert_eq!(hash_ok, ref_hash);
        assert_eq!(slice_ok.len(), 40);
        assert_eq!(vis_fetches, 2); // initial + new machine m2
        assert_eq!(index.metrics.lock().visit_calls, 1); // zero extra full scans
        assert_eq!(index.metrics.lock().visit_since_calls, 2);
        assert_eq!(index.metrics.lock().authorize_records, 401);
        assert_eq!(index.metrics.lock().hash_calls, 1);

        // Persistent revision churn stops after 1 + FIRST_PAGE_MAX_RETRIES and returns Unavailable.
        let mut busy_err = None;
        for attempt in 0..=FIRST_PAGE_MAX_RETRIES {
            busy_err = finish_attempt(
                0,
                attempt,
                FIRST_PAGE_MAX_RETRIES,
                AttemptError::RevisionMoved,
            );
        }
        assert_eq!(
            busy_err.unwrap().kind,
            lody_ports::PortErrorKind::Unavailable
        );

        // Continuation (offset > 0) never retries and returns Conflict (stale).
        let cont_err = finish_attempt(40, 0, FIRST_PAGE_MAX_RETRIES, AttemptError::RevisionMoved);
        assert_eq!(cont_err.unwrap().kind, lody_ports::PortErrorKind::Conflict);

        // Authorization failures never retry on first page.
        let auth_err = finish_attempt(0, 0, FIRST_PAGE_MAX_RETRIES, AttemptError::Fatal(denied()));
        assert_eq!(auth_err.unwrap().kind, lody_ports::PortErrorKind::Forbidden);
    }
}
