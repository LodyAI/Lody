//! Persist the exact prompt first and keep the full signed decision in history.
use super::*;

impl LoroHistorySink {
    pub(crate) async fn write_permission_prompt(
        &self,
        assistant_id: &str,
        req: &PermissionPromptInput,
    ) -> bool {
        let pr = match &req.meta {
            Some(m) => json!({ "requestId": req.request_id, "options": req.options, "_meta": m }),
            None => json!({ "requestId": req.request_id, "options": req.options }),
        };
        self.mutate_output_doc(
            "publish_permission_prompt",
            LoroSessionDocMutation::UpsertAssistantToolCall {
                assistant_id: assistant_id.to_string(),
                tool_call_id: req.tool_call_id.clone(),
                title: req.title.clone(),
                status: "pending".to_string(),
                kind: None,
                raw_input: None,
                raw_output: None,
                content: None,
                meta: None,
                locations: Vec::new(),
                tool_name: None,
                permission_request: Some(pr),
                now_ms: req.now_ms,
            },
        )
        .await
    }

    pub(crate) async fn announce_permission(&self, now_ms: u64) {
        self.announce_permission_status(now_ms, true).await;
    }

    pub(crate) async fn announce_permission_status(&self, now_ms: u64, doc_ok: bool) {
        // Keep waiting state discoverable via Meta/presence even when persisting
        // the history tool call fails on callers that keep the permission live in memory.
        // Do not suppress notifications for the path that succeeded or emit them for
        // the path that failed.
        let perm_status = json!({ "type": "requestPermission" });
        let mut perm_meta = BTreeMap::new();
        perm_meta.insert("status".to_string(), perm_status.clone());
        perm_meta.insert("awaitingUserSince".to_string(), json!(now_ms));
        let meta_ok = self.update_meta_checked(perm_meta).await;
        self.push_presence(Some(perm_status));
        if doc_ok {
            self.notify_doc_room();
        }
        if meta_ok {
            self.notify_meta_room();
        }
    }

    pub(crate) async fn persist_interaction_outcome(
        &self,
        meta: &PendingPermMeta,
        outcome: &Value,
        now_ms: u64,
    ) -> bool {
        let mut request = meta.interaction.tool_call["permissionRequest"].clone();
        request["outcome"] = outcome.clone();
        let applied = self
            .mutate_output_doc(
                "resolve_permission_outcome",
                LoroSessionDocMutation::UpsertAssistantToolCall {
                    assistant_id: meta.owner.assistant_id.clone(),
                    tool_call_id: meta.tool_call_id.clone(),
                    title: None,
                    status: if outcome["outcome"] == "cancelled" {
                        "failed"
                    } else {
                        "pending"
                    }
                    .into(),
                    kind: None,
                    raw_input: None,
                    raw_output: None,
                    content: None,
                    meta: None,
                    locations: Vec::new(),
                    tool_name: None,
                    permission_request: Some(request),
                    now_ms,
                },
            )
            .await;
        if applied {
            self.notify_doc_room();
        }
        applied
    }

    pub(crate) async fn permission_entry(&self, owner: &PermissionOwner) -> Option<Value> {
        let dp = Arc::clone(&self.data_plane);
        let ws = self.workspace_id.clone();
        let sid = self.session_id.clone();
        let is_roost = self.is_roost;
        let assistant_id = owner.assistant_id.clone();
        let read = tokio::task::spawn_blocking(move || {
            if is_roost {
                dp.roost_read_raw_entry(&ws, &sid, &assistant_id)
            } else {
                dp.read_loro_session_history_entry(&ws, &sid, &assistant_id)
            }
        })
        .await;
        let Some(Some(entry)) = read
            .warn_on_err("loro_history_sink.permission_read_join")
            .and_then(|res| res.warn_on_err("loro_history_sink.permission_read"))
        else {
            return None;
        };
        if entry["role"] != "assistant"
            || entry["id"] != owner.assistant_id
            || entry["userTurnId"] != owner.user_turn_id
        {
            return None;
        }
        Some(entry)
    }

    /// A room notification can race the initial prompt write. Both that notification
    /// and the post-publish check read the same turn and only fully formed replies.
    pub(crate) async fn permission_replies(
        &self,
        owner: &PermissionOwner,
    ) -> Vec<(String, Value, PermissionDecision)> {
        let Some(entry) = self.permission_entry(owner).await else {
            return Vec::new();
        };
        entry["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| {
                if item["type"] != "tool_call" {
                    return None;
                }
                let tool_call_id = item["toolCallId"].as_str()?;
                let request = &item["permissionRequest"];
                let outcome = &request["outcome"];
                let selected_option_id = match outcome["outcome"].as_str()? {
                    "cancelled" => None,
                    "selected" => Some(
                        outcome["optionId"]
                            .as_str()
                            .filter(|id| !id.trim().is_empty())?
                            .to_owned(),
                    ),
                    _ => return None,
                };
                Some((
                    tool_call_id.to_owned(),
                    item.clone(),
                    PermissionDecision {
                        request_id: request["requestId"].as_str()?.to_owned(),
                        cancelled: selected_option_id.is_none(),
                        selected_option_id,
                        notes: None,
                        meta: outcome.get("_meta").cloned(),
                    },
                ))
            })
            .collect()
    }
}
