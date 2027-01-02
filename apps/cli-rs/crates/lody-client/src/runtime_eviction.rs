//! Reentrancy-safe workspace eviction handles (`REQ-SYNC-07`) shared between `LodyClientRuntime`
//! and synchronous E2EE revocation / detach callbacks.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use lody_core::LodyControlBackend;
use lody_ports::WorkspaceId;
use loro_repo_client::RepoClient;
use parking_lot::{Mutex, RwLock};

use crate::catalog_sync::CatalogSyncHub;
use crate::doc_bridge::LodyExternalDocBridge;
use crate::e2ee::ClientE2eeEngine;
use crate::owed_dispatch_owner::OwedDispatchOwner;
use crate::port::WorkspaceRolePolicy;
use crate::runtime::{CachedPlaintextRpcToken, RuntimePhase, WorkspaceEvictionReason};
use crate::session_sync_recovery::SessionSyncHub;

const DROP_NAMESPACE_MAX_ATTEMPTS: usize = 8;

/// Shared handles for idempotent, reentrancy-safe workspace eviction (`REQ-SYNC-07`).
#[derive(Clone)]
pub(crate) struct WorkspaceEvictionHandles {
    pub(crate) repo_client: Arc<RepoClient>,
    pub(crate) doc_bridge: Arc<LodyExternalDocBridge>,
    pub(crate) catalog_sync: Arc<CatalogSyncHub>,
    pub(crate) session_sync: Arc<SessionSyncHub>,
    pub(crate) owed_owner: Arc<OwedDispatchOwner>,
    pub(crate) state: Arc<Mutex<RuntimePhase>>,
    pub(crate) plain_reads:
        Arc<Mutex<Option<Arc<crate::streams_remote_rpc::plain_reads::PlainReads>>>>,
    pub(crate) plaintext_rpc_tokens: Arc<Mutex<BTreeMap<WorkspaceId, CachedPlaintextRpcToken>>>,
    pub(crate) plaintext_rpc_token_gen: Arc<AtomicU64>,
    pub(crate) role_policies: Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceRolePolicy>>>,
    pub(crate) control_backend: Arc<RwLock<Arc<dyn LodyControlBackend>>>,
}

impl WorkspaceEvictionHandles {
    pub(crate) fn stop_search_worker(&self, workspace_id: &WorkspaceId) {
        let base_dir = match &*self.state.lock() {
            RuntimePhase::Running { start_config, .. } => Some(start_config.base_data_dir.clone()),
            _ => None,
        };
        if let Some(dir) = base_dir {
            crate::desktop_workspace::stop_roost_search_worker(
                &dir.join("native-repo").join("v1"),
                &workspace_id.0,
            );
        }
    }

    /// Executes the fail-closed eviction sequence without nested locks or reentering `e2ee_engine`
    /// from synchronous E2EE event sinks (`REQ-SYNC-07`), purging both owed dispatch index files
    /// and local `lody_mc_supp_v1` `disp:`/`qst:`/`crt:` records.
    pub(crate) fn evict_workspace(
        &self,
        workspace_id: &WorkspaceId,
        reason: WorkspaceEvictionReason,
        e2ee_engine_for_detach: Option<&Arc<dyn ClientE2eeEngine>>,
    ) {
        if reason == WorkspaceEvictionReason::Revoked {
            self.session_sync.halt_workspace_for_e2ee(
                workspace_id,
                "e2ee_device_revoked",
                lody_mobile_projection::RoostHistorySyncState {
                    source: "streams".to_string(),
                    phase: "refused".to_string(),
                    http_status: Some(403),
                    write_blocked: Some(true),
                },
                true,
            );
        }
        let owed_sessions = self.owed_owner.purge_workspace_take_sessions(workspace_id);
        self.session_sync.detach_workspace(workspace_id);
        self.catalog_sync.detach_workspace(workspace_id);
        self.doc_bridge.close_workspace(workspace_id);
        if let Some(engine) = e2ee_engine_for_detach {
            engine.set_content_remote_ready(workspace_id, false);
        }

        let mut invalidate_plain_reads = false;
        let base_dir = {
            let mut guard = self.state.lock();
            if let RuntimePhase::Running {
                start_config,
                active_workspace,
                workspaces,
                ..
            } = &mut *guard
            {
                let _removed = workspaces.remove(workspace_id);
                if active_workspace.as_ref() == Some(workspace_id) {
                    *active_workspace = None;
                    invalidate_plain_reads = true;
                }
                Some(start_config.base_data_dir.clone())
            } else {
                None
            }
        };
        if invalidate_plain_reads {
            let reads = self.plain_reads.lock().clone();
            if let Some(reads) = reads {
                reads.invalidate();
            }
        }
        let _removed_policy = self.role_policies.write().remove(workspace_id);
        {
            let mut map = self.plaintext_rpc_tokens.lock();
            self.plaintext_rpc_token_gen.fetch_add(1, Ordering::AcqRel);
            map.remove(workspace_id);
        }
        let backend = Arc::clone(&self.control_backend.read());
        backend.release_streams_grant(&format!("ws:{}", workspace_id.0));
        backend.release_streams_grant(&format!("e2ee:{}", workspace_id.0));
        backend.release_streams_grant(&format!("rpc:{}", workspace_id.0));

        crate::desktop_workspace::evict_workspace_search_and_drop_ns(
            base_dir.as_deref(),
            Arc::clone(&self.repo_client),
            workspace_id.clone(),
            owed_sessions,
            reason == WorkspaceEvictionReason::Revoked,
            DROP_NAMESPACE_MAX_ATTEMPTS,
        );
    }
}
