#![forbid(unsafe_code)]

use std::collections::BTreeSet;
use std::fs;
use std::path::{Component, Path, PathBuf};

const MAX_LINK_HOPS: usize = 8;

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
    &["library", "application support", "pip", "pip.conf"],
    &[
        "library",
        "application support",
        "dart",
        "pub-credentials.json",
    ],
    &["library", "preferences", "pnpm", "rc"],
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
    &["library", "preferences", ".wrangler"],
    &["library", "application support", "doctl"],
    &["library", "application support", "glab-cli"],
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

const XDG_CONFIG_SENSITIVE_SUBPATHS: &[&[&str]] = &[
    &["gcloud"],
    &["gh"],
    &["glab-cli"],
    &["hub"],
    &["git", "credentials"],
    &["sops", "age"],
    &["op"],
    &["bitwarden cli"],
    &["doctl"],
    &["fly"],
    &["hcloud"],
    &["wrangler"],
    &[".wrangler"],
    &["rclone"],
    &["containers", "auth.json"],
    &["npm", "npmrc"],
    &["pnpm", "rc"],
    &["pip", "pip.conf"],
    &["composer", "auth.json"],
    &["dart", "pub-credentials.json"],
    &["mongosh"],
    &["github-copilot"],
    &["lody"],
    &["lody oss"],
    &["cursor", "user", "globalstorage"],
    &["google-chrome"],
    &["chromium"],
    &["bravesoftware"],
    &["microsoft-edge"],
];

const XDG_DATA_SENSITIVE_SUBPATHS: &[&[&str]] = &[
    &["keyrings"],
    &["kwalletd"],
    &["opencode", "auth.json"],
    &["fish", "fish_history"],
];

const WINDOWS_ROAMING_APPDATA_SENSITIVE_SUBPATHS: &[&[&str]] = &[
    &["microsoft", "credentials"],
    &["microsoft", "protect"],
    &["microsoft", "crypto"],
    &["microsoft", "windows", "powershell", "psreadline"],
    &["gnupg"],
    &["sops", "age"],
    &["bitwarden cli"],
    &["gcloud"],
    &["github cli"],
    &["glab-cli"],
    &["doctl"],
    &[".wrangler"],
    &["terraform.d"],
    &["postgresql"],
    &["composer", "auth.json"],
    &["nuget", "nuget.config"],
    &["pip", "pip.ini"],
    &["dart", "pub-credentials.json"],
    &["lody"],
    &["lody oss"],
    &["cursor", "user", "globalstorage"],
    &["mozilla", "firefox"],
];

const WINDOWS_LOCAL_APPDATA_SENSITIVE_SUBPATHS: &[&[&str]] = &[
    &["microsoft", "credentials"],
    &["microsoft", "protect"],
    &["microsoft", "vault"],
    &["1password"],
    &["github-copilot"],
    &["google", "chrome", "user data"],
    &["chromium", "user data"],
    &["bravesoftware", "brave-browser", "user data"],
    &["microsoft", "edge", "user data"],
];

const POSIX_ETC_SENSITIVE_SUBPATHS: &[&[&str]] = &[
    &["ssh"],
    &["ssl", "private"],
    &["pki", "tls", "private"],
    &["pki", "nssdb"],
    &["letsencrypt"],
    &["kubernetes"],
    &["rancher"],
    &["wireguard"],
    &["shadow"],
    &["shadow-"],
    &["gshadow"],
    &["gshadow-"],
    &["master.passwd"],
    &["spwd.db"],
    &["pwd.db"],
    &["security", "opasswd"],
    &["sudoers"],
    &["sudoers.d"],
    &["krb5.keytab"],
];

const POSIX_ROOT_SENSITIVE_PREFIXES: &[&[&str]] = &[
    &["proc"],
    &["run", "secrets"],
    &["var", "run", "secrets"],
    &["private", "var", "run", "secrets"],
    &["library", "keychains"],
    &["system", "library", "keychains"],
    &["var", "db", "dslocal", "nodes", "default", "users"],
    &[
        "private", "var", "db", "dslocal", "nodes", "default", "users",
    ],
];

const DOCKER_CONFIG_SUBPATHS: &[&[&str]] = &[
    &["config.json"],
    &["key.json"],
    &["ca.pem"],
    &["cert.pem"],
    &["key.pem"],
    &["contexts"],
];
const CODEX_HOME_SUBPATHS: &[&[&str]] = &[&["auth.json"]];
const KIMI_HOME_SUBPATHS: &[&[&str]] = &[&["credentials"], &["config.toml"]];
const GROK_HOME_SUBPATHS: &[&[&str]] = &[&["auth.json"], &["config.toml"]];
const PI_HOME_SUBPATHS: &[&[&str]] = &[&["auth.json"], &["models.json"]];
const MINIMAX_HOME_SUBPATHS: &[&[&str]] = &[&["auth"], &["config.yaml"]];
const WINDOWS_SYSTEM_ROOT_SUBPATHS: &[&[&str]] = &[&["system32", "config"]];
const WINDOWS_PROGRAM_DATA_SUBPATHS: &[&[&str]] = &[&["ssh"]];

const LODY_ALLOWED_DATA_SUBDIRS: &[&str] = &["chats", "repos", "session-files"];

const LODY_UNCONDITIONAL_SECRET_ENTRIES: &[&str] = &[
    "credentials.json",
    "git-host-credentials.json",
    "local-identity.json",
    "desktop-local-reset.json",
    "broker.json",
    "run",
    "sorbet",
    "codex-profiles",
    "agent-profiles",
    "mcp-auth",
    "plugin-config",
    "bot-connectors",
    "magpie",
    "deepseek-harness",
    "share-delivery-keys",
    "e2ee",
    "gh-session-bin",
    "shell-env",
    "loro-repo",
    "memories",
];

#[derive(Debug, Clone, Default)]
pub(super) struct RemoteSensitiveEnv {
    pub(super) home_dir: Option<PathBuf>,
    pub(super) lody_data_dir: Option<PathBuf>,
    pub(super) xdg_config_home: Option<PathBuf>,
    pub(super) xdg_data_home: Option<PathBuf>,
    pub(super) appdata: Option<PathBuf>,
    pub(super) local_appdata: Option<PathBuf>,
    pub(super) system_root: Option<PathBuf>,
    pub(super) program_data: Option<PathBuf>,
    pub(super) env_files: Vec<PathBuf>,
    pub(super) cloud_config_dirs: Vec<PathBuf>,
    pub(super) docker_config: Option<PathBuf>,
    pub(super) codex_home: Option<PathBuf>,
    pub(super) kimi_code_home: Option<PathBuf>,
    pub(super) grok_home: Option<PathBuf>,
    pub(super) pi_coding_agent_dir: Option<PathBuf>,
    pub(super) minimax_data_dir: Option<PathBuf>,
}

impl RemoteSensitiveEnv {
    pub(super) fn from_process() -> Self {
        let snap = lody_env::remote_sensitive_env_snapshot();
        Self {
            home_dir: snap.home_dir,
            lody_data_dir: snap.lody_data_dir,
            xdg_config_home: snap.xdg_config_home,
            xdg_data_home: snap.xdg_data_home,
            appdata: snap.appdata,
            local_appdata: snap.local_appdata,
            system_root: snap.system_root,
            program_data: snap.program_data,
            env_files: snap.env_files,
            cloud_config_dirs: snap.cloud_config_dirs,
            docker_config: snap.docker_config,
            codex_home: snap.codex_home,
            kimi_code_home: snap.kimi_code_home,
            grok_home: snap.grok_home,
            pi_coding_agent_dir: snap.pi_coding_agent_dir,
            minimax_data_dir: snap.minimax_data_dir,
        }
    }
}

fn normalize_lower_segments(path: &Path) -> Vec<String> {
    let mut out = Vec::new();
    for comp in path.components() {
        if let Component::Normal(os) = comp {
            out.push(os.to_string_lossy().to_lowercase());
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

fn is_lody_internal_secret_segment(first_key: &str) -> bool {
    LODY_UNCONDITIONAL_SECRET_ENTRIES.contains(&first_key)
        || first_key.starts_with("broker-")
        || (first_key.starts_with("broker") && first_key.contains(".json"))
        || first_key.starts_with("workspace-catalog.json")
        || first_key.ends_with(".identity-lock.sqlite")
}

fn is_save_ledger_segment(name: &str) -> bool {
    name.starts_with(".lody-v3-save-") || name.starts_with("code-collab-v3-save-ledger.sqlite")
}

fn matches_lody_data_secret_or_non_allowed(
    data_root_segs: &[String],
    target_segs: &[String],
    session_root_segs: &[Vec<String>],
) -> bool {
    if target_segs.len() < data_root_segs.len()
        || target_segs[..data_root_segs.len()] != *data_root_segs
    {
        return false;
    }
    let after = &target_segs[data_root_segs.len()..];
    if after.is_empty() {
        return true;
    }
    let first = after[0].as_str();
    if is_lody_internal_secret_segment(first) {
        return true;
    }
    if after.iter().any(|s| is_save_ledger_segment(s)) {
        return true;
    }
    if LODY_ALLOWED_DATA_SUBDIRS.contains(&first) {
        return false;
    }
    let in_session_workspace = session_root_segs.iter().any(|ws_segs| {
        ws_segs.len() > data_root_segs.len()
            && ws_segs[..data_root_segs.len()] == *data_root_segs
            && target_segs.len() >= ws_segs.len()
            && target_segs[..ws_segs.len()] == *ws_segs
    });
    !in_session_workspace
}

fn matches_lody_data_secret_only(after_lody_dir: &[String]) -> bool {
    if after_lody_dir.is_empty() {
        return false;
    }
    is_lody_internal_secret_segment(&after_lody_dir[0])
        || after_lody_dir.iter().any(|s| is_save_ledger_segment(s))
}

fn is_sensitive_relative_segments(rel_segs: &[String]) -> bool {
    if rel_segs.is_empty() {
        return false;
    }
    if rel_segs.iter().any(|name| is_save_ledger_segment(name)) {
        return true;
    }
    if UNIVERSAL_SENSITIVE_SUBPATHS
        .iter()
        .any(|rule| starts_with_segments(rel_segs, rule))
    {
        return true;
    }
    if matches!(rel_segs[0].as_str(), ".lody" | ".lody-oss")
        && matches_lody_data_secret_only(&rel_segs[1..])
    {
        return true;
    }
    false
}

fn expand_base_variants(paths: impl IntoIterator<Item = PathBuf>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for raw in paths {
        if !out.contains(&raw) {
            out.push(raw.clone());
        }
        if let Ok(real) = raw.canonicalize()
            && !out.contains(&real)
        {
            out.push(real);
        }
    }
    out
}

fn resolve_target_following_links(candidate: &Path) -> Option<PathBuf> {
    let mut target = candidate.to_path_buf();
    for hop in 0..=MAX_LINK_HOPS {
        if let Ok(real) = target.canonicalize() {
            return Some(real);
        }
        let mut current = target.as_path();
        let mut suffix: Vec<std::ffi::OsString> = Vec::new();
        loop {
            if let Ok(meta) = fs::symlink_metadata(current) {
                if meta.file_type().is_symlink() && hop < MAX_LINK_HOPS {
                    let link_target = fs::read_link(current).ok()?;
                    let resolved_link = if link_target.is_absolute() {
                        link_target
                    } else {
                        current
                            .parent()
                            .unwrap_or_else(|| Path::new("/"))
                            .join(link_target)
                    };
                    let mut next = resolved_link;
                    for seg in suffix.into_iter().rev() {
                        next.push(seg);
                    }
                    target = next;
                    break;
                }
                let mut base = current
                    .canonicalize()
                    .unwrap_or_else(|_| current.to_path_buf());
                for seg in suffix.into_iter().rev() {
                    base.push(seg);
                }
                return Some(base);
            }
            match current.file_name() {
                Some(name) => {
                    suffix.push(name.to_os_string());
                    match current.parent() {
                        Some(parent) if parent != current => current = parent,
                        _ => return Some(target),
                    }
                }
                None => return Some(target),
            }
        }
    }
    None
}

fn matches_under_any_base(
    target_segs: &[String],
    bases: &[Vec<String>],
    rules: &[&[&str]],
) -> bool {
    for base in bases {
        if target_segs.len() > base.len() && target_segs[..base.len()] == *base {
            let under = &target_segs[base.len()..];
            if rules.iter().any(|rule| starts_with_segments(under, rule)) {
                return true;
            }
        }
    }
    false
}

fn collect_linked_rule_targets(
    base_roots: &[PathBuf],
    rules: &[&[&str]],
    out: &mut BTreeSet<Vec<String>>,
) {
    for base in base_roots {
        let Ok(entries) = fs::read_dir(base) else {
            continue;
        };
        let mut by_key: std::collections::HashMap<String, Vec<std::ffi::OsString>> =
            std::collections::HashMap::new();
        for entry in entries.flatten() {
            let name = entry.file_name();
            by_key
                .entry(name.to_string_lossy().to_lowercase())
                .or_default()
                .push(name);
        }
        for rule in rules {
            let Some((first, rest)) = rule.split_first() else {
                continue;
            };
            let Some(matches) = by_key.get(*first) else {
                continue;
            };
            for first_actual in matches {
                let mut candidate = base.join(first_actual);
                for seg in rest {
                    candidate.push(seg);
                }
                if fs::symlink_metadata(&candidate).is_ok()
                    && let Some(resolved) = resolve_target_following_links(&candidate)
                {
                    let segs = normalize_lower_segments(&resolved);
                    if !segs.is_empty() {
                        out.insert(segs);
                    }
                }
            }
        }
    }
}

#[cfg(test)]
thread_local! {
    static MATCHER_BUILD_COUNT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(super) fn reset_matcher_build_count() {
    MATCHER_BUILD_COUNT.with(|c| c.set(0));
}

#[cfg(test)]
pub(super) fn matcher_build_count() -> usize {
    MATCHER_BUILD_COUNT.with(|c| c.get())
}

/// Sensitive subpaths, each as lowercase segments below some base directory.
type SubpathRules = &'static [&'static [&'static str]];

pub(super) struct RemoteSensitiveMatcher {
    home_segs: Vec<Vec<String>>,
    xdg_config_segs: Vec<Vec<String>>,
    xdg_data_segs: Vec<Vec<String>>,
    win_roaming_segs: Vec<Vec<String>>,
    win_local_segs: Vec<Vec<String>>,
    lody_data_segs: Vec<Vec<String>>,
    env_files_segs: Vec<Vec<String>>,
    env_full_dirs_segs: Vec<Vec<String>>,
    env_scoped_dirs: Vec<(Vec<Vec<String>>, SubpathRules)>,
    windows_sys_segs: Vec<(Vec<String>, SubpathRules)>,
    session_root_segs: Vec<Vec<String>>,
    linked_secret_segs: BTreeSet<Vec<String>>,
}

impl RemoteSensitiveMatcher {
    pub(super) fn for_root(canonical_root: &Path) -> Self {
        Self::for_roots(&[canonical_root.to_path_buf()])
    }

    pub(super) fn for_roots(session_roots: &[PathBuf]) -> Self {
        Self::with_env(session_roots, &RemoteSensitiveEnv::from_process())
    }

    pub(super) fn with_env(session_roots: &[PathBuf], env: &RemoteSensitiveEnv) -> Self {
        #[cfg(test)]
        MATCHER_BUILD_COUNT.with(|c| c.set(c.get() + 1));

        let to_segs = |roots: &[PathBuf]| {
            roots
                .iter()
                .map(|p| normalize_lower_segments(p))
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
        };

        let home_roots = expand_base_variants(env.home_dir.clone());
        let mut xdg_config_raw = Vec::new();
        let mut xdg_data_raw = Vec::new();
        let mut win_roaming_raw = Vec::new();
        let mut win_local_raw = Vec::new();
        let mut lody_data_raw = Vec::new();
        if let Some(ref home) = env.home_dir {
            xdg_config_raw.push(home.join(".config"));
            xdg_data_raw.push(home.join(".local").join("share"));
            win_roaming_raw.push(home.join("AppData").join("Roaming"));
            win_local_raw.push(home.join("AppData").join("Local"));
            lody_data_raw.push(home.join(".lody"));
            lody_data_raw.push(home.join(".lody-oss"));
        }
        if let Some(ref p) = env.xdg_config_home {
            xdg_config_raw.push(p.clone());
        }
        if let Some(ref p) = env.xdg_data_home {
            xdg_data_raw.push(p.clone());
        }
        if let Some(ref p) = env.appdata {
            win_roaming_raw.push(p.clone());
        }
        if let Some(ref p) = env.local_appdata {
            win_local_raw.push(p.clone());
        }
        if let Some(ref p) = env.lody_data_dir {
            lody_data_raw.push(p.clone());
        }

        let xdg_config_roots = expand_base_variants(xdg_config_raw);
        let xdg_data_roots = expand_base_variants(xdg_data_raw);
        let win_roaming_roots = expand_base_variants(win_roaming_raw);
        let win_local_roots = expand_base_variants(win_local_raw);
        let lody_data_roots = expand_base_variants(lody_data_raw);

        let mut env_files_segs = Vec::new();
        let mut linked_secret_segs = BTreeSet::new();
        for f in &env.env_files {
            let s = normalize_lower_segments(f);
            if !s.is_empty() {
                env_files_segs.push(s);
            }
            if let Some(linked) = resolve_target_following_links(f) {
                let ls = normalize_lower_segments(&linked);
                if !ls.is_empty() {
                    linked_secret_segs.insert(ls);
                }
            }
        }
        let mut env_full_dirs_segs = Vec::new();
        for d in &env.cloud_config_dirs {
            for variant in expand_base_variants([d.clone()]) {
                let s = normalize_lower_segments(&variant);
                if !s.is_empty() {
                    env_full_dirs_segs.push(s);
                }
            }
            if let Some(linked) = resolve_target_following_links(d) {
                let ls = normalize_lower_segments(&linked);
                if !ls.is_empty() {
                    linked_secret_segs.insert(ls);
                }
            }
        }

        let mut env_scoped_dirs = Vec::new();
        for (dir_opt, rules) in [
            (&env.docker_config, DOCKER_CONFIG_SUBPATHS),
            (&env.codex_home, CODEX_HOME_SUBPATHS),
            (&env.kimi_code_home, KIMI_HOME_SUBPATHS),
            (&env.grok_home, GROK_HOME_SUBPATHS),
            (&env.pi_coding_agent_dir, PI_HOME_SUBPATHS),
            (&env.minimax_data_dir, MINIMAX_HOME_SUBPATHS),
        ] {
            if let Some(d) = dir_opt {
                let roots = expand_base_variants([d.clone()]);
                let segs = to_segs(&roots);
                collect_linked_rule_targets(&roots, rules, &mut linked_secret_segs);
                env_scoped_dirs.push((segs, rules));
            }
        }

        let mut windows_sys_segs = Vec::new();
        if let Some(ref sys_root) = env.system_root {
            for v in expand_base_variants([sys_root.clone()]) {
                let s = normalize_lower_segments(&v);
                if !s.is_empty() {
                    windows_sys_segs.push((s, WINDOWS_SYSTEM_ROOT_SUBPATHS));
                }
            }
        }
        if let Some(ref prog_data) = env.program_data {
            for v in expand_base_variants([prog_data.clone()]) {
                let s = normalize_lower_segments(&v);
                if !s.is_empty() {
                    windows_sys_segs.push((s, WINDOWS_PROGRAM_DATA_SUBPATHS));
                }
            }
        }

        collect_linked_rule_targets(
            &home_roots,
            UNIVERSAL_SENSITIVE_SUBPATHS,
            &mut linked_secret_segs,
        );
        collect_linked_rule_targets(
            &home_roots,
            HOME_ONLY_SENSITIVE_SUBPATHS,
            &mut linked_secret_segs,
        );
        collect_linked_rule_targets(
            &xdg_config_roots,
            XDG_CONFIG_SENSITIVE_SUBPATHS,
            &mut linked_secret_segs,
        );
        collect_linked_rule_targets(
            &xdg_data_roots,
            XDG_DATA_SENSITIVE_SUBPATHS,
            &mut linked_secret_segs,
        );
        collect_linked_rule_targets(
            &win_roaming_roots,
            WINDOWS_ROAMING_APPDATA_SENSITIVE_SUBPATHS,
            &mut linked_secret_segs,
        );
        collect_linked_rule_targets(
            &win_local_roots,
            WINDOWS_LOCAL_APPDATA_SENSITIVE_SUBPATHS,
            &mut linked_secret_segs,
        );

        for data_root in &lody_data_roots {
            if let Ok(entries) = fs::read_dir(data_root) {
                for entry in entries.flatten() {
                    let name = entry.file_name();
                    let key = name.to_string_lossy().to_lowercase();
                    if is_lody_internal_secret_segment(&key)
                        && let Some(resolved) =
                            resolve_target_following_links(&data_root.join(name))
                    {
                        let segs = normalize_lower_segments(&resolved);
                        if !segs.is_empty() {
                            linked_secret_segs.insert(segs);
                        }
                    }
                }
            }
        }

        let session_root_segs = to_segs(&expand_base_variants(session_roots.iter().cloned()));

        Self {
            home_segs: to_segs(&home_roots),
            xdg_config_segs: to_segs(&xdg_config_roots),
            xdg_data_segs: to_segs(&xdg_data_roots),
            win_roaming_segs: to_segs(&win_roaming_roots),
            win_local_segs: to_segs(&win_local_roots),
            lody_data_segs: to_segs(&lody_data_roots),
            env_files_segs,
            env_full_dirs_segs,
            env_scoped_dirs,
            windows_sys_segs,
            session_root_segs,
            linked_secret_segs,
        }
    }

    fn is_sensitive(&self, path: &Path) -> bool {
        let segs = normalize_lower_segments(path);
        if segs.is_empty() {
            return false;
        }

        // POSIX system sensitive prefixes (`/etc/...`, `/private/etc/...`, `/proc`, etc.)
        if POSIX_ROOT_SENSITIVE_PREFIXES
            .iter()
            .any(|rule| starts_with_segments(&segs, rule))
        {
            return true;
        }
        let etc_under = if segs.first().map(String::as_str) == Some("etc") {
            Some(&segs[1..])
        } else if segs.len() >= 2 && segs[0] == "private" && segs[1] == "etc" {
            Some(&segs[2..])
        } else {
            None
        };
        if let Some(under_etc) = etc_under
            && POSIX_ETC_SENSITIVE_SUBPATHS
                .iter()
                .any(|rule| starts_with_segments(under_etc, rule))
        {
            return true;
        }

        // Windows system rules
        for (base, rules) in &self.windows_sys_segs {
            if segs.len() > base.len() && segs[..base.len()] == *base {
                let under = &segs[base.len()..];
                if rules.iter().any(|rule| starts_with_segments(under, rule)) {
                    return true;
                }
            }
        }

        // `.lody` / `.lody-oss` unconditional secrets anywhere in the path
        for (idx, seg) in segs.iter().enumerate() {
            if matches!(seg.as_str(), ".lody" | ".lody-oss")
                && matches_lody_data_secret_only(&segs[idx + 1..])
            {
                return true;
            }
        }
        // `LODY_DATA_DIR`, `~/.lody`, `~/.lody-oss` allowlist (`chats`, `repos`, `session-files`)
        for data_segs in &self.lody_data_segs {
            if matches_lody_data_secret_or_non_allowed(data_segs, &segs, &self.session_root_segs) {
                return true;
            }
        }

        // Home-anchored rules
        if let Some(under_home) = self.home_segs.iter().find_map(|home| {
            (segs.len() > home.len() && segs[..home.len()] == *home).then(|| &segs[home.len()..])
        }) && (is_sensitive_relative_segments(under_home)
            || HOME_ONLY_SENSITIVE_SUBPATHS
                .iter()
                .any(|rule| starts_with_segments(under_home, rule)))
        {
            return true;
        }

        // XDG & Windows AppData rules
        if matches_under_any_base(&segs, &self.xdg_config_segs, XDG_CONFIG_SENSITIVE_SUBPATHS)
            || matches_under_any_base(&segs, &self.xdg_data_segs, XDG_DATA_SENSITIVE_SUBPATHS)
            || matches_under_any_base(
                &segs,
                &self.win_roaming_segs,
                WINDOWS_ROAMING_APPDATA_SENSITIVE_SUBPATHS,
            )
            || matches_under_any_base(
                &segs,
                &self.win_local_segs,
                WINDOWS_LOCAL_APPDATA_SENSITIVE_SUBPATHS,
            )
        {
            return true;
        }

        // Environment override files and directories
        if self
            .env_files_segs
            .iter()
            .any(|rule| !rule.is_empty() && segs.len() >= rule.len() && segs[..rule.len()] == *rule)
            || self.env_full_dirs_segs.iter().any(|rule| {
                !rule.is_empty() && segs.len() >= rule.len() && segs[..rule.len()] == *rule
            })
        {
            return true;
        }
        for (base_segs, rules) in &self.env_scoped_dirs {
            if matches_under_any_base(&segs, base_segs, rules) {
                return true;
            }
        }

        // Linked secret targets (e.g., `~/.ssh -> /Volumes/Keys/ssh`)
        self.linked_secret_segs
            .iter()
            .any(|secret| segs.len() >= secret.len() && segs[..secret.len()] == *secret)
    }

    /// Checks an absolute path (lexically AND after following symlinks / deepest
    /// existing ancestor) using this pre-built request-scoped matcher.
    pub(super) fn is_sensitive_abs(&self, candidate: &Path) -> bool {
        if self.is_sensitive(candidate) {
            return true;
        }
        if let Some(resolved) = resolve_target_following_links(candidate)
            && self.is_sensitive(&resolved)
        {
            return true;
        }
        false
    }

    /// Checks a workspace-relative path using this pre-built request-scoped matcher.
    pub(super) fn is_sensitive_rel(&self, canonical_root: &Path, rel_path: &str) -> bool {
        if rel_path.is_empty() {
            return false;
        }
        let rel_segs: Vec<String> = rel_path
            .split('/')
            .filter(|s| !s.is_empty())
            .map(str::to_lowercase)
            .collect();
        if is_sensitive_relative_segments(&rel_segs) {
            return true;
        }
        let lexical = canonical_root.join(rel_path);
        self.is_sensitive_abs(&lexical)
    }
}

/// Returns `true` if an absolute path (lexically OR after following symlinks and
/// deepest existing ancestors) hits the remote sensitive-path denylist.
#[cfg(test)]
pub(super) fn is_remote_sensitive_absolute_path_with_env(
    candidate: &Path,
    session_roots: &[PathBuf],
    env: &RemoteSensitiveEnv,
) -> bool {
    RemoteSensitiveMatcher::with_env(session_roots, env).is_sensitive_abs(candidate)
}

/// Returns `true` if `rel_path` under `canonical_root` matches the remote sensitive-path
/// denylist (either lexically, via home/system/XDG/Lody rules, or after resolving symlinks on
/// the target or its deepest existing ancestor).
///
/// Works identically for existing AND non-existing paths so remote callers cannot probe
/// existence of hidden sensitive files via `Missing` vs `Unavailable`.
///
/// Callers checking more than one path in a single request MUST construct a
/// `RemoteSensitiveMatcher` once and reuse it across the loop.
pub(super) fn is_remote_sensitive_path(canonical_root: &Path, rel_path: &str) -> bool {
    if rel_path.is_empty() {
        return false;
    }
    let rel_segs: Vec<String> = rel_path
        .split('/')
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase)
        .collect();
    if is_sensitive_relative_segments(&rel_segs) {
        return true;
    }

    let lexical = canonical_root.join(rel_path);
    RemoteSensitiveMatcher::for_root(canonical_root).is_sensitive_abs(&lexical)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn make_env(tmp: &TempDir) -> RemoteSensitiveEnv {
        let home = tmp.path().join("home");
        let data = tmp.path().join("lody-data");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&data).unwrap();
        RemoteSensitiveEnv {
            home_dir: Some(home),
            lody_data_dir: Some(data),
            ..Default::default()
        }
    }

    #[test]
    fn blocks_keys_browser_profiles_xdg_windows_and_env_overrides() {
        let tmp = TempDir::new().unwrap();
        let mut env = make_env(&tmp);
        let home = env.home_dir.clone().unwrap();
        let custom_codex = tmp.path().join("custom-codex");
        let custom_gcloud = tmp.path().join("custom-gcloud");
        let custom_xdg = tmp.path().join("xdg-cfg");
        let custom_xdg_data = tmp.path().join("xdg-data");
        env.codex_home = Some(custom_codex.clone());
        env.cloud_config_dirs = vec![custom_gcloud.clone()];
        env.xdg_config_home = Some(custom_xdg.clone());
        env.xdg_data_home = Some(custom_xdg_data.clone());
        env.env_files = vec![tmp.path().join("aws-custom-creds")];

        for p in [
            home.join(".ssh/id_rsa"),
            home.join(".SSH/id_rsa"),
            home.join(".gnupg/secring.gpg"),
            home.join(".env"),
            home.join(".mozilla/firefox/profile/logins.json"),
            home.join("Library/Application Support/Google/Chrome/Default/Cookies"),
            home.join("Library/Application Support/pip/pip.conf"),
            home.join("Library/Application Support/dart/pub-credentials.json"),
            home.join("Library/Preferences/pnpm/rc"),
            home.join("Library/Preferences/.wrangler/config/default.toml"),
            home.join("Library/Application Support/doctl/config.yaml"),
            home.join("Library/Application Support/glab-cli/config.yml"),
            home.join(".config/google-chrome/Default/Login Data"),
            home.join(".config/gh/hosts.yml"),
            home.join(".local/share/opencode/auth.json"),
            home.join("AppData/Roaming/Microsoft/Credentials/blob"),
            home.join("AppData/Local/Google/Chrome/User Data/Default/Cookies"),
            custom_xdg.join("gcloud/credentials.db"),
            custom_xdg_data.join("keyrings/login.keyring"),
            custom_codex.join("auth.json"),
            custom_gcloud.join("application_default_credentials.json"),
            tmp.path().join("aws-custom-creds"),
            PathBuf::from("/etc/shadow"),
            PathBuf::from("/private/etc/ssh/sshd_config"),
            PathBuf::from("/etc/pki/tls/private/key.pem"),
            PathBuf::from("/etc/wireguard/wg0.conf"),
            PathBuf::from("/etc/krb5.keytab"),
            PathBuf::from("/private/var/run/secrets/token"),
        ] {
            assert!(
                is_remote_sensitive_absolute_path_with_env(&p, &[], &env),
                "expected blocked: {}",
                p.display()
            );
        }

        // Ordinary files outside home/sensitive roots remain allowed.
        let ok_file = tmp.path().join("ordinary/report.pdf");
        assert!(!is_remote_sensitive_absolute_path_with_env(
            &ok_file,
            &[],
            &env
        ));
        // Project `.env` outside home root is allowed; `~/.env` is blocked.
        assert!(!is_remote_sensitive_absolute_path_with_env(
            &tmp.path().join("project/.env"),
            &[],
            &env
        ));
    }

    #[test]
    fn enforces_lody_data_dir_allowlist_and_unconditional_secrets() {
        let tmp = TempDir::new().unwrap();
        let env = make_env(&tmp);
        let data = env.lody_data_dir.clone().unwrap();
        let ws = data.join("custom-workspace");

        // Unconditional secrets and non-allowed top-level entries are blocked.
        for blocked in [
            data.clone(),
            data.join("credentials.json"),
            data.join("git-host-credentials.json"),
            data.join("local-identity.json"),
            data.join("desktop-local-reset.json"),
            data.join("broker.json"),
            data.join("broker-123.sock"),
            data.join("agent-profiles/default.json"),
            data.join("mcp-auth/token.json"),
            data.join("plugin-config/a.json"),
            data.join("bot-connectors/slack.json"),
            data.join("gh-session-bin/gh"),
            data.join("shell-env/env.sh"),
            data.join("memories/index.sqlite"),
            data.join("workspace-catalog.json"),
            data.join("workspace-catalog.json.e2ee"),
            data.join("foo.identity-lock.sqlite"),
            data.join("e2ee.sqlite3"),
            data.join("schedules.sqlite"),
            ws.join(".lody/credentials.json"),
        ] {
            assert!(
                is_remote_sensitive_absolute_path_with_env(
                    &blocked,
                    std::slice::from_ref(&ws),
                    &env
                ),
                "expected blocked: {}",
                blocked.display()
            );
        }

        // Allowed subdirs and explicit session workspace inside LODY_DATA_DIR work.
        for allowed in [
            data.join("chats/sess_1/notes.md"),
            data.join("repos/demo/README.md"),
            data.join("session-files/sess_1/out.png"),
            ws.join("src/main.rs"),
        ] {
            assert!(
                !is_remote_sensitive_absolute_path_with_env(
                    &allowed,
                    std::slice::from_ref(&ws),
                    &env
                ),
                "expected allowed: {}",
                allowed.display()
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn blocks_linked_secret_targets_and_dangling_symlinks() {
        let tmp = TempDir::new().unwrap();
        let env = make_env(&tmp);
        let home = env.home_dir.clone().unwrap();

        // `~/.ssh -> /tmp/.../real-keys`: accessing `/tmp/.../real-keys/id_rsa` directly is blocked.
        let real_keys = tmp.path().join("real-keys");
        fs::create_dir_all(&real_keys).unwrap();
        fs::write(real_keys.join("id_rsa"), "secret").unwrap();
        std::os::unix::fs::symlink(&real_keys, home.join(".ssh")).unwrap();
        assert!(is_remote_sensitive_absolute_path_with_env(
            &real_keys.join("id_rsa"),
            &[],
            &env
        ));

        // Dangling symlink pointing to a missing file inside `.ssh` is blocked.
        let dangling = tmp.path().join("dangling-key-link");
        std::os::unix::fs::symlink(home.join(".ssh/missing_key"), &dangling).unwrap();
        assert!(is_remote_sensitive_absolute_path_with_env(
            &dangling,
            &[],
            &env
        ));
    }

    #[test]
    fn reuses_single_matcher_build_and_allows_normal_workspaces_and_project_dotfiles() {
        let tmp = TempDir::new().unwrap();
        let env = make_env(&tmp);
        let home = env.home_dir.clone().unwrap();
        let data = env.lody_data_dir.clone().unwrap();

        let workspaces = [
            home.join(".lody/repos/demo"),
            home.join(".lody/chats/sess_1"),
            home.join("projects/app"),
            data.join("my-custom-workspace"),
        ];
        for ws in &workspaces {
            fs::create_dir_all(ws.join(".config")).unwrap();
            fs::write(ws.join("main.rs"), "fn main() {}\n").unwrap();
            fs::write(ws.join(".env"), "FOO=bar\n").unwrap();
            fs::write(ws.join(".config/app.json"), "{}\n").unwrap();
        }

        // Single matcher build handles N files across all workspace locations.
        reset_matcher_build_count();
        let matcher = RemoteSensitiveMatcher::with_env(&workspaces, &env);
        for ws in &workspaces {
            for rel in ["main.rs", ".env", ".config/app.json"] {
                assert!(
                    !matcher.is_sensitive_rel(ws, rel),
                    "expected allowed: {}/{}",
                    ws.display(),
                    rel
                );
            }
            for i in 0..100 {
                let rel = format!("src/file_{i}.rs");
                assert!(!matcher.is_sensitive_rel(ws, &rel));
            }
        }
        assert_eq!(matcher_build_count(), 1);

        // Home-level `.env`, `~/.config/gcloud`, and `~/.lody/credentials.json` stay blocked.
        for blocked in [
            home.join(".env"),
            home.join(".config/gcloud/credentials.db"),
            home.join(".lody/credentials.json"),
            data.join("credentials.json"),
        ] {
            assert!(
                matcher.is_sensitive_abs(&blocked),
                "expected blocked: {}",
                blocked.display()
            );
        }
    }
}
