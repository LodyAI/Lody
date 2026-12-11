#![forbid(unsafe_code)]

//! Lody shared client SDK contracts and runtime: lifecycle port, command/event
//! surface, host custody bridge, raw-bytes external doc bridge, E2EE engine
//! boundary, and `loro-repo-client` projections.

pub mod auth;
mod commands;
pub mod doc_bridge;
pub mod e2ee;
mod error;
mod event_bus;
pub mod host_bridge;
pub mod port;
pub mod projection;
mod rooms;
pub mod runtime;
pub mod today;

pub use auth::LodyAuthTokenProvider;
pub use doc_bridge::{ExternalDocBridgePort, LodyExternalDocBridge};
pub use e2ee::{ClientE2eeEngine, PlaintextStubE2eeEngine};
pub use host_bridge::{ClientHostBridge, KekCustodyPort, PasskeyAssertionPort};
pub use port::{
    CatalogEvent, ClientCommand, ClientEvent, ClientEventKind, ClientReply, ClientStartConfig,
    ClientStatus, E2eeState, LodyClientPort, SessionEvent,
};
pub use projection::{ProjectedSession, WorkspaceProjection};
pub use runtime::LodyClientRuntime;
