//! Edits to messages a local user has queued but not yet sent.

use crate::identity::TurnId;
use serde_json::Value;

/// The only edits exposed to a window. Commands never carry replacement content.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalDraftChange {
    Withdraw,
    Move {
        before: Option<String>,
    },
    Send,
    Promote {
        interrupt_expected_turn_id: Option<TurnId>,
    },
}

/// Optional structured updates for `LocalDraftEdit::Save`. Omitted fields preserve existing state.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LocalDraftSaveContent {
    pub text: String,
    pub quotes: Option<Vec<Value>>,
    pub input_blocks: Option<Vec<Value>>,
    pub run_config: Option<Value>,
    pub operation_id: Option<String>,
}

/// Window-facing edit commands. Server mints or derives `edit_token` and checks CAS fields.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalDraftEdit {
    Start {
        edit_token: String,
        allow_replay: bool,
    },
    Renew {
        edit_token: String,
        expected_started_at: u64,
    },
    Save {
        edit_token: String,
        expected_started_at: u64,
        expected_version: String,
        content: LocalDraftSaveContent,
    },
    Cancel {
        edit_token: String,
        expected_started_at: u64,
    },
}

/// CAS-protected queue draft edit operations under the session doc lock.
#[derive(Clone, Copy)]
pub enum LocalQueueEditOp<'a> {
    Start {
        cid: &'a str,
        edit_token: &'a str,
        allow_replay: bool,
        now_ms: u64,
    },
    Renew {
        cid: &'a str,
        edit_token: &'a str,
        expected_started_at: u64,
        now_ms: u64,
    },
    Save {
        cid: &'a str,
        edit_token: &'a str,
        expected_started_at: u64,
        expected_version: &'a str,
        content: &'a LocalDraftSaveContent,
        now_ms: u64,
    },
    Cancel {
        cid: &'a str,
        edit_token: &'a str,
        expected_started_at: u64,
        now_ms: u64,
    },
}

/// Operations on an authenticated local human's draft. The queue container ID
/// and user input ID must both match when changing a stored row.
#[derive(Clone, Copy)]
pub enum LocalQueueOp<'a> {
    Lookup {
        expected: Option<&'a Value>,
    },
    Enqueue {
        item: &'a Value,
        first: bool,
    },
    LinkSteer {
        assistant_id: &'a str,
    },
    PauseAfterStop,
    Withdraw {
        cid: &'a str,
    },
    Move {
        cid: &'a str,
        before: Option<&'a str>,
    },
    Send {
        cid: &'a str,
        timestamp: &'a str,
        resumed_id: Option<&'a str>,
    },
}

/// A retained human receipt alone never proves the message reached history.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LocalQueueState {
    Missing,
    Receipt,
    Queued,
    Changed,
}
