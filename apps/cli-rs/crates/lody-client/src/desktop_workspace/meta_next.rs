//! Lightweight, read-only live Meta projection handle for Next conversation lists.

use super::{
    DesktopWindow, DocState, SharedMetaState, SharedWorkspaceMeta, acquire_shared_meta,
    is_native_session_doc_id,
};
use crate::rooms::SESSION_DOC_PREFIX;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use serde_json::{Map, Value};
use std::borrow::Cow;
use std::ops::Bound;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

/// Shared, read-only view over a workspace's live Meta projection.
///
/// Holds a strong [`Arc`] to the shared observation so multiple local-window
/// readers reuse one subscription and release it when the last handle drops.
#[derive(Clone)]
pub struct NextMeta {
    shared: Arc<SharedWorkspaceMeta>,
    cancel: CancellationToken,
}

impl DesktopWindow {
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
        check_open(&shared.state.lock(), &cancel, &shared.cancel)?;
        Ok(NextMeta { shared, cancel })
    }
}

impl NextMeta {
    /// Returns the current monotonic projection revision.
    pub fn revision(&self) -> u64 {
        self.shared.current_revision()
    }

    /// Visits every live, non-tombstoned `session-*` entry at one atomic revision.
    ///
    /// Passes the session id (with `session-` stripped) and flat merged Meta object
    /// without building a full snapshot. The callback runs under the projection lock
    /// and must not re-enter [`NextMeta`].
    pub fn visit(&self, mut f: impl FnMut(&str, &Map<String, Value>)) -> PortResult<u64> {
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
            if let Some(meta) = live_session_meta(doc) {
                f(session_id, &meta);
            }
        }
        Ok(st.revision)
    }

    /// Reads the flat merged Meta object for one live, non-tombstoned session id
    /// (without the `session-` prefix).
    pub fn session(&self, id: &str) -> PortResult<Option<Map<String, Value>>> {
        let st = self.shared.state.lock();
        check_open(&st, &self.cancel, &self.shared.cancel)?;
        let doc_id = format!("{SESSION_DOC_PREFIX}{id}");
        if !is_native_session_doc_id(&doc_id) {
            return Ok(None);
        }
        Ok(st
            .projection
            .docs
            .get(&doc_id)
            .and_then(live_session_meta)
            .map(Cow::into_owned))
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

        let meta = NextMeta {
            shared,
            cancel: CancellationToken::new(),
        };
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
            Some(expected)
        );
        for absent in ["deleted", "unknown", "comment-legacy", "", "session-alpha"] {
            assert_eq!(
                meta.session(absent).expect("absent session"),
                None,
                "{absent}"
            );
        }
        assert!(meta.session("missing").expect("missing session").is_none());
        server_task.abort();
    }

    #[tokio::test]
    async fn changed_wakes_multiple_waiters_and_source_errors_fail_reads() {
        let (runtime, server_task) = make_runtime();
        let (key, shared) = make_shared(runtime, "ws-next-wait", 10);
        let meta_a = NextMeta {
            shared: Arc::clone(&shared),
            cancel: CancellationToken::new(),
        };
        let meta_b = NextMeta {
            shared: Arc::clone(&shared),
            cancel: CancellationToken::new(),
        };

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
        let meta_a = NextMeta {
            shared: Arc::clone(&shared),
            cancel: win_a.closed_token(),
        };
        let meta_b = NextMeta {
            shared,
            cancel: win_b.closed_token(),
        };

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
}
