//! A native folder pick is bound to the authenticated UI connection. The
//! renderer can redeem it once, but cannot submit a path, a name or a window ID.
use super::{Host, parse, port};
use lody_app_protocol::{
    HostTakeProjectDirectoryParams, HostTakeProjectDirectoryResult,
    METHOD_HOST_TAKE_PROJECT_DIRECTORY, next::Error,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{path::Path, sync::Arc};

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Pick {
    AddFromDialog { ticket: String },
}

fn request(data: Value, connection_id: &str) -> Result<Value, Error> {
    let Pick::AddFromDialog { ticket } = parse(data)?;
    if connection_id.is_empty()
        || ticket.len() != 64
        || !ticket
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return Err(Error::InvalidRequest);
    }
    serde_json::to_value(HostTakeProjectDirectoryParams {
        connection_id: connection_id.to_owned(),
        ticket,
    })
    .map_err(|_| Error::Unconfirmed)
}

fn project_id(value: Option<&Value>) -> Result<Value, Error> {
    let id = value
        .and_then(Value::as_str)
        .filter(|id| !id.trim().is_empty() && id.len() <= 128 && !id.contains('\0'))
        .ok_or(Error::Unconfirmed)?;
    Ok(json!({ "projectId": id }))
}

impl Host {
    pub(super) async fn project_dialog(self: &Arc<Self>, data: Value) -> Result<Value, Error> {
        let params = request(data, &self.connection_id)?;
        self.verify().await?;
        let coordinator = &self.server.coordinator;
        let epoch = coordinator.active_epoch().ok_or(Error::Closed)?;
        let reply = coordinator
            .send_reverse_request(METHOD_HOST_TAKE_PROJECT_DIRECTORY, params)
            .await
            .map_err(port)?;
        let chosen: HostTakeProjectDirectoryResult =
            serde_json::from_value(reply).map_err(|_| Error::Unconfirmed)?;
        if coordinator.active_epoch() != Some(epoch) {
            return Err(Error::Closed);
        }
        let path = Path::new(&chosen.directory);
        let info = self.prepare_chosen_project(path, false).await?;
        if coordinator.active_epoch() != Some(epoch) {
            return Err(Error::Closed);
        }
        match info.get("alreadyRegistered").and_then(Value::as_bool) {
            // Re-registering would overwrite a custom project name.
            Some(true) => project_id(info.get("localProjectId")),
            Some(false) => {
                let reply = self.register_chosen_project(path, None).await?;
                project_id(reply.pointer("/project/projectId"))
            }
            None => Err(Error::Unconfirmed),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chooser_forwards_only_the_bound_connection_and_an_opaque_ticket() {
        let ticket = "12ab".repeat(16);
        let input = json!({"action":"addFromDialog", "ticket":ticket});
        assert_eq!(
            request(input.clone(), "window-a"),
            Ok(json!({"connectionId":"window-a","ticket":ticket}))
        );
        for field in [
            "directory",
            "path",
            "rootPath",
            "name",
            "connectionId",
            "projectId",
        ] {
            let mut forged = input.clone();
            forged[field] = json!("forged");
            assert_eq!(request(forged, "window-a"), Err(Error::InvalidRequest));
        }
        for forged in [
            json!(null),
            json!("/tmp/arbitrary"),
            json!("X".repeat(64)),
            json!("0".repeat(65)),
        ] {
            let mut invalid = input.clone();
            invalid["ticket"] = forged;
            assert_eq!(request(invalid, "window-a"), Err(Error::InvalidRequest));
        }
        let record = json!({"projectId":"legacy-id", "name":"custom", "rootPath":"/hidden"});
        assert_eq!(
            project_id(record.get("projectId")),
            Ok(json!({"projectId":"legacy-id"}))
        );
    }
}
