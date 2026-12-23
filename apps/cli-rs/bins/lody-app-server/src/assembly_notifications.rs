use super::AppServerControlBackendPortAdapter;
use lody_ports::{
    CloudNotificationPort, PermissionNotificationRequest, PermissionResolutionRequest, PortError,
    PortResult, TurnOutcomeNotificationRequest,
};

impl CloudNotificationPort for AppServerControlBackendPortAdapter {
    fn notify_session_completed(&self, request: &TurnOutcomeNotificationRequest) -> PortResult<()> {
        let Some(port) = self.control.notifications() else {
            return Err(PortError::capability_unavailable("notifications"));
        };
        Self::run_sync(port.notify_session_completed(request))
    }

    fn notify_permission_requested(
        &self,
        request: &PermissionNotificationRequest,
    ) -> PortResult<()> {
        let Some(port) = self.control.notifications() else {
            return Err(PortError::capability_unavailable("notifications"));
        };
        Self::run_sync(port.notify_permission_requested(request))
    }

    fn record_permission_requested(
        &self,
        request: &PermissionNotificationRequest,
    ) -> PortResult<()> {
        let Some(port) = self.control.notifications() else {
            return Err(PortError::capability_unavailable("notifications"));
        };
        Self::run_sync(port.record_permission_requested(request))
    }

    fn resolve_permission_requested(
        &self,
        request: &PermissionResolutionRequest,
    ) -> PortResult<()> {
        let Some(port) = self.control.notifications() else {
            return Err(PortError::capability_unavailable("notifications"));
        };
        Self::run_sync(port.resolve_permission_requested(request))
    }
}
