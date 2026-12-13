use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::{
    AcpPromptBlock, LoroPendingUserTurn, PortError, PortErrorKind, PortResult,
    ResolveLocalAttachmentRequest, ResolveLocalImageRequest, SESSION_LOCAL_IMAGE_MAX_SIZE_BYTES,
    SessionAttachmentPort, SessionId, WorkspaceId,
};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;

fn require_non_empty_field<'a>(block: &'a Value, field: &str) -> PortResult<&'a str> {
    block
        .get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("local_attachment missing {field}"),
            )
        })
}

#[allow(clippy::too_many_arguments)]
fn append_local_attachment_blocks(
    attachments: &Arc<dyn SessionAttachmentPort>,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    block: &Value,
    workspace_encrypted: bool,
    machine_owner_user_id: Option<&str>,
    turn_user_id: Option<&str>,
    out: &mut Vec<AcpPromptBlock>,
) -> PortResult<()> {
    let owner = machine_owner_user_id
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if workspace_encrypted || owner.is_none() || turn_user_id.map(str::trim) != owner {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "Local attachment paths require the machine owner",
        ));
    }

    let machine_id = require_non_empty_field(block, "machineId")?.trim();
    let raw_path = require_non_empty_field(block, "path")?;
    let attachment_kind = require_non_empty_field(block, "kind")?.trim();
    let file_name = require_non_empty_field(block, "fileName")?.trim();
    let mime_type = require_non_empty_field(block, "mimeType")?.trim();
    if let Some(size_val) = block.get("sizeBytes")
        && size_val.as_u64().is_none()
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "local_attachment has invalid sizeBytes",
        ));
    }

    let resolved = attachments.resolve_local_attachment(&ResolveLocalAttachmentRequest {
        workspace_id: workspace_id.clone(),
        session_id: session_id.clone(),
        machine_id: machine_id.to_string(),
        path: PathBuf::from(raw_path),
        kind: attachment_kind.to_string(),
        file_name: file_name.to_string(),
        mime_type: mime_type.to_string(),
    })?;

    let link_size = if attachment_kind == "image" {
        let bytes = std::fs::read(&resolved.path).map_err(|e| {
            let kind = match e.kind() {
                std::io::ErrorKind::NotFound => PortErrorKind::NotFound,
                std::io::ErrorKind::PermissionDenied => PortErrorKind::Forbidden,
                _ => PortErrorKind::Unavailable,
            };
            PortError::new(kind, format!("cannot read local image attachment: {e}"))
        })?;
        let actual_size = bytes.len() as u64;
        if actual_size == 0 || actual_size > SESSION_LOCAL_IMAGE_MAX_SIZE_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Local image exceeds image input limit",
            ));
        }
        out.push(AcpPromptBlock::Image {
            data: STANDARD.encode(&bytes),
            mime_type: mime_type.to_string(),
        });
        actual_size
    } else {
        resolved.size_bytes
    };

    let uri: String = url::Url::from_file_path(&resolved.path)
        .map_err(|()| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "local attachment path cannot be encoded as file:// URI",
            )
        })?
        .into();

    out.push(AcpPromptBlock::ResourceLink {
        uri,
        name: file_name.to_string(),
        mime_type: Some(mime_type.to_string()),
        size: Some(link_size),
        title: None,
        description: None,
    });
    Ok(())
}

/// Converts a pending Loro user turn into ordered ACP prompt blocks, validating
/// any `local_attachment` references against local machine/owner/path boundaries.
/// Prepend cross-agent switch replay context before the current turn prompt blocks.
pub(crate) fn prepend_agent_switch_replay_block(
    blocks: &mut Vec<AcpPromptBlock>,
    replay_prompt_text: Option<&str>,
) {
    let Some(replay_text) = replay_prompt_text.map(str::trim).filter(|s| !s.is_empty()) else {
        return;
    };
    let has_current_content = blocks.iter().any(|block| match block {
        AcpPromptBlock::Text { text } => !text.is_empty(),
        AcpPromptBlock::Image { .. } | AcpPromptBlock::ResourceLink { .. } => true,
    });
    if has_current_content {
        blocks.insert(
            0,
            AcpPromptBlock::Text {
                text: format!("{replay_text}\n\n=== Current Request ==="),
            },
        );
    } else {
        blocks.clear();
        blocks.push(AcpPromptBlock::Text {
            text: replay_text.to_string(),
        });
    }
}

pub(crate) async fn build_loro_prompt_blocks(
    attachments: &Arc<dyn SessionAttachmentPort>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    turn: &LoroPendingUserTurn,
    workspace_encrypted: bool,
    machine_owner_user_id: Option<&str>,
) -> PortResult<Vec<AcpPromptBlock>> {
    if turn.input_blocks.is_empty() {
        return Ok(vec![AcpPromptBlock::Text {
            text: turn.prompt.clone(),
        }]);
    }
    let attachments = Arc::clone(attachments);
    let ws = workspace_id.clone();
    let sid = SessionId(session_id.to_string());
    let raw_blocks = turn.input_blocks.clone();
    let fallback_text = turn.prompt.clone();
    let turn_user_id = turn.user_id.clone();
    let machine_owner = machine_owner_user_id.map(ToOwned::to_owned);

    tokio::task::spawn_blocking(move || -> PortResult<Vec<AcpPromptBlock>> {
        // The default ACP prompt puts local attachments before other images
        // and combines the authored text into one trailing block.
        let mut out = Vec::new();
        let mut images = Vec::new();
        let mut text_parts = Vec::new();
        for block in raw_blocks {
            let kind = block.get("type").and_then(Value::as_str).unwrap_or("");
            match kind {
                "text" => {
                    if let Some(text) = block.get("text").and_then(Value::as_str)
                        && !text.trim().is_empty()
                    {
                        text_parts.push(text.trim().to_owned());
                    }
                }
                "image" => {
                    let mime_type = block
                        .get("mimeType")
                        .and_then(Value::as_str)
                        .unwrap_or("image/png")
                        .to_string();
                    if let Some(inline_data) = block
                        .get("data")
                        .or_else(|| block.get("base64"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                    {
                        images.push(AcpPromptBlock::Image {
                            data: inline_data.to_string(),
                            mime_type,
                        });
                        continue;
                    }
                    let image_id = block
                        .get("imageId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let local_image_id = block
                        .get("localImageId")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    let storage_session_id = block
                        .get("storageSessionId")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    let machine_id = block
                        .get("machineId")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    if !image_id.is_empty() || local_image_id.is_some() {
                        let req = ResolveLocalImageRequest {
                            workspace_id: ws.clone(),
                            session_id: sid.clone(),
                            image_id,
                            local_image_id,
                            storage_session_id,
                            machine_id,
                        };
                        if let Ok(path) = attachments.resolve_local_image(&req)
                            && let Ok(bytes) = std::fs::read(&path)
                            && !bytes.is_empty()
                        {
                            images.push(AcpPromptBlock::Image {
                                data: STANDARD.encode(&bytes),
                                mime_type,
                            });
                        }
                    }
                }
                "local_attachment" => {
                    append_local_attachment_blocks(
                        &attachments,
                        &ws,
                        &sid,
                        &block,
                        workspace_encrypted,
                        machine_owner.as_deref(),
                        turn_user_id.as_deref(),
                        &mut out,
                    )?;
                }
                _ => {}
            }
        }
        out.extend(images);
        if !text_parts.is_empty() {
            out.push(AcpPromptBlock::Text {
                text: text_parts.join("\n\n"),
            });
        }
        if out.is_empty() {
            out.push(AcpPromptBlock::Text {
                text: fallback_text,
            });
        }
        Ok(out)
    })
    .await
    .map_err(|e| {
        PortError::new(
            PortErrorKind::Internal,
            format!("prompt build join error: {e}"),
        )
    })?
}

#[cfg(test)]
mod tests {
    use super::build_loro_prompt_blocks;
    use crate::attachments::LocalSessionAttachmentStore;
    use crate::{SystemClock, SystemIdGenerator};
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use lody_ports::{
        AcpPromptBlock, LocalImageSource, LoroPendingUserTurn, PortErrorKind,
        PrepareAttachmentRequest, PrepareLocalImageRequest, SESSION_LOCAL_IMAGE_MAX_SIZE_BYTES,
        SessionAttachmentPort, SessionId, WorkspaceId,
    };
    use serde_json::json;
    use std::collections::BTreeMap;
    use std::fs;
    use std::sync::Arc;

    fn make_store(dir: &std::path::Path, machine_id: &str) -> Arc<dyn SessionAttachmentPort> {
        Arc::new(LocalSessionAttachmentStore::new(
            machine_id.to_string(),
            dir.to_path_buf(),
            Arc::new(SystemClock::new()),
            Arc::new(SystemIdGenerator::new()),
        ))
    }

    fn make_turn(
        user_id: Option<&str>,
        prompt: &str,
        input_blocks: Vec<serde_json::Value>,
    ) -> LoroPendingUserTurn {
        LoroPendingUserTurn {
            turn_id: "t-1".to_string(),
            user_id: user_id.map(ToOwned::to_owned),
            prompt: prompt.to_string(),
            input_blocks,
            mcp_server_ids: Vec::new(),
            agent_config_id: None,
            cli_type: None,
            agent_type: None,
            mode_id: None,
            model_id: None,
            config_option_values: BTreeMap::new(),
            status: "pending".to_string(),
        }
    }

    #[tokio::test]
    async fn prepared_attachment_precedes_text_and_links_the_staged_bytes() {
        let tmp = tempfile::tempdir().unwrap();
        let store = make_store(&tmp.path().join("data"), "m-1");
        let ws = WorkspaceId("ws-1".to_string());
        let sid = "s-1";

        let src = tmp.path().join("notes #1 文.txt");
        let content = b"hello attachment\n";
        fs::write(&src, content).unwrap();

        let prepared = store
            .prepare_attachment(&PrepareAttachmentRequest {
                workspace_id: ws.clone(),
                session_id: SessionId(sid.to_string()),
                path: src.clone(),
                kind: "file".to_string(),
                file_name: "notes #1 文.txt".to_string(),
                mime_type: "text/plain".to_string(),
            })
            .expect("prepare attachment");
        // Prepared blob stays independent of original staging file.
        fs::remove_file(&src).unwrap();

        let att_val = serde_json::to_value(&prepared).unwrap();
        let turn = make_turn(
            Some("u-owner"),
            "check attachment",
            vec![
                json!({ "type": "text", "text": "check attachment" }),
                att_val,
            ],
        );

        let unknown = build_loro_prompt_blocks(&store, &ws, sid, &turn, false, None)
            .await
            .expect_err("the session creator alone cannot authorize a local path");
        assert_eq!(unknown.kind, PortErrorKind::Forbidden);
        let blocks = build_loro_prompt_blocks(&store, &ws, sid, &turn, false, Some("u-owner"))
            .await
            .expect("build prompt blocks");

        assert_eq!(blocks.len(), 2);
        assert_eq!(
            blocks[1],
            AcpPromptBlock::Text {
                text: "check attachment".to_string(),
            }
        );
        match &blocks[0] {
            AcpPromptBlock::ResourceLink {
                uri,
                name,
                mime_type,
                size,
                title,
                description,
            } => {
                let parsed = url::Url::parse(uri).expect("valid file:// URI");
                assert_eq!(parsed.scheme(), "file");
                assert_eq!(
                    parsed.to_file_path().unwrap(),
                    fs::canonicalize(&prepared.path).unwrap()
                );
                assert_eq!(fs::read(parsed.to_file_path().unwrap()).unwrap(), content);
                assert_eq!(name, "notes #1 文.txt");
                assert_eq!(mime_type.as_deref(), Some("text/plain"));
                assert_eq!(*size, Some(content.len() as u64));
                assert!(title.is_none());
                assert!(description.is_none());
            }
            other => panic!("expected ResourceLink, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn image_local_attachment_and_direct_symlink_resolution_preserve_order_and_live_bytes() {
        let tmp = tempfile::tempdir().unwrap();
        let store = make_store(&tmp.path().join("data"), "m-1");
        let ws = WorkspaceId("ws-1".to_string());
        let sid = "s-img";

        let target_a = tmp.path().join("a #img.png");
        let target_b = tmp.path().join("b #img.png");
        fs::write(&target_a, b"old-png").unwrap();
        fs::write(&target_b, b"updated-symlink-png").unwrap();

        #[cfg(unix)]
        let link_path = {
            let p = tmp.path().join("link #1.png");
            std::os::unix::fs::symlink(&target_a, &p).unwrap();
            // Repoint symlink to target_b to prove resolution happens at prompt-use time.
            fs::remove_file(&p).unwrap();
            std::os::unix::fs::symlink(&target_b, &p).unwrap();
            p
        };
        #[cfg(not(unix))]
        let link_path = target_b.clone();

        let prepared_img = store
            .prepare_local_image(&PrepareLocalImageRequest {
                workspace_id: ws.clone(),
                session_id: SessionId(sid.to_string()),
                image_id: "img-1".to_string(),
                source: LocalImageSource::Base64 {
                    base64: STANDARD.encode(b"existing-img"),
                },
                file_name: "existing.png".to_string(),
                mime_type: "image/png".to_string(),
            })
            .expect("prepare local image");

        let turn = make_turn(
            Some("u-owner"),
            "fallback",
            vec![
                json!({ "type": "text", "text": " First " }),
                json!({
                    "type": "image",
                    "imageId": prepared_img.image_id,
                    "localImageId": prepared_img.local_image_id,
                    "machineId": prepared_img.machine_id,
                    "mimeType": "image/png"
                }),
                json!({
                    "type": "local_attachment",
                    "machineId": "m-1",
                    "path": link_path,
                    "kind": "image",
                    "fileName": "shot #1.png",
                    "mimeType": "image/png",
                    "sizeBytes": 7
                }),
                json!({ "type": "text", "text": "compare both" }),
            ],
        );

        let blocks = build_loro_prompt_blocks(&store, &ws, sid, &turn, false, Some("u-owner"))
            .await
            .expect("build image+link+text blocks");

        assert_eq!(blocks.len(), 4);
        assert_eq!(
            blocks[0],
            AcpPromptBlock::Image {
                data: STANDARD.encode(b"updated-symlink-png"),
                mime_type: "image/png".to_string(),
            }
        );
        match &blocks[1] {
            AcpPromptBlock::ResourceLink {
                uri,
                name,
                mime_type,
                size,
                ..
            } => {
                let parsed = url::Url::parse(uri).unwrap();
                assert_eq!(
                    parsed.to_file_path().unwrap(),
                    fs::canonicalize(&target_b).unwrap()
                );
                assert_eq!(name, "shot #1.png");
                assert_eq!(mime_type.as_deref(), Some("image/png"));
                assert_eq!(*size, Some(b"updated-symlink-png".len() as u64));
            }
            other => panic!("expected ResourceLink at index 1, got {other:?}"),
        }
        assert_eq!(
            blocks[2],
            AcpPromptBlock::Image {
                data: STANDARD.encode(b"existing-img"),
                mime_type: "image/png".to_string(),
            }
        );
        assert_eq!(
            blocks[3],
            AcpPromptBlock::Text {
                text: "First\n\ncompare both".to_string(),
            }
        );

        // Attachment-only turn (with empty text item) must not emit spurious empty text fallback.
        let att_only_turn = make_turn(
            Some("u-owner"),
            "",
            vec![
                json!({ "type": "text", "text": "   " }),
                json!({
                    "type": "local_attachment",
                    "machineId": "m-1",
                    "path": target_a,
                    "kind": "file",
                    "fileName": "a #img.png",
                    "mimeType": "image/png",
                    "sizeBytes": 7
                }),
            ],
        );
        let att_only_blocks =
            build_loro_prompt_blocks(&store, &ws, sid, &att_only_turn, false, Some("u-owner"))
                .await
                .expect("attachment-only succeeds");
        assert_eq!(att_only_blocks.len(), 1);
        assert!(matches!(
            att_only_blocks[0],
            AcpPromptBlock::ResourceLink { .. }
        ));

        // Empty input_blocks retains existing plain-text fallback.
        let empty_turn = make_turn(Some("u-owner"), "plain fallback", vec![]);
        let empty_blocks =
            build_loro_prompt_blocks(&store, &ws, sid, &empty_turn, false, Some("u-owner"))
                .await
                .expect("empty input_blocks fallback");
        assert_eq!(
            empty_blocks,
            vec![AcpPromptBlock::Text {
                text: "plain fallback".to_string(),
            }]
        );
    }

    #[tokio::test]
    async fn invalid_local_attachment_references_fail_explicitly_without_text_fallback() {
        let tmp = tempfile::tempdir().unwrap();
        let store = make_store(&tmp.path().join("data"), "m-1");
        let ws = WorkspaceId("ws-1".to_string());
        let sid = "s-invalid";

        let valid_file = tmp.path().join("ok.txt");
        fs::write(&valid_file, b"ok").unwrap();
        let subdir = tmp.path().join("subdir");
        fs::create_dir(&subdir).unwrap();
        let empty_img = tmp.path().join("empty.png");
        fs::write(&empty_img, b"").unwrap();
        let big_img = tmp.path().join("big.png");
        fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&big_img)
            .unwrap()
            .set_len(SESSION_LOCAL_IMAGE_MAX_SIZE_BYTES + 1)
            .unwrap();

        let cases = [
            (
                "encrypted workspace",
                true,
                Some("u-owner"),
                json!({
                    "type": "local_attachment",
                    "machineId": "m-1",
                    "path": valid_file,
                    "kind": "file",
                    "fileName": "ok.txt",
                    "mimeType": "text/plain",
                    "sizeBytes": 2
                }),
                PortErrorKind::Forbidden,
            ),
            (
                "non-owner requester",
                false,
                Some("u-other"),
                json!({
                    "type": "local_attachment",
                    "machineId": "m-1",
                    "path": valid_file,
                    "kind": "file",
                    "fileName": "ok.txt",
                    "mimeType": "text/plain",
                    "sizeBytes": 2
                }),
                PortErrorKind::Forbidden,
            ),
            (
                "missing requester userId",
                false,
                None,
                json!({
                    "type": "local_attachment",
                    "machineId": "m-1",
                    "path": valid_file,
                    "kind": "file",
                    "fileName": "ok.txt",
                    "mimeType": "text/plain",
                    "sizeBytes": 2
                }),
                PortErrorKind::Forbidden,
            ),
            (
                "wrong machineId",
                false,
                Some("u-owner"),
                json!({
                    "type": "local_attachment",
                    "machineId": "m-other",
                    "path": valid_file,
                    "kind": "file",
                    "fileName": "ok.txt",
                    "mimeType": "text/plain",
                    "sizeBytes": 2
                }),
                PortErrorKind::Forbidden,
            ),
            (
                "relative path",
                false,
                Some("u-owner"),
                json!({
                    "type": "local_attachment",
                    "machineId": "m-1",
                    "path": "relative/ok.txt",
                    "kind": "file",
                    "fileName": "ok.txt",
                    "mimeType": "text/plain",
                    "sizeBytes": 2
                }),
                PortErrorKind::InvalidInput,
            ),
            (
                "missing target file",
                false,
                Some("u-owner"),
                json!({
                    "type": "local_attachment",
                    "machineId": "m-1",
                    "path": tmp.path().join("does-not-exist.txt"),
                    "kind": "file",
                    "fileName": "does-not-exist.txt",
                    "mimeType": "text/plain",
                    "sizeBytes": 2
                }),
                PortErrorKind::NotFound,
            ),
            (
                "directory instead of regular file",
                false,
                Some("u-owner"),
                json!({
                    "type": "local_attachment",
                    "machineId": "m-1",
                    "path": subdir,
                    "kind": "file",
                    "fileName": "subdir",
                    "mimeType": "application/octet-stream",
                    "sizeBytes": 0
                }),
                PortErrorKind::InvalidInput,
            ),
            (
                "unsupported kind",
                false,
                Some("u-owner"),
                json!({
                    "type": "local_attachment",
                    "machineId": "m-1",
                    "path": valid_file,
                    "kind": "audio",
                    "fileName": "ok.txt",
                    "mimeType": "audio/mpeg",
                    "sizeBytes": 2
                }),
                PortErrorKind::InvalidInput,
            ),
            (
                "empty image",
                false,
                Some("u-owner"),
                json!({
                    "type": "local_attachment",
                    "machineId": "m-1",
                    "path": empty_img,
                    "kind": "image",
                    "fileName": "empty.png",
                    "mimeType": "image/png",
                    "sizeBytes": 0
                }),
                PortErrorKind::InvalidInput,
            ),
            (
                "oversized image",
                false,
                Some("u-owner"),
                json!({
                    "type": "local_attachment",
                    "machineId": "m-1",
                    "path": big_img,
                    "kind": "image",
                    "fileName": "big.png",
                    "mimeType": "image/png",
                    "sizeBytes": SESSION_LOCAL_IMAGE_MAX_SIZE_BYTES + 1
                }),
                PortErrorKind::InvalidInput,
            ),
        ];

        for (label, encrypted, requester, att_block, expected_kind) in cases {
            let turn = make_turn(
                requester,
                "must not fall back to text only",
                vec![
                    json!({ "type": "text", "text": "must not fall back to text only" }),
                    att_block,
                ],
            );
            let err = build_loro_prompt_blocks(&store, &ws, sid, &turn, encrypted, Some("u-owner"))
                .await
                .expect_err(&format!("{label} must fail"));
            assert_eq!(
                err.kind, expected_kind,
                "unexpected error kind for {label}: {err:?}"
            );
        }
    }
}
