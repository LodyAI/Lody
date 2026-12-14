use super::CloudCoordinator;
use crate::cloud_link::WorkspaceStreamMode;
use crate::loro_streams::{
    durable_stream_url, machine_flock_stream_url_in_bucket, meta_stream_url_in_bucket,
    schedule_doc_stream_url_in_bucket, schedule_registry_stream_url_in_bucket,
    session_doc_stream_url_in_bucket,
};
use lody_ports::{PortError, PortResult};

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
}
