//! Remote `session/automation-control` execution hook backed by `ApplicationService`.
//! Matches TS `apps/cli/src/automations/control/commands.ts` (`remoteControl`).

use lody_app::{
    AppCommand, AppQuery, AppResponse, ApplicationService, PortError, ProfileId, SessionId, UserId,
    VerifiedPrincipal, WorkspaceId,
};
use serde_json::{Map, Value};
use std::sync::Arc;

const REMOTE_WAIT_PAGE_MAX_BYTES: usize = 24_000;
const MAX_PUBLIC_TEXT_CHARS: usize = 2_000;

fn truncate_chars(value: &str, max_chars: usize) -> String {
    if value.chars().count() <= max_chars {
        return value.to_string();
    }
    value.chars().take(max_chars).collect()
}

fn map_automation_err(err: PortError) -> String {
    let msg = err.message;
    if msg.starts_with("AUTOMATION_")
        && msg.len() > "AUTOMATION_".len()
        && msg.bytes().all(|b| b.is_ascii_uppercase() || b == b'_')
    {
        msg
    } else if err.kind == lody_app::PortErrorKind::Forbidden {
        "AUTOMATION_PERMISSION_DENIED".to_string()
    } else if err.kind == lody_app::PortErrorKind::NotFound {
        "AUTOMATION_NOT_FOUND".to_string()
    } else {
        "AUTOMATION_CONTROL_FAILED".to_string()
    }
}

/// Projects a wait JSON record strictly onto TS `remoteAutomationWaitSchema` fields so no
/// internal program, source, grant, or invocation metadata leaves the machine.
fn project_remote_wait(raw: &Value) -> Option<Value> {
    let obj = raw.as_object()?;
    let id = obj.get("id")?.as_str()?;
    let session_id = obj.get("sessionId")?.as_str()?;
    let state = obj.get("state")?.as_str()?;
    if !matches!(
        state,
        "waiting" | "checking" | "matched" | "cancelled" | "expired" | "failed" | "superseded"
    ) {
        return None;
    }
    let next_check_at = obj.get("nextCheckAt")?.as_f64()?;
    let mut item = Map::new();
    item.insert("id".to_string(), Value::String(id.to_string()));
    item.insert(
        "sessionId".to_string(),
        Value::String(session_id.to_string()),
    );
    item.insert("state".to_string(), Value::String(state.to_string()));
    item.insert(
        "nextCheckAt".to_string(),
        serde_json::Number::from_f64(next_check_at).map(Value::Number)?,
    );
    if let Some(reason) = obj.get("reason").and_then(Value::as_str) {
        item.insert(
            "reason".to_string(),
            Value::String(truncate_chars(reason, MAX_PUBLIC_TEXT_CHARS)),
        );
    }
    if let Some(expires_at) = obj.get("expiresAt").and_then(Value::as_f64)
        && let Some(num) = serde_json::Number::from_f64(expires_at)
    {
        item.insert("expiresAt".to_string(), Value::Number(num));
    }
    if let Some(last_error) = obj.get("lastError").and_then(Value::as_str) {
        item.insert(
            "lastError".to_string(),
            Value::String(truncate_chars(last_error, MAX_PUBLIC_TEXT_CHARS)),
        );
    }
    if let Some(cont) = obj.get("continuation").and_then(Value::as_object)
        && let Some(cont_state) = cont.get("state").and_then(Value::as_str)
    {
        let mut c = Map::new();
        c.insert("state".to_string(), Value::String(cont_state.to_string()));
        if let Some(cont_reason) = cont.get("reason").and_then(Value::as_str) {
            c.insert("reason".to_string(), Value::String(cont_reason.to_string()));
        }
        item.insert("continuation".to_string(), Value::Object(c));
    }
    Some(Value::Object(item))
}

fn settings_result(settings: Value) -> Value {
    let mut out = Map::new();
    out.insert("type".to_string(), Value::String("settings".to_string()));
    out.insert("settings".to_string(), settings);
    Value::Object(out)
}

fn cancel_result() -> Value {
    let mut out = Map::new();
    out.insert("type".to_string(), Value::String("cancel".to_string()));
    Value::Object(out)
}

fn paginate_remote_waits(raw_waits: &[Value], after: Option<&str>) -> Result<Value, String> {
    let projected: Vec<Value> = raw_waits.iter().filter_map(project_remote_wait).collect();
    let start = match after {
        Some(cursor) => projected
            .iter()
            .position(|w| w["id"].as_str() == Some(cursor))
            .map(|idx| idx + 1)
            .ok_or_else(|| "AUTOMATION_CURSOR_INVALID".to_string())?,
        None => 0,
    };
    let mut waits = Vec::new();
    let mut size = 0usize;
    for item in &projected[start..] {
        let bytes = serde_json::to_vec(item).map(|b| b.len()).unwrap_or(0);
        if !waits.is_empty() && size.saturating_add(bytes) > REMOTE_WAIT_PAGE_MAX_BYTES {
            break;
        }
        waits.push(item.clone());
        size = size.saturating_add(bytes);
    }
    let next = if start + waits.len() < projected.len() {
        waits
            .last()
            .and_then(|w| w["id"].as_str())
            .map(ToOwned::to_owned)
    } else {
        None
    };
    let mut out = Map::new();
    out.insert("type".to_string(), Value::String("list".to_string()));
    out.insert("waits".to_string(), Value::Array(waits));
    if let Some(next_id) = next {
        out.insert("next".to_string(), Value::String(next_id));
    }
    Ok(Value::Object(out))
}

pub type RemoteAutomationControlFn =
    Arc<dyn Fn(&WorkspaceId, &str, &str, &Value) -> Result<Value, String> + Send + Sync>;

pub fn build_remote_automation_control_hook(
    service: std::sync::Weak<dyn ApplicationService>,
) -> RemoteAutomationControlFn {
    Arc::new(move |ws, session_id, requester_user_id, operation| {
        let service = service
            .upgrade()
            .ok_or_else(|| "AUTOMATION_OWNER_UNAVAILABLE".to_string())?;
        let caller = VerifiedPrincipal::ConnectedMember {
            profile_id: ProfileId("cloud".into()),
            user_id: UserId(requester_user_id.to_string()),
        };
        let target_sid = SessionId(session_id.to_string());
        let op_type = operation
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| "AUTOMATION_CONTROL_FAILED".to_string())?;

        match op_type {
            "interactions" => {
                if !service
                    .verify_session_machine_access(ws, &target_sid, requester_user_id)
                    .map_err(map_automation_err)?
                {
                    return Err("AUTOMATION_ACCESS_DENIED".into());
                }
                let command: Value =
                    serde_json::from_str(operation["commandJson"].as_str().unwrap_or_default())
                        .map_err(|_| "AUTOMATION_CONTROL_FAILED".to_string())?;
                let command = match command["action"].as_str() {
                    Some("list") => lody_app::SessionInteractionCommand::List,
                    Some("respond") => lody_app::SessionInteractionCommand::Respond(
                        command
                            .get("reply")
                            .cloned()
                            .ok_or_else(|| "AUTOMATION_CONTROL_FAILED".to_string())?,
                    ),
                    Some("hold") => lody_app::SessionInteractionCommand::Hold(
                        command
                            .get("hold")
                            .cloned()
                            .ok_or_else(|| "AUTOMATION_CONTROL_FAILED".to_string())?,
                    ),
                    _ => return Err("AUTOMATION_CONTROL_FAILED".into()),
                };
                let result = service
                    .session_interactions(&caller, ws, &target_sid, &command)
                    .map_err(map_automation_err)?;
                Ok(serde_json::json!({"type":"interactions","result":result}))
            }
            "list" => {
                let after = operation.get("after").and_then(Value::as_str);
                let resp = service
                    .query(
                        &caller,
                        AppQuery::AutomationList {
                            workspace_id: ws.clone(),
                            invoking_session_id: None,
                            target_session_id: Some(target_sid),
                        },
                    )
                    .map_err(map_automation_err)?;
                let AppResponse::AutomationResult { payload } = resp else {
                    return Err("AUTOMATION_CONTROL_FAILED".to_string());
                };
                let raw_waits = payload
                    .as_array()
                    .map(Vec::as_slice)
                    .or_else(|| {
                        payload
                            .get("waits")
                            .and_then(Value::as_array)
                            .map(Vec::as_slice)
                    })
                    .unwrap_or(&[]);
                paginate_remote_waits(raw_waits, after)
            }
            "settings" => {
                let resp = service
                    .query(
                        &caller,
                        AppQuery::AutomationSettings {
                            workspace_id: ws.clone(),
                            invoking_session_id: None,
                            target_session_id: Some(target_sid),
                        },
                    )
                    .map_err(map_automation_err)?;
                let AppResponse::AutomationResult { payload } = resp else {
                    return Err("AUTOMATION_CONTROL_FAILED".to_string());
                };
                Ok(settings_result(payload))
            }
            "configure" => {
                let settings = operation
                    .get("settings")
                    .cloned()
                    .ok_or_else(|| "AUTOMATION_CONTROL_FAILED".to_string())?;
                let resp = service
                    .execute(
                        &caller,
                        AppCommand::AutomationConfigure {
                            workspace_id: ws.clone(),
                            invoking_session_id: None,
                            target_session_id: Some(target_sid),
                            settings,
                        },
                    )
                    .map_err(map_automation_err)?;
                let AppResponse::AutomationResult { payload } = resp else {
                    return Err("AUTOMATION_CONTROL_FAILED".to_string());
                };
                Ok(settings_result(payload))
            }
            "cancel" => {
                let wait_id = operation
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty() && s.len() <= 512)
                    .ok_or_else(|| "AUTOMATION_CONTROL_FAILED".to_string())?;
                // Restrict cancellation to a wait belonging to this exact session.
                let listed = service
                    .query(
                        &caller,
                        AppQuery::AutomationList {
                            workspace_id: ws.clone(),
                            invoking_session_id: None,
                            target_session_id: Some(target_sid),
                        },
                    )
                    .map_err(map_automation_err)?;
                let AppResponse::AutomationResult { payload } = listed else {
                    return Err("AUTOMATION_CONTROL_FAILED".to_string());
                };
                let belongs = payload
                    .as_array()
                    .map(Vec::as_slice)
                    .or_else(|| {
                        payload
                            .get("waits")
                            .and_then(Value::as_array)
                            .map(Vec::as_slice)
                    })
                    .unwrap_or(&[])
                    .iter()
                    .any(|w| {
                        w.get("id").and_then(Value::as_str) == Some(wait_id)
                            && w.get("sessionId").and_then(Value::as_str) == Some(session_id)
                    });
                if !belongs {
                    return Err("AUTOMATION_NOT_FOUND".to_string());
                }
                service
                    .execute(
                        &caller,
                        AppCommand::AutomationCancel {
                            workspace_id: ws.clone(),
                            invoking_session_id: None,
                            item_id: wait_id.to_string(),
                        },
                    )
                    .map_err(map_automation_err)?;
                Ok(cancel_result())
            }
            _ => Err("AUTOMATION_CONTROL_FAILED".to_string()),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_app::{
        ClockPort, IdGeneratorPort, PortErrorKind, PortResult, SequentialIdGenerator, VirtualClock,
    };
    use parking_lot::Mutex;
    use serde_json::json;

    struct MockAutomationService {
        clock: Arc<VirtualClock>,
        ids: Arc<SequentialIdGenerator>,
        waits: Value,
        last_cancel: Arc<Mutex<Option<String>>>,
        deny: bool,
    }

    impl ApplicationService for MockAutomationService {
        fn pair_remote_machine_offer(&self, _: &str, _: bool) -> PortResult<Value> {
            Err(PortError::new(PortErrorKind::Unavailable, "unused"))
        }
        fn execute(&self, _: &VerifiedPrincipal, cmd: AppCommand) -> PortResult<AppResponse> {
            if self.deny {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "AUTOMATION_PERMISSION_DENIED",
                ));
            }
            match cmd {
                AppCommand::AutomationConfigure { settings, .. } => {
                    Ok(AppResponse::AutomationResult { payload: settings })
                }
                AppCommand::AutomationCancel { item_id, .. } => {
                    *self.last_cancel.lock() = Some(item_id);
                    Ok(AppResponse::AutomationResult {
                        payload: json!({ "cancelled": true }),
                    })
                }
                _ => Err(PortError::new(PortErrorKind::Unavailable, "unused")),
            }
        }
        fn query(&self, _: &VerifiedPrincipal, q: AppQuery) -> PortResult<AppResponse> {
            if self.deny {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "AUTOMATION_PERMISSION_DENIED",
                ));
            }
            match q {
                AppQuery::AutomationList { .. } => Ok(AppResponse::AutomationResult {
                    payload: self.waits.clone(),
                }),
                AppQuery::AutomationSettings { .. } => Ok(AppResponse::AutomationResult {
                    payload: json!({ "recoverCapacity": true }),
                }),
                _ => Err(PortError::new(PortErrorKind::Unavailable, "unused")),
            }
        }
        fn clock(&self) -> Arc<dyn ClockPort> {
            Arc::clone(&self.clock) as Arc<dyn ClockPort>
        }
        fn ids(&self) -> Arc<dyn IdGeneratorPort> {
            Arc::clone(&self.ids) as Arc<dyn IdGeneratorPort>
        }
    }

    #[test]
    fn remote_automation_hook_projects_paginates_scopes_cancel_and_denies_unauthorized() {
        let big_reason = "r".repeat(2_000);
        let waits: Vec<Value> = (0..15)
            .map(|i| {
                json!({
                    "id": format!("w_{i}"),
                    "sessionId": "sess_1",
                    "state": "waiting",
                    "nextCheckAt": 1000.0,
                    "reason": big_reason,
                    "program": "SECRET_PROGRAM",
                    "continuation": { "state": "queued", "reason": "ok", "turnId": "SECRET_TURN" },
                })
            })
            .collect();
        let last_cancel = Arc::new(Mutex::new(None));
        let svc: Arc<dyn ApplicationService> = Arc::new(MockAutomationService {
            clock: Arc::new(VirtualClock::new(1_800_000_000_000)),
            ids: Arc::new(SequentialIdGenerator::new(1)),
            waits: Value::Array(waits),
            last_cancel: Arc::clone(&last_cancel),
            deny: false,
        });
        let hook = build_remote_automation_control_hook(Arc::downgrade(&svc));
        let ws = WorkspaceId("ws_1".into());

        // Strict projection + byte-size pagination.
        let p1 = hook(&ws, "sess_1", "u_member", &json!({ "type": "list" })).expect("page 1");
        let w1 = p1["waits"].as_array().unwrap();
        assert!(!w1.is_empty() && w1.len() < 15);
        assert!(w1[0].get("program").is_none());
        assert!(w1[0]["continuation"].get("turnId").is_none());
        let cursor = p1["next"].as_str().expect("next cursor").to_string();
        let p2 = hook(
            &ws,
            "sess_1",
            "u_member",
            &json!({ "type": "list", "after": cursor }),
        )
        .expect("page 2");
        assert!(!p2["waits"].as_array().unwrap().is_empty());
        assert_eq!(
            hook(
                &ws,
                "sess_1",
                "u_member",
                &json!({ "type": "list", "after": "missing" }),
            )
            .unwrap_err(),
            "AUTOMATION_CURSOR_INVALID"
        );

        // Cross-session cancel refused.
        assert_eq!(
            hook(
                &ws,
                "sess_1",
                "u_member",
                &json!({ "type": "cancel", "id": "w_other_session" }),
            )
            .unwrap_err(),
            "AUTOMATION_NOT_FOUND"
        );
        assert!(last_cancel.lock().is_none());

        // Same-session cancel succeeds.
        assert_eq!(
            hook(
                &ws,
                "sess_1",
                "u_member",
                &json!({ "type": "cancel", "id": "w_0" }),
            )
            .unwrap(),
            json!({ "type": "cancel" })
        );
        assert_eq!(last_cancel.lock().as_deref(), Some("w_0"));

        // Settings and configure.
        assert_eq!(
            hook(&ws, "sess_1", "u_member", &json!({ "type": "settings" })).unwrap(),
            json!({ "type": "settings", "settings": { "recoverCapacity": true } })
        );
        assert_eq!(
            hook(
                &ws,
                "sess_1",
                "u_member",
                &json!({ "type": "configure", "settings": { "archiveAfterMerge": true } }),
            )
            .unwrap(),
            json!({ "type": "settings", "settings": { "archiveAfterMerge": true } })
        );

        // Denied caller returns AUTOMATION_PERMISSION_DENIED.
        let denied_svc: Arc<dyn ApplicationService> = Arc::new(MockAutomationService {
            clock: Arc::new(VirtualClock::new(1_800_000_000_000)),
            ids: Arc::new(SequentialIdGenerator::new(1)),
            waits: json!([]),
            last_cancel: Arc::new(Mutex::new(None)),
            deny: true,
        });
        let denied_hook = build_remote_automation_control_hook(Arc::downgrade(&denied_svc));
        assert_eq!(
            denied_hook(&ws, "sess_1", "u_bad", &json!({ "type": "list" })).unwrap_err(),
            "AUTOMATION_PERMISSION_DENIED"
        );
    }
}
