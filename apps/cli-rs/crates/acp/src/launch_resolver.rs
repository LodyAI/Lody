use crate::managed_runtime::{
    InFlightRegistry, install_acp_binary_deduped, query_acp_binary_status,
    target_manifest_version_for_agent,
};
use lody_ports::{
    AcpBinaryProgress, AgentConfigRecord, ManagedArtifactSource, PortError, PortErrorKind,
    PortResult,
};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct ResolvedAcpLaunch {
    pub command: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub source_version: String,
    pub agent_identity_key: String,
}

#[derive(Debug, Clone)]
pub struct ResolvedBuiltinAuthLaunch {
    pub command: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

fn trim_override(overrides: Option<&Value>, key: &str) -> Option<String> {
    overrides
        .and_then(|v| v.get(key))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn find_js_adapter_entry(adapter_file: &str) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        candidates.push(dir.join(adapter_file));
        if let Some(p1) = dir.parent() {
            candidates.push(p1.join(adapter_file));
            if let Some(p2) = p1.parent() {
                candidates.push(p2.join("cli").join("dist").join(adapter_file));
                candidates.push(p2.join("cli").join("dist-dev").join(adapter_file));
                if let Some(p3) = p2.parent() {
                    candidates.push(p3.join("cli").join("dist").join(adapter_file));
                    candidates.push(p3.join("cli").join("dist-dev").join(adapter_file));
                }
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("apps/cli/dist").join(adapter_file));
        candidates.push(cwd.join("apps/cli/dist-dev").join(adapter_file));
        candidates.push(cwd.join("dist").join(adapter_file));
        candidates.push(cwd.join("dist-dev").join(adapter_file));
    }
    candidates.into_iter().find(|p| p.exists())
}

fn ensure_managed_binary_for_launch(
    registry: &InFlightRegistry,
    source: &ManagedArtifactSource,
    install_root: &Path,
    proxy_url: Option<&str>,
    agent_type: &str,
    on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
) -> PortResult<(String, Option<String>)> {
    let st = query_acp_binary_status(install_root, agent_type);
    if st.status == "installed"
        && let Some(cmd) = st.command
    {
        if let Some(target_ver) = target_manifest_version_for_agent(agent_type)
            && st.version.as_deref() != Some(target_ver.as_str())
        {
            let bg_reg = registry.clone();
            let bg_source = source.clone();
            let bg_root = install_root.to_path_buf();
            let bg_proxy = proxy_url.map(ToOwned::to_owned);
            let bg_agent = agent_type.to_string();
            std::thread::spawn(move || {
                let noop = |_p: AcpBinaryProgress| {};
                let outcome = install_acp_binary_deduped(
                    &bg_reg,
                    &bg_source,
                    &bg_root,
                    bg_proxy.as_deref(),
                    &bg_agent,
                    &noop,
                );
                if !outcome.success {
                    lody_telemetry::tracing::warn!(
                        op = "acp.bg_binary_refresh",
                        agent_type = %bg_agent,
                        error = ?outcome.error,
                        "background ACP binary refresh failed"
                    );
                }
            });
        }
        return Ok((cmd, st.version));
    }
    let out = install_acp_binary_deduped(
        registry,
        source,
        install_root,
        proxy_url,
        agent_type,
        on_progress,
    );
    if out.success
        && let Some(cmd) = out.command
    {
        return Ok((cmd, out.version));
    }
    Err(PortError::new(
        PortErrorKind::Unavailable,
        out.error
            .unwrap_or_else(|| format!("Failed to prepare managed runtime for '{agent_type}'")),
    ))
}

pub(crate) fn resolve_acp_launch(
    registry: &InFlightRegistry,
    source: &ManagedArtifactSource,
    install_root: &Path,
    proxy_url: Option<&str>,
    config: &AgentConfigRecord,
    on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
) -> PortResult<ResolvedAcpLaunch> {
    let mut env = config.env.clone();
    let identity = format!("{}:{}", config.cli_type, config.agent_type);

    if config.cli_type == "custom" {
        let Some(custom) = &config.custom_acp else {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "Custom agent config '{}' is missing customAcp spec",
                    config.id
                ),
            ));
        };
        let source_version = format!(
            "custom:{}:{}",
            custom.command.to_string_lossy(),
            custom.args.join(" ")
        );
        return Ok(ResolvedAcpLaunch {
            command: custom.command.clone(),
            args: custom.args.clone(),
            env,
            source_version,
            agent_identity_key: identity,
        });
    }

    if config.cli_type == "registry" {
        return match config.agent_type.as_str() {
            "kimi" | "kimi-code" => Ok(ResolvedAcpLaunch {
                command: PathBuf::from("kimi"),
                args: vec!["acp".to_string()],
                env,
                source_version: format!("registry:{}:local", config.agent_type),
                agent_identity_key: identity,
            }),
            "dimcode" => Ok(ResolvedAcpLaunch {
                command: PathBuf::from("npx"),
                args: vec![
                    "-y".to_string(),
                    "dimcode@0.5.12".to_string(),
                    "acp".to_string(),
                ],
                env,
                source_version: "dimcode@0.5.12".to_string(),
                agent_identity_key: identity,
            }),
            other => Ok(ResolvedAcpLaunch {
                command: PathBuf::from(other),
                args: vec!["acp".to_string()],
                env,
                source_version: format!("registry:{other}:local"),
                agent_identity_key: identity,
            }),
        };
    }

    let overrides = config.runtime_overrides.as_ref();
    match config.agent_type.as_str() {
        "antigravity" => {
            let (cmd, ver) = match trim_override(overrides, "antigravityPath") {
                Some(p) => (p, None),
                None => ensure_managed_binary_for_launch(
                    registry,
                    source,
                    install_root,
                    proxy_url,
                    "antigravity",
                    on_progress,
                )?,
            };
            let mut args = vec![
                "acp".to_string(),
                "--process-per-session".to_string(),
                "--disable-telemetry".to_string(),
            ];
            if overrides
                .and_then(|o| o.get("antigravitySkipPermissions"))
                .and_then(Value::as_bool)
                == Some(true)
            {
                args.push("--dangerously-skip-permissions".to_string());
            }
            env.insert(
                "AGY_CLI_DISABLE_AUTO_UPDATE".to_string(),
                "true".to_string(),
            );
            Ok(ResolvedAcpLaunch {
                command: PathBuf::from(cmd),
                args,
                env,
                source_version: format!(
                    "builtin-antigravity:{}",
                    ver.as_deref().unwrap_or("override")
                ),
                agent_identity_key: identity,
            })
        }
        "kimi" => {
            let (cmd, ver, is_override) = match trim_override(overrides, "kimiPath") {
                Some(p) => (p, None, true),
                None => {
                    let (c, v) = ensure_managed_binary_for_launch(
                        registry,
                        source,
                        install_root,
                        proxy_url,
                        "kimi",
                        on_progress,
                    )?;
                    (c, v, false)
                }
            };
            env.insert("KIMI_CODE_NO_AUTO_UPDATE".to_string(), "1".to_string());
            if is_override {
                Ok(ResolvedAcpLaunch {
                    command: PathBuf::from(cmd),
                    args: vec!["acp".to_string()],
                    env,
                    source_version: "builtin-kimi:override".to_string(),
                    agent_identity_key: identity,
                })
            } else {
                Ok(ResolvedAcpLaunch {
                    command: PathBuf::from("node"),
                    args: vec![cmd, "acp".to_string()],
                    env,
                    source_version: format!("builtin-kimi:{}", ver.as_deref().unwrap_or("managed")),
                    agent_identity_key: identity,
                })
            }
        }
        "pi" => {
            let (cmd, ver) = ensure_managed_binary_for_launch(
                registry,
                source,
                install_root,
                proxy_url,
                "pi",
                on_progress,
            )?;
            let pi_path = trim_override(overrides, "piPath").unwrap_or_default();
            env.insert("LODY_PI_PATH".to_string(), pi_path);
            let mut args = vec![cmd];
            if let Some(exts) = overrides
                .and_then(|o| o.get("piExtensions"))
                .and_then(Value::as_array)
            {
                for ext in exts.iter().filter_map(Value::as_str) {
                    args.push("-e".to_string());
                    args.push(ext.to_string());
                }
            }
            Ok(ResolvedAcpLaunch {
                command: PathBuf::from("node"),
                args,
                env,
                source_version: format!("builtin-pi:{}", ver.as_deref().unwrap_or("managed")),
                agent_identity_key: identity,
            })
        }
        "minimax" | "minimax-code" => {
            let Some(adapter_entry) = find_js_adapter_entry("minimax-acp.js") else {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "Bundled ACP adapter 'minimax-acp.js' not found alongside lody binary or apps/cli/dist",
                ));
            };
            if let Some(p) = trim_override(overrides, "minimaxPath") {
                env.insert("MINIMAX_CODE_PATH".to_string(), p);
            }
            Ok(ResolvedAcpLaunch {
                command: PathBuf::from("node"),
                args: vec![adapter_entry.to_string_lossy().into_owned()],
                env,
                source_version: "builtin-minimax:bundled".to_string(),
                agent_identity_key: identity,
            })
        }
        "codex" | "claude" | "grok" | "devin" => {
            let (adapter_file, override_key, exe_env_key) = match config.agent_type.as_str() {
                "codex" => ("codex-acp.js", "codexPath", "CODEX_PATH"),
                "claude" => ("claude-acp.js", "claudePath", "CLAUDE_CODE_EXECUTABLE"),
                "grok" => ("grok-acp.js", "grokPath", "GROK_PATH"),
                _ => ("devin-acp.js", "devinPath", "DEVIN_PATH"),
            };
            let Some(adapter_entry) = find_js_adapter_entry(adapter_file) else {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    format!(
                        "Bundled ACP adapter '{adapter_file}' not found alongside lody binary or apps/cli/dist"
                    ),
                ));
            };
            let (bin_cmd, ver) = match trim_override(overrides, override_key) {
                Some(p) => (p, None),
                None => ensure_managed_binary_for_launch(
                    registry,
                    source,
                    install_root,
                    proxy_url,
                    &config.agent_type,
                    on_progress,
                )?,
            };
            env.insert(exe_env_key.to_string(), bin_cmd);
            if config.agent_type == "grok" {
                env.insert("GROK_DISABLE_AUTOUPDATER".to_string(), "1".to_string());
            }
            Ok(ResolvedAcpLaunch {
                command: PathBuf::from("node"),
                args: vec![adapter_entry.to_string_lossy().into_owned()],
                env,
                source_version: format!(
                    "builtin-{}-acp:{}",
                    config.agent_type,
                    ver.as_deref().unwrap_or("managed")
                ),
                agent_identity_key: identity,
            })
        }
        "bub" => Ok(ResolvedAcpLaunch {
            command: PathBuf::from("bub"),
            args: vec!["acp".to_string()],
            env,
            source_version: "builtin-bub:1".to_string(),
            agent_identity_key: identity,
        }),
        "dimcode" => {
            env.insert("DIMCODE_DISABLE_AUTOUPDATE".to_string(), "1".to_string());
            env.insert("DIMCODE_AUTOUPDATE".to_string(), "0".to_string());
            Ok(ResolvedAcpLaunch {
                command: PathBuf::from("dimcode"),
                args: vec!["acp".to_string()],
                env,
                source_version: "builtin-dimcode:1".to_string(),
                agent_identity_key: identity,
            })
        }
        other => Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("Unsupported builtin ACP agent type: {other}"),
        )),
    }
}

pub(crate) fn resolve_builtin_auth_launch(
    registry: &InFlightRegistry,
    source: &ManagedArtifactSource,
    install_root: &Path,
    proxy_url: Option<&str>,
    config: &AgentConfigRecord,
    on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
) -> PortResult<Option<ResolvedBuiltinAuthLaunch>> {
    if config.cli_type != "builtin" {
        return Ok(None);
    }
    let overrides = config.runtime_overrides.as_ref();
    let mut env = config.env.clone();
    match config.agent_type.as_str() {
        "codex" => {
            let (cmd, _) = match trim_override(overrides, "codexPath") {
                Some(p) => (p, None),
                None => ensure_managed_binary_for_launch(
                    registry,
                    source,
                    install_root,
                    proxy_url,
                    "codex",
                    on_progress,
                )?,
            };
            Ok(Some(ResolvedBuiltinAuthLaunch {
                command: PathBuf::from(cmd),
                args: vec!["login".to_string(), "--device-auth".to_string()],
                env,
            }))
        }
        "claude" => {
            let (cmd, _) = match trim_override(overrides, "claudePath") {
                Some(p) => (p, None),
                None => ensure_managed_binary_for_launch(
                    registry,
                    source,
                    install_root,
                    proxy_url,
                    "claude",
                    on_progress,
                )?,
            };
            Ok(Some(ResolvedBuiltinAuthLaunch {
                command: PathBuf::from(cmd),
                args: vec![
                    "auth".to_string(),
                    "login".to_string(),
                    "--claudeai".to_string(),
                ],
                env,
            }))
        }
        "antigravity" => {
            let (cmd, _) = match trim_override(overrides, "antigravityPath") {
                Some(p) => (p, None),
                None => ensure_managed_binary_for_launch(
                    registry,
                    source,
                    install_root,
                    proxy_url,
                    "antigravity",
                    on_progress,
                )?,
            };
            env.insert(
                "AGY_CLI_DISABLE_AUTO_UPDATE".to_string(),
                "true".to_string(),
            );
            Ok(Some(ResolvedBuiltinAuthLaunch {
                command: PathBuf::from(cmd),
                args: vec![
                    "acp".to_string(),
                    "--login".to_string(),
                    "--disable-telemetry".to_string(),
                ],
                env,
            }))
        }
        "kimi" => {
            let (cmd, _, is_override) = match trim_override(overrides, "kimiPath") {
                Some(p) => (p, None, true),
                None => {
                    let (c, v) = ensure_managed_binary_for_launch(
                        registry,
                        source,
                        install_root,
                        proxy_url,
                        "kimi",
                        on_progress,
                    )?;
                    (c, v, false)
                }
            };
            env.insert("KIMI_CODE_NO_AUTO_UPDATE".to_string(), "1".to_string());
            if is_override {
                Ok(Some(ResolvedBuiltinAuthLaunch {
                    command: PathBuf::from(cmd),
                    args: vec!["acp".to_string(), "--login".to_string()],
                    env,
                }))
            } else {
                Ok(Some(ResolvedBuiltinAuthLaunch {
                    command: PathBuf::from("node"),
                    args: vec![cmd, "acp".to_string(), "--login".to_string()],
                    env,
                }))
            }
        }
        "grok" => {
            let (cmd, _) = match trim_override(overrides, "grokPath") {
                Some(p) => (p, None),
                None => ensure_managed_binary_for_launch(
                    registry,
                    source,
                    install_root,
                    proxy_url,
                    "grok",
                    on_progress,
                )?,
            };
            env.insert("GROK_DISABLE_AUTOUPDATER".to_string(), "1".to_string());
            Ok(Some(ResolvedBuiltinAuthLaunch {
                command: PathBuf::from(cmd),
                args: vec!["login".to_string(), "--device-auth".to_string()],
                env,
            }))
        }
        _ => Ok(None),
    }
}
