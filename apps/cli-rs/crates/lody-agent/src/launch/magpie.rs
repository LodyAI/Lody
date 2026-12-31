use lody_ports::{AcpFailure, AcpOp};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const MAGPIE_TOKEN: &str = "magpie-lody";
pub const MAGPIE_CODEX_SKILLS: [&str; 2] = ["magpie-skills", "magpie-setup"];
const MAX_CATALOG_BYTES: usize = 2 * 1024 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Deserialize)]
pub struct MagpieReasoningLevel {
    pub effort: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MagpieModalities {
    #[serde(default)]
    pub input: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MagpieModel {
    pub id: String,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub reasoning: Option<bool>,
    #[serde(default)]
    pub supported_reasoning_levels: Option<Vec<MagpieReasoningLevel>>,
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub max_output_tokens: Option<u64>,
    #[serde(default)]
    pub modalities: Option<MagpieModalities>,
}

impl MagpieModel {
    fn accepts_image_input(&self) -> bool {
        self.modalities
            .as_ref()
            .and_then(|m| m.input.as_ref())
            .is_some_and(|list| list.iter().any(|item| item == "image"))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MagpieOverlay {
    pub env: BTreeMap<String, String>,
    pub args: Vec<String>,
}

pub type MagpieModelsFetcher<'a> =
    &'a (dyn Fn(&str) -> Result<Vec<MagpieModel>, AcpFailure> + Send + Sync);

pub fn is_supported_magpie_target(agent_type: &str) -> bool {
    matches!(
        agent_type,
        "claude" | "codex" | "pi" | "deepseek" | "kimi" | "grok" | "bub"
    )
}

pub fn normalize_magpie_gateway(value: &str) -> Result<String, AcpFailure> {
    if value.len() > 256 {
        return Err(AcpFailure::LaunchConfig {
            agent_type: "magpie".to_string(),
            detail: "Invalid Magpie gateway".to_string(),
        });
    }
    let parsed = reqwest::Url::parse(value).map_err(|_| AcpFailure::LaunchConfig {
        agent_type: "magpie".to_string(),
        detail: "Magpie requires a local HTTP gateway".to_string(),
    })?;
    if parsed.scheme() != "http"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || !matches!(parsed.path(), "" | "/")
    {
        return Err(AcpFailure::LaunchConfig {
            agent_type: "magpie".to_string(),
            detail: "Magpie requires a local HTTP gateway".to_string(),
        });
    }
    let Some(host) = parsed.host_str() else {
        return Err(AcpFailure::LaunchConfig {
            agent_type: "magpie".to_string(),
            detail: "Magpie requires a local HTTP gateway".to_string(),
        });
    };
    if !matches!(host, "127.0.0.1" | "localhost" | "[::1]") {
        return Err(AcpFailure::LaunchConfig {
            agent_type: "magpie".to_string(),
            detail: "Magpie requires a local HTTP gateway".to_string(),
        });
    }
    Ok(value.trim_end_matches('/').to_string())
}

pub fn validate_magpie_models(models: Vec<MagpieModel>) -> Result<Vec<MagpieModel>, AcpFailure> {
    if models.is_empty() || models.len() > 2048 {
        return Err(AcpFailure::LaunchConfig {
            agent_type: "magpie".to_string(),
            detail: "Magpie returned an invalid or empty model catalog".to_string(),
        });
    }
    let mut seen = BTreeSet::new();
    for model in &models {
        if model.id.is_empty()
            || model.id.len() > 256
            || model
                .id
                .chars()
                .any(|c| c.is_whitespace() || c.is_control())
        {
            return Err(AcpFailure::LaunchConfig {
                agent_type: "magpie".to_string(),
                detail: format!("Magpie returned invalid model id '{}'", model.id),
            });
        }
        if !seen.insert(model.id.clone()) {
            return Err(AcpFailure::LaunchConfig {
                agent_type: "magpie".to_string(),
                detail: "Magpie returned duplicate models".to_string(),
            });
        }
    }
    Ok(models)
}

#[derive(Deserialize)]
struct MagpieHello {
    name: String,
}

#[derive(Deserialize)]
struct MagpieCatalogEnvelope {
    data: Vec<MagpieModel>,
}

fn fetch_magpie_models_http(base: &str) -> Result<Vec<MagpieModel>, AcpFailure> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| AcpFailure::TransportIo {
            operation: "magpie_runtime".to_string(),
            detail: e.to_string(),
        })?;
    let base_owned = base.to_string();
    rt.block_on(async move {
        let client = reqwest::Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| AcpFailure::TransportIo {
                operation: "magpie_http".to_string(),
                detail: e.to_string(),
            })?;

        let read_bounded = |url: String| {
            let client = client.clone();
            async move {
                let resp = client
                    .get(&url)
                    .header("authorization", format!("Bearer {MAGPIE_TOKEN}"))
                    .send()
                    .await
                    .map_err(|e| AcpFailure::TransportIo {
                        operation: "magpie_gateway".to_string(),
                        detail: format!("Magpie gateway unavailable: {e}"),
                    })?;
                if !resp.status().is_success() {
                    return Err(AcpFailure::TransportIo {
                        operation: "magpie_gateway".to_string(),
                        detail: format!("Magpie gateway returned HTTP {}", resp.status()),
                    });
                }
                let bytes = resp.bytes().await.map_err(|e| AcpFailure::TransportIo {
                    operation: "magpie_gateway".to_string(),
                    detail: e.to_string(),
                })?;
                if bytes.len() > MAX_CATALOG_BYTES {
                    return Err(AcpFailure::LaunchConfig {
                        agent_type: "magpie".to_string(),
                        detail: "Magpie catalog is too large".to_string(),
                    });
                }
                Ok(bytes)
            }
        };

        let hello_bytes = read_bounded(format!("{base_owned}/api/hello")).await?;
        let hello: MagpieHello =
            serde_json::from_slice(&hello_bytes).map_err(|_| AcpFailure::LaunchConfig {
                agent_type: "magpie".to_string(),
                detail: "The local endpoint is not Magpie".to_string(),
            })?;
        if hello.name != "magpie" {
            return Err(AcpFailure::LaunchConfig {
                agent_type: "magpie".to_string(),
                detail: "The local endpoint is not Magpie".to_string(),
            });
        }

        let catalog_bytes = read_bounded(format!("{base_owned}/v1/models")).await?;
        let catalog: MagpieCatalogEnvelope =
            serde_json::from_slice(&catalog_bytes).map_err(|_| AcpFailure::LaunchConfig {
                agent_type: "magpie".to_string(),
                detail: "Magpie returned an invalid or empty model catalog".to_string(),
            })?;
        validate_magpie_models(catalog.data)
    })
}

pub fn magpie_gateway_hash(base: &str) -> String {
    hex::encode(Sha256::digest(base.as_bytes()))[..12].to_string()
}

fn magpie_profile_directory(root: &Path, base: &str, agent: &str) -> PathBuf {
    let key = &hex::encode(Sha256::digest(base.as_bytes()))[..24];
    root.join(key).join(agent)
}

fn write_magpie_file_atomic(path: &Path, contents: &str) -> Result<(), AcpFailure> {
    let parent = path.parent().ok_or_else(|| AcpFailure::TransportIo {
        operation: "magpie_profile_write".to_string(),
        detail: "missing parent directory".to_string(),
    })?;
    fs::create_dir_all(parent).map_err(|e| AcpFailure::TransportIo {
        operation: "magpie_profile_dir".to_string(),
        detail: e.to_string(),
    })?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(|e| AcpFailure::TransportIo {
        operation: "magpie_profile_tmp".to_string(),
        detail: e.to_string(),
    })?;
    tmp.write_all(contents.as_bytes())
        .map_err(|e| AcpFailure::TransportIo {
            operation: "magpie_profile_write".to_string(),
            detail: e.to_string(),
        })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        drop(fs::set_permissions(
            tmp.path(),
            fs::Permissions::from_mode(0o600),
        ));
    }
    tmp.persist(path).map_err(|e| AcpFailure::TransportIo {
        operation: "magpie_profile_rename".to_string(),
        detail: e.error.to_string(),
    })?;
    Ok(())
}

fn toml_quote(value: &str) -> String {
    serde_json::to_string(value)
        .unwrap_or_else(|_| "\"\"".to_string())
        .replace('\u{007f}', "\\u007f")
}

fn toml_string_array(values: &[String]) -> String {
    let items: Vec<String> = values.iter().map(|v| toml_quote(v)).collect();
    format!("[{}]", items.join(", "))
}

const PI_THINKING_LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/// Project Magpie's reasoning levels onto Pi's ladder; null hides an unsupported level.
fn build_magpie_pi_thinking_level_map(m: &MagpieModel) -> Option<Value> {
    let levels = m.supported_reasoning_levels.as_deref()?;
    if levels.is_empty() {
        return None;
    }
    let supported: BTreeSet<&str> = levels
        .iter()
        .filter_map(|level| match level.effort.as_str() {
            "none" => Some("off"),
            effort if PI_THINKING_LEVELS.contains(&effort) && effort != "off" => Some(effort),
            _ => None,
        })
        .collect();
    let map = PI_THINKING_LEVELS
        .iter()
        .map(|level| {
            let mapped = if supported.contains(level) {
                let value = if *level == "off" { "none" } else { *level };
                Value::String(value.to_string())
            } else {
                Value::Null
            };
            ((*level).to_string(), mapped)
        })
        .collect();
    Some(Value::Object(map))
}

pub fn build_magpie_pi_catalog(gateway: &str, models: &[MagpieModel]) -> Value {
    let entries: Vec<Value> = models
        .iter()
        .map(|m| {
            let input = if m.accepts_image_input() {
                vec!["text", "image"]
            } else {
                vec!["text"]
            };
            let mut entry = json!({
                "id": m.id,
                "name": m.display_name.as_deref().unwrap_or(&m.id),
                "reasoning": m.reasoning.unwrap_or(false),
                "input": input,
                "contextWindow": m.context_window.unwrap_or(128_000),
                "maxTokens": m.max_output_tokens.unwrap_or(8_192),
                "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
            });
            if let Some(thinking_level_map) = build_magpie_pi_thinking_level_map(m) {
                entry["thinkingLevelMap"] = thinking_level_map;
            }
            entry
        })
        .collect();
    json!({
        "providers": {
            "magpie": {
                "baseUrl": format!("{gateway}/v1"),
                "api": "openai-completions",
                "apiKey": MAGPIE_TOKEN,
                "models": entries,
            }
        }
    })
}

pub fn build_magpie_kimi_config(gateway: &str, models: &[MagpieModel]) -> String {
    let first_id = models.first().map(|m| m.id.as_str()).unwrap_or("");
    let mut lines = vec![
        format!(
            "default_model = {}",
            toml_quote(&format!("magpie/{first_id}"))
        ),
        "[providers.magpie]".to_string(),
        "type = \"kimi\"".to_string(),
        format!("base_url = {}", toml_quote(&format!("{gateway}/v1"))),
        format!("api_key = {}", toml_quote(MAGPIE_TOKEN)),
    ];
    for m in models {
        let efforts: Vec<String> = m
            .supported_reasoning_levels
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .map(|l| l.effort.clone())
            .filter(|e| !e.is_empty() && e != "none")
            .collect();
        let mut caps = vec!["tool_use".to_string()];
        if m.accepts_image_input() {
            caps.push("image_in".to_string());
        }
        if m.reasoning.unwrap_or(false) || !efforts.is_empty() {
            caps.push("thinking".to_string());
        }
        lines.push(format!(
            "[models.{}]",
            toml_quote(&format!("magpie/{}", m.id))
        ));
        lines.push("provider = \"magpie\"".to_string());
        lines.push(format!("model = {}", toml_quote(&m.id)));
        lines.push(format!(
            "display_name = {}",
            toml_quote(m.display_name.as_deref().unwrap_or(&m.id))
        ));
        lines.push(format!(
            "max_context_size = {}",
            m.context_window.unwrap_or(128_000)
        ));
        lines.push(format!(
            "max_output_size = {}",
            m.max_output_tokens.unwrap_or(8_192)
        ));
        lines.push(format!("capabilities = {}", toml_string_array(&caps)));
        if !efforts.is_empty() {
            let default_effort = if efforts.iter().any(|e| e == "medium") {
                "medium"
            } else {
                efforts[0].as_str()
            };
            lines.push(format!("support_efforts = {}", toml_string_array(&efforts)));
            lines.push(format!("default_effort = {}", toml_quote(default_effort)));
        }
    }
    lines.push(String::new());
    lines.join("\n")
}

pub fn build_magpie_grok_config(gateway: &str, models: &[MagpieModel]) -> String {
    const GROK_EFFORTS: [&str; 7] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
    let first_id = models.first().map(|m| m.id.as_str()).unwrap_or("");
    let image_id = models
        .iter()
        .find(|m| m.accepts_image_input())
        .map(|m| m.id.as_str())
        .unwrap_or(first_id);
    let allowed: Vec<String> = models.iter().map(|m| format!("magpie/{}", m.id)).collect();
    let mut lines = vec![
        "[models]".to_string(),
        format!("default = {}", toml_quote(&format!("magpie/{first_id}"))),
        format!("allowed_models = {}", toml_string_array(&allowed)),
        format!(
            "session_summary = {}",
            toml_quote(&format!("magpie/{first_id}"))
        ),
        format!(
            "prompt_suggestion = {}",
            toml_quote(&format!("magpie/{first_id}"))
        ),
        format!("web_search = {}", toml_quote(&format!("magpie/{first_id}"))),
        format!(
            "image_description = {}",
            toml_quote(&format!("magpie/{image_id}"))
        ),
        "[features]".to_string(),
        "campaigns = false".to_string(),
    ];
    for m in models {
        let efforts: Vec<String> = m
            .supported_reasoning_levels
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .map(|l| l.effort.clone())
            .filter(|e| GROK_EFFORTS.contains(&e.as_str()))
            .collect();
        lines.push(format!(
            "[model.{}]",
            toml_quote(&format!("magpie/{}", m.id))
        ));
        lines.push(format!("model = {}", toml_quote(&m.id)));
        lines.push(format!(
            "name = {}",
            toml_quote(m.display_name.as_deref().unwrap_or(&m.id))
        ));
        lines.push(format!(
            "base_url = {}",
            toml_quote(&format!("{gateway}/v1"))
        ));
        lines.push(format!("api_key = {}", toml_quote(MAGPIE_TOKEN)));
        lines.push("api_backend = \"chat_completions\"".to_string());
        lines.push(format!(
            "context_window = {}",
            m.context_window.unwrap_or(128_000)
        ));
        lines.push(format!(
            "max_completion_tokens = {}",
            m.max_output_tokens.unwrap_or(8_192)
        ));
        if !efforts.is_empty() {
            lines.push(format!(
                "reasoning_efforts = {}",
                toml_string_array(&efforts)
            ));
        }
    }
    lines.push(String::new());
    lines.join("\n")
}

fn sync_codex_magpie_skills(profile_dir: &Path, home_dir: Option<&Path>) {
    let Some(home) = home_dir else {
        return;
    };
    let skills_dir = profile_dir.join("skills");
    for name in MAGPIE_CODEX_SKILLS {
        let native = home.join(".codex").join("skills").join(name);
        let destination = skills_dir.join(name);
        if destination.exists() || !native.join("SKILL.md").is_file() {
            continue;
        }
        if fs::create_dir_all(&skills_dir).is_err() {
            return;
        }
        #[cfg(unix)]
        {
            drop(std::os::unix::fs::symlink(&native, &destination));
        }
        #[cfg(windows)]
        {
            drop(std::os::windows::fs::symlink_dir(&native, &destination));
        }
    }
}

pub fn prepare_magpie_runtime(
    agent_type: &str,
    gateway: &str,
    data_dir: &Path,
    home_dir: Option<&Path>,
    fetcher: Option<MagpieModelsFetcher<'_>>,
) -> Result<MagpieOverlay, AcpFailure> {
    let base = normalize_magpie_gateway(gateway)?;
    if !is_supported_magpie_target(agent_type) {
        return Err(AcpFailure::Unsupported(AcpOp::Magpie {
            agent_type: agent_type.to_string(),
        }));
    }
    let models = match fetcher {
        Some(f) => validate_magpie_models(f(&base)?)?,
        None => fetch_magpie_models_http(&base)?,
    };
    let first = &models[0];
    let mut env = BTreeMap::new();
    let mut args = Vec::new();

    match agent_type {
        "claude" => {
            let model_ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
            env.insert("ANTHROPIC_BASE_URL".to_string(), base);
            env.insert("ANTHROPIC_AUTH_TOKEN".to_string(), MAGPIE_TOKEN.to_string());
            env.insert("ANTHROPIC_MODEL".to_string(), first.id.clone());
            env.insert(
                "CLAUDE_MODEL_CONFIG".to_string(),
                json!({ "availableModels": model_ids }).to_string(),
            );
        }
        "deepseek" => {
            env.insert("DEEPSEEK_BASE_URL".to_string(), format!("{base}/v1"));
            env.insert("DEEPSEEK_API_KEY".to_string(), MAGPIE_TOKEN.to_string());
        }
        "bub" => {
            env.insert("BUB_MODEL".to_string(), format!("openai:{}", first.id));
            env.insert(
                "BUB_MAX_TOKENS".to_string(),
                first.max_output_tokens.unwrap_or(8_192).to_string(),
            );
            env.insert("BUB_API_BASE".to_string(), format!("{base}/v1"));
            env.insert("BUB_API_KEY".to_string(), MAGPIE_TOKEN.to_string());
            env.insert("BUB_PROVIDERS".to_string(), "{}".to_string());
            env.insert("BUB_FALLBACK_MODELS".to_string(), "[]".to_string());
        }
        "kimi" => {
            let dir = magpie_profile_directory(&data_dir.join("magpie"), &base, "kimi");
            write_magpie_file_atomic(
                &dir.join("config.toml"),
                &build_magpie_kimi_config(&base, &models),
            )?;
            env.insert(
                "KIMI_CODE_HOME".to_string(),
                dir.to_string_lossy().into_owned(),
            );
            env.insert("KIMI_MODEL_NAME".to_string(), String::new());
        }
        "grok" => {
            let dir = magpie_profile_directory(&data_dir.join("magpie"), &base, "grok");
            write_magpie_file_atomic(
                &dir.join("config.toml"),
                &build_magpie_grok_config(&base, &models),
            )?;
            env.insert("GROK_HOME".to_string(), dir.to_string_lossy().into_owned());
            env.insert("GROK_CONFIG".to_string(), "{}".to_string());
            env.insert(
                "GROK_DEFAULT_MODEL".to_string(),
                format!("magpie/{}", first.id),
            );
            env.insert(
                "GROK_WEB_SEARCH_MODEL".to_string(),
                format!("magpie/{}", first.id),
            );
        }
        "pi" => {
            let dir = magpie_profile_directory(&data_dir.join("magpie"), &base, "pi");
            let catalog_str = serde_json::to_string(&build_magpie_pi_catalog(&base, &models))
                .map_err(|e| AcpFailure::LaunchConfig {
                    agent_type: "pi".to_string(),
                    detail: e.to_string(),
                })?;
            write_magpie_file_atomic(&dir.join("models.json"), &catalog_str)?;
            env.insert(
                "PI_CODING_AGENT_DIR".to_string(),
                dir.to_string_lossy().into_owned(),
            );
            args.push("--provider".to_string());
            args.push("magpie".to_string());
            args.push("--model".to_string());
            args.push(first.id.clone());
        }
        "codex" => {
            let dir = magpie_profile_directory(&data_dir.join("magpie"), &base, "codex");
            fs::create_dir_all(&dir).map_err(|e| AcpFailure::TransportIo {
                operation: "magpie_codex_dir".to_string(),
                detail: e.to_string(),
            })?;
            sync_codex_magpie_skills(&dir, home_dir);
            let config = json!({
                "model_provider": "magpie",
                "model": first.id,
                "model_providers": {
                    "magpie": {
                        "name": "Magpie",
                        "base_url": format!("{base}/v1"),
                        "model_catalog_url": format!("{base}/v1/codex/models?agent=lody"),
                        "env_key": "OPENAI_API_KEY",
                        "wire_api": "responses",
                        "requires_openai_auth": false,
                        "supports_websockets": true,
                    }
                }
            })
            .to_string();
            env.insert("CODEX_HOME".to_string(), dir.to_string_lossy().into_owned());
            env.insert("OPENAI_API_KEY".to_string(), MAGPIE_TOKEN.to_string());
            env.insert("MODEL_PROVIDER".to_string(), "magpie".to_string());
            env.insert("CODEX_CONFIG".to_string(), config.clone());
            env.insert("LODY_CODEX_PROFILE_CONFIG".to_string(), config);
        }
        _ => {
            return Err(AcpFailure::Unsupported(AcpOp::Magpie {
                agent_type: agent_type.to_string(),
            }));
        }
    }

    Ok(MagpieOverlay { env, args })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(
        id: &str,
        supported_reasoning_levels: Option<Vec<MagpieReasoningLevel>>,
    ) -> MagpieModel {
        MagpieModel {
            id: id.to_string(),
            display_name: Some("Test model".to_string()),
            reasoning: Some(true),
            supported_reasoning_levels,
            context_window: Some(64_000),
            max_output_tokens: Some(4_096),
            modalities: None,
        }
    }

    fn levels(efforts: &[&str]) -> Option<Vec<MagpieReasoningLevel>> {
        Some(
            efforts
                .iter()
                .map(|effort| MagpieReasoningLevel {
                    effort: (*effort).to_string(),
                })
                .collect(),
        )
    }

    #[test]
    fn pi_catalog_projects_magpie_reasoning_levels_to_thinking_level_map() {
        let catalog = build_magpie_pi_catalog(
            "http://127.0.0.1:3425",
            &[
                model(
                    "none-low-high-max/model",
                    levels(&["none", "low", "high", "max"]),
                ),
                model(
                    "tiers/model",
                    levels(&["low", "medium", "high", "xhigh", "max"]),
                ),
                model("vendor-words/model", levels(&["light", "max"])),
                model("empty/model", Some(Vec::new())),
                model("absent/model", None),
            ],
        );
        let models = &catalog["providers"]["magpie"]["models"];
        assert_eq!(
            models[0]["thinkingLevelMap"],
            json!({
                "off": "none",
                "minimal": null,
                "low": "low",
                "medium": null,
                "high": "high",
                "xhigh": null,
                "max": "max"
            })
        );
        assert_eq!(
            models[1]["thinkingLevelMap"],
            json!({
                "off": null,
                "minimal": null,
                "low": "low",
                "medium": "medium",
                "high": "high",
                "xhigh": "xhigh",
                "max": "max"
            })
        );
        assert_eq!(
            models[2]["thinkingLevelMap"],
            json!({
                "off": null,
                "minimal": null,
                "low": null,
                "medium": null,
                "high": null,
                "xhigh": null,
                "max": "max"
            })
        );
        assert!(models[3].get("thinkingLevelMap").is_none());
        assert!(models[4].get("thinkingLevelMap").is_none());
    }
}
