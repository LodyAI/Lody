#![forbid(unsafe_code)]
#![recursion_limit = "256"]

mod agent_store;
pub mod at_rest;
mod content_protector;
pub mod data_plane;
pub mod e2ee_keyring;
mod execution_approval_store;
mod flock_sync_cache;
pub mod history;
pub mod hub;
mod local_workspaces;
pub mod lody_routes;
pub mod memory_budget;
mod project_group_scope;
pub mod projects;
pub mod repo_client;
pub mod roost_transport;
pub mod schedules;
mod schedules_mutations;
mod session_loro;
mod session_read;
mod sorbet_capabilities;
mod workspace_bundle;

pub use at_rest::AtRestKeyRegistry;
pub use history::RoostHistoryStore;
pub use hub::{LoroEngineHub, WorkspaceE2eeState};
pub use loro_repo_engine::RemoteConfig;
pub use memory_budget::{
    LoroMemoryBudgetConfig, configure_daemon_loro_memory_budget, resolve_daemon_loro_memory_budget,
};
pub use projects::FlockProjectStore;
pub use repo_client::{ExecutionIntentAuthority, RepoEngineClient};
pub use schedules::EngineScheduleRepo;
