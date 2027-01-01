//! Which Sorbet methods this daemon serves, and how another device reaches them: the sealed Streams
//! exchange in ordinary workspaces, the encrypted gateway in encrypted ones.

use serde_json::{Value, json};

pub(crate) fn advertise(caps: &mut Value) {
    caps["sorbetCredentials"] = json!(2);
    caps["sorbetProviders"] = json!(3);
    caps["sorbetProviderAccounts"] = json!(1);
    caps["sorbetHostSettings"] = json!(4);
    caps["sorbetPlugins"] = json!(1);
    caps["sorbetRemoteRpc"] = json!(1);
}

pub(crate) fn withdraw_streams_control(caps: &mut Value) {
    if let Some(caps) = caps.as_object_mut() {
        caps.remove("sorbetRemoteRpc");
    }
}

pub(crate) fn advertise_encrypted_control(caps: &mut Value) {
    caps["sorbetCredentialsRemote"] = json!(2);
    caps["sorbetProvidersRemote"] = json!(3);
    caps["sorbetProviderAccountsRemote"] = json!(1);
    caps["sorbetHostSettingsRemote"] = json!(4);
    caps["sorbetPluginsRemote"] = json!(1);
}
