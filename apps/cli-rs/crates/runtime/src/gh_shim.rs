//! Managed GitHub `gh` shim, Git credential helper (`git-credential-lody.cjs`),
//! Git HTTP transport wrappers (`git`, `git-remote-https`, `git-remote-http`),
//! and private credential file helpers reusing the exact TS on-disk paths,
//! formats, permissions, and broker HTTP protocol.

use lody_env::GitHubShellEnv;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use uuid::Uuid;

pub const LODY_GIT_CRED_BROKER_URL_ENV: &str = "LODY_GIT_CRED_BROKER_URL";
pub const LODY_GIT_CRED_BROKER_TOKEN_ENV: &str = "LODY_GIT_CRED_BROKER_TOKEN";
pub const LODY_GIT_CRED_BROKER_STATE_FILE_ENV: &str = "LODY_GIT_CRED_BROKER_STATE_FILE";
pub const LODY_GIT_CRED_CONTEXT_TOKEN_ENV: &str = "LODY_GIT_CRED_CONTEXT_TOKEN";
pub const LODY_GIT_CRED_CONTEXT_FILE_ENV: &str = "LODY_GIT_CRED_CONTEXT_FILE";
pub const LODY_GITHUB_REPO_FULL_NAME_ENV: &str = "LODY_GITHUB_REPO_FULL_NAME";
pub const LODY_GIT_LOCAL_CONFIG_ENV: &str = "LODY_GIT_LOCAL_CONFIG";
pub const LODY_MANAGED_GH_TOKEN_SHA256_ENV: &str = "LODY_MANAGED_GH_TOKEN_SHA256";
pub const TRANSPORT_MARKER_NAME: &str = "lody-git-transport.json";
pub const GITHUB_CREDENTIAL_ENV_KEYS: [&str; 5] = [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    LODY_MANAGED_GH_TOKEN_SHA256_ENV,
];
pub const LODY_CREDENTIAL_ENV_KEYS: [&str; 4] = [
    "LODY_TOKEN",
    "LODY_CLI_TOKEN",
    "LODY_API_KEY",
    "LODY_CONFIG_DIR",
];

/// JS `encodeURIComponent` parity so both TS and Rust engines share identical
/// per-workspace broker state filenames (`broker-<encoded>.json`).
pub fn encode_uri_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        let unescaped = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if unescaped {
            out.push(byte as char);
        } else {
            out.push('%');
            out.push(
                char::from_digit(u32::from(byte >> 4), 16)
                    .unwrap_or('0')
                    .to_ascii_uppercase(),
            );
            out.push(
                char::from_digit(u32::from(byte & 0x0f), 16)
                    .unwrap_or('0')
                    .to_ascii_uppercase(),
            );
        }
    }
    out
}

pub fn broker_state_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join("broker.json")
}

pub fn broker_state_file_path_for_workspace(data_dir: &Path, workspace_id: &str) -> PathBuf {
    data_dir.join(format!(
        "broker-{}.json",
        encode_uri_component(workspace_id)
    ))
}

pub fn gh_shim_session_bin_root(data_dir: &Path) -> PathBuf {
    data_dir.join("gh-session-bin")
}

pub fn gh_shim_host_bin_dir(data_dir: &Path, state_file_path: &Path) -> PathBuf {
    let resolved = absolute_path(state_file_path);
    let digest = hex::encode(Sha256::digest(resolved.to_string_lossy().as_bytes()));
    gh_shim_session_bin_root(data_dir).join(&digest[..16])
}

pub fn pinned_context_file_path(state_file_path: &Path, context_token: &str) -> PathBuf {
    let mut name = state_file_path.as_os_str().to_os_string();
    name.push(".contexts");
    PathBuf::from(name).join(format!("{context_token}.json"))
}

pub fn credential_helper_path(data_dir: &Path, state_file_path: &Path) -> PathBuf {
    gh_shim_host_bin_dir(data_dir, state_file_path).join("git-credential-lody.cjs")
}

/// Fallback broker state path for non-owner sessions without an enrolled broker.
/// Never falls back to the shared ambient `broker.json`.
pub fn unavailable_broker_state_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join("shell-env").join("unavailable-broker.json")
}

fn absolute_path(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    }
}

pub fn to_single_quoted_shell_string(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn escape_for_js_single_quoted(value: &str) -> String {
    value.replace('\\', "\\\\").replace('\'', "\\'")
}

fn sha256_hex(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

/// Atomically writes a credential file with POSIX mode `0o600` (no symlink following).
pub fn write_private_credential_file(path: &Path, contents: &str) -> std::io::Result<()> {
    write_file_atomic(path, contents, 0o600)
}

pub fn write_file_atomic(path: &Path, contents: &str, mode: u32) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_name = format!(
        "{}.{}.tmp",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("cred"),
        Uuid::new_v4().simple()
    );
    let tmp_path = path.with_file_name(tmp_name);
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(mode);
    }
    let write_res = (|| -> std::io::Result<()> {
        let mut file = opts.open(&tmp_path)?;
        file.write_all(contents.as_bytes())?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp_path, path)
    })();
    if write_res.is_err() {
        drop(fs::remove_file(&tmp_path));
    }
    write_res
}

/// Publishes a pinned lease context file exclusively (`O_CREAT | O_EXCL`, dir `0o700`, file `0o600`).
pub fn write_exclusive_context_file(path: &Path, contents: &str) -> std::io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("context file missing parent dir"))?;
    fs::create_dir_all(parent)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(parent, fs::Permissions::from_mode(0o700))?;
    }
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let res = (|| -> std::io::Result<()> {
        let mut file = opts.open(path)?;
        file.write_all(contents.as_bytes())?;
        file.sync_all()
    })();
    if res.is_err() {
        drop(fs::remove_file(path));
    }
    res
}

fn write_if_changed(path: &Path, content: &str, mode: u32) -> std::io::Result<()> {
    if let Ok(existing) = fs::read_to_string(path)
        && existing.replace("\r\n", "\n") == content.replace("\r\n", "\n")
    {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    // Remove stale symlink before replacing wrapper script.
    if let Ok(meta) = fs::symlink_metadata(path)
        && meta.file_type().is_symlink()
    {
        fs::remove_file(path)?;
    }
    write_file_atomic(path, content, mode)
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub fn resolve_executable_in_path(
    name: &str,
    path_env: Option<&str>,
    data_dir: &Path,
    excluded_dir: Option<&Path>,
) -> Option<PathBuf> {
    let raw_path = path_env?;
    let managed_root = canonical_or_abs(&gh_shim_session_bin_root(data_dir));
    let legacy_bin = canonical_or_abs(&data_dir.join("bin"));
    let excluded = excluded_dir.map(canonical_or_abs);
    let delim = if cfg!(windows) { ';' } else { ':' };
    let candidates: &[&str] = if cfg!(windows) {
        &["exe", "cmd", "bat", "com", ""]
    } else {
        &[""]
    };

    for dir in raw_path.split(delim).filter(|s| !s.is_empty()) {
        let dir_path = Path::new(dir);
        let cmp = canonical_or_abs(dir_path);
        if excluded.as_deref() == Some(cmp.as_path())
            || cmp.parent() == Some(managed_root.as_path())
            || cmp == legacy_bin
        {
            continue;
        }
        for ext in candidates {
            let filename = if ext.is_empty() {
                name.to_string()
            } else {
                format!("{name}.{ext}")
            };
            let full = dir_path.join(filename);
            if is_executable_file(&full) {
                return Some(full);
            }
        }
    }
    None
}

fn canonical_or_abs(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| absolute_path(path))
}

fn node_script_header(node_exe: &Path) -> String {
    let quoted_node = to_single_quoted_shell_string(&node_exe.to_string_lossy());
    format!(
        "#!/bin/sh\n':' //; exec {quoted_node} \"$0\" \"$@\"\n'use strict';\nfor (const key of Object.keys(process.env)) {{\n  if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') delete process.env[key];\n}}\n"
    )
}

const SHARED_CREDENTIAL_RUNTIME_JS: &str = r#"
const credentialError = (code, details = {}) => Object.assign(new Error(code), { code, ...details });
const errorCode = error => {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'timeout';
  const code = [error?.code, error?.cause?.code].find(value => typeof value === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(value));
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : 'unexpected_error';
};
const githubDebugEnabled = () => typeof process !== 'undefined' && process.env?.LODY_GITHUB_DEBUG === '1';
const BENIGN_ACQUIRE_CODES = new Set(['personal_auth_missing', 'credential_missing']);
const diagnostic = (source, stage, error) => {
  const detail = { source, stage, code: errorCode(error) };
  if (Number.isInteger(error?.status)) detail.status = error.status;
  if (typeof error?.requestId === 'string' && /^[a-f0-9-]{1,64}$/.test(error.requestId)) detail.requestId = error.requestId;
  if (githubDebugEnabled() || !(stage === 'acquire' && BENIGN_ACQUIRE_CODES.has(detail.code))) {
    console.error('[Lody GitHub] ' + JSON.stringify(detail));
  }
  return detail;
};
const readCredentialContext = (fs, statePath, env) => {
  const file = env.LODY_GIT_CRED_CONTEXT_FILE || (env.LODY_GIT_CRED_CONTEXT_TOKEN && statePath + '.contexts/' + env.LODY_GIT_CRED_CONTEXT_TOKEN + '.json');
  if (!file) throw credentialError('context_missing');
  let context;
  try { context = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (cause) { throw credentialError('context_unreadable', { cause }); }
  if (context?.version !== 1 || typeof context.contextToken !== 'string' || !context.contextToken || typeof context.allowLocalAuth !== 'boolean') throw credentialError('context_invalid');
  return context;
};
const readCredentialPolicy = () => {
  const context = getContext();
  return { allowLocalAuth: context.allowLocalAuth, personalEnabled: true };
};
const readManagedCandidate = async (repoFullName, source) => {
  const response = await requestBroker('/github-token', {
    repoFullName, source, contextToken: getContext().contextToken,
  }, 20000);
  if (!response) throw credentialError('broker_unavailable');
  let body;
  try { body = await response.json(); }
  catch (cause) { throw credentialError(errorCode(cause) === 'timeout' ? 'timeout' : 'invalid_response', { cause, status: response.status }); }
  if (!response.ok) throw credentialError(typeof body.error === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(body.error) ? body.error : 'broker_http_error', { status: response.status, requestId: body.requestId });
  if (body.available === false) throw credentialError(typeof body.reason === 'string' && /^[a-z_]{1,64}$/.test(body.reason) ? body.reason : 'credential_unavailable');
  if (typeof body.token !== 'string' || !body.token || /[\r\n]/.test(body.token) || body.tokenSource !== source) throw credentialError('invalid_credential_response');
  return { token: body.token };
};
async function* githubCredentials(repo, policy, localCandidate, anonymous = false) {
  const failures = [];
  const native = getContext().nativeRepositories?.some(name => name.toLowerCase() === repo.toLowerCase());
  for (const source of native ? ['local'] : ['personal', 'local', 'app', ...(anonymous ? ['anonymous'] : [])]) {
    if (source === 'personal' && policy.personalEnabled === false) continue;
    if (source === 'local' && !native && !policy.allowLocalAuth) continue;
    try {
      const candidate = source === 'anonymous' ? { token: null } : source === 'local' ? await localCandidate() : await readManagedCandidate(repo, source);
      if (!candidate) throw credentialError('credential_missing');
      yield { ...candidate, source };
    } catch (error) {
      failures.push(diagnostic(source, 'acquire', error));
    }
  }
  throw credentialError('credentials_exhausted', { failures });
}
const selectGitHubCredential = async (repo, policy, localCandidate, requireWrite, anonymousCandidate, verify = async () => true) => {
  const failures = [];
  try {
    for await (const candidate of githubCredentials(repo, policy, localCandidate, !requireWrite && !!anonymousCandidate)) {
      try {
        if (candidate.source === 'anonymous' && !await anonymousCandidate()) throw credentialError('anonymous_unavailable');
        if (!await verify(candidate)) throw credentialError('access_denied');
        return candidate;
      } catch (error) { failures.push(diagnostic(candidate.source, 'access', error)); }
    }
  } catch (error) {
    if (error.code === 'credentials_exhausted') error.failures.push(...failures);
    throw error;
  }
};
"#;

fn build_credential_helper_source() -> String {
    format!(
        r#"'use strict';
for (const key of Object.keys(process.env)) {{
  if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') delete process.env[key];
}}
const fs = require('fs');
const {{ spawnSync }} = require('child_process');
let context;
const getContext = () => context ??= readCredentialContext(fs, process.env.LODY_GIT_CRED_BROKER_STATE_FILE, process.env);
const requestBroker = async (endpoint, body, timeoutMs) => {{
  const file = process.env.LODY_GIT_CRED_BROKER_STATE_FILE;
  if (!file) throw credentialError('broker_state_missing');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!config.url || !config.token) throw credentialError('broker_state_invalid');
  return fetch(config.url + endpoint, {{
    method: 'POST',
    headers: {{ Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' }},
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  }});
}};
{SHARED_CREDENTIAL_RUNTIME_JS}
const localCredential = async (request) => {{
  const env = {{ ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LODY_GIT_LOCAL_DELEGATE: '1' }};
  for (const key of Object.keys(env)) {{
    if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/.test(key)) delete env[key];
  }}
  Object.assign(env, JSON.parse(process.env.LODY_GIT_LOCAL_CONFIG || '{{}}'));
  const input = Object.entries(request).map(([key, value]) => key + '=' + value).join('\n') + '\n\n';
  const result = spawnSync('git', ['credential', 'fill'], {{
    input, env, encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024,
    stdio: ['pipe', 'pipe', 'ignore'],
  }});
  if (result.error) throw result.error;
  if (result.status !== 0) return null;
  const fields = Object.fromEntries(result.stdout.trim().split('\n').filter(Boolean).map(line => {{
    const i = line.indexOf('='); return [line.slice(0, i), line.slice(i + 1)];
  }}));
  if (!fields.username || !fields.password) return null;
  return {{ token: fields.password, username: fields.username }};
}};
const main = async () => {{
  const action = process.argv[2] || 'get';
  if (process.env.LODY_GIT_LOCAL_DELEGATE === '1') return;
  if (!['get', 'erase', 'reject'].includes(action)) return;
  const input = fs.readFileSync(0, 'utf8');
  const request = {{}};
  for (const line of input.split(/\r?\n/)) {{
    if (!line) break;
    const index = line.indexOf('=');
    if (index > 0) request[line.slice(0, index)] = line.slice(index + 1);
  }}
  if (request.protocol !== 'https' || !['github.com', 'github.com:443', 'www.github.com'].includes(request.host)) return;
  const repo = String(request.path || '').replace(/^\/+|\/+$/g, '').split('/').slice(0, 2).join('/').replace(/\.git$/i, '');
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) return;
  if (action !== 'get') {{
    await requestBroker('/git-credential/reject', {{
      repoFullName: repo, contextToken: getContext().contextToken, invalidatedToken: request.password,
    }}, 2000);
    return;
  }}
  const policy = readCredentialPolicy();
  const credential = await selectGitHubCredential(repo, policy, () => localCredential(request), process.env.LODY_GIT_OPERATION === 'write');
  if (!credential.token || /[\r\n]/.test(credential.token)) throw new Error('Invalid GitHub credential.');
  process.stdout.write('username=' + (credential.username || 'x-access-token') + '\npassword=' + credential.token + '\n\n');
}};
main().catch(error => {{
  diagnostic('git-helper', 'failed', error);
  process.stdout.write('quit=true\n\n');
  process.exitCode = 1;
}});
"#
    )
}

fn build_gh_shim_source(node_exe: &Path, real_gh: Option<&Path>, state_path: &Path) -> String {
    let header = node_script_header(node_exe);
    let real_gh_str = real_gh
        .map(|p| escape_for_js_single_quoted(&p.to_string_lossy()))
        .unwrap_or_default();
    let state_path_str = escape_for_js_single_quoted(&state_path.to_string_lossy());
    format!(
        r#"{header}const {{ spawn }} = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const REAL_GH_PATH = '{real_gh_str}';
const BROKER_STATE_PATH = '{state_path_str}';
const MANAGED_TOKEN_MARKER_ENV = '{LODY_MANAGED_GH_TOKEN_SHA256_ENV}';
const GITHUB_CREDENTIAL_ENV_KEYS = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', MANAGED_TOKEN_MARKER_ENV];
{SHARED_CREDENTIAL_RUNTIME_JS}
const getBrokerConfig = () => {{
  const state = JSON.parse(fs.readFileSync(BROKER_STATE_PATH, 'utf8'));
  if (typeof state?.url !== 'string' || typeof state?.token !== 'string') throw credentialError('broker_state_invalid');
  return state;
}};
let capturedContext;
const getContext = () => capturedContext ??= readCredentialContext(fs, BROKER_STATE_PATH, process.env);
const requestBroker = async (endpoint, body, timeoutMs) => {{
  const config = getBrokerConfig();
  return await fetch(config.url + endpoint, {{
    method: 'POST', redirect: 'error',
    headers: {{ 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.token }},
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  }});
}};
const fingerprintToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const clearManagedTokenEnv = (env) => {{
  const marker = env[MANAGED_TOKEN_MARKER_ENV];
  if (!marker) return;
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN']) {{
    if (env[key] && fingerprintToken(env[key]) === String(marker)) {{
      delete env[key];
      delete env[MANAGED_TOKEN_MARKER_ENV];
    }}
  }}
}};
const injectGhToken = (env, token) => {{
  if (!token) return;
  env.GH_TOKEN = token;
  env.GITHUB_TOKEN = token;
  env[MANAGED_TOKEN_MARKER_ENV] = fingerprintToken(token);
}};
const isolatedGhEnv = (env, token) => {{
  const isolated = {{ ...env }};
  for (const key of Object.keys(isolated)) if (GITHUB_CREDENTIAL_ENV_KEYS.includes(key.toUpperCase())) delete isolated[key];
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-gh-auth-'));
  process.on('exit', () => {{ try {{ fs.rmSync(directory, {{ recursive: true, force: true }}); }} catch {{}} }});
  isolated.GH_CONFIG_DIR = directory;
  isolated.XDG_DATA_HOME = directory;
  isolated.XDG_STATE_HOME = directory;
  isolated.XDG_CACHE_HOME = directory;
  isolated.GH_NO_UPDATE_NOTIFIER = '1';
  isolated.GH_NO_EXTENSION_UPDATE_NOTIFIER = '1';
  isolated.GH_PROMPT_DISABLED = '1';
  injectGhToken(isolated, token);
  return isolated;
}};
const runGhCommand = (command, args, options) => new Promise((resolve) => {{
  const child = spawn(command, args, {{ windowsHide: true, ...options }});
  let stdout = '';
  let stderr = '';
  if (child.stdout) child.stdout.on('data', c => {{ stdout += String(c); }});
  if (child.stderr) child.stderr.on('data', c => {{ stderr += String(c).slice(0, 20000 - stderr.length); }});
  child.on('error', error => resolve({{ status: null, error, stdout, stderr }}));
  child.on('close', code => resolve({{ status: code == null ? null : code, stdout, stderr }}));
}});
const parseRepo = (raw, defaultHost = 'github.com') => {{
  const value = String(raw || '').trim();
  if (!value) return null;
  let host = defaultHost;
  let repo = value;
  if (/^https?:\/\//i.test(value) || value.startsWith('ssh://')) {{
    try {{ const url = new URL(value); host = url.hostname; repo = url.pathname.slice(1); }} catch {{ return null; }}
  }} else if (value.startsWith('git@')) {{
    const m = value.match(/^git@([^:]+):(.+)$/);
    if (!m) return null;
    host = m[1]; repo = m[2];
  }} else if (value.split('/').length === 3) {{
    const parts = value.split('/'); host = parts.shift(); repo = parts.join('/');
  }}
  repo = repo.replace(/\.git$/, '').replace(/\/$/, '');
  return /^[\w.-]+\/[\w.-]+$/.test(repo) ? {{ host: host.toLowerCase(), repo }} : null;
}};
const readTarget = async (args) => {{
  const host = String(process.env.GH_HOST || 'github.com').toLowerCase();
  for (let i = 0; i < args.length; i++) {{
    const a = args[i];
    if ((a === '-R' || a === '--repo') && args[i + 1]) return parseRepo(args[i + 1], host) || {{ host, repo: null }};
    if (a.startsWith('--repo=')) return parseRepo(a.slice(7), host) || {{ host, repo: null }};
    if (a.startsWith('-R') && a.length > 2) return parseRepo(a.slice(2), host) || {{ host, repo: null }};
  }}
  if (args[0] === 'api' && args[1]) {{
    const m = String(args[1]).match(/^\/?repos\/([^/]+\/[^/?#]+)/);
    if (m) return {{ host, repo: m[1] }};
  }}
  if (process.env.GH_REPO) return parseRepo(process.env.GH_REPO, host) || {{ host, repo: null }};
  const remote = await runGhCommand('git', ['remote', 'get-url', 'origin'], {{ stdio: ['ignore', 'pipe', 'ignore'] }});
  if (remote.status === 0 && remote.stdout.trim()) return parseRepo(remote.stdout.trim(), host) || {{ host, repo: null }};
  return parseRepo(process.env.LODY_GITHUB_REPO_FULL_NAME || process.env.GITHUB_REPOSITORY, host) || {{ host, repo: null }};
}};
const createdPullRequestUrl = (stdout) => {{
  const matches = String(stdout || '').match(/https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/[0-9]+/g);
  return matches ? matches[matches.length - 1] : null;
}};
const reportCreatedPullRequest = async (url) => {{
  try {{
    const response = await requestBroker('/pull-request/report', {{ contextToken: getContext().contextToken, url }}, 2000);
    const body = await response.json();
    if (response.ok && body?.linked === true) console.error('[Lody] Linked ' + url + ' to this Session.');
  }} catch {{}}
}};
const isHelpOrVersion = (args) =>
  !args.length ||
  (args.length === 1 && (args[0] === '--version' || args[0] === 'version' || args[0] === '-h' || args[0] === '--help')) ||
  args[0] === 'help';
const main = async () => {{
  if (!REAL_GH_PATH) throw credentialError('gh_not_found');
  const args = process.argv.slice(2);
  const env = {{ ...process.env }};
  clearManagedTokenEnv(env);
  if (isHelpOrVersion(args)) {{
    const res = await runGhCommand(REAL_GH_PATH, args, {{ env: isolatedGhEnv(env), stdio: 'inherit' }});
    process.exitCode = res.status ?? 1;
    return;
  }}
  const policy = readCredentialPolicy();
  const authMode = String(env.LODY_GITHUB_AUTH || '').trim().toLowerCase();
  if (authMode === 'local' || args[0] === 'auth') {{
    if (!policy.allowLocalAuth) throw credentialError('machine_identity_not_allowed');
    const res = await runGhCommand(REAL_GH_PATH, args, {{ env, stdio: 'inherit' }});
    process.exitCode = res.status ?? 1;
    return;
  }}
  const target = await readTarget(args);
  if (target.host !== 'github.com' || !target.repo) {{
    if (policy.allowLocalAuth) {{
      const res = await runGhCommand(REAL_GH_PATH, args, {{ env, stdio: 'inherit' }});
      process.exitCode = res.status ?? 1;
      return;
    }}
    throw credentialError('repository_required');
  }}
  const explicitUserToken = policy.allowLocalAuth ? (env.GH_TOKEN || env.GITHUB_TOKEN) : '';
  if (explicitUserToken) {{
    const res = await runGhCommand(REAL_GH_PATH, args, {{ env: {{ ...env, GH_HOST: 'github.com' }}, stdio: 'inherit' }});
    process.exitCode = res.status ?? 1;
    return;
  }}
  const local = async () => {{
    const result = await runGhCommand(REAL_GH_PATH, ['auth', 'token', '--hostname', target.host], {{ env, stdio: ['ignore', 'pipe', 'pipe'] }});
    if (result.status !== 0) throw credentialError('local_auth_missing');
    return result.stdout.trim() ? {{ token: result.stdout.trim() }} : null;
  }};
  const isPrCreate = args[0] === 'pr' && args[1] === 'create';
  const isSafeRead = (args[0] === 'pr' || args[0] === 'issue' || args[0] === 'repo') && ['view', 'list', 'status', 'checks', 'diff'].includes(args[1]);
  let lastCode = 1;
  for await (const candidate of githubCredentials(target.repo, policy, local)) {{
    const attemptEnv = candidate.source === 'local' ? {{ ...env, GH_HOST: 'github.com' }} : isolatedGhEnv(env, candidate.token);
    injectGhToken(attemptEnv, candidate.token);
    attemptEnv.GH_HOST = 'github.com';
    const result = await new Promise(resolve => {{
      const child = spawn(REAL_GH_PATH, args, {{ env: attemptEnv, stdio: ['inherit', 'pipe', 'pipe'], windowsHide: true }});
      let output = false; let stdout = ''; let stderr = '';
      child.stdout.on('data', chunk => {{ output = true; process.stdout.write(chunk); if (isPrCreate) stdout += String(chunk).slice(0, 20000); }});
      child.stderr.on('data', chunk => {{ process.stderr.write(chunk); stderr += String(chunk).slice(0, 20000); }});
      child.on('error', error => resolve({{ code: 1, output, stderr, stdout, error }}));
      child.on('close', code => resolve({{ code: code ?? 1, output, stderr, stdout }}));
    }});
    if (result.code === 0) {{
      const url = isPrCreate ? createdPullRequestUrl(result.stdout) : null;
      if (url) await reportCreatedPullRequest(url);
      return;
    }}
    lastCode = result.code;
    if (!result.output && isSafeRead && /HTTP (401|403|404)\b|Bad credentials|Resource not accessible/i.test(result.stderr)) {{
      continue;
    }}
    process.exitCode = lastCode;
    return;
  }}
  process.exitCode = lastCode;
}};
main().catch(error => {{ diagnostic('gh', 'failed', error); process.exitCode = 1; }});
"#
    )
}

fn build_git_remote_https_source(
    node_exe: &Path,
    native_git: &Path,
    exec_path: &Path,
    state_path: &Path,
) -> String {
    let header = node_script_header(node_exe);
    let real_git_json = serde_json::to_string(&native_git.to_string_lossy()).unwrap_or_default();
    let exec_path_json = serde_json::to_string(&exec_path.to_string_lossy()).unwrap_or_default();
    let state_path_json = serde_json::to_string(&state_path.to_string_lossy()).unwrap_or_default();
    format!(
        r#"{header}const fs = require('fs');
const {{ spawn, spawnSync }} = require('child_process');
const REAL_GIT = {real_git_json};
const EXEC_PATH = {exec_path_json};
const STATE_PATH = {state_path_json};
{SHARED_CREDENTIAL_RUNTIME_JS}
let context;
const getContext = () => context ??= readCredentialContext(fs, STATE_PATH, process.env);
const requestBroker = (endpoint, body, timeoutMs) => {{
  const state = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  return fetch(state.url + endpoint, {{ method: 'POST', redirect: 'error',
    headers: {{ Authorization: 'Bearer ' + state.token, 'Content-Type': 'application/json' }},
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) }});
}};
const quote = value => "'" + value.replace(/'/g, "'\\''") + "'";
const nativeEnv = () => {{
  const env = {{ ...process.env, GIT_EXEC_PATH: EXEC_PATH, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LODY_GIT_NATIVE: '1' }};
  for (const key of Object.keys(env)) if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(key)) delete env[key];
  Object.assign(env, JSON.parse(process.env.LODY_GIT_LOCAL_CONFIG || '{{}}'));
  return env;
}};
const authenticatedEnv = (url, token) => {{
  const env = nativeEnv();
  const options = ['credential.helper=', 'credential.' + url + '.helper=',
    'http.extraHeader=', 'http.' + url + '.extraHeader=',
    'http.' + url + '.extraHeader=' + (token ? 'Authorization: Basic ' + Buffer.from('x-access-token:' + token).toString('base64') : 'Authorization:'),
    'http.cookieFile=', 'http.' + url + '.cookieFile=', 'http.saveCookies=false',
    'http.followRedirects=false'];
  env.GIT_CONFIG_PARAMETERS = [env.GIT_CONFIG_PARAMETERS, ...options.map(quote)].filter(Boolean).join(' ');
  env.GIT_ASKPASS = ''; env.SSH_ASKPASS = '';
  return env;
}};
const delegate = (args, env) => {{
  const child = spawn(REAL_GIT, args, {{ env, stdio: 'inherit', windowsHide: true }});
  child.on('error', error => {{ diagnostic('transport', 'spawn', error); process.exitCode = 1; }});
  child.on('exit', (code, signal) => {{ if (signal) process.kill(process.pid, signal); else process.exitCode = code ?? 1; }});
}};
const main = async () => {{
  const target = String(process.argv[3] || '');
  let url;
  try {{ url = new URL(target); }} catch {{ throw credentialError('invalid_remote'); }}
  if (url.hostname !== 'github.com' && url.hostname !== 'www.github.com') {{
    delegate(['remote-' + url.protocol.slice(0, -1), ...process.argv.slice(2)], nativeEnv());
    return;
  }}
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw credentialError('unsupported_github_url');
  const repo = url.pathname.replace(/^\//, '').replace(/\/?$/, '').replace(/\.git$/, '');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw credentialError('invalid_repository');
  const httpsUrl = 'https://github.com/' + repo + '.git';
  const policy = readCredentialPolicy();
  const write = process.env.LODY_GIT_OPERATION !== 'read';
  const local = async () => {{
    const env = nativeEnv();
    const fill = spawnSync(REAL_GIT, ['credential', 'fill'], {{ env: {{ ...env, LODY_GIT_LOCAL_DELEGATE: '1' }}, input: 'protocol=https\nhost=github.com\npath=' + repo + '.git\n\n', encoding: 'utf8', timeout: 10000 }});
    const token = /^password=(.*)$/m.exec(fill.stdout || '')?.[1];
    if (token) return {{ token }};
    return null;
  }};
  const verify = async candidate => {{
    const env = authenticatedEnv(httpsUrl, candidate.token);
    const result = spawnSync(REAL_GIT, ['remote-https', 'lody-advertisement', httpsUrl], {{
      env, input: write ? 'list for-push\n\n' : 'list\n\n', encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024, stdio: ['pipe', 'ignore', 'pipe'],
    }});
    if (result.error) throw result.error;
    if (result.status !== 0) throw credentialError('access_denied');
    candidate.env = env;
    return true;
  }};
  const selected = await selectGitHubCredential(repo, policy, local, write, async () => true, verify);
  delegate(['remote-https', process.argv[2], httpsUrl], selected.env);
}};
main().catch(error => {{ diagnostic('git', 'failed', error); process.exitCode = 1; }});
"#
    )
}

fn build_git_wrapper_source(node_exe: &Path, native_git: &Path, exec_path: &Path) -> String {
    let header = node_script_header(node_exe);
    let native_git_json = serde_json::to_string(&native_git.to_string_lossy()).unwrap_or_default();
    let exec_path_json = serde_json::to_string(&exec_path.to_string_lossy()).unwrap_or_default();
    format!(
        r#"{header}const {{ spawn }} = require('child_process');
const path = require('path');
const args = process.argv.slice(2);
let command;
for (let i = 0; i < args.length; i++) {{
  if (['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--config-env'].includes(args[i])) {{ i++; continue; }}
  if (!args[i].startsWith('-')) {{ command = args[i]; break; }}
}}
const reads = ['fetch', 'clone', 'pull', 'ls-remote', 'submodule'];
const inherited = process.env.LODY_GIT_OPERATION;
const isHttpHelper = command === 'remote-http' || command === 'remote-https';
const operation = isHttpHelper && (inherited === 'read' || inherited === 'write')
  ? inherited
  : reads.includes(command) ? 'read' : 'write';
const env = process.env.LODY_GIT_NATIVE === '1' ? process.env : {{
  ...process.env, GIT_EXEC_PATH: __dirname,
  PATH: process.env.PATH + path.delimiter + {exec_path_json},
  LODY_GIT_OPERATION: operation,
}};
const child = spawn({native_git_json}, args, {{ env, stdio: 'inherit', windowsHide: true }});
child.on('error', error => {{ console.error('[Lody GitHub] git spawn: ' + (error.code || 'unknown')); process.exitCode = 1; }});
child.on('exit', (code, signal) => {{ if (signal) process.kill(process.pid, signal); else process.exitCode = code ?? 1; }});
"#
    )
}

/// Materializes the TS-compatible `gh` shim, `git-credential-lody.cjs`, and
/// `package.json` under `<data_dir>/gh-session-bin/<hash>/`.
pub fn ensure_gh_shim_script(
    data_dir: &Path,
    state_file_path: &Path,
    node_exe: &Path,
    real_gh: Option<&Path>,
) -> std::io::Result<PathBuf> {
    let resolved_state = absolute_path(state_file_path);
    let shim_dir = gh_shim_host_bin_dir(data_dir, &resolved_state);
    fs::create_dir_all(&shim_dir)?;

    write_if_changed(
        &shim_dir.join("gh"),
        &build_gh_shim_source(node_exe, real_gh, &resolved_state),
        0o755,
    )?;
    write_if_changed(
        &shim_dir.join("git-credential-lody.cjs"),
        &build_credential_helper_source(),
        0o755,
    )?;
    write_if_changed(
        &shim_dir.join("package.json"),
        "{\"type\":\"commonjs\"}\n",
        0o644,
    )?;
    Ok(shim_dir)
}

/// Materializes the TS-compatible `gh` shim, `git-credential-lody.cjs`, and
/// Git HTTP transport wrappers under `<data_dir>/gh-session-bin/<hash>/`.
pub fn ensure_gh_shim_and_git_transport(
    data_dir: &Path,
    state_file_path: &Path,
    node_exe: &Path,
    real_gh: Option<&Path>,
    real_git: Option<&Path>,
) -> std::io::Result<PathBuf> {
    let resolved_state = absolute_path(state_file_path);
    let shim_dir = ensure_gh_shim_script(data_dir, &resolved_state, node_exe, real_gh)?;

    if let Some(git_bin) = real_git
        && let Ok(out) = Command::new(git_bin)
            .arg("--exec-path")
            .env_remove("GIT_EXEC_PATH")
            .env("LODY_GIT_NATIVE", "1")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        && out.status.success()
    {
        let exec_path = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
        let core_git = exec_path.join(if cfg!(windows) { "git.exe" } else { "git" });
        let native_git = if core_git.is_file() {
            core_git
        } else {
            git_bin.to_path_buf()
        };
        if exec_path.is_dir() {
            #[cfg(unix)]
            if let Ok(entries) = fs::read_dir(&exec_path) {
                for entry in entries.flatten() {
                    let name = entry.file_name();
                    let name_str = name.to_string_lossy();
                    let bare = name_str.strip_suffix(".exe").unwrap_or(&name_str);
                    if matches!(bare, "git" | "git-remote-http" | "git-remote-https") {
                        continue;
                    }
                    let target = shim_dir.join(&name);
                    if target.exists() {
                        continue;
                    }
                    drop(std::os::unix::fs::symlink(entry.path(), &target));
                }
            }
            let transport_src =
                build_git_remote_https_source(node_exe, &native_git, &exec_path, &resolved_state);
            write_if_changed(&shim_dir.join("git-remote-https"), &transport_src, 0o755)?;
            write_if_changed(&shim_dir.join("git-remote-http"), &transport_src, 0o755)?;
            write_if_changed(
                &shim_dir.join("git"),
                &build_git_wrapper_source(node_exe, &native_git, &exec_path),
                0o755,
            )?;
            let marker = serde_json::json!({
                "version": 1,
                "realGit": git_bin.to_string_lossy(),
                "statePath": resolved_state.to_string_lossy(),
                "execPath": exec_path.to_string_lossy(),
                "nativeGit": native_git.to_string_lossy(),
            });
            write_if_changed(
                &shim_dir.join(TRANSPORT_MARKER_NAME),
                &format!("{marker}\n"),
                0o644,
            )?;
        }
    }

    Ok(shim_dir)
}

pub fn prepend_shim_dir_to_path(path_env: Option<&str>, shim_dir: &Path) -> String {
    let delim = if cfg!(windows) { ';' } else { ':' };
    let target = canonical_or_abs(shim_dir);
    let mut parts = vec![shim_dir.to_string_lossy().into_owned()];
    if let Some(raw) = path_env {
        for entry in raw.split(delim).filter(|s| !s.is_empty()) {
            if canonical_or_abs(Path::new(entry)) != target {
                parts.push(entry.to_string());
            }
        }
    }
    parts.join(&delim.to_string())
}

#[cfg(unix)]
pub fn ensure_lody_bash_env(
    shim_dir: &Path,
    inherit_bash_env: Option<&str>,
) -> std::io::Result<PathBuf> {
    let bash_env_path = shim_dir.join("bashenv");
    let source_inherited = inherit_bash_env
        .filter(|s| {
            !s.is_empty() && canonical_or_abs(Path::new(s)) != canonical_or_abs(&bash_env_path)
        })
        .map(|s| {
            let q = to_single_quoted_shell_string(s);
            format!("if [ -f {q} ]; then\n  . {q}\nfi\n\n")
        })
        .unwrap_or_default();
    let content = format!(
        "# Auto-generated by Lody for gh wrapper support.\n{source_inherited}export PATH={}:\"$PATH\"\n",
        to_single_quoted_shell_string(&shim_dir.to_string_lossy())
    );
    write_if_changed(&bash_env_path, &content, 0o644)?;
    Ok(bash_env_path)
}

#[cfg(target_os = "macos")]
pub fn ensure_lody_zdotdir(
    shim_dir: &Path,
    inherit_zdotdir: Option<&str>,
) -> std::io::Result<Option<PathBuf>> {
    if !Path::new("/bin/zsh").exists() && !Path::new("/usr/bin/zsh").exists() {
        return Ok(None);
    }
    let zdotdir = shim_dir.join("zdotdir");
    fs::create_dir_all(&zdotdir)?;
    let target_for = |name: &str| match inherit_zdotdir {
        Some(dir)
            if !dir.is_empty()
                && canonical_or_abs(Path::new(dir)) != canonical_or_abs(&zdotdir) =>
        {
            to_single_quoted_shell_string(&Path::new(dir).join(name).to_string_lossy())
        }
        _ => format!("$HOME/{name}"),
    };
    for name in [".zshenv", ".zshrc", ".zlogin", ".zlogout"] {
        let t = target_for(name);
        let content = format!(
            "# Auto-generated by Lody for gh wrapper support.\nif [ -f {t} ]; then\n  . {t}\nfi\n"
        );
        write_if_changed(&zdotdir.join(name), &content, 0o644)?;
    }
    let tp = target_for(".zprofile");
    let zprofile = format!(
        "# Auto-generated by Lody for gh wrapper support.\nif [ -f {tp} ]; then\n  . {tp}\nfi\n\nexport PATH={}:\"$PATH\"\n",
        to_single_quoted_shell_string(&shim_dir.to_string_lossy())
    );
    write_if_changed(&zdotdir.join(".zprofile"), &zprofile, 0o644)?;
    Ok(Some(zdotdir))
}

/// Removes `GH_TOKEN`/`GITHUB_TOKEN` only when matching the Lody-managed SHA-256 marker.
pub fn clear_managed_gh_token_env(env: &mut BTreeMap<String, String>) {
    let Some(marker) = env.get(LODY_MANAGED_GH_TOKEN_SHA256_ENV).cloned() else {
        return;
    };
    let mut cleared = false;
    for key in ["GH_TOKEN", "GITHUB_TOKEN"] {
        if let Some(val) = env.get(key)
            && sha256_hex(val) == marker
        {
            env.remove(key);
            cleared = true;
        }
    }
    if cleared {
        env.remove(LODY_MANAGED_GH_TOKEN_SHA256_ENV);
    }
}

pub fn build_credential_helper_value(node_exe: &Path, helper_path: &Path) -> String {
    let node_q = to_single_quoted_shell_string(&node_exe.to_string_lossy());
    let helper_q = to_single_quoted_shell_string(&helper_path.to_string_lossy());
    format!("!exec {node_q} {helper_q}")
}

/// Removes all GitHub credential environment variables (case-insensitive)
/// before handing an environment to a non-owner process.
pub fn clear_github_token_env(env: &mut BTreeMap<String, String>) {
    env.retain(|key, _| {
        let upper = key.to_ascii_uppercase();
        !GITHUB_CREDENTIAL_ENV_KEYS
            .iter()
            .any(|blocked| *blocked == upper)
    });
}

fn clear_lody_credential_env(env: &mut BTreeMap<String, String>) {
    env.retain(|key, _| {
        let upper = key.to_ascii_uppercase();
        !LODY_CREDENTIAL_ENV_KEYS
            .iter()
            .any(|blocked| *blocked == upper)
    });
}

/// Applies non-owner shell isolation matching TS `apps/cli/src/lib/non-owner-shell-env.ts`.
/// Strips host GitHub and Lody credentials, redirects `LODY_DATA_DIR` to a `0o700`
/// isolated directory, prepends the `gh` shim (or failing stub if Node is unavailable),
/// and installs POSIX shell startup files that never source owner dotfiles.
pub fn apply_non_owner_shell_env(
    env: &mut BTreeMap<String, String>,
    data_dir: &Path,
    broker_state_file_path: Option<&Path>,
    node_exe: Option<&Path>,
    real_gh: Option<&Path>,
    host_shell: &GitHubShellEnv,
) -> std::io::Result<PathBuf> {
    clear_github_token_env(env);
    clear_lody_credential_env(env);

    let state_path = broker_state_file_path
        .map(absolute_path)
        .unwrap_or_else(|| unavailable_broker_state_file_path(data_dir));
    let shim_dir = match node_exe {
        Some(node) => ensure_gh_shim_script(data_dir, &state_path, node, real_gh)?,
        None => {
            let dir = gh_shim_host_bin_dir(data_dir, &state_path);
            fs::create_dir_all(&dir)?;
            let stub = "#!/bin/sh\necho '[Lody GitHub] {\"source\":\"gh\",\"stage\":\"failed\",\"code\":\"machine_identity_not_allowed\"}' >&2\nexit 1\n";
            write_if_changed(&dir.join("gh"), stub, 0o755)?;
            dir
        }
    };

    if cfg!(windows) {
        let existing_path = env
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
            .map(|(_, v)| v.clone());
        env.retain(|k, _| k == "PATH" || !k.eq_ignore_ascii_case("PATH"));
        if let Some(val) = existing_path {
            env.entry("PATH".to_string()).or_insert(val);
        }
    }
    let current_path = env
        .get("PATH")
        .map(String::as_str)
        .or(host_shell.path.as_deref());
    env.insert(
        "PATH".to_string(),
        prepend_shim_dir_to_path(current_path, &shim_dir),
    );

    let isolated_lody_data_dir = shim_dir.join("non-owner-lody-data");
    fs::create_dir_all(&isolated_lody_data_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&isolated_lody_data_dir, fs::Permissions::from_mode(0o700))?;
    }
    env.insert(
        "LODY_DATA_DIR".to_string(),
        isolated_lody_data_dir.to_string_lossy().into_owned(),
    );

    #[cfg(unix)]
    {
        let startup_dir = shim_dir.join("non-owner-shell");
        fs::create_dir_all(&startup_dir)?;
        let bash_env = startup_dir.join("bashenv");
        let unset_keys = GITHUB_CREDENTIAL_ENV_KEYS
            .iter()
            .chain(LODY_CREDENTIAL_ENV_KEYS.iter())
            .copied()
            .collect::<Vec<_>>()
            .join(" ");
        let source = format!(
            "# Auto-generated by Lody for non-owner sessions.\nunset {unset_keys}\nexport LODY_DATA_DIR={}\nexport BASH_ENV={}\nexport ZDOTDIR={}\nexport PATH={}:\"$PATH\"\n",
            to_single_quoted_shell_string(&isolated_lody_data_dir.to_string_lossy()),
            to_single_quoted_shell_string(&bash_env.to_string_lossy()),
            to_single_quoted_shell_string(&startup_dir.to_string_lossy()),
            to_single_quoted_shell_string(&shim_dir.to_string_lossy()),
        );
        for filename in [
            "bashenv",
            ".zshenv",
            ".zprofile",
            ".zshrc",
            ".zlogin",
            ".zlogout",
        ] {
            write_if_changed(&startup_dir.join(filename), &source, 0o644)?;
        }
        env.insert(
            "BASH_ENV".to_string(),
            bash_env.to_string_lossy().into_owned(),
        );
        env.insert(
            "ZDOTDIR".to_string(),
            startup_dir.to_string_lossy().into_owned(),
        );
    }

    Ok(shim_dir)
}

/// Prepared managed GitHub broker/shim overlay (or non-owner shell isolation)
/// attached to one ACP agent spawn.
#[derive(Clone)]
pub struct GithubSessionEnvLaunch {
    pub data_dir: PathBuf,
    pub node_exe: Option<PathBuf>,
    pub real_gh: Option<PathBuf>,
    pub lease: Option<std::sync::Arc<crate::git_credential_broker::GitCredentialLease>>,
    pub github_repo: Option<String>,
    pub non_owner_isolation: bool,
    pub bound_owner_user_id: Option<String>,
}

impl GithubSessionEnvLaunch {
    pub fn apply(&self, env: &mut BTreeMap<String, String>) -> std::io::Result<()> {
        let host_shell = GitHubShellEnv::from_process();
        if let (Some(node_exe), Some(lease)) = (&self.node_exe, &self.lease) {
            apply_github_session_env(
                env,
                &self.data_dir,
                node_exe,
                &lease.broker_url,
                &lease.broker_token,
                &lease.state_file_path,
                &lease.context_token,
                &lease.context_file_path,
                self.github_repo.as_deref(),
                &host_shell,
            );
        }
        if self.non_owner_isolation {
            let state_path = self.lease.as_ref().map(|l| l.state_file_path.as_path());
            apply_non_owner_shell_env(
                env,
                &self.data_dir,
                state_path,
                self.node_exe.as_deref(),
                self.real_gh.as_deref(),
                &host_shell,
            )?;
        }
        Ok(())
    }
}

/// Applies the managed GitHub broker, `gh` shim, SSH-to-HTTPS normalisation, and LFS
/// credential helper overlay to a session environment map.
#[allow(clippy::too_many_arguments)]
pub fn apply_github_session_env(
    env: &mut BTreeMap<String, String>,
    data_dir: &Path,
    node_exe: &Path,
    broker_url: &str,
    broker_token: &str,
    state_file_path: &Path,
    context_token: &str,
    context_file_path: &Path,
    github_repo: Option<&str>,
    host_shell: &GitHubShellEnv,
) {
    clear_managed_gh_token_env(env);
    let shim_dir = gh_shim_host_bin_dir(data_dir, state_file_path);
    let helper_path = credential_helper_path(data_dir, state_file_path);
    let helper_value = build_credential_helper_value(node_exe, &helper_path);

    let current_path = env
        .get("PATH")
        .map(String::as_str)
        .or(host_shell.path.as_deref());
    env.insert(
        "PATH".to_string(),
        prepend_shim_dir_to_path(current_path, &shim_dir),
    );

    #[cfg(unix)]
    {
        let inherit_bash = env
            .get("BASH_ENV")
            .map(String::as_str)
            .or(host_shell.bash_env.as_deref());
        if let Ok(bash_env) = ensure_lody_bash_env(&shim_dir, inherit_bash) {
            env.insert(
                "BASH_ENV".to_string(),
                bash_env.to_string_lossy().into_owned(),
            );
        }
    }
    #[cfg(target_os = "macos")]
    {
        let inherit_zdot = env
            .get("ZDOTDIR")
            .map(String::as_str)
            .or(host_shell.zdotdir.as_deref());
        if let Ok(Some(zdotdir)) = ensure_lody_zdotdir(&shim_dir, inherit_zdot) {
            env.insert(
                "ZDOTDIR".to_string(),
                zdotdir.to_string_lossy().into_owned(),
            );
        }
    }

    // Preserve only the caller's original GIT_CONFIG_* entries so native adapters
    // can strip Lody's SSH normalisation without losing caller config.
    if !env.contains_key(LODY_GIT_LOCAL_CONFIG_ENV) {
        let mut local_cfg = BTreeMap::new();
        for (k, v) in &host_shell.git_config_entries {
            local_cfg.insert(k.clone(), v.clone());
        }
        for (k, v) in env.iter() {
            if lody_env::is_git_config_env_key(k) {
                local_cfg.insert(k.clone(), v.clone());
            }
        }
        if let Ok(encoded) = serde_json::to_string(&local_cfg) {
            env.insert(LODY_GIT_LOCAL_CONFIG_ENV.to_string(), encoded);
        }
    }
    let saved_local: BTreeMap<String, String> = env
        .get(LODY_GIT_LOCAL_CONFIG_ENV)
        .and_then(|raw| serde_json::from_str(raw).ok())
        .unwrap_or_default();
    env.retain(|k, _| !lody_env::is_git_config_env_key(k));
    env.extend(saved_local);

    let entries = vec![
        (
            "url.https://github.com/.insteadOf".to_string(),
            "git@github.com:".to_string(),
        ),
        (
            "url.https://github.com/.insteadOf".to_string(),
            "ssh://git@github.com/".to_string(),
        ),
        (
            "url.https://github.com/.insteadOf".to_string(),
            "ssh://git@github.com:22/".to_string(),
        ),
        (
            "url.https://github.com:443/.insteadOf".to_string(),
            "ssh://git@ssh.github.com:443/".to_string(),
        ),
        (
            "credential.https://github.com.helper".to_string(),
            String::new(),
        ),
        (
            "credential.https://github.com.helper".to_string(),
            helper_value.clone(),
        ),
        (
            "credential.https://github.com.useHttpPath".to_string(),
            "true".to_string(),
        ),
        (
            "credential.https://www.github.com.helper".to_string(),
            String::new(),
        ),
        (
            "credential.https://www.github.com.helper".to_string(),
            helper_value,
        ),
        (
            "credential.https://www.github.com.useHttpPath".to_string(),
            "true".to_string(),
        ),
    ];
    let overlay = lody_env::append_git_config_env_overlay(env, &entries);
    env.extend(overlay);

    env.insert(
        "GIT_EXEC_PATH".to_string(),
        shim_dir.to_string_lossy().into_owned(),
    );
    env.insert(
        LODY_GIT_CRED_BROKER_URL_ENV.to_string(),
        broker_url.to_string(),
    );
    env.insert(
        LODY_GIT_CRED_BROKER_TOKEN_ENV.to_string(),
        broker_token.to_string(),
    );
    env.insert(
        LODY_GIT_CRED_BROKER_STATE_FILE_ENV.to_string(),
        state_file_path.to_string_lossy().into_owned(),
    );
    env.insert(
        LODY_GIT_CRED_CONTEXT_TOKEN_ENV.to_string(),
        context_token.to_string(),
    );
    env.insert(
        LODY_GIT_CRED_CONTEXT_FILE_ENV.to_string(),
        context_file_path.to_string_lossy().into_owned(),
    );
    if let Some(repo) = github_repo.map(str::trim).filter(|s| !s.is_empty()) {
        env.insert(LODY_GITHUB_REPO_FULL_NAME_ENV.to_string(), repo.to_string());
    }
    env.insert("GIT_TERMINAL_PROMPT".to_string(), "0".to_string());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_uri_component_matches_js_and_paths_match_ts_layout() {
        assert_eq!(
            encode_uri_component("ws:a/b c!~*'()"),
            "ws%3Aa%2Fb%20c!~*'()"
        );
        let data = Path::new("/tmp/lody-data");
        assert_eq!(
            broker_state_file_path_for_workspace(data, "ws/1"),
            PathBuf::from("/tmp/lody-data/broker-ws%2F1.json")
        );
        assert_eq!(
            gh_shim_session_bin_root(data),
            PathBuf::from("/tmp/lody-data/gh-session-bin")
        );
        let state = broker_state_file_path_for_workspace(data, "ws_1");
        let shim = gh_shim_host_bin_dir(data, &state);
        assert_eq!(
            shim.parent(),
            Some(gh_shim_session_bin_root(data).as_path())
        );
        assert_eq!(shim.file_name().unwrap().to_string_lossy().len(), 16);
    }

    #[cfg(unix)]
    #[test]
    fn private_credential_and_context_files_enforce_ts_permissions_and_exclusive_create() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let state = tmp.path().join("broker-ws1.json");
        write_private_credential_file(
            &state,
            "{\"url\":\"http://127.0.0.1:1\",\"port\":1,\"token\":\"t\"}",
        )
        .unwrap();
        assert_eq!(
            fs::metadata(&state).unwrap().permissions().mode() & 0o777,
            0o600
        );

        let ctx = pinned_context_file_path(&state, "ctx-abc");
        write_exclusive_context_file(&ctx, "{\"version\":1}").unwrap();
        assert_eq!(
            fs::metadata(&ctx).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(ctx.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        assert!(write_exclusive_context_file(&ctx, "{\"version\":1}").is_err());
    }

    #[test]
    fn clear_managed_gh_token_env_only_removes_matching_fingerprint() {
        let managed_tok = "synth_managed_token_123";
        let mut env = BTreeMap::from([
            ("GH_TOKEN".to_string(), managed_tok.to_string()),
            ("GITHUB_TOKEN".to_string(), "user_explicit_tok".to_string()),
            (
                LODY_MANAGED_GH_TOKEN_SHA256_ENV.to_string(),
                sha256_hex(managed_tok),
            ),
        ]);
        clear_managed_gh_token_env(&mut env);
        assert!(!env.contains_key("GH_TOKEN"));
        assert_eq!(
            env.get("GITHUB_TOKEN").map(String::as_str),
            Some("user_explicit_tok")
        );
        assert!(!env.contains_key(LODY_MANAGED_GH_TOKEN_SHA256_ENV));
    }

    #[test]
    fn github_session_env_normalises_ssh_and_preserves_caller_git_config() {
        let tmp = tempfile::tempdir().unwrap();
        let state = broker_state_file_path_for_workspace(tmp.path(), "ws1");
        let ctx = pinned_context_file_path(&state, "tok1");
        let mut env = BTreeMap::from([
            ("PATH".to_string(), "/usr/bin:/bin".to_string()),
            ("GIT_CONFIG_COUNT".to_string(), "1".to_string()),
            ("GIT_CONFIG_KEY_0".to_string(), "core.autocrlf".to_string()),
            ("GIT_CONFIG_VALUE_0".to_string(), "input".to_string()),
        ]);
        apply_github_session_env(
            &mut env,
            tmp.path(),
            Path::new("/usr/bin/node"),
            "http://127.0.0.1:4321",
            "synth_broker_bearer",
            &state,
            "tok1",
            &ctx,
            Some("org/repo"),
            &GitHubShellEnv::default(),
        );
        let shim_dir = gh_shim_host_bin_dir(tmp.path(), &state);
        assert!(env["PATH"].starts_with(&shim_dir.to_string_lossy().into_owned()));
        assert_eq!(
            env.get("GIT_EXEC_PATH").map(String::as_str),
            Some(shim_dir.to_string_lossy().as_ref())
        );
        assert_eq!(
            env.get("GIT_TERMINAL_PROMPT").map(String::as_str),
            Some("0")
        );
        assert_eq!(
            env.get(LODY_GITHUB_REPO_FULL_NAME_ENV).map(String::as_str),
            Some("org/repo")
        );
        let saved: BTreeMap<String, String> =
            serde_json::from_str(&env[LODY_GIT_LOCAL_CONFIG_ENV]).unwrap();
        assert_eq!(
            saved.get("GIT_CONFIG_KEY_0").map(String::as_str),
            Some("core.autocrlf")
        );
        let count: usize = env["GIT_CONFIG_COUNT"].parse().unwrap();
        assert_eq!(count, 11);
        let keys: Vec<&str> = (0..count)
            .map(|i| env[&format!("GIT_CONFIG_KEY_{i}")].as_str())
            .collect();
        assert!(keys.contains(&"url.https://github.com/.insteadOf"));
        assert!(keys.contains(&"credential.https://github.com.helper"));
        assert!(keys.contains(&"credential.https://github.com.useHttpPath"));
    }

    #[test]
    fn clear_github_token_env_is_case_insensitive_and_keeps_unrelated_vars() {
        let mut env = BTreeMap::from([
            ("GH_TOKEN".to_string(), "tok1".to_string()),
            ("github_token".to_string(), "tok2".to_string()),
            ("Gh_Enterprise_Token".to_string(), "tok3".to_string()),
            ("GITHUB_ENTERPRISE_TOKEN".to_string(), "tok4".to_string()),
            (
                LODY_MANAGED_GH_TOKEN_SHA256_ENV.to_string(),
                "deadbeef".to_string(),
            ),
            ("UNRELATED".to_string(), "keep".to_string()),
        ]);
        clear_github_token_env(&mut env);
        assert_eq!(env.len(), 1);
        assert_eq!(env.get("UNRELATED").map(String::as_str), Some("keep"));
    }

    #[cfg(unix)]
    #[test]
    fn non_owner_shell_env_strips_credentials_isolates_data_dir_and_blocks_owner_dotfiles() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let owner_home = tmp.path().join("owner-home");
        fs::create_dir_all(&owner_home).unwrap();
        fs::write(
            owner_home.join(".zshenv"),
            "export GH_TOKEN=owner_dotfile_secret\n",
        )
        .unwrap();

        let mut env = BTreeMap::from([
            (
                "HOME".to_string(),
                owner_home.to_string_lossy().into_owned(),
            ),
            ("PATH".to_string(), "/usr/bin:/bin".to_string()),
            ("GH_TOKEN".to_string(), "owner_gh_tok".to_string()),
            ("GITHUB_TOKEN".to_string(), "owner_github_tok".to_string()),
            ("LODY_TOKEN".to_string(), "owner_lody_tok".to_string()),
            ("LODY_CLI_TOKEN".to_string(), "owner_cli_tok".to_string()),
            ("LODY_API_KEY".to_string(), "owner_api_key".to_string()),
            ("LODY_CONFIG_DIR".to_string(), "/owner/cfg".to_string()),
        ]);
        let shim_dir = apply_non_owner_shell_env(
            &mut env,
            tmp.path(),
            None,
            None,
            None,
            &GitHubShellEnv::default(),
        )
        .unwrap();

        assert_eq!(
            shim_dir.parent(),
            Some(gh_shim_session_bin_root(tmp.path()).as_path())
        );
        // Never falls back to shared ambient broker.json.
        assert_ne!(
            shim_dir,
            gh_shim_host_bin_dir(tmp.path(), &broker_state_file_path(tmp.path()))
        );
        assert_eq!(
            shim_dir,
            gh_shim_host_bin_dir(tmp.path(), &unavailable_broker_state_file_path(tmp.path()))
        );

        for k in [
            "GH_TOKEN",
            "GITHUB_TOKEN",
            "LODY_TOKEN",
            "LODY_CLI_TOKEN",
            "LODY_API_KEY",
            "LODY_CONFIG_DIR",
        ] {
            assert!(!env.contains_key(k), "{k} must be stripped");
        }
        let isolated_data = PathBuf::from(&env["LODY_DATA_DIR"]);
        assert_eq!(isolated_data, shim_dir.join("non-owner-lody-data"));
        assert_eq!(
            fs::metadata(&isolated_data).unwrap().permissions().mode() & 0o777,
            0o700
        );

        let startup_dir = PathBuf::from(&env["ZDOTDIR"]);
        for name in [
            "bashenv",
            ".zshenv",
            ".zprofile",
            ".zshrc",
            ".zlogin",
            ".zlogout",
        ] {
            let content = fs::read_to_string(startup_dir.join(name)).unwrap();
            assert!(content.contains("unset GH_TOKEN"));
            assert!(content.contains("LODY_TOKEN"));
            assert!(!content.contains("$HOME"));
            assert!(!content.contains("owner-home"));
        }

        // Stub `gh` blocks fallback to any host `gh` login when Node is absent.
        let stub_out = Command::new(shim_dir.join("gh"))
            .arg("auth")
            .arg("token")
            .output()
            .unwrap();
        assert!(!stub_out.status.success());
        assert!(String::from_utf8_lossy(&stub_out.stderr).contains("machine_identity_not_allowed"));

        // Sourcing bashenv clears any token re-injected into the child shell env.
        let sh_out = Command::new("/bin/sh")
            .args([
                "-c",
                ". \"$BASH_ENV\"; printf 'GH=%s|LODY=%s|DATA=%s' \"$GH_TOKEN\" \"$LODY_TOKEN\" \"$LODY_DATA_DIR\"",
            ])
            .env("BASH_ENV", &env["BASH_ENV"])
            .env("GH_TOKEN", "reinjected_gh")
            .env("LODY_TOKEN", "reinjected_lody")
            .output()
            .unwrap();
        assert!(sh_out.status.success());
        let stdout = String::from_utf8_lossy(&sh_out.stdout);
        assert!(stdout.starts_with("GH=|LODY=|DATA="));
        assert!(stdout.contains(&isolated_data.to_string_lossy().into_owned()));
    }

    #[test]
    fn non_owner_launch_apply_fails_closed_on_isolation_io_error() {
        let tmp = tempfile::tempdir().unwrap();
        // Place a regular file where `gh-session-bin` directory must be created so isolation fails.
        fs::write(tmp.path().join("gh-session-bin"), "not-a-directory").unwrap();
        let launch = GithubSessionEnvLaunch {
            data_dir: tmp.path().to_path_buf(),
            node_exe: None,
            real_gh: None,
            lease: None,
            github_repo: None,
            non_owner_isolation: true,
            bound_owner_user_id: Some("other_user".to_string()),
        };
        let mut env = BTreeMap::new();
        assert!(
            launch.apply(&mut env).is_err(),
            "non-owner isolation I/O failure must fail the launch instead of being ignored"
        );
    }
}
