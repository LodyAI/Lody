use super::*;
use crate::session_history_sink::{LoroHistorySink, SessionHistorySink};
use lody_ports::{
    DataPlaneDelta, DataPlaneRoom, DataPlaneSyncResult, LoroSessionDocMutation, VirtualClock,
};
use serde_json::json;

#[derive(Default)]
struct CapturingDp {
    mutations: Mutex<Vec<LoroSessionDocMutation>>,
}

impl DataPlaneSyncPort for CapturingDp {
    fn export_room_delta(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        _: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        Ok(DataPlaneSyncResult {
            server_version: None,
            payload: None,
        })
    }
    fn import_room_delta(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        _: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        Ok(None)
    }
    fn mutate_loro_session_doc(
        &self,
        _: &WorkspaceId,
        _: &str,
        _: bool,
        mutation: &LoroSessionDocMutation,
    ) -> PortResult<Option<String>> {
        self.mutations.lock().push(mutation.clone());
        Ok(Some("ok".to_owned()))
    }
}

#[tokio::test]
async fn stored_elicitation_history_item_has_absolute_deadline_matching_kernel() {
    let now_ms = 1_700_000_000_500u64;
    let expected_epoch_sec = (now_ms + 120_000) / 1_000;
    let expected_deadline_ms = expected_epoch_sec * 1_000;

    let mut meta = Some(json!({
        "lody": { "elicitation": { "version": 1, "questions": [], "autoResolveAfterSeconds": 120 } },
        "ai.lody/elicitation": { "version": 1, "questions": [] },
        "codex": { "requestUserInput": { "version": 1, "questions": [] } }
    }));
    materialize_elicitation_deadline(meta.as_mut(), now_ms);
    let kernel_deadline = extract_auto_resolve_at_ms(&[], meta.as_ref(), now_ms);
    assert_eq!(kernel_deadline, Some(expected_deadline_ms));

    let dp_raw = Arc::new(CapturingDp::default());
    let sink = LoroHistorySink {
        data_plane: Arc::clone(&dp_raw) as Arc<dyn DataPlaneSyncPort>,
        push_sink: Arc::new(RwLock::new(None)),
        roost_mutated: Arc::new(RwLock::new(None)),
        clock: Arc::new(VirtualClock::new(now_ms)),
        workspace_id: WorkspaceId("ws-1".to_owned()),
        session_id: "s-1".to_owned(),
        is_roost: false,
        writer: None,
        unconfirmed_write_error: Arc::new(Mutex::new(None)),
        pending_tool_details: Default::default(),
        worktree: None,
        data_dir: None,
    };
    sink.publish_permission_prompt(
        "t-1",
        "a-1",
        PermissionPromptInput {
            request_id: "req-1".to_owned(),
            tool_call_id: "tc-1".to_owned(),
            title: Some("Pick".to_owned()),
            options: vec![json!({ "optionId": "answer", "kind": "allow_once" })],
            meta,
            now_ms,
        },
    )
    .await;

    let mutations = dp_raw.mutations.lock();
    let stored_pr = mutations
        .iter()
        .find_map(|m| match m {
            LoroSessionDocMutation::UpsertAssistantToolCall {
                permission_request: Some(pr),
                ..
            } => Some(pr),
            _ => None,
        })
        .expect("stored permissionRequest mutation");
    let stored_meta = &stored_pr["_meta"];
    assert_eq!(
        stored_meta["lody"]["elicitation"]["autoResolveAtEpochSeconds"],
        expected_epoch_sec
    );
    assert_eq!(
        stored_meta["ai.lody/elicitation"]["autoResolveAtEpochSeconds"],
        expected_epoch_sec
    );
    assert_eq!(
        stored_meta["codex"]["requestUserInput"]["autoResolveAt"],
        expected_deadline_ms
    );
    assert!(
        stored_meta["lody"]["elicitation"]
            .get("autoResolveAfterSeconds")
            .is_none()
    );
}
