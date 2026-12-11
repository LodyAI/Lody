#![forbid(unsafe_code)]

//! Lody shared client SDK contracts: lifecycle port, command/event surface,
//! host custody bridge, raw-bytes external doc bridge, and E2EE engine boundary.

pub mod doc_bridge;
pub mod e2ee;
pub mod host_bridge;
pub mod port;

pub use doc_bridge::ExternalDocBridgePort;
pub use e2ee::{ClientE2eeEngine, PlaintextStubE2eeEngine};
pub use host_bridge::{ClientHostBridge, KekCustodyPort, PasskeyAssertionPort};
pub use port::{
    CatalogEvent, ClientCommand, ClientEvent, ClientEventKind, ClientReply, ClientStartConfig,
    ClientStatus, E2eeState, LodyClientPort, SessionEvent,
};
