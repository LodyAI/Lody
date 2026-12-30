#[cfg(test)]
mod cases {
    use super::super::*;
    use lody_ports::MachineId;

    #[test]
    fn upsert_and_clear_goal_preserve_streamed_text_and_tool_call_containers() {
        let hub = LoroEngineHub::in_memory(MachineId("m_goal".into()));
        let ws = WorkspaceId("ws".into());
        let sid = "s-goal";
        let mutate = |mutation: LoroSessionDocMutation| {
            mutate_loro_session_doc(&hub, &ws, sid, false, &mutation, None).unwrap()
        };

        mutate(LoroSessionDocMutation::EnsureAssistantTurn {
            assistant_id: "a1".into(),
            user_turn_id: "u1".into(),
            timestamp: "2026-01-01T00:00:00Z".into(),
            started_at: 1_000,
            model_info: None,
        });
        // Seed an earlier goal so updating it exercises in-place replacement while text is last.
        mutate(LoroSessionDocMutation::UpsertThreadGoal {
            goal: json!({
                "type": "goal",
                "threadId": "th-1",
                "objective": "Ship",
                "status": "active",
            }),
            target_turn_id: Some("a1".into()),
            fallback_id: "fb-1".into(),
            timestamp: "2026-01-01T00:00:01Z".into(),
        });
        // Open a tool call and stream text.
        mutate(LoroSessionDocMutation::UpsertAssistantToolCall {
            assistant_id: "a1".into(),
            tool_call_id: "tc-1".into(),
            title: Some("Read file".into()),
            status: "in_progress".into(),
            kind: None,
            raw_input: None,
            raw_output: None,
            content: None,
            meta: None,
            locations: Vec::new(),
            tool_name: Some("read".into()),
            permission_request: None,
            now_ms: 1_100,
        });
        mutate(LoroSessionDocMutation::AppendAssistantText {
            assistant_id: "a1".into(),
            text: "Hello ".into(),
        });

        // Update the goal — sibling LoroText and tool-call LoroMap containers must remain intact.
        mutate(LoroSessionDocMutation::UpsertThreadGoal {
            goal: json!({
                "type": "goal",
                "threadId": "th-1",
                "objective": "Ship v2",
                "status": "paused",
            }),
            target_turn_id: Some("a1".into()),
            fallback_id: "fb-2".into(),
            timestamp: "2026-01-01T00:00:02Z".into(),
        });

        // Continue streaming text and complete the tool call.
        mutate(LoroSessionDocMutation::AppendAssistantText {
            assistant_id: "a1".into(),
            text: "world".into(),
        });
        mutate(LoroSessionDocMutation::UpsertAssistantToolCall {
            assistant_id: "a1".into(),
            tool_call_id: "tc-1".into(),
            title: Some("Read file".into()),
            status: "completed".into(),
            kind: None,
            raw_input: None,
            raw_output: None,
            content: None,
            meta: None,
            locations: Vec::new(),
            tool_name: Some("read".into()),
            permission_request: None,
            now_ms: 1_200,
        });

        let entries = read_loro_session_history_entries(&hub, &ws, sid).unwrap();
        assert_eq!(entries.len(), 1);
        let items = entries[0]["items"].as_array().unwrap();
        let text_items: Vec<_> = items
            .iter()
            .filter(|i| i.get("type").and_then(Value::as_str) == Some("text"))
            .collect();
        assert_eq!(text_items.len(), 1, "text must stay a single LoroText run");
        assert_eq!(text_items[0]["text"], "Hello world");

        let tool_items: Vec<_> = items
            .iter()
            .filter(|i| i.get("type").and_then(Value::as_str) == Some("tool_call"))
            .collect();
        assert_eq!(tool_items.len(), 1, "tool call must stay a single card");
        assert_eq!(tool_items[0]["status"], "completed");

        let goal_items: Vec<_> = items
            .iter()
            .filter(|i| i.get("type").and_then(Value::as_str) == Some("goal"))
            .collect();
        assert_eq!(goal_items.len(), 1);
        assert_eq!(goal_items[0]["objective"], "Ship v2");
        assert_eq!(goal_items[0]["status"], "paused");

        // Clearing marks the goal cleared in place without disturbing text or tool call.
        mutate(LoroSessionDocMutation::ClearThreadGoal {
            thread_id: "th-1".into(),
            updated_at: 2_000,
        });
        let entries = read_loro_session_history_entries(&hub, &ws, sid).unwrap();
        let items = entries[0]["items"].as_array().unwrap();
        assert_eq!(items[0]["status"], "cleared");
        assert_eq!(items[0]["updatedAt"], 2_000.0);
        assert_eq!(items[1]["status"], "completed");
        assert_eq!(items[2]["text"], "Hello world");
    }
}
