#![forbid(unsafe_code)]

pub mod doctor;
#[cfg(feature = "connected")]
pub mod e2ee_wiring;

#[cfg(feature = "connected")]
pub fn env_ca_bundle_path_from_lookup<F>(lookup: F) -> Option<std::path::PathBuf>
where
    F: Fn(&str) -> Option<String>,
{
    for key in ["LODY_CA_BUNDLE", "NODE_EXTRA_CA_CERTS"] {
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
    let env_map = host_env.automation_command_env();
    env_ca_bundle_path_from_lookup(|key| env_map.get(key).cloned())
}
