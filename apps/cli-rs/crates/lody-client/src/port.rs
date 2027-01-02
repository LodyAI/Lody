use crate::desktop_workspace::{DesktopEventSink, DesktopWindow};
use crate::doc_bridge::ExternalDocBridgePort;
use crate::e2ee::ClientE2eeEngine;
use async_trait::async_trait;
use lody_core::{ServerProfile, StreamsSyncUrl};
use lody_ports::{
    EpochMs, LocalProjectId, MachineId, PortError, PortErrorKind, PortResult, SessionId, TurnId,
    WorkspaceId, WorkspaceSecurityMode,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::broadcast;

/// Orthogonal network connectivity policy (`R02`).
///
/// Decoupled from [`WorkspaceRolePolicy`] so offline-local mode never silently
/// changes workspace role permissions and read-only roles (`viewer`/`guest`)
/// keep online Streams sync and E2EE unlock capabilities.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectivityMode {
    Online {
        streams_sync_url: Option<StreamsSyncUrl>,
    },
    OfflineLocalOnly,
}

impl ConnectivityMode {
    /// Returns the configured [`StreamsSyncUrl`] only when online.
    pub fn streams_sync_url(&self) -> Option<&StreamsSyncUrl> {
        match self {
            Self::Online { streams_sync_url } => streams_sync_url.as_ref(),
            Self::OfflineLocalOnly => None,
        }
    }

    /// Returns `true` when operating in local-only offline mode.
    pub const fn is_offline(&self) -> bool {
        matches!(self, Self::OfflineLocalOnly)
    }
}

/// Orthogonal workspace role write policy (`R02`).
///
/// Enforced identically regardless of [`ConnectivityMode`] so `viewer`/`guest`
/// roles get the exact same write rejections online and offline.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum WorkspaceRolePolicy {
    #[default]
    ReadWrite,
    ReadOnlyRole,
}

/// Startup configuration passed to [`LodyClientPort::start`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientStartConfig {
    pub server_profile: ServerProfile,
    pub base_data_dir: PathBuf,
    pub initial_workspace_id: Option<WorkspaceId>,
    pub read_only_offline: bool,
}

impl ClientStartConfig {
    /// Resolves the strongly-typed [`ConnectivityMode`] from `read_only_offline`
    /// and `server_profile.typed_streams_sync_url()`.
    pub fn connectivity_mode(&self) -> PortResult<ConnectivityMode> {
        if self.read_only_offline {
            Ok(ConnectivityMode::OfflineLocalOnly)
        } else {
            Ok(ConnectivityMode::Online {
                streams_sync_url: self.server_profile.typed_streams_sync_url()?,
            })
        }
    }
}

/// Unified client command enum covering the nine core client domains plus a
/// versioned long-tail JSON extension payload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "domain", rename_all = "snake_case")]
pub enum ClientCommand {
    /// 1. Authentication & server profile discovery/session commands.
    Auth {
        action: String,
        #[serde(default)]
        payload: Value,
    },
    /// 2. Workspace attachment, switching, metadata, and security-mode commands.
    Workspace {
        action: String,
        workspace_id: Option<WorkspaceId>,
        #[serde(default)]
        payload: Value,
    },
    /// 3. Session creation, turn dispatch, steer, cancel, and permission responses.
    Session {
        action: String,
        workspace_id: WorkspaceId,
        session_id: Option<SessionId>,
        turn_id: Option<TurnId>,
        #[serde(default)]
        payload: Value,
    },
    /// 4. Session history reads, writes, search, and subscriptions.
    History {
        action: String,
        workspace_id: WorkspaceId,
        session_id: SessionId,
        #[serde(default)]
        payload: Value,
    },
    /// 5. Local project registration, git branch operations, files, and skills.
    Project {
        action: String,
        workspace_id: WorkspaceId,
        local_project_id: Option<LocalProjectId>,
        #[serde(default)]
        payload: Value,
    },
    /// 6. Recurring schedule inspection, proposal, edit, and pause controls.
    Schedule {
        action: String,
        workspace_id: WorkspaceId,
        schedule_id: Option<String>,
        #[serde(default)]
        payload: Value,
    },
    /// 7. Automation registration, waits, and activity receipts.
    Automation {
        action: String,
        workspace_id: WorkspaceId,
        automation_id: Option<String>,
        #[serde(default)]
        payload: Value,
    },
    /// 8. Machine status, sharing policies, ACP capability probes, and terminals.
    Machine {
        action: String,
        workspace_id: Option<WorkspaceId>,
        machine_id: Option<MachineId>,
        #[serde(default)]
        payload: Value,
    },
    /// 9. E2EE ledger, device pairing, recovery, and key-custody operations.
    E2ee {
        action: String,
        workspace_id: WorkspaceId,
        #[serde(default)]
        payload: Value,
    },
    /// Versioned long-tail JSON escape hatch for experimental or host-specific commands.
    Extended {
        namespace: String,
        action: String,
        schema_version: u32,
        payload: Value,
    },
}

/// Reply returned by [`LodyClientPort::execute`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ClientReply {
    /// Operation succeeded with no structured payload.
    Accepted,
    /// Structured JSON payload tagged with its schema version.
    Json { schema_version: u32, data: Value },
}

/// Catalog mutation event pushed from the client engine to UI subscribers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CatalogEvent {
    WorkspaceAttached {
        workspace_id: WorkspaceId,
        security_mode: WorkspaceSecurityMode,
    },
    WorkspaceDetached {
        workspace_id: WorkspaceId,
    },
    SessionListUpdated {
        workspace_id: WorkspaceId,
    },
}

/// Session-scoped runtime or history update pushed to UI subscribers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SessionEvent {
    ActivityChanged {
        workspace_id: WorkspaceId,
        session_id: SessionId,
        state: String,
    },
    HistoryAppended {
        workspace_id: WorkspaceId,
        session_id: SessionId,
        revision: u64,
    },
}

/// V1 E2EE state transitions for a workspace. Legacy TS custody is projected as
/// `Locked`; the V2 snapshot reports the recovery reason.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum E2eeState {
    Locked {
        workspace_id: WorkspaceId,
    },
    Unlocked {
        workspace_id: WorkspaceId,
        genesis_hash: String,
    },
    PinRejected {
        workspace_id: WorkspaceId,
        reason: String,
    },
}

/// Overall lifecycle and connectivity status of the client instance.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum ClientStatus {
    Stopped,
    Starting,
    Ready {
        active_workspace: Option<WorkspaceId>,
    },
    Degraded {
        reason: String,
    },
}

/// Ordered event envelope emitted on [`LodyClientPort::subscribe_events`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientEvent {
    /// Strictly monotonically increasing per-client sequence number.
    pub seq: u64,
    pub timestamp_ms: EpochMs,
    pub kind: ClientEventKind,
}

/// Typed body of a [`ClientEvent`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "category", rename_all = "snake_case")]
pub enum ClientEventKind {
    Catalog(CatalogEvent),
    Session(SessionEvent),
    E2ee(E2eeState),
    Status(ClientStatus),
    Runtime { event_json: String },
}

/// Primary L2 client port consumed by desktop (`lody-app-server`) and mobile (`lody-mobile-uniffi`) shells.
#[async_trait]
pub trait LodyClientPort: Send + Sync {
    /// Opens one desktop window's workspace surface, or `None` on hosts without it.
    fn open_desktop_window(self: Arc<Self>, _sink: DesktopEventSink) -> Option<Arc<DesktopWindow>> {
        None
    }

    /// Initializes storage, control-plane bridge, and background sync loops.
    async fn start(&self, config: ClientStartConfig) -> PortResult<()>;

    /// Switches the active workspace focus (or clears it when `None`).
    async fn set_active(&self, workspace_id: Option<WorkspaceId>) -> PortResult<()>;

    /// Gracefully stops background tasks and closes open resources.
    async fn stop(&self) -> PortResult<()>;

    /// Executes a command in one of the nine domains or the versioned extension lane.
    async fn execute(&self, command: ClientCommand) -> PortResult<ClientReply>;

    /// Executes a unified `runtime` JSON-RPC method (`hello`, `ping`, `capabilities`, ...).
    async fn runtime_call(
        &self,
        workspace_id: Option<&WorkspaceId>,
        method: &str,
        params: Value,
    ) -> PortResult<Value> {
        let mut payload = match params {
            Value::Null => serde_json::Map::new(),
            Value::Object(map) => map,
            other => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("runtime_call '{method}' params must be a JSON object, got {other}"),
                ));
            }
        };
        if let Some(ws) = workspace_id
            && !payload.contains_key("workspaceId")
        {
            payload.insert("workspaceId".to_string(), Value::String(ws.0.clone()));
        }
        let reply = self
            .execute(ClientCommand::Extended {
                namespace: "runtime".to_string(),
                action: method.to_string(),
                schema_version: 1,
                payload: Value::Object(payload),
            })
            .await?;
        match reply {
            ClientReply::Accepted => Ok(Value::Object(serde_json::Map::new())),
            ClientReply::Json { data, .. } => Ok(data),
        }
    }

    /// Subscribes to ordered [`ClientEvent`] notifications.
    async fn subscribe_events(&self) -> PortResult<broadcast::Receiver<ClientEvent>>;

    /// Exposes the raw-byte external document bridge for host-rendered CRDT projections.
    fn doc_bridge(&self) -> &dyn ExternalDocBridgePort;

    /// Returns the active [`ClientE2eeEngine`] when exposed by the runtime.
    fn e2ee_engine(&self) -> Option<&dyn ClientE2eeEngine> {
        None
    }

    /// Triggers an immediate cloud reconnect and resets recovery backoffs for active
    /// authorized workspaces after sleep/wake or network recovery.
    fn reconnect_cloud_now(&self) {}
}
