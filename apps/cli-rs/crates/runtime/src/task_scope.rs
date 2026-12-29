use std::future::Future;
use std::time::Duration;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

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
}

impl TaskSpawner {
    /// Spawns a future wrapped in `CancellationToken::run_until_cancelled` inside the scope.
    pub fn spawn<F>(&self, f: F)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let token = self.cancel.clone();
        drop(self.tracker.spawn(async move {
            token.run_until_cancelled(f).await;
        }));
    }

    /// Spawns a future wrapped in `CancellationToken::run_until_cancelled` and returns its [`JoinHandle`].
    pub fn spawn_tracked<F>(&self, f: F) -> JoinHandle<()>
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let token = self.cancel.clone();
        self.tracker.spawn(async move {
            token.run_until_cancelled(f).await;
        })
    }

    /// Spawns a cooperative task that observes the level-triggered [`CancellationToken`] directly
    /// to flush or clean up before returning.
    pub fn spawn_cooperative<F, Fut>(&self, make_future: F) -> JoinHandle<()>
    where
        F: FnOnce(CancellationToken) -> Fut,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let fut = make_future(self.cancel.clone());
        self.tracker.spawn(fut)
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
        }
    }

    /// Spawns a future wrapped in `CancellationToken::run_until_cancelled` inside this scope.
    pub fn spawn<F>(&self, f: F)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        self.spawner().spawn(f);
    }

    /// Spawns a tracked future wrapped in `CancellationToken::run_until_cancelled`.
    pub fn spawn_tracked<F>(&self, f: F) -> JoinHandle<()>
    where
        F: Future<Output = ()> + Send + 'static,
    {
        self.spawner().spawn_tracked(f)
    }

    /// Spawns a cooperative task that observes this scope's [`CancellationToken`] directly.
    pub fn spawn_cooperative<F, Fut>(&self, make_future: F) -> JoinHandle<()>
    where
        F: FnOnce(CancellationToken) -> Fut,
        Fut: Future<Output = ()> + Send + 'static,
    {
        self.spawner().spawn_cooperative(make_future)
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
