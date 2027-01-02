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
mod local_writer_lock;
pub mod memory_budget;
mod project_group_scope;
pub mod projects;
pub mod repo_client;
pub mod schedules;
mod schedules_mutations;
mod session_loro;
mod session_read;
mod sorbet_capabilities;
pub mod stable_unsynced;
pub mod storage_lifecycle;
mod workspace_bundle;

pub use at_rest::AtRestKeyRegistry;
pub use history::RoostHistoryStore;
pub use hub::{LoroEngineHub, WorkspaceE2eeState};
pub use memory_budget::{
    LoroMemoryBudgetConfig, configure_daemon_loro_memory_budget, resolve_daemon_loro_memory_budget,
};
pub use projects::FlockProjectStore;
pub use repo_client::{ExecutionIntentAuthority, RepoEngineClient};
pub use schedules::EngineScheduleRepo;
pub use storage_lifecycle::{StorageLifecycleState, StoragePauseReport, SuspendMemoryBudget};
