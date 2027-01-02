//! Which Sorbet methods this daemon serves, and how another device reaches them: the sealed Streams
//! exchange in ordinary workspaces, the encrypted gateway in encrypted ones.

use serde_json::{Value, json};

pub(crate) fn advertise(caps: &mut Value) {
    caps["sorbetCredentials"] = json!(2);
    caps["sorbetProviders"] = json!(4);
    caps["sorbetProviderEndpoints"] = json!(1);
    caps["sorbetLocalProviders"] = json!(1);
    caps["sorbetHostSettings"] = json!(4);
    caps["sorbetPlugins"] = json!(2);
    caps["sorbetRemoteRpc"] = json!(1);
}

pub(crate) fn withdraw_streams_control(caps: &mut Value) {
    if let Some(caps) = caps.as_object_mut() {
        caps.remove("sorbetRemoteRpc");
    }
}

pub(crate) fn advertise_encrypted_control(caps: &mut Value) {
    caps["sorbetCredentialsRemote"] = json!(2);
    caps["sorbetProvidersRemote"] = json!(4);
    caps["sorbetProviderEndpointsRemote"] = json!(1);
    caps["sorbetLocalProvidersRemote"] = json!(1);
    caps["sorbetHostSettingsRemote"] = json!(4);
    caps["sorbetPluginsRemote"] = json!(2);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn advertises_current_sorbet_protocol_versions_and_remote_equivalents() {
        let mut caps = json!({});
        advertise(&mut caps);
        assert_eq!(caps["sorbetCredentials"], json!(2));
        assert_eq!(caps["sorbetProviders"], json!(4));
        assert_eq!(caps["sorbetProviderEndpoints"], json!(1));
        assert_eq!(caps["sorbetLocalProviders"], json!(1));
        assert_eq!(caps["sorbetHostSettings"], json!(4));
        assert_eq!(caps["sorbetPlugins"], json!(2));
        assert_eq!(caps["sorbetRemoteRpc"], json!(1));

        withdraw_streams_control(&mut caps);
        assert!(caps.get("sorbetRemoteRpc").is_none());

        advertise_encrypted_control(&mut caps);
        assert_eq!(caps["sorbetCredentialsRemote"], json!(2));
        assert_eq!(caps["sorbetProvidersRemote"], json!(4));
        assert_eq!(caps["sorbetProviderEndpointsRemote"], json!(1));
        assert_eq!(caps["sorbetLocalProvidersRemote"], json!(1));
        assert_eq!(caps["sorbetHostSettingsRemote"], json!(4));
        assert_eq!(caps["sorbetPluginsRemote"], json!(2));
    }
}
