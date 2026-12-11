#![forbid(unsafe_code)]

pub use lody_ports::{
    AcpSessionMonitorSnapshot, MachineMonitorObserverState, MachineMonitorResourceUsage,
    MachineMonitorSnapshot,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum MachineMonitorStateWire {
    Observer(MachineMonitorObserverState),
    Snapshot(Box<MachineMonitorSnapshot>),
}
