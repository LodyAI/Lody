//! Connection-scoped document capabilities. Only a read can mint an edit
//! ticket. Receipts outlive the window, tickets and handles never do.

#[path = "doc_receipts.rs"]
mod receipts;
#[cfg(test)]
#[path = "doc_tests.rs"]
mod tests;

use super::{Host, parse, port, wire};
use lody_app_protocol::next::Error;
use lody_client::desktop_workspace::next_doc::{Binding, Change, Document, Page, Position, Writer};
use lody_ports::{PortError, PortErrorKind};
use parking_lot::Mutex;
use receipts::Receipts;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const MAX_OPEN: usize = 4;
const MAX_TICKETS: usize = 8;

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    Open {
        binding: Binding,
        date: String,
    },
    Read {
        handle: String,
        after: Option<String>,
        anchor: Option<String>,
        limit: Option<usize>,
        version: Option<String>,
        #[serde(default)]
        operation_ids: Vec<String>,
    },
    Wait {
        handle: String,
        version: String,
    },
    Edit {
        handle: String,
        version: String,
        operation_id: String,
        change: Change,
    },
    Close {
        handle: String,
    },
}

#[derive(Default)]
pub(super) struct Documents {
    leases: Mutex<HashMap<String, Arc<Lease>>>,
}

impl Documents {
    pub(super) fn clear(&self) {
        for (_, lease) in self.leases.lock().drain() {
            lease.cancel.cancel();
        }
    }

    fn get(&self, handle: &str) -> Result<Arc<Lease>, Error> {
        self.leases.lock().get(handle).cloned().ok_or(Error::Closed)
    }
}

struct Lease {
    document: Arc<Document>,
    writer: Arc<Writer>,
    receipts: Receipts,
    tickets: Mutex<VecDeque<Ticket>>,
    cancel: CancellationToken,
    waiter: Semaphore,
}

struct Ticket {
    id: String,
    version: String,
    editable: Vec<String>,
}

impl Lease {
    fn issue(&self, page: &Page) -> Option<String> {
        if !page.writable {
            return None;
        }
        let id = Uuid::new_v4().to_string();
        let mut tickets = self.tickets.lock();
        if tickets.len() >= MAX_TICKETS {
            tickets.pop_front();
        }
        tickets.push_back(Ticket {
            id: id.clone(),
            version: page.version.clone(),
            editable: page
                .items
                .iter()
                .filter(|row| row.editable)
                .map(|row| row.anchor.clone())
                .collect(),
        });
        Some(id)
    }

    fn consume(&self, id: &str, version: &str, change: &Change) -> Result<bool, Error> {
        let mut tickets = self.tickets.lock();
        let Some(ticket) = tickets
            .iter()
            .position(|t| t.id == id)
            .and_then(|index| tickets.remove(index))
        else {
            return Ok(false);
        };
        if ticket.version != version
            || change
                .anchor()
                .is_some_and(|anchor| !ticket.editable.iter().any(|id| id == anchor))
        {
            return Err(Error::Stale);
        }
        Ok(true)
    }

    async fn run(
        &self,
        task: impl std::future::Future<Output = Result<Value, Error>>,
    ) -> Result<Value, Error> {
        tokio::select! {
            biased;
            () = self.cancel.cancelled() => Err(Error::Closed),
            result = task => {
                if self.cancel.is_cancelled() {
                    return Err(Error::Closed);
                }
                result
            },
        }
    }
}

fn map_error(error: PortError) -> Error {
    match error.kind {
        PortErrorKind::Conflict => Error::Stale,
        PortErrorKind::Unauthorized | PortErrorKind::EntitlementReadOnly => Error::Unauthorized,
        _ => port(error),
    }
}

impl Host {
    pub(super) async fn doc(self: &Arc<Self>, data: Value) -> Result<Value, Error> {
        match parse::<Request>(data)? {
            Request::Open { binding, date } => {
                let document = self
                    .window
                    .next_document(
                        &self.owner.ws,
                        &self.owner.user,
                        &self.owner.machine.0,
                        binding,
                        &date,
                    )
                    .await
                    .map_err(map_error)?;
                let receipts = Receipts::new(self, binding, &date)?;
                let mut leases = self.documents.leases.lock();
                if self.cancel.is_cancelled() {
                    return Err(Error::Closed);
                }
                if leases.len() >= MAX_OPEN {
                    return Err(Error::Busy);
                }
                let handle = Uuid::new_v4().to_string();
                leases.insert(
                    handle.clone(),
                    Arc::new(Lease {
                        document,
                        writer: Arc::default(),
                        receipts,
                        tickets: Mutex::default(),
                        cancel: self.cancel.child_token(),
                        waiter: Semaphore::new(1),
                    }),
                );
                wire(json!({ "handle": handle }))
            }
            Request::Close { handle } => {
                if let Some(lease) = self.documents.leases.lock().remove(&handle) {
                    lease.cancel.cancel();
                }
                Ok(Value::Null)
            }
            Request::Wait { handle, version } => {
                let lease = self.documents.get(&handle)?;
                let _permit = lease.waiter.try_acquire().map_err(|_| Error::Busy)?;
                lease
                    .run(async {
                        let changed = lease
                            .document
                            .changed(&self.window, &version)
                            .await
                            .map_err(map_error)?;
                        wire(json!({ "changed": changed }))
                    })
                    .await
            }
            Request::Read {
                handle,
                after,
                anchor,
                limit,
                version,
                operation_ids,
            } => {
                let lease = self.documents.get(&handle)?;
                lease
                    .run(async {
                        let receipts = lease.receipts.lookup(operation_ids).await?;
                        let position = Position {
                            after,
                            anchor,
                            limit,
                            version,
                        };
                        let page = lease
                            .document
                            .read(&self.window, position, receipts)
                            .await
                            .map_err(map_error)?;
                        let mut result = wire(&page)?;
                        let obj = result.as_object_mut().ok_or_else(|| {
                            lody_telemetry::tracing::error!(
                                "document read reply must be a JSON object"
                            );
                            Error::Unconfirmed
                        })?;
                        obj.insert("operationId".to_owned(), json!(lease.issue(&page)));
                        wire(result)
                    })
                    .await
            }
            Request::Edit {
                handle,
                version,
                operation_id,
                change,
            } => {
                let lease = self.documents.get(&handle)?;
                lease
                    .run(self.edit_document(&lease, &handle, version, operation_id, change))
                    .await
            }
        }
    }

    async fn edit_document(
        &self,
        lease: &Lease,
        handle: &str,
        version: String,
        operation_id: String,
        change: Change,
    ) -> Result<Value, Error> {
        let reply = |state: &str, anchor: Option<&str>| {
            wire(json!({ "operationId": operation_id, "state": state, "anchor": anchor }))
        };
        let fingerprint = receipts::fingerprint(handle, &version, &change)?;
        if !lease.consume(&operation_id, &version, &change)? {
            let (anchor, evidence) = lease
                .receipts
                .duplicate(&operation_id, &fingerprint)
                .await?;
            return if lease
                .document
                .confirmed(&self.window, &evidence)
                .await
                .map_err(map_error)?
            {
                reply("saved", Some(&anchor))
            } else {
                reply("unknown", None)
            };
        }
        let prepared = match lease
            .document
            .prepare(&self.window, &lease.writer, version, change)
            .await
        {
            Ok(prepared) => prepared,
            Err(e) if e.kind == PortErrorKind::Conflict => return reply("conflict", None),
            Err(e) => return Err(map_error(e)),
        };
        let anchor = prepared.anchor().to_owned();
        lease
            .receipts
            .reserve(&operation_id, fingerprint, &anchor, prepared.evidence())
            .await?;
        self.verify().await?;
        match prepared.commit(&self.window, &lease.cancel).await {
            Ok(()) => reply("saved", Some(&anchor)),
            Err(e) if e.kind == PortErrorKind::Conflict => reply("conflict", None),
            Err(_) => reply("unknown", None),
        }
    }
}
