use super::CloudCoordinator;
use crate::cloud_link::{E2eeStreamsPayloadKind, E2eeStreamsTarget, WorkspaceStreamMode};
use crate::loro_streams::{
    durable_stream_url, machine_flock_stream_url_in_bucket, meta_stream_url_in_bucket,
    schedule_doc_stream_url_in_bucket, schedule_registry_stream_url_in_bucket,
    session_doc_stream_url_in_bucket,
};
use lody_ports::{DataPlaneRoom, PortError, PortResult};

pub(super) type OpenedRoomBootstrap = (Option<Vec<u8>>, Vec<Vec<u8>>);

impl CloudCoordinator {
    pub(super) fn workspace_stream_mode(&self, workspace_id: &str) -> WorkspaceStreamMode {
        self.e2ee_provider
            .read()
            .as_ref()
            .map_or(WorkspaceStreamMode::Plaintext, |provider| {
                provider.workspace_stream_mode(workspace_id)
            })
    }

    pub(super) fn workspace_bucket_id(&self, workspace_id: &str) -> &'static str {
        self.workspace_stream_mode(workspace_id).bucket_id()
    }

    pub(super) fn check_remote_pulls_allowed(&self, workspace_id: &str) -> PortResult<()> {
        if let Some(provider) = self.e2ee_provider.read().as_ref()
            && provider.workspace_stream_mode(workspace_id) == WorkspaceStreamMode::Encrypted
            && !provider.allows_remote_pulls(workspace_id)?
        {
            return Err(PortError::capability_unavailable(
                "e2ee workspace remote pulls held due to mount state",
            ));
        }
        Ok(())
    }

    pub(super) fn meta_url_for_workspace(
        &self,
        gateway_base_url: &str,
        workspace_id: &str,
    ) -> String {
        let bucket = self.workspace_bucket_id(workspace_id);
        meta_stream_url_in_bucket(gateway_base_url, bucket, workspace_id).unwrap_or_else(|_| {
            durable_stream_url(gateway_base_url, &format!("{workspace_id}:meta"))
        })
    }

    pub(super) fn machine_flock_url_for_workspace(
        &self,
        gateway_base_url: &str,
        workspace_id: &str,
        machine_id: &str,
    ) -> String {
        let bucket = self.workspace_bucket_id(workspace_id);
        machine_flock_stream_url_in_bucket(gateway_base_url, bucket, workspace_id, machine_id)
            .unwrap_or_else(|_| {
                durable_stream_url(gateway_base_url, &format!("{workspace_id}:mf:{machine_id}"))
            })
    }

    pub(super) fn session_doc_url_for_workspace(
        &self,
        gateway_base_url: &str,
        workspace_id: &str,
        session_id: &str,
    ) -> String {
        let bucket = self.workspace_bucket_id(workspace_id);
        session_doc_stream_url_in_bucket(gateway_base_url, bucket, workspace_id, session_id)
            .unwrap_or_else(|_| {
                durable_stream_url(gateway_base_url, &format!("{workspace_id}:s:{session_id}"))
            })
    }

    pub(super) fn schedule_registry_url_for_workspace(
        &self,
        gateway_base_url: &str,
        workspace_id: &str,
    ) -> String {
        let bucket = self.workspace_bucket_id(workspace_id);
        schedule_registry_stream_url_in_bucket(gateway_base_url, bucket, workspace_id)
            .unwrap_or_else(|_| durable_stream_url(gateway_base_url, &format!("{workspace_id}:sr")))
    }

    pub(super) fn schedule_doc_url_for_workspace(
        &self,
        gateway_base_url: &str,
        workspace_id: &str,
        schedule_id: &str,
    ) -> String {
        let bucket = self.workspace_bucket_id(workspace_id);
        schedule_doc_stream_url_in_bucket(gateway_base_url, bucket, workspace_id, schedule_id)
            .unwrap_or_else(|_| {
                durable_stream_url(
                    gateway_base_url,
                    &format!("{workspace_id}:schedule:{schedule_id}"),
                )
            })
    }

    pub(super) fn e2ee_target_for_room(room: &DataPlaneRoom) -> PortResult<E2eeStreamsTarget> {
        match room {
            DataPlaneRoom::Meta => Ok(E2eeStreamsTarget::Meta),
            DataPlaneRoom::Doc { doc_id } => Ok(E2eeStreamsTarget::Doc {
                doc_id: doc_id.clone(),
            }),
            DataPlaneRoom::FlockDoc { flock_doc_id } => Ok(E2eeStreamsTarget::Flock {
                flock_doc_id: flock_doc_id.clone(),
            }),
            DataPlaneRoom::RoostStream { session_id } => Ok(E2eeStreamsTarget::Roost {
                session_id: session_id.clone(),
            }),
        }
    }

    pub(super) fn seal_outbound_room_delta(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
        raw: Vec<u8>,
    ) -> PortResult<Vec<u8>> {
        let Some(provider) = self.e2ee_provider.read().clone() else {
            return Ok(raw);
        };
        if provider.workspace_stream_mode(workspace_id) != WorkspaceStreamMode::Encrypted {
            return Ok(raw);
        }
        if !provider.allows_remote_writes(workspace_id)? {
            return Err(PortError::capability_unavailable(
                "e2ee workspace remote writes held due to mount state",
            ));
        }
        let target = Self::e2ee_target_for_room(room)?;
        provider.seal_streams_payload(workspace_id, &target, &[raw])
    }

    pub(super) fn open_inbound_room_bootstrap(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
        snapshot: Option<Vec<u8>>,
        snapshot_offset: Option<&str>,
        items: Vec<Vec<u8>>,
    ) -> PortResult<OpenedRoomBootstrap> {
        let Some(provider) = self.e2ee_provider.read().clone() else {
            return Ok((snapshot, items));
        };
        if provider.workspace_stream_mode(workspace_id) != WorkspaceStreamMode::Encrypted {
            return Ok((snapshot, items));
        }
        if !provider.allows_remote_pulls(workspace_id)? {
            return Err(PortError::capability_unavailable(
                "e2ee workspace remote pulls held due to mount state",
            ));
        }
        let target = Self::e2ee_target_for_room(room)?;
        let opened_snapshot = match snapshot {
            Some(wire) => {
                let mut parts = provider.open_streams_payload(
                    workspace_id,
                    &target,
                    E2eeStreamsPayloadKind::Snapshot,
                    snapshot_offset,
                    &wire,
                )?;
                parts.pop()
            }
            None => None,
        };
        let mut opened_items = Vec::with_capacity(items.len());
        for wire in &items {
            opened_items.extend(provider.open_streams_payload(
                workspace_id,
                &target,
                E2eeStreamsPayloadKind::UpdateBatch,
                None,
                wire,
            )?);
        }
        Ok((opened_snapshot, opened_items))
    }

    pub(super) fn open_inbound_room_items(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
        items: &[Vec<u8>],
    ) -> PortResult<Vec<Vec<u8>>> {
        let Some(provider) = self.e2ee_provider.read().clone() else {
            return Ok(items.to_vec());
        };
        if provider.workspace_stream_mode(workspace_id) != WorkspaceStreamMode::Encrypted {
            return Ok(items.to_vec());
        }
        if !provider.allows_remote_pulls(workspace_id)? {
            return Err(PortError::capability_unavailable(
                "e2ee workspace remote pulls held due to mount state",
            ));
        }
        let target = Self::e2ee_target_for_room(room)?;
        let mut opened_items = Vec::with_capacity(items.len());
        for wire in items {
            opened_items.extend(provider.open_streams_payload(
                workspace_id,
                &target,
                E2eeStreamsPayloadKind::UpdateBatch,
                None,
                wire,
            )?);
        }
        Ok(opened_items)
    }

    pub(super) fn record_retained_observer(&self, workspace_id: &str, room: &DataPlaneRoom) {
        self.retained_observers
            .lock()
            .entry(workspace_id.to_string())
            .or_default()
            .insert(room.clone());
    }

    pub(super) fn remove_retained_observer(&self, workspace_id: &str, room: &DataPlaneRoom) {
        let mut guard = self.retained_observers.lock();
        if let Some(rooms) = guard.get_mut(workspace_id) {
            rooms.remove(room);
            if rooms.is_empty() {
                guard.remove(workspace_id);
            }
        }
    }

    pub(super) fn replay_retained_observers(
        self: &std::sync::Arc<Self>,
        link: &std::sync::Arc<crate::cloud_link::WorkspaceCloudLink>,
        gateway_base_url: &str,
    ) {
        let rooms: Vec<DataPlaneRoom> = self
            .retained_observers
            .lock()
            .get(&link.workspace_id)
            .map(|set| set.iter().cloned().collect())
            .unwrap_or_default();
        for room in rooms {
            match room {
                DataPlaneRoom::Doc { doc_id } => {
                    if let Some(sid) = doc_id.strip_prefix("session-") {
                        self.request_session_watcher(
                            std::sync::Arc::clone(link),
                            gateway_base_url,
                            sid.to_string(),
                            super::SessionWatcherDemand::RetainObserver,
                        );
                    }
                }
                DataPlaneRoom::RoostStream { session_id } => {
                    self.roost.request_session_sync(
                        std::sync::Arc::clone(link),
                        gateway_base_url,
                        session_id,
                        crate::roost_transport::RoostSessionDemand::RetainObserver,
                    );
                }
                _ => {}
            }
        }
    }
}
