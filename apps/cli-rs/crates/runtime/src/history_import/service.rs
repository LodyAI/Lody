//! Lists, imports and refreshes agent conversations as sessions of a local project
//! (TypeScript `local-project-history-sync-service.ts`).

use super::plan::{ImportCursor, LastImport, Refresh, plan_refresh, replace_blocker};
use super::{HASH_VERSION, HistoryProvider, ImportedReplay, js_text, list_project_history};
use crate::DaemonRuntime;
use crate::acp_helpers::{merge_agent_spawn_env, parse_agent_config_record};
use crate::managed_profile::codex_broker::CodexCredentialBroker;
use crate::managed_profile::codex_store::{CodexAuthProfileSpec, CodexProfileStore};
use crate::managed_profile::process_lease::{ProfileProcessLease, register_profile_process};
use crate::managed_profile::{
    ResolvedManagedProfile, parse_provider_account_binding, prepare_managed_profile_env,
    resolve_profile_data_dir, resolve_profile_for_provider, sync_claude_shared_assets,
};
use chrono::DateTime;
use lody_ports::{
    AcpSpawnSpec, AgentConfigRecord, AgentHistorySession, DataPlaneRoom, DataPlaneSyncPort,
    LoroSessionDocMutation, PortError, PortErrorKind, PortResult, ProjectHistoryAction,
    ProjectHistoryPort, ProjectHistoryRequest, UserId, WorkspaceId, format_iso_millis,
};
use parking_lot::Mutex;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::Arc;

/// Conversations kept in the project's catalog, newest first.
const MAX_CATALOG_SESSIONS: usize = 100;
const MAX_TITLE_UTF16: usize = 80;

/// Imports running now, one per provider and project.
static RUNNING: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());
/// Providers of one project share its catalog row, which is read, changed and written back.
static CATALOG_WRITE: Mutex<()> = Mutex::new(());

struct Running(String);

impl Running {
    fn start(key: String, provider: &str) -> PortResult<Self> {
        if RUNNING.lock().insert(key.clone()) {
            Ok(Self(key))
        } else {
            Err(failed(format!(
                "{provider} history sync is already running for this local project"
            )))
        }
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        RUNNING.lock().remove(&self.0);
    }
}

fn failed(message: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::Internal, message)
}

fn date_ms(value: Option<&str>) -> Option<i64> {
    Some(
        DateTime::parse_from_rfc3339(value?)
            .ok()?
            .timestamp_millis(),
    )
}

pub(crate) struct RuntimeProjectHistory {
    runtime: DaemonRuntime,
}

/// A session of this project that already holds, or once ran, an agent conversation.
#[derive(Clone)]
struct Existing {
    session_id: String,
    meta: Map<String, Value>,
}

impl Existing {
    fn import_status(&self) -> Option<&str> {
        self.meta.get("externalHistory")?["status"].as_str()
    }
}

struct Listing {
    sessions: Vec<AgentHistorySession>,
    /// By agent session id.
    existing: HashMap<String, Existing>,
}

impl Listing {
    fn find(&self, id: &str) -> Option<&AgentHistorySession> {
        self.sessions.iter().find(|info| info.session_id == id)
    }
}

enum Imported {
    Refreshed,
    Skipped,
    Conflicted,
}

struct ResolvedHistoryProvider {
    config: AgentConfigRecord,
    profile: Option<ResolvedManagedProfile>,
}

struct PreparedHistoryLaunch {
    spec: AcpSpawnSpec,
    _lease: Option<ProfileProcessLease>,
    _broker: Option<CodexCredentialBroker>,
}

/// One request: its project, its provider and the storage it writes to.
struct Import<'a> {
    runtime: &'a DaemonRuntime,
    store: Arc<dyn DataPlaneSyncPort>,
    workspace_id: &'a WorkspaceId,
    user_id: &'a UserId,
    project_id: &'a str,
    root: PathBuf,
    provider: HistoryProvider,
    /// The Provider the user picked, or the only one configured for this agent.
    config: Option<ResolvedHistoryProvider>,
    picked_config_id: Option<&'a str>,
}

impl RuntimeProjectHistory {
    pub(crate) fn new(runtime: DaemonRuntime) -> Self {
        Self { runtime }
    }
}

impl ProjectHistoryPort for RuntimeProjectHistory {
    fn run(
        &self,
        workspace_id: &WorkspaceId,
        user_id: &UserId,
        request: &ProjectHistoryRequest,
    ) -> PortResult<Value> {
        let store = self.runtime.data_plane.clone().ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "Session storage is unavailable.",
            )
        })?;
        let machine_id = &self.runtime.deps.machine_id.0;
        let project_id = request.local_project_id.0.as_str();
        let root = store
            .read_local_project_entry(workspace_id, machine_id, project_id)?
            .and_then(|project| Some(PathBuf::from(project["rootPath"].as_str()?)))
            .ok_or_else(|| {
                PortError::new(
                    PortErrorKind::NotFound,
                    format!("Local project not found in workspace: {project_id}"),
                )
            })?;
        let provider = HistoryProvider {
            cli_type: request.provider.cli_type.clone(),
            agent_type: request.provider.agent_type.clone(),
        };
        let key = provider.key();
        let _running = Running::start(
            format!("{key}:{}:{machine_id}:{project_id}", workspace_id.0),
            &key,
        )?;
        let picked_config_id = request.provider.agent_config_id.as_deref();
        let import = Import {
            runtime: &self.runtime,
            config: provider_config(
                &self.runtime,
                store.as_ref(),
                workspace_id,
                machine_id,
                &provider,
                picked_config_id,
            )?,
            store,
            workspace_id,
            user_id,
            project_id,
            root,
            provider,
            picked_config_id,
        };
        match &request.action {
            ProjectHistoryAction::List => import.write_catalog(&import.list(&[])?),
            ProjectHistoryAction::Import { acp_session_ids } => import.import(acp_session_ids),
            ProjectHistoryAction::ResolveConflict {
                session_id,
                acp_session_id,
            } => import.resolve_conflict(session_id, acp_session_id),
        }
    }
}

/// Resolves a provider config and its bound managed account profile (if any) via
/// `managed_profile::resolve_profile_for_provider`, failing closed so a bound provider
/// never falls back to the machine's default account.
fn resolve_history_provider(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    id: &str,
    raw: &Value,
) -> PortResult<ResolvedHistoryProvider> {
    let config = parse_agent_config_record(id, raw);
    let binding = parse_provider_account_binding(raw)?;
    let profile = if let Some(data_dir) =
        resolve_profile_data_dir(runtime.project_catalog_data_dir.as_deref())
    {
        resolve_profile_for_provider(
            &data_dir,
            &workspace_id.0,
            &runtime.deps.machine_id.0,
            &config,
            &binding,
            false,
        )?
    } else if binding.account_profile.is_some() || binding.codex_auth.is_some() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Managed account profile data directory unavailable",
        ));
    } else {
        None
    };
    Ok(ResolvedHistoryProvider { config, profile })
}

fn provider_config(
    runtime: &DaemonRuntime,
    store: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    provider: &HistoryProvider,
    picked: Option<&str>,
) -> PortResult<Option<ResolvedHistoryProvider>> {
    let matching = |config: &Value| {
        config["machineId"] == machine_id
            && config["cliType"] == provider.cli_type.as_str()
            && config["agentType"] == provider.agent_type.as_str()
    };
    if let Some(id) = picked {
        return store
            .read_agent_config(workspace_id, machine_id, id)?
            .filter(|config| config["id"] == id && matching(config))
            .ok_or_else(|| {
                failed("The selected history Provider is unavailable or does not match this machine and agent.")
            })
            .and_then(|config| resolve_history_provider(runtime, workspace_id, id, &config).map(Some));
    }
    let mut configs = store.list_machine_agent_configs(workspace_id, machine_id)?;
    configs.retain(matching);
    match configs.as_slice() {
        [only] => only["id"]
            .as_str()
            .map(|id| resolve_history_provider(runtime, workspace_id, id, only))
            .transpose(),
        _ => Ok(None),
    }
}

impl Import<'_> {
    fn now_ms(&self) -> i64 {
        self.runtime.deps.clock.now_epoch_ms().as_i64()
    }

    fn prepare_launch(
        &self,
        resolved: Option<&ResolvedHistoryProvider>,
    ) -> PortResult<PreparedHistoryLaunch> {
        let mut effective_cfg = match resolved {
            Some(r) => r.config.clone(),
            None => parse_agent_config_record(
                &self.provider.key(),
                &json!({
                    "cliType": self.provider.cli_type,
                    "agentType": self.provider.agent_type,
                }),
            ),
        };
        let profile = resolved.and_then(|r| r.profile.as_ref());
        let mut broker = None;
        if let Some(p) = profile {
            if let ResolvedManagedProfile::AgentOauth(agent) = p
                && agent.agent_type == "claude"
                && let Some(host_home) = lody_env::home_dir()
            {
                sync_claude_shared_assets(agent, &host_home);
            }
            if let ResolvedManagedProfile::Codex(codex) = p
                && let CodexAuthProfileSpec::ApiKey { ref base_url, .. } = codex.profile
            {
                let data_dir =
                    resolve_profile_data_dir(self.runtime.project_catalog_data_dir.as_deref())
                        .ok_or_else(|| {
                            PortError::new(
                                PortErrorKind::Unavailable,
                                "Managed Codex profile data directory unavailable",
                            )
                        })?;
                let api_key = CodexProfileStore::from_data_dir(&data_dir).api_key(codex)?;
                broker = Some(CodexCredentialBroker::start(base_url, &api_key)?);
            }
            p.apply_config_env(
                &mut effective_cfg.env,
                broker.as_ref().map(|b| b.base_url.as_str()),
                broker.as_ref().map(|b| b.capability.as_str()),
            );
        }
        let deps = &self.runtime.deps;
        let mut spec =
            deps.artifacts
                .resolve_acp_launch_spec(&effective_cfg, &self.root, Vec::new())?;
        let host_env = (deps.agent_env_builder)(&spec.command);
        spec.env = merge_agent_spawn_env(&effective_cfg, host_env, spec.env);
        let lease = if let Some(p) = profile {
            spec.env = prepare_managed_profile_env(
                p,
                &spec.env,
                broker.as_ref().map(|b| b.base_url.as_str()),
                broker.as_ref().map(|b| b.capability.as_str()),
            );
            if p.uses_lease() {
                Some(register_profile_process(
                    p.profile_dir(),
                    true,
                    false,
                    p.error_subject(),
                )?)
            } else {
                None
            }
        } else {
            None
        };
        Ok(PreparedHistoryLaunch {
            spec,
            _lease: lease,
            _broker: broker,
        })
    }

    /// Reads one conversation with the Provider that will continue it.
    fn read(
        &self,
        acp_session_id: &str,
        config: Option<&ResolvedHistoryProvider>,
    ) -> PortResult<ImportedReplay> {
        let replay = self
            .prepare_launch(config)
            .and_then(|launch| {
                self.runtime
                    .deps
                    .acp
                    .read_history_session(&launch.spec, acp_session_id)
            })
            .map_err(|error| {
                failed(format!(
                    "Failed to load {} session {acp_session_id}: {}",
                    self.provider.key(),
                    error.message()
                ))
            })?;
        let now = DateTime::from_timestamp_millis(self.now_ms()).unwrap_or_default();
        Ok(super::materialize_replay(
            &replay,
            &self.provider,
            acp_session_id,
            &self.user_id.0,
            now,
        ))
    }

    fn list(&self, required_ids: &[String]) -> PortResult<Listing> {
        let launch = self.prepare_launch(self.config.as_ref())?;
        let sessions = list_project_history(
            self.runtime.deps.acp.as_ref(),
            &launch.spec,
            &self.root,
            &self.provider,
            required_ids,
        )
        .map_err(|error| failed(error.message()))?;
        drop(launch);
        let mut listing = Listing {
            existing: self.existing()?,
            sessions,
        };
        self.bind_provider(&mut listing)?;
        Ok(listing)
    }

    /// Whether the session belongs to this project and could continue with this provider.
    fn is_ours(&self, meta: &Map<String, Value>) -> bool {
        let text = |key: &str| meta.get(key).and_then(Value::as_str);
        let project = meta.get("project").unwrap_or(&Value::Null);
        text("machineId") == Some(self.runtime.deps.machine_id.0.as_str())
            && text("cliType") == Some(self.provider.cli_type.as_str())
            && text("agentType") == Some(self.provider.agent_type.as_str())
            && project["kind"] == "local"
            && project["localProjectId"] == self.project_id
            && match (self.picked_config_id, text("agentConfigId")) {
                (Some(picked), Some(bound)) => picked == bound,
                _ => true,
            }
    }

    /// The conversation a session was imported from with this provider.
    fn source_id<'m>(&self, meta: &'m Map<String, Value>) -> Option<&'m str> {
        let external = meta.get("externalHistory")?;
        (external["provider"]["cliType"] == self.provider.cli_type.as_str()
            && external["provider"]["agentType"] == self.provider.agent_type.as_str())
        .then(|| external["sourceAcpSessionId"].as_str())?
    }

    fn existing(&self) -> PortResult<HashMap<String, Existing>> {
        let mut sessions = self
            .store
            .list_workspace_session_meta_fields(self.workspace_id)?;
        sessions.retain(|(_, meta)| self.is_ours(meta));
        // When two sessions hold the same conversation, the first one created wins.
        sessions.sort_by_cached_key(|(id, meta)| {
            let created = date_ms(meta.get("createdAt").and_then(Value::as_str));
            (created.unwrap_or(0), id.clone())
        });
        let mut existing = HashMap::new();
        for (session_id, meta) in sessions {
            let own = meta.get("acpSessionId").and_then(Value::as_str);
            let ids: Vec<String> = [self.source_id(&meta), own]
                .into_iter()
                .flatten()
                .map(ToOwned::to_owned)
                .collect();
            for id in ids {
                existing.entry(id).or_insert_with(|| Existing {
                    session_id: session_id.clone(),
                    meta: meta.clone(),
                });
            }
        }
        Ok(existing)
    }

    /// Older imports name no Provider. Give them this one if it lists their conversation, so
    /// that continuing them finds it.
    fn bind_provider(&self, listing: &mut Listing) -> PortResult<()> {
        let Some(config) = &self.config else {
            return Ok(());
        };
        for info in &listing.sessions {
            let Some(existing) = listing.existing.get_mut(&info.session_id) else {
                continue;
            };
            let unbound = existing
                .meta
                .get("agentConfigId")
                .is_none_or(|id| id.as_str().is_none_or(str::is_empty));
            if unbound && self.source_id(&existing.meta) == Some(&info.session_id) {
                self.update(existing, [("agentConfigId", json!(config.config.id))])?;
            }
        }
        Ok(())
    }

    fn update<const N: usize>(
        &self,
        existing: &mut Existing,
        fields: [(&str, Value); N],
    ) -> PortResult<()> {
        let fields: BTreeMap<String, Value> = fields
            .into_iter()
            .map(|(key, value)| (key.to_owned(), value))
            .collect();
        self.store.update_loro_session_meta_fields(
            self.workspace_id,
            &existing.session_id,
            &fields,
        )?;
        existing.meta.extend(fields);
        self.changed(DataPlaneRoom::Meta);
        Ok(())
    }

    /// Tells the UI and cloud sync about a write.
    fn changed(&self, room: DataPlaneRoom) {
        if let Some(sink) = self.runtime.push_sink_slot.read().clone() {
            sink.notify_room_updated(&self.workspace_id.0, room);
        }
    }

    fn title(&self, info: &AgentHistorySession) -> String {
        let mut title = info.title.clone().unwrap_or_default();
        js_text::strip_internal_prompt(&mut title, 0);
        let words: Vec<&str> = title
            .split(js_text::is_js_space)
            .filter(|word| !word.is_empty())
            .collect();
        let mut short = String::new();
        let mut left = MAX_TITLE_UTF16;
        for c in words.join(" ").chars() {
            let Some(rest) = left.checked_sub(c.len_utf16()) else {
                break;
            };
            left = rest;
            short.push(c);
        }
        if short.is_empty() {
            format!("{} session", self.provider.key())
        } else {
            short
        }
    }

    fn write_catalog(&self, listing: &Listing) -> PortResult<Value> {
        let now = self.now_ms();
        let mut items: Vec<Value> = listing
            .sessions
            .iter()
            .map(|info| {
                let existing = listing.existing.get(&info.session_id);
                let status = match existing.map(Existing::import_status) {
                    None | Some(Some("metadata_only")) => "available",
                    Some(Some("sync_conflict")) => "sync_conflict",
                    Some(_) => "imported",
                };
                let mut item = json!({
                    "acpSessionId": info.session_id,
                    "title": self.title(info),
                    "status": status,
                });
                if let Some(updated_at) = &info.updated_at {
                    item["updatedAt"] = json!(updated_at);
                }
                if let Some(existing) = existing {
                    item["importedSessionId"] = json!(existing.session_id);
                }
                item
            })
            .collect();
        items.sort_by_cached_key(|item| {
            let updated = date_ms(item["updatedAt"].as_str()).unwrap_or(0);
            (std::cmp::Reverse(updated), item["title"].to_string())
        });
        items.truncate(MAX_CATALOG_SESSIONS);

        let machine_id = &self.runtime.deps.machine_id.0;
        let room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{}:mf:{machine_id}", self.workspace_id.0),
        };
        let _writing = CATALOG_WRITE.lock();
        // The project may have been removed while the agent was running.
        if let Some(mut project) =
            self.store
                .read_local_project_entry(self.workspace_id, machine_id, self.project_id)?
        {
            let key = match self.picked_config_id {
                Some(id) => format!("{}:{id}", self.provider.key()),
                None => self.provider.key(),
            };
            let by_id: Map<String, Value> = items
                .iter()
                .filter_map(|item| Some((item["acpSessionId"].as_str()?.to_owned(), item.clone())))
                .collect();
            project["history"][key] = json!({ "lastListedAt": now, "sessions": by_id });
            self.store.flock_put_batch(
                self.workspace_id,
                &room,
                &[(&["localProject", self.project_id], &project)],
            )?;
            self.changed(room);
        }
        Ok(json!({ "listed": items.len(), "lastListedAt": now, "sessions": items }))
    }

    fn import(&self, acp_session_ids: &[String]) -> PortResult<Value> {
        let mut selected: Vec<String> = Vec::new();
        for id in acp_session_ids {
            if !selected.contains(id) {
                selected.push(id.clone());
            }
        }
        let mut listing = self.list(&selected)?;
        let (mut imported, mut refreshed, mut skipped, mut conflicted) = (0, 0, 0, 0);
        let mut failures = Vec::new();
        for id in &selected {
            match self.import_one(&mut listing, id) {
                Ok(None) => imported += 1,
                Ok(Some(Imported::Refreshed)) => refreshed += 1,
                Ok(Some(Imported::Skipped)) => skipped += 1,
                Ok(Some(Imported::Conflicted)) => conflicted += 1,
                Err(error) => {
                    lody_telemetry::tracing::warn!(
                        provider = %self.provider.key(),
                        kind = ?error.kind,
                        "failed to import an agent conversation"
                    );
                    failures.push(json!({ "acpSessionId": id, "message": error.message() }));
                }
            }
        }
        let catalog = self.write_catalog(&listing)?;
        Ok(json!({
            "summary": {
                "listed": selected.len(),
                "imported": imported,
                "refreshed": refreshed,
                "skipped": skipped,
                "conflicted": conflicted,
                "failed": failures.len(),
                "failures": failures,
            },
            "catalog": catalog,
        }))
    }

    /// `None` when the conversation became a new session.
    fn import_one(&self, listing: &mut Listing, id: &str) -> PortResult<Option<Imported>> {
        let info = self.listed(listing, id)?;
        // Another provider's import may have finished since the list was read.
        if let Some(mut existing) = self.existing()?.remove(id) {
            let outcome = self.refresh(&mut existing, &info);
            listing.existing.insert(id.to_owned(), existing);
            return outcome.map(Some);
        }
        let replay = self.read(id, self.config.as_ref())?;
        let created = self.create(&info, &replay)?;
        listing.existing.insert(id.to_owned(), created);
        Ok(None)
    }

    fn listed(&self, listing: &Listing, id: &str) -> PortResult<AgentHistorySession> {
        listing.find(id).cloned().ok_or_else(|| {
            failed(format!(
                "{} session was not found in the local project catalog",
                self.provider.key()
            ))
        })
    }

    fn external_history(&self, info: &AgentHistorySession, replay: &ImportedReplay) -> Value {
        let mut external = json!({
            "provider": { "cliType": self.provider.cli_type, "agentType": self.provider.agent_type },
            "source": "local-acp-history",
            "sourceAcpSessionId": info.session_id,
            "replayDigest": replay.replay_digest,
            "hashVersion": HASH_VERSION,
            "importedTurnCount": replay.turn_hashes.len(),
            "lastSyncAt": self.now_ms(),
            "status": "synced",
        });
        if let Some(id) = self.picked_config_id {
            external["provider"]["agentConfigId"] = json!(id);
        }
        if let Some(updated_at) = &info.updated_at {
            external["sourceUpdatedAt"] = json!(updated_at);
        }
        external
    }

    fn last_message_at(&self, info: &AgentHistorySession) -> i64 {
        date_ms(info.updated_at.as_deref()).unwrap_or_else(|| self.now_ms())
    }

    /// Changes the stored turns from `current` to `current[..kept]` followed by the replay's
    /// turns from `from`. `kept` is all of them or none.
    fn write_turns(
        &self,
        session_id: &str,
        current: &[Value],
        kept: usize,
        replay: &ImportedReplay,
        from: usize,
    ) -> PortResult<()> {
        let added = &replay.turns[from..];
        let stored: Vec<Value> = current[..kept].iter().chain(added).cloned().collect();
        let last_user_turn = replay
            .turns
            .iter()
            .rev()
            .find(|turn| turn["role"] == "user")
            .and_then(|turn| turn["id"].as_str());
        self.store.mutate_loro_session_doc(
            self.workspace_id,
            session_id,
            false,
            &LoroSessionDocMutation::ImportExternalHistory {
                expected_turns: current.len(),
                replace: kept == 0,
                turns: added.to_vec(),
                cursor: ImportCursor::after_import(replay, &stored),
                runtime_config: last_user_turn
                    .map(ToOwned::to_owned)
                    .zip(replay.runtime_config.clone()),
            },
        )?;
        self.changed(DataPlaneRoom::Doc {
            doc_id: format!("session-{session_id}"),
        });
        Ok(())
    }

    fn create(&self, info: &AgentHistorySession, replay: &ImportedReplay) -> PortResult<Existing> {
        let session_id = uuid::Uuid::new_v4().to_string();
        let mut meta = json!({
            "id": session_id,
            "machineId": self.runtime.deps.machine_id.0,
            "createdAt": format_iso_millis(self.now_ms()),
            "userId": self.user_id.0,
            "status": { "type": "idle" },
            "origin": "external-acp",
            "cliType": self.provider.cli_type,
            "agentType": self.provider.agent_type,
            "historyBackend": "loro",
            "project": { "kind": "local", "localProjectId": self.project_id },
            "title": self.title(info),
            // Lets the title generator replace what the agent called it.
            "titleSource": "draft",
            "lastMessageAt": self.last_message_at(info),
            "externalHistory": self.external_history(info, replay),
        });
        if let Some(config) = &self.config {
            meta["agentConfigId"] = json!(config.config.id);
        }
        let meta = meta.as_object().cloned().unwrap_or_default();
        // The session appears with its Meta, so its turns are stored first.
        self.write_turns(&session_id, &[], 0, replay, 0)?;
        self.store.create_loro_session_meta(
            self.workspace_id,
            &session_id,
            &meta.clone().into_iter().collect(),
        )?;
        self.changed(DataPlaneRoom::Meta);
        Ok(Existing { session_id, meta })
    }

    /// The Provider an imported session continues with; another account must not read it.
    fn bound_config(&self, existing: &Existing) -> PortResult<Option<ResolvedHistoryProvider>> {
        let Some(id) = existing.meta.get("agentConfigId").and_then(Value::as_str) else {
            return Ok(None);
        };
        self.store
            .read_agent_config(self.workspace_id, &self.runtime.deps.machine_id.0, id)?
            .ok_or_else(|| {
                failed("The session’s bound provider is unavailable; history replay cannot use another account")
            })
            .and_then(|config| {
                resolve_history_provider(self.runtime, self.workspace_id, id, &config).map(Some)
            })
    }

    fn turns(&self, existing: &Existing) -> PortResult<Vec<Value>> {
        if existing
            .meta
            .get("historyBackend")
            .is_some_and(|b| b == "roost")
        {
            return Err(failed("History import needs a Loro session."));
        }
        self.store
            .read_loro_session_history_entries(self.workspace_id, &existing.session_id)
    }

    fn last_import(&self, existing: &Existing) -> PortResult<LastImport> {
        let cursor = self
            .store
            .read_external_history_cursor(self.workspace_id, &existing.session_id)?;
        let external = existing.meta.get("externalHistory").unwrap_or(&Value::Null);
        Ok(LastImport::read(external, &ImportCursor::read(&cursor)))
    }

    fn refresh(&self, existing: &mut Existing, info: &AgentHistorySession) -> PortResult<Imported> {
        // A session that ran this conversation without importing it already has its turns.
        if self.source_id(&existing.meta).is_none() {
            return Ok(Imported::Skipped);
        }
        let shell = existing.import_status() == Some("metadata_only");
        let known = existing.meta["externalHistory"]["sourceUpdatedAt"].as_str();
        if let (false, Some(now), Some(known)) =
            (shell, date_ms(info.updated_at.as_deref()), date_ms(known))
            && now <= known
        {
            return Ok(Imported::Skipped);
        }
        let replay = self.read(&info.session_id, self.bound_config(existing)?.as_ref())?;
        let current = self.turns(existing)?;
        let plan = plan_refresh(&self.last_import(existing)?, &replay, &current).map_err(failed)?;
        let mut external = self.external_history(info, &replay);
        let from = match plan {
            Refresh::AppendFrom(from) => from,
            Refresh::Conflict(reason) => {
                external["status"] = json!("sync_conflict");
                external["conflictReason"] = json!(reason);
                self.update(
                    existing,
                    [
                        ("origin", json!("external-acp")),
                        ("externalHistory", external),
                    ],
                )?;
                return Ok(Imported::Conflicted);
            }
        };
        self.write_turns(&existing.session_id, &current, current.len(), &replay, from)?;
        self.update(
            existing,
            [
                ("origin", json!("external-acp")),
                ("lastMessageAt", json!(self.last_message_at(info))),
                ("externalHistory", external),
            ],
        )?;
        Ok(if shell || from < replay.turns.len() {
            Imported::Refreshed
        } else {
            Imported::Skipped
        })
    }

    /// The imported session, when nothing is running in it and its turns may be replaced.
    fn replaceable(&self, session_id: &str, id: &str) -> PortResult<(Existing, Vec<Value>)> {
        let meta = self
            .store
            .read_session_meta_fields_map(self.workspace_id, session_id)?
            .ok_or_else(|| failed("Imported session was deleted."))?;
        if !self.is_ours(&meta) || self.source_id(&meta) != Some(id) {
            return Err(failed(
                "Imported session metadata no longer matches the selected ACP history.",
            ));
        }
        if meta.get("status").is_some_and(|status| {
            matches!(
                status["type"].as_str(),
                Some("running" | "requestPermission" | "initializing")
            )
        }) {
            return Err(failed(
                "Cannot replace history while the imported session is active.",
            ));
        }
        let existing = Existing {
            session_id: session_id.to_owned(),
            meta,
        };
        let turns = self.turns(&existing)?;
        let waits = |turn: &Value| {
            turn["role"] == "user"
                && match turn["status"].as_str() {
                    Some(status) => matches!(status, "pending" | "seen" | "processing"),
                    None => turn["read"].is_boolean(),
                }
        };
        if turns.iter().any(waits) {
            return Err(failed(
                "Cannot replace history while the imported session has a pending local turn.",
            ));
        }
        Ok((existing, turns))
    }

    fn resolve_conflict(&self, session_id: &str, id: &str) -> PortResult<Value> {
        let mut listing = self.list(&[id.to_owned()])?;
        let info = self.listed(&listing, id)?;
        if listing
            .existing
            .get(id)
            .is_none_or(|existing| existing.session_id != session_id)
        {
            return Err(failed(
                "Imported session no longer matches the selected ACP history session.",
            ));
        }
        let (mut existing, turns) = self.replaceable(session_id, id)?;
        if existing.import_status() == Some("sync_conflict") {
            let replay = self.read(id, self.bound_config(&existing)?.as_ref())?;
            // The user may have used the session while the agent replayed.
            let (latest, turns) = self.replaceable(session_id, id)?;
            existing = latest;
            if let Some(reason) = replace_blocker(&self.last_import(&existing)?, &replay) {
                return Err(failed(reason));
            }
            self.write_turns(session_id, &turns, 0, &replay, 0)?;
            self.update(
                &mut existing,
                [
                    ("origin", json!("external-acp")),
                    ("lastMessageAt", json!(self.last_message_at(&info))),
                    ("externalHistory", self.external_history(&info, &replay)),
                ],
            )?;
        } else if !self
            .last_import(&existing)?
            .is_unchanged(&turns)
            .map_err(failed)?
        {
            return Err(failed(
                "Only sessions currently marked as history sync conflicts can be re-imported.",
            ));
        }
        listing.existing.insert(id.to_owned(), existing);
        let catalog = self.write_catalog(&listing)?;
        Ok(json!({
            "sessionId": session_id,
            "acpSessionId": id,
            "status": "resolved",
            "catalog": catalog,
        }))
    }
}
