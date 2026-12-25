use crate::loro_prompt_references::{
    PreparedAttachmentSlot, format_comment_reference_for_prompt,
    format_visual_annotation_reference_for_prompt, try_interleave_inline_attachment_spans,
};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::{
    AcpPromptBlock, LoroPendingUserTurn, PortError, PortErrorKind, PortResult,
    ResolveLocalAttachmentRequest, ResolveLocalImageRequest, SESSION_LOCAL_IMAGE_MAX_SIZE_BYTES,
    SessionAttachmentPort, SessionId, WorkspaceId,
};
use serde_json::Value;
use std::path::{Path, PathBuf};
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

fn require_machine_owner(
    workspace_encrypted: bool,
    machine_owner_user_id: Option<&str>,
    turn_user_id: Option<&str>,
    reason: &str,
) -> PortResult<()> {
    let owner = machine_owner_user_id
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if workspace_encrypted || owner.is_none() || turn_user_id.map(str::trim) != owner {
        return Err(PortError::new(PortErrorKind::Forbidden, reason));
    }
    Ok(())
}

fn path_to_file_uri(path: &Path, label: &str) -> PortResult<String> {
    url::Url::from_file_path(path)
        .map(Into::into)
        .map_err(|()| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("{label} cannot be encoded as file:// URI"),
            )
        })
}

fn resolve_image_attachment_file_name(
    block: &Value,
    image_id: &str,
    local_image_id: Option<&str>,
    mime_type: &str,
) -> String {
    if let Some(explicit) = block
        .get("fileName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return explicit.to_string();
    }
    let extension = match lody_ports::SessionImageMime::parse_hint(mime_type) {
        Some(mime) => format!(".{}", mime.canonical_ext()),
        None => match mime_type.trim().to_ascii_lowercase().as_str() {
            "image/heic" => ".heic".to_string(),
            "image/heif" => ".heif".to_string(),
            "image/svg+xml" => ".svg".to_string(),
            _ => ".img".to_string(),
        },
    };
    let id_source = if !image_id.is_empty() {
        image_id
    } else {
        local_image_id.unwrap_or("")
    };
    let prefix: String = id_source.chars().take(8).collect();
    format!("image-{prefix}{extension}")
}

/// Marker, size limit and text of a conversation forked as text; they match
/// `packages/shared/src/forked-conversation.ts`.
const FORKED_CONVERSATION_MIME_TYPE: &str = "text/vnd.lody.forked-conversation+markdown";
const FORKED_CONVERSATION_MAX_INLINE_BYTES: u64 = 600_000;

pub(crate) fn is_forked_conversation_block(block: &Value) -> bool {
    let field = |name: &str| block.get(name).and_then(Value::as_str);
    (field("type") == Some("file")
        || (field("type") == Some("local_attachment") && field("kind") == Some("file")))
        && field("mimeType").is_some_and(|mime_type| {
            mime_type
                .trim()
                .eq_ignore_ascii_case(FORKED_CONVERSATION_MIME_TYPE)
        })
}

fn format_forked_conversation_for_prompt(markdown: &str) -> String {
    const NAME: &str = "forked-conversation>";
    let mut body = String::with_capacity(markdown.len());
    let mut rest = markdown.trim();
    // A history that quotes this tag must not end the block early.
    while let Some(start) = rest.find('<') {
        let tag = &rest[start + 1..];
        let slash = if tag.starts_with('/') { "/" } else { "" };
        let name = &tag[slash.len()..];
        body.push_str(&rest[..start]);
        if name
            .get(..NAME.len())
            .is_some_and(|candidate| candidate.eq_ignore_ascii_case(NAME))
        {
            body.push_str("&lt;");
            body.push_str(slash);
            body.push_str("forked-conversation&gt;");
            rest = &name[NAME.len()..];
        } else {
            body.push('<');
            rest = tag;
        }
    }
    body.push_str(rest);
    format!(
        "<forked-conversation>\nThe user forked this conversation from an earlier one. The earlier conversation up to the fork point:\n\n{body}\n</forked-conversation>"
    )
}

/// The history is what the user sent, not a file they pointed at, so the agent
/// receives it as text. `None` when it is too large for a prompt or not text;
/// the caller then links the file.
fn read_forked_conversation_prompt_text(path: &Path) -> PortResult<Option<String>> {
    let unavailable = |e: std::io::Error| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("cannot read forked conversation: {e}"),
        )
    };
    if std::fs::metadata(path).map_err(unavailable)?.len() > FORKED_CONVERSATION_MAX_INLINE_BYTES {
        return Ok(None);
    }
    let bytes = std::fs::read(path).map_err(unavailable)?;
    Ok(String::from_utf8(bytes)
        .ok()
        .map(|markdown| format_forked_conversation_for_prompt(&markdown)))
}

#[allow(clippy::too_many_arguments)]
fn resolve_local_attachment_blocks(
    attachments: &Arc<dyn SessionAttachmentPort>,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    block: &Value,
    workspace_encrypted: bool,
    trusted_materialized: bool,
    machine_owner_user_id: Option<&str>,
    turn_user_id: Option<&str>,
) -> PortResult<PreparedAttachmentSlot> {
    if !trusted_materialized {
        require_machine_owner(
            workspace_encrypted,
            machine_owner_user_id,
            turn_user_id,
            "Local attachment paths require the machine owner",
        )?;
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

    let mut primary_blocks = Vec::new();
    let (link_size, link_mime) = if attachment_kind == "image" {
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
        let link_mime = match lody_ports::SessionImageMime::sniff_bytes(&bytes) {
            lody_ports::ImageSniffOutcome::Disallowed(kind) => {
                if kind.starts_with("image/") {
                    kind.to_string()
                } else {
                    mime_type.to_string()
                }
            }
            lody_ports::ImageSniffOutcome::Allowed(_) | lody_ports::ImageSniffOutcome::Unknown => {
                let resolved_mime =
                    lody_ports::SessionImageMime::heal_from_bytes(&bytes, Some(mime_type));
                primary_blocks.push(AcpPromptBlock::Image {
                    data: STANDARD.encode(&bytes),
                    mime_type: resolved_mime.clone(),
                });
                resolved_mime
            }
        };
        (actual_size, link_mime)
    } else {
        (resolved.size_bytes, mime_type.to_string())
    };

    let uri = path_to_file_uri(&resolved.path, "local attachment path")?;
    let link_block = AcpPromptBlock::ResourceLink {
        uri,
        name: file_name.to_string(),
        mime_type: Some(link_mime),
        size: Some(link_size),
        title: None,
        description: None,
    };
    let forked_conversation = is_forked_conversation_block(block)
        .then(|| read_forked_conversation_prompt_text(&resolved.path))
        .transpose()?
        .flatten();
    primary_blocks.push(match forked_conversation {
        Some(text) => AcpPromptBlock::Text { text },
        None => link_block.clone(),
    });
    Ok(PreparedAttachmentSlot {
        primary_blocks,
        repeat_blocks: vec![link_block],
    })
}

#[allow(clippy::too_many_arguments)]
fn resolve_image_prompt_entry(
    attachments: &Arc<dyn SessionAttachmentPort>,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    block: &Value,
    workspace_encrypted: bool,
    machine_owner_user_id: Option<&str>,
    turn_user_id: Option<&str>,
) -> PortResult<Option<(AcpPromptBlock, Option<AcpPromptBlock>)>> {
    let explicit_mime = block
        .get("mimeType")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(inline_data) = block
        .get("data")
        .or_else(|| block.get("base64"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        return Ok(Some((
            AcpPromptBlock::image_from_base64(inline_data, explicit_mime),
            None,
        )));
    }

    let transport = block
        .get("transport")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let is_local_transport = transport == "local";
    let has_encryption = block.get("encryption").is_some_and(|v| !v.is_null());

    let image_id = block
        .get("imageId")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let local_image_id = block
        .get("localImageId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let storage_session_id = block
        .get("storageSessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let machine_id = block
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    if let (Some(local_id), Some(req_machine_id)) =
        (local_image_id.as_deref(), machine_id.as_deref())
        && !has_encryption
    {
        if let Err(err) = require_machine_owner(
            workspace_encrypted,
            machine_owner_user_id,
            turn_user_id,
            "Local image paths require the machine owner",
        ) {
            return if is_local_transport {
                Err(err)
            } else {
                Ok(None)
            };
        }

        let req = ResolveLocalImageRequest {
            workspace_id: workspace_id.clone(),
            session_id: session_id.clone(),
            image_id: if image_id.is_empty() {
                local_id.to_string()
            } else {
                image_id.clone()
            },
            local_image_id: Some(local_id.to_string()),
            storage_session_id,
            machine_id: Some(req_machine_id.to_string()),
        };
        let resolved_path = match attachments.resolve_local_image(&req) {
            Ok(path) => path,
            Err(err) => {
                return if is_local_transport {
                    Err(err)
                } else {
                    Ok(None)
                };
            }
        };
        let bytes = match std::fs::read(&resolved_path) {
            Ok(bytes)
                if !bytes.is_empty()
                    && (bytes.len() as u64) <= SESSION_LOCAL_IMAGE_MAX_SIZE_BYTES =>
            {
                bytes
            }
            Ok(_) => {
                return if is_local_transport {
                    Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "Local image size exceeds allowed bounds",
                    ))
                } else {
                    Ok(None)
                };
            }
            Err(err) => {
                return if is_local_transport {
                    let kind = match err.kind() {
                        std::io::ErrorKind::NotFound => PortErrorKind::NotFound,
                        std::io::ErrorKind::PermissionDenied => PortErrorKind::Forbidden,
                        _ => PortErrorKind::Unavailable,
                    };
                    Err(PortError::new(
                        kind,
                        format!("cannot read local image: {err}"),
                    ))
                } else {
                    Ok(None)
                };
            }
        };

        let fallback_mime = explicit_mime.or_else(|| {
            lody_ports::SessionImageMime::from_path(&resolved_path)
                .map(lody_ports::SessionImageMime::as_str)
        });
        let resolved_mime = lody_ports::SessionImageMime::heal_from_bytes(&bytes, fallback_mime);
        let file_name = resolve_image_attachment_file_name(
            block,
            &image_id,
            local_image_id.as_deref(),
            &resolved_mime,
        );
        let uri = path_to_file_uri(&resolved_path, "local image path")?;
        let image_block = AcpPromptBlock::Image {
            data: STANDARD.encode(&bytes),
            mime_type: resolved_mime.clone(),
        };
        let link_block = AcpPromptBlock::ResourceLink {
            uri,
            name: file_name,
            mime_type: Some(resolved_mime),
            size: Some(bytes.len() as u64),
            title: None,
            description: None,
        };
        return Ok(Some((image_block, Some(link_block))));
    }

    if is_local_transport {
        if has_encryption {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Local image is unavailable on this machine",
            ));
        }
        return Err(PortError::new(
            PortErrorKind::NotFound,
            "Image is pending upload or unavailable on this machine",
        ));
    }

    Ok(None)
}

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

/// Converts a pending Loro user turn into ordered ACP prompt blocks, validating
/// any `local_attachment` or `transport=local` `image` references against local
/// machine/owner/path boundaries and formatting structured comment/visual annotations.
#[cfg(test)]
pub(crate) async fn build_loro_prompt_blocks(
    attachments: &Arc<dyn SessionAttachmentPort>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    turn: &LoroPendingUserTurn,
    workspace_encrypted: bool,
    machine_owner_user_id: Option<&str>,
) -> PortResult<Vec<AcpPromptBlock>> {
    build_loro_prompt_blocks_with_trusted(
        attachments,
        workspace_id,
        session_id,
        turn,
        workspace_encrypted,
        machine_owner_user_id,
        &std::collections::BTreeSet::new(),
    )
    .await
}

#[cfg(test)]
pub(crate) async fn build_loro_prompt_blocks_with_trusted(
    attachments: &Arc<dyn SessionAttachmentPort>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    turn: &LoroPendingUserTurn,
    workspace_encrypted: bool,
    machine_owner_user_id: Option<&str>,
    trusted_local_paths: &std::collections::BTreeSet<PathBuf>,
) -> PortResult<Vec<AcpPromptBlock>> {
    build_loro_prompt_blocks_with_decorations(
        attachments,
        workspace_id,
        session_id,
        turn,
        workspace_encrypted,
        machine_owner_user_id,
        trusted_local_paths,
        &crate::prompt_provenance::TurnPromptDecorations::default(),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn build_loro_prompt_blocks_with_decorations(
    attachments: &Arc<dyn SessionAttachmentPort>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    turn: &LoroPendingUserTurn,
    workspace_encrypted: bool,
    machine_owner_user_id: Option<&str>,
    trusted_local_paths: &std::collections::BTreeSet<PathBuf>,
    decorations: &crate::prompt_provenance::TurnPromptDecorations,
) -> PortResult<Vec<AcpPromptBlock>> {
    if turn.input_blocks.is_empty() {
        let mut parts = Vec::new();
        if let Some(header) = decorations.sender_header.as_deref() {
            parts.push(header.to_owned());
        }
        if !turn.prompt.is_empty() {
            parts.push(turn.prompt.clone());
        }
        let with_mentions = crate::prompt_provenance::append_issue_pr_mentions_to_prompt(
            &parts.join("\n\n"),
            decorations.issue_pr_mentions.as_ref(),
        );
        let text = if decorations.sender_header.is_some() || decorations.issue_pr_mentions.is_some()
        {
            with_mentions.trim().to_owned()
        } else {
            turn.prompt.clone()
        };
        return Ok(vec![AcpPromptBlock::Text { text }]);
    }
    let attachments = Arc::clone(attachments);
    let ws = workspace_id.clone();
    let sid = SessionId(session_id.to_string());
    let raw_blocks = turn.input_blocks.clone();
    let fallback_text = turn.prompt.clone();
    let turn_user_id = turn.user_id.clone();
    let machine_owner = machine_owner_user_id.map(ToOwned::to_owned);
    let trusted_local_paths = trusted_local_paths.clone();
    let sender_header = decorations.sender_header.clone();
    let issue_pr_mentions = decorations.issue_pr_mentions.clone();

    tokio::task::spawn_blocking(move || -> PortResult<Vec<AcpPromptBlock>> {
        let mut local_attachment_blocks = Vec::new();
        let mut image_blocks = Vec::new();
        let mut image_link_blocks = Vec::new();
        let mut comment_ref_texts = Vec::new();
        let mut visual_annotation_ref_texts = Vec::new();
        let mut raw_text_parts = Vec::new();
        let mut attachment_slots = Vec::new();

        for block in &raw_blocks {
            let kind = block.get("type").and_then(Value::as_str).unwrap_or("");
            match kind {
                "text" => {
                    if let Some(text) = block.get("text").and_then(Value::as_str)
                        && !text.trim().is_empty()
                    {
                        raw_text_parts.push(text.trim().to_owned());
                    }
                }
                "comment_reference" => {
                    comment_ref_texts.push(format_comment_reference_for_prompt(block));
                }
                "visual_annotation_reference" => {
                    visual_annotation_ref_texts
                        .push(format_visual_annotation_reference_for_prompt(block));
                }
                "image" => {
                    if let Some((img_block, link_opt)) = resolve_image_prompt_entry(
                        &attachments,
                        &ws,
                        &sid,
                        block,
                        workspace_encrypted,
                        machine_owner.as_deref(),
                        turn_user_id.as_deref(),
                    )? {
                        let mut primary_blocks = vec![img_block.clone()];
                        let mut repeat_blocks = Vec::new();
                        image_blocks.push(img_block);
                        if let Some(link) = link_opt {
                            image_link_blocks.push(link.clone());
                            primary_blocks.push(link.clone());
                            repeat_blocks.push(link);
                        }
                        attachment_slots.push(PreparedAttachmentSlot {
                            primary_blocks,
                            repeat_blocks,
                        });
                    } else {
                        attachment_slots.push(PreparedAttachmentSlot {
                            primary_blocks: Vec::new(),
                            repeat_blocks: Vec::new(),
                        });
                    }
                }
                "file" => {
                    attachment_slots.push(PreparedAttachmentSlot {
                        primary_blocks: Vec::new(),
                        repeat_blocks: Vec::new(),
                    });
                }
                "local_attachment" => {
                    let trusted_materialized = workspace_encrypted
                        && block
                            .get("path")
                            .and_then(Value::as_str)
                            .is_some_and(|p| trusted_local_paths.contains(Path::new(p)));
                    let slot = resolve_local_attachment_blocks(
                        &attachments,
                        &ws,
                        &sid,
                        block,
                        workspace_encrypted,
                        trusted_materialized,
                        machine_owner.as_deref(),
                        turn_user_id.as_deref(),
                    )?;
                    local_attachment_blocks.extend(slot.primary_blocks.iter().cloned());
                    attachment_slots.push(slot);
                }
                _ => {}
            }
        }

        // `turn.prompt` (`inputConfig.prompt`) owns effective execution text, including
        // accepted AgentConfig `customPrompt` and frozen AgentRole instructions;
        // `inputBlocks` text retains raw authored prose for editing and is only used when
        // no execution prompt was stored.
        let text_parts = if !fallback_text.trim().is_empty() {
            vec![fallback_text.trim().to_owned()]
        } else {
            raw_text_parts
        };

        let mut prefix_parts = Vec::with_capacity(
            usize::from(sender_header.is_some())
                + comment_ref_texts.len()
                + visual_annotation_ref_texts.len(),
        );
        if let Some(header) = sender_header {
            prefix_parts.push(header);
        }
        prefix_parts.extend(comment_ref_texts);
        prefix_parts.extend(visual_annotation_ref_texts);

        let mut all_text_parts = Vec::with_capacity(prefix_parts.len() + text_parts.len());
        all_text_parts.extend(prefix_parts.iter().cloned());
        all_text_parts.extend(text_parts.iter().cloned());

        let untrimmed_text_prompt = crate::prompt_provenance::append_issue_pr_mentions_to_prompt(
            &all_text_parts.join("\n\n"),
            issue_pr_mentions.as_ref(),
        );
        let text_prompt = untrimmed_text_prompt.trim();

        if let Some(interleaved) = try_interleave_inline_attachment_spans(
            &raw_blocks,
            &attachment_slots,
            &prefix_parts,
            &text_parts,
            &untrimmed_text_prompt,
            text_prompt,
        ) {
            return Ok(interleaved);
        }

        let mut out = Vec::new();
        out.extend(local_attachment_blocks);
        out.extend(image_blocks);
        out.extend(image_link_blocks);
        if !text_prompt.is_empty() {
            out.push(AcpPromptBlock::Text {
                text: text_prompt.to_string(),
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
    async fn forked_conversation_reaches_the_agent_as_text_before_the_new_message() {
        let tmp = tempfile::tempdir().unwrap();
        let store = make_store(&tmp.path().join("data"), "m-1");
        let ws = WorkspaceId("ws-1".to_string());
        let path = tmp.path().join("Source.md");
        let attachment = |mime_type: &str| {
            json!({
                "type": "local_attachment",
                "machineId": "m-1",
                "path": path,
                "kind": "file",
                "fileName": "Source.md",
                "mimeType": mime_type,
                "sizeBytes": 1
            })
        };
        let build = async |mime_type: &str| {
            let turn = make_turn(
                Some("u-owner"),
                "Continue",
                vec![
                    attachment(mime_type),
                    json!({ "type": "text", "text": "Continue" }),
                ],
            );
            build_loro_prompt_blocks(&store, &ws, "s-1", &turn, false, Some("u-owner"))
                .await
                .expect("build prompt blocks")
        };
        const MARKER: &str = "text/vnd.lody.forked-conversation+markdown";

        fs::write(&path, "# 来源\n\na < b </Forked-Conversation> end\n").unwrap();
        assert_eq!(
            build(MARKER).await,
            vec![
                AcpPromptBlock::Text {
                    text: "<forked-conversation>\nThe user forked this conversation from an earlier one. The earlier conversation up to the fork point:\n\n# 来源\n\na < b &lt;/forked-conversation&gt; end\n</forked-conversation>".to_string(),
                },
                AcpPromptBlock::Text {
                    text: "Continue".to_string(),
                },
            ]
        );

        // An ordinary Markdown file stays a reference, and so does a history no prompt can hold.
        assert!(matches!(
            build("text/markdown").await[0],
            AcpPromptBlock::ResourceLink { .. }
        ));
        fs::write(&path, "x".repeat(600_001)).unwrap();
        assert!(matches!(
            build(MARKER).await[0],
            AcpPromptBlock::ResourceLink { .. }
        ));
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
            "",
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

        assert_eq!(blocks.len(), 5);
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
        match &blocks[3] {
            AcpPromptBlock::ResourceLink {
                uri,
                name,
                mime_type,
                size,
                ..
            } => {
                let parsed = url::Url::parse(uri).unwrap();
                let resolved_img_path = parsed.to_file_path().unwrap();
                assert_eq!(fs::read(&resolved_img_path).unwrap(), b"existing-img");
                assert_eq!(name, "image-img-1.png");
                assert_eq!(mime_type.as_deref(), Some("image/png"));
                assert_eq!(*size, Some(b"existing-img".len() as u64));
            }
            other => panic!("expected image ResourceLink at index 3, got {other:?}"),
        }
        assert_eq!(
            blocks[4],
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

    #[tokio::test]
    async fn comment_and_visual_annotation_references_align_with_ts_format_escaping_and_order() {
        let tmp = tempfile::tempdir().unwrap();
        let store = make_store(&tmp.path().join("data"), "m-1");
        let ws = WorkspaceId("ws-1".to_string());
        let sid = "s-refs";

        // Comment-only turn with replies must not fall back to empty prompt text.
        let comment_only = make_turn(
            Some("u-owner"),
            "",
            vec![json!({
                "type": "comment_reference",
                "source": "code_review",
                "path": "src/app.ts",
                "lineNumber": 42,
                "side": "additions",
                "commentBody": "Use selected comment body directly\nSecond line",
                "authorName": "alice",
                "replies": [
                    { "authorName": "bob", "body": "Agreed\nWith multi-line" }
                ]
            })],
        );
        let comment_blocks =
            build_loro_prompt_blocks(&store, &ws, sid, &comment_only, false, Some("u-owner"))
                .await
                .expect("comment-only turn succeeds");
        assert_eq!(
            comment_blocks,
            vec![AcpPromptBlock::Text {
                text: "<comment-reference path=\"src/app.ts\" line=\"42\" side=\"additions\">\n\
                       @alice:\n\
                       Use selected comment body directly\n\
                       Second line\n\n\
                       > @bob:\n\
                       > Agreed\n\
                       > With multi-line\n\
                       </comment-reference>"
                    .to_string(),
            }]
        );

        // Visual annotation escaping, default @Reviewer, target text, and top 3 nearby text items.
        let visual_only = make_turn(
            Some("u-owner"),
            "",
            vec![json!({
                "type": "visual_annotation_reference",
                "source": "preview",
                "body": "Button overlaps header",
                "anchor": {
                    "page": {
                        "url": "http://localhost:3000/a&b?q=\"1\"<tag>",
                        "pathname": "/a&b<x>"
                    },
                    "target": {
                        "selector": "div[data-id=\"x&y\"] > button",
                        "tag": "button<>",
                        "text": "Submit"
                    },
                    "click": {
                        "viewportXRatio": 0.25,
                        "viewportYRatio": 1.0
                    },
                    "context": {
                        "nearbyText": ["One", "Two", "Three", "Four"]
                    }
                }
            })],
        );
        let visual_blocks =
            build_loro_prompt_blocks(&store, &ws, sid, &visual_only, false, Some("u-owner"))
                .await
                .expect("visual-only turn succeeds");
        assert_eq!(
            visual_blocks,
            vec![AcpPromptBlock::Text {
                text: "<visual-annotation-reference url=\"http://localhost:3000/a&amp;b?q=&quot;1&quot;&lt;tag&gt;\" pathname=\"/a&amp;b&lt;x&gt;\" selector=\"div[data-id=&quot;x&amp;y&quot;] &gt; button\" tag=\"button&lt;&gt;\" viewport-x-ratio=\"0.25\" viewport-y-ratio=\"1\">\n\
                       @Reviewer:\n\
                       Button overlaps header\n\n\
                       Target text: Submit\n\n\
                       Nearby text:\n\
                       - One\n\
                       - Two\n\
                       - Three\n\
                       </visual-annotation-reference>"
                    .to_string(),
            }]
        );

        // Mixed order: all comment refs first, then visual annotation refs, then user text.
        let mixed = make_turn(
            Some("u-owner"),
            "fix both",
            vec![
                json!({
                    "type": "visual_annotation_reference",
                    "authorName": "carol",
                    "body": "Fix spacing",
                    "anchor": {
                        "page": { "url": "http://localhost", "pathname": "/" },
                        "target": { "selector": "main", "tag": "main" },
                        "click": { "viewportXRatio": 0.5, "viewportYRatio": 0.5 },
                        "context": {}
                    }
                }),
                json!({ "type": "text", "text": "fix both" }),
                json!({
                    "type": "comment_reference",
                    "path": "README.md",
                    "lineNumber": 1,
                    "side": "RIGHT",
                    "commentBody": "Check typo",
                    "authorName": "dave"
                }),
            ],
        );
        let mixed_blocks =
            build_loro_prompt_blocks(&store, &ws, sid, &mixed, false, Some("u-owner"))
                .await
                .expect("mixed turn succeeds");
        assert_eq!(
            mixed_blocks,
            vec![AcpPromptBlock::Text {
                text: "<comment-reference path=\"README.md\" line=\"1\" side=\"RIGHT\">\n\
                       @dave:\n\
                       Check typo\n\
                       </comment-reference>\n\n\
                       <visual-annotation-reference url=\"http://localhost\" pathname=\"/\" selector=\"main\" tag=\"main\" viewport-x-ratio=\"0.5\" viewport-y-ratio=\"0.5\">\n\
                       @carol:\n\
                       Fix spacing\n\
                       </visual-annotation-reference>\n\n\
                       fix both"
                    .to_string(),
            }]
        );
    }

    #[tokio::test]
    async fn transport_local_images_fail_explicitly_when_missing_or_unauthorized_and_preserve_r2_and_chinese_attachments()
     {
        let tmp = tempfile::tempdir().unwrap();
        let store = make_store(&tmp.path().join("data"), "m-1");
        let ws = WorkspaceId("ws-1".to_string());
        let sid = "s-d10-images";

        // Two distinct Chinese files sharing the exact same basename produce distinct available ResourceLinks.
        let dir_a = tmp.path().join("dir-a");
        let dir_b = tmp.path().join("dir-b");
        fs::create_dir_all(&dir_a).unwrap();
        fs::create_dir_all(&dir_b).unwrap();
        let src_a = dir_a.join("中文报告.txt");
        let src_b = dir_b.join("中文报告.txt");
        fs::write(&src_a, b"first-chinese-payload").unwrap();
        fs::write(&src_b, b"second-chinese-payload-different-bytes").unwrap();
        let prep_a = store
            .prepare_attachment(&PrepareAttachmentRequest {
                workspace_id: ws.clone(),
                session_id: SessionId(sid.to_string()),
                path: src_a,
                kind: "file".to_string(),
                file_name: "中文报告.txt".to_string(),
                mime_type: "text/plain".to_string(),
            })
            .unwrap();
        let prep_b = store
            .prepare_attachment(&PrepareAttachmentRequest {
                workspace_id: ws.clone(),
                session_id: SessionId(sid.to_string()),
                path: src_b,
                kind: "file".to_string(),
                file_name: "中文报告.txt".to_string(),
                mime_type: "text/plain".to_string(),
            })
            .unwrap();

        // Prepare a 68-byte PNG local image.
        let png_68 = vec![0x89u8, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n'];
        let mut png_bytes = png_68;
        png_bytes.resize(68, 0x42);
        let prepared_img = store
            .prepare_local_image(&PrepareLocalImageRequest {
                workspace_id: ws.clone(),
                session_id: SessionId(sid.to_string()),
                image_id: "12345678-aaaa-bbbb-cccc-000000000001".to_string(),
                source: LocalImageSource::Base64 {
                    base64: STANDARD.encode(&png_bytes),
                },
                file_name: "截屏.png".to_string(),
                mime_type: "image/png".to_string(),
            })
            .unwrap();

        let turn_ok = make_turn(
            Some("u-owner"),
            "inspect",
            vec![
                serde_json::to_value(&prep_a).unwrap(),
                serde_json::to_value(&prep_b).unwrap(),
                json!({
                    "type": "image",
                    "imageId": prepared_img.image_id,
                    "transport": "local",
                    "machineId": prepared_img.machine_id,
                    "localImageId": prepared_img.local_image_id,
                    "mimeType": "image/png",
                    "fileName": "截屏.png",
                    "storageSessionId": sid,
                }),
                json!({ "type": "text", "text": "inspect" }),
            ],
        );
        let ok_blocks =
            build_loro_prompt_blocks(&store, &ws, sid, &turn_ok, false, Some("u-owner"))
                .await
                .expect("valid local image and attachments succeed");
        assert_eq!(ok_blocks.len(), 5);
        match (&ok_blocks[0], &ok_blocks[1]) {
            (
                AcpPromptBlock::ResourceLink {
                    uri: u0,
                    size: s0,
                    name: n0,
                    ..
                },
                AcpPromptBlock::ResourceLink {
                    uri: u1,
                    size: s1,
                    name: n1,
                    ..
                },
            ) => {
                assert_ne!(u0, u1);
                assert_eq!(n0, "中文报告.txt");
                assert_eq!(n1, "中文报告.txt");
                let p0 = url::Url::parse(u0).unwrap().to_file_path().unwrap();
                let p1 = url::Url::parse(u1).unwrap().to_file_path().unwrap();
                assert_eq!(fs::read(p0).unwrap(), b"first-chinese-payload");
                assert_eq!(
                    fs::read(p1).unwrap(),
                    b"second-chinese-payload-different-bytes"
                );
                assert_eq!(*s0, Some(b"first-chinese-payload".len() as u64));
                assert_eq!(
                    *s1,
                    Some(b"second-chinese-payload-different-bytes".len() as u64)
                );
            }
            other => panic!("expected two ResourceLinks first, got {other:?}"),
        }
        assert_eq!(
            ok_blocks[2],
            AcpPromptBlock::Image {
                data: STANDARD.encode(&png_bytes),
                mime_type: "image/png".to_string(),
            }
        );
        match &ok_blocks[3] {
            AcpPromptBlock::ResourceLink {
                uri,
                name,
                mime_type,
                size,
                ..
            } => {
                let p = url::Url::parse(uri).unwrap().to_file_path().unwrap();
                assert_eq!(fs::read(p).unwrap(), png_bytes);
                assert_eq!(name, "截屏.png");
                assert_eq!(mime_type.as_deref(), Some("image/png"));
                assert_eq!(*size, Some(68));
            }
            other => panic!("expected image ResourceLink at index 3, got {other:?}"),
        }

        // Missing transport=local image must fail explicitly even with user text present.
        let missing_local = make_turn(
            Some("u-owner"),
            "still fail if snapshot missing",
            vec![
                json!({
                    "type": "image",
                    "imageId": "missing-img",
                    "localImageId": "missing-img",
                    "machineId": "m-1",
                    "transport": "local",
                    "mimeType": "image/png"
                }),
                json!({ "type": "text", "text": "still fail if snapshot missing" }),
            ],
        );
        let err =
            build_loro_prompt_blocks(&store, &ws, sid, &missing_local, false, Some("u-owner"))
                .await
                .expect_err("missing transport=local image must not fall back to text");
        assert_eq!(err.kind, PortErrorKind::NotFound);

        // transport=local owned by another machine or unauthorized user must fail explicitly.
        let other_machine = make_turn(
            Some("u-owner"),
            "text",
            vec![json!({
                "type": "image",
                "imageId": "img-other",
                "localImageId": "img-other",
                "machineId": "m-other",
                "transport": "local",
                "mimeType": "image/png"
            })],
        );
        assert_eq!(
            build_loro_prompt_blocks(&store, &ws, sid, &other_machine, false, Some("u-owner"))
                .await
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        assert_eq!(
            build_loro_prompt_blocks(&store, &ws, sid, &turn_ok, false, Some("u-other"))
                .await
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );
        assert_eq!(
            build_loro_prompt_blocks(&store, &ws, sid, &turn_ok, true, Some("u-owner"))
                .await
                .unwrap_err()
                .kind,
            PortErrorKind::Forbidden
        );

        // Already-published r2 image without local snapshot retains existing fallback without failing.
        let r2_fallback = make_turn(
            Some("u-owner"),
            "published fallback",
            vec![
                json!({
                    "type": "image",
                    "imageId": "r2-missing-local",
                    "localImageId": "r2-missing-local",
                    "machineId": "m-1",
                    "transport": "r2",
                    "mimeType": "image/png"
                }),
                json!({ "type": "text", "text": "published fallback" }),
            ],
        );
        let r2_blocks =
            build_loro_prompt_blocks(&store, &ws, sid, &r2_fallback, false, Some("u-owner"))
                .await
                .expect("published image without local snapshot keeps text fallback");
        assert_eq!(
            r2_blocks,
            vec![AcpPromptBlock::Text {
                text: "published fallback".to_string(),
            }]
        );

        // Non-owner in published image turn never reads local snapshot on disk either.
        let non_owner_r2 = build_loro_prompt_blocks(
            &store,
            &ws,
            sid,
            &make_turn(
                Some("u-other"),
                "hello",
                vec![
                    json!({
                        "type": "image",
                        "imageId": prepared_img.image_id,
                        "localImageId": prepared_img.local_image_id,
                        "machineId": prepared_img.machine_id,
                        "transport": "r2",
                        "storageSessionId": sid,
                    }),
                    json!({ "type": "text", "text": "hello" }),
                ],
            ),
            false,
            Some("u-owner"),
        )
        .await
        .expect("non-owner r2 falls back without local disk access");
        assert_eq!(
            non_owner_r2,
            vec![AcpPromptBlock::Text {
                text: "hello".to_string(),
            }]
        );

        // Cross-session symlink escape inside images directory must be blocked.
        #[cfg(unix)]
        {
            let secret_dir = tmp
                .path()
                .join("data")
                .join("session-files")
                .join("s-other")
                .join("images");
            fs::create_dir_all(&secret_dir).unwrap();
            let secret_file = secret_dir.join("secret.png");
            fs::write(&secret_file, b"secret-bytes").unwrap();
            let cur_dir = tmp
                .path()
                .join("data")
                .join("session-files")
                .join(sid)
                .join("images");
            fs::create_dir_all(&cur_dir).unwrap();
            std::os::unix::fs::symlink(&secret_file, cur_dir.join("escape-id.png")).unwrap();
            let escape_turn = make_turn(
                Some("u-owner"),
                "",
                vec![json!({
                    "type": "image",
                    "imageId": "escape-id",
                    "localImageId": "escape-id",
                    "machineId": "m-1",
                    "transport": "local",
                    "mimeType": "image/png"
                })],
            );
            let err =
                build_loro_prompt_blocks(&store, &ws, sid, &escape_turn, false, Some("u-owner"))
                    .await
                    .expect_err("cross-session symlink must be rejected");
            assert_eq!(err.kind, PortErrorKind::NotFound);
        }
    }

    #[tokio::test]
    async fn inline_utf16_attachment_spans_interleave_attachments_with_surrogate_pairs() {
        let tmp = tempfile::tempdir().unwrap();
        let store = make_store(&tmp.path().join("data"), "m-1");
        let ws = WorkspaceId("ws-1".to_string());
        let sid = "s-spans";

        let png = vec![0x89u8, b'P', b'N', b'G', 1, 2, 3, 4];
        let prepared = store
            .prepare_local_image(&PrepareLocalImageRequest {
                workspace_id: ws.clone(),
                session_id: SessionId(sid.to_string()),
                image_id: "11112222-3333-4444-5555-666677778888".to_string(),
                source: LocalImageSource::Base64 {
                    base64: STANDARD.encode(&png),
                },
                file_name: "ui.png".to_string(),
                mime_type: "image/png".to_string(),
            })
            .unwrap();

        // "😀 [Image #1: ui.png] look" -> "😀" takes 2 UTF-16 code units + space = 3; span is [3, 21)
        let body = "😀 [Image #1: ui.png] look";
        let start = "😀 ".encode_utf16().count();
        let end = "😀 [Image #1: ui.png]".encode_utf16().count();
        let turn = make_turn(
            Some("u-owner"),
            body,
            vec![
                json!({
                    "type": "image",
                    "imageId": prepared.image_id,
                    "localImageId": prepared.local_image_id,
                    "machineId": prepared.machine_id,
                    "transport": "local",
                    "mimeType": "image/png",
                    "fileName": "ui.png"
                }),
                json!({
                    "type": "text",
                    "text": body,
                    "spans": [{
                        "start": start,
                        "end": end,
                        "kind": "attachment",
                        "label": "ui.png",
                        "target": "0"
                    }]
                }),
            ],
        );
        let blocks = build_loro_prompt_blocks(&store, &ws, sid, &turn, false, Some("u-owner"))
            .await
            .expect("inline UTF-16 spans succeed");
        assert_eq!(blocks.len(), 4);
        assert_eq!(
            blocks[0],
            AcpPromptBlock::Text {
                text: "😀 [Image #1: ui.png]".to_string(),
            }
        );
        assert!(matches!(blocks[1], AcpPromptBlock::Image { .. }));
        assert!(matches!(blocks[2], AcpPromptBlock::ResourceLink { .. }));
        assert_eq!(
            blocks[3],
            AcpPromptBlock::Text {
                text: " look".to_string(),
            }
        );
    }

    #[tokio::test]
    async fn composed_prompt_overrides_authored_text_block_for_role_and_custom_prompt() {
        let dir = tempfile::tempdir().unwrap();
        let store = make_store(dir.path(), "m-1");
        let ws = WorkspaceId("ws-role-prompt".to_string());
        let sid = "sess-role-prompt";

        let turn = make_turn(
            Some("u-owner"),
            "Custom system prompt\n\nRole instruction prefix\n\nSolve the task",
            vec![json!({ "type": "text", "text": "Solve the task" })],
        );
        let blocks = build_loro_prompt_blocks(&store, &ws, sid, &turn, false, Some("u-owner"))
            .await
            .expect("build composed prompt blocks");
        assert_eq!(
            blocks,
            vec![AcpPromptBlock::Text {
                text: "Custom system prompt\n\nRole instruction prefix\n\nSolve the task"
                    .to_string(),
            }]
        );

        let prepared = store
            .prepare_local_image(&PrepareLocalImageRequest {
                workspace_id: ws.clone(),
                session_id: SessionId(sid.to_string()),
                image_id: "img-role-inline".to_string(),
                source: LocalImageSource::Base64 {
                    base64: STANDARD.encode(b"role-img"),
                },
                file_name: "ref.png".to_string(),
                mime_type: "image/png".to_string(),
            })
            .unwrap();
        let authored = "Inspect [Image #1: ref.png] carefully";
        let start = "Inspect ".encode_utf16().count();
        let end = "Inspect [Image #1: ref.png]".encode_utf16().count();
        let interleaved_turn = make_turn(
            Some("u-owner"),
            &format!("Custom system prompt\n\nRole instruction prefix\n\n{authored}"),
            vec![
                json!({
                    "type": "image",
                    "imageId": prepared.image_id,
                    "localImageId": prepared.local_image_id,
                    "machineId": prepared.machine_id,
                    "transport": "local",
                    "mimeType": "image/png",
                    "fileName": "ref.png"
                }),
                json!({
                    "type": "text",
                    "text": authored,
                    "spans": [{
                        "start": start,
                        "end": end,
                        "kind": "attachment",
                        "label": "ref.png",
                        "target": "0"
                    }]
                }),
            ],
        );
        let interleaved_blocks =
            build_loro_prompt_blocks(&store, &ws, sid, &interleaved_turn, false, Some("u-owner"))
                .await
                .expect("build composed inline prompt blocks");
        assert_eq!(
            interleaved_blocks[0],
            AcpPromptBlock::Text {
                text:
                    "Custom system prompt\n\nRole instruction prefix\n\nInspect [Image #1: ref.png]"
                        .to_string(),
            }
        );
        assert!(matches!(
            interleaved_blocks[1],
            AcpPromptBlock::Image { .. }
        ));
        assert_eq!(
            interleaved_blocks[3],
            AcpPromptBlock::Text {
                text: " carefully".to_string(),
            }
        );
    }

    #[tokio::test]
    async fn heals_mismatched_jpeg_as_png_across_inline_local_attachment_and_prepared_images() {
        let dir = tempfile::tempdir().unwrap();
        let ws = WorkspaceId("ws-qq".to_string());
        let sid = "sess-qq";
        let store = make_store(dir.path(), "m-1");
        let jpeg_bytes: &[u8] = &[
            0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
        ];
        let jpeg_b64 = STANDARD.encode(jpeg_bytes);
        let local_path = dir.path().join("qq.png");
        fs::write(&local_path, jpeg_bytes).unwrap();
        let mut bmp_bytes = vec![0u8; 26];
        bmp_bytes[0] = 0x42;
        bmp_bytes[1] = 0x4d;
        bmp_bytes[14..18].copy_from_slice(&40u32.to_le_bytes());
        let bmp_path = dir.path().join("legacy.bmp");
        fs::write(&bmp_path, &bmp_bytes).unwrap();

        let prepared = store
            .prepare_local_image(&PrepareLocalImageRequest {
                workspace_id: ws.clone(),
                session_id: SessionId(sid.to_string()),
                image_id: "qq-prepared".to_string(),
                source: LocalImageSource::Base64 {
                    base64: jpeg_b64.clone(),
                },
                file_name: "qq.png".to_string(),
                mime_type: "image/png".to_string(),
            })
            .expect("prepare mislabeled local image");
        assert_eq!(prepared.mime_type, "image/jpeg");

        let turn = make_turn(
            Some("u-owner"),
            "",
            vec![
                json!({
                    "type": "image",
                    "data": jpeg_b64,
                    "mimeType": "image/png"
                }),
                json!({
                    "type": "local_attachment",
                    "machineId": "m-1",
                    "path": local_path,
                    "kind": "image",
                    "fileName": "qq.png",
                    "mimeType": "image/png",
                    "sizeBytes": jpeg_bytes.len()
                }),
                json!({
                    "type": "image",
                    "imageId": prepared.image_id,
                    "localImageId": prepared.local_image_id,
                    "machineId": prepared.machine_id,
                    "transport": "local",
                    "mimeType": "image/png"
                }),
                json!({
                    "type": "local_attachment",
                    "machineId": "m-1",
                    "path": bmp_path,
                    "kind": "image",
                    "fileName": "legacy.bmp",
                    "mimeType": "image/bmp",
                    "sizeBytes": bmp_bytes.len()
                }),
            ],
        );
        let blocks = build_loro_prompt_blocks(&store, &ws, sid, &turn, false, Some("u-owner"))
            .await
            .expect("build healed image prompt blocks");

        let image_mimes: Vec<&str> = blocks
            .iter()
            .filter_map(|b| match b {
                AcpPromptBlock::Image { mime_type, .. } => Some(mime_type.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(image_mimes, vec!["image/jpeg", "image/jpeg", "image/jpeg"]);
        let link_mimes: Vec<Option<&str>> = blocks
            .iter()
            .filter_map(|b| match b {
                AcpPromptBlock::ResourceLink { mime_type, .. } => Some(mime_type.as_deref()),
                _ => None,
            })
            .collect();
        assert_eq!(
            link_mimes,
            vec![Some("image/jpeg"), Some("image/bmp"), Some("image/jpeg")]
        );
    }
}
