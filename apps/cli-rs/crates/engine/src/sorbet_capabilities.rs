//! Which Sorbet methods this daemon serves, and how another device reaches them: the sealed Streams
//! exchange in ordinary workspaces, the encrypted gateway in encrypted ones.

use serde_json::{Value, json};

pub(crate) fn with_sorbet(mut caps: Value) -> Value {
    // Settings disables every key and form sign-in without this.
    caps["acpAuthenticationInteractions"] = json!(2);
    caps["sorbetCredentials"] = json!(2);
    caps["sorbetProviders"] = json!(3);
    caps["sorbetHostSettings"] = json!(5);
    caps["sorbetRemoteRpc"] = json!(1);
    caps
}

pub(crate) fn without_streams(mut caps: Value) -> Value {
    if let Some(caps) = caps.as_object_mut() {
        caps.remove("sorbetRemoteRpc");
    }
    caps
}

pub(crate) fn advertise_encrypted_control(caps: &mut Value) {
    caps["sorbetCredentialsRemote"] = json!(2);
    caps["sorbetProvidersRemote"] = json!(3);
    caps["sorbetHostSettingsRemote"] = json!(5);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sorbet_sign_in_is_advertised_and_encrypted_workspaces_drop_the_streams_exchange() {
        let caps = with_sorbet(json!({ "sessionAgentSwitch": 1 }));
        assert_eq!(caps["acpAuthenticationInteractions"], 2);
        assert_eq!(caps["sessionAgentSwitch"], 1);
        assert_eq!(caps["sorbetRemoteRpc"], 1);
        let mut caps = without_streams(caps);
        assert_eq!(caps.get("sorbetRemoteRpc"), None);
        assert_eq!(caps["sorbetCredentials"], 2);
        assert_eq!(caps.get("sorbetCredentialsRemote"), None);
        advertise_encrypted_control(&mut caps);
        assert_eq!(caps["sorbetCredentialsRemote"], 2);
    }
}
