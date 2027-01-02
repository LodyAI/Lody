use super::{McpDispatcher, McpRequestContext, mcp_tool_result};
use lody_app::{PortError, PortErrorKind, VerifiedPrincipal};
use serde_json::{Map, Value, json};
use std::sync::Arc;

pub(crate) const SIMULATOR_PREVIEW_TOOL_NAME: &str = "lody_simulator_preview";

const IOS_PANEL: &str = "iOS Simulator";
const ANDROID_PANEL: &str = "Android Emulator";
const IOS_UNAVAILABLE_ERR: &str = "Unable to control iOS Simulator. Check the current session’s Mac, active turn, Xcode and Lody version, then retry.";
const ANDROID_UNAVAILABLE_ERR: &str = "Unable to control Android Emulator. Check the current session’s machine, active turn, Android SDK and Lody version, then retry.";

pub(crate) fn host_supported_platforms() -> &'static [&'static str] {
    if cfg!(target_os = "macos") {
        &["ios", "android"]
    } else {
        &["android"]
    }
}

pub(crate) fn simulator_preview_tool_definition() -> Value {
    simulator_preview_tool_definition_for_platforms(host_supported_platforms())
}

fn simulator_preview_tool_definition_for_platforms(platforms: &[&str]) -> Value {
    let has_ios = platforms.contains(&"ios");
    let devices = if has_ios {
        "iOS Simulator or Android Emulator"
    } else {
        "Android Emulator"
    };
    let platform_target = if has_ios { "iOS or Android" } else { "Android" };
    let platform_note = if has_ios {
        "platform=ios selects a device by udid and needs this macOS machine’s Xcode; platform=android selects an AVD by id."
    } else {
        "platform=android selects an AVD by id. iOS Simulators are unavailable because this machine is not macOS."
    };
    let description = format!(
        "Preview a native {platform_target} app in an {devices} inside Lody’s dedicated simulator panel. Use this tool when developing, debugging, or demonstrating a native app and the user needs to see or interact with the simulator. Supports listing simulators, starting a preview, checking status, and stopping a preview on the current session’s machine. Listing does not boot a device. Starting boots the selected simulator if needed; preparation is asynchronous and the stream connects when the user opens the matching simulator panel. Each simulator can be controlled by only one session; occupied devices cannot be taken over. Stopping the preview leaves the simulator running. This tool does not build or install apps. For web pages or web apps, use lody_report_preview_candidate.\n\n{platform_note}"
    );

    json!({
        "name": SIMULATOR_PREVIEW_TOOL_NAME,
        "title": "Simulator Preview",
        "description": description,
        "inputSchema": {
            "type": "object",
            "properties": {
                "platform": {
                    "type": "string",
                    "enum": platforms
                },
                "action": {
                    "type": "string",
                    "enum": ["list", "start", "status", "stop"]
                },
                "udid": {
                    "type": "string",
                    "format": "uuid",
                    "description": "iOS start: a UDID returned by list."
                },
                "id": {
                    "type": "string",
                    "pattern": "^[a-zA-Z0-9_.-]{1,200}$",
                    "description": "Android start: an AVD name returned by list."
                },
                "operationId": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 200,
                    "description": "Required for stop; optional for status. Returned by start or status."
                }
            },
            "required": ["platform", "action"],
            "additionalProperties": false
        }
    })
}

fn is_valid_uuid(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, &b) in bytes.iter().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn is_valid_android_avd_name(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 200
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

fn is_valid_operation_id(raw: &str) -> bool {
    let len = raw.encode_utf16().count();
    (1..=200).contains(&len)
}

fn panel_for_platform(platform: &str) -> &'static str {
    if platform == "ios" {
        IOS_PANEL
    } else {
        ANDROID_PANEL
    }
}

fn unavailable_error_for_platform(platform: &str) -> &'static str {
    if platform == "ios" {
        IOS_UNAVAILABLE_ERR
    } else {
        ANDROID_UNAVAILABLE_ERR
    }
}

fn preview_note(platform: &str) -> String {
    let panel = panel_for_platform(platform);
    format!(
        "Open the {panel} panel in this session to view the device, or use Refresh in its device picker if it is already open. Start is asynchronous; use status to check progress. Stop requires the exact operationId and never shuts down the device."
    )
}

pub(crate) fn parse_simulator_preview_args(
    args: &Value,
    supported_platforms: &[&str],
) -> Result<(&'static str, Value), String> {
    let Some(obj) = args.as_object() else {
        return Err("Invalid arguments: expected JSON object".to_string());
    };
    for key in obj.keys() {
        if !matches!(
            key.as_str(),
            "platform" | "action" | "udid" | "id" | "operationId"
        ) {
            return Err(format!("Unrecognized key(s) in object: '{key}'"));
        }
    }

    let raw_platform = obj
        .get("platform")
        .and_then(Value::as_str)
        .ok_or_else(|| "platform is required".to_string())?;
    let platform: &'static str = match raw_platform {
        "ios" => {
            if !supported_platforms.contains(&"ios") {
                return Err(
                    "iOS Simulators are unavailable because this machine is not macOS.".to_string(),
                );
            }
            "ios"
        }
        "android" => {
            if !supported_platforms.contains(&"android") {
                return Err("Android Emulators are unavailable on this host.".to_string());
            }
            "android"
        }
        other => {
            return Err(format!(
                "Invalid platform '{other}': expected one of {}",
                supported_platforms.join(", ")
            ));
        }
    };

    let action = obj
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| "action is required".to_string())?;
    if !matches!(action, "list" | "start" | "status" | "stop") {
        return Err(format!(
            "Invalid action '{action}': expected one of list, start, status, stop"
        ));
    }

    let mut cmd = Map::new();
    cmd.insert("action".into(), action.into());

    match action {
        "list" => {
            if obj.contains_key("udid") || obj.contains_key("id") || obj.contains_key("operationId")
            {
                return Err("list does not accept udid, id, or operationId".to_string());
            }
        }
        "start" => {
            if obj.contains_key("operationId") {
                return Err("start does not accept operationId".to_string());
            }
            if platform == "ios" {
                if obj.contains_key("id") {
                    return Err("iOS start does not accept id; pass udid instead".to_string());
                }
                let udid = obj
                    .get("udid")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "udid is required for iOS start".to_string())?;
                if !is_valid_uuid(udid) {
                    return Err("udid must be a valid UUID".to_string());
                }
                cmd.insert("udid".into(), udid.into());
            } else {
                if obj.contains_key("udid") {
                    return Err("Android start does not accept udid; pass id instead".to_string());
                }
                let avd_id = obj
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "id is required for Android start".to_string())?;
                if !is_valid_android_avd_name(avd_id) {
                    return Err(
                        "id must be 1-200 characters matching ^[a-zA-Z0-9_.-]+$".to_string()
                    );
                }
                cmd.insert("id".into(), avd_id.into());
            }
        }
        "status" => {
            if obj.contains_key("udid") || obj.contains_key("id") {
                return Err("status does not accept udid or id".to_string());
            }
            if let Some(op_val) = obj.get("operationId") {
                let Some(op_id) = op_val.as_str() else {
                    return Err("operationId must be a string".to_string());
                };
                if !is_valid_operation_id(op_id) {
                    return Err("operationId must be 1-200 characters".to_string());
                }
                cmd.insert("operationId".into(), op_id.into());
            }
        }
        "stop" => {
            if obj.contains_key("udid") || obj.contains_key("id") {
                return Err("stop does not accept udid or id".to_string());
            }
            let op_id = obj
                .get("operationId")
                .and_then(Value::as_str)
                .ok_or_else(|| "operationId is required for stop".to_string())?;
            if !is_valid_operation_id(op_id) {
                return Err("operationId must be 1-200 characters".to_string());
            }
            cmd.insert("operationId".into(), op_id.into());
        }
        other => return Err(format!("Unsupported action: {other}")),
    }

    Ok((platform, Value::Object(cmd)))
}

fn sanitize_preview_handle(platform: &str, raw_preview: Option<&Value>) -> Option<Value> {
    let obj = raw_preview?.as_object()?;
    let operation_id = obj.get("operationId")?.as_str()?;
    let phase = obj.get("phase")?.as_str()?;
    if platform == "ios" {
        let udid = obj.get("udid")?.as_str()?;
        Some(json!({
            "operationId": operation_id,
            "udid": udid,
            "phase": phase,
        }))
    } else {
        let id = obj.get("id")?.as_str()?;
        Some(json!({
            "operationId": operation_id,
            "id": id,
            "phase": phase,
        }))
    }
}

fn format_simulator_response(platform: &str, raw: &Value) -> Value {
    let success = raw.get("success").and_then(Value::as_bool).unwrap_or(false);
    let mut payload = Map::new();
    payload.insert("success".into(), Value::Bool(success));
    if let Some(devices) = raw.get("devices")
        && !devices.is_null()
    {
        payload.insert("devices".into(), devices.clone());
    }
    if let Some(preview) = sanitize_preview_handle(platform, raw.get("preview")) {
        payload.insert("preview".into(), preview);
    }
    if let Some(err) = raw.get("error")
        && !err.is_null()
    {
        payload.insert("error".into(), err.clone());
    }
    payload.insert("note".into(), Value::String(preview_note(platform)));
    mcp_tool_result(&Value::Object(payload), !success)
}

pub(crate) async fn handle_mcp_lody_simulator_preview(
    st: &McpDispatcher,
    ctx: &McpRequestContext,
    principal: &VerifiedPrincipal,
    args: &Value,
) -> Value {
    let (platform, command) = match parse_simulator_preview_args(args, host_supported_platforms()) {
        Ok(parsed) => parsed,
        Err(msg) => {
            return mcp_tool_result(
                &json!({
                    "success": false,
                    "code": "INVALID_INPUT",
                    "error": msg,
                }),
                true,
            );
        }
    };

    let service = Arc::clone(&st.service);
    let caller = principal.clone();
    let workspace_id = ctx.workspace_id.clone();
    let session_id = ctx.session_id.clone();
    let platform_owned = platform.to_string();

    let res = tokio::task::spawn_blocking(move || {
        service.simulator_preview_control(
            &caller,
            &workspace_id,
            &session_id,
            &platform_owned,
            command,
        )
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
    .and_then(|inner| inner);

    match res {
        Ok(raw) => format_simulator_response(platform, &raw),
        Err(_err) => {
            // Never return raw transport errors or misleading success.
            mcp_tool_result(
                &json!({
                    "success": false,
                    "error": unavailable_error_for_platform(platform),
                    "note": preview_note(platform),
                }),
                true,
            )
        }
    }
}
