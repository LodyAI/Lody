#![forbid(unsafe_code)]

#[path = "app_server_e2e/harness.rs"]
mod harness;
pub(crate) use harness::*;

#[path = "app_server_e2e/assembled_stack.rs"]
mod assembled_stack;

#[path = "app_server_e2e/e2ee_at_rest_migration.rs"]
mod e2ee_at_rest_migration;

#[path = "app_server_e2e/pipe_auth_and_roles.rs"]
mod pipe_auth_and_roles;

#[path = "app_server_e2e/process_locks_and_shutdown.rs"]
mod process_locks_and_shutdown;

#[path = "app_server_e2e/reverse_rpc_dispatch.rs"]
mod reverse_rpc_dispatch;

#[path = "app_server_e2e/session_call_tool.rs"]
mod session_call_tool;

#[path = "app_server_e2e/stdio_and_host_rpcs.rs"]
mod stdio_and_host_rpcs;

#[path = "app_server_e2e/wire_queue_and_cas.rs"]
mod wire_queue_and_cas;
