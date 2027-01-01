//! [`SorbetControlPort`] backed by Sorbet itself, so both daemons share one store.
//!
//! Reads, credentials and host settings run in a one-shot Node helper around
//! `@sorbetai/control` (`apps/cli/src/sorbet-control-entry.ts`). Custom Provider writes go
//! through a short-lived ACP connector to the shared Sorbet service, whose live registry a
//! separate control process cannot update.

use crate::NoopAcpEventSink;
use crate::launch::{LaunchRequest, env_pipeline, find_js_adapter_entry, resolve};
use crate::managed_runtime::InFlightRegistry;
use crate::node_runtime;
use crate::session::ConnState;
use crate::session::handshake::{NegotiateOptions, negotiate};
use crate::session::process::ProcessSupervisor;
use crate::session::reader::{ReaderCallbacks, spawn_stdout_reader};
use crate::session::rpc::RpcChannel;
use crate::sorbet::{
    SorbetControlCommand, SorbetControlPort, SorbetControlResult, SorbetCustomProvider,
    SorbetProviderAccount, SorbetStoreMirror, StoreMirrorSink, StoreMirrorSubscription,
};
use async_trait::async_trait;
use lody_ports::{
    AcpBinaryProgress, AcpFailure, AgentConfigRecord, ManagedArtifactSource, PortError,
    PortErrorKind, PortResult,
};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncWriteExt as _;
use zeroize::Zeroizing;

const HELPER_FILE: &str = "sorbet-control.js";
const OPERATION_TIMEOUT: Duration = Duration::from_secs(30);
/// How often the store is re-read for changes made outside Lody, as in the TS daemon.
const MIRROR_INTERVAL: Duration = Duration::from_secs(5 * 60);

/// Host facts needed to start Sorbet's own processes.
#[derive(Debug, Clone)]
pub struct SorbetControlHost {
    pub data_dir: PathBuf,
    pub sorbet_data_dir: PathBuf,
    pub install_root: PathBuf,
    pub artifact_source: ManagedArtifactSource,
    pub proxy_url: Option<String>,
    /// Agent spawn environment of this host.
    pub env: BTreeMap<String, String>,
}

/// Sorbet control through Sorbet's own library and service.
#[derive(Debug, Clone)]
pub struct NodeSorbetControl {
    host: Arc<SorbetControlHost>,
}

#[derive(Deserialize)]
struct HelperReply {
    ok: bool,
    #[serde(default)]
    result: Value,
    #[serde(default)]
    error: String,
}

fn unavailable(detail: &str) -> PortError {
    PortError::new(PortErrorKind::Unavailable, detail)
}

fn decode<T: DeserializeOwned>(value: Value) -> PortResult<T> {
    // The decode error may quote the payload, so it stays out of the message.
    serde_json::from_value(value)
        .map_err(|_| PortError::new(PortErrorKind::Internal, "unexpected Sorbet control reply"))
}

fn sorbet_config() -> AgentConfigRecord {
    AgentConfigRecord {
        id: "sorbet-control".into(),
        cli_type: "builtin".into(),
        agent_type: "sorbet".into(),
        name: "Sorbet".into(),
        env: BTreeMap::new(),
        custom_acp: None,
        runtime_overrides: None,
    }
}

impl SorbetControlHost {
    /// Node executable, helper script and environment.
    fn helper(&self) -> PortResult<(PathBuf, PathBuf, BTreeMap<String, String>)> {
        let (node, dist) = if node_runtime::EMBEDDED {
            (
                node_runtime::ensure(
                    &self.install_root,
                    &self.artifact_source,
                    self.proxy_url.as_deref(),
                )?,
                Some(node_runtime::bundle(&self.install_root)?),
            )
        } else {
            (PathBuf::from("node"), None)
        };
        let script =
            find_js_adapter_entry(HELPER_FILE, dist.as_deref(), &self.env).inspect_err(|err| {
                lody_telemetry::tracing::warn!(error = %err, "sorbet control helper unavailable");
            })?;
        let launch_env = BTreeMap::from([(
            "LODY_DATA_DIR".to_string(),
            self.data_dir.to_string_lossy().into_owned(),
        )]);
        let cached_login_shell_env = crate::login_shell_env::get_cached_login_shell_env();
        let env = env_pipeline::apply_env_pipeline(&env_pipeline::EnvPipelineInput {
            cli_type: "builtin",
            agent_type: "sorbet",
            command: &node,
            cwd: None,
            data_dir: &self.data_dir,
            host_env: &self.env,
            user_explicit_env: &BTreeMap::new(),
            login_shell_env: cached_login_shell_env.as_ref(),
            launch_env: &launch_env,
            gh_shim_session_bin_root: None,
            dsh_node_resolver: None,
        })?;
        Ok((node, script, env))
    }

    /// Runs `operation` against the shared Sorbet service over one sessionless connection.
    fn with_service<T>(
        &self,
        operation: impl FnOnce(&dyn Fn(&str, Value) -> Result<Value, AcpFailure>) -> PortResult<T>,
    ) -> PortResult<T> {
        let registry = InFlightRegistry::default();
        let config = sorbet_config();
        let ignore_progress = |_: AcpBinaryProgress| {};
        let mut request = LaunchRequest::new(
            &registry,
            &self.artifact_source,
            &self.install_root,
            self.proxy_url.as_deref(),
            &config,
            &self.env,
            &ignore_progress,
        );
        request.data_dir = Some(&self.data_dir);
        let launch = resolve(&request).inspect_err(|err| {
            lody_telemetry::tracing::warn!(error = %err, "sorbet service launch unavailable");
        })?;
        let workdir = tempfile::Builder::new()
            .prefix("lody-sorbet-provider-")
            .tempdir()
            .map_err(|_| unavailable("Sorbet work directory unavailable"))?;
        let (supervisor, stdout) = ProcessSupervisor::spawn(
            &launch.command,
            &launch.args,
            Some(workdir.path()),
            &launch.env,
            &launch.agent_identity_key,
        )?;
        let state = Arc::new(parking_lot::Mutex::new(ConnState::new(
            &launch.agent_identity_key,
        )));
        let rpc = RpcChannel::new(supervisor, state, Arc::new(NoopAcpEventSink));
        drop(spawn_stdout_reader(
            stdout,
            Arc::clone(&rpc),
            ReaderCallbacks {
                on_elicitation: None,
                on_remote_cancel: None,
                on_history_update: None,
            },
        ));
        let negotiated = negotiate(
            &rpc,
            &NegotiateOptions {
                include_auth_elicitation: false,
                terminal_enabled: false,
                session_hint: None,
                timeout: launch.handshake_timeout,
            },
            None,
        );
        let result = match negotiated {
            Ok(_) => {
                operation(&|method, params| rpc.call_blocking(method, params, OPERATION_TIMEOUT))
            }
            Err(err) => Err(err.into()),
        };
        rpc.shutdown();
        result
    }

    fn write_provider(&self, command: SorbetControlCommand) -> PortResult<SorbetControlResult> {
        let provider = |reply: Value| decode::<SorbetCustomProvider>(reply["provider"].clone());
        self.with_service(|call| match command {
            SorbetControlCommand::ProvidersCreate { provider: input } => {
                let reply = call("_sorbet/providers/custom/create", json!(input))?;
                Ok(SorbetControlResult::ProvidersCreate {
                    provider: provider(reply)?,
                })
            }
            SorbetControlCommand::ProvidersUpdate {
                provider_id,
                provider: edit,
            } => {
                // Sorbet replaces the whole definition: keep its models and catalog references.
                let listed = call("_sorbet/providers/custom/list", json!({}))?;
                let mut next = listed["providers"]
                    .as_array()
                    .and_then(|all| all.iter().find(|p| p["id"] == provider_id.as_str()))
                    .and_then(Value::as_object)
                    .cloned()
                    .ok_or_else(|| {
                        PortError::new(PortErrorKind::NotFound, "Custom provider not found")
                    })?;
                next.remove("id");
                next.insert("providerId".into(), json!(provider_id));
                next.insert("name".into(), json!(edit.name));
                next.insert("protocol".into(), json!(edit.protocol));
                next.insert("baseUrl".into(), json!(edit.base_url));
                if let Some(auth_mode) = edit.auth_mode {
                    next.insert("authMode".into(), json!(auth_mode));
                }
                if let Some(kind) = edit.kind {
                    next.insert("kind".into(), json!(kind));
                }
                if let Some(preset_id) = edit.preset_id {
                    next.insert("presetId".into(), json!(preset_id));
                }
                let reply = call("_sorbet/providers/custom/update", Value::Object(next))?;
                Ok(SorbetControlResult::ProvidersUpdate {
                    provider: provider(reply)?,
                })
            }
            SorbetControlCommand::ProvidersDelete { provider_id } => {
                call(
                    "_sorbet/providers/custom/delete",
                    json!({ "providerId": provider_id }),
                )?;
                Ok(SorbetControlResult::ProvidersDelete)
            }
            SorbetControlCommand::ProviderAccountsCreate { account: input } => {
                let reply = call("_sorbet/providers/accounts/create", json!(input))?;
                Ok(SorbetControlResult::ProviderAccountsCreate {
                    account: decode::<SorbetProviderAccount>(reply["account"].clone())?,
                })
            }
            SorbetControlCommand::ProviderAccountsUpdate {
                provider_id,
                account: edit,
            } => {
                let reply = call(
                    "_sorbet/providers/accounts/update",
                    json!({
                        "providerId": provider_id,
                        "name": edit.name,
                    }),
                )?;
                Ok(SorbetControlResult::ProviderAccountsUpdate {
                    account: decode::<SorbetProviderAccount>(reply["account"].clone())?,
                })
            }
            SorbetControlCommand::ProviderAccountsDelete { provider_id } => {
                call(
                    "_sorbet/providers/accounts/delete",
                    json!({ "providerId": provider_id }),
                )?;
                Ok(SorbetControlResult::ProviderAccountsDelete)
            }
            _ => Err(PortError::new(
                PortErrorKind::Internal,
                "not a Sorbet provider write",
            )),
        })
    }
}

impl NodeSorbetControl {
    pub fn new(host: SorbetControlHost) -> Self {
        Self {
            host: Arc::new(host),
        }
    }

    async fn run_helper(&self, method: &str, params: Value) -> PortResult<Value> {
        let host = Arc::clone(&self.host);
        let (node, script, env) = tokio::task::spawn_blocking(move || host.helper())
            .await
            .map_err(|_| unavailable("Sorbet control setup interrupted"))??;
        let mut child = tokio::process::Command::new(node)
            .arg(script)
            .env_clear()
            .envs(env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| unavailable("Sorbet control could not start"))?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| unavailable("Sorbet control input unavailable"))?;
        let input = json!({ "method": method, "params": params }).to_string();
        let output = tokio::time::timeout(OPERATION_TIMEOUT, async move {
            stdin.write_all(input.as_bytes()).await?;
            drop(stdin);
            child.wait_with_output().await
        })
        .await
        .map_err(|_| PortError::new(PortErrorKind::Timeout, "Sorbet control timed out"))?
        .map_err(|_| unavailable("Sorbet control stopped early"))?;
        let reply: HelperReply = serde_json::from_slice(&output.stdout)
            .map_err(|_| unavailable("Sorbet control returned no reply"))?;
        if reply.ok {
            return Ok(reply.result);
        }
        lody_telemetry::tracing::warn!(method, error = %reply.error, "sorbet control failed");
        Err(unavailable("Sorbet control operation failed"))
    }
}

#[async_trait]
impl SorbetControlPort for NodeSorbetControl {
    async fn execute(&self, command: SorbetControlCommand) -> PortResult<SorbetControlResult> {
        if matches!(
            command,
            SorbetControlCommand::ProvidersCreate { .. }
                | SorbetControlCommand::ProvidersUpdate { .. }
                | SorbetControlCommand::ProvidersDelete { .. }
                | SorbetControlCommand::ProviderAccountsCreate { .. }
                | SorbetControlCommand::ProviderAccountsUpdate { .. }
                | SorbetControlCommand::ProviderAccountsDelete { .. }
        ) {
            let host = Arc::clone(&self.host);
            return tokio::task::spawn_blocking(move || host.write_provider(command))
                .await
                .map_err(|_| unavailable("Sorbet provider write interrupted"))?;
        }
        let mut params = serde_json::to_value(&command).map_err(|_| {
            PortError::new(PortErrorKind::Internal, "Sorbet command encoding failed")
        })?;
        let method = params
            .as_object_mut()
            .and_then(|fields| fields.remove("method"))
            .and_then(|method| method.as_str().map(ToOwned::to_owned))
            .unwrap_or_default();
        decode(self.run_helper(&method, params).await?)
    }

    async fn execute_with_secrets(
        &self,
        command: SorbetControlCommand,
        secrets: BTreeMap<String, Zeroizing<String>>,
    ) -> PortResult<SorbetControlResult> {
        // Keys are entered through sign-in; dropping one silently would look like success.
        if !secrets.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Sorbet credentials are added through sign-in",
            ));
        }
        self.execute(command).await
    }

    async fn read_store_mirror(&self) -> PortResult<Option<SorbetStoreMirror>> {
        // Opening control would create the store on a machine that never used Sorbet.
        if !self.host.sorbet_data_dir.exists() {
            return Ok(None);
        }
        decode(self.run_helper("store-mirror", json!({})).await?).map(Some)
    }

    async fn subscribe_store_mirror(
        &self,
        sink: Arc<dyn StoreMirrorSink>,
    ) -> PortResult<StoreMirrorSubscription> {
        let control = self.clone();
        let task = tokio::spawn(async move {
            let mut ticks = tokio::time::interval(MIRROR_INTERVAL);
            loop {
                ticks.tick().await;
                match control.read_store_mirror().await {
                    Ok(Some(mirror)) => sink.on_store_mirror_changed(mirror),
                    Ok(None) => {}
                    Err(err) => {
                        lody_telemetry::tracing::warn!(error = %err.message, "sorbet store mirror failed to read");
                    }
                }
            }
        });
        Ok(StoreMirrorSubscription::from_unsubscribe(move || {
            task.abort();
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    /// Runs the port against `script` standing in for the bundled helper.
    #[allow(clippy::disallowed_methods)] // The test needs the real `node` from PATH.
    fn control(dir: &Path, script: &str) -> NodeSorbetControl {
        std::fs::write(dir.join("package.json"), r#"{"type":"module"}"#).expect("manifest");
        std::fs::write(dir.join(HELPER_FILE), script).expect("helper");
        NodeSorbetControl::new(SorbetControlHost {
            data_dir: dir.to_path_buf(),
            sorbet_data_dir: dir.join(".sorbet"),
            install_root: dir.join("runtimes"),
            artifact_source: ManagedArtifactSource::Disabled,
            proxy_url: None,
            env: BTreeMap::from([
                (
                    "PATH".to_string(),
                    std::env::var("PATH").unwrap_or_default(),
                ),
                (
                    "LODY_ACP_DIST_DIR".to_string(),
                    dir.to_string_lossy().into_owned(),
                ),
            ]),
        })
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn helper_receives_the_command_and_this_daemons_data_dir() {
        let dir = tempfile::tempdir().expect("tempdir");
        let port = control(
            dir.path(),
            r#"
import { readFileSync } from 'node:fs';
const { method, params } = JSON.parse(readFileSync(0, 'utf8'));
const locale = JSON.stringify([method, params, process.env.LODY_DATA_DIR]);
console.log(JSON.stringify({ ok: true, result: { type: method, settings: { locale } } }));
"#,
        );
        let reply = port
            .execute(SorbetControlCommand::HostSettingsGet {
                include_harness_feedback: false,
                include_locale: true,
            })
            .await
            .expect("settings");
        let SorbetControlResult::HostSettingsGet { settings } = reply else {
            panic!("unexpected reply {reply:?}");
        };
        assert_eq!(
            serde_json::from_str::<Value>(&settings.locale.expect("locale")).expect("json"),
            json!(["sorbet/host-settings-get", { "includeLocale": true }, dir.path()])
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn failures_carry_no_helper_output_and_keys_are_refused() {
        let dir = tempfile::tempdir().expect("tempdir");
        for script in [
            "console.log(JSON.stringify({ ok: false, error: 'sk-leak' }));",
            "console.error('sk-leak'); process.exit(1);",
        ] {
            let err = control(dir.path(), script)
                .execute(SorbetControlCommand::ProvidersList)
                .await
                .expect_err("must fail");
            assert!(!err.message.contains("sk-leak"), "{}", err.message);
        }
        let port = control(dir.path(), "throw new Error('must not start')");
        let secrets = BTreeMap::from([("apiKey".to_string(), Zeroizing::new("k".to_string()))]);
        let refused = port
            .execute_with_secrets(SorbetControlCommand::ProvidersList, secrets)
            .await
            .expect_err("refused");
        assert_eq!(refused.kind, PortErrorKind::InvalidInput);
        // No Sorbet store yet: reading the mirror must not create one.
        assert!(port.read_store_mirror().await.expect("mirror").is_none());
        assert!(!dir.path().join(".sorbet").exists());
    }
}
