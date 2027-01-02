//! Lightweight, read-only live Meta projection handle for Next conversation lists.

use super::{
    DesktopWindow, DocState, NextChangeLog, SharedMetaState, SharedWorkspaceMeta,
    acquire_shared_meta, is_native_session_doc_id,
};
use crate::rooms::SESSION_DOC_PREFIX;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use parking_lot::Mutex;
use serde_json::{Map, Value};
use std::borrow::Cow;
use std::ops::Bound;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

/// Shared, read-only view over a workspace's live Meta projection.
///
/// Holds a strong [`Arc`] to the shared observation and delta log so multiple
/// local-window readers reuse one subscription and release both when dropped.
#[derive(Clone)]
pub struct NextMeta {
    shared: Arc<SharedWorkspaceMeta>,
    cancel: CancellationToken,
    log: Arc<Mutex<NextChangeLog>>,
}

impl DesktopWindow {
    /// Check an already open local workspace without connecting, switching the
    /// active workspace, or reading credentials for a remote.
    pub fn next_local_read_only(&self, ws: &WorkspaceId) -> PortResult<bool> {
        let runtime = self.runtime();
        if !lody_ports::is_local_workspace_id(&ws.0) || !runtime.verified_plain_workspace(ws) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "local workspace required",
            ));
        }
        self.require_attached(ws)?;
        Ok(runtime.read_only_offline() || runtime.workspace_read_only_for(ws))
    }

    /// Acquires a shared [`NextMeta`] handle backed by the workspace's live Meta observation.
    pub async fn next_meta(self: &Arc<Self>, ws: &WorkspaceId) -> PortResult<NextMeta> {
        self.require_attached(ws)?;
        let cancel = self.closed_token();
        let shared = acquire_shared_meta(self.runtime(), ws).await?;
        tokio::select! {
            biased;
            () = cancel.cancelled() => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "desktop window closed",
                ));
            }
            res = shared.wait_ready() => res?,
        }
        let log = {
            let mut st = shared.state.lock();
            check_open(&st, &cancel, &shared.cancel)?;
            attach_log(&mut st)
        };
        Ok(NextMeta {
            shared,
            cancel,
            log,
        })
    }
}

impl NextMeta {
    #[cfg(test)]
    fn from_shared(shared: Arc<SharedWorkspaceMeta>, cancel: CancellationToken) -> Self {
        let log = {
            let mut st = shared.state.lock();
            attach_log(&mut st)
        };
        Self {
            shared,
            cancel,
            log,
        }
    }

    /// Returns whether both handles observe the same shared workspace Meta source.
    pub fn same_source(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.shared, &other.shared)
    }

    /// Whether this window can still read its existing local projection.
    pub fn is_ready(&self) -> bool {
        let state = self.shared.state.lock();
        state.initialized && check_open(&state, &self.cancel, &self.shared.cancel).is_ok()
    }

    /// Returns the current monotonic projection revision.
    pub fn revision(&self) -> u64 {
        self.shared.current_revision()
    }

    /// Reports whether `id` (or any session when `None`) changed strictly after
    /// `since`, without cloning or merging metadata. Coverage gaps return `true`.
    pub fn session_changed_since(&self, since: u64, id: Option<&str>) -> PortResult<(u64, bool)> {
        let st = self.shared.state.lock();
        check_open(&st, &self.cancel, &self.shared.cancel)?;
        let log = self.log.lock();
        Ok((st.revision, log.changed_since(since, st.revision, id)))
    }

    /// Visits each deduplicated `session-*` id changed strictly after `since` at
    /// one atomic revision, passing `None` when the session is deleted or no longer
    /// live. Returns `Ok(Ok(None))` without invoking `f` if coverage is unavailable
    /// (snapshot replacement, eviction, gap, or `since` ahead of current revision).
    /// Stops immediately and returns `Ok(Err(err))` on the first callback error.
    pub fn try_visit_since<E>(
        &self,
        since: u64,
        mut f: impl FnMut(&str, Option<&Map<String, Value>>) -> Result<(), E>,
    ) -> PortResult<Result<Option<u64>, E>> {
        let st = self.shared.state.lock();
        check_open(&st, &self.cancel, &self.shared.cancel)?;
        let log = self.log.lock();
        let Some(ids) = log.since(since, st.revision) else {
            return Ok(Ok(None));
        };
        let mut doc_id = String::new();
        for session_id in ids {
            doc_id.clear();
            doc_id.push_str(SESSION_DOC_PREFIX);
            doc_id.push_str(session_id);
            let res = match st.projection.docs.get(&doc_id).and_then(live_session_meta) {
                Some(meta) => f(session_id, Some(&meta)),
                None => f(session_id, None),
            };
            if let Err(err) = res {
                return Ok(Err(err));
            }
        }
        Ok(Ok(Some(st.revision)))
    }

    /// Visits each deduplicated `session-*` id changed strictly after `since` at
    /// one atomic revision, passing `None` when the session is deleted or no longer
    /// live. Returns `Ok(None)` without invoking `f` if coverage is unavailable
    /// (snapshot replacement, eviction, gap, or `since` ahead of current revision).
    pub fn visit_since(
        &self,
        since: u64,
        mut f: impl FnMut(&str, Option<&Map<String, Value>>),
    ) -> PortResult<Option<u64>> {
        match self.try_visit_since(since, |id, meta| {
            f(id, meta);
            Ok::<(), std::convert::Infallible>(())
        })? {
            Ok(cut) => Ok(cut),
            Err(never) => match never {},
        }
    }

    /// Visits every live, non-tombstoned `session-*` entry at one atomic revision,
    /// stopping immediately and returning `Ok(Err(err))` on the first callback error.
    pub fn try_visit<E>(
        &self,
        mut f: impl FnMut(&str, &Map<String, Value>) -> Result<(), E>,
    ) -> PortResult<Result<u64, E>> {
        let st = self.shared.state.lock();
        check_open(&st, &self.cancel, &self.shared.cancel)?;
        for (doc_id, doc) in st
            .projection
            .docs
            .range::<str, _>((Bound::Included(SESSION_DOC_PREFIX), Bound::Unbounded))
        {
            let Some(session_id) = doc_id.strip_prefix(SESSION_DOC_PREFIX) else {
                break;
            };
            if !is_native_session_doc_id(doc_id) {
                continue;
            }
            if let Some(meta) = live_session_meta(doc)
                && let Err(err) = f(session_id, &meta)
            {
                return Ok(Err(err));
            }
        }
        Ok(Ok(st.revision))
    }

    /// Visits every live, non-tombstoned `machine-*` entry at one atomic revision.
    pub fn visit_machines(&self, mut f: impl FnMut(&str, &Map<String, Value>)) -> PortResult<u64> {
        const MACHINE_DOC_PREFIX: &str = "machine-";
        let st = self.shared.state.lock();
        check_open(&st, &self.cancel, &self.shared.cancel)?;
        for (doc_id, doc) in st
            .projection
            .docs
            .range::<str, _>((Bound::Included(MACHINE_DOC_PREFIX), Bound::Unbounded))
        {
            let Some(machine_id) = doc_id.strip_prefix(MACHINE_DOC_PREFIX) else {
                break;
            };
            if machine_id.is_empty() {
                continue;
            }
            if let Some(meta) = live_session_meta(doc) {
                f(machine_id, &meta);
            }
        }
        Ok(st.revision)
    }

    /// Visits every live, non-tombstoned `session-*` entry at one atomic revision.
    ///
    /// Passes the session id (with `session-` stripped) and flat merged Meta object
    /// without building a full snapshot. The callback runs under the projection lock
    /// and must not re-enter [`NextMeta`].
    pub fn visit(&self, mut f: impl FnMut(&str, &Map<String, Value>)) -> PortResult<u64> {
        match self.try_visit(|id, meta| {
            f(id, meta);
            Ok::<(), std::convert::Infallible>(())
        })? {
            Ok(rev) => Ok(rev),
            Err(never) => match never {},
        }
    }

    /// Read the live header and its revision under one projection lock. The
    /// id omits the `session-` prefix. Absence is observed at the same cut.
    pub fn session(&self, id: &str) -> PortResult<(u64, Option<Map<String, Value>>)> {
        let st = self.shared.state.lock();
        check_open(&st, &self.cancel, &self.shared.cancel)?;
        let doc_id = format!("{SESSION_DOC_PREFIX}{id}");
        if !is_native_session_doc_id(&doc_id) {
            return Ok((st.revision, None));
        }
        let header = st
            .projection
            .docs
            .get(&doc_id)
            .and_then(live_session_meta)
            .map(Cow::into_owned);
        Ok((st.revision, header))
    }

    /// Waits until the projection revision differs from `revision`.
    ///
    /// Returns an `Unavailable` error instead of busy-waiting when the source
    /// fails, the shared observation closes, or the owning window closes.
    /// Subscribes before checking state so concurrent waiters cannot miss wakeups.
    pub async fn changed(&self, revision: u64) -> PortResult<()> {
        let mut rx = self.shared.progress_tx.subscribe();
        loop {
            {
                let st = self.shared.state.lock();
                check_open(&st, &self.cancel, &self.shared.cancel)?;
                if st.revision != revision {
                    return Ok(());
                }
            }
            tokio::select! {
                biased;
                () = self.cancel.cancelled() => {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "desktop window closed",
                    ));
                }
                () = self.shared.cancel.cancelled() => {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "meta observation closed",
                    ));
                }
                res = rx.changed() => {
                    if res.is_err() {
                        return Err(PortError::new(
                            PortErrorKind::Unavailable,
                            "meta observation closed",
                        ));
                    }
                }
            }
        }
    }
}

fn attach_log(st: &mut SharedMetaState) -> Arc<Mutex<NextChangeLog>> {
    if let Some(existing) = st.next_log.upgrade() {
        return existing;
    }
    let fresh = Arc::new(Mutex::new(NextChangeLog::new(st.revision)));
    st.next_log = Arc::downgrade(&fresh);
    fresh
}

fn check_open(
    st: &SharedMetaState,
    cancel: &CancellationToken,
    shared_cancel: &CancellationToken,
) -> PortResult<()> {
    if let Some(err) = &st.failed {
        return Err(PortError::new(PortErrorKind::Unavailable, err.clone()));
    }
    if cancel.is_cancelled() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "desktop window closed",
        ));
    }
    if shared_cancel.is_cancelled() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "meta observation closed",
        ));
    }
    Ok(())
}

fn live_session_meta(doc: &DocState) -> Option<Cow<'_, Map<String, Value>>> {
    if doc.exists != Some(true) {
        return None;
    }
    let meta = if doc.legacy_meta.is_empty() {
        Cow::Borrowed(&doc.field_meta)
    } else {
        let mut merged = doc.legacy_meta.clone();
        for (k, v) in &doc.field_meta {
            merged.insert(k.clone(), v.clone());
        }
        Cow::Owned(merged)
    };
    Some(meta)
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::super::{MetaRegistryKey, meta_registry};
    use super::*;
    use crate::desktop_workspace::test_support::{
        StubControlBackend, StubHostBridge, spawn_drain_repo_client, test_server_profile,
    };
    use crate::e2ee::PlaintextStubE2eeEngine;
    use crate::runtime::LodyClientRuntime;
    use lody_ports::VirtualClock;
    use parking_lot::Mutex;
    use serde_json::json;
    use std::collections::BTreeMap;
    use std::time::Duration;
    use tokio::sync::watch;

    fn make_runtime() -> (Arc<LodyClientRuntime>, tokio::task::JoinHandle<()>) {
        let (repo_client, server_task) = spawn_drain_repo_client(64 * 1024);
        let profile = test_server_profile("inst-next-meta-tests", None);
        let runtime = Arc::new(LodyClientRuntime::new(
            repo_client,
            Arc::new(StubControlBackend::new(profile, "u-test")),
            Arc::new(StubHostBridge),
            Arc::new(PlaintextStubE2eeEngine::new()),
            Arc::new(VirtualClock::new(1_700_000_000_000)),
        ));
        (runtime, server_task)
    }

    fn make_shared(
        runtime: Arc<LodyClientRuntime>,
        ws: &str,
        revision: u64,
    ) -> (MetaRegistryKey, Arc<SharedWorkspaceMeta>) {
        let key = (Arc::as_ptr(&runtime) as usize, ws.to_owned());
        let (progress_tx, _) = watch::channel(0_u64);
        let shared = Arc::new(SharedWorkspaceMeta {
            _runtime: runtime,
            key: key.clone(),
            cancel: CancellationToken::new(),
            state: Mutex::new(SharedMetaState {
                revision,
                initialized: true,
                ..SharedMetaState::default()
            }),
            progress_tx,
        });
        meta_registry()
            .lock()
            .insert(key.clone(), Arc::downgrade(&shared));
        (key, shared)
    }

    fn doc_state(exists: Option<bool>, legacy: Value, fields: Value) -> DocState {
        DocState {
            exists,
            legacy_meta: legacy.as_object().cloned().unwrap_or_default(),
            field_meta: fields.as_object().cloned().unwrap_or_default(),
        }
    }

    #[tokio::test]
    async fn visit_and_session_return_only_live_merged_sessions() {
        let (runtime, server_task) = make_runtime();
        let (_key, shared) = make_shared(runtime, "ws-next-visit", 7);
        {
            let mut st = shared.state.lock();
            st.projection.docs.insert(
                "session-alpha".to_owned(),
                doc_state(
                    Some(true),
                    json!({ "title": "Legacy", "machineId": "m-1" }),
                    json!({ "title": "Live", "isArchived": false }),
                ),
            );
            st.projection.docs.insert(
                "session-deleted".to_owned(),
                doc_state(Some(false), json!({}), json!({ "title": "Gone" })),
            );
            st.projection.docs.insert(
                "session-unknown".to_owned(),
                doc_state(None, json!({}), json!({ "title": "Unknown" })),
            );
            st.projection.docs.insert(
                "session-comment-legacy".to_owned(),
                doc_state(Some(true), json!({}), json!({ "title": "Comment" })),
            );
            st.projection.docs.insert(
                "session-".to_owned(),
                doc_state(Some(true), json!({}), json!({ "title": "Empty" })),
            );
            st.projection.docs.insert(
                "machine-m-1".to_owned(),
                doc_state(Some(true), json!({}), json!({ "name": "Host" })),
            );
            st.projection.docs.insert(
                "today-u-2026-12-30".to_owned(),
                doc_state(Some(true), json!({}), json!({ "title": "Today" })),
            );
        }

        let meta = NextMeta::from_shared(shared, CancellationToken::new());
        let mut seen = BTreeMap::new();
        let rev = meta
            .visit(|id, value| {
                seen.insert(id.to_owned(), value.clone());
            })
            .expect("visit succeeds");
        assert_eq!(rev, 7);
        assert_eq!(seen.len(), 1);
        let expected = json!({
            "title": "Live",
            "machineId": "m-1",
            "isArchived": false,
        });
        let expected = expected.as_object().expect("meta").clone();
        assert_eq!(seen.get("alpha"), Some(&expected));
        assert_eq!(
            meta.session("alpha").expect("session alpha"),
            (rev, Some(expected))
        );
        for absent in ["deleted", "unknown", "comment-legacy", "", "session-alpha"] {
            assert_eq!(
                meta.session(absent).expect("absent session"),
                (rev, None),
                "{absent}"
            );
        }
        assert_eq!(
            meta.session("missing").expect("missing session"),
            (rev, None)
        );
        server_task.abort();
    }

    #[tokio::test]
    async fn changed_wakes_multiple_waiters_and_source_errors_fail_reads() {
        let (runtime, server_task) = make_runtime();
        let (key, shared) = make_shared(runtime, "ws-next-wait", 10);
        let meta_a = NextMeta::from_shared(Arc::clone(&shared), CancellationToken::new());
        let meta_b = NextMeta::from_shared(Arc::clone(&shared), CancellationToken::new());

        // Already-stale revision returns immediately without blocking.
        tokio::time::timeout(Duration::from_secs(1), meta_a.changed(9))
            .await
            .expect("stale revision wakes immediately")
            .expect("open source");

        let waiter_a = tokio::spawn({
            let m = meta_a.clone();
            async move {
                m.changed(10).await.expect("waiter a open");
                m.revision()
            }
        });
        let waiter_b = tokio::spawn({
            let m = meta_b.clone();
            async move {
                m.changed(10).await.expect("waiter b open");
                m.revision()
            }
        });
        tokio::task::yield_now().await;
        {
            let mut st = shared.state.lock();
            st.revision = 11;
        }
        shared.notify_progress();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), waiter_a)
                .await
                .expect("waiter a")
                .expect("join a"),
            11
        );
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), waiter_b)
                .await
                .expect("waiter b")
                .expect("join b"),
            11
        );

        // Source failure wakes waiters and fails subsequent visit/session calls.
        let fail_waiter = tokio::spawn({
            let m = meta_a.clone();
            async move { m.changed(11).await }
        });
        tokio::task::yield_now().await;
        {
            let mut st = shared.state.lock();
            st.failed = Some("source_disconnected".to_owned());
        }
        shared.notify_progress();
        let fail_err = tokio::time::timeout(Duration::from_secs(2), fail_waiter)
            .await
            .expect("fail waiter")
            .expect("join fail waiter")
            .expect_err("failed source must error");
        assert_eq!(fail_err.kind, PortErrorKind::Unavailable);
        assert_eq!(
            meta_a.visit(|_, _| {}).expect_err("visit must fail").kind,
            PortErrorKind::Unavailable
        );
        assert_eq!(
            meta_b.session("alpha").expect_err("session must fail").kind,
            PortErrorKind::Unavailable
        );

        // Dropping one reader keeps the shared observation alive; dropping the last releases it.
        drop(meta_a);
        assert!(!shared.cancel.is_cancelled());
        assert!(meta_registry().lock().contains_key(&key));
        let shared_cancel = shared.cancel.clone();
        drop(shared);
        drop(meta_b);
        assert!(shared_cancel.is_cancelled());
        assert!(!meta_registry().lock().contains_key(&key));
        server_task.abort();
    }

    #[tokio::test]
    async fn window_close_wakes_waiter_and_fails_reads_without_affecting_sibling() {
        let (runtime, server_task) = make_runtime();
        let (_key, shared) = make_shared(Arc::clone(&runtime), "ws-next-close", 3);
        let win_a = Arc::new(DesktopWindow::new(Arc::clone(&runtime), Arc::new(|_| {})));
        let win_b = Arc::new(DesktopWindow::new(Arc::clone(&runtime), Arc::new(|_| {})));
        let meta_a = NextMeta::from_shared(Arc::clone(&shared), win_a.closed_token());
        let meta_b = NextMeta::from_shared(shared, win_b.closed_token());

        let waiter = tokio::spawn({
            let m = meta_a.clone();
            async move { m.changed(3).await }
        });
        tokio::task::yield_now().await;
        drop(win_a);
        let close_err = tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .expect("closed window wakes waiter")
            .expect("join waiter")
            .expect_err("closed window must error");
        assert_eq!(close_err.kind, PortErrorKind::Unavailable);
        assert_eq!(
            meta_a.visit(|_, _| {}).expect_err("closed visit").kind,
            PortErrorKind::Unavailable
        );
        assert_eq!(meta_b.visit(|_, _| {}).expect("sibling still open"), 3);

        // Cancelling the shared observation without setting `failed` still fails waiters and reads.
        let shared_waiter = tokio::spawn({
            let m = meta_b.clone();
            async move { m.changed(3).await }
        });
        tokio::task::yield_now().await;
        meta_b.shared.cancel.cancel();
        let shared_err = tokio::time::timeout(Duration::from_secs(2), shared_waiter)
            .await
            .expect("cancelled shared observation wakes waiter")
            .expect("join shared waiter")
            .expect_err("cancelled shared observation must error");
        assert_eq!(shared_err.kind, PortErrorKind::Unavailable);
        assert_eq!(
            meta_b.visit(|_, _| {}).expect_err("cancelled visit").kind,
            PortErrorKind::Unavailable
        );
        assert_eq!(
            meta_b.session("alpha").expect_err("cancelled session").kind,
            PortErrorKind::Unavailable
        );
        drop(win_b);
        server_task.abort();
    }

    #[tokio::test]
    async fn next_meta_rejects_unattached_workspace() {
        let (runtime, server_task) = make_runtime();
        let win = Arc::new(DesktopWindow::new(runtime, Arc::new(|_| {})));
        let err = match win.next_meta(&WorkspaceId("ws-detached".to_owned())).await {
            Ok(_) => panic!("unattached workspace must fail"),
            Err(err) => err,
        };
        assert_eq!(err.kind, PortErrorKind::Unavailable);
        server_task.abort();
    }

    fn meta_obj(value: Value) -> Map<String, Value> {
        value.as_object().expect("meta").clone()
    }

    fn set_doc(st: &mut SharedMetaState, doc_id: &str, exists: bool, fields: Value) {
        st.projection.docs.insert(
            doc_id.to_owned(),
            doc_state(Some(exists), json!({}), fields),
        );
    }

    fn delta_ids(ids: &[&str]) -> std::collections::BTreeSet<String> {
        ids.iter().map(|id| (*id).to_owned()).collect()
    }

    type SessionChanges = BTreeMap<String, Option<Map<String, Value>>>;

    fn collect_since(meta: &NextMeta, since: u64) -> Option<(u64, SessionChanges)> {
        let (mut seen, mut calls) = (BTreeMap::new(), 0usize);
        let rev = meta
            .visit_since(since, |id, val| {
                calls += 1;
                seen.insert(id.to_owned(), val.cloned());
            })
            .expect("visit_since ok");
        let Some(rev) = rev else {
            assert_eq!(calls, 0, "callback invoked on gap");
            return None;
        };
        assert_eq!(calls, seen.len(), "duplicate id callback");
        Some((rev, seen))
    }

    fn collect_live(meta: &NextMeta) -> (u64, BTreeMap<String, Map<String, Value>>) {
        let mut live = BTreeMap::new();
        let rev = meta
            .visit(|id, val| {
                live.insert(id.to_owned(), val.clone());
            })
            .expect("visit ok");
        (rev, live)
    }

    fn apply_delta_to_map(map: &mut BTreeMap<String, Map<String, Value>>, delta: &SessionChanges) {
        for (id, value) in delta {
            match value {
                Some(meta) => {
                    map.insert(id.clone(), meta.clone());
                }
                None => {
                    map.remove(id);
                }
            }
        }
    }

    #[tokio::test]
    async fn visit_since_and_changed_since_cover_deltas_snapshots_eviction_and_multi_window() {
        let (runtime, server_task) = make_runtime();
        let (_key, shared) = make_shared(Arc::clone(&runtime), "ws-next-delta", 1);
        let (_key2, other_shared) = make_shared(runtime, "ws-next-other", 1);

        // No NextMeta handle -> advance_delta keeps no log.
        {
            let mut st = shared.state.lock();
            st.advance_delta(&delta_ids(&["session-idle"]));
            assert!(st.next_log.upgrade().is_none());
        }

        let meta_a = NextMeta::from_shared(Arc::clone(&shared), CancellationToken::new());
        let meta_b = NextMeta::from_shared(Arc::clone(&shared), CancellationToken::new());
        let other = NextMeta::from_shared(other_shared, CancellationToken::new());
        assert!(meta_a.same_source(&meta_b));
        assert!(!meta_a.same_source(&other));
        assert!(Arc::ptr_eq(&meta_a.log, &meta_b.log));
        drop(other);

        let (_, mut mirror) = collect_live(&meta_a);
        let a_meta = meta_obj(json!({ "title": "A2" }));
        // Rev 3: session-a + session-b; Rev 4: update session-a + tombstone session-b; Rev 5: flock-only.
        {
            let mut st = shared.state.lock();
            set_doc(&mut st, "session-a", true, Value::Object(a_meta.clone()));
            set_doc(&mut st, "session-b", true, json!({ "title": "B1" }));
            st.advance_delta(&delta_ids(&[
                "session-a",
                "session-b",
                "session-comment-skip",
            ]));
            set_doc(&mut st, "session-b", false, json!({ "title": "B1" }));
            st.advance_delta(&delta_ids(&["session-a", "session-b"]));
            st.advance_delta(&std::collections::BTreeSet::new());
        }

        assert_eq!(
            meta_a.session_changed_since(2, None).expect("any"),
            (5, true)
        );
        assert_eq!(
            meta_a.session_changed_since(2, Some("a")).expect("a"),
            (5, true)
        );
        assert_eq!(
            meta_a
                .session_changed_since(2, Some("missing"))
                .expect("missing"),
            (5, false)
        );
        assert_eq!(
            meta_a.session_changed_since(4, None).expect("flock-only"),
            (5, false)
        );
        assert_eq!(
            meta_a.session_changed_since(5, None).expect("at current"),
            (5, false)
        );
        assert_eq!(
            meta_a
                .session_changed_since(99, Some("a"))
                .expect("ahead gap"),
            (5, true)
        );

        let (rev, seen) = collect_since(&meta_b, 2).expect("visit_since ok");
        assert_eq!(rev, 5);
        assert_eq!(
            seen,
            BTreeMap::from([("a".to_owned(), Some(a_meta)), ("b".to_owned(), None)])
        );
        apply_delta_to_map(&mut mirror, &seen);
        assert_eq!(collect_live(&meta_a), (5, mirror));

        // Snapshot reset invalidates older revisions and reports gap as changed.
        shared.state.lock().advance_snapshot();
        assert_eq!(collect_since(&meta_a, 5), None);
        assert_eq!(
            meta_b
                .session_changed_since(5, Some("a"))
                .expect("snap gap"),
            (6, true)
        );

        // Single oversized batch (> MAX_NEXT_LOG_IDS) resets coverage without overflowing.
        {
            let huge: std::collections::BTreeSet<String> = (0..=super::super::MAX_NEXT_LOG_IDS)
                .map(|i| format!("session-h{i}"))
                .collect();
            let mut st = shared.state.lock();
            st.advance_delta(&huge);
        }
        assert_eq!(collect_since(&meta_a, 6), None);
        assert_eq!(meta_a.log.lock().latest.len(), 0);

        // Dropping all NextMeta handles releases the Weak log cleanly.
        drop(meta_a);
        assert!(shared.state.lock().next_log.upgrade().is_some());
        drop(meta_b);
        assert!(shared.state.lock().next_log.upgrade().is_none());
        server_task.abort();
    }

    #[tokio::test]
    async fn visit_since_coalesces_streaming_edits_and_evicts_only_distinct_sessions() {
        let (runtime, server_task) = make_runtime();
        let (_key, shared) = make_shared(runtime, "ws-next-since", 0);
        let meta = NextMeta::from_shared(shared.clone(), CancellationToken::new());
        let base_rev = {
            let mut st = shared.state.lock();
            for i in 0..10_000_usize {
                set_doc(
                    &mut st,
                    &format!("session-s{i:05}"),
                    true,
                    json!({ "title": format!("S{i}") }),
                );
            }
            st.advance_snapshot();
            st.revision
        };
        let (snap_rev, mut mirror) = collect_live(&meta);
        assert_eq!(snap_rev, base_rev);

        // An earlier distinct session edit survives > MAX_NEXT_LOG_IDS edits on one hot session.
        let early = meta_obj(json!({ "title": "Early 7" }));
        {
            let mut st = shared.state.lock();
            set_doc(
                &mut st,
                "session-s00007",
                true,
                Value::Object(early.clone()),
            );
            st.advance_delta(&delta_ids(&["session-s00007"]));
        }
        let updated = meta_obj(json!({ "title": "Updated 4242" }));
        let rev1 = {
            let mut st = shared.state.lock();
            set_doc(
                &mut st,
                "session-s04242",
                true,
                Value::Object(updated.clone()),
            );
            set_doc(&mut st, "machine-m-1", true, json!({}));
            set_doc(&mut st, "session-comment-legacy", true, json!({}));
            let ids = delta_ids(&["session-s04242", "machine-m-1", "session-comment-legacy"]);
            for _ in 0..=super::super::MAX_NEXT_LOG_IDS {
                st.advance_delta(&ids);
            }
            st.revision
        };
        let expected_delta = BTreeMap::from([
            ("s00007".to_owned(), Some(early)),
            ("s04242".to_owned(), Some(updated)),
        ]);
        let (got_rev, delta) = collect_since(&meta, base_rev).expect("no eviction");
        assert_eq!((got_rev, &delta), (rev1, &expected_delta));
        assert_eq!(
            meta.session_changed_since(base_rev, Some("s00007"))
                .expect("early changed"),
            (rev1, true)
        );
        assert_eq!(
            meta.session_changed_since(base_rev, Some("s00001"))
                .expect("untouched"),
            (rev1, false)
        );
        apply_delta_to_map(&mut mirror, &delta);
        assert_eq!(collect_live(&meta), (rev1, mirror));

        let last_rev = {
            let mut st = shared.state.lock();
            for i in 0..=super::super::MAX_NEXT_LOG_IDS {
                let doc_id = format!("session-s{i:05}");
                set_doc(&mut st, &doc_id, true, json!({ "title": format!("V{i}") }));
                st.advance_delta(&std::collections::BTreeSet::from([doc_id]));
            }
            st.revision
        };
        assert_eq!(collect_since(&meta, rev1), None);
        let max_ids = super::super::MAX_NEXT_LOG_IDS;
        let last_id = format!("s{max_ids:05}");
        let last_meta = meta_obj(json!({ "title": format!("V{max_ids}") }));
        assert_eq!(
            collect_since(&meta, last_rev - 1),
            Some((last_rev, BTreeMap::from([(last_id, Some(last_meta))])))
        );
        server_task.abort();
    }

    #[tokio::test]
    async fn try_visit_and_try_visit_since_stop_immediately_on_error() {
        let (runtime, server_task) = make_runtime();
        let (_key, shared) = make_shared(runtime, "ws-next-try-visit", 0);
        let meta = NextMeta::from_shared(shared.clone(), CancellationToken::new());
        let base_rev = {
            let mut st = shared.state.lock();
            for i in 0..5 {
                let doc_id = format!("session-s{i}");
                set_doc(&mut st, &doc_id, true, json!({ "title": format!("S{i}") }));
            }
            st.revision
        };
        let mut full_seen = Vec::new();
        let full_res = meta
            .try_visit(|id, _| {
                full_seen.push(id.to_owned());
                if full_seen.len() == 2 {
                    Err("stop")
                } else {
                    Ok(())
                }
            })
            .expect("projection open");
        assert_eq!(full_res, Err("stop"));
        assert_eq!(full_seen.len(), 2);

        {
            let mut st = shared.state.lock();
            let mut changed = std::collections::BTreeSet::new();
            for i in 0..5 {
                let doc_id = format!("session-s{i}");
                set_doc(&mut st, &doc_id, true, json!({ "title": format!("U{i}") }));
                changed.insert(doc_id);
            }
            st.advance_delta(&changed);
        }
        let mut delta_seen = Vec::new();
        let delta_res = meta
            .try_visit_since(base_rev, |id, _| {
                delta_seen.push(id.to_owned());
                if delta_seen.len() == 2 {
                    Err("stop-delta")
                } else {
                    Ok(())
                }
            })
            .expect("projection open");
        assert_eq!(delta_res, Err("stop-delta"));
        assert_eq!(delta_seen.len(), 2);
        let cur_rev = meta.revision();
        let mut noop_calls = 0usize;
        assert_eq!(
            meta.try_visit_since(cur_rev, |_, _| {
                noop_calls += 1;
                Ok::<(), &str>(())
            })
            .expect("projection open"),
            Ok(Some(cur_rev))
        );
        assert_eq!(noop_calls, 0);
        // Reusing the doc_id buffer across variable-length and deleted IDs stays exact.
        let mut resolved = BTreeMap::new();
        let deleted_rev = {
            let mut st = shared.state.lock();
            set_doc(
                &mut st,
                "session-a",
                true,
                json!({ "title": "ShortAfterLong" }),
            );
            set_doc(&mut st, "session-longer-id", false, json!({}));
            st.advance_delta(&std::collections::BTreeSet::from([
                "session-a".to_owned(),
                "session-longer-id".to_owned(),
            ]));
            st.revision
        };
        assert_eq!(
            meta.try_visit_since(cur_rev, |id, m| {
                resolved.insert(
                    id.to_owned(),
                    m.and_then(|obj| obj.get("title").and_then(Value::as_str))
                        .map(str::to_owned),
                );
                Ok::<(), &str>(())
            })
            .expect("projection open"),
            Ok(Some(deleted_rev))
        );
        assert_eq!(
            resolved,
            BTreeMap::from([
                ("a".to_owned(), Some("ShortAfterLong".to_owned())),
                ("longer-id".to_owned(), None),
            ])
        );
        server_task.abort();
    }
}
