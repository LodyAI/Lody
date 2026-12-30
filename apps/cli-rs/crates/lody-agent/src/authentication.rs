use crate::NoopAcpEventSink;
use crate::launch::builtin::{ResolvedBuiltinAuthLaunch, resolve_builtin_auth_launch};
use crate::launch::env_pipeline;
use crate::launch::{LaunchRequest, resolve as resolve_acp_launch};
use crate::managed_runtime::InFlightRegistry;
use crate::protocol::ProtocolVersionCache;
use crate::session::handshake::{NegotiateOptions, negotiate};
use crate::session::process::{
    ProcessSupervisor, STDERR_JOIN_TIMEOUT, SignalOnDrop, apply_child_env, cleanup_standalone_pgid,
    graceful_shutdown_standalone_child, wait_done_signal,
};
use crate::session::reader::{
    BoundedLine, ReaderCallbacks, read_bounded_line, spawn_stdout_reader,
};
use crate::session::rpc::RpcChannel;
use crate::session::{ConnEvent, ConnState};
use lody_ports::{
    AcpAuthMethodSummary, AcpAuthenticateAction, AcpAuthenticateOutcome, AcpAuthenticateRequest,
    AcpAuthenticationProgress, AcpBinaryProgress, AcpFailure, AcpProtocolVersion,
    AgentConfigRecord, ClockPort, IdGeneratorPort, ManagedArtifactSource, PortError, PortErrorKind,
    PortResult, SequentialIdGenerator, VirtualClock,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{BufReader, Read, Write};
use std::path::Path;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

#[cfg(target_os = "linux")]
const LINUX_DESKTOP_BROWSER_ENV_KEYS: &[&str] = &[
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XDG_CURRENT_DESKTOP",
    "DESKTOP_SESSION",
    "KDE_FULL_SESSION",
    "GNOME_DESKTOP_SESSION_ID",
    "MATE_DESKTOP_SESSION_ID",
];

#[cfg(target_os = "linux")]
const LINUX_XDG_OPEN_SHIM: &str = "#!/bin/sh\nexit 1\n";

#[cfg(target_os = "macos")]
const DARWIN_OPEN_SHIM: &str = "#!/bin/sh\nfor arg in \"$@\"; do\n  case \"$arg\" in\n    http://*|https://*) exit 1 ;;\n  esac\ndone\nexec /usr/bin/open \"$@\"\n";

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn create_browser_shim_dir() -> std::io::Result<tempfile::TempDir> {
    use std::os::unix::fs::OpenOptionsExt;
    let dir = tempfile::Builder::new()
        .prefix("lody-auth-nobrowser-")
        .tempdir()?;
    #[cfg(target_os = "linux")]
    let (name, script) = ("xdg-open", LINUX_XDG_OPEN_SHIM);
    #[cfg(target_os = "macos")]
    let (name, script) = ("open", DARWIN_OPEN_SHIM);
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o700)
        .open(dir.path().join(name))?;
    file.write_all(script.as_bytes())?;
    Ok(dir)
}

/// Holds a sanitized authentication child environment together with its
/// temporary browser-opener shim directory (RAII-cleaned on drop).
#[must_use = "holds the temporary browser-suppression shim directory until the auth child exits"]
struct SuppressedBrowserEnv {
    env: BTreeMap<String, String>,
    removed_keys: Vec<&'static str>,
    _shim_dir: Option<tempfile::TempDir>,
}

impl SuppressedBrowserEnv {
    fn from_env(mut env: BTreeMap<String, String>) -> Self {
        env.retain(|k, _| !k.eq_ignore_ascii_case("BROWSER"));
        env.insert("BROWSER".to_string(), "none".to_string());

        #[cfg(target_os = "linux")]
        let removed_keys = LINUX_DESKTOP_BROWSER_ENV_KEYS.to_vec();
        #[cfg(not(target_os = "linux"))]
        let removed_keys = Vec::new();
        for &key in &removed_keys {
            env.remove(key);
        }

        #[cfg(any(target_os = "linux", target_os = "macos"))]
        let shim_dir = env
            .keys()
            .find(|k| k.eq_ignore_ascii_case("PATH"))
            .cloned()
            .and_then(|path_key| {
                let existing = env.get(&path_key).cloned().unwrap_or_default();
                let dir = create_browser_shim_dir().debug_on_err("acp_auth.browser_shim")?;
                let next_path = if existing.is_empty() {
                    dir.path().display().to_string()
                } else {
                    format!(
                        "{}{}{existing}",
                        dir.path().display(),
                        env_pipeline::path_delimiter()
                    )
                };
                env.insert(path_key, next_path);
                Some(dir)
            });
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        let shim_dir = None;

        Self {
            env,
            removed_keys,
            _shim_dir: shim_dir,
        }
    }

    fn remove_env(&mut self, key: &'static str) {
        self.env.remove(key);
        self.removed_keys.push(key);
    }

    fn env(&self) -> &BTreeMap<String, String> {
        &self.env
    }

    fn removed_keys(&self) -> &[&'static str] {
        &self.removed_keys
    }

    fn apply_to_command(&self, cmd: &mut Command) {
        apply_child_env(cmd, &self.env, &self.removed_keys);
    }
}

#[derive(Debug, Clone)]
enum InteractionReply {
    Accept {
        method_id: Option<String>,
        content: Option<Value>,
    },
    Decline,
    Cancel,
}

struct PendingInteraction {
    id: String,
    reply: Option<InteractionReply>,
}

struct ActiveAuthHandle {
    agent_type: String,
    cancelled: AtomicBool,
    stdin: Mutex<Option<ChildStdin>>,
    accepts_code: AtomicBool,
    code_submitted: AtomicBool,
    interaction: Mutex<Option<PendingInteraction>>,
    interaction_cv: Condvar,
}

impl ActiveAuthHandle {
    fn new(agent_type: String) -> Arc<Self> {
        Arc::new(Self {
            agent_type,
            cancelled: AtomicBool::new(false),
            stdin: Mutex::new(None),
            accepts_code: AtomicBool::new(false),
            code_submitted: AtomicBool::new(false),
            interaction: Mutex::new(None),
            interaction_cv: Condvar::new(),
        })
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        {
            let mut slot = self.interaction.lock().expect("auth interaction lock");
            if let Some(pending) = slot.as_mut() {
                pending.reply = Some(InteractionReply::Cancel);
            }
            self.interaction_cv.notify_all();
        }
        let mut stdin_guard = self.stdin.lock().expect("auth stdin lock");
        drop(stdin_guard.take());
    }

    fn submit_code(&self, code: &str) -> bool {
        let trimmed = code.trim();
        if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.contains(['\r', '\n', '\0']) {
            return false;
        }
        let mut stdin_guard = self.stdin.lock().expect("auth stdin lock");
        if stdin_guard.is_some() {
            if !self.accepts_code.swap(false, Ordering::SeqCst) {
                return false;
            }
            if let Some(mut stdin) = stdin_guard.take() {
                self.code_submitted.store(true, Ordering::SeqCst);
                let line = format!("{trimmed}\n");
                return stdin
                    .write_all(line.as_bytes())
                    .and_then(|()| stdin.flush())
                    .is_ok();
            }
        }
        drop(stdin_guard);
        let mut slot = self.interaction.lock().expect("auth interaction lock");
        if let Some(pending) = slot.as_mut() {
            pending.reply = Some(InteractionReply::Accept {
                method_id: None,
                content: Some(json!({ "code": trimmed })),
            });
            self.interaction_cv.notify_all();
            return true;
        }
        false
    }

    fn submit_input(&self, interaction_id: &str, raw_input: &str) -> bool {
        let mut slot = self.interaction.lock().expect("auth interaction lock");
        let Some(pending) = slot.as_mut() else {
            return false;
        };
        if pending.id != interaction_id {
            return false;
        }
        let reply = if let Ok(parsed) = serde_json::from_str::<Value>(raw_input) {
            match parsed.get("action").and_then(Value::as_str) {
                Some("cancel") => InteractionReply::Cancel,
                Some("decline") => InteractionReply::Decline,
                Some("accept") => InteractionReply::Accept {
                    method_id: parsed
                        .get("methodId")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                    content: parsed.get("content").cloned(),
                },
                _ => InteractionReply::Accept {
                    method_id: parsed
                        .get("methodId")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                    content: Some(parsed),
                },
            }
        } else {
            InteractionReply::Accept {
                method_id: Some(raw_input.trim().to_string()),
                content: None,
            }
        };
        pending.reply = Some(reply);
        self.interaction_cv.notify_all();
        true
    }

    fn begin_interaction(&self, interaction_id: &str) -> bool {
        let mut slot = self.interaction.lock().expect("auth interaction lock");
        if slot.is_some() {
            return false;
        }
        *slot = Some(PendingInteraction {
            id: interaction_id.to_string(),
            reply: None,
        });
        true
    }

    fn wait_for_interaction(
        &self,
        interaction_id: &str,
        timeout: Duration,
        clock: &dyn ClockPort,
    ) -> InteractionReply {
        let mut slot = self.interaction.lock().expect("auth interaction lock");
        let already_registered = slot
            .as_ref()
            .is_some_and(|pending| pending.id == interaction_id);
        if !already_registered {
            *slot = Some(PendingInteraction {
                id: interaction_id.to_string(),
                reply: None,
            });
        }
        let timeout_ms = u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX);
        let deadline = clock.now_monotonic_ms().add_ms(timeout_ms);
        loop {
            if self.cancelled.load(Ordering::SeqCst) {
                *slot = None;
                return InteractionReply::Cancel;
            }
            if let Some(reply) = slot.as_mut().and_then(|p| p.reply.take()) {
                *slot = None;
                return reply;
            }
            let remaining_ms = deadline.elapsed_since(clock.now_monotonic_ms());
            if remaining_ms == 0 {
                *slot = None;
                return InteractionReply::Cancel;
            }
            let (guard, _) = self
                .interaction_cv
                .wait_timeout(
                    slot,
                    Duration::from_millis(remaining_ms).min(Duration::from_millis(250)),
                )
                .expect("auth interaction cv");
            slot = guard;
        }
    }
}

fn schema_to_authentication_form(schema: &Value) -> Option<Value> {
    let props = schema.get("properties")?.as_object()?;
    let required_set: std::collections::BTreeSet<&str> = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let mut fields = Vec::new();
    for (id, prop) in props {
        if id.trim().is_empty() {
            continue;
        }
        let label = prop
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id.as_str());
        let description = prop
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let titled_vals: Vec<Value> = prop
            .get("oneOf")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|opt| {
                        let val = opt
                            .get("const")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())?;
                        let opt_label = opt
                            .get("title")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or(val);
                        Some(json!({ "value": val, "label": opt_label }))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let enum_vals: Vec<Value> = if !titled_vals.is_empty() {
            titled_vals
        } else {
            prop.get("enum")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(|v| json!({ "value": v, "label": v }))
                        .collect()
                })
                .unwrap_or_default()
        };
        let meta = &prop["_meta"];
        let is_secret = meta["secret"] == true
            || meta["sensitive"] == true
            || meta[crate::extensions::lody_meta_keys::ELICITATION]["secret"] == true
            || meta["lody"]["elicitation"]["secret"] == true
            || matches!(
                prop.get("format").and_then(Value::as_str),
                Some("password" | "secret")
            )
            || prop.get("writeOnly").and_then(Value::as_bool) == Some(true);
        let field_type = if is_secret {
            "secret"
        } else if !enum_vals.is_empty() {
            "select"
        } else {
            "text"
        };
        // JSON Schema's `required` only means the key is present. `minLength: 0`
        // marks a text prompt whose provider accepts a blank answer.
        let allows_empty = prop.get("minLength").and_then(Value::as_u64) == Some(0);
        let mut field = serde_json::Map::new();
        field.insert("id".to_string(), json!(id));
        field.insert("type".to_string(), json!(field_type));
        field.insert("label".to_string(), json!(label));
        if let Some(d) = description {
            field.insert("description".to_string(), json!(d));
        }
        field.insert(
            "required".to_string(),
            json!(required_set.contains(id.as_str()) && !(field_type != "select" && allows_empty)),
        );
        if field_type != "secret"
            && let Some(def) = prop.get("default").and_then(Value::as_str)
        {
            field.insert("defaultValue".to_string(), json!(def));
        }
        if field_type == "select" {
            field.insert("options".to_string(), Value::Array(enum_vals));
        }
        fields.push(Value::Object(field));
    }
    if fields.is_empty() {
        return None;
    }
    let mut form = serde_json::Map::new();
    if let Some(t) = schema
        .get("title")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        form.insert("title".to_string(), json!(t));
    }
    if let Some(d) = schema
        .get("description")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        form.insert("description".to_string(), json!(d));
    }
    form.insert("fields".to_string(), Value::Array(fields));
    Some(Value::Object(form))
}

pub(crate) struct AcpAuthCoordinator {
    active: Mutex<BTreeMap<String, Arc<ActiveAuthHandle>>>,
    clock: Arc<dyn ClockPort>,
    ids: Arc<dyn IdGeneratorPort>,
}

impl Default for AcpAuthCoordinator {
    fn default() -> Self {
        Self {
            active: Mutex::new(BTreeMap::new()),
            clock: Arc::new(VirtualClock::default()),
            ids: Arc::new(SequentialIdGenerator::default()),
        }
    }
}

impl AcpAuthCoordinator {
    pub(crate) fn with_effects(clock: Arc<dyn ClockPort>, ids: Arc<dyn IdGeneratorPort>) -> Self {
        Self {
            active: Mutex::new(BTreeMap::new()),
            clock,
            ids,
        }
    }
}

fn base_progress(request_id: &str, agent_type: &str, status: &str) -> AcpAuthenticationProgress {
    AcpAuthenticationProgress {
        request_id: request_id.to_string(),
        agent_type: agent_type.to_string(),
        status: status.to_string(),
        stream: None,
        authorization_url: None,
        user_code: None,
        accepts_authorization_code: None,
        auth_methods: None,
        interaction_id: None,
        message: None,
        form: None,
        expires_in_seconds: None,
        runtime_name: None,
        runtime_phase: None,
        runtime_percent: None,
        output: None,
        error: None,
    }
}

fn is_allowed_auth_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    (lower.starts_with("https://") || lower.starts_with("http://")) && url.len() <= 8192
}

// Built-in CLIs print colored URLs and device codes on separate lines.
fn plain_terminal_text(line: &str) -> String {
    let mut chars = line.chars().peekable();
    let mut out = String::new();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.next() {
                Some('[') => {
                    for x in chars.by_ref() {
                        if ('@'..='~').contains(&x) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    while let Some(x) = chars.next() {
                        if x == '\x07' || (x == '\x1b' && chars.next_if_eq(&'\\').is_some()) {
                            break;
                        }
                    }
                }
                _ => {}
            }
        } else if !c.is_control() || c.is_whitespace() {
            out.push(c)
        }
    }
    out
}

fn extract_auth_url_from_line(agent: &str, line: &str) -> Option<String> {
    for (i, _) in line.match_indices("https://") {
        let raw = line[i..]
            .split(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>'))
            .next()?
            .trim_end_matches([')', ',', '.', ';']);
        let Ok(url) = reqwest::Url::parse(raw) else {
            continue;
        };
        if raw.len() > 8192 || !url.username().is_empty() || url.password().is_some() {
            continue;
        }
        let host = url.host_str().unwrap_or_default();
        let domain = |name: &str| host == name || host.ends_with(&format!(".{name}"));
        let path = url.path();
        let ok = match agent {
            "codex" => {
                host == "auth.openai.com"
                    && (path.starts_with("/codex/device") || path.starts_with("/oauth/authorize"))
            }
            "claude" => (domain("claude.ai") || domain("claude.com")) && path.contains("/oauth/"),
            "antigravity" => host == "accounts.google.com" && path == "/o/oauth2/auth",
            "grok" => {
                domain("accounts.x.ai")
                    && (path.starts_with("/oauth2/device") || path.starts_with("/device"))
            }
            "kimi" => {
                (domain("kimi.com") || domain("kimi.ai"))
                    && path.starts_with("/code/authorize_device")
            }
            _ => false,
        };
        if ok {
            return Some(url.to_string());
        }
    }
    None
}

pub(crate) fn extract_user_code_from_url_or_message(
    url: &str,
    message: Option<&str>,
) -> Option<String> {
    if let Some((_, query)) = url.split_once('?') {
        let query_only = query.split('#').next().unwrap_or(query);
        for pair in query_only.split('&') {
            if let Some((k, v)) = pair.split_once('=')
                && k == "user_code"
            {
                let decoded = percent_encoding::percent_decode_str(v).decode_utf8_lossy();
                let trimmed = decoded.trim();
                if !trimmed.is_empty() && trimmed.len() <= 128 {
                    return Some(trimmed.to_string());
                }
            }
        }
    }
    if let Some(msg) = message {
        return extract_user_code_from_line(msg);
    }
    None
}

fn extract_user_code_from_line(line: &str) -> Option<String> {
    line.split(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_')
        .find(|s| {
            s.split_once('-').is_some_and(|(a, b)| {
                a.len() == 4
                    && (4..=8).contains(&b.len())
                    && a.bytes()
                        .chain(b.bytes())
                        .all(|x| x.is_ascii_uppercase() || x.is_ascii_digit())
            })
        })
        .map(str::to_owned)
}

fn parse_expires_in_seconds(line: &str) -> Option<u64> {
    let lower = line.to_ascii_lowercase();
    let idx = lower.find("expires in ")?;
    let rest = lower[idx + "expires in ".len()..].trim_start();
    let digits_len = rest.bytes().take_while(u8::is_ascii_digit).count();
    if digits_len == 0 {
        return None;
    }
    let num = rest[..digits_len].parse::<u64>().ok()?;
    let unit = rest[digits_len..].trim_start();
    if unit.starts_with('s')
        && unit
            .as_bytes()
            .get(1)
            .is_none_or(|b| !b.is_ascii_alphanumeric())
    {
        return Some(num);
    }
    if unit.starts_with("minute") {
        return num.checked_mul(60);
    }
    None
}

fn is_agent_auth_method(method: &AcpAuthMethodSummary) -> bool {
    matches!(method.method_type.as_deref(), None | Some("agent"))
}

struct ActiveAuthGuard<'a> {
    active: &'a Mutex<BTreeMap<String, Arc<ActiveAuthHandle>>>,
    request_id: String,
}

impl Drop for ActiveAuthGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.active.lock() {
            guard.remove(&self.request_id);
        }
    }
}

impl AcpAuthCoordinator {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn handle(
        &self,
        registry: &InFlightRegistry,
        version_cache: &ProtocolVersionCache,
        source: &ManagedArtifactSource,
        install_root: &Path,
        proxy_url: Option<&str>,
        config: Option<&AgentConfigRecord>,
        base_env: &BTreeMap<String, String>,
        request: &AcpAuthenticateRequest,
        on_progress: &(dyn Fn(AcpAuthenticationProgress) + Send + Sync),
    ) -> PortResult<AcpAuthenticateOutcome> {
        match &request.action {
            AcpAuthenticateAction::Cancel {
                authentication_request_id,
            } => {
                let handle = self
                    .active
                    .lock()
                    .expect("auth map lock")
                    .get(authentication_request_id)
                    .cloned();
                if let Some(h) = handle {
                    h.cancel();
                    Ok(AcpAuthenticateOutcome {
                        request_id: request.request_id.clone(),
                        agent_type: h.agent_type.clone(),
                        success: true,
                        disposition: "cancelled".to_string(),
                        capabilities_refreshed: None,
                        auth_required: None,
                        auth_methods: None,
                        error: None,
                    })
                } else {
                    Ok(AcpAuthenticateOutcome {
                        request_id: request.request_id.clone(),
                        agent_type: "unknown".to_string(),
                        success: true,
                        disposition: "not-running".to_string(),
                        capabilities_refreshed: None,
                        auth_required: None,
                        auth_methods: None,
                        error: None,
                    })
                }
            }
            AcpAuthenticateAction::SubmitCode {
                authentication_request_id,
                authorization_code,
            } => {
                let handle = self
                    .active
                    .lock()
                    .expect("auth map lock")
                    .get(authentication_request_id)
                    .cloned();
                if let Some(h) = handle {
                    let accepted = h.submit_code(authorization_code);
                    Ok(AcpAuthenticateOutcome {
                        request_id: request.request_id.clone(),
                        agent_type: h.agent_type.clone(),
                        success: accepted,
                        disposition: if accepted {
                            "input-accepted".to_string()
                        } else {
                            "not-running".to_string()
                        },
                        capabilities_refreshed: None,
                        auth_required: None,
                        auth_methods: None,
                        error: (!accepted)
                            .then(|| "No active authorization code prompt".to_string()),
                    })
                } else {
                    Ok(AcpAuthenticateOutcome {
                        request_id: request.request_id.clone(),
                        agent_type: "unknown".to_string(),
                        success: false,
                        disposition: "not-running".to_string(),
                        capabilities_refreshed: None,
                        auth_required: None,
                        auth_methods: None,
                        error: Some("Authentication session is not running".to_string()),
                    })
                }
            }
            AcpAuthenticateAction::SubmitInput {
                authentication_request_id,
                interaction_id,
                authentication_input,
            } => {
                let handle = self
                    .active
                    .lock()
                    .expect("auth map lock")
                    .get(authentication_request_id)
                    .cloned();
                if let Some(h) = handle {
                    let accepted = h.submit_input(interaction_id, authentication_input);
                    Ok(AcpAuthenticateOutcome {
                        request_id: request.request_id.clone(),
                        agent_type: h.agent_type.clone(),
                        success: accepted,
                        disposition: if accepted {
                            "input-accepted".to_string()
                        } else {
                            "not-running".to_string()
                        },
                        capabilities_refreshed: None,
                        auth_required: None,
                        auth_methods: None,
                        error: (!accepted)
                            .then(|| "No matching authentication interaction pending".to_string()),
                    })
                } else {
                    Ok(AcpAuthenticateOutcome {
                        request_id: request.request_id.clone(),
                        agent_type: "unknown".to_string(),
                        success: false,
                        disposition: "not-running".to_string(),
                        capabilities_refreshed: None,
                        auth_required: None,
                        auth_methods: None,
                        error: Some("Authentication session is not running".to_string()),
                    })
                }
            }
            AcpAuthenticateAction::Start { method_id, .. } => {
                let Some(cfg) = config else {
                    return Err(PortError::new(
                        PortErrorKind::NotFound,
                        "Agent configuration not found for authentication",
                    ));
                };
                let handle = ActiveAuthHandle::new(cfg.agent_type.clone());
                {
                    let mut active = self.active.lock().expect("auth map lock");
                    if active.contains_key(&request.request_id)
                        || active.values().any(|v| v.agent_type == cfg.agent_type)
                    {
                        return Err(PortError::new(
                            PortErrorKind::Conflict,
                            "Sign-in is already running for this provider",
                        ));
                    }
                    active.insert(request.request_id.clone(), Arc::clone(&handle));
                }
                let _active_guard = ActiveAuthGuard {
                    active: &self.active,
                    request_id: request.request_id.clone(),
                };

                lody_telemetry::tracing::info!(
                    agent_type = %cfg.agent_type,
                    request_id = %request.request_id,
                    explicit_method = method_id.is_some(),
                    "starting acp authentication"
                );
                let result = self.run_start(
                    registry,
                    version_cache,
                    source,
                    install_root,
                    proxy_url,
                    cfg,
                    base_env,
                    &request.request_id,
                    method_id.as_deref(),
                    &handle,
                    on_progress,
                );
                match &result {
                    Ok(outcome) if outcome.success => {
                        lody_telemetry::tracing::info!(
                            agent_type = %cfg.agent_type,
                            request_id = %request.request_id,
                            disposition = %outcome.disposition,
                            "acp authentication finished"
                        );
                    }
                    Ok(outcome) => {
                        lody_telemetry::tracing::warn!(
                            agent_type = %cfg.agent_type,
                            request_id = %request.request_id,
                            disposition = %outcome.disposition,
                            "acp authentication did not succeed"
                        );
                    }
                    Err(err) => {
                        lody_telemetry::tracing::warn!(
                            agent_type = %cfg.agent_type,
                            request_id = %request.request_id,
                            error_kind = ?err.port_kind(),
                            "acp authentication failed"
                        );
                    }
                }

                result.map_err(PortError::from)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn run_start(
        &self,
        registry: &InFlightRegistry,
        version_cache: &ProtocolVersionCache,
        source: &ManagedArtifactSource,
        install_root: &Path,
        proxy_url: Option<&str>,
        config: &AgentConfigRecord,
        base_env: &BTreeMap<String, String>,
        request_id: &str,
        requested_method_id: Option<&str>,
        handle: &Arc<ActiveAuthHandle>,
        on_progress: &(dyn Fn(AcpAuthenticationProgress) + Send + Sync),
    ) -> Result<AcpAuthenticateOutcome, AcpFailure> {
        on_progress(base_progress(request_id, &config.agent_type, "starting"));

        let bin_progress = |bp: AcpBinaryProgress| {
            let phase = match bp.status.as_str() {
                "downloading" => "downloading",
                "verifying" => "verifying",
                "extracting" => "extracting",
                "publishing" => "publishing",
                "installed" => "complete",
                _ => return,
            };
            let mut ev = base_progress(request_id, &config.agent_type, "runtime-download");
            ev.runtime_name = Some(bp.agent_type);
            ev.runtime_phase = Some(phase.to_string());
            ev.runtime_percent = bp.percent;
            on_progress(ev);
        };

        if let Some(builtin_launch) = resolve_builtin_auth_launch(
            registry,
            source,
            install_root,
            proxy_url,
            config,
            base_env,
            &bin_progress,
        )? {
            return run_builtin_cli_auth(
                &builtin_launch,
                &config.agent_type,
                request_id,
                handle,
                self.clock.as_ref(),
                on_progress,
            );
        }

        run_protocol_auth(
            registry,
            version_cache,
            source,
            install_root,
            proxy_url,
            config,
            base_env,
            request_id,
            requested_method_id,
            handle,
            Arc::clone(&self.clock),
            self.ids.as_ref(),
            &bin_progress,
            on_progress,
        )
    }
}

fn spawn_auth_line_reader<R: Read + Send + 'static>(
    pipe: R,
    stream_name: &'static str,
    tx: std::sync::mpsc::Sender<(String, String)>,
    done: Arc<(parking_lot::Mutex<bool>, parking_lot::Condvar)>,
) -> std::thread::JoinHandle<()> {
    const MAX_AUTH_LINE_BYTES: usize = 64 * 1024;
    std::thread::spawn(move || {
        let _signal = SignalOnDrop(done);
        let mut reader = BufReader::new(pipe);
        loop {
            match read_bounded_line(&mut reader, MAX_AUTH_LINE_BYTES) {
                Ok(BoundedLine::Line(bytes)) => {
                    let raw = String::from_utf8_lossy(&bytes);
                    let line = raw.trim_end_matches(['\r', '\n']).to_string();
                    tx.send((stream_name.to_string(), line))
                        .log_trace_if_err("acp_auth.line_send");
                }
                Ok(BoundedLine::Oversized) => {
                    lody_telemetry::tracing::debug!(
                        stream = stream_name,
                        "discarded oversized builtin auth output line"
                    );
                }
                Ok(BoundedLine::Eof) | Err(_) => break,
            }
        }
    })
}

pub(crate) fn wait_auth_child_exit_bounded(
    child: &mut std::process::Child,
    timeout: Duration,
) -> Result<Option<std::process::ExitStatus>, AcpFailure> {
    let steps = u64::try_from(timeout.as_millis())
        .unwrap_or(200)
        .div_ceil(15)
        .max(1);
    for _ in 0..steps {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(Some(status)),
            Ok(None) => std::thread::sleep(Duration::from_millis(15)),
            Err(e) => {
                return Err(AcpFailure::TransportIo {
                    operation: "acp_builtin_auth_wait".to_string(),
                    detail: e.to_string(),
                });
            }
        }
    }
    child.try_wait().map_err(|e| AcpFailure::TransportIo {
        operation: "acp_builtin_auth_wait".to_string(),
        detail: e.to_string(),
    })
}

fn run_builtin_cli_auth(
    launch: &ResolvedBuiltinAuthLaunch,
    agent_type: &str,
    request_id: &str,
    handle: &Arc<ActiveAuthHandle>,
    clock: &dyn ClockPort,
    on_progress: &(dyn Fn(AcpAuthenticationProgress) + Send + Sync),
) -> Result<AcpAuthenticateOutcome, AcpFailure> {
    let child_env = SuppressedBrowserEnv::from_env(launch.env.clone());
    let mut cmd = Command::new(&launch.command);
    child_env.apply_to_command(&mut cmd);
    cmd.env("NO_COLOR", "1")
        .env_remove("FORCE_COLOR")
        .args(&launch.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = &launch.cwd
        && dir.is_dir()
    {
        cmd.current_dir(dir);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    let mut child = cmd.spawn().map_err(|e| AcpFailure::ProcessSpawn {
        command: launch.command.to_string_lossy().into_owned(),
        detail: format!("Failed to launch {agent_type} login: {e}"),
        os_errno: e.raw_os_error(),
    })?;
    let child_pid = child.id();
    *handle.stdin.lock().expect("auth stdin lock") = child.stdin.take();

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (line_tx, line_rx) = std::sync::mpsc::channel::<(String, String)>();

    let out_done = Arc::new((
        parking_lot::Mutex::new(stdout.is_none()),
        parking_lot::Condvar::new(),
    ));
    let err_done = Arc::new((
        parking_lot::Mutex::new(stderr.is_none()),
        parking_lot::Condvar::new(),
    ));

    let t_out = stdout
        .map(|out| spawn_auth_line_reader(out, "stdout", line_tx.clone(), Arc::clone(&out_done)));
    let t_err = stderr
        .map(|err| spawn_auth_line_reader(err, "stderr", line_tx.clone(), Arc::clone(&err_done)));
    drop(line_tx);

    let mut last_url: Option<String> = None;
    let mut last_code: Option<String> = None;
    let mut last_expires: Option<u64> = None;
    let mut last_emitted: Option<(String, Option<String>, Option<u64>)> = None;
    let mut handle_line = |line: &str| {
        let line = plain_terminal_text(line);
        let accepts = matches!(agent_type, "claude" | "antigravity");
        let url = extract_auth_url_from_line(agent_type, &line);
        let code = if accepts {
            None
        } else {
            extract_user_code_from_url_or_message(url.as_deref().unwrap_or_default(), Some(&line))
        };
        let expires = parse_expires_in_seconds(&line);
        if url.is_none() && code.is_none() && expires.is_none() {
            return;
        }
        if let Some(url) = url {
            last_url = Some(url)
        }
        if let Some(code) = code {
            last_code = Some(code)
        }
        if let Some(exp) = expires {
            last_expires = Some(exp)
        }
        if let Some(url) = &last_url {
            let fingerprint = (url.clone(), last_code.clone(), last_expires);
            if last_emitted.as_ref() == Some(&fingerprint) {
                return;
            }
            last_emitted = Some(fingerprint);
            let mut ev = base_progress(request_id, agent_type, "authorization");
            ev.authorization_url = Some(url.clone());
            ev.user_code = last_code.clone();
            ev.expires_in_seconds = last_expires;
            if accepts && !handle.code_submitted.load(Ordering::SeqCst) {
                handle.accepts_code.store(true, Ordering::SeqCst);
            }
            ev.accepts_authorization_code = accepts.then_some(true);
            on_progress(ev);
        }
    };

    let deadline = clock.now_monotonic_ms().add_ms(285_000);
    let mut child_exit_status: Option<std::process::ExitStatus> = None;

    loop {
        if handle.cancelled.load(Ordering::SeqCst) {
            let stdin = handle.stdin.lock().expect("auth stdin lock").take();
            graceful_shutdown_standalone_child(child, stdin);
            on_progress(base_progress(request_id, agent_type, "cancelled"));
            return Ok(AcpAuthenticateOutcome {
                request_id: request_id.to_string(),
                agent_type: agent_type.to_string(),
                success: true,
                disposition: "cancelled".to_string(),
                capabilities_refreshed: None,
                auth_required: None,
                auth_methods: None,
                error: None,
            });
        }
        if clock.now_monotonic_ms() >= deadline {
            let stdin = handle.stdin.lock().expect("auth stdin lock").take();
            graceful_shutdown_standalone_child(child, stdin);
            let err_msg = format!("{agent_type} login timed out");
            let mut ev = base_progress(request_id, agent_type, "error");
            ev.error = Some(err_msg.clone());
            on_progress(ev);
            return Ok(AcpAuthenticateOutcome {
                request_id: request_id.to_string(),
                agent_type: agent_type.to_string(),
                success: false,
                disposition: "error".to_string(),
                capabilities_refreshed: None,
                auth_required: None,
                auth_methods: None,
                error: Some(err_msg),
            });
        }

        if let Ok(Some(st)) = child.try_wait() {
            child_exit_status = Some(st);
            break;
        }

        match line_rx.recv_timeout(Duration::from_millis(150)) {
            Ok((_stream, line)) => handle_line(&line),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if let Ok(Some(st)) = child.try_wait() {
                    child_exit_status = Some(st);
                    break;
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    drop(handle.stdin.lock().expect("auth stdin lock").take());
    let status = match child_exit_status {
        Some(st) => {
            cleanup_standalone_pgid(child_pid);
            st
        }
        None => match wait_auth_child_exit_bounded(&mut child, Duration::from_secs(3))? {
            Some(st) => {
                cleanup_standalone_pgid(child_pid);
                st
            }
            None => {
                graceful_shutdown_standalone_child(child, None);
                return Err(AcpFailure::TransportIo {
                    operation: "acp_builtin_auth_wait".to_string(),
                    detail: "auth process closed output pipes without exiting".to_string(),
                });
            }
        },
    };

    if wait_done_signal(&out_done, STDERR_JOIN_TIMEOUT)
        && let Some(t) = t_out
        && t.join().is_err()
    {
        lody_telemetry::tracing::warn!(op = "acp_auth.stdout_join", "auth stdout reader panicked");
    }
    if wait_done_signal(&err_done, STDERR_JOIN_TIMEOUT)
        && let Some(t) = t_err
        && t.join().is_err()
    {
        lody_telemetry::tracing::warn!(op = "acp_auth.stderr_join", "auth stderr reader panicked");
    }
    while let Ok((_stream, line)) = line_rx.try_recv() {
        handle_line(&line);
    }

    if status.success() {
        on_progress(base_progress(request_id, agent_type, "authenticated"));
        Ok(AcpAuthenticateOutcome {
            request_id: request_id.to_string(),
            agent_type: agent_type.to_string(),
            success: true,
            disposition: "authenticated".to_string(),
            capabilities_refreshed: None,
            auth_required: Some(false),
            auth_methods: None,
            error: None,
        })
    } else {
        let err_msg = format!("{agent_type} authentication exited with status {status}");
        let mut ev = base_progress(request_id, agent_type, "error");
        ev.error = Some(err_msg.clone());
        on_progress(ev);
        Ok(AcpAuthenticateOutcome {
            request_id: request_id.to_string(),
            agent_type: agent_type.to_string(),
            success: false,
            disposition: "error".to_string(),
            capabilities_refreshed: None,
            auth_required: Some(true),
            auth_methods: None,
            error: Some(err_msg),
        })
    }
}

#[allow(clippy::too_many_arguments)]
fn run_protocol_auth(
    registry: &InFlightRegistry,
    version_cache: &ProtocolVersionCache,
    source: &ManagedArtifactSource,
    install_root: &Path,
    proxy_url: Option<&str>,
    config: &AgentConfigRecord,
    base_env: &BTreeMap<String, String>,
    request_id: &str,
    requested_method_id: Option<&str>,
    handle: &Arc<ActiveAuthHandle>,
    clock: Arc<dyn ClockPort>,
    ids: &dyn IdGeneratorPort,
    bin_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
    on_progress: &(dyn Fn(AcpAuthenticationProgress) + Send + Sync),
) -> Result<AcpAuthenticateOutcome, AcpFailure> {
    let launch_req = LaunchRequest::new(
        registry,
        source,
        install_root,
        proxy_url,
        config,
        base_env,
        bin_progress,
    );
    let launch = resolve_acp_launch(&launch_req)?;
    let mut child_env = SuppressedBrowserEnv::from_env(launch.env);
    // Process stdout is the ACP JSON-RPC channel; remove TERM so headless
    // browser launchers cannot fall back to text browsers onto stdout.
    child_env.remove_env("TERM");
    let auth_workdir = tempfile::Builder::new()
        .prefix("lody-acp-auth-")
        .tempdir()
        .map_err(|e| AcpFailure::TransportIo {
            operation: "auth_tempdir".to_string(),
            detail: e.to_string(),
        })?;

    let (supervisor, stdout) = ProcessSupervisor::spawn_with_env_removals(
        &launch.command,
        &launch.args,
        Some(auth_workdir.path()),
        child_env.env(),
        child_env.removed_keys(),
        &launch.agent_identity_key,
    )?;
    let state = Arc::new(parking_lot::Mutex::new(ConnState::new(
        &launch.agent_identity_key,
    )));
    let rpc = RpcChannel::new(supervisor, state, Arc::new(NoopAcpEventSink));

    let (progress_tx, progress_rx) = std::sync::mpsc::channel::<AcpAuthenticationProgress>();
    let handle_for_elicit = Arc::clone(handle);
    let request_id_owned = request_id.to_string();
    let agent_type_owned = config.agent_type.clone();
    let ids_prefix_hint = ids.next_prefixed("auth-int");
    let elicit_seq = std::sync::atomic::AtomicU64::new(1);

    let elicitation_clock = Arc::clone(&clock);
    let on_elicitation: crate::session::reader::ElicitationHandler =
        Arc::new(move |rpc_id, params, rpc_chan| {
            let mode = params.get("mode").and_then(Value::as_str).unwrap_or("form");
            let seq = elicit_seq.fetch_add(1, Ordering::SeqCst);
            let int_id = format!("{ids_prefix_hint}-{seq}");

            if mode == "url" {
                let url = params.get("url").and_then(Value::as_str).unwrap_or("");
                if !is_allowed_auth_url(url) {
                    rpc_chan
                        .write_json(&json!({
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "result": { "action": "decline" }
                        }))
                        .log_warn_if_err("acp_auth.write_url_decline");
                    return;
                }
                if !handle_for_elicit.begin_interaction(&int_id) {
                    rpc_chan
                        .write_json(&json!({
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "result": { "action": "decline" }
                        }))
                        .log_warn_if_err("acp_auth.write_overlapping_url_decline");
                    return;
                }
                let message = params
                    .get("message")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                let mut ev = base_progress(&request_id_owned, &agent_type_owned, "authorization");
                ev.authorization_url = Some(url.to_string());
                ev.user_code = extract_user_code_from_url_or_message(url, message.as_deref());
                ev.interaction_id = Some(int_id.clone());
                ev.message = message;
                progress_tx
                    .send(ev)
                    .log_trace_if_err("acp_auth.elicit_url_send");
                let reply = match handle_for_elicit.wait_for_interaction(
                    &int_id,
                    Duration::from_secs(280),
                    elicitation_clock.as_ref(),
                ) {
                    InteractionReply::Accept { .. } => json!({ "action": "accept" }),
                    InteractionReply::Cancel => json!({ "action": "cancel" }),
                    InteractionReply::Decline => json!({ "action": "decline" }),
                };
                rpc_chan
                    .write_json(&json!({ "jsonrpc": "2.0", "id": rpc_id, "result": reply }))
                    .log_warn_if_err("acp_auth.write_url_reply");
                return;
            }

            let Some(form) = params
                .get("requestedSchema")
                .and_then(schema_to_authentication_form)
            else {
                let mut ev = base_progress(&request_id_owned, &agent_type_owned, "error");
                ev.error = Some(format!(
                    "{agent_type_owned} requested an unsupported authentication form."
                ));
                progress_tx
                    .send(ev)
                    .log_trace_if_err("acp_auth.elicit_invalid_form_send");
                rpc_chan
                    .write_json(&json!({
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "result": { "action": "decline" }
                    }))
                    .log_warn_if_err("acp_auth.write_invalid_form_decline");
                return;
            };
            if !handle_for_elicit.begin_interaction(&int_id) {
                rpc_chan
                    .write_json(&json!({
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "result": { "action": "decline" }
                    }))
                    .log_warn_if_err("acp_auth.write_overlapping_form_decline");
                return;
            }
            let mut ev = base_progress(&request_id_owned, &agent_type_owned, "input-required");
            ev.interaction_id = Some(int_id.clone());
            ev.message = Some(
                params
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("Enter authentication credentials")
                    .to_string(),
            );
            ev.form = Some(form);
            progress_tx
                .send(ev)
                .log_trace_if_err("acp_auth.elicit_form_send");
            let reply = match handle_for_elicit.wait_for_interaction(
                &int_id,
                Duration::from_secs(280),
                elicitation_clock.as_ref(),
            ) {
                InteractionReply::Accept { content, .. } => {
                    json!({ "action": "accept", "content": content.unwrap_or_else(|| json!({})) })
                }
                InteractionReply::Cancel => json!({ "action": "cancel" }),
                InteractionReply::Decline => json!({ "action": "decline" }),
            };
            rpc_chan
                .write_json(&json!({ "jsonrpc": "2.0", "id": rpc_id, "result": reply }))
                .log_warn_if_err("acp_auth.write_form_reply");
        });

    let handle_for_cancel = Arc::clone(handle);
    let on_remote_cancel: crate::session::reader::CancelHandler = Arc::new(move |_| {
        handle_for_cancel.cancel();
    });

    drop(spawn_stdout_reader(
        stdout,
        Arc::clone(&rpc),
        ReaderCallbacks {
            on_elicitation: Some(on_elicitation),
            on_remote_cancel: Some(on_remote_cancel),
            on_history_update: None,
        },
    ));

    let negotiated = match negotiate(
        &rpc,
        &NegotiateOptions {
            include_auth_elicitation: true,
            terminal_enabled: false,
            session_hint: None,
            timeout: launch.handshake_timeout,
        },
        Some((
            version_cache,
            &launch.agent_identity_key,
            Some(&launch.source_version),
        )),
    ) {
        Ok(n) => n,
        Err(err) => {
            rpc.shutdown();
            return Err(err);
        }
    };

    let methods: Vec<AcpAuthMethodSummary> = negotiated
        .auth_methods
        .iter()
        .filter(|m| is_agent_auth_method(m))
        .cloned()
        .collect();
    if methods.is_empty() {
        rpc.shutdown();
        let err_msg = format!(
            "{} did not advertise a supported ACP authentication method",
            config.agent_type
        );
        let mut ev = base_progress(request_id, &config.agent_type, "error");
        ev.error = Some(err_msg.clone());
        on_progress(ev);
        return Ok(AcpAuthenticateOutcome {
            request_id: request_id.to_string(),
            agent_type: config.agent_type.clone(),
            success: false,
            disposition: "error".to_string(),
            capabilities_refreshed: None,
            auth_required: Some(true),
            auth_methods: Some(negotiated.auth_methods),
            error: Some(err_msg),
        });
    }

    let selected_method_id = if let Some(req_id) = requested_method_id
        && methods.iter().any(|m| m.id == req_id)
    {
        req_id.to_string()
    } else if methods.len() == 1 {
        methods[0].id.clone()
    } else {
        let int_id = ids.next_prefixed("auth-int");
        if !handle.begin_interaction(&int_id) {
            rpc.shutdown();
            return Err(AcpFailure::ProtocolNegotiation {
                detail: format!(
                    "{} requested overlapping authentication interactions",
                    config.agent_type
                ),
            });
        }
        let mut ev = base_progress(request_id, &config.agent_type, "auth-methods");
        ev.interaction_id = Some(int_id.clone());
        ev.auth_methods = Some(methods.clone());
        on_progress(ev);
        match handle.wait_for_interaction(&int_id, Duration::from_secs(280), clock.as_ref()) {
            InteractionReply::Accept {
                method_id: Some(mid),
                ..
            } if methods.iter().any(|m| m.id == mid) => mid,
            _ => {
                rpc.shutdown();
                on_progress(base_progress(request_id, &config.agent_type, "cancelled"));
                return Ok(AcpAuthenticateOutcome {
                    request_id: request_id.to_string(),
                    agent_type: config.agent_type.clone(),
                    success: true,
                    disposition: "cancelled".to_string(),
                    capabilities_refreshed: None,
                    auth_required: Some(true),
                    auth_methods: Some(methods),
                    error: None,
                });
            }
        }
    };

    drop(rpc.apply_and_run(ConnEvent::BeginAuthenticating {
        method_id: selected_method_id.clone(),
    }));

    let login_method = if negotiated.protocol_version == AcpProtocolVersion::V2 {
        "auth/login"
    } else {
        "authenticate"
    };
    let rpc_for_login = Arc::clone(&rpc);
    let login_method_owned = login_method.to_string();
    let method_id_for_call = selected_method_id.clone();
    let login_timeout = Duration::from_secs(285);
    let (login_tx, login_rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let res = rpc_for_login.call_blocking(
            &login_method_owned,
            json!({ "methodId": method_id_for_call }),
            login_timeout,
        );
        login_tx
            .send(res)
            .log_trace_if_err("acp_auth.login_done_send");
    });

    let login_res = loop {
        while let Ok(prog) = progress_rx.try_recv() {
            on_progress(prog);
        }
        match login_rx.recv_timeout(Duration::from_millis(25)) {
            Ok(res) => {
                while let Ok(prog) = progress_rx.try_recv() {
                    on_progress(prog);
                }
                break res;
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if handle.cancelled.load(Ordering::SeqCst) {
                    rpc.shutdown();
                    on_progress(base_progress(request_id, &config.agent_type, "cancelled"));
                    return Ok(AcpAuthenticateOutcome {
                        request_id: request_id.to_string(),
                        agent_type: config.agent_type.clone(),
                        success: true,
                        disposition: "cancelled".to_string(),
                        capabilities_refreshed: None,
                        auth_required: None,
                        auth_methods: None,
                        error: None,
                    });
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                break Err(AcpFailure::TransportIo {
                    operation: login_method.to_string(),
                    detail: "auth worker disconnected".to_string(),
                });
            }
        }
    };

    if handle.cancelled.load(Ordering::SeqCst) {
        rpc.shutdown();
        on_progress(base_progress(request_id, &config.agent_type, "cancelled"));
        return Ok(AcpAuthenticateOutcome {
            request_id: request_id.to_string(),
            agent_type: config.agent_type.clone(),
            success: true,
            disposition: "cancelled".to_string(),
            capabilities_refreshed: None,
            auth_required: None,
            auth_methods: None,
            error: None,
        });
    }

    match login_res {
        Ok(_) => {
            drop(rpc.apply_and_run(ConnEvent::AuthSucceeded));
            rpc.shutdown();
            on_progress(base_progress(
                request_id,
                &config.agent_type,
                "authenticated",
            ));
            Ok(AcpAuthenticateOutcome {
                request_id: request_id.to_string(),
                agent_type: config.agent_type.clone(),
                success: true,
                disposition: "authenticated".to_string(),
                capabilities_refreshed: None,
                auth_required: Some(false),
                auth_methods: None,
                error: None,
            })
        }
        Err(AcpFailure::AuthRequired { detail, .. }) => {
            rpc.shutdown();
            let mut ev = base_progress(request_id, &config.agent_type, "error");
            ev.error = Some(detail.clone());
            on_progress(ev);
            Ok(AcpAuthenticateOutcome {
                request_id: request_id.to_string(),
                agent_type: config.agent_type.clone(),
                success: false,
                disposition: "error".to_string(),
                capabilities_refreshed: None,
                auth_required: Some(true),
                auth_methods: Some(methods),
                error: Some(detail),
            })
        }
        Err(AcpFailure::AgentRpc { message, .. }) => {
            rpc.shutdown();
            let mut ev = base_progress(request_id, &config.agent_type, "error");
            ev.error = Some(message.clone());
            on_progress(ev);
            Ok(AcpAuthenticateOutcome {
                request_id: request_id.to_string(),
                agent_type: config.agent_type.clone(),
                success: false,
                disposition: "error".to_string(),
                capabilities_refreshed: None,
                auth_required: Some(true),
                auth_methods: Some(methods),
                error: Some(message),
            })
        }
        Err(err) => {
            rpc.shutdown();
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_secret_fields_never_publish_defaults_or_options() {
        for meta in [
            json!({"secret":true}),
            json!({"sensitive":true}),
            json!({"lody":{"elicitation":{"version":1,"secret":true}}}),
            json!({"ai.lody/elicitation":{"version":1,"secret":true}}),
        ] {
            let form = schema_to_authentication_form(&json!({"properties":{
                "apiKey":{"type":"string","_meta":meta,"default":"synthetic","enum":["synthetic"]}
            }}))
            .unwrap();
            assert_eq!(form["fields"][0]["type"], "secret");
            assert!(!form.to_string().contains("synthetic"));
        }
    }

    #[test]
    fn codex_device_signin_accepts_colored_prompts_but_not_untrusted_links() {
        let line = plain_terminal_text("Visit \x1b[36mhttps://auth.openai.com/codex/device\x1b[0m");
        assert_eq!(
            extract_auth_url_from_line("codex", &line).as_deref(),
            Some("https://auth.openai.com/codex/device")
        );
        assert_eq!(
            extract_user_code_from_line(&plain_terminal_text("\x1b[1mAB12-CD345\x1b[0m"))
                .as_deref(),
            Some("AB12-CD345")
        );
        assert!(
            extract_auth_url_from_line("codex", "https://auth.openai.com.example.org/codex/device")
                .is_none()
        );
        assert!(extract_auth_url_from_line("codex", "https://auth.openai.com/docs").is_none());
        assert!(extract_user_code_from_line("session-id-EXAMPLE").is_none());
    }

    #[cfg(unix)]
    #[test]
    #[allow(clippy::disallowed_methods)]
    fn builtin_cli_auth_does_not_hang_when_detached_grandchild_holds_pipes() {
        let temp = tempfile::tempdir().unwrap();
        let pid_file = temp.path().join("detached.pid");
        let script = temp.path().join("auth-with-grandchild.mjs");
        std::fs::write(
            &script,
            format!(
                r#"
import {{ spawn }} from "node:child_process";
import {{ writeFileSync }} from "node:fs";
const child = spawn(process.execPath, ["-e", "setTimeout(() => {{}}, 30000)"], {{
  detached: true,
  stdio: ["ignore", process.stdout, process.stderr],
}});
child.unref();
writeFileSync({:?}, String(child.pid));
process.stdout.write("Open https://example.com/auth?user_code=CODE-1234\n");
process.exit(0);
"#,
                pid_file.to_string_lossy().into_owned()
            ),
        )
        .unwrap();

        let launch = ResolvedBuiltinAuthLaunch {
            command: std::path::PathBuf::from("node"),
            args: vec![script.to_string_lossy().into_owned()],
            env: BTreeMap::new(),
            cwd: None,
        };
        let handle = ActiveAuthHandle::new("claude".to_string());
        let clock = VirtualClock::default();
        let events = Arc::new(Mutex::new(Vec::new()));
        let events_cb = Arc::clone(&events);

        let started = std::time::Instant::now();
        let outcome = run_builtin_cli_auth(
            &launch,
            "claude",
            "req-auth-a03",
            &handle,
            &clock,
            &move |ev| {
                events_cb.lock().expect("events lock").push(ev);
            },
        )
        .expect("builtin auth outcome");
        let elapsed = started.elapsed();

        if let Ok(pid_raw) = std::fs::read_to_string(&pid_file)
            && let Ok(pid) = pid_raw.trim().parse::<u32>()
        {
            drop(
                Command::new("/bin/kill")
                    .args(["-KILL", &pid.to_string()])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status(),
            );
        }

        // The detached grandchild sleeps for 30s; allow 10s so contended CI
        // runners (two Node cold starts + 2x500ms pipe-drain timeouts) don't
        // flake while still proving we do not block on the 30s pipe holder.
        assert!(
            elapsed < Duration::from_secs(10),
            "A-03: builtin auth hung on pipe EOF ({elapsed:?})"
        );
        assert!(outcome.success);
        assert_eq!(outcome.disposition, "authenticated");
    }

    #[test]
    fn schema_form_supports_one_of_and_parses_device_code_expiry() {
        let form = schema_to_authentication_form(&json!({
            "properties": {
                "region": {
                    "type": "string",
                    "title": "Region",
                    "oneOf": [
                        { "const": "us", "title": "United States" },
                        { "const": "cn", "title": "China" }
                    ]
                }
            },
            "required": ["region"]
        }))
        .expect("oneOf select form");
        assert_eq!(form["fields"][0]["type"], "select");
        assert_eq!(form["fields"][0]["options"][0]["value"], "us");
        assert_eq!(form["fields"][0]["options"][0]["label"], "United States");

        let blank_allowed = schema_to_authentication_form(&json!({
            "properties": {
                "domain": { "type": "string", "title": "Domain", "minLength": 0 }
            },
            "required": ["domain"]
        }))
        .expect("empty-allowed text form");
        assert_eq!(blank_allowed["fields"][0]["required"], false);

        assert_eq!(
            parse_expires_in_seconds("This code expires in 15 minutes."),
            Some(900)
        );
        assert_eq!(parse_expires_in_seconds("Code expires in 45s"), Some(45));
        assert_eq!(parse_expires_in_seconds("no expiry here"), None);
    }

    #[cfg(unix)]
    #[test]
    #[allow(clippy::disallowed_methods)]
    fn builtin_auth_dedups_progress_parses_expiry_and_closes_stdin_on_code_submit() {
        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("mock-claude-auth.mjs");
        std::fs::write(
            &script,
            r#"
import readline from "node:readline";
process.stdout.write("Open https://claude.ai/oauth/authorize?client_id=test\n");
process.stdout.write("Open https://claude.ai/oauth/authorize?client_id=test\n");
process.stdout.write("This link expires in 10 minutes.\n");
let received = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { received += chunk; });
process.stdin.on("end", () => {
  process.exit(received.trim() === "AUTH-CODE-OK" ? 0 : 2);
});
"#,
        )
        .unwrap();

        let launch = ResolvedBuiltinAuthLaunch {
            command: std::path::PathBuf::from("node"),
            args: vec![script.to_string_lossy().into_owned()],
            env: BTreeMap::new(),
            cwd: Some(temp.path().to_path_buf()),
        };
        let handle = ActiveAuthHandle::new("claude".to_string());
        let handle_for_cb = Arc::clone(&handle);
        let clock = VirtualClock::default();
        let events = Arc::new(Mutex::new(Vec::<AcpAuthenticationProgress>::new()));
        let events_cb = Arc::clone(&events);
        let submitted = Arc::new(AtomicBool::new(false));
        let submitted_cb = Arc::clone(&submitted);

        let outcome = run_builtin_cli_auth(
            &launch,
            "claude",
            "req-auth-claude",
            &handle,
            &clock,
            &move |ev| {
                if ev.status == "authorization"
                    && ev.accepts_authorization_code == Some(true)
                    && !submitted_cb.swap(true, Ordering::SeqCst)
                {
                    assert!(handle_for_cb.submit_code("  AUTH-CODE-OK  "));
                    assert!(
                        !handle_for_cb.submit_code("SECOND-CODE"),
                        "second submit must be rejected after stdin closes"
                    );
                }
                events_cb.lock().expect("events lock").push(ev);
            },
        )
        .expect("builtin auth outcome");

        assert!(outcome.success);
        assert_eq!(outcome.disposition, "authenticated");
        let auth_events: Vec<_> = events
            .lock()
            .expect("events lock")
            .iter()
            .filter(|e| e.status == "authorization")
            .cloned()
            .collect();
        // First emission on URL, second only when expires_in_seconds arrives (duplicate URL suppressed).
        assert_eq!(auth_events.len(), 2);
        assert_eq!(auth_events[1].expires_in_seconds, Some(600));
    }

    #[cfg(unix)]
    #[test]
    #[allow(clippy::disallowed_methods)]
    fn protocol_auth_declines_unsupported_form_immediately_without_hanging() {
        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("mock-invalid-form-acp.mjs");
        std::fs::write(
            &script,
            r#"
import readline from "node:readline";
if (process.env.BROWSER !== "none") {
  process.exit(3);
}
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let pendingAuthId = null;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {},
        authMethods: [{ id: "api-key", name: "API Key", type: "agent" }]
      }
    });
  } else if (msg.method === "authenticate") {
    pendingAuthId = msg.id;
    send({
      jsonrpc: "2.0",
      id: "elicit-1",
      method: "elicitation/create",
      params: { mode: "form", message: "Bad schema", requestedSchema: { properties: {} } }
    });
  } else if (msg.id === "elicit-1" && pendingAuthId !== null) {
    const action = msg.result?.action ?? "missing";
    send({
      jsonrpc: "2.0",
      id: pendingAuthId,
      error: { code: -32000, message: "elicitation=" + action }
    });
  }
});
"#,
        )
        .unwrap();

        let cfg = AgentConfigRecord {
            id: "cfg-custom-invalid-form".to_string(),
            name: "Invalid Form".to_string(),
            cli_type: "custom".to_string(),
            agent_type: "custom".to_string(),
            env: BTreeMap::new(),
            runtime_overrides: None,
            custom_acp: Some(lody_ports::CustomCommandSpec {
                command: std::path::PathBuf::from("node"),
                args: vec![script.to_string_lossy().into_owned()],
            }),
        };
        let coord = AcpAuthCoordinator::default();
        let reg = InFlightRegistry::default();
        let cache = ProtocolVersionCache::default();
        let events = Arc::new(Mutex::new(Vec::<AcpAuthenticationProgress>::new()));
        let events_cb = Arc::clone(&events);
        let started = std::time::Instant::now();
        let out = coord
            .handle(
                &reg,
                &cache,
                &ManagedArtifactSource::Disabled,
                temp.path(),
                None,
                Some(&cfg),
                &BTreeMap::new(),
                &AcpAuthenticateRequest {
                    workspace_id: lody_ports::WorkspaceId("ws-form".to_string()),
                    request_id: "req-bad-form".to_string(),
                    action: AcpAuthenticateAction::Start {
                        config_id: cfg.id.clone(),
                        method_id: Some("api-key".to_string()),
                    },
                },
                &move |ev| events_cb.lock().expect("events").push(ev),
            )
            .expect("auth outcome");
        assert!(started.elapsed() < Duration::from_secs(10));
        assert!(!out.success);
        assert_eq!(out.error.as_deref(), Some("elicitation=decline"));
        assert!(
            events
                .lock()
                .expect("events")
                .iter()
                .all(|e| e.status != "input-required")
        );
    }

    #[test]
    fn kimi_device_signin_accepts_both_kimi_com_and_kimi_ai_but_rejects_spoofed_domains() {
        assert_eq!(
            extract_auth_url_from_line(
                "kimi",
                "Visit https://www.kimi.com/code/authorize_device?user_code=KIMI-1234"
            )
            .as_deref(),
            Some("https://www.kimi.com/code/authorize_device?user_code=KIMI-1234")
        );
        assert_eq!(
            extract_auth_url_from_line(
                "kimi",
                "Visit https://kimi.ai/code/authorize_device?user_code=KIMI-5678"
            )
            .as_deref(),
            Some("https://kimi.ai/code/authorize_device?user_code=KIMI-5678")
        );
        assert!(
            extract_auth_url_from_line(
                "kimi",
                "https://kimi.com.example.org/code/authorize_device"
            )
            .is_none()
        );
        assert!(extract_auth_url_from_line("kimi", "https://www.kimi.com/docs").is_none());
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    #[allow(clippy::disallowed_methods)]
    fn builtin_cli_auth_suppresses_host_browser_launch_and_cleans_up_shim_dir() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let spy_bin = temp.path().join("spy-bin");
        std::fs::create_dir_all(&spy_bin).unwrap();
        let spy_log = temp.path().join("browser-opened.log");
        let report_path = temp.path().join("child-env.json");
        let opener_name = if cfg!(target_os = "macos") {
            "open"
        } else {
            "xdg-open"
        };
        let spy_opener = spy_bin.join(opener_name);
        std::fs::write(
            &spy_opener,
            format!("#!/bin/sh\necho \"$*\" >> {}\n", spy_log.display()),
        )
        .unwrap();
        std::fs::set_permissions(&spy_opener, std::fs::Permissions::from_mode(0o700)).unwrap();

        let script = temp.path().join("mock-browser-auth.mjs");
        std::fs::write(
            &script,
            format!(
                r#"import {{ spawnSync }} from "node:child_process";
import {{ writeFileSync }} from "node:fs";
const url = "https://accounts.google.com/o/oauth2/auth?client_id=test&state=rust-synthetic";
const res = spawnSync(process.platform === "darwin" ? "open" : "xdg-open", [url], {{ stdio: "ignore" }});
writeFileSync({:?}, JSON.stringify({{
  BROWSER: process.env.BROWSER ?? null,
  DISPLAY: process.env.DISPLAY ?? null,
  DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS ?? null,
  firstPath: (process.env.PATH ?? "").split(":")[0] ?? "",
  openerStatus: res.status,
}}));
process.stdout.write("Open " + url + "\n");"#,
                report_path.to_string_lossy().into_owned()
            ),
        )
        .unwrap();

        let env = BTreeMap::from([
            (
                "PATH".to_string(),
                format!(
                    "{}:{}",
                    spy_bin.display(),
                    std::env::var("PATH").unwrap_or_default()
                ),
            ),
            (
                "BROWSER".to_string(),
                spy_opener.to_string_lossy().into_owned(),
            ),
            ("DISPLAY".to_string(), ":0".to_string()),
            (
                "DBUS_SESSION_BUS_ADDRESS".to_string(),
                "unix:path=/run/user/1000/bus".to_string(),
            ),
        ]);
        let launch = ResolvedBuiltinAuthLaunch {
            command: std::path::PathBuf::from("node"),
            args: vec![script.to_string_lossy().into_owned()],
            env,
            cwd: Some(temp.path().to_path_buf()),
        };
        let handle = ActiveAuthHandle::new("antigravity".to_string());
        let events = Arc::new(Mutex::new(Vec::<AcpAuthenticationProgress>::new()));
        let events_cb = Arc::clone(&events);

        let outcome = run_builtin_cli_auth(
            &launch,
            "antigravity",
            "req-auth-nobrowser",
            &handle,
            &VirtualClock::default(),
            &move |ev| events_cb.lock().expect("events lock").push(ev),
        )
        .expect("builtin auth outcome");

        assert!(outcome.success && !spy_log.exists());
        let report: Value =
            serde_json::from_str(&std::fs::read_to_string(&report_path).unwrap()).unwrap();
        assert_eq!(report["BROWSER"].as_str(), Some("none"));
        assert_eq!(
            report["DBUS_SESSION_BUS_ADDRESS"].as_str(),
            Some("unix:path=/run/user/1000/bus")
        );
        assert_eq!(report["openerStatus"].as_i64(), Some(1));
        #[cfg(target_os = "linux")]
        assert!(report["DISPLAY"].is_null());
        let shim_dir = Path::new(report["firstPath"].as_str().unwrap());
        assert_ne!(shim_dir, spy_bin.as_path());
        assert!(
            shim_dir
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("lody-auth-nobrowser-"))
        );
        assert!(!shim_dir.exists());
        assert!(
            events
                .lock()
                .expect("events lock")
                .iter()
                .any(|ev| ev.status == "authorization")
        );
    }
}
