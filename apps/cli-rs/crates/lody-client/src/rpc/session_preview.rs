//! `sessionPreview` for previewControl v2 machines, which take workspace RPC
//! directly (WebView `cloud-runtime/src/runtime/preview.ts` `webRpc`). Replies are
//! normalized to the WebView `ControlResult`: `{ url, expiresAt, active }`,
//! `{ active: false }`, `{}`, or `{ error, message }`.

use lody_mobile_projection::{SessionPreviewAction, SessionPreviewParams};
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde_json::{Map, Value, json};

use super::roost_access::{check_workspace_e2ee_read_pregate, pregate_workspace_write};
use super::{
    best_effort_feature_rpc, decode_params, load_session_meta_fields_strict, now_epoch_ms,
    read_mode, read_session_doc_root, resolve_s1_ctx, validate_non_empty_session_id,
};
use crate::rooms::session_doc;
use crate::runtime::LodyClientRuntime;
use lody_ports::WorkspaceId;

const LOOPBACK: [&str; 4] = ["localhost", "127.0.0.1", "::1", "[::1]"];
const FALLBACK_TTL_MS: u64 = 3_600_000;

pub(super) async fn handle_session_preview(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let p: SessionPreviewParams = decode_params("sessionPreview", params)?;
    let action = p.action.unwrap_or(SessionPreviewAction::Status);
    let Some(ref ws_for_gate) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    if matches!(
        action,
        SessionPreviewAction::Create | SessionPreviewAction::Revoke
    ) {
        pregate_workspace_write(runtime, ws_for_gate).await?;
    } else {
        check_workspace_e2ee_read_pregate(runtime, ws_for_gate).await?;
    }
    let (ws, ns, _coord) = resolve_s1_ctx(runtime, effective_workspace).await?;
    let sid = validate_non_empty_session_id(&p.session_id)?;
    let (_tx_id, fields) = load_session_meta_fields_strict(runtime, &ws, &sid).await?;
    let machine_id = fields
        .get("machineId")
        .and_then(Value::as_str)
        .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "session_not_ready"))?;
    let target = match p.target.as_ref().and_then(loopback_target) {
        Some(target) => Some(target),
        None => read_session_doc_root(&session_doc(&ns, &sid), read_mode(runtime))
            .await
            .ok()
            .and_then(|(_, root)| doc_preview_target(&root)),
    };
    let mut payload = json!({ "sessionId": p.session_id, "requestedByUserId": p.user_id });
    let (method, path) = match action {
        SessionPreviewAction::Create => {
            // The only consent a v2 create carries is the user opening this exact
            // loopback target; without one there is nothing to approve.
            let Some(target) = target else {
                return Ok(json!({ "error": "unavailable" }));
            };
            crate::util::json_set(&mut payload, "target", target.clone())?;
            crate::util::json_set(
                &mut payload,
                "approval",
                json!({
                    "source": "browser_address",
                    "targetClass": "loopback",
                    "target": target,
                    "confirmedByUserId": p.user_id,
                    "confirmedAt": now_epoch_ms(runtime),
                }),
            )?;
            if p.restart == Some(true) {
                crate::util::json_set(&mut payload, "restart", json!(true))?;
            }
            ("session/preview-create", target_path(&target))
        }
        SessionPreviewAction::Status => (
            "session/preview-status",
            target.as_ref().and_then(target_path),
        ),
        SessionPreviewAction::Revoke => {
            if p.stop_process == Some(true) {
                crate::util::json_set(&mut payload, "stopProcess", json!(true))?;
            }
            ("session/preview-revoke", None)
        }
    };
    let reply = best_effort_feature_rpc(runtime, &ws, machine_id, method, payload).await?;
    Ok(normalize_reply(
        action,
        &reply,
        path.as_deref(),
        now_epoch_ms(runtime),
    ))
}

/// The WebView `previewTarget`: a reported candidate, else the live connection's target.
fn doc_preview_target(root: &Value) -> Option<Value> {
    let preview = root.get("preview")?;
    let status = |key: &str| {
        preview
            .pointer(&format!("/{key}/status"))
            .and_then(Value::as_str)
    };
    if status("candidate").is_some_and(|s| matches!(s, "reported" | "validating" | "available")) {
        return preview
            .pointer("/candidate/target")
            .and_then(loopback_target);
    }
    if status("connection").is_some_and(|s| matches!(s, "creating" | "active")) {
        return preview
            .pointer("/connection/target")
            .and_then(loopback_target);
    }
    None
}

fn loopback_target(v: &Value) -> Option<Value> {
    let protocol = v
        .get("protocol")?
        .as_str()
        .filter(|p| matches!(*p, "http" | "https"))?;
    let host = v.get("host")?.as_str()?;
    if !LOOPBACK.contains(&host.trim().to_ascii_lowercase().as_str()) {
        return None;
    }
    let port = v
        .get("port")?
        .as_u64()
        .filter(|p| (1..=65_535).contains(p))?;
    let mut out = json!({ "protocol": protocol, "host": host, "port": port });
    match v.get("path") {
        None | Some(Value::Null) => {}
        Some(Value::String(path)) if path.starts_with('/') => {
            out.as_object_mut()?.insert("path".to_owned(), json!(path));
        }
        Some(_) => return None,
    }
    Some(out)
}

fn target_path(target: &Value) -> Option<String> {
    target
        .get("path")
        .and_then(Value::as_str)
        .map(str::to_owned)
}

fn normalize_reply(
    action: SessionPreviewAction,
    reply: &Value,
    path: Option<&str>,
    now_ms: u64,
) -> Value {
    if reply.get("success").and_then(Value::as_bool) != Some(true) {
        let mut out = Map::new();
        let error = reply
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("failed");
        out.insert("error".into(), json!(error));
        if let Some(message) = reply.get("message").and_then(Value::as_str) {
            out.insert("message".into(), json!(message));
        }
        return Value::Object(out);
    }
    let conn = reply.get("connection");
    let public_url = conn.and_then(|c| c.get("publicUrl"));
    match action {
        SessionPreviewAction::Revoke => json!({}),
        SessionPreviewAction::Create => match viewer_url(public_url, path.unwrap_or("/")) {
            Some(url) => {
                json!({ "url": url, "expiresAt": expires_at(reply, now_ms), "active": true })
            }
            None => json!({ "error": "failed" }),
        },
        SessionPreviewAction::Status => {
            let active =
                conn.and_then(|c| c.get("status")).and_then(Value::as_str) == Some("active");
            let fallback = conn
                .and_then(|c| c.pointer("/target/path"))
                .and_then(Value::as_str)
                .filter(|p| p.starts_with('/'))
                .unwrap_or("/");
            match viewer_url(public_url, path.unwrap_or(fallback)).filter(|_| active) {
                Some(url) => {
                    json!({ "url": url, "expiresAt": expires_at(reply, now_ms), "active": true })
                }
                None => json!({ "active": false }),
            }
        }
    }
}

fn expires_at(reply: &Value, now_ms: u64) -> u64 {
    let positive = |v: Option<&Value>| v.and_then(Value::as_u64).filter(|n| *n > 0);
    positive(reply.get("expiresAt")).unwrap_or_else(|| {
        positive(reply.pointer("/connection/updatedAt")).unwrap_or(now_ms) + FALLBACK_TTL_MS
    })
}

/// Only an `https` Cloudflare quick-tunnel origin is opened; the path stays on it.
fn viewer_url(public_url: Option<&Value>, path: &str) -> Option<String> {
    let gw = url::Url::parse(public_url?.as_str()?).ok()?;
    let host = gw.host_str()?;
    let label_ok = |l: &str| {
        !l.is_empty()
            && !l.starts_with('-')
            && !l.ends_with('-')
            && !l.contains("--")
            && l.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    if gw.scheme() != "https"
        || !gw.username().is_empty()
        || gw.password().is_some()
        || gw.port().is_some()
        || !host
            .strip_suffix(".trycloudflare.com")
            .is_some_and(label_ok)
        || gw
            .query_pairs()
            .any(|(k, v)| k == "__lody_preview_token" && v.is_empty())
    {
        return None;
    }
    let mut out = gw.join(path).ok()?;
    if out.origin() != gw.origin() {
        return None;
    }
    let mut pairs: Vec<(String, String)> = out.query_pairs().into_owned().collect();
    for (k, v) in gw.query_pairs().into_owned() {
        pairs.retain(|(existing, _)| *existing != k);
        pairs.push((k, v));
    }
    out.set_query(None);
    if !pairs.is_empty() {
        out.query_pairs_mut().extend_pairs(pairs);
    }
    Some(out.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn viewer_url_only_opens_the_tunnel_origin() {
        let tunnel = json!("https://quiet-river.trycloudflare.com/?__lody_preview_token=t");
        assert_eq!(
            viewer_url(Some(&tunnel), "/app?x=1").as_deref(),
            Some("https://quiet-river.trycloudflare.com/app?x=1&__lody_preview_token=t")
        );
        assert_eq!(viewer_url(Some(&tunnel), "//evil.example/"), None);
        for bad in [
            "http://quiet-river.trycloudflare.com/",
            "https://evil.example/",
            "https://a.trycloudflare.com:8443/",
            "https://u:p@a.trycloudflare.com/",
            "https://a.trycloudflare.com/?__lody_preview_token=",
        ] {
            assert_eq!(viewer_url(Some(&json!(bad)), "/"), None, "{bad}");
        }
    }
}
