#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LodyMachinePresenceResourcesWire {
    pub cp: u64,
    pub cc: u64,
    pub mu: u64,
    pub mt: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub df: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dt: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum ActiveSessionStatusWire {
    #[serde(rename = "running")]
    Running {
        #[serde(skip_serializing_if = "Option::is_none")]
        activity: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        phase: Option<String>,
    },
    #[serde(rename = "requestPermission")]
    RequestPermission,
    #[serde(rename = "initializing")]
    Initializing {
        #[serde(skip_serializing_if = "Option::is_none")]
        stage: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum LodyPresenceStateWire {
    #[serde(rename = "machine", rename_all = "camelCase")]
    Machine {
        machine_id: String,
        instance_id: String,
        updated_at: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        r: Option<LodyMachinePresenceResourcesWire>,
    },
    #[serde(rename = "session", rename_all = "camelCase")]
    Session {
        session_id: String,
        machine_id: String,
        instance_id: String,
        status: ActiveSessionStatusWire,
        updated_at: u64,
    },
    #[serde(rename = "session-viewing", rename_all = "camelCase")]
    SessionViewing {
        user_id: String,
        instance_id: String,
        session_id: String,
        since: u64,
        updated_at: u64,
    },
    #[serde(rename = "desktop-foreground", rename_all = "camelCase")]
    DesktopForeground {
        user_id: String,
        instance_id: String,
        updated_at: u64,
    },
}
