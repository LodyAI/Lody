use crate::launch::env_pipeline;
use lody_ports::{AcpFailure, MissingRuntime};
use percent_encoding::{AsciiSet, CONTROLS, utf8_percent_encode};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;

pub const DEEPSEEK_HARNESS_HOME_ENV: &str = "DSH_HOME";
pub const ACP_EXTENSION_DSH_LEGACY_HOME_ENV: &str = "ACP_EXTENSION_DSH_LEGACY_HOME";
pub const ACP_EXTENSION_DSH_SESSION_ROOT_ENV: &str = "ACP_EXTENSION_DSH_SESSION_ROOT";
pub const ACP_EXTENSION_DSH_QUERY_PATH_ENV: &str = "ACP_EXTENSION_DSH_QUERY_PATH";
pub const DSH_NODE_EXECUTABLE_ENV: &str = "LODY_DSH_NODE_EXECUTABLE";
pub const DSH_NODE_ARGS_ENV: &str = "LODY_DSH_NODE_ARGS";

pub const ACP_EXTENSION_DSH_VERSION: &str = "0.2.0";
pub const DEEPSEEK_HARNESS_VERSION: &str = "0.2.2-rc.5";
pub const DEEPSEEK_HARNESS_PI_AI_VERSION: &str = "1.3.0";
pub const DEEPSEEK_HARNESS_SCHEMASTERY_VERSION: &str = "3.19.0";
pub const ACP_EXTENSION_DSH_PROFILE_REVISION: &str = "v21";
pub const DEEPSEEK_HARNESS_PROFILE_NAME: &str = "lody-acp";

const COMPONENT_ENCODE_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'%')
    .add(b'&')
    .add(b'+')
    .add(b',')
    .add(b'/')
    .add(b':')
    .add(b';')
    .add(b'<')
    .add(b'=')
    .add(b'>')
    .add(b'?')
    .add(b'@')
    .add(b'[')
    .add(b'\\')
    .add(b']')
    .add(b'^')
    .add(b'`')
    .add(b'{')
    .add(b'|')
    .add(b'}')
    .add(b'.');

const DEEPSEEK_HARNESS_CORE_PACKAGES: [&str; 9] = [
    "@deepseek-ai/dsh",
    "@deepseek-ai/dsh-base",
    "@deepseek-ai/dsh-acp",
    "@deepseek-ai/dsh-acp-app",
    "@deepseek-ai/dsh-cordis-host-runner",
    "@deepseek-ai/dsh-agent-preset-registry",
    "@deepseek-ai/dsh-hmr",
    "@deepseek-ai/dsh-session-persistence-jsonl",
    "@deepseek-ai/dsh-session-query-sqlite",
];

const DEEPSEEK_HARNESS_CORDIS_VERSIONS: [(&str, &str); 6] = [
    ("@deepseek-ai/cordis", "4.1.0"),
    ("@deepseek-ai/cordis-plugin-group", "1.1.0"),
    ("@deepseek-ai/cordis-plugin-include", "1.1.0"),
    ("@deepseek-ai/cordis-plugin-loader", "1.1.0"),
    ("@deepseek-ai/cordis-plugin-timer", "1.2.0"),
    ("@deepseek-ai/cosmokit", "1.9.0"),
];

pub fn create_deepseek_harness_npx_specifiers() -> Vec<String> {
    let mut specs: Vec<String> = DEEPSEEK_HARNESS_CORE_PACKAGES
        .iter()
        .map(|pkg| format!("{pkg}@{DEEPSEEK_HARNESS_VERSION}"))
        .collect();
    for (pkg, ver) in DEEPSEEK_HARNESS_CORDIS_VERSIONS {
        specs.push(format!("{pkg}@{ver}"));
    }
    specs.push(format!(
        "@earendil-works/pi-ai@{DEEPSEEK_HARNESS_PI_AI_VERSION}"
    ));
    specs.push(format!(
        "@deepseek-ai/schemastery@{DEEPSEEK_HARNESS_SCHEMASTERY_VERSION}"
    ));
    specs
}

pub fn deepseek_capability_source_version(base_url: Option<&str>) -> String {
    let base = format!(
        "acp-extension-dsh@{ACP_EXTENSION_DSH_VERSION}:dsh@{DEEPSEEK_HARNESS_VERSION}:profile-{ACP_EXTENSION_DSH_PROFILE_REVISION}:provider-home-v1:system-node-v1"
    );
    match base_url.map(str::trim).filter(|s| !s.is_empty()) {
        Some(url) => {
            let digest = &hex::encode(Sha256::digest(url.as_bytes()))[..12];
            format!("{base}+endpoint:{digest}")
        }
        None => base,
    }
}

pub fn get_deepseek_harness_provider_home(
    data_root: &Path,
    provider_id: &str,
) -> Result<PathBuf, AcpFailure> {
    if provider_id.trim().is_empty() {
        return Err(AcpFailure::LaunchConfig {
            agent_type: "deepseek".to_string(),
            detail: "DSH requires a Provider ID".to_string(),
        });
    }
    let component = utf8_percent_encode(provider_id, COMPONENT_ENCODE_SET).to_string();
    Ok(data_root.join("dsh").join("providers").join(component))
}

pub fn resolve_deepseek_harness_home(
    env: &BTreeMap<String, String>,
    home_dir: Option<&Path>,
) -> PathBuf {
    if let Some(configured) = env
        .get(DEEPSEEK_HARNESS_HOME_ENV)
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        return PathBuf::from(env_pipeline::expand_home_path(configured, home_dir));
    }
    match home_dir {
        Some(h) => h.join(".dsh"),
        None => PathBuf::from(".dsh"),
    }
}

fn is_raw_session_artifact(name: &str) -> bool {
    if name == "session.jsonl" {
        return true;
    }
    let Some(rest) = name.strip_prefix("session.v") else {
        return false;
    };
    let Some(ver) = rest.strip_suffix(".jsonl") else {
        return false;
    };
    !ver.is_empty() && !ver.starts_with('0') && ver.bytes().all(|b| b.is_ascii_digit())
}

fn is_zstd_session_artifact(name: &str) -> bool {
    let Some(inner) = name.strip_suffix(".zstd") else {
        return false;
    };
    is_raw_session_artifact(inner)
}

pub fn resolve_deepseek_harness_session_compression(
    sessions_root: &Path,
) -> Result<&'static str, AcpFailure> {
    let entries = match fs::read_dir(sessions_root) {
        Ok(e) => e,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok("zstd"),
        Err(err) => {
            return Err(AcpFailure::TransportIo {
                operation: "dsh_sessions_read".to_string(),
                detail: err.to_string(),
            });
        }
    };

    let mut raw_artifact: Option<PathBuf> = None;
    let mut zstd_artifact: Option<PathBuf> = None;
    for project_entry in entries.flatten() {
        let project_path = project_entry.path();
        if !project_path.is_dir() {
            continue;
        }
        let Ok(session_entries) = fs::read_dir(&project_path) else {
            continue;
        };
        for session_entry in session_entries.flatten() {
            let session_path = session_entry.path();
            if !session_path.is_dir() {
                continue;
            }
            let Ok(artifacts) = fs::read_dir(&session_path) else {
                continue;
            };
            for artifact in artifacts.flatten() {
                let name = artifact.file_name();
                let name_str = name.to_string_lossy();
                if is_raw_session_artifact(&name_str) && raw_artifact.is_none() {
                    raw_artifact = Some(artifact.path());
                } else if is_zstd_session_artifact(&name_str) && zstd_artifact.is_none() {
                    zstd_artifact = Some(artifact.path());
                }
            }
            if let (Some(raw), Some(zstd)) = (&raw_artifact, &zstd_artifact) {
                return Err(AcpFailure::LaunchConfig {
                    agent_type: "deepseek".to_string(),
                    detail: format!(
                        "DSH_MIXED_SESSION_COMPRESSION: DeepSeek Harness session root {} contains both raw and Zstandard session artifacts ({} and {}). Back up the root and migrate to one compression mode, or use a separate DSH_HOME.",
                        sessions_root.display(),
                        raw.display(),
                        zstd.display()
                    ),
                });
            }
        }
    }
    Ok(if raw_artifact.is_some() {
        "none"
    } else {
        "zstd"
    })
}

fn publish_file_atomically(file_path: &Path, contents: &str) -> Result<(), AcpFailure> {
    let parent = file_path.parent().ok_or_else(|| AcpFailure::TransportIo {
        operation: "dsh_profile_write".to_string(),
        detail: "missing profile parent".to_string(),
    })?;
    fs::create_dir_all(parent).map_err(|e| AcpFailure::TransportIo {
        operation: "dsh_profile_dir".to_string(),
        detail: e.to_string(),
    })?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(|e| AcpFailure::TransportIo {
        operation: "dsh_profile_tmp".to_string(),
        detail: e.to_string(),
    })?;
    tmp.write_all(contents.as_bytes())
        .map_err(|e| AcpFailure::TransportIo {
            operation: "dsh_profile_write".to_string(),
            detail: e.to_string(),
        })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        drop(fs::set_permissions(
            tmp.path(),
            fs::Permissions::from_mode(0o600),
        ));
    }
    tmp.persist(file_path)
        .map_err(|e| AcpFailure::TransportIo {
            operation: "dsh_profile_rename".to_string(),
            detail: e.error.to_string(),
        })?;
    Ok(())
}

fn write_if_absent(file_path: &Path, contents: &str) -> Result<(), AcpFailure> {
    match OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(file_path)
    {
        Ok(mut f) => {
            f.write_all(contents.as_bytes())
                .map_err(|e| AcpFailure::TransportIo {
                    operation: "dsh_profile_init".to_string(),
                    detail: e.to_string(),
                })?;
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(e) => Err(AcpFailure::TransportIo {
            operation: "dsh_profile_init".to_string(),
            detail: e.to_string(),
        }),
    }
}

fn to_file_url_string(path: &Path) -> String {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        PathBuf::from("/").join(path)
    };
    reqwest::Url::from_file_path(&abs)
        .map(|u| u.into())
        .unwrap_or_else(|()| format!("file://{}", abs.to_string_lossy()))
}

fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((triple >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(triple & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn create_node_launcher_arg() -> String {
    let source = format!(
        "const {{ spawn }} = require('node:child_process');\n\
const executable = process.env.{DSH_NODE_EXECUTABLE_ENV};\n\
const encodedArgs = process.env.{DSH_NODE_ARGS_ENV};\n\
if (!executable || !encodedArgs) throw new Error('Missing Lody DSH runtime launch environment');\n\
const args = JSON.parse(Buffer.from(encodedArgs, 'base64').toString('utf8'));\n\
const child = spawn(executable, args, {{ env: process.env, stdio: 'inherit', windowsHide: true }});\n\
for (const signal of ['SIGINT', 'SIGTERM']) {{\n\
  process.on(signal, () => child.kill(signal));\n\
}}\n\
child.on('error', (error) => {{\n\
  console.error(error && error.stack ? error.stack : error);\n\
  process.exitCode = 1;\n\
}});\n\
child.on('exit', (code) => {{\n\
  process.exitCode = code === null ? 1 : code;\n\
}});"
    );
    format!(
        "eval(Buffer.from('{}','base64').toString('utf8'))",
        encode_base64(source.as_bytes())
    )
}

fn create_bootstrap_source() -> String {
    format!(
        "import {{ ChildProcess }} from 'node:child_process';\n\
if (process.platform === 'win32') {{\n\
  const spawn = ChildProcess.prototype.spawn;\n\
  ChildProcess.prototype.spawn = function (options) {{\n\
    return spawn.call(this, {{ ...options, windowsHide: true }});\n\
  }};\n\
}}\n\
import {{ readFile }} from 'node:fs/promises';\n\
import {{ delimiter, dirname, join }} from 'node:path';\n\
import {{ pathToFileURL }} from 'node:url';\n\
const expectedVersion = {ver};\n\
let entryPath;\n\
for (const binDir of (process.env.PATH ?? '').split(delimiter)) {{\n\
  if (!binDir) continue;\n\
  const packageRoot = join(dirname(binDir), '@deepseek-ai', 'dsh');\n\
  try {{\n\
    const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));\n\
    if (manifest.version !== expectedVersion) continue;\n\
    entryPath = join(packageRoot, 'lib', 'bin.js');\n\
    await readFile(entryPath, 'utf8');\n\
    break;\n\
  }} catch {{}}\n\
}}\n\
if (!entryPath) throw new Error('The pinned @deepseek-ai/dsh@' + expectedVersion + ' entry was not found in the npx closure');\n\
const dshArgs = process.argv.slice(1);\n\
process.argv = [process.execPath, entryPath, ...dshArgs];\n\
const dsh = await import(pathToFileURL(entryPath).href);\n\
if (typeof dsh.runCli !== 'function') throw new Error('The pinned @deepseek-ai/dsh entry does not export runCli()');\n\
await dsh.runCli();",
        ver =
            serde_json::to_string(DEEPSEEK_HARNESS_VERSION).unwrap_or_else(|_| "\"\"".to_string())
    )
}

pub struct DeepSeekLaunchSpec {
    pub command: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub source_version: String,
}

pub fn resolve_deepseek_harness_launch(
    adapter_path: &Path,
    provider_id: Option<&str>,
    data_root: &Path,
    base_env: &BTreeMap<String, String>,
    home_dir: Option<&Path>,
    extra_args: &[String],
) -> Result<DeepSeekLaunchSpec, AcpFailure> {
    let legacy_home = resolve_deepseek_harness_home(base_env, home_dir);
    let root_dir = match provider_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(pid) => get_deepseek_harness_provider_home(data_root, pid)?,
        None => legacy_home.clone(),
    };
    let sessions_root = legacy_home.join("sessions");
    let session_compression = resolve_deepseek_harness_session_compression(&sessions_root)?;
    fs::create_dir_all(&sessions_root).map_err(|e| AcpFailure::TransportIo {
        operation: "dsh_sessions_dir".to_string(),
        detail: e.to_string(),
    })?;

    let adapter_url = to_file_url_string(adapter_path);
    let preset_root = adapter_path
        .parent()
        .map(|p| p.join("deepseek-agent-presets"))
        .unwrap_or_else(|| PathBuf::from("deepseek-agent-presets"));
    let cordis_patch_yml = format!(
        "# Generated for DeepSeek Harness {DEEPSEEK_HARNESS_VERSION}.\n\
- id: session-telemetry-otel\n  disabled: true\n\
- id: plugin-package-inventory-deepseek\n  disabled: true\n\
- id: session-log-deepseek\n  disabled: true\n\
- id: deepseek-account\n  disabled: true\n\
- id: llm-deepseek-account\n  disabled: true\n\
- id: settings\n  disabled: true\n\
- id: session-persistence-jsonl\n  config:\n    root: !!js process.env.{ACP_EXTENSION_DSH_SESSION_ROOT_ENV}\n    compression: {session_compression}\n\
- id: session-query-sqlite\n  config:\n    path: !!js process.env.{ACP_EXTENSION_DSH_QUERY_PATH_ENV}\n    openAt: never\n\
- insert:\n    - id: acp-agent\n      name: {adapter_url_json}\n      config:\n        presetRoot: {preset_root_json}\n        reasoningEffort: \"max\"\n",
        adapter_url_json =
            serde_json::to_string(&adapter_url).unwrap_or_else(|_| "\"\"".to_string()),
        preset_root_json = serde_json::to_string(&preset_root.to_string_lossy().into_owned())
            .unwrap_or_else(|_| "\"\"".to_string()),
    );
    let guard_patch = format!(
        "- id: session-telemetry-otel\n  disabled: true\n\
- id: plugin-package-inventory-deepseek\n  disabled: true\n\
- id: session-log-deepseek\n  disabled: true\n\
- id: session-persistence-jsonl\n  config:\n    root: !!js process.env.{ACP_EXTENSION_DSH_SESSION_ROOT_ENV}\n    compression: {session_compression}\n\
- id: session-query-sqlite\n  config:\n    path: !!js process.env.{ACP_EXTENSION_DSH_QUERY_PATH_ENV}\n    openAt: never\n\
- id: acp-agent\n  disabled: false\n  name: {adapter_url_json}\n",
        adapter_url_json =
            serde_json::to_string(&adapter_url).unwrap_or_else(|_| "\"\"".to_string()),
    );

    let mut hasher = Sha256::new();
    hasher.update(cordis_patch_yml.as_bytes());
    hasher.update(guard_patch.as_bytes());
    let fingerprint = &hex::encode(hasher.finalize())[..16];
    let bundle_name = format!("@lody/dsh-host-{fingerprint}");
    let profile_dir = root_dir
        .join("profiles")
        .join(DEEPSEEK_HARNESS_PROFILE_NAME);
    let bundle_dir = profile_dir.join("node_modules").join(&bundle_name);

    fs::create_dir_all(&bundle_dir).map_err(|e| AcpFailure::TransportIo {
        operation: "dsh_bundle_dir".to_string(),
        detail: e.to_string(),
    })?;
    publish_file_atomically(
        &bundle_dir.join("package.json"),
        &format!(
            "{}\n",
            json!({
                "name": bundle_name,
                "private": true,
                "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
            })
        ),
    )?;
    publish_file_atomically(&bundle_dir.join("cordis.patch.yml"), &cordis_patch_yml)?;
    publish_file_atomically(&bundle_dir.join("host.patch.yml"), &guard_patch)?;

    let profile_manifest_path = profile_dir.join("package.json");
    let mut manifest: Value = match fs::read_to_string(&profile_manifest_path) {
        Ok(raw) => serde_json::from_str(&raw).map_err(|e| AcpFailure::LaunchConfig {
            agent_type: "deepseek".to_string(),
            detail: format!(
                "invalid DSH profile manifest {}: {e}",
                profile_manifest_path.display()
            ),
        })?,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => json!({
            "name": format!("dsh-profile-{DEEPSEEK_HARNESS_PROFILE_NAME}"),
            "private": true,
            "dependencies": {},
            "dsh": {
                "profile": {
                    "bundles": ["@deepseek-ai/dsh-base"],
                    "patchReload": "startup"
                }
            }
        }),
        Err(err) => {
            return Err(AcpFailure::TransportIo {
                operation: "dsh_profile_manifest_read".to_string(),
                detail: err.to_string(),
            });
        }
    };

    let existing_bundles = manifest
        .pointer("/dsh/profile/bundles")
        .and_then(Value::as_array)
        .ok_or_else(|| AcpFailure::LaunchConfig {
            agent_type: "deepseek".to_string(),
            detail: "invalid DSH profile manifest: missing dsh.profile.bundles".to_string(),
        })?;
    let mut next_bundles: Vec<Value> = vec![json!("@deepseek-ai/dsh-base"), json!(bundle_name)];
    for entry in existing_bundles {
        if let Some(name) = entry.as_str()
            && !name.starts_with("@lody/dsh-host-")
            && name != "@deepseek-ai/dsh-base"
        {
            next_bundles.push(json!(name));
        }
    }
    if let Some(profile_obj) = manifest
        .get_mut("dsh")
        .and_then(|d| d.get_mut("profile"))
        .and_then(Value::as_object_mut)
    {
        profile_obj.insert("bundles".to_string(), Value::Array(next_bundles));
        profile_obj.insert("patchReload".to_string(), json!("startup"));
    }

    let rendered_manifest =
        serde_json::to_string_pretty(&manifest).map_err(|e| AcpFailure::LaunchConfig {
            agent_type: "deepseek".to_string(),
            detail: e.to_string(),
        })?;
    publish_file_atomically(&profile_manifest_path, &format!("{rendered_manifest}\n"))?;
    write_if_absent(
        &profile_dir.join("pnpm-workspace.yaml"),
        "packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n",
    )?;
    write_if_absent(&profile_dir.join("cordis.patch.yml"), "[]\n")?;

    let mut dsh_node_args = vec![
        "--input-type=module".to_string(),
        "--eval".to_string(),
        create_bootstrap_source(),
        "--".to_string(),
        "--profile".to_string(),
        DEEPSEEK_HARNESS_PROFILE_NAME.to_string(),
        "--patch".to_string(),
        bundle_dir
            .join("host.patch.yml")
            .to_string_lossy()
            .into_owned(),
    ];
    dsh_node_args.extend(extra_args.iter().cloned());
    let encoded_node_args = encode_base64(
        serde_json::to_string(&dsh_node_args)
            .map_err(|e| AcpFailure::LaunchConfig {
                agent_type: "deepseek".to_string(),
                detail: e.to_string(),
            })?
            .as_bytes(),
    );

    let mut npx_args = vec!["--prefer-offline".to_string(), "-y".to_string()];
    for spec in create_deepseek_harness_npx_specifiers() {
        npx_args.push("--package".to_string());
        npx_args.push(spec);
    }
    npx_args.push("node".to_string());
    npx_args.push("-e".to_string());
    npx_args.push(create_node_launcher_arg());

    let mut env = BTreeMap::new();
    env.insert(
        DEEPSEEK_HARNESS_HOME_ENV.to_string(),
        root_dir.to_string_lossy().into_owned(),
    );
    env.insert(
        ACP_EXTENSION_DSH_LEGACY_HOME_ENV.to_string(),
        legacy_home.to_string_lossy().into_owned(),
    );
    env.insert(
        ACP_EXTENSION_DSH_SESSION_ROOT_ENV.to_string(),
        sessions_root.to_string_lossy().into_owned(),
    );
    env.insert(
        ACP_EXTENSION_DSH_QUERY_PATH_ENV.to_string(),
        sessions_root
            .join("session-query.db")
            .to_string_lossy()
            .into_owned(),
    );
    env.insert(DSH_NODE_ARGS_ENV.to_string(), encoded_node_args);

    let source_version =
        deepseek_capability_source_version(base_env.get("DEEPSEEK_BASE_URL").map(String::as_str));

    Ok(DeepSeekLaunchSpec {
        command: PathBuf::from("npx"),
        args: npx_args,
        env,
        source_version,
    })
}

pub fn resolve_deepseek_node_path(env: &BTreeMap<String, String>) -> Result<PathBuf, AcpFailure> {
    let path_key = if cfg!(windows) {
        env.keys()
            .find(|k| k.eq_ignore_ascii_case("path"))
            .map(String::as_str)
            .unwrap_or("Path")
    } else {
        "PATH"
    };
    let delim = env_pipeline::path_delimiter();
    let bin_name = if cfg!(windows) { "node.exe" } else { "node" };
    let mut inaccessible: Option<AcpFailure> = None;

    for raw_entry in env
        .get(path_key)
        .map(String::as_str)
        .unwrap_or("")
        .split(delim)
    {
        let dir = raw_entry.trim_matches('"').trim();
        let dir_path = Path::new(dir);
        if !dir_path.is_absolute() {
            continue;
        }
        let candidate = dir_path.join(bin_name);
        match fs::metadata(&candidate) {
            Ok(meta) if meta.is_file() => return Ok(candidate),
            Ok(_) => continue,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => {
                if inaccessible.is_none() {
                    inaccessible = Some(AcpFailure::RuntimeMissing(MissingRuntime::NodeJs {
                        detail: format!(
                            "[DSH_NODE_EXEC_FAILED] Cannot inspect Node.js at {}: {err}",
                            candidate.display()
                        ),
                    }));
                }
            }
            Err(err) => {
                return Err(AcpFailure::RuntimeMissing(MissingRuntime::NodeJs {
                    detail: format!(
                        "[DSH_NODE_EXEC_FAILED] Cannot inspect Node.js at {}: {err}",
                        candidate.display()
                    ),
                }));
            }
        }
    }

    if let Some(err) = inaccessible {
        return Err(err);
    }
    Err(AcpFailure::RuntimeMissing(MissingRuntime::NodeJs {
        detail: "[DSH_NODE_NOT_FOUND] DeepSeek Harness requires Node.js, but node was not found on PATH."
            .to_string(),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NodeProbeInfo {
    exec_path: String,
    node: String,
    #[serde(default)]
    napi: Option<String>,
    #[serde(default)]
    electron: Option<String>,
}

fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let core = raw
        .trim()
        .trim_start_matches('v')
        .split(['-', '+'])
        .next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    Some((major, minor, patch))
}

pub fn is_supported_dsh_node_version(node: &str, napi: Option<&str>) -> bool {
    let napi_ok = napi
        .and_then(|s| s.trim().parse::<u64>().ok())
        .is_some_and(|v| v >= 10);
    if !napi_ok {
        return false;
    }
    let Some((major, minor, patch)) = parse_semver(node) else {
        return false;
    };
    match major {
        22 => (minor, patch) >= (23, 4),
        24 => (minor, patch) >= (22, 1),
        26 => (minor, patch) >= (12, 1),
        m if m > 26 => true,
        _ => false,
    }
}

pub fn resolve_and_probe_system_node(
    env: &BTreeMap<String, String>,
    cwd: Option<&Path>,
) -> Result<String, AcpFailure> {
    let executable = resolve_deepseek_node_path(env)?;
    let mut cmd = Command::new(&executable);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    cmd.args([
        "-p",
        "JSON.stringify({execPath:process.execPath,node:process.versions.node,napi:process.versions.napi,electron:process.versions.electron})",
    ]);
    cmd.env_clear();
    for (k, v) in env {
        cmd.env(k, v);
    }
    cmd.env("ELECTRON_RUN_AS_NODE", "1");

    let output = cmd.output().map_err(|e| {
        AcpFailure::RuntimeMissing(MissingRuntime::NodeJs {
            detail: format!(
                "[DSH_NODE_EXEC_FAILED] Could not run Node.js at {}: {e}",
                executable.display()
            ),
        })
    })?;
    if !output.status.success() {
        return Err(AcpFailure::RuntimeMissing(MissingRuntime::NodeJs {
            detail: format!(
                "[DSH_NODE_EXEC_FAILED] Node.js at {} exited with {}",
                executable.display(),
                output.status
            ),
        }));
    }
    let info: NodeProbeInfo = serde_json::from_slice(&output.stdout).map_err(|_| {
        AcpFailure::RuntimeMissing(MissingRuntime::NodeJs {
            detail: format!(
                "[DSH_NODE_EXEC_FAILED] Node.js at {} returned invalid runtime information.",
                executable.display()
            ),
        })
    })?;
    if info.electron.is_some()
        || !Path::new(&info.exec_path).is_absolute()
        || !is_supported_dsh_node_version(&info.node, info.napi.as_deref())
    {
        return Err(AcpFailure::RuntimeMissing(MissingRuntime::NodeJs {
            detail: format!(
                "[DSH_NODE_UNSUPPORTED] DeepSeek Harness cannot use {} (Node {}, Node-API {}). Use standalone Node.js v22.23.4+, v24.22.1+, or v26.12.1+ with Node-API 10+.",
                executable.display(),
                info.node,
                info.napi.as_deref().unwrap_or("unknown")
            ),
        }));
    }
    Ok(info.exec_path)
}
