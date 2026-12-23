//! How a workspace reaches this machine's Sorbet from another device: the sealed Streams
//! exchange in ordinary workspaces, the encrypted gateway in encrypted ones.

use serde_json::{Value, json};

pub(crate) fn withdraw_streams_control(caps: &mut Value) {
    if let Some(caps) = caps.as_object_mut() {
        caps.remove("sorbetRemoteRpc");
    }
}

pub(crate) fn advertise_encrypted_control(caps: &mut Value) {
    caps["sorbetCredentialsRemote"] = json!(2);
    caps["sorbetProvidersRemote"] = json!(3);
    caps["sorbetHostSettingsRemote"] = json!(5);
}
