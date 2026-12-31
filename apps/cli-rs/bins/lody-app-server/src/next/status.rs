//! A window may inspect its local connection, never control the host or
//! enumerate other workspaces. The result grants no authority to later calls.
use super::{Host, data, port, wire};
use lody_app_protocol::next::{
    Error, RuntimeAccessState, RuntimeAgentPhase, RuntimeCloudState, RuntimeMetaState,
    RuntimePermissionState, RuntimeStateRow,
};
use serde_json::Value;

impl Host {
    pub(super) async fn runtime_state_row(&self) -> Result<RuntimeStateRow, Error> {
        let epoch = self.server.coordinator.active_epoch().unwrap_or_default();
        let status = self
            .server
            .agent_subsystem
            .status(epoch)
            .await
            .map_err(port)?;
        // Only project the phase. The host reply also contains machine IDs,
        // other workspaces, and the number of turns running across them.
        let agent = RuntimeAgentPhase::parse_wire(status.state.as_str()).ok_or(Error::Unconfirmed)?;
        let (access, meta, permissions) = match self.verify().await {
            Ok(()) => {
                if !status.enabled
                    || status.machine_id.as_deref() != Some(self.owner.machine.0.as_str())
                {
                    return Err(Error::Unconfirmed);
                }
                match self
                    .window
                    .next_local_read_only(&self.owner.ws)
                    .map_err(port)
                {
                    Ok(read_only) if self.meta.is_ready() => (
                        RuntimeAccessState::Owner,
                        RuntimeMetaState::Ready,
                        if read_only {
                            RuntimePermissionState::ReadOnly
                        } else {
                            RuntimePermissionState::ReadWrite
                        },
                    ),
                    Ok(_) | Err(Error::Busy) => (
                        RuntimeAccessState::Owner,
                        RuntimeMetaState::Unavailable,
                        RuntimePermissionState::Unknown,
                    ),
                    Err(Error::Unauthorized) => {
                        self.revoke();
                        return Err(Error::Unauthorized);
                    }
                    Err(error) => return Err(error),
                }
            }
            // No active machine can vouch for this workspace during shutdown.
            // Report only the local Agent phase, without reusing old access.
            Err(Error::Busy) if !status.enabled => (
                RuntimeAccessState::Unconfirmed,
                RuntimeMetaState::Unknown,
                RuntimePermissionState::Unknown,
            ),
            Err(error) => return Err(error),
        };
        Ok(RuntimeStateRow {
            agent,
            access,
            meta,
            permissions,
            cloud: RuntimeCloudState::NotApplicable,
        })
    }

    pub(super) async fn status(&self, payload: Value) -> Result<Value, Error> {
        let query = data::<Value>(payload)?;
        if !query.as_object().is_some_and(|o| o.is_empty()) {
            return Err(Error::InvalidRequest);
        }
        wire(self.runtime_state_row().await?)
    }
}
