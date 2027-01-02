//! Reads use the engine's causal probe, which does not create an absent room.
//! The only writes are an acknowledged Loro delta and the existing Meta command.

use super::{Document, Heads, MAX_BODY, Snapshot, forbidden, heads, outline, stale, unavailable};
use crate::desktop_workspace::DesktopWindow;
use crate::error::map_client_err;
use crate::rooms::{flock_key, json_from_wire_value};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::PortResult;
use loro::LoroDoc;
use loro_repo_client::loro_repo_types::{
    ClientRequest, FlockReadBudget, FlockReadSelector, FlockStateEntry, RepoError, RoomKey,
    RpcResult,
};
use loro_repo_client::{ClientError, RepoClient};
use serde_json::{Value, json};
use std::sync::Arc;

fn client(window: &DesktopWindow) -> &RepoClient {
    window.runtime().repo_client()
}

fn slot(rows: &[FlockStateEntry]) -> PortResult<Option<Value>> {
    rows.iter()
        .find(|row| !row.deleted)
        .map(|row| json_from_wire_value(row.value.clone()))
        .transpose()
}

impl Document {
    /// Check exactly this entry, including an older single-object metadata slot.
    /// A deleted or mismatched entry must never be implicitly restored.
    pub(super) async fn registration(&self, window: &DesktopWindow) -> PortResult<bool> {
        let selectors = [
            flock_key(&["e", &self.key]),
            flock_key(&["m", &self.key, "userId"]),
            flock_key(&["m", &self.key, "date"]),
            flock_key(&["m", &self.key]),
        ]
        .into_iter()
        .map(|key| FlockReadSelector::Key { key })
        .collect();
        let RpcResult::FlockReadMany { results, .. } = client(window)
            .raw_call(ClientRequest::FlockReadMany {
                namespace: self.ws.0.clone(),
                room: RoomKey::meta(),
                selectors,
                budget: FlockReadBudget {
                    max_rows: 4,
                    max_bytes: 16 * 1024,
                },
            })
            .await
            .map_err(map_client_err)?
        else {
            return Err(unavailable());
        };
        let [entry, owner, date, legacy] = results.as_slice() else {
            return Err(unavailable());
        };
        let entry = slot(entry)?;
        if entry.as_ref().is_some_and(|v| v.as_bool() != Some(true)) {
            return Err(forbidden());
        }
        let legacy = slot(legacy)?;
        let user_field = slot(owner)?;
        let date_field = slot(date)?;
        let owner = user_field
            .as_ref()
            .or_else(|| legacy.as_ref()?.get("userId"));
        let date = date_field.as_ref().or_else(|| legacy.as_ref()?.get("date"));
        if owner.is_some_and(|v| v.as_str() != Some(self.user.0.as_str()))
            || date.is_some_and(|v| v.as_str() != Some(self.date.as_str()))
        {
            return Err(forbidden());
        }
        Ok(entry.is_some() && owner.is_some() && date.is_some())
    }

    pub(super) async fn register(&self, window: &Arc<DesktopWindow>) -> PortResult<()> {
        self.access(window, true).await?;
        if self.registration(window).await? {
            return Ok(());
        }
        let result = window
            .execute(
                "commit",
                json!({
                    "workspaceId": self.ws,
                    "command": {
                        "kind": "upsert-doc",
                        "docId": self.key,
                        "patch": { "userId": self.user, "date": self.date },
                    }
                }),
            )
            .await?;
        if result.get("outcome").unwrap_or(&serde_json::Value::Null) != "committed"
            || !self.registration(window).await?
        {
            return Err(unavailable());
        }
        Ok(())
    }

    pub(super) async fn inspect(&self, window: &DesktopWindow) -> PortResult<Option<Heads>> {
        let result = client(window)
            .raw_call(ClientRequest::DocInspectCausal {
                namespace: self.ws.0.clone(),
                room: RoomKey::doc(&self.key),
                since_version: None,
                item_id_paths: Vec::new(),
            })
            .await;
        match result {
            Ok(RpcResult::DocCausalInfo { version, .. }) => Ok(Some(version)),
            Err(ClientError::Rpc(RepoError::RoomNotFound(_))) => Ok(None),
            Err(err) => Err(map_client_err(err)),
            _ => Err(unavailable()),
        }
    }

    async fn export(&self, window: &DesktopWindow, base: Option<&Snapshot>) -> PortResult<String> {
        let room = RoomKey::doc(&self.key);
        let namespace = self.ws.0.clone();
        let request = if let Some(base) = base {
            ClientRequest::LoroExportSince {
                namespace,
                room,
                version: base.heads.clone(),
            }
        } else {
            ClientRequest::LoroExportRaw { namespace, room }
        };
        match client(window).raw_call(request).await {
            Ok(RpcResult::RawBytes { bytes_b64, .. }) => Ok(bytes_b64),
            Err(err) => Err(map_client_err(err)),
            _ => Err(unavailable()),
        }
    }

    /// Serve stable pages from the current projection. Only a first load or
    /// a lost prefix needs a full snapshot, and neither crosses the UI boundary.
    pub(super) async fn snapshot(
        &self,
        window: &DesktopWindow,
        version: &Heads,
    ) -> PortResult<Arc<Snapshot>> {
        let cached = self.cache.lock().clone();
        if let Some(view) = &cached
            && &view.heads == version
        {
            return Ok(view.clone());
        }
        let mut base = cached.filter(|view| {
            !view.heads.is_empty()
                && view
                    .heads
                    .iter()
                    .all(|(peer, count)| version.get(peer).is_some_and(|current| current >= count))
        });
        let encoded = if version.is_empty() {
            String::new()
        } else {
            match self.export(window, base.as_deref()).await {
                Ok(update)
                    if base.as_ref().is_none_or(|view| {
                        view.bytes + update.len().div_ceil(4) * 3 <= MAX_BODY
                    }) =>
                {
                    update
                }
                _ if base.take().is_some() => self.export(window, None).await?,
                _ => return Err(unavailable()),
            }
        };
        if encoded.len() > MAX_BODY.div_ceil(3) * 4 {
            return Err(unavailable());
        }
        let key = self.key.clone();
        let expected = version.clone();
        let projection = tokio::task::spawn_blocking(move || {
            let bytes = STANDARD.decode(encoded).map_err(|_| unavailable())?;
            let size = bytes.len() + base.as_ref().map_or(0, |snapshot| snapshot.bytes);
            if size > MAX_BODY {
                return Err(unavailable());
            }
            let doc = base.map_or_else(LoroDoc::new, |snapshot| snapshot.doc.fork());
            if !bytes.is_empty() {
                doc.import(&bytes).map_err(|_| unavailable())?;
            }
            // Another client may have saved between inspect and export.
            // Never attach the old version to a newer projection.
            if heads(&doc) != expected {
                return Err(stale());
            }
            let index = outline::Index::new(&doc, &key)?;
            Ok(Arc::new(Snapshot {
                doc,
                index,
                heads: expected,
                bytes: size,
            }))
        })
        .await
        .map_err(|_| unavailable())??;
        *self.cache.lock() = Some(projection.clone());
        Ok(projection)
    }
}
