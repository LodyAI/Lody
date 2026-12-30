pub mod ipc;
pub mod sandbox;
pub mod scenarios;
pub mod summary;

pub use ipc::{DaemonRunFile, LocalIpcClient};
pub use sandbox::{CliOutput, ConformanceSandbox, TargetBinary};
pub use scenarios::{
    ExpectedHandoffTurn, run_all_business_scenarios, run_differential_suite,
    run_rust_first_shared_data_dir_handoff, run_shared_data_dir_handoff,
    verify_handoff_project_visible, verify_handoff_session_metadata, verify_handoff_turns_content,
};
pub use summary::{
    BusinessOutcome, ProjectBusinessSummary, SessionBusinessSummary, TurnBusinessSummary,
    assert_business_equivalent, normalize_history_payload,
};
