//! Background managed-runtime startup update coordinator.
//!
//! Mirrors `apps/cli/src/agent/managed-runtime-update-coordinator.ts`:
//! at daemon start, cleans up superseded cache entries and serially updates
//! already-installed managed runtimes whose pinned manifest version is newer,
//! once per `(name, target_version)`, stopping cleanly on daemon shutdown and
//! never delaying daemon start or failing when offline.

use crate::DaemonRuntime;
use crate::task_scope::TaskScope;
use lody_ports::{AcpBinaryProgress, ArtifactRegistryPort};
use parking_lot::Mutex;
use std::collections::{HashSet, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct CoordinatorState {
    started: bool,
    stopped: bool,
    attempted: HashSet<String>,
    queued: VecDeque<(String, String)>,
}

pub(crate) struct ManagedRuntimeUpdateCoordinator {
    artifacts: Arc<dyn ArtifactRegistryPort>,
    cancel: CancellationToken,
    cancel_flag: Arc<AtomicBool>,
    state: Mutex<CoordinatorState>,
}

impl ManagedRuntimeUpdateCoordinator {
    pub(crate) fn new(artifacts: Arc<dyn ArtifactRegistryPort>, cancel: CancellationToken) -> Self {
        Self {
            artifacts,
            cancel,
            cancel_flag: Arc::new(AtomicBool::new(false)),
            state: Mutex::new(CoordinatorState::default()),
        }
    }

    pub(crate) fn enqueue(&self, name: String, target_version: String) -> bool {
        let mut st = self.state.lock();
        if st.stopped || self.cancel.is_cancelled() {
            return false;
        }
        let key = format!("{name}:{target_version}");
        if st.attempted.contains(&key) || st.queued.iter().any(|(n, _)| n == &name) {
            return false;
        }
        st.attempted.insert(key);
        st.queued.push_back((name, target_version));
        true
    }

    pub(crate) fn stop(&self) {
        {
            let mut st = self.state.lock();
            st.stopped = true;
            st.queued.clear();
        }
        self.cancel_flag.store(true, Ordering::Relaxed);
        self.cancel.cancel();
    }

    /// Runs startup cache preparation, scans for already-installed runtimes
    /// with newer pinned versions, and drains updates serially until the queue
    /// is empty or `self.cancel` fires.
    pub(crate) async fn run(&self) {
        {
            let mut st = self.state.lock();
            if st.started || st.stopped || self.cancel.is_cancelled() {
                return;
            }
            st.started = true;
        }

        // 1. Best-effort startup cache cleanup (never fails daemon start).
        let artifacts_cache = Arc::clone(&self.artifacts);
        let cache_handle =
            tokio::task::spawn_blocking(move || artifacts_cache.prepare_managed_runtime_cache());
        tokio::select! {
            biased;
            _ = self.cancel.cancelled() => {
                self.stop();
                return;
            }
            res = cache_handle => {
                match res {
                    Ok(Ok(())) => {}
                    Ok(Err(err)) => {
                        lody_telemetry::tracing::warn!(
                            error = %err.message,
                            "managed runtime startup cache cleanup failed"
                        );
                    }
                    Err(err) => {
                        lody_telemetry::tracing::warn!(
                            error = %err,
                            "managed runtime startup cache cleanup task panicked"
                        );
                    }
                }
            }
        }

        if self.cancel.is_cancelled() {
            self.stop();
            return;
        }

        // 2. Discover already-installed runtimes with newer pinned versions.
        let artifacts_list = Arc::clone(&self.artifacts);
        let list_handle = tokio::task::spawn_blocking(move || {
            artifacts_list.list_available_managed_runtime_updates()
        });
        let updates = tokio::select! {
            biased;
            _ = self.cancel.cancelled() => {
                self.stop();
                return;
            }
            res = list_handle => match res {
                Ok(list) => list,
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        error = %err,
                        "managed runtime update scan task panicked"
                    );
                    return;
                }
            }
        };

        for (name, target_version) in updates {
            self.enqueue(name, target_version);
        }

        // 3. Drain queued updates one at a time.
        self.drain().await;
    }

    pub(crate) async fn drain(&self) {
        loop {
            if self.cancel.is_cancelled() {
                self.stop();
                return;
            }
            let next = {
                let mut st = self.state.lock();
                if st.stopped {
                    return;
                }
                st.queued.pop_front()
            };
            let Some((name, target_version)) = next else {
                return;
            };

            lody_telemetry::tracing::debug!(
                runtime = %name,
                target_version = %target_version,
                "background managed runtime update started"
            );

            let artifacts_install = Arc::clone(&self.artifacts);
            let cancel_flag = Arc::clone(&self.cancel_flag);
            let name_for_install = name.clone();
            let install_handle = tokio::task::spawn_blocking(move || {
                let noop = |_ev: AcpBinaryProgress| {};
                artifacts_install.acp_binary_install_cancellable(
                    &name_for_install,
                    cancel_flag.as_ref(),
                    &noop,
                )
            });

            let install_outcome = tokio::select! {
                biased;
                _ = self.cancel.cancelled() => {
                    self.stop();
                    return;
                }
                res = install_handle => res,
            };

            if self.cancel.is_cancelled() {
                self.stop();
                return;
            }

            let succeeded = match install_outcome {
                Ok(Ok(outcome)) if outcome.success => true,
                Ok(Ok(outcome)) => {
                    lody_telemetry::tracing::warn!(
                        runtime = %name,
                        target_version = %target_version,
                        error = outcome.error.as_deref().unwrap_or("unknown error"),
                        "background managed runtime update failed"
                    );
                    false
                }
                Ok(Err(err)) => {
                    lody_telemetry::tracing::warn!(
                        runtime = %name,
                        target_version = %target_version,
                        error = %err.message,
                        "background managed runtime update failed"
                    );
                    false
                }
                Err(err) => {
                    lody_telemetry::tracing::warn!(
                        runtime = %name,
                        target_version = %target_version,
                        error = %err,
                        "background managed runtime update task panicked"
                    );
                    false
                }
            };

            if !succeeded {
                continue;
            }

            let artifacts_prune = Arc::clone(&self.artifacts);
            let name_for_prune = name.clone();
            let prune_handle = tokio::task::spawn_blocking(move || {
                artifacts_prune.prune_superseded_managed_runtime_versions(&name_for_prune)
            });
            tokio::select! {
                biased;
                _ = self.cancel.cancelled() => {
                    self.stop();
                    return;
                }
                res = prune_handle => {
                    match res {
                        Ok(Ok(())) => {
                            lody_telemetry::tracing::debug!(
                                runtime = %name,
                                target_version = %target_version,
                                "background managed runtime update completed"
                            );
                        }
                        Ok(Err(err)) => {
                            lody_telemetry::tracing::warn!(
                                runtime = %name,
                                error = %err.message,
                                "failed to prune superseded managed runtime versions"
                            );
                        }
                        Err(err) => {
                            lody_telemetry::tracing::warn!(
                                runtime = %name,
                                error = %err,
                                "managed runtime prune task panicked"
                            );
                        }
                    }
                }
            }
        }
    }
}

impl DaemonRuntime {
    /// Starts non-blocking background managed-runtime cache maintenance and
    /// startup updates bound to the daemon's root lifecycle scope.
    pub fn start_managed_runtime_updates(&self) {
        if self.root_cancel.is_cancelled() || tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        let Some(spawner) = self.root_scope.lock().as_ref().map(TaskScope::spawner) else {
            return;
        };
        let artifacts = Arc::clone(&self.deps.artifacts);
        drop(spawner.spawn_cooperative(move |cancel| async move {
            let coordinator = ManagedRuntimeUpdateCoordinator::new(artifacts, cancel);
            coordinator.run().await;
        }));
    }
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;
    use lody_ports::{
        AcpBinaryInstallOutcome, InstalledArtifact, ManagedArtifactSource, PortError,
        PortErrorKind, PortResult,
    };
    use std::sync::atomic::AtomicUsize;

    struct FakeArtifacts {
        source: ManagedArtifactSource,
        updates: Mutex<Vec<(String, String)>>,
        fail_names: Mutex<HashSet<String>>,
        prepare_calls: AtomicUsize,
        active_installs: AtomicUsize,
        max_concurrent_installs: AtomicUsize,
        install_order: Mutex<Vec<String>>,
        pruned: Mutex<Vec<String>>,
        observed_cancel: AtomicBool,
        gate_first_install: Option<(
            Arc<std::sync::Barrier>,
            Arc<std::sync::Barrier>,
            Arc<tokio::sync::Notify>,
        )>,
    }

    impl FakeArtifacts {
        fn new(updates: Vec<(&str, &str)>) -> Self {
            Self {
                source: ManagedArtifactSource::Disabled,
                updates: Mutex::new(
                    updates
                        .into_iter()
                        .map(|(n, v)| (n.to_string(), v.to_string()))
                        .collect(),
                ),
                fail_names: Mutex::new(HashSet::new()),
                prepare_calls: AtomicUsize::new(0),
                active_installs: AtomicUsize::new(0),
                max_concurrent_installs: AtomicUsize::new(0),
                install_order: Mutex::new(Vec::new()),
                pruned: Mutex::new(Vec::new()),
                observed_cancel: AtomicBool::new(false),
                gate_first_install: None,
            }
        }
    }

    impl ArtifactRegistryPort for FakeArtifacts {
        fn source(&self) -> &ManagedArtifactSource {
            &self.source
        }

        fn ensure_installed(
            &self,
            _artifact_id: &str,
            _version: &str,
        ) -> PortResult<InstalledArtifact> {
            Err(PortError::capability_unavailable("test"))
        }

        fn list_available_managed_runtime_updates(&self) -> Vec<(String, String)> {
            self.updates.lock().clone()
        }

        fn prepare_managed_runtime_cache(&self) -> PortResult<()> {
            self.prepare_calls.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }

        fn acp_binary_install_cancellable(
            &self,
            agent_type: &str,
            cancel: &AtomicBool,
            _on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
        ) -> PortResult<AcpBinaryInstallOutcome> {
            let cur = self.active_installs.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_concurrent_installs
                .fetch_max(cur, Ordering::SeqCst);
            self.install_order.lock().push(agent_type.to_string());

            if let Some((entered, release, finished)) = &self.gate_first_install {
                entered.wait();
                release.wait();
                if cancel.load(Ordering::Relaxed) {
                    self.observed_cancel.store(true, Ordering::SeqCst);
                    self.active_installs.fetch_sub(1, Ordering::SeqCst);
                    finished.notify_one();
                    return Err(PortError::new(PortErrorKind::Unavailable, "cancelled"));
                }
                finished.notify_one();
            }

            let should_fail = self.fail_names.lock().contains(agent_type);
            self.active_installs.fetch_sub(1, Ordering::SeqCst);
            if should_fail {
                return Ok(AcpBinaryInstallOutcome {
                    agent_type: agent_type.to_string(),
                    success: false,
                    command: None,
                    install_path: None,
                    version: None,
                    error: Some("offline".to_string()),
                });
            }
            Ok(AcpBinaryInstallOutcome {
                agent_type: agent_type.to_string(),
                success: true,
                command: Some(format!("/bin/{agent_type}")),
                install_path: Some(format!("/bin/{agent_type}")),
                version: Some("2.0.0".to_string()),
                error: None,
            })
        }

        fn prune_superseded_managed_runtime_versions(&self, agent_type: &str) -> PortResult<()> {
            self.pruned.lock().push(agent_type.to_string());
            Ok(())
        }
    }

    #[tokio::test]
    async fn updates_installed_runtimes_serially_once_per_version_and_prunes_on_success() {
        let fake = Arc::new(FakeArtifacts::new(vec![
            ("codex", "2.0.0"),
            ("claude-code", "2.0.0"),
            ("codex", "2.0.0"), // duplicate must be skipped
        ]));
        fake.fail_names.lock().insert("codex".to_string());

        let cancel = CancellationToken::new();
        let coord = ManagedRuntimeUpdateCoordinator::new(
            Arc::clone(&fake) as Arc<dyn ArtifactRegistryPort>,
            cancel,
        );
        coord.run().await;

        assert_eq!(fake.prepare_calls.load(Ordering::SeqCst), 1);
        assert_eq!(fake.max_concurrent_installs.load(Ordering::SeqCst), 1);
        assert_eq!(
            *fake.install_order.lock(),
            vec!["codex".to_string(), "claude-code".to_string()]
        );
        // Only succeeded runtime is pruned; offline/failed codex continues to claude-code.
        assert_eq!(*fake.pruned.lock(), vec!["claude-code".to_string()]);

        // Re-enqueueing same (name, version) is a no-op; a newer version is accepted.
        assert!(!coord.enqueue("claude-code".to_string(), "2.0.0".to_string()));
        assert!(coord.enqueue("claude-code".to_string(), "2.1.0".to_string()));
        coord.drain().await;
        assert_eq!(
            *fake.install_order.lock(),
            vec![
                "codex".to_string(),
                "claude-code".to_string(),
                "claude-code".to_string()
            ]
        );
    }

    #[tokio::test]
    async fn shutdown_stops_in_flight_and_skips_remaining_queued_runtimes() {
        let entered = Arc::new(std::sync::Barrier::new(2));
        let release = Arc::new(std::sync::Barrier::new(2));
        let finished = Arc::new(tokio::sync::Notify::new());
        let mut fake = FakeArtifacts::new(vec![("codex", "2.0.0"), ("claude-code", "2.0.0")]);
        fake.gate_first_install = Some((
            Arc::clone(&entered),
            Arc::clone(&release),
            Arc::clone(&finished),
        ));
        let fake = Arc::new(fake);

        let cancel = CancellationToken::new();
        let coord = Arc::new(ManagedRuntimeUpdateCoordinator::new(
            Arc::clone(&fake) as Arc<dyn ArtifactRegistryPort>,
            cancel.clone(),
        ));

        let coord_task = Arc::clone(&coord);
        let handle = tokio::spawn(async move {
            coord_task.run().await;
        });

        // Wait until first install enters blocking worker.
        let entered_clone = Arc::clone(&entered);
        tokio::task::spawn_blocking(move || entered_clone.wait())
            .await
            .unwrap();

        // Trigger daemon shutdown while first install is running.
        cancel.cancel();
        handle.await.unwrap();

        // Release blocked thread and wait for it to observe cancellation and exit.
        let release_clone = Arc::clone(&release);
        tokio::task::spawn_blocking(move || release_clone.wait())
            .await
            .unwrap();
        finished.notified().await;

        assert!(fake.observed_cancel.load(Ordering::SeqCst));
        assert_eq!(*fake.install_order.lock(), vec!["codex".to_string()]);
        assert!(fake.pruned.lock().is_empty());
    }
}
