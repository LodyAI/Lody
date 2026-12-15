use crate::catalog_sync::{map_to_flock_rows, scan_flock_room_all};
use crate::e2ee::ClientE2eeEngine;
use crate::error::map_client_err;
use crate::rooms::{flock_put, parse_session_id_from_doc_id, session_doc_id, workspace_flock_id};
use crate::runtime::LodyClientRuntime;
use crate::today::manager::{TodayMetaPort, TodayTitleResolverPort};
use crate::today::types::{
    TodayDate, get_today_doc_id, get_today_doc_id_prefix, parse_today_doc_id,
};
use lody_mobile_projection::doc_fields_from_meta;
use lody_ports::{
    PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{EncryptionPolicy, RoomKey};
use loro_repo_client::{NamespaceConfig, ReadMode, RepoClient};
use parking_lot::RwLock;
use serde_json::Value;
use std::collections::BTreeSet;
use std::future::Future;
use std::sync::{Arc, Weak};
use tokio::runtime::{Handle, RuntimeFlavor};

fn block_on_tokio<F, R>(handle: &Handle, fut: F) -> R
where
    F: Future<Output = R> + Send,
    R: Send,
{
    match Handle::try_current() {
        Ok(current) => match current.runtime_flavor() {
            RuntimeFlavor::MultiThread => tokio::task::block_in_place(|| current.block_on(fut)),
            _ => std::thread::scope(|scope| scope.spawn(|| handle.block_on(fut)).join())
                .unwrap_or_else(|panic_err| std::panic::resume_unwind(panic_err)),
        },
        Err(_) => handle.block_on(fut),
    }
}

fn namespace_config_for(
    e2ee_engine: Option<&Arc<dyn ClientE2eeEngine>>,
    workspace_id: &WorkspaceId,
    remote_id: Option<String>,
) -> PortResult<NamespaceConfig> {
    let encryption = match e2ee_engine.map(|e| e.workspace_security_mode(workspace_id)) {
        Some(WorkspaceSecurityMode::Encrypted { .. }) => EncryptionPolicy::Encrypted,
        Some(WorkspaceSecurityMode::Plaintext) | None => EncryptionPolicy::Plaintext,
        Some(WorkspaceSecurityMode::Unknown) => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "workspace '{}' security mode is unverified; Today meta access blocked",
                    workspace_id.0
                ),
            ));
        }
    };
    Ok(NamespaceConfig {
        encryption,
        writer: None,
        remote_id,
        ..NamespaceConfig::default()
    })
}

/// Persistent `:meta` Flock store for registered non-empty Today dates (`["e", docId]`, `["m", docId]`).
pub struct RepoTodayMetaStore {
    repo_client: Arc<RepoClient>,
    runtime_handle: Handle,
    e2ee_engine: RwLock<Option<Arc<dyn ClientE2eeEngine>>>,
    remote_id: RwLock<Option<String>>,
}

impl RepoTodayMetaStore {
    pub fn new(repo_client: Arc<RepoClient>, runtime_handle: Handle) -> Self {
        Self {
            repo_client,
            runtime_handle,
            e2ee_engine: RwLock::new(None),
            remote_id: RwLock::new(None),
        }
    }

    pub fn attach_e2ee_engine(&self, engine: Option<Arc<dyn ClientE2eeEngine>>) {
        *self.e2ee_engine.write() = engine;
    }

    pub fn attach_remote_id(&self, remote_id: Option<String>) {
        *self.remote_id.write() = remote_id;
    }

    async fn read_dates_async(
        &self,
        workspace_id: &str,
        user_id: &str,
    ) -> PortResult<Vec<TodayDate>> {
        if workspace_id.trim().is_empty() || user_id.is_empty() {
            return Ok(Vec::new());
        }
        let ws = WorkspaceId(workspace_id.to_string());
        let e2ee = self.e2ee_engine.read().clone();
        let remote_id = self.remote_id.read().clone();
        let cfg = namespace_config_for(e2ee.as_ref(), &ws, remote_id)?;
        let ns = self.repo_client.namespace(&ws.0, cfg);
        drop(ns.meta().read(ReadMode::LocalOnly).await);
        let scan = scan_flock_room_all(&self.repo_client, &ws, RoomKey::meta()).await?;
        let prefix = get_today_doc_id_prefix(user_id);
        let mut deleted = BTreeSet::new();
        let mut dates = BTreeSet::new();

        for (key, val) in scan.rows.values() {
            if key.first().and_then(Value::as_str) == Some("e")
                && key.len() == 2
                && let Some(doc_id) = key.get(1).and_then(Value::as_str)
                && doc_id.starts_with(&prefix)
                && *val == Value::Bool(false)
            {
                deleted.insert(doc_id.to_string());
            }
        }

        for (key, val) in scan.rows.values() {
            let Some(kind) = key.first().and_then(Value::as_str) else {
                continue;
            };
            if (kind != "e" && kind != "m") || key.len() < 2 {
                continue;
            }
            if val.is_null() || (kind == "e" && *val == Value::Bool(false)) {
                continue;
            }
            let Some(doc_id) = key.get(1).and_then(Value::as_str) else {
                continue;
            };
            if !doc_id.starts_with(&prefix) || deleted.contains(doc_id) {
                continue;
            }
            if let Some(parsed) = parse_today_doc_id(doc_id)
                && parsed.user_id == user_id
            {
                dates.insert(parsed.date);
            }
        }

        Ok(dates.into_iter().rev().collect())
    }

    async fn is_registered_async(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &TodayDate,
    ) -> PortResult<bool> {
        let doc_id = get_today_doc_id(user_id, date)?;
        let ws = WorkspaceId(workspace_id.to_string());
        let e2ee = self.e2ee_engine.read().clone();
        let remote_id = self.remote_id.read().clone();
        let cfg = namespace_config_for(e2ee.as_ref(), &ws, remote_id)?;
        let ns = self.repo_client.namespace(&ws.0, cfg);
        drop(ns.meta().read(ReadMode::LocalOnly).await);
        let scan = scan_flock_room_all(&self.repo_client, &ws, RoomKey::meta()).await?;
        let mut has_m = false;
        let mut has_e_true = false;
        for (key, val) in scan.rows.values() {
            if key.get(1).and_then(Value::as_str) != Some(doc_id.as_str()) {
                continue;
            }
            match key.first().and_then(Value::as_str) {
                Some("e") if key.len() == 2 => {
                    if *val == Value::Bool(false) {
                        return Ok(false);
                    }
                    if *val == Value::Bool(true) {
                        has_e_true = true;
                    }
                }
                Some("m") if !val.is_null() => {
                    has_m = true;
                }
                _ => {}
            }
        }
        Ok(has_e_true || has_m)
    }

    async fn register_date_async(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &TodayDate,
    ) -> PortResult<bool> {
        let doc_id = get_today_doc_id(user_id, date)?;
        if self
            .is_registered_async(workspace_id, user_id, date)
            .await?
        {
            return Ok(false);
        }
        let ws = WorkspaceId(workspace_id.to_string());
        let e2ee = self.e2ee_engine.read().clone();
        let remote_id = self.remote_id.read().clone();
        let cfg = namespace_config_for(e2ee.as_ref(), &ws, remote_id)?;
        let ns = self.repo_client.namespace(&ws.0, cfg);
        let ops = vec![flock_put(&["e", &doc_id], &Value::Bool(true))?];
        ns.meta().batch(ops, None).await.map_err(map_client_err)?;
        Ok(true)
    }
}

impl TodayMetaPort for RepoTodayMetaStore {
    fn list_dates(&self, workspace_id: &str, user_id: &str) -> Vec<TodayDate> {
        block_on_tokio(
            &self.runtime_handle,
            self.read_dates_async(workspace_id, user_id),
        )
        .unwrap_or_default()
    }

    fn is_registered(&self, workspace_id: &str, user_id: &str, date: &TodayDate) -> bool {
        block_on_tokio(
            &self.runtime_handle,
            self.is_registered_async(workspace_id, user_id, date),
        )
        .unwrap_or(false)
    }

    fn register_date(
        &self,
        workspace_id: &str,
        user_id: &str,
        date: &TodayDate,
    ) -> PortResult<bool> {
        block_on_tokio(
            &self.runtime_handle,
            self.register_date_async(workspace_id, user_id, date),
        )
    }
}

/// Session and member title resolver reading synced `{ws}:meta` Flock and runtime projection state.
pub struct MetaSessionTitleResolver {
    repo_client: Arc<RepoClient>,
    runtime_handle: Handle,
    runtime: RwLock<Option<Weak<LodyClientRuntime>>>,
}

impl MetaSessionTitleResolver {
    pub fn new(repo_client: Arc<RepoClient>, runtime_handle: Handle) -> Self {
        Self {
            repo_client,
            runtime_handle,
            runtime: RwLock::new(None),
        }
    }

    pub fn attach_runtime(&self, runtime: &Arc<LodyClientRuntime>) {
        *self.runtime.write() = Some(Arc::downgrade(runtime));
    }

    async fn resolve_session_title_from_meta(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Option<String> {
        let ws = WorkspaceId(workspace_id.to_string());
        let e2ee = self
            .runtime
            .read()
            .as_ref()
            .and_then(Weak::upgrade)
            .map(|rt| Arc::clone(rt.e2ee_engine()));
        let cfg = match namespace_config_for(e2ee.as_ref(), &ws, None) {
            Ok(c) => c,
            Err(err) => {
                drop(err);
                return None;
            }
        };
        let ns = self.repo_client.namespace(&ws.0, cfg);
        drop(ns.meta().read(ReadMode::LocalOnly).await);
        let scan = match scan_flock_room_all(&self.repo_client, &ws, RoomKey::meta()).await {
            Ok(s) => s,
            Err(err) => {
                drop(err);
                return None;
            }
        };
        let rows = map_to_flock_rows(&scan.rows);
        let room = session_doc_id(&SessionId(session_id.to_string()));
        let fields = doc_fields_from_meta(&rows, &room);
        if let Some(title) = fields
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(title.to_string());
        }
        // Check legacy root or alternate key formatting matching parsed session id.
        for row in &rows {
            if row.key.first().and_then(Value::as_str) == Some("m")
                && let Some(doc_id) = row.key.get(1).and_then(Value::as_str)
                && parse_session_id_from_doc_id(doc_id) == Some(session_id)
            {
                let f = doc_fields_from_meta(&rows, doc_id);
                if let Some(t) = f
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    return Some(t.to_string());
                }
            }
        }
        None
    }

    async fn resolve_member_name_from_workspace(
        &self,
        workspace_id: &str,
        user_id: &str,
    ) -> Option<String> {
        let ws = WorkspaceId(workspace_id.to_string());
        let e2ee = self
            .runtime
            .read()
            .as_ref()
            .and_then(Weak::upgrade)
            .map(|rt| Arc::clone(rt.e2ee_engine()));
        let cfg = match namespace_config_for(e2ee.as_ref(), &ws, None) {
            Ok(c) => c,
            Err(err) => {
                drop(err);
                return None;
            }
        };
        let _ns = self.repo_client.namespace(&ws.0, cfg);
        let scan = match scan_flock_room_all(
            &self.repo_client,
            &ws,
            RoomKey::flock(workspace_flock_id(&ws)),
        )
        .await
        {
            Ok(s) => s,
            Err(err) => {
                drop(err);
                return None;
            }
        };
        for (key, val) in scan.rows.values() {
            if (key.first().and_then(Value::as_str) == Some("member")
                || key.first().and_then(Value::as_str) == Some("user"))
                && key.get(1).and_then(Value::as_str) == Some(user_id)
                && let Some(obj) = val.as_object()
            {
                for field in ["name", "displayName", "label"] {
                    if let Some(name) = obj
                        .get(field)
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        return Some(name.to_string());
                    }
                }
            }
        }
        None
    }
}

impl TodayTitleResolverPort for MetaSessionTitleResolver {
    fn resolve_session_title(&self, workspace_id: &str, session_id: &str) -> Option<String> {
        let ws = WorkspaceId(workspace_id.to_string());
        if let Some(rt) = self.runtime.read().as_ref().and_then(Weak::upgrade)
            && let Some(proj) = rt.projection_snapshot(&ws)
            && let Some(sess) = proj.sessions.get(session_id)
            && let Some(raw_title) = sess.title.as_deref()
        {
            let title = raw_title.trim();
            if !title.is_empty() {
                return Some(title.to_string());
            }
        }
        block_on_tokio(
            &self.runtime_handle,
            self.resolve_session_title_from_meta(workspace_id, session_id),
        )
    }

    fn resolve_member_name(&self, workspace_id: &str, user_id: &str) -> Option<String> {
        block_on_tokio(
            &self.runtime_handle,
            self.resolve_member_name_from_workspace(workspace_id, user_id),
        )
    }
}
