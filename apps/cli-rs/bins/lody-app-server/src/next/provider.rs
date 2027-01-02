//! Local first-run setup. The renderer picks a bundled provider, never a
//! command, environment, profile, login method, credential, or machine.
use super::{Host, parse, port};
use lody_agent::launch::builtin::find_builtin_spec;
use lody_app::{ApplicationService, VerifiedPrincipal};
use lody_app_protocol::next::{Error, WorkspaceId};
use lody_ports::{
    AcpAuthenticateAction, AcpAuthenticateOutcome, AcpAuthenticateRequest,
    AcpAuthenticationProgress,
};
use lody_runtime::DaemonRuntime;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

// Only the bundled device flows that require no code, form or password
// submission through this bridge. Launch arguments still come from the catalog.
#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Provider {
    Codex,
    Kimi,
    Grok,
}

impl Provider {
    const ALL: [Self; 3] = [Self::Codex, Self::Kimi, Self::Grok];

    fn key(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Kimi => "kimi",
            Self::Grok => "grok",
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Codex => "Codex",
            Self::Kimi => "Kimi Code",
            Self::Grok => "Grok",
        }
    }

    fn supported(self) -> bool {
        find_builtin_spec(self.key()).is_some_and(|spec| {
            spec.runtime_name.is_some()
                && spec
                    .auth_args
                    .as_ref()
                    .and_then(|a| a.login.as_ref())
                    .is_some_and(|args| !args.is_empty())
        })
    }

    fn save(self, machine: &str) -> Value {
        json!({
            "action":"save", "operationId":id(), "expectedRevision":null, "setup":true,
            "config":{"id":id(),"machineId":machine,"name":self.name(),
                "cliType":"builtin","agentType":self.key(),"env":{}}
        })
    }
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    List {},
    Add {
        agent_type: Provider,
    },
    Retry {
        agent_type: Provider,
        config_id: String,
    },
    CancelSetup {
        agent_type: Provider,
        config_id: String,
    },
    SignIn {
        agent_type: Provider,
        config_id: String,
    },
    Progress {
        ticket: String,
    },
    CancelSignIn {
        ticket: String,
    },
}

fn id() -> String {
    Uuid::new_v4().to_string()
}

#[derive(Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Status {
    Available,
    Preparing,
    AwaitingAuth,
    Failed,
    Added,
    Unavailable,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    agent_type: Provider,
    name: String,
    detected: bool,
    status: Status,
    config_id: Option<String>,
}

fn text(s: &Value) -> Option<&str> {
    s.as_str().filter(|s| {
        !s.is_empty() && s.trim() == *s && s.len() <= 128 && !s.chars().any(char::is_control)
    })
}

// The list is an owner view, not a launch specification. In particular its
// env values are redacted. Require *no keys* and reject overrides, profiles,
// presets and any new configuration fields until deliberately supported.
fn plain(c: &Value, machine: &str, kind: Provider) -> bool {
    c["machineId"] == machine
        && c["cliType"] == "builtin"
        && c["agentType"] == kind.key()
        && text(&c["id"]).is_some()
        && text(&c["name"]).is_some()
        && c["env"].as_object().is_some_and(|env| env.is_empty())
        && c.as_object().is_some_and(|obj| {
            obj.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "machineId" | "id" | "name" | "revision" | "cliType" | "agentType" | "env"
                )
            })
        })
}

fn entry(rows: &Value, machine: &str, kind: Provider, detected: bool) -> Result<Entry, Error> {
    let mut result = Entry {
        agent_type: kind,
        name: kind.name().to_owned(),
        detected,
        status: Status::Available,
        config_id: None,
    };
    let rows_of = |key: &str| rows[key].as_array().ok_or(Error::Unconfirmed);
    let current = rows_of("configs")?.iter().map(|v| (v, Status::Added));
    let pending = rows_of("preparing")?.iter().map(|v| {
        let status = match v["status"].as_str() {
            Some("queued" | "installing" | "verifying") => Status::Preparing,
            Some("awaiting-auth") => Status::AwaitingAuth,
            Some("failed") => Status::Failed,
            _ => Status::Unavailable,
        };
        (&v["config"], status)
    });
    let review = rows_of("pendingReview")?
        .iter()
        .map(|v| (v, Status::Unavailable));
    for (cfg, status) in current.chain(pending).chain(review) {
        if cfg["cliType"] != "builtin" || cfg["agentType"] != kind.key() {
            continue;
        }
        if result.config_id.is_some() || status == Status::Unavailable || !plain(cfg, machine, kind)
        {
            result.config_id = None;
            result.status = Status::Unavailable;
            result.name = kind.name().to_owned();
            break;
        }
        result.status = status;
        result.config_id = text(&cfg["id"]).map(str::to_owned);
        result.name = text(&cfg["name"]).unwrap_or(kind.name()).to_owned();
    }
    Ok(result)
}

struct Local {
    runtime: Arc<DaemonRuntime>,
    caller: VerifiedPrincipal,
    ws: WorkspaceId,
    machine: String,
    cancel: CancellationToken,
}

impl Local {
    fn control(&self, request: Value) -> Result<Value, Error> {
        if self.cancel.is_cancelled() {
            return Err(Error::Closed);
        }
        let out = self
            .runtime
            .control_machine_agent_config(&self.caller, &self.ws, request)
            .map_err(port)?;
        if out.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err(match out.get("code").and_then(Value::as_str) {
                Some("invalid") => Error::InvalidRequest,
                Some("unavailable" | "conflict") => Error::Busy,
                _ => Error::Unconfirmed,
            });
        }
        Ok(out)
    }

    fn list(&self) -> Result<Value, Error> {
        self.control(json!({"action":"list"}))
    }

    fn target(&self, kind: Provider, config_id: &str) -> Result<Status, Error> {
        let row = entry(&self.list()?, &self.machine, kind, false)?;
        if !kind.supported() || row.config_id.as_deref() != Some(config_id) {
            return Err(Error::Unauthorized);
        }
        Ok(row.status)
    }

    fn handle(self: Arc<Self>, auth: &Auth, request: Request) -> Result<Value, Error> {
        if !matches!(
            request,
            Request::List {} | Request::Progress { .. } | Request::CancelSignIn { .. }
        ) {
            // Apply the same live local owner, machine and plaintext checks as
            // a new conversation. The choices themselves are not authority.
            self.runtime
                .local_roost_choices(
                    &self.caller,
                    &lody_ports::MachineId(self.machine.clone()),
                    &self.ws,
                    "agent",
                    None,
                )
                .map_err(port)?;
        }
        match request {
            Request::List {} => {
                let rows = self.list()?;
                let detected = lody_runtime::detect_available_default_builtin_cli_types(
                    lody_env::home_dir().as_deref(),
                    &lody_env::process_env_map(),
                );
                let items = Provider::ALL
                    .into_iter()
                    .filter(|p| p.supported())
                    .map(|kind| {
                        entry(
                            &rows,
                            &self.machine,
                            kind,
                            detected.iter().any(|v| v == kind.key()),
                        )
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                return Ok(json!({ "items":items }));
            }
            Request::Add { agent_type } => {
                // Keep duplicate Next windows from both saving the default
                // account. A retry after a lost reply adopts the durable row.
                static ADD: Mutex<()> = parking_lot::const_mutex(());
                let _guard = ADD.try_lock().ok_or(Error::Busy)?;
                if !agent_type.supported() {
                    return Err(Error::Unsupported);
                }
                match entry(&self.list()?, &self.machine, agent_type, false)?.status {
                    Status::Available => {
                        self.control(agent_type.save(&self.machine))?;
                    }
                    Status::Unavailable => return Err(Error::Unauthorized),
                    _ => {}
                }
            }
            Request::Retry {
                agent_type,
                config_id,
            } => {
                if !matches!(
                    self.target(agent_type, &config_id)?,
                    Status::Failed | Status::AwaitingAuth
                ) {
                    return Err(Error::InvalidRequest);
                }
                self.control(json!({"action":"setup-retry","operationId":id(),"id":config_id}))?;
            }
            Request::CancelSetup {
                agent_type,
                config_id,
            } => {
                if !matches!(
                    self.target(agent_type, &config_id)?,
                    Status::Preparing | Status::Failed | Status::AwaitingAuth
                ) {
                    return Err(Error::InvalidRequest);
                }
                self.control(json!({"action":"setup-cancel","operationId":id(),"id":config_id}))?;
            }
            Request::SignIn {
                agent_type,
                config_id,
            } => {
                if !matches!(
                    self.target(agent_type, &config_id)?,
                    Status::Added | Status::AwaitingAuth | Status::Failed
                ) {
                    return Err(Error::InvalidRequest);
                }
                return auth.start(self, agent_type, config_id);
            }
            Request::Progress { ticket } => return auth.progress(&self, &ticket),
            Request::CancelSignIn { ticket } => auth.stop(&ticket)?,
        }
        Ok(Value::Null)
    }
}

impl Host {
    pub(super) async fn provider(&self, data: Value) -> Result<Value, Error> {
        let request = parse::<Request>(data)?;
        let local = Arc::new(Local {
            runtime: self
                .server
                .agent_subsystem
                .active_runtime()
                .ok_or(Error::Busy)?,
            caller: self.caller(),
            ws: self.owner.ws.clone(),
            machine: self.owner.machine.0.clone(),
            cancel: self.cancel.clone(),
        });
        let auth = self.provider_auth.clone();
        tokio::task::spawn_blocking(move || local.handle(&auth, request))
            .await
            .map_err(|_| Error::Unconfirmed)?
    }
}

// Login and managed runtime download can outlive a normal UI call. A ticket
// belongs only to this verified connection. No auth material enters Flock.
#[derive(Default, Clone)]
pub(super) struct Auth(Arc<Mutex<Option<Arc<Login>>>>);

struct Login {
    ticket: String,
    kind: Provider,
    config_id: String,
    cancel: CancellationToken,
    state: Mutex<Value>,
    registered: Notify,
    observed: Notify,
}

impl Auth {
    pub(super) fn close(&self) {
        if let Some(login) = self.0.lock().take() {
            login.cancel.cancel();
        }
    }

    fn stop(&self, ticket: &str) -> Result<(), Error> {
        let mut active = self.0.lock();
        if active.as_ref().is_some_and(|login| login.ticket != ticket) {
            return Err(Error::Unauthorized);
        }
        if let Some(login) = active.take() {
            login.cancel.cancel();
        }
        Ok(())
    }

    fn progress(&self, local: &Local, ticket: &str) -> Result<Value, Error> {
        let login = self
            .0
            .lock()
            .as_ref()
            .filter(|l| l.ticket == ticket)
            .cloned()
            .ok_or(Error::Unauthorized)?;
        if login.cancel.is_cancelled() {
            return Ok(json!({"status":"failed"}));
        }
        match local.target(login.kind, &login.config_id) {
            Ok(Status::Added | Status::AwaitingAuth | Status::Failed) => {}
            Ok(_) | Err(Error::Unauthorized) => {
                login.cancel.cancel();
                return Ok(json!({"status":"failed"}));
            }
            Err(e) => return Err(e),
        }
        login.observed.notify_one();
        Ok(login.state.lock().clone())
    }

    fn start(&self, local: Arc<Local>, kind: Provider, config_id: String) -> Result<Value, Error> {
        let mut active = self.0.lock();
        if local.cancel.is_cancelled() {
            return Err(Error::Closed);
        }
        if active.as_ref().is_some_and(|l| {
            !matches!(
                l.state.lock().get("status").and_then(Value::as_str),
                Some("verified" | "failed")
            )
        }) {
            return Err(Error::Busy);
        }
        let login = Arc::new(Login {
            ticket: id(),
            kind,
            config_id,
            cancel: local.cancel.child_token(),
            state: Mutex::new(json!({"status":"starting"})),
            registered: Notify::new(),
            observed: Notify::new(),
        });
        *active = Some(login.clone());
        let reply = json!({"ticket":login.ticket});
        lody_task_scope::spawn_named("app_server.next_provider_login", login.run(local));
        Ok(reply)
    }
}

fn verified(out: &AcpAuthenticateOutcome, request: &str, kind: Provider) -> bool {
    out.request_id == request
        && out.agent_type == kind.key()
        && out.success
        && out.disposition == "authenticated"
        && out.auth_required == Some(false)
        && out.capabilities_refreshed == Some(true)
}

// The CLI parser checks each provider's HTTPS domain and path. Narrow it to
// device links: no generic OAuth, form input or authorization-code exchange.
fn device_url(kind: Provider, url: &str) -> bool {
    if url.len() > 4096
        || url
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return false;
    }
    let Some((host, path)) = url.strip_prefix("https://").and_then(|s| s.split_once('/')) else {
        return false;
    };
    if !host
        .bytes()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-'))
    {
        return false;
    }
    let domain = |d: &str| {
        host == d
            || host
                .strip_suffix(d)
                .is_some_and(|prefix| prefix.ends_with('.'))
    };
    let path = path.split(['?', '#']).next().unwrap_or_default();
    match kind {
        Provider::Codex => {
            host == "auth.openai.com" && path.trim_end_matches('/') == "codex/device"
        }
        Provider::Grok => {
            domain("accounts.x.ai")
                && matches!(path.trim_end_matches('/'), "oauth2/device" | "device")
        }
        Provider::Kimi => {
            (domain("kimi.com") || domain("kimi.ai"))
                && path.trim_end_matches('/') == "code/authorize_device"
        }
    }
}

fn progress(event: AcpAuthenticationProgress, request: &str, kind: Provider) -> Option<Value> {
    if event.request_id != request || event.agent_type != kind.key() {
        return None;
    }
    match event.status.as_str() {
        "runtime-download" => Some(
            json!({"status":"installing","percent":event.runtime_percent.filter(|n| *n <= 100)}),
        ),
        "authorization"
            if event.accepts_authorization_code != Some(true) && event.form.is_none() =>
        {
            let url = event.authorization_url.filter(|s| device_url(kind, s))?;
            let code = event.user_code.filter(|s| {
                (4..=32).contains(&s.len())
                    && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
            });
            Some(json!({"status":"authorize","url":url,"userCode":code}))
        }
        "authenticated" => Some(json!({"status":"checking"})),
        _ => None,
    }
}

impl Login {
    fn authenticate(
        &self,
        local: &Local,
        kind: Provider,
        config_id: &str,
        request_id: &str,
    ) -> bool {
        if !matches!(
            local.target(kind, config_id),
            Ok(Status::Added | Status::AwaitingAuth | Status::Failed)
        ) || self.cancel.is_cancelled()
        {
            return false;
        }
        let request = AcpAuthenticateRequest {
            workspace_id: local.ws.clone(),
            request_id: request_id.to_owned(),
            action: AcpAuthenticateAction::Start {
                config_id: config_id.to_owned(),
                method_id: None,
            },
        };
        let outcome = local
            .runtime
            .authenticate_acp(&local.caller, &request, &|event| {
                // The daemon emits "starting" after registering its cancel handle.
                self.registered.notify_one();
                if !self.cancel.is_cancelled()
                    && let Some(snapshot) = progress(event, request_id, kind)
                {
                    *self.state.lock() = snapshot;
                }
            });
        !self.cancel.is_cancelled()
            && outcome.is_ok_and(|out| verified(&out, request_id, kind))
            && matches!(local.target(kind, config_id), Ok(Status::Added))
    }

    // A lost start response must not leave a login running in an otherwise
    // healthy window. A live UI renews this lease throughout installation.
    async fn abandoned(&self) {
        loop {
            tokio::select! {
                () = self.cancel.cancelled() => break,
                () = self.observed.notified() => {},
                () = tokio::time::sleep(std::time::Duration::from_secs(90)) => {
                    self.cancel.cancel();
                    break;
                }
            }
        }
        self.registered.notified().await;
    }

    async fn run(self: Arc<Self>, local: Arc<Local>) {
        let request_id = id();
        let runner = self.clone();
        let host = local.clone();
        let request = request_id.clone();
        let mut work = tokio::task::spawn_blocking(move || {
            runner.authenticate(&host, runner.kind, &runner.config_id, &request)
        });
        let done = tokio::select! {
            result = &mut work => result.unwrap_or(false),
            () = self.abandoned() => {
                let cancelled = tokio::task::spawn_blocking(move || {
                    local.runtime.authenticate_acp(&local.caller, &AcpAuthenticateRequest {
                        workspace_id: local.ws.clone(),
                        request_id: id(),
                        action: AcpAuthenticateAction::Cancel { authentication_request_id: request_id },
                    }, &|_| {})
                }).await;
                if !matches!(cancelled, Ok(Ok(_))) {
                    lody_telemetry::tracing::warn!("Desktop provider sign-in cancellation was not confirmed");
                }
                drop(work.await);
                false
            }
        };
        *self.state.lock() = json!({"status": if done { "verified" } else { "failed" }});
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_app::{ParsedMachineAgentConfigRpc, parse_machine_agent_config_rpc_params};
    use lody_engine::LoroEngineHub;
    use lody_ports::{DataPlaneSyncPort, MachineId};

    #[test]
    fn builtin_setup_uses_owner_store_and_only_published_agent_is_selectable() {
        let dir = tempfile::tempdir().unwrap();
        let mid = "machine-next";
        let ws = WorkspaceId("local".into());
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).unwrap();
        let control = |op| {
            hub.control_machine_agents_with_capabilities(
                &ws,
                op,
                &["machineAgentConfig", "providerSetup"],
            )
            .unwrap()
        };
        let kind = Provider::Codex;
        let read = || entry(&control(json!({"action":"list"})), mid, kind, false).unwrap();
        let choices = || hub.list_machine_agent_configs(&ws, mid).unwrap();
        assert!(read().status == Status::Available);
        let ParsedMachineAgentConfigRpc::Operation {
            normalized,
            setup_requested: true,
            ..
        } = parse_machine_agent_config_rpc_params(&kind.save(mid)).unwrap()
        else {
            panic!("expected durable setup")
        };
        let saved = control(normalized);
        assert_eq!(saved["ok"], true);
        let config = saved["id"].as_str().unwrap();
        let stored = hub.read_provider_config(&ws, mid, config).unwrap().unwrap();
        assert_eq!(stored["agentType"], "codex");
        assert_eq!(stored["env"], json!({}));
        assert!(stored.get("customAcp").is_none());
        assert!(read().status == Status::Preparing);
        assert!(choices().is_empty());
        let settle = |attempt, status| {
            control(json!({"action":"_settle","id":config,"attempt":attempt,"status":status}))
        };
        assert_eq!(settle(1, "awaiting-auth")["ok"], true);
        assert!(read().status == Status::AwaitingAuth);
        assert!(choices().is_empty());
        assert_eq!(
            control(json!({"action":"setup-retry","operationId":id(),"id":config}))["ok"],
            true
        );
        assert_eq!(settle(1, "verified")["code"], "conflict");
        assert!(choices().is_empty());
        assert_eq!(settle(2, "verified")["ok"], true);
        assert!(read().status == Status::Added);
        assert_eq!(read().config_id.as_deref(), Some(config));
        assert_eq!(choices()[0]["id"], config);
    }

    #[test]
    fn device_setup_rejects_launch_fields_foreign_accounts_and_unreviewed_rows() {
        for kind in Provider::ALL {
            assert!(kind.supported());
            let good = json!({"action":"add","agentType":kind.key()});
            assert!(parse::<Request>(good.clone()).is_ok());
            for key in [
                "command",
                "args",
                "configId",
                "env",
                "machineId",
                "profile",
                "credentials",
                "runtimeOverrides",
            ] {
                let mut bad = good.clone();
                bad[key] = json!("not accepted");
                assert!(parse::<Request>(bad).is_err());
            }
        }
        assert!(parse::<Request>(json!({"action":"add","agentType":"custom"})).is_err());
        assert!(parse::<Request>(json!({"action":"signIn","configId":"x","agentType":"codex","authorizationCode":"x"})).is_err());
        let kind = Provider::Kimi;
        let config = kind.save("host")["config"].clone();
        let rows = json!({"configs":[config],"preparing":[],"pendingReview":[]});
        let hidden = |v: &Value| {
            let row = entry(v, "host", kind, false).unwrap();
            assert!(row.status == Status::Unavailable);
            assert!(row.config_id.is_none());
        };
        for (key, value) in [
            ("env", json!({"KEY":{"set":true}})),
            ("machineId", json!("other")),
            ("runtimeOverrides", json!({"kimiPath":"local"})),
            ("accountProfile", json!({})),
            ("enabled", json!(false)),
        ] {
            let mut bad = rows.clone();
            bad["configs"][0][key] = value;
            hidden(&bad);
        }
        hidden(&json!({"configs":[],"preparing":[],"pendingReview":[config]}));
        hidden(
            &json!({"configs":[config],"preparing":[{"status":"failed","config":config}],"pendingReview":[]}),
        );
    }

    #[test]
    fn only_matching_device_progress_is_disclosed_and_login_requires_a_real_probe() {
        let kind = Provider::Codex;
        let url = "https://auth.openai.com/codex/device";
        let mut event: AcpAuthenticationProgress = serde_json::from_value(json!({
            "requestId":"job","agentType":"codex","status":"authorization",
            "authorizationUrl":url,"userCode":"ABCD-1234","output":"private stdout",
            "error":"private error","message":"private message"
        }))
        .unwrap();
        assert!(progress(event.clone(), "other", kind).is_none());
        assert_eq!(
            progress(event.clone(), "job", kind).unwrap(),
            json!({"status":"authorize","url":url,"userCode":"ABCD-1234"})
        );
        for invalid in [
            "file:///tmp/value",
            "https://auth.openai.com@example.invalid/codex/device",
            "https://auth.openai.com/oauth/authorize",
            "https://accounts.x.ai/device",
        ] {
            event.authorization_url = Some(invalid.to_owned());
            assert!(progress(event.clone(), "job", kind).is_none());
        }
        let mut outcome = AcpAuthenticateOutcome {
            request_id: "job".to_owned(),
            agent_type: "codex".to_owned(),
            success: true,
            disposition: "authenticated".to_owned(),
            auth_required: Some(false),
            capabilities_refreshed: None,
            auth_methods: None,
            error: None,
        };
        assert!(!verified(&outcome, "job", kind));
        outcome.capabilities_refreshed = Some(true);
        assert!(verified(&outcome, "job", kind));
        outcome.auth_required = Some(true);
        assert!(!verified(&outcome, "job", kind));
    }
}
