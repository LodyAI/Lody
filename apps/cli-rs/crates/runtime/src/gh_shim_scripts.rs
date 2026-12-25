//! Verbatim JS script templates matching TS:
//! - `apps/cli/src/lib/github-credential-runtime.ts`
//! - `apps/cli/src/lib/gh-pr-create-script.ts`
//! - `apps/cli/src/lib/git-credential-helper-script.ts`
//! - `apps/cli/src/lib/gh-shim-script.ts`
//! - `apps/cli/src/lib/github-git-transport.ts`
//!
//! Placeholders are substituted with Rust `str::replace` (never `format!`), keeping
//! JS braces literal and ensuring exact parity with the TypeScript daemon.

pub(super) const PLACEHOLDER_REAL_GH: &str = "__LODY_REAL_GH_PATH__";
pub(super) const PLACEHOLDER_BROKER_STATE: &str = "__LODY_BROKER_STATE_PATH__";
pub(super) const PLACEHOLDER_LEGACY_BIN_DIR: &str = "__LODY_LEGACY_BIN_DIR_JSON__";
pub(super) const PLACEHOLDER_REAL_GIT_JSON: &str = "__LODY_REAL_GIT_JSON__";
pub(super) const PLACEHOLDER_EXEC_PATH_JSON: &str = "__LODY_EXEC_PATH_JSON__";
pub(super) const PLACEHOLDER_STATE_PATH_JSON: &str = "__LODY_STATE_PATH_JSON__";
pub(super) const PLACEHOLDER_CREDENTIAL_RUNTIME: &str = "__LODY_CREDENTIAL_RUNTIME__";
pub(super) const PLACEHOLDER_PR_CREATE_SCRIPT: &str = "__LODY_PR_CREATE_SCRIPT__";
pub(super) const PLACEHOLDER_MANAGED_TOKEN_MARKER: &str = "__LODY_MANAGED_TOKEN_MARKER_ENV__";

pub(super) const SHARED_CREDENTIAL_RUNTIME_JS: &str = r#"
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
  if (detail.code === 'context_unreadable') {
    detail.hint = 'The GitHub access file for this Lody session is missing or unreadable. Start a new Lody session in the same project to refresh access. Check the previous operation before retrying.';
  }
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
        if (githubDebugEnabled()) console.error('[Lody GitHub] ' + JSON.stringify({ source: candidate.source, stage: 'selected', repo }));
        return candidate;
      } catch (error) { failures.push(diagnostic(candidate.source, 'access', error)); }
    }
  } catch (error) {
    if (error.code === 'credentials_exhausted') error.failures.push(...failures);
    throw error;
  }
};
"#;

pub(super) const GH_PR_CREATE_SCRIPT_JS: &str = r#"
const createPrViaRest = async (ghCommand, target, parsed, env, attempt) => {
  const values = parsed.values;
  const flags = parsed.booleans;
  const supportedValues = new Set(['repo', 'title', 'body', 'body-file', 'base', 'head', 'label', 'assignee', 'reviewer', 'milestone', 'project']);
  const supportedFlags = new Set(['draft', 'no-maintainer-edit', 'dry-run', 'help']);
  if (Object.keys(values).some(key => !supportedValues.has(key)) ||
      Object.keys(flags).some(key => flags[key] && !supportedFlags.has(key))) return null;
  const last = key => values[key]?.at(-1);
  if (!last('title')?.trim() ||
      (values.body === undefined && values['body-file'] === undefined) ||
      (values.body !== undefined && values['body-file'] !== undefined)) return null;
  let head = last('head');
  let base = last('base');
  const read = async (command, args) => {
    const result = await runGhCommand(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    return !result.error && result.status === 0 ? result.stdout.trim() : null;
  };
  if (!head || !base) {
    const branch = await read('git', ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (!head) {
      if (!branch) return null;
      const tip = await read('git', ['rev-parse', '--verify', 'HEAD']);
      const published = await read(ghCommand, ['api', '--hostname', 'github.com',
        'repos/' + target.repo + '/git/ref/heads/' + encodeURIComponent(branch), '--jq', '.object.sha']);
      if (!tip || tip !== published) return null;
      head = branch;
    }
    if (!base) {
      base = (branch && await read('git', ['config', '--get', 'branch.' + branch + '.gh-merge-base'])) ||
        await read(ghCommand, ['api', '--hostname', 'github.com', 'repos/' + target.repo, '--jq', '.default_branch']);
      if (!base) return null;
    }
  }
  let body = last('body');
  const consumedStdin = last('body-file') === '-';
  if (values['body-file']) {
    try { body = fs.readFileSync(consumedStdin ? 0 : last('body-file'), 'utf8'); }
    catch { console.error('[Lody GitHub] Cannot read PR body file; no PR was created.'); return 1; }
  }
  const payload = { title: last('title'), body, head, base,
    draft: flags.draft === true, maintainer_can_modify: flags['no-maintainer-edit'] !== true };
  if (flags['dry-run']) {
    process.stdout.write(JSON.stringify({ repository: target.repo, ...payload }) + '\n');
    return 0;
  }
  const createArgs = ['api', '--hostname', 'github.com', '--method', 'POST',
    'repos/' + target.repo + '/pulls', '--jq', '{number,html_url}'];
  for (const [key, value] of Object.entries(payload))
    createArgs.push(typeof value === 'boolean' ? '-F' : '-f', key + '=' + value);
  const created = await runGhCommand(ghCommand, createArgs, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  if (created.stderr) process.stderr.write(created.stderr);
  if (created.error || created.status !== 0) {
    await rejectPersonalToken(attempt, String(created.stderr || '') + ' ' + String(created.stdout || ''));
    if (
      !created.error &&
      !consumedStdin &&
      attempt?.source === 'personal' &&
      attempt?.allowLocalAuth === true &&
      isIntegrationPermissionDenied(created.stderr) &&
      isIntegrationDeniedRestBody(created.stdout)
    ) {
      return { fallback: 'local', code: created.status || 1, stderr: created.stderr };
    }
    console.error('[Lody GitHub] PR creation failed or its outcome is unknown. Check existing PRs before retrying; no identity fallback was attempted.');
    if (
      attempt?.allowLocalAuth &&
      (isIntegrationPermissionDenied(created.stderr) || isAuthorizationFailure(created.stderr))
    ) {
      console.error('[Lody GitHub] Machine-owner local gh credentials are permitted in this session. To run with your local gh login directly, re-run with: LODY_GITHUB_AUTH=local gh ...');
    }
    return created.status || 1;
  }
  let pr;
  try { pr = JSON.parse(created.stdout); } catch {}
  const expectedUrl = 'https://github.com/' + target.repo + '/pull/';
  if (!Number.isSafeInteger(pr?.number) || pr.number <= 0 ||
      typeof pr.html_url !== 'string' || pr.html_url.toLowerCase() !== (expectedUrl + pr.number).toLowerCase()) {
    console.error('[Lody GitHub] PR creation returned an unexpected response. Check existing PRs before retrying; no identity fallback was attempted.');
    return 1;
  }
  process.stdout.write(pr.html_url + '\n');
  await reportCreatedPullRequest(pr.html_url);
  const editArgs = ['pr', 'edit', String(pr.number), '--repo', target.repo];
  for (const [key, flag] of Object.entries({ label: '--add-label', assignee: '--add-assignee',
    reviewer: '--add-reviewer', milestone: '--milestone', project: '--add-project' }))
    for (const value of values[key] || []) editArgs.push(flag, value);
  if (editArgs.length === 5) return 0;
  const edited = await runGhCommand(ghCommand, editArgs, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  if (edited.stderr) process.stderr.write(edited.stderr);
  if (edited.error || edited.status !== 0) {
    await rejectPersonalToken(attempt, edited.stderr);
    console.error('[Lody GitHub] PR was created, but metadata update failed. Edit the existing PR above; do not run create again.');
    return edited.status || 1;
  }
  return 0;
};
"#;

pub(super) const GIT_CREDENTIAL_HELPER_JS: &str = r#"'use strict';
for (const key of Object.keys(process.env)) {
  if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') delete process.env[key];
}
const fs = require('fs');
const { spawnSync } = require('child_process');
let context;
const getContext = () => context ??= readCredentialContext(fs, process.env.LODY_GIT_CRED_BROKER_STATE_FILE, process.env);
const requestBroker = async (endpoint, body, timeoutMs) => {
  const file = process.env.LODY_GIT_CRED_BROKER_STATE_FILE;
  if (!file) throw credentialError('broker_state_missing');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!config.url || !config.token) throw credentialError('broker_state_invalid');
  return fetch(config.url + endpoint, {
    method: 'POST', redirect: 'error',
    headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
};
__LODY_CREDENTIAL_RUNTIME__
const localCredential = async (request) => {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LODY_GIT_LOCAL_DELEGATE: '1' };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/.test(key)) delete env[key];
  }
  Object.assign(env, JSON.parse(process.env.LODY_GIT_LOCAL_CONFIG || '{}'));
  const input = Object.entries(request).map(([key, value]) => key + '=' + value).join('\n') + '\n\n';
  const result = spawnSync('git', ['credential', 'fill'], {
    input, env, encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) return null;
  const fields = Object.fromEntries(result.stdout.trim().split('\n').filter(Boolean).map(line => {
    const i = line.indexOf('='); return [line.slice(0, i), line.slice(i + 1)];
  }));
  if (!fields.username || !fields.password) return null;
  return { token: fields.password, username: fields.username };
};
const main = async () => {
  const action = process.argv[2] || 'get';
  if (process.env.LODY_GIT_LOCAL_DELEGATE === '1') return;
  if (!['get', 'erase', 'reject'].includes(action)) return;
  const input = fs.readFileSync(0, 'utf8');
  const request = {};
  for (const line of input.split(/\r?\n/)) {
    if (!line) break;
    const index = line.indexOf('=');
    if (index > 0) request[line.slice(0, index)] = line.slice(index + 1);
  }
  if (request.protocol !== 'https' || !['github.com', 'github.com:443', 'www.github.com'].includes(request.host)) return;
  const repo = String(request.path || '').replace(/^\/+|\/+$/g, '').split('/').slice(0, 2).join('/').replace(/\.git$/i, '');
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) return;
  if (action !== 'get') {
    await requestBroker('/git-credential/reject', {
      repoFullName: repo, contextToken: getContext().contextToken, invalidatedToken: request.password,
    }, 2000);
    return;
  }
  const policy = await readCredentialPolicy();
  const credential = await selectGitHubCredential(repo, policy, () => localCredential(request), process.env.LODY_GIT_OPERATION === 'write');
  if (!credential.token || /[\r\n]/.test(credential.token)) throw new Error('Invalid GitHub credential.');
  process.stdout.write('username=' + (credential.username || 'x-access-token') + '\npassword=' + credential.token + '\n\n');
};
main().catch(error => {
  diagnostic('git-helper', 'failed', error);
  process.stdout.write('quit=true\n\n');
  process.exitCode = 1;
});
"#;

pub(super) const GIT_REMOTE_HTTPS_JS: &str = r#"const fs = require('fs');
const { spawn, spawnSync } = require('child_process');
const REAL_GIT = __LODY_REAL_GIT_JSON__;
const EXEC_PATH = __LODY_EXEC_PATH_JSON__;
const STATE_PATH = __LODY_STATE_PATH_JSON__;
__LODY_CREDENTIAL_RUNTIME__
let context;
const getContext = () => context ??= readCredentialContext(fs, STATE_PATH, process.env);
const requestBroker = (endpoint, body, timeoutMs) => {
  const state = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  return fetch(state.url + endpoint, { method: 'POST', redirect: 'error',
    headers: { Authorization: 'Bearer ' + state.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
};
const quote = value => "'" + value.replace(/'/g, "'\\''") + "'";
const nativeEnv = () => {
  const env = { ...process.env, GIT_EXEC_PATH: EXEC_PATH, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LODY_GIT_NATIVE: '1' };
  for (const key of Object.keys(env)) if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(key)) delete env[key];
  Object.assign(env, JSON.parse(process.env.LODY_GIT_LOCAL_CONFIG || '{}'));
  return env;
};
const authenticatedEnv = (url, token) => {
  const env = nativeEnv();
  const options = ['credential.helper=', 'credential.' + url + '.helper=',
    'http.extraHeader=', 'http.' + url + '.extraHeader=',
    'http.' + url + '.extraHeader=' + (token ? 'Authorization: Basic ' + Buffer.from('x-access-token:' + token).toString('base64') : 'Authorization:'),
    'http.cookieFile=', 'http.' + url + '.cookieFile=', 'http.saveCookies=false',
    'http.followRedirects=false'];
  env.GIT_CONFIG_PARAMETERS = [env.GIT_CONFIG_PARAMETERS, ...options.map(quote)].filter(Boolean).join(' ');
  env.GIT_ASKPASS = ''; env.SSH_ASKPASS = '';
  return env;
};
const delegate = (args, env) => {
  const child = spawn(REAL_GIT, args, { env, stdio: 'inherit', windowsHide: true });
  child.on('error', error => { diagnostic('transport', 'spawn', error); process.exitCode = 1; });
  child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exitCode = code ?? 1; });
};
const main = async () => {
  const target = String(process.argv[3] || '');
  let url;
  try { url = new URL(target); } catch { throw credentialError('invalid_remote'); }
  if (url.hostname !== 'github.com' && url.hostname !== 'www.github.com') {
    delegate(['remote-' + url.protocol.slice(0, -1), ...process.argv.slice(2)], nativeEnv());
    return;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw credentialError('unsupported_github_url');
  const repo = url.pathname.replace(/^\//, '').replace(/\/?$/, '').replace(/\.git$/, '');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw credentialError('invalid_repository');
  const sshPort = /^https:\/\/github\.com:443\//i.test(target) ? ' -p 443' : '';
  const httpsUrl = 'https://github.com/' + repo + '.git';
  const policy = readCredentialPolicy();
  const write = process.env.LODY_GIT_OPERATION !== 'read';
  const local = async () => {
    const env = nativeEnv();
    const header = spawnSync(REAL_GIT, ['config', '--get-urlmatch', 'http.extraHeader', httpsUrl], { env, encoding: 'utf8' });
    const auth = (header.stdout || '').split(/\r?\n/).find(line => /^authorization:/i.test(line));
    if (auth) {
      const basic = /^authorization:\s*basic\s+(.+)$/i.exec(auth);
      const bearer = /^authorization:\s*bearer\s+(.+)$/i.exec(auth);
      const token = basic ? Buffer.from(basic[1], 'base64').toString().split(':').slice(1).join(':') : bearer?.[1];
      if (token) return { token };
      throw credentialError('unsupported_local_header');
    }
    const fill = spawnSync(REAL_GIT, ['credential', 'fill'], { env: { ...env, LODY_GIT_LOCAL_DELEGATE: '1' }, input: 'protocol=https\nhost=github.com\npath=' + repo + '.git\n\n', encoding: 'utf8', timeout: 10000 });
    if (fill.error) throw fill.error;
    const token = /^password=(.*)$/m.exec(fill.stdout || '')?.[1];
    if (token) return { token };
    return { token: null, ssh: true };
  };
  const verify = async candidate => {
    const env = candidate.ssh ? nativeEnv() : authenticatedEnv(httpsUrl, candidate.token);
    if (candidate.ssh) {
      const configured = spawnSync(REAL_GIT, ['config', '--get', 'core.sshCommand'], { env, encoding: 'utf8' });
      env.GIT_SSH_COMMAND = (env.GIT_SSH_COMMAND || configured.stdout?.trim() || (env.GIT_SSH ? quote(env.GIT_SSH) : 'ssh')) + sshPort + ' -oBatchMode=yes -oConnectTimeout=10';
    }
    const verifyTarget = candidate.ssh ? (sshPort ? 'ssh://git@ssh.github.com:443/' : 'git@github.com:') + repo + '.git' : httpsUrl;
    const args = candidate.ssh ? ['ls-remote', ...(write ? ['--upload-pack=git-receive-pack'] : []), verifyTarget] : ['remote-https', 'lody-advertisement', verifyTarget];
    const result = spawnSync(REAL_GIT, args, {
      env, input: candidate.ssh ? undefined : (write ? 'list for-push\n\n' : 'list\n\n'), encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024, stdio: ['pipe', 'ignore', 'pipe'],
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      const stderr = result.stderr || '';
      const status = /(?:error:|HTTP)\s*(401|403|404|429|500|502|503|504)/i.exec(stderr)?.[1];
      // A rejected personal token stays cached for minutes; evict it best-effort
      // before falling through to another identity. Never mask this failure.
      if (
        candidate.source === 'personal' &&
        (status === '401' ||
          /\b401 Unauthorized\b|Bad credentials|Authentication failed|could not read (?:Username|Password)\b/i.test(stderr))
      ) {
        try {
          await requestBroker('/github-token/reject', {
            repoFullName: repo,
            contextToken: getContext().contextToken,
            invalidatedToken: candidate.token,
          }, 2000);
        } catch {}
      }
      const reasons = [
        [/Could not resolve|Name or service not known|nodename nor servname/i, 'dns_lookup_failed'],
        [/SSL certificate|certificate verify|unable to get local issuer/i, 'tls_verification_failed'],
        [/timed out|timeout/i, 'timeout'],
        [/Failed to connect|Connection refused|Could not connect/i, 'connection_failed'],
        [/Host key verification failed/i, 'ssh_host_key_rejected'],
        [/Authentication failed|Permission denied|not found|denied to|403|401/i, 'access_denied'],
      ];
      const code = reasons.find(([pattern]) => pattern.test(stderr))?.[1] || 'git_advertisement_failed';
      throw credentialError(code, { status: status ? Number(status) : undefined });
    }
    candidate.env = env;
    return true;
  };
  const selected = await selectGitHubCredential(repo, policy, local, write, async () => true, verify);
  if (selected.ssh) {
    const ssh = selected.env.GIT_SSH_COMMAND;
    const command = ssh + (sshPort ? ' git@ssh.github.com' : ' git@github.com') + ' "$1" "$2"';
    delegate(['remote-ext', process.argv[2], 'sh -c ' + command.replace(/%/g, '%%').replace(/ /g, '% ') + ' lody %S ' + repo + '.git'], selected.env);
  } else delegate(['remote-https', process.argv[2], httpsUrl], selected.env);
};
main().catch(error => { diagnostic('git', 'failed', error); process.exitCode = 1; });
"#;

pub(super) const GIT_WRAPPER_JS: &str = r#"const { spawn } = require('child_process');
const path = require('path');
const args = process.argv.slice(2);
let command;
for (let i = 0; i < args.length; i++) {
  if (['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--config-env'].includes(args[i])) { i++; continue; }
  if (!args[i].startsWith('-')) { command = args[i]; break; }
}
const reads = ['fetch', 'clone', 'pull', 'ls-remote', 'submodule'];
const inherited = process.env.LODY_GIT_OPERATION;
const isHttpHelper = command === 'remote-http' || command === 'remote-https';
const operation = isHttpHelper && (inherited === 'read' || inherited === 'write')
  ? inherited
  : reads.includes(command) ? 'read' : 'write';
const env = process.env.LODY_GIT_NATIVE === '1' ? process.env : {
  ...process.env, GIT_EXEC_PATH: __dirname,
  PATH: process.env.PATH + path.delimiter + __LODY_EXEC_PATH_JSON__,
  LODY_GIT_OPERATION: operation,
};
const child = spawn(__LODY_REAL_GIT_JSON__, args, { env, stdio: 'inherit', windowsHide: true });
child.on('error', error => { console.error('[Lody GitHub] git spawn: ' + (error.code || 'unknown')); process.exitCode = 1; });
child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exitCode = code ?? 1; });
"#;

pub(super) const GH_SHIM_BODY_JS: &str = r#"const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REAL_GH_PATH = '__LODY_REAL_GH_PATH__';
const SHIM_PATH = __filename;
const SHIM_DIR = path.dirname(SHIM_PATH);
const MANAGED_TOKEN_MARKER_ENV = '__LODY_MANAGED_TOKEN_MARKER_ENV__';
const GITHUB_CREDENTIAL_ENV_KEYS = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', MANAGED_TOKEN_MARKER_ENV];
const LEGACY_BIN_DIR = __LODY_LEGACY_BIN_DIR_JSON__;
__LODY_CREDENTIAL_RUNTIME__
const WINDOWS_EXECUTABLE_CANDIDATE_NAMES = ['gh.exe', 'gh.cmd', 'gh.bat', 'gh.com', 'gh'];

const normalizeComparablePath = (value) => {
  const resolved = path.resolve(String(value || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

const toComparablePath = (value) => {
  if (!value) return '';
  try {
    return normalizeComparablePath(fs.realpathSync.native(String(value)));
  } catch {
    return normalizeComparablePath(String(value));
  }
};

const isExecutableFile = (filePath) => {
  if (!filePath) return false;
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const resolveGhFromPath = () => {
  const pathEnv = String(process.env.PATH || '');
  if (!pathEnv) return null;

  const shimComparablePath = toComparablePath(SHIM_PATH);
  const shimComparableDir = toComparablePath(SHIM_DIR);
  const shimRoot = path.dirname(shimComparableDir);
  const candidateNames =
    process.platform === 'win32' ? WINDOWS_EXECUTABLE_CANDIDATE_NAMES : ['gh'];

  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    if (path.dirname(toComparablePath(dir)) === shimRoot || toComparablePath(dir) === toComparablePath(LEGACY_BIN_DIR)) continue;

    for (const candidateName of candidateNames) {
      const candidate = path.join(dir, candidateName);
      if (!isExecutableFile(candidate)) continue;
      if (toComparablePath(candidate) === shimComparablePath) continue;
      return candidate;
    }
  }

  return null;
};

const resolveRealGhCommand = () => {
  if (REAL_GH_PATH && isExecutableFile(REAL_GH_PATH)) {
    return REAL_GH_PATH;
  }
  return resolveGhFromPath();
};

const quoteCmdArg = (arg) => {
  const value = String(arg || '');
  if (value === '') return '""';
  if (!/[\s"]/u.test(value)) return value;
  return '"' + value.replace(/"/g, '""') + '"';
};

const buildWindowsSpawnSpec = (command, args) => {
  const lower = String(command || '').toLowerCase();
  if (process.platform === 'win32' && (lower.endsWith('.cmd') || lower.endsWith('.bat'))) {
    const cmdline = [quoteCmdArg(command), ...args.map(quoteCmdArg)].join(' ');
    return { command: 'cmd.exe', args: ['/d', '/s', '/c', cmdline] };
  }
  return { command, args };
};

const spawnGh = (command, args, options) => {
  const spec = buildWindowsSpawnSpec(command, args);
  return spawn(spec.command, spec.args, { windowsHide: true, ...options });
};

const runGhCommand = (command, args, options) => new Promise((resolve) => {
  const spec = buildWindowsSpawnSpec(command, args);
  const timeoutMs = Number(options && options.timeout) || 0;
  const child = spawn(spec.command, spec.args, {
    windowsHide: true,
    ...options,
    timeout: undefined,
  });
  let stdout = '';
  let stderr = '';
  if (child.stderr) {
    child.stderr.on('data', (chunk) => { stderr += String(chunk || '').slice(0, 20000 - stderr.length); });
  }
  if (child.stdout) {
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk || '');
    });
  }
  let settled = false;
  let timeoutId = null;
  const finish = (result) => {
    if (settled) return;
    settled = true;
    if (timeoutId) clearTimeout(timeoutId);
    resolve({ stdout, stderr, ...result });
  };
  if (timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      finish({ status: null, error: new Error('Command timed out') });
    }, timeoutMs);
  }
  child.on('error', (error) => finish({ status: null, error }));
  child.on('close', (code) => finish({ status: code == null ? null : code }));
});

const fingerprintToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

const isManagedTokenValue = (token, marker) => {
  if (!token || !marker) return false;
  return fingerprintToken(String(token)) === String(marker);
};

const clearManagedTokenEnv = (env) => {
  const marker = env[MANAGED_TOKEN_MARKER_ENV];
  if (!marker) return;
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN']) {
    if (isManagedTokenValue(env[key], marker)) {
      delete env[key];
      delete env[MANAGED_TOKEN_MARKER_ENV];
    }
  }
};

const injectGhToken = (env, token) => {
  if (!token) return;
  env.GH_TOKEN = token;
  env.GITHUB_TOKEN = token;
  env[MANAGED_TOKEN_MARKER_ENV] = fingerprintToken(token);
};

const readGitRemoteOrigin = async () => {
  try {
    const result = await runGhCommand('git', ['remote', 'get-url', 'origin'], {
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
    });
    return result.status === 0 ? result.stdout.trim() : null;
  } catch {
    return null;
  }
};

const parseRepo = (raw, defaultHost) => {
  const value = String(raw || '').trim();
  if (!value) return null;
  let host = defaultHost;
  let repo = value;
  if (/^https?:\/\//i.test(value) || value.startsWith('ssh://')) {
    try { const url = new URL(value); host = url.hostname; repo = url.pathname.slice(1); }
    catch { return null; }
  } else if (value.startsWith('git@')) {
    const match = value.match(/^git@([^:]+):(.+)$/);
    if (!match) return null;
    host = match[1]; repo = match[2];
  } else if (value.split('/').length === 3) {
    const parts = value.split('/'); host = parts.shift(); repo = parts.join('/');
  }
  repo = repo.replace(/\.git$/, '').replace(/\/$/, '');
  return /^[\w.-]+\/[\w.-]+$/.test(repo) ? { host: host.toLowerCase(), repo } : null;
};

const viewFlags = ['comments:c web:w', 'json jq:q template:t'];
const commentFlags = ['edit-last create-if-none delete-last editor:e web:w yes', 'body:b body-file:F attach'];
const editValues = 'add-assignee add-label add-project body:b body-file:F milestone:m remove-assignee remove-label remove-project title:t';
const createValues = 'assignee:a attach body:b body-file:F label:l milestone:m project:p recover template:T title:t';
const listValues = 'app assignee:a author:A json jq:q label:l limit:L search:S state:s template:t';
const repoCommandFlags = {
  run: {
    cancel: ['force', ''],
    delete: ['', ''],
    download: ['', 'dir:D name:n pattern:p'],
    list: ['all:a', 'limit:L workflow:w branch:b user:u event:e created commit:c status:s json jq:q template:t'],
    rerun: ['failed debug:d', 'job:j'],
    view: ['verbose:v exit-status log log-failed web:w', 'job:j attempt:a json jq:q template:t'],
    watch: ['exit-status compact', 'interval:i'],
  },
  workflow: {
    disable: ['', ''],
    enable: ['', ''],
    list: ['all:a', 'limit:L json jq:q template:t'],
    run: ['json', 'ref:r field:F raw-field:f'],
    view: ['web:w yaml:y', 'ref:r'],
  },
  cache: {
    delete: ['all:a succeed-on-no-caches', 'ref:r'],
    list: ['', 'limit:L order:O sort:S key:k ref:r json jq:q template:t'],
  },
  release: {
    create: ['draft:d prerelease:p generate-notes latest verify-tag notes-from-tag fail-on-no-commits', 'target title:t notes:n notes-file:F discussion-category notes-start-tag'],
    delete: ['yes:y cleanup-tag', ''],
    'delete-asset': ['yes:y', ''],
    download: ['clobber skip-existing', 'output:O dir:D pattern:p archive:A'],
    edit: ['draft prerelease latest verify-tag', 'notes:n title:t discussion-category target tag notes-file:F'],
    list: ['exclude-drafts exclude-pre-releases', 'limit:L order:O json jq:q template:t'],
    upload: ['clobber', ''],
    verify: ['', 'format jq:q template:t custom-trusted-root'],
    'verify-asset': ['', 'format jq:q template:t custom-trusted-root'],
    view: ['web:w', 'json jq:q template:t'],
  },
  repo: {
    clone: ['recurse-submodules', ''],
    fork: ['clone remote default-branch-only', 'fork-name org remote-name'],
    sync: ['force', 'branch:b'],
    view: ['web:w', 'branch:b json jq:q template:t'],
    archive: ['confirm yes:y', ''],
    delete: ['confirm yes', ''],
    edit: ['template enable-issues enable-projects enable-wiki enable-discussions enable-merge-commit enable-squash-merge enable-rebase-merge enable-auto-merge enable-advanced-security enable-secret-scanning enable-secret-scanning-push-protection delete-branch-on-merge allow-forking allow-update-branch accept-visibility-change-consequences', 'description:d homepage:h default-branch visibility squash-merge-commit-message add-topic remove-topic'],
    rename: ['confirm yes:y', ''],
  },
  label: {
    create: ['force:f', 'description:d color:c'],
    delete: ['confirm yes', ''],
    edit: ['', 'description:d color:c name:n'],
    list: ['web:w', 'limit:L search:S order sort json jq:q template:t'],
  },
  pr: {
    checkout: ['detach force:f recurse-submodules', 'branch:b worktree'],
    checks: ['fail-fast required watch web:w', 'interval:i json jq:q template:t'],
    close: ['delete-branch:d', 'comment:c'],
    comment: commentFlags,
    create: ['draft:d dry-run editor:e fill:f fill-first fill-verbose no-maintainer-edit web:w', createValues + ' base:B head:H reviewer:r'],
    diff: ['name-only patch web:w', 'color exclude:e'],
    edit: ['remove-milestone', editValues + ' add-reviewer base:B remove-reviewer'],
    list: ['draft:d web:w', listValues + ' base:B head:H'],
    lock: ['', 'reason:r'],
    merge: ['admin auto delete-branch:d disable-auto merge:m rebase:r squash:s', 'author-email:A body:b body-file:F match-head-commit subject:t'],
    ready: ['undo', ''],
    reopen: ['', 'comment:c'],
    revert: ['draft:d', 'body:b body-file:F title:t'],
    review: ['approve:a comment:c request-changes:r', 'body:b body-file:F'],
    status: ['conflict-status:c', 'json jq:q template:t'],
    unlock: ['', ''],
    'update-branch': ['rebase', ''],
    view: viewFlags,
  },
  issue: {
    close: ['', 'comment:c reason:r duplicate-of'],
    comment: commentFlags,
    create: ['editor:e web:w', createValues + ' blocked-by blocking parent type'],
    delete: ['yes confirm', ''],
    develop: ['checkout:c list:l', 'base:b branch-repo name:n issue-repo:i'],
    edit: ['remove-milestone remove-type remove-parent', editValues + ' type parent add-sub-issue remove-sub-issue add-blocked-by remove-blocked-by add-blocking remove-blocking'],
    list: ['web:w', listValues + ' mention milestone:m type'],
    lock: ['', 'reason:r'],
    pin: ['', ''],
    reopen: ['', 'comment:c'],
    status: ['', 'json jq:q template:t'],
    transfer: ['', ''],
    unlock: ['', ''],
    unpin: ['', ''],
    view: viewFlags,
  },
};

const readRepoCommandArgs = (args) => {
  const isUrl = (value) => /^https?:/i.test(value || '');
  const arity = new Map([['--repo', true], ['-R', true], ['--help', false], ['-h', false]]);
  const optionNames = new Map([['--repo', 'repo'], ['-R', 'repo'], ['--help', 'help'], ['-h', 'help']]);
  const values = {};
  const booleans = {};
  const positionals = [];
  let command;
  let help = false;
  let disableAuto = false;
  let repo;
  let issueRepo;
  let branchRepo;
  let duplicate;
  let options = true;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (options && arg === '--') { options = false; continue; }
    if (!options || !arg.startsWith('-') || arg === '-') {
      if (command) { positionals.push(arg); continue; }
      if (!options) return null;
      command = { new: 'create', ls: 'list', co: 'checkout' }[arg] || arg;
      const flags = repoCommandFlags[args[0]]?.[command];
      if (!Array.isArray(flags)) return null;
      for (const [takesValue, descriptors] of [[false, flags[0]], [true, flags[1]]]) {
        for (const descriptor of descriptors.split(' ').filter(Boolean)) {
          const [long, short] = descriptor.split(':');
          arity.set('--' + long, takesValue);
          optionNames.set('--' + long, long);
          if (short) arity.set('-' + short, takesValue);
          if (short) optionNames.set('-' + short, long);
        }
      }
      continue;
    }
    const long = arg.startsWith('--');
    const names = long ? [arg.split('=')[0]] : [...arg.slice(1)].map((letter) => '-' + letter);
    for (let j = 0; j < names.length; j++) {
      const name = names[j];
      if (!arity.has(name)) return null;
      const attached = long ? arg.indexOf('=') : j + 2 < arg.length ? j + 1 : -1;
      if (arity.get(name)) {
        let value = attached >= 0 ? arg.slice(attached + 1) : args[++i];
        if (!long && attached >= 0 && value.startsWith('=')) value = value.slice(1);
        if (value === undefined) return null;
        (values[optionNames.get(name)] ??= []).push(value);
        if (name === '--repo' || name === '-R') repo = value;
        if (args[0] === 'issue' && command === 'develop') {
          if (name === '--issue-repo' || name === '-i') issueRepo = value;
          if (name === '--branch-repo') branchRepo = value;
        }
        if (args[0] === 'issue' && command === 'close' && name === '--duplicate-of') duplicate = value;
        break;
      }
      const value = long && attached >= 0 ? arg.slice(attached + 1) :
        !long && arg[j + 2] === '=' ? arg.slice(j + 3) : 'true';
      if (!/^(true|false|1|0|t|f)$/i.test(value)) return null;
      booleans[optionNames.get(name)] = /^(true|1|t)$/i.test(value);
      if (name === '--help' || name === '-h') help = /^(true|1|t)$/i.test(value);
      if (name === '--disable-auto') disableAuto = /^(true|1|t)$/i.test(value);
      if (!long && arg[j + 2] === '=') break;
    }
  }
  if (help) return { help, command };
  if (!command) return null;
  const subjectCommand = args[0] === 'pr' || args[0] === 'issue';
  if (subjectCommand && ['create', 'list', 'status'].includes(command) && positionals.length) return null;
  let subject = positionals[0];
  if (args[0] === 'issue' && command === 'edit') {
    const urls = positionals.filter(isUrl);
    let issueTarget;
    for (const value of urls) {
      try {
        const url = new URL(value);
        const repoObj = parseRepo(url.pathname.split('/').slice(1, 3).join('/'), url.hostname);
        if (!repoObj || repoObj.host !== 'github.com') return null;
        const target = repoObj.repo.toLowerCase();
        if (issueTarget && issueTarget !== target) return null;
        issueTarget = target;
      } catch { return null; }
    }
    subject = urls[0] || subject;
  } else if (subjectCommand && positionals.slice(1).some(isUrl)) return null;
  if (!subjectCommand) {
    if (args[0] === 'repo' && ['view', 'archive', 'delete', 'edit', 'clone', 'fork', 'sync'].includes(command)) {
      repo = subject || repo;
    }
    subject = undefined;
  }
  if (issueRepo !== undefined && repo !== undefined) branchRepo = repo;
  if (branchRepo && parseRepo(branchRepo, process.env.GH_HOST || 'github.com')?.host !== 'github.com') return null;
  if (isUrl(duplicate)) {
    try { if (new URL(duplicate).hostname !== 'github.com') return null; }
    catch { return null; }
  }
  return { subject, command, disableAuto, repo: issueRepo !== undefined ? issueRepo : repo, values, booleans };
};

const readApiArgs = (args) => {
  const arity = new Map();
  for (const [takesValue, descriptors] of [
    [false, 'include:i slurp paginate silent verbose help:h'],
    [true, 'hostname method:X field:F raw-field:f header:H preview:p input template:t jq:q cache'],
  ]) {
    for (const descriptor of descriptors.split(' ')) {
      const [long, short] = descriptor.split(':');
      arity.set('--' + long, takesValue);
      if (short) arity.set('-' + short, takesValue);
    }
  }
  const positionals = [];
  let hostname;
  let help = false;
  let options = true;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (options && arg === '--') { options = false; continue; }
    if (!options || !arg.startsWith('-') || arg === '-') { positionals.push(arg); continue; }
    const long = arg.startsWith('--');
    const names = long ? [arg.split('=')[0]] : [...arg.slice(1)].map((letter) => '-' + letter);
    for (let j = 0; j < names.length; j++) {
      const name = names[j];
      if (!arity.has(name)) return null;
      const attached = long ? arg.indexOf('=') : j + 2 < arg.length ? j + 1 : -1;
      if (arity.get(name)) {
        let value = attached >= 0 ? arg.slice(attached + 1) : args[++i];
        if (!long && attached >= 0 && value.startsWith('=')) value = value.slice(1);
        if (value === undefined) return null;
        if (name === '--hostname') hostname = value;
        break;
      }
      const value = long && attached >= 0 ? arg.slice(attached + 1) :
        !long && arg[j + 2] === '=' ? arg.slice(j + 3) : 'true';
      if (!/^(true|false|1|0|t|f)$/i.test(value)) return null;
      if (name === '--help' || name === '-h') help = /^(true|1|t)$/i.test(value);
      if (!long && arg[j + 2] === '=') break;
    }
  }
  return help || positionals.length === 1 ? { endpoint: positionals[0], hostname, help } : null;
};

const normalizeRepoArgs = (args) => {
  let groupIndex = 0;
  while (groupIndex < args.length) {
    const arg = args[groupIndex];
    if (arg === '--repo' || arg === '-R') { groupIndex += 2; continue; }
    if (arg.startsWith('--repo=') || (arg.startsWith('-R') && arg.length > 2)) { groupIndex++; continue; }
    break;
  }
  if (groupIndex && Object.hasOwn(repoCommandFlags, args[groupIndex])) {
    args = [args[groupIndex], ...args.slice(0, groupIndex), ...args.slice(groupIndex + 1)];
  }
  return args;
};

const readGitHubTarget = async (args) => {
  const repoCommand = Object.hasOwn(repoCommandFlags, args[0]);
  const apiArgs = args[0] === 'api' ? readApiArgs(args) : undefined;
  if (apiArgs === null || (!repoCommand && !apiArgs)) return { host: null, repo: null };
  const host = String(apiArgs?.hostname || process.env.GH_HOST || 'github.com').toLowerCase();
  if (apiArgs) {
    const endpoint = apiArgs.endpoint;
    let url = null;
    try { if (endpoint.includes('://')) url = new URL(endpoint); }
    catch { return { host: null, repo: null }; }
    if (url && url.protocol !== 'https:') return { host: null, repo: null };
    const apiHost = url ? (url.hostname === 'api.github.com' ? 'github.com' : url.hostname) : host;
    const match = (url ? url.pathname : endpoint).match(/^\/?repos\/([^/]+\/[^/?#]+)/);
    let repo = match ? match[1] : null;
    if (repo && repo.includes('{')) {
      const context = parseRepo(process.env.GH_REPO || await readGitRemoteOrigin() || process.env.LODY_GITHUB_REPO_FULL_NAME, host);
      if (context) {
        const [owner, name] = context.repo.split('/');
        repo = repo.replace('{owner}', owner).replace('{repo}', name);
      }
    }
    return { host: apiHost, repo: repo && !repo.includes('{') ? repo :
      (!match && !url ? process.env.LODY_GITHUB_REPO_FULL_NAME || null : null) };
  }
  const parsed = repoCommand ? readRepoCommandArgs(args) : undefined;
  if (parsed === null) return { host: null, repo: null };
  const subject = parsed.subject;
  if (subject && /^https?:\/\//i.test(subject)) {
    try {
      const url = new URL(subject);
      const repoPath = url.pathname.split('/').slice(1, 3).join('/');
      return parseRepo(repoPath, url.hostname) || { host: url.hostname, repo: null };
    } catch { return { host, repo: null }; }
  }
  const explicitRepo = parsed.repo || process.env.GH_REPO;
  if (explicitRepo) return parseRepo(explicitRepo, host) || { host, repo: null };
  return parseRepo(await readGitRemoteOrigin(), host) ||
    parseRepo(process.env.LODY_GITHUB_REPO_FULL_NAME || process.env.GITHUB_REPOSITORY, host) ||
    { host, repo: null };
};

const helpGroups = new Set([...Object.keys(repoCommandFlags), ...
  'agent-task alias attestation auth codespace config discussion extension gist gpg-key org preview project ruleset search secret skill ssh-key variable'.split(' ')]);

const readCredentialFreeArgs = (args) => {
  if (!args.length || (args.length === 1 && args[0] === '-h')) return ['help', '--'];
  if (args.length === 1 && /^(version|--version(?:=(true|1|t))?)$/i.test(args[0])) return ['--version'];
  const parsed = args[0] === 'api' ? readApiArgs(args) :
    Object.hasOwn(repoCommandFlags, args[0]) ? readRepoCommandArgs(args) : null;
  if (parsed?.help) return ['help', '--', args[0], ...(parsed.command ? [parsed.command] : [])];
  if (parsed) return null;
  let parts;
  if (args[0] === 'help') return ['help', '--', ...args.slice(1)];
  else if (helpGroups.has(args[0]) && (args.length === 1 || (args.length === 2 && args[1] === '-h'))) parts = [args[0]];
  else {
    let help = false;
    let options = true;
    parts = [];
    for (const arg of args) {
      if (arg === '--') { options = false; continue; }
      const match = options && /^--help(?:=(true|false|1|0|t|f))?$/i.exec(arg);
      if (match) help = !match[1] || /^(true|1|t)$/i.test(match[1]);
      else parts.push(arg);
    }
    if (!help) return null;
  }
  return parts.every((part) => !part.startsWith('-')) ? ['help', '--', ...parts] : null;
};

const BROKER_STATE_PATH = '__LODY_BROKER_STATE_PATH__';
const getBrokerConfig = () => {
  const state = JSON.parse(fs.readFileSync(BROKER_STATE_PATH, 'utf8'));
  if (typeof state?.url !== 'string' || typeof state?.token !== 'string') throw credentialError('broker_state_invalid');
  return state;
};

let capturedContext;
const getContext = () => capturedContext ??= readCredentialContext(fs, BROKER_STATE_PATH, process.env);
const requestBroker = async (endpoint, body, timeoutMs) => {
  const config = getBrokerConfig();
  if (!config) throw credentialError('broker_state_unavailable');
  return await fetch(config.url + endpoint, {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.token },
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
};

const isolatedGhEnv = (env, token) => {
  const isolated = { ...env };
  for (const key of Object.keys(isolated)) if (GITHUB_CREDENTIAL_ENV_KEYS.includes(key.toUpperCase())) delete isolated[key];
  const directory = fs.mkdtempSync(path.join(require('os').tmpdir(), 'lody-gh-auth-'));
  process.on('exit', () => { try { fs.rmSync(directory, { recursive: true, force: true }); } catch {} });
  isolated.GH_CONFIG_DIR = directory;
  isolated.XDG_DATA_HOME = directory;
  isolated.XDG_STATE_HOME = directory;
  isolated.XDG_CACHE_HOME = directory;
  isolated.GH_NO_UPDATE_NOTIFIER = '1';
  isolated.GH_NO_EXTENSION_UPDATE_NOTIFIER = '1';
  isolated.GH_PROMPT_DISABLED = '1';
  injectGhToken(isolated, token);
  return isolated;
};

const MISE_EXECUTABLE_NAMES = ['mise', 'mise.exe'];
const isMiseExecutable = (filePath) =>
  MISE_EXECUTABLE_NAMES.includes(path.basename(toComparablePath(filePath)).toLowerCase());
const resolveIsolatedGhCommand = async (ghCommand, env) => {
  if (!isMiseExecutable(ghCommand)) return ghCommand;
  const result = await runGhCommand(fs.realpathSync.native(ghCommand), ['which', 'gh'], {
    env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000,
  });
  const resolved = result.status === 0 ? result.stdout.trim() : '';
  if (path.isAbsolute(resolved) && isExecutableFile(resolved) && !isMiseExecutable(resolved)) return resolved;
  throw credentialError('gh_shim_unresolved');
};

const readEnvValue = (env, name) => {
  if (Object.hasOwn(env, name)) return env[name];
  if (process.platform !== 'win32') return undefined;
  const upper = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper) return env[key];
  }
  return undefined;
};

async function* ghEnvironments(ghCommand, args) {
  const env = { ...process.env };
  clearManagedTokenEnv(env);
  let isolatedCommand;
  const isolatedGhCommand = () => isolatedCommand ??= resolveIsolatedGhCommand(ghCommand, { ...env });
  const normalizedArgs = normalizeRepoArgs(args);
  const helpArgs = readCredentialFreeArgs(normalizedArgs);
  if (helpArgs) {
    yield { env: isolatedGhEnv(env), command: await isolatedGhCommand(), args: helpArgs, source: 'help', singleAttempt: true };
    return;
  }
  const policy = readCredentialPolicy();
  const authMode = String(readEnvValue(env, 'LODY_GITHUB_AUTH') || '').trim().toLowerCase();
  if (authMode && authMode !== 'auto' && authMode !== 'local') {
    throw credentialError('invalid_auth_mode');
  }
  if (authMode === 'local') {
    if (!policy.allowLocalAuth) throw credentialError('machine_identity_not_allowed');
    yield { env: { ...env }, command: ghCommand, source: 'local', allowLocalAuth: true, singleAttempt: true };
    return;
  }
  if (args[0] === 'auth') {
    if (!policy.allowLocalAuth) throw credentialError('machine_identity_not_allowed');
    yield { env, command: ghCommand, source: 'local', allowLocalAuth: true, singleAttempt: true }; return;
  }
  const target = await readGitHubTarget(normalizedArgs);
  if (target.host !== 'github.com' || !target.repo) {
    diagnostic('personal', 'target', credentialError('repository_required'));
    if (policy.allowLocalAuth) { yield { env, command: ghCommand, source: 'local', allowLocalAuth: true, singleAttempt: true }; return; }
    throw credentialError('repository_required');
  }
  const explicitUserToken = policy.allowLocalAuth ? (readEnvValue(env, 'GH_TOKEN') || readEnvValue(env, 'GITHUB_TOKEN')) : '';
  if (explicitUserToken) {
    const explicitEnv = { ...env };
    explicitEnv.GH_HOST = 'github.com';
    yield { env: explicitEnv, command: ghCommand, source: 'local', target, allowLocalAuth: true, singleAttempt: true };
    return;
  }
  const local = async () => {
    const result = await runGhCommand(ghCommand, ['auth', 'token', '--hostname', target.host], {
      env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw credentialError('local_auth_missing');
    return result.stdout.trim() ? { token: result.stdout.trim() } : null;
  };
  for await (const candidate of githubCredentials(target.repo, policy, local)) {
    const native = candidate.source === 'local';
    const command = native ? ghCommand : await isolatedGhCommand();
    const attemptEnv = native ? { ...env } : isolatedGhEnv(env, candidate.token);
    injectGhToken(attemptEnv, candidate.token);
    attemptEnv.GH_HOST = 'github.com';
    yield { env: attemptEnv, command, source: candidate.source, target, allowLocalAuth: policy.allowLocalAuth };
  }
}

const reportCreatedPullRequest = async (url) => {
  try {
    const response = await requestBroker('/pull-request/report', { contextToken: getContext().contextToken, url }, 2000);
    const body = await response.json();
    if (response.ok && body?.linked === true) {
      console.error('[Lody] Linked ' + url + ' to this Session.');
      return;
    }
  } catch {}
  console.error('[Lody] ' + url + ' was not linked to this Session. It can be linked with lody_session_manage action pr_link.');
};
const createdPullRequestUrl = (stdout) => {
  const matches = stdout.match(/https:[/][/]github[.]com[/][^\s/]+[/][^\s/]+[/]pull[/][0-9]+/g);
  return matches ? matches[matches.length - 1] : null;
};
const isIntegrationPermissionDenied = (stderr) =>
  /Resource not accessible by integration|Integration must have\b/i.test(String(stderr || ''));
// 401/Bad credentials may arrive as 'HTTP 401: ...' (GraphQL) or
// 'non-200 OK status code: 401 Unauthorized ...' (go-gh REST).
const isUnauthorizedFailure = (stderr) =>
  /HTTP 401\b|\b401 Unauthorized\b|Bad credentials/i.test(String(stderr || ''));
const isAuthorizationFailure = (stderr) =>
  /HTTP (401|403)\b|\b(401|403) (Unauthorized|Forbidden)\b|Bad credentials/i.test(String(stderr || ''));
// A rejected personal token otherwise stays cached for minutes. Best-effort,
// bounded, and never allowed to mask gh's own failure or log the token.
const rejectPersonalToken = async (attempt, stderr) => {
  if (attempt?.source !== 'personal' || !attempt.target?.repo || !isUnauthorizedFailure(stderr)) return;
  const token = attempt.env?.GH_TOKEN;
  if (!token) return;
  try {
    await requestBroker('/github-token/reject', {
      repoFullName: attempt.target.repo,
      contextToken: getContext().contextToken,
      invalidatedToken: token,
    }, 2000);
  } catch {}
};
const isIdentityScopedFailure = (stderr) =>
  isAuthorizationFailure(stderr) || /HTTP 404\b|Resource not accessible|Could not resolve to a (Repository|PullRequest|Issue)\b|rate limit|SAML/i.test(String(stderr || ''));
const isIntegrationDeniedRestBody = (stdout) => {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return true;
  try {
    const parsed = JSON.parse(trimmed);
    return Boolean(
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      parsed.number === undefined &&
      parsed.html_url === undefined &&
      typeof parsed.message === 'string' &&
      isIntegrationPermissionDenied(parsed.message)
    );
  } catch {
    return false;
  }
};
const isProvablySingleWriteCommand = (args, normalized) => {
  if (args[0] === 'api') return !args.includes('--paginate') && !args.includes('--cache');
  if (!Object.hasOwn(repoCommandFlags, normalized[0])) return false;
  const parsed = readRepoCommandArgs(normalized);
  if (!parsed || parsed.help) return false;
  const values = parsed.values || {};
  const booleans = parsed.booleans || {};
  if (normalized[0] === 'issue' && parsed.command === 'create') {
    return !values.project && !values.parent && !values['blocked-by'] && !values.blocking && !values.attach && !booleans.web && !booleans.editor;
  }
  if ((normalized[0] === 'issue' || normalized[0] === 'pr') && parsed.command === 'comment') {
    return !values.attach && !booleans['edit-last'] && !booleans['delete-last'] && !booleans.web && !booleans.editor;
  }
  if (normalized[0] === 'label' && ['create', 'edit', 'delete'].includes(parsed.command)) return true;
  if (normalized[0] === 'workflow' && ['run', 'enable', 'disable'].includes(parsed.command)) return true;
  if (normalized[0] === 'run' && ['cancel', 'rerun', 'delete'].includes(parsed.command)) return true;
  if (normalized[0] === 'cache' && parsed.command === 'delete') return !booleans.all;
  return false;
};
const printFailureGuidance = (attempt, stderr) => {
  const targetLabel = attempt.target?.repo ? ' for ' + attempt.target.repo : '';
  const managed = attempt.source === 'personal' || attempt.source === 'app';
  if (managed) {
    console.error('[Lody GitHub] Command failed using Lody-managed ' + attempt.source + ' GitHub App token' + targetLabel + '; no replay because effects may have occurred.');
    if (attempt.allowLocalAuth && (isIntegrationPermissionDenied(stderr) || isAuthorizationFailure(stderr))) {
      console.error('[Lody GitHub] Machine-owner local gh credentials are permitted in this session. To run with your local gh login directly, re-run with: LODY_GITHUB_AUTH=local gh ...');
    }
    return;
  }
  console.error('[Lody GitHub] Command failed using ' + attempt.source + ' credentials' + targetLabel + '; no replay because effects may have occurred.');
};
__LODY_PR_CREATE_SCRIPT__
const main = async () => {
  const ghCommand = resolveRealGhCommand();
  if (!ghCommand) throw credentialError('gh_not_found');
  const args = process.argv.slice(2);
  let pendingIntegrationFailure = null;
  let lastFailureCode = null;
  const failedSources = [];
  try {
    for await (const attempt of ghEnvironments(ghCommand, args)) {
      if (pendingIntegrationFailure && attempt.source !== 'local') {
        printFailureGuidance(pendingIntegrationFailure.attempt, pendingIntegrationFailure.stderr);
        process.exitCode = pendingIntegrationFailure.code;
        return;
      }
      pendingIntegrationFailure = null;
      if (githubDebugEnabled()) console.error('[Lody GitHub] ' + JSON.stringify({ source: attempt.source, stage: 'execute' }));
      const normalizedCreateArgs = normalizeRepoArgs(args);
      const parsedCreate = normalizedCreateArgs[0] === 'pr' ? readRepoCommandArgs(normalizedCreateArgs) : null;
      if ((attempt.source === 'personal' || attempt.source === 'app') && parsedCreate?.command === 'create') {
        const created = await createPrViaRest(attempt.command, attempt.target, parsedCreate, attempt.env, attempt);
        if (created && typeof created === 'object' && created.fallback === 'local') {
          diagnostic(attempt.source, 'execute', credentialError('integration_permission_denied'));
          console.error('[Lody GitHub] Retrying with local gh credentials after GitHub App permission rejection (' + attempt.source + ').');
          pendingIntegrationFailure = { attempt, code: created.code, stderr: created.stderr };
          continue;
        }
        if (created !== null) { process.exitCode = created; return; }
        console.error('[Lody GitHub] Using native gh for this PR creation mode; GitHub may omit App attribution. To preserve it, push the branch first and supply --title, --body/--body-file, --base and --head without fill, web, editor, template, recovery or attachment options.');
      }
      const result = await new Promise(resolve => {
        const child = spawnGh(attempt.command, attempt.args || args, { stdio: ['inherit', 'pipe', 'pipe'], env: attempt.env });
        let output = false;
        let stderr = '';
        let stdout = '';
        child.stdout.on('data', chunk => {
          output = true;
          process.stdout.write(chunk);
          if (parsedCreate?.command === 'create') stdout += String(chunk).slice(0, Math.max(0, 20000 - stdout.length));
        });
        child.stderr.on('data', chunk => { process.stderr.write(chunk); stderr += String(chunk).slice(0, Math.max(0, 20000 - stderr.length)); });
        child.on('error', error => resolve({ error, code: 1, output, stderr }));
        child.on('close', (code, signal) => resolve({ code, signal, output, stderr, stdout }));
      });
      if (result.signal) { process.kill(process.pid, result.signal); return; }
      if (result.code === 0) {
        const createdUrl = parsedCreate?.command === 'create' && attempt.source !== 'help' ? createdPullRequestUrl(result.stdout) : null;
        if (createdUrl) await reportCreatedPullRequest(createdUrl);
        return;
      }
      if (result.error) throw result.error;
      await rejectPersonalToken(attempt, result.stderr);
      lastFailureCode = result.code ?? 1;
      if (attempt.singleAttempt) {
        process.exitCode = lastFailureCode;
        return;
      }
      const singleApi = args[0] === 'api' && !args.includes('graphql') && !args.includes('--paginate') && !args.includes('--cache');
      const integrationDenied = isIntegrationPermissionDenied(result.stderr);
      const rejected = isAuthorizationFailure(result.stderr) || /HTTP 404\b/.test(result.stderr) || integrationDenied;
      const normalized = normalizeRepoArgs(args);
      const readCommands = {
        pr: ['view', 'list', 'status', 'checks', 'diff'],
        issue: ['view', 'list', 'status'],
        repo: ['view', 'list'],
        release: ['view', 'list', 'verify', 'verify-asset'],
        run: ['view', 'list'],
        workflow: ['view', 'list'],
        cache: ['list'],
        label: ['list'],
      };
      const safeRead = (args[0] === 'api' && !args.some(arg => /^(?:-X|-f|-F|--method|--field|--raw-field|--input)/.test(arg)) && !args.includes('graphql')) || readCommands[normalized[0]]?.includes(normalized[1]);
      if (!result.output && ((safeRead && isIdentityScopedFailure(result.stderr)) || (singleApi && rejected))) {
        diagnostic(attempt.source, 'execute', credentialError(rejected ? 'access_denied' : 'command_failed'));
        failedSources.push(attempt.source);
        continue;
      }
      if (safeRead) {
        process.exitCode = lastFailureCode;
        return;
      }
      if (
        !result.output &&
        attempt.source === 'personal' &&
        attempt.allowLocalAuth === true &&
        integrationDenied &&
        isProvablySingleWriteCommand(args, normalized)
      ) {
        diagnostic(attempt.source, 'execute', credentialError('integration_permission_denied'));
        console.error('[Lody GitHub] Retrying with local gh credentials after GitHub App permission rejection (' + attempt.source + ').');
        pendingIntegrationFailure = { attempt, code: result.code ?? 1, stderr: result.stderr };
        continue;
      }
      printFailureGuidance(attempt, result.stderr);
      process.exitCode = lastFailureCode;
      return;
    }
    if (lastFailureCode !== null) {
      process.exitCode = lastFailureCode;
    }
  } catch (error) {
    if (pendingIntegrationFailure && error?.code === 'credentials_exhausted') {
      printFailureGuidance(pendingIntegrationFailure.attempt, pendingIntegrationFailure.stderr);
      process.exitCode = pendingIntegrationFailure.code;
      return;
    }
    if (lastFailureCode !== null && error?.code === 'credentials_exhausted') {
      console.error('[Lody GitHub] The command failed with every GitHub identity available to this session (' + failedSources.join(', ') + '); the gh errors above are the cause.');
      process.exitCode = lastFailureCode;
      return;
    }
    throw error;
  }
};

main().catch((error) => { diagnostic('gh', 'failed', error); process.exitCode = 1; });
"#;
