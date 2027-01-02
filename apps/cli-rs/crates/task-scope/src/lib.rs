#![forbid(unsafe_code)]

use std::any::Any;
use std::future::Future;
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

fn panic_payload_summary(payload: &(dyn Any + Send)) -> &str {
    if let Some(msg) = payload.downcast_ref::<&str>() {
        msg
    } else if let Some(msg) = payload.downcast_ref::<String>() {
        msg.as_str()
    } else {
        "non-string panic payload"
    }
}

struct LogPanicDetached<F> {
    name: &'static str,
    inner: Pin<Box<F>>,
}

impl<F> Future for LogPanicDetached<F>
where
    F: Future,
{
    type Output = ();

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        match catch_unwind(AssertUnwindSafe(|| self.inner.as_mut().poll(cx))) {
            Ok(Poll::Pending) => Poll::Pending,
            Ok(Poll::Ready(_)) => Poll::Ready(()),
            Err(payload) => {
                lody_telemetry::tracing::error!(
                    task = self.name,
                    panic = %panic_payload_summary(payload.as_ref()),
                    "background task panicked"
                );
                Poll::Ready(())
            }
        }
    }
}

struct LogPanicTracked<F> {
    name: &'static str,
    inner: Pin<Box<F>>,
}

impl<F> Future for LogPanicTracked<F>
where
    F: Future,
{
    type Output = F::Output;

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        match catch_unwind(AssertUnwindSafe(|| self.inner.as_mut().poll(cx))) {
            Ok(poll) => poll,
            Err(payload) => {
                lody_telemetry::tracing::error!(
                    task = self.name,
                    panic = %panic_payload_summary(payload.as_ref()),
                    "background task panicked"
                );
                resume_unwind(payload);
            }
        }
    }
}

/// Spawns a detached background task with a diagnostic name that logs panics instead of
/// dropping them silently. Prefer [`TaskScope`] / [`TaskSpawner`] whenever a task belongs to
/// a window, workspace, link, or service lifetime.
#[expect(
    clippy::disallowed_methods,
    reason = "unified named task spawn entry that logs panics"
)]
pub fn spawn_named<F>(name: &'static str, f: F)
where
    F: Future<Output = ()> + Send + 'static,
{
    drop(tokio::spawn(LogPanicDetached {
        name,
        inner: Box::pin(f),
    }));
}

/// Spawns a named background task returning its [`JoinHandle`] so the caller can await or
/// abort it. Panics are logged with `name` before unwinding into the [`JoinHandle`].
#[expect(
    clippy::disallowed_methods,
    reason = "unified named tracked task spawn entry that logs panics"
)]
pub fn spawn_tracked_named<F>(name: &'static str, f: F) -> JoinHandle<F::Output>
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    tokio::spawn(LogPanicTracked {
        name,
        inner: Box::pin(f),
    })
}

/// Outcome returned by [`TaskScope::shutdown`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShutdownReport {
    pub scope: &'static str,
    pub completed: bool,
}

/// Cloneable task spawner bound to a [`TaskScope`] without granting shutdown ownership.
#[derive(Clone)]
pub struct TaskSpawner {
    cancel: CancellationToken,
    tracker: TaskTracker,
    scope_name: &'static str,
}

impl TaskSpawner {
    /// Spawns a future wrapped in `CancellationToken::run_until_cancelled` inside the scope,
    /// logging panics with the scope name.
    pub fn spawn<F>(&self, f: F)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        self.spawn_named(self.scope_name, f);
    }

    /// Spawns a named future wrapped in `CancellationToken::run_until_cancelled` inside the
    /// scope, logging panics with `name`.
    pub fn spawn_named<F>(&self, name: &'static str, f: F)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let token = self.cancel.clone();
        drop(self.tracker.spawn(LogPanicDetached {
            name,
            inner: Box::pin(async move {
                token.run_until_cancelled(f).await;
            }),
        }));
    }

    /// Spawns a future wrapped in `CancellationToken::run_until_cancelled` and returns its
    /// [`JoinHandle`]. Panics are logged with the scope name before unwinding into the handle.
    pub fn spawn_tracked<F>(&self, f: F) -> JoinHandle<()>
    where
        F: Future<Output = ()> + Send + 'static,
    {
        self.spawn_tracked_named(self.scope_name, f)
    }

    /// Spawns a named future wrapped in `CancellationToken::run_until_cancelled` and returns its
    /// [`JoinHandle`]. Panics are logged with `name` before unwinding into the handle.
    pub fn spawn_tracked_named<F>(&self, name: &'static str, f: F) -> JoinHandle<()>
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let token = self.cancel.clone();
        self.tracker.spawn(LogPanicTracked {
            name,
            inner: Box::pin(async move {
                token.run_until_cancelled(f).await;
            }),
        })
    }

    /// Spawns a cooperative task that observes the level-triggered [`CancellationToken`] directly
    /// to flush or clean up before returning.
    pub fn spawn_cooperative<F, Fut>(&self, make_future: F) -> JoinHandle<()>
    where
        F: FnOnce(CancellationToken) -> Fut,
        Fut: Future<Output = ()> + Send + 'static,
    {
        self.spawn_cooperative_named(self.scope_name, make_future)
    }

    /// Spawns a named cooperative task that observes the level-triggered [`CancellationToken`]
    /// directly to flush or clean up before returning.
    pub fn spawn_cooperative_named<F, Fut>(
        &self,
        name: &'static str,
        make_future: F,
    ) -> JoinHandle<()>
    where
        F: FnOnce(CancellationToken) -> Fut,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let fut = make_future(self.cancel.clone());
        self.tracker.spawn(LogPanicTracked {
            name,
            inner: Box::pin(fut),
        })
    }

    /// Returns the level-triggered cancellation token for this scope.
    pub fn token(&self) -> &CancellationToken {
        &self.cancel
    }

    /// Returns `true` if this scope (or an ancestor scope) has been cancelled.
    pub fn is_cancelled(&self) -> bool {
        self.cancel.is_cancelled()
    }
}

/// Single-owner structured concurrency scope pairing a level-triggered [`CancellationToken`]
/// with a [`TaskTracker`].
pub struct TaskScope {
    cancel: CancellationToken,
    tracker: TaskTracker,
    name: &'static str,
}

impl TaskScope {
    /// Creates a root scope with its own independent cancellation hierarchy.
    pub fn root(name: &'static str) -> Self {
        Self {
            cancel: CancellationToken::new(),
            tracker: TaskTracker::new(),
            name,
        }
    }

    /// Creates a child scope whose cancellation token is linked to `self`.
    pub fn child(&self, name: &'static str) -> Self {
        Self::child_from_token(&self.cancel, name)
    }

    /// Creates a child scope whose cancellation token is linked directly to `parent`.
    pub fn child_from_token(parent: &CancellationToken, name: &'static str) -> Self {
        Self {
            cancel: parent.child_token(),
            tracker: TaskTracker::new(),
            name,
        }
    }

    /// Returns a cloneable [`TaskSpawner`] bound to this scope.
    pub fn spawner(&self) -> TaskSpawner {
        TaskSpawner {
            cancel: self.cancel.clone(),
            tracker: self.tracker.clone(),
            scope_name: self.name,
        }
    }

    /// Spawns a future wrapped in `CancellationToken::run_until_cancelled` inside this scope.
    pub fn spawn<F>(&self, f: F)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        self.spawner().spawn(f);
    }

    /// Spawns a named future wrapped in `CancellationToken::run_until_cancelled` inside this scope.
    pub fn spawn_named<F>(&self, name: &'static str, f: F)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        self.spawner().spawn_named(name, f);
    }

    /// Spawns a tracked future wrapped in `CancellationToken::run_until_cancelled`.
    pub fn spawn_tracked<F>(&self, f: F) -> JoinHandle<()>
    where
        F: Future<Output = ()> + Send + 'static,
    {
        self.spawner().spawn_tracked(f)
    }

    /// Spawns a named tracked future wrapped in `CancellationToken::run_until_cancelled`.
    pub fn spawn_tracked_named<F>(&self, name: &'static str, f: F) -> JoinHandle<()>
    where
        F: Future<Output = ()> + Send + 'static,
    {
        self.spawner().spawn_tracked_named(name, f)
    }

    /// Spawns a cooperative task that observes this scope's [`CancellationToken`] directly.
    pub fn spawn_cooperative<F, Fut>(&self, make_future: F) -> JoinHandle<()>
    where
        F: FnOnce(CancellationToken) -> Fut,
        Fut: Future<Output = ()> + Send + 'static,
    {
        self.spawner().spawn_cooperative(make_future)
    }

    /// Spawns a named cooperative task that observes this scope's [`CancellationToken`] directly.
    pub fn spawn_cooperative_named<F, Fut>(
        &self,
        name: &'static str,
        make_future: F,
    ) -> JoinHandle<()>
    where
        F: FnOnce(CancellationToken) -> Fut,
        Fut: Future<Output = ()> + Send + 'static,
    {
        self.spawner().spawn_cooperative_named(name, make_future)
    }

    /// Returns the level-triggered cancellation token for this scope.
    pub fn token(&self) -> &CancellationToken {
        &self.cancel
    }

    /// Cancels this scope and all child scopes derived from it.
    pub fn cancel(&self) {
        self.cancel.cancel();
    }

    /// Returns the diagnostic name of this scope.
    pub fn name(&self) -> &'static str {
        self.name
    }

    /// Cancels all tasks in this scope and waits up to `budget` for tracked tasks to finish.
    /// Logs a warning on timeout without blocking sibling scopes.
    pub async fn shutdown(self, budget: Duration) -> ShutdownReport {
        self.cancel.cancel();
        self.tracker.close();
        let completed = tokio::time::timeout(budget, self.tracker.wait())
            .await
            .is_ok();
        if !completed {
            lody_telemetry::tracing::warn!(
                scope = self.name,
                budget_ms = budget.as_millis() as u64,
                "task scope shutdown timed out"
            );
        }
        ShutdownReport {
            scope: self.name,
            completed,
        }
    }
}

impl Drop for TaskScope {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use tokio::sync::oneshot;

    #[derive(Clone, Default)]
    struct CaptureLogs(Arc<Mutex<Vec<String>>>);

    impl std::io::Write for CaptureLogs {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            let text = String::from_utf8_lossy(buf).into_owned();
            if let Ok(mut guard) = self.0.lock() {
                guard.push(text);
            }
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn spawner_logs_panic_with_task_name_and_completes_scope_shutdown() {
        let logs = CaptureLogs::default();
        let writer = logs.clone();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .without_time()
            .with_writer(move || writer.clone())
            .finish();
        let _guard = lody_telemetry::tracing::subscriber::set_default(subscriber);

        let scope = TaskScope::root("test_scope");
        let (done_tx, done_rx) = oneshot::channel();
        scope.spawn_named("boom_detached", async move {
            if done_tx.send(()).is_err() {
                // Receiver already dropped.
            }
            let _ = unreachable_panic("boom detail");
        });
        if done_rx.await.is_err() {
            // Task panicked before signaling; check captured logs below.
        }
        let report = scope.shutdown(Duration::from_secs(1)).await;
        assert!(report.completed);

        let joined = logs.0.lock().map(|g| g.join("")).unwrap_or_default();
        assert!(
            joined.contains("boom_detached") && joined.contains("boom detail"),
            "expected task name and panic detail in logs, got: {joined}"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn spawn_tracked_named_logs_panic_and_preserves_join_error() {
        let logs = CaptureLogs::default();
        let writer = logs.clone();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .without_time()
            .with_writer(move || writer.clone())
            .finish();
        let _guard = lody_telemetry::tracing::subscriber::set_default(subscriber);

        let handle = spawn_tracked_named("boom_tracked", async {
            unreachable_panic("tracked boom");
        });
        let err = handle.await.err();
        assert!(err.is_some_and(|e| e.is_panic()));

        let joined = logs.0.lock().map(|g| g.join("")).unwrap_or_default();
        assert!(
            joined.contains("boom_tracked") && joined.contains("tracked boom"),
            "expected task name and panic detail in logs, got: {joined}"
        );
    }

    fn unreachable_panic(msg: &'static str) -> &'static str {
        std::panic::panic_any(msg);
    }
}
