#![forbid(unsafe_code)]

pub mod doctor;
#[cfg(feature = "connected")]
pub mod e2ee_wiring;
#[cfg(feature = "connected")]
pub mod pair_profile;

#[cfg(feature = "connected")]
pub fn env_ca_bundle_path_from_lookup<F>(lookup: F) -> Option<std::path::PathBuf>
where
    F: Fn(&str) -> Option<String>,
{
    for key in [
        "LODY_CA_BUNDLE",
        "NODE_EXTRA_CA_CERTS",
        "SSL_CERT_FILE",
        "LODY_E2E_CA_CERT",
    ] {
        if let Some(value) = lookup(key)
            .map(|raw| raw.trim().to_owned())
            .filter(|s| !s.is_empty())
        {
            return Some(std::path::PathBuf::from(value));
        }
    }
    None
}

#[cfg(feature = "connected")]
pub fn env_ca_bundle_path(host_env: &lody_env::HostEnv) -> Option<std::path::PathBuf> {
    if let Some(path) = host_env
        .custom_ca_bundle_path
        .as_ref()
        .filter(|p| !p.as_os_str().is_empty())
    {
        return Some(path.clone());
    }
    let env_map = host_env.automation_command_env();
    env_ca_bundle_path_from_lookup(|key| env_map.get(key).cloned())
}
