use crate::ipc::{ServerState, check_token};
use axum::Json;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use lody_app::{
    AppCommand, AppResponse, SessionId, SessionInboxDeliverMetadata, SessionInboxDeliverOutcome,
    SessionInboxDeliverRequest, UserId, VerifiedPrincipal,
};
use serde_json::Value;
use std::sync::Arc;

fn inbox_retry(status: StatusCode, reason: &'static str) -> Response {
    (
        status,
        Json(SessionInboxDeliverOutcome::Retry {
            reason: reason.to_string(),
        }),
    )
        .into_response()
}

fn is_valid_source_slug(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
}

fn parse_optional_trimmed_string(
    obj: &serde_json::Map<String, Value>,
    key: &str,
    max_len: usize,
) -> Result<Option<String>, ()> {
    match obj.get(key) {
        None => Ok(None),
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed.len() > max_len {
                return Err(());
            }
            Ok(Some(trimmed.to_string()))
        }
        Some(_) => Err(()),
    }
}

fn parse_request(value: &Value) -> Result<SessionInboxDeliverRequest, ()> {
    let obj = value.as_object().ok_or(())?;
    for key in obj.keys() {
        if !matches!(
            key.as_str(),
            "source" | "sessionId" | "message" | "dedupeKey" | "metadata"
        ) {
            return Err(());
        }
    }

    let source = obj
        .get("source")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| is_valid_source_slug(s))
        .ok_or(())?
        .to_string();

    let session_id = obj
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 256)
        .ok_or(())?
        .to_string();

    let message = obj
        .get("message")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && !s.trim().is_empty())
        .ok_or(())?
        .to_string();

    let dedupe_key = parse_optional_trimmed_string(obj, "dedupeKey", 256)?;

    let metadata = match obj.get("metadata") {
        None => None,
        Some(Value::Object(meta_obj)) => {
            for key in meta_obj.keys() {
                if !matches!(key.as_str(), "label" | "artifact" | "eventType") {
                    return Err(());
                }
            }
            Some(SessionInboxDeliverMetadata {
                label: parse_optional_trimmed_string(meta_obj, "label", 256)?,
                artifact: parse_optional_trimmed_string(meta_obj, "artifact", 256)?,
                event_type: parse_optional_trimmed_string(meta_obj, "eventType", 256)?,
            })
        }
        Some(_) => return Err(()),
    };

    Ok(SessionInboxDeliverRequest {
        source,
        session_id: SessionId(session_id),
        message,
        dedupe_key,
        metadata,
    })
}

pub(crate) async fn handle_session_inbox_deliver(
    State(st): State<Arc<ServerState>>,
    headers: HeaderMap,
    body: Bytes,
) -> impl IntoResponse {
    if let Err(err) = check_token(&headers, &st.token) {
        return err.into_response();
    }
    let Ok(raw) = serde_json::from_slice::<Value>(&body) else {
        return inbox_retry(StatusCode::BAD_REQUEST, "invalid_json");
    };
    let Ok(req) = parse_request(&raw) else {
        return inbox_retry(StatusCode::BAD_REQUEST, "invalid_request");
    };

    let caller = VerifiedPrincipal::LocalHost {
        caller_pid: None,
        account_id: Some(UserId(st.current_local_user_id())),
    };
    let service = Arc::clone(&st.service);
    let res = tokio::task::spawn_blocking(move || {
        service.execute(&caller, AppCommand::DeliverSessionInbox { req })
    })
    .await;

    match res {
        Ok(Ok(AppResponse::SessionInboxDelivered(outcome))) => {
            (StatusCode::OK, Json(outcome)).into_response()
        }
        Ok(Ok(_)) | Ok(Err(_)) | Err(_) => inbox_retry(
            StatusCode::INTERNAL_SERVER_ERROR,
            "session_inbox_deliver_failed",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::parse_request;
    use serde_json::json;

    #[test]
    fn accepts_valid_minimal_and_full_requests() {
        let minimal = parse_request(&json!({
            "source": "external",
            "sessionId": "sess-1",
            "message": "hello"
        }))
        .expect("minimal valid");
        assert_eq!(minimal.source, "external");
        assert_eq!(minimal.session_id.0, "sess-1");
        assert_eq!(minimal.message, "hello");
        assert!(minimal.dedupe_key.is_none());
        assert!(minimal.metadata.is_none());

        let full = parse_request(&json!({
            "source": "ryugi_host-1",
            "sessionId": "  sess-2  ",
            "message": "  keep whitespace  ",
            "dedupeKey": "evt-42",
            "metadata": {
                "label": "Ryugi",
                "artifact": "board-1",
                "eventType": "comment"
            }
        }))
        .expect("full valid");
        assert_eq!(full.session_id.0, "sess-2");
        assert_eq!(full.message, "  keep whitespace  ");
        assert_eq!(full.dedupe_key.as_deref(), Some("evt-42"));
        assert_eq!(full.metadata.unwrap().label.as_deref(), Some("Ryugi"));
    }

    #[test]
    fn rejects_invalid_fields_and_unknown_keys() {
        for bad in [
            json!({"source": "BadUpper", "sessionId": "s", "message": "hi"}),
            json!({"source": "external", "sessionId": "s", "message": "   "}),
            json!({"source": "external", "sessionId": "s", "message": "hi", "extra": true}),
            json!({"source": "external", "sessionId": "s", "message": "hi", "metadata": {"unknown": "x"}}),
        ] {
            assert!(parse_request(&bad).is_err(), "expected err for {bad}");
        }
    }
}
