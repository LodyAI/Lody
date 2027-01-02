#![forbid(unsafe_code)]

use std::path::{Component, Path, PathBuf};

/// Case-folded relative path prefixes that are ALWAYS sensitive for remote callers
/// when matched under a home directory OR directly inside a workspace root
/// (matching `packages/shared/src/node/file-preview-path-policy.ts`).
const UNIVERSAL_SENSITIVE_SUBPATHS: &[&[&str]] = &[
    // Cryptographic keys, SSH, GPG, and secret managers
    &[".ssh"],
    &[".gnupg"],
    &[".password-store"],
    &[".age"],
    &[".vault-token"],
    &[".op"],
    &["library", "keychains"],
    &["library", "group containers", "2bua8c4s2c.com.1password"],
    &["library", "application support", "1password"],
    &["library", "application support", "bitwarden cli"],
    &["library", "application support", "sops", "age"],
    &[".kde", "share", "apps", "kwallet"],
    // Global dotfile credentials, package registry tokens, and histories
    &[".netrc"],
    &["_netrc"],
    &[".git-credentials"],
    &[".git-credential-cache"],
    &[".npmrc"],
    &[".yarnrc"],
    &[".yarnrc.yml"],
    &[".pypirc"],
    &[".pip", "pip.conf"],
    &["pip", "pip.ini"],
    &[".cargo", "credentials"],
    &[".cargo", "credentials.toml"],
    &[".gem", "credentials"],
    &[".composer", "auth.json"],
    &[".m2", "settings.xml"],
    &[".m2", "settings-security.xml"],
    &[".gradle", "gradle.properties"],
    &[".nuget", "nuget", "nuget.config"],
    &[".hex", "hex.config"],
    &[".pub-cache", "credentials.json"],
    &[".bash_history"],
    &[".zsh_history"],
    &[".sh_history"],
    &[".history"],
    // Cloud, Kubernetes, container, infrastructure, and DB credentials
    &[".aws"],
    &[".azure"],
    &[".aliyun"],
    &[".tccli"],
    &[".oci"],
    &[".kube"],
    &[".talos"],
    &[".minikube"],
    &[".docker", "config.json"],
    &[".docker", "key.json"],
    &[".docker", "ca.pem"],
    &[".docker", "cert.pem"],
    &[".docker", "key.pem"],
    &[".docker", "contexts"],
    &[".containers", "auth.json"],
    &[".fly"],
    &[".cloudflared"],
    &[".wrangler"],
    &[".terraform.d"],
    &[".pulumi", "credentials.json"],
    &[".databrickscfg"],
    &[".s3cfg"],
    &[".boto"],
    &[".rclone.conf"],
    &[".pgpass"],
    &[".my.cnf"],
    &[".mylogin.cnf"],
    &[".mongorc.js"],
    &[".mongodb"],
    &[".psql_history"],
    &[".mysql_history"],
    &[".rediscli_history"],
    &[".sqlite_history"],
    // AI coding agent & Lody desktop global credentials
    &[".claude.json"],
    &[".claude", ".credentials.json"],
    &[".claude", "credentials.json"],
    &[".codex", "auth.json"],
    &[".gemini", "oauth_creds.json"],
    &[".gemini", "google_accounts.json"],
    &[".kimi", "credentials"],
    &[".kimi", "config.toml"],
    &[".kimi-code", "credentials"],
    &[".kimi-code", "config.toml"],
    &[".grok", "auth.json"],
    &[".grok", "config.toml"],
    &[".pi", "agent", "auth.json"],
    &[".pi", "agent", "models.json"],
    &[".sorbet"],
    &[".minimax", "auth"],
    &[".minimax", "config.yaml"],
    &["library", "application support", "lody"],
    &["library", "application support", "lody oss"],
    &[
        "library",
        "application support",
        "cursor",
        "user",
        "globalstorage",
    ],
    // Browser profile roots
    &["library", "safari"],
    &["library", "cookies"],
    &["library", "application support", "google", "chrome"],
    &["library", "application support", "chromium"],
    &["library", "application support", "bravesoftware"],
    &["library", "application support", "microsoft edge"],
    &["library", "application support", "arc", "user data"],
    &["library", "application support", "firefox"],
    &[".mozilla", "firefox"],
];

/// Home-top-level-only sensitive files (project `.env` inside a repo is allowed;
/// `~/.env` and `~/.env.local` at home root are sensitive).
const HOME_ONLY_SENSITIVE_SUBPATHS: &[&[&str]] = &[&[".env"], &[".env.local"]];

/// Unconditionally blocked Lody data directory subpaths under `.lody` / `.lody-oss` / `LODY_DATA_DIR`.
const LODY_DATA_SENSITIVE_SUBPATHS: &[&[&str]] = &[
    &["credentials.json"],
    &["run"],
    &["sorbet"], // legacy <LodyDataDir>/sorbet store
    &["codex-profiles"],
    &["magpie"],
    &["deepseek-harness"],
    &["share-delivery-keys"],
    &["e2ee"],
    &["loro-repo"],
];

/// POSIX system sensitive prefixes (case-folded).
const POSIX_SYSTEM_SENSITIVE_PREFIXES: &[&[&str]] = &[
    &["etc", "ssh"],
    &["etc", "ssl", "private"],
    &["etc", "kubernetes"],
    &["run", "secrets"],
    &["var", "run", "secrets"],
    &["proc"],
];

fn normalize_lower_segments(path: &Path) -> Vec<String> {
    let mut out = Vec::new();
    for comp in path.components() {
        if let Component::Normal(os) = comp {
            out.push(os.to_string_lossy().to_ascii_lowercase());
        }
    }
    out
}

fn starts_with_segments(haystack: &[String], prefix: &[&str]) -> bool {
    haystack.len() >= prefix.len()
        && haystack
            .iter()
            .zip(prefix.iter())
            .all(|(a, b)| a.as_str() == *b)
}

fn matches_lody_data_secret(after_lody_dir: &[String]) -> bool {
    if after_lody_dir.is_empty() {
        return false;
    }
    if after_lody_dir[0].starts_with("broker") && after_lody_dir[0].contains(".json") {
        return true;
    }
    LODY_DATA_SENSITIVE_SUBPATHS
        .iter()
        .any(|rule| starts_with_segments(after_lody_dir, rule))
}

fn is_sensitive_relative_segments(rel_segs: &[String]) -> bool {
    if rel_segs.is_empty() {
        return false;
    }
    if rel_segs.iter().any(|name| {
        name.starts_with(".lody-v3-save-") || name.starts_with("code-collab-v3-save-ledger.sqlite")
    }) {
        return true;
    }
    if UNIVERSAL_SENSITIVE_SUBPATHS
        .iter()
        .any(|rule| starts_with_segments(rel_segs, rule))
    {
        return true;
    }
    if matches!(rel_segs[0].as_str(), ".lody" | ".lody-oss")
        && matches_lody_data_secret(&rel_segs[1..])
    {
        return true;
    }
    false
}

fn is_sensitive_absolute_path(
    path: &Path,
    home_segs: Option<&[String]>,
    lody_data_segs: Option<&[String]>,
    env_override_paths: &[Vec<String>],
) -> bool {
    let segs = normalize_lower_segments(path);
    if segs.is_empty() {
        return false;
    }

    // System sensitive paths
    if POSIX_SYSTEM_SENSITIVE_PREFIXES
        .iter()
        .any(|rule| starts_with_segments(&segs, rule))
    {
        return true;
    }
    if segs.len() >= 2
        && segs[0] == "etc"
        && (segs[1].starts_with("shadow") || segs[1].starts_with("sudoers"))
    {
        return true;
    }

    // Lody data dir secrets (`.lody` / `.lody-oss` anywhere or `LODY_DATA_DIR`)
    for (idx, seg) in segs.iter().enumerate() {
        if matches!(seg.as_str(), ".lody" | ".lody-oss")
            && matches_lody_data_secret(&segs[idx + 1..])
        {
            return true;
        }
    }
    if let Some(lody_segs) = lody_data_segs
        && segs.len() > lody_segs.len()
        && segs[..lody_segs.len()] == *lody_segs
        && matches_lody_data_secret(&segs[lody_segs.len()..])
    {
        return true;
    }

    // Home-anchored rules
    if let Some(home) = home_segs
        && segs.len() > home.len()
        && segs[..home.len()] == *home
    {
        let under_home = &segs[home.len()..];
        if is_sensitive_relative_segments(under_home)
            || HOME_ONLY_SENSITIVE_SUBPATHS
                .iter()
                .any(|rule| starts_with_segments(under_home, rule))
        {
            return true;
        }
    }

    // Environment-variable override paths (e.g. AWS_SHARED_CREDENTIALS_FILE, KUBECONFIG)
    for override_segs in env_override_paths {
        if !override_segs.is_empty()
            && segs.len() >= override_segs.len()
            && segs[..override_segs.len()] == *override_segs
        {
            return true;
        }
    }

    false
}

fn deepest_existing_canonical_with_suffix(candidate: &Path) -> Option<PathBuf> {
    if let Ok(real) = candidate.canonicalize() {
        return Some(real);
    }
    let mut suffix: Vec<std::ffi::OsString> = Vec::new();
    let mut cur = candidate;
    while let Some(name) = cur.file_name() {
        suffix.push(name.to_os_string());
        let Some(parent) = cur.parent() else {
            break;
        };
        if let Ok(real_parent) = parent.canonicalize() {
            let mut combined = real_parent;
            for seg in suffix.into_iter().rev() {
                combined.push(seg);
            }
            return Some(combined);
        }
        cur = parent;
    }
    None
}

/// Returns `true` if `rel_path` under `canonical_root` matches the remote sensitive-path
/// denylist (either lexically, via home/system/Lody rules, or after resolving symlinks on
/// the target or its deepest existing ancestor).
///
/// Works identically for existing AND non-existing paths so remote callers cannot probe
/// existence of hidden sensitive files via `Missing` vs `Unavailable`.
pub(super) fn is_remote_sensitive_path(canonical_root: &Path, rel_path: &str) -> bool {
    if rel_path.is_empty() {
        return false;
    }
    let rel_segs: Vec<String> = rel_path
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase())
        .collect();
    if is_sensitive_relative_segments(&rel_segs) {
        return true;
    }

    let (data_dir, overrides) = lody_env::remote_sensitive_paths();
    let canonical_segments = |p: PathBuf| normalize_lower_segments(&p.canonicalize().unwrap_or(p));
    let home_segs = lody_env::home_dir().map(canonical_segments);
    let lody_data_segs = data_dir.map(canonical_segments);
    let env_overrides = overrides
        .into_iter()
        .map(canonical_segments)
        .collect::<Vec<_>>();
    let lexical = canonical_root.join(rel_path);
    if is_sensitive_absolute_path(
        &lexical,
        home_segs.as_deref(),
        lody_data_segs.as_deref(),
        &env_overrides,
    ) {
        return true;
    }

    if let Some(resolved) = deepest_existing_canonical_with_suffix(&lexical)
        && is_sensitive_absolute_path(
            &resolved,
            home_segs.as_deref(),
            lody_data_segs.as_deref(),
            &env_overrides,
        )
    {
        return true;
    }

    false
}
