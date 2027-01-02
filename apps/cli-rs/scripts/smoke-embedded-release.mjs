import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '../../..');
const DEFAULT_BINARY = path.join(
  REPO_ROOT,
  'apps/cli-rs/target/release',
  process.platform === 'win32' ? 'lody.exe' : 'lody'
);
const DEFAULT_NODE_CACHE_DIR = path.join(tmpdir(), 'lody-smoke-node-cache');

const NODE_VERSION = '26.13.0';
const NODE_DISTRIBUTIONS = {
  'linux-arm64': {
    archive: `node-v${NODE_VERSION}-linux-arm64.tar.gz`,
    sha256: '439e9c438acdf6a6ffe47418da709153d66c4bed812e30a473faacb107dd2791',
    nodeRel: ['bin', 'node'],
  },
  'linux-x64': {
    archive: `node-v${NODE_VERSION}-linux-x64.tar.gz`,
    sha256: '5848553868b402d3fabb5b09270649977780a390f832155721025a08b5104455',
    nodeRel: ['bin', 'node'],
  },
  'darwin-arm64': {
    archive: `node-v${NODE_VERSION}-darwin-arm64.tar.gz`,
    sha256: 'd38bd5e5a2ddce6bbb5ce45e46e208337da4d51fffe611e567fd32073d6439f6',
    nodeRel: ['bin', 'node'],
  },
  'darwin-x64': {
    archive: `node-v${NODE_VERSION}-darwin-x64.tar.gz`,
    sha256: '525c9b29bb0263d687de60a4cec0e2a6db876a8eb032369e5795eca71e7c358e',
    nodeRel: ['bin', 'node'],
  },
  'win32-arm64': {
    archive: `node-v${NODE_VERSION}-win-arm64.zip`,
    sha256: 'a9427139595156ef484e1fb08957676e09d4232368dd1743a2a9f93f3d241b14',
    nodeRel: ['node.exe'],
  },
  'win32-x64': {
    archive: `node-v${NODE_VERSION}-win-x64.zip`,
    sha256: 'dcc60d59a0746999f99064a01c020445d54d84228c691cdbf25b49ac3b59150a',
    nodeRel: ['node.exe'],
  },
};

const EXPECTED_EMBEDDED_FILES = [
  'package.json',
  '.lody-ready',
  'lody-preview-worker.mjs',
  'lody-plugin-worker.mjs',
  'cloudflared-worker.js',
  'codex-acp.js',
  'claude-acp.js',
  'devin-acp.js',
  'grok-acp.js',
  'deepseek-acp.js',
  'minimax-acp.js',
  'omp-acp.js',
  'sorbet-control.js',
  'deepseek-agent-presets/standard.yml',
  'deepseek-agent-presets/ptc.yml',
  'deepseek-agent-presets/minimal.yml',
  'deepseek-agent-presets/cordis.yml',
];

function parseArgs(argv) {
  let binary = DEFAULT_BINARY;
  let nodeArchive = null;
  let nodeCacheDir = DEFAULT_NODE_CACHE_DIR;
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--binary') {
      binary = argv[++i];
      if (!binary) throw new Error('--binary requires a path');
    } else if (argv[i] === '--node-archive') {
      nodeArchive = argv[++i];
      if (!nodeArchive) throw new Error('--node-archive requires a path');
    } else if (argv[i] === '--node-cache-dir') {
      nodeCacheDir = argv[++i];
      if (!nodeCacheDir) throw new Error('--node-cache-dir requires a path');
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return {
    binary: path.resolve(binary),
    nodeArchive: nodeArchive ? path.resolve(nodeArchive) : null,
    nodeCacheDir: path.resolve(nodeCacheDir),
  };
}

function currentDistSpec() {
  const key = `${process.platform}-${process.arch}`;
  const spec = NODE_DISTRIBUTIONS[key];
  if (!spec) {
    throw new Error(`Unsupported embedded-release smoke platform: ${key}`);
  }
  return { key, ...spec };
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function verifyArchiveBytes(buffer, expectedSha256, label) {
  const actual = sha256Hex(buffer);
  if (actual !== expectedSha256) {
    throw new Error(`SHA-256 mismatch for ${label}: expected ${expectedSha256}, got ${actual}`);
  }
}

async function acquireVerifiedNodeArchive(spec, { nodeArchive, nodeCacheDir }) {
  if (nodeArchive) {
    if (!existsSync(nodeArchive)) {
      throw new Error(`--node-archive does not exist: ${nodeArchive}`);
    }
    const bytes = readFileSync(nodeArchive);
    verifyArchiveBytes(bytes, spec.sha256, nodeArchive);
    return bytes;
  }

  mkdirSync(nodeCacheDir, { recursive: true });
  const cachedPath = path.join(nodeCacheDir, spec.archive);
  if (existsSync(cachedPath)) {
    const cachedBytes = readFileSync(cachedPath);
    if (sha256Hex(cachedBytes) === spec.sha256) {
      return cachedBytes;
    }
    rmSync(cachedPath, { force: true });
  }

  const urls = [`https://nodejs.org/dist/v${NODE_VERSION}/${spec.archive}`];
  const failures = [];
  for (const url of urls) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!response.ok) {
        failures.push(`${url} -> HTTP ${response.status}`);
        continue;
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      verifyArchiveBytes(bytes, spec.sha256, url);
      const tmpPath = `${cachedPath}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(tmpPath, bytes);
      renameSync(tmpPath, cachedPath);
      return bytes;
    } catch (error) {
      failures.push(`${url} -> ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(
    `Failed to acquire genuine Node ${NODE_VERSION} archive (${spec.archive}):\n${failures.join('\n')}`
  );
}

function hasForbiddenNodeTool(dir) {
  const names =
    process.platform === 'win32'
      ? [
          'node',
          'node.exe',
          'node.cmd',
          'node.bat',
          'node.ps1',
          'npm',
          'npm.cmd',
          'npm.bat',
          'npm.ps1',
          'npx',
          'npx.cmd',
          'npx.bat',
          'npx.ps1',
        ]
      : ['node', 'npm', 'npx'];
  return names.some((name) => existsSync(path.join(dir, name)));
}

function buildNoNodePath(binDir) {
  if (process.platform === 'win32') {
    const rawPath = process.env.PATH ?? process.env.Path ?? '';
    const kept = [];
    for (const dir of rawPath.split(path.delimiter).filter(Boolean)) {
      if (existsSync(dir) && !hasForbiddenNodeTool(dir)) {
        kept.push(dir);
      }
    }
    const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    for (const required of [
      path.join(sysRoot, 'System32'),
      sysRoot,
      path.join(sysRoot, 'System32', 'Wbem'),
    ]) {
      if (
        existsSync(required) &&
        !hasForbiddenNodeTool(required) &&
        !kept.some((entry) => entry.toLowerCase() === required.toLowerCase())
      ) {
        kept.push(required);
      }
    }
    return kept.join(path.delimiter);
  }

  mkdirSync(binDir, { recursive: true });
  const tools = [
    'sh',
    'bash',
    'tar',
    'gzip',
    'gunzip',
    'mkdir',
    'rm',
    'cat',
    'env',
    'ls',
    'uname',
    'sed',
    'grep',
    'git',
    'dirname',
    'basename',
    'sleep',
    'true',
    'tr',
    'cut',
    'awk',
  ];
  const searchDirs = ['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin'];
  for (const tool of tools) {
    const target = searchDirs
      .map((dir) => path.join(dir, tool))
      .find((candidate) => existsSync(candidate));
    if (target) {
      symlinkSync(target, path.join(binDir, tool));
    }
  }
  return binDir;
}

function buildIsolatedEnv({ noNodePath, homeDir, dataDir, locksDir, tempDir, runtimeBaseUrl }) {
  const env = {};
  if (process.platform === 'win32') {
    for (const key of [
      'SystemRoot',
      'WINDIR',
      'ComSpec',
      'PATHEXT',
      'OS',
      'NUMBER_OF_PROCESSORS',
      'PROCESSOR_ARCHITECTURE',
      'SystemDrive',
    ]) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const appData = path.join(homeDir, 'AppData', 'Roaming');
    const localAppData = path.join(homeDir, 'AppData', 'Local');
    mkdirSync(appData, { recursive: true });
    mkdirSync(localAppData, { recursive: true });
    env.USERPROFILE = homeDir;
    env.APPDATA = appData;
    env.LOCALAPPDATA = localAppData;
    env.TEMP = tempDir;
    env.TMP = tempDir;
  } else {
    if (process.env.LANG) env.LANG = process.env.LANG;
    if (process.env.LC_ALL) env.LC_ALL = process.env.LC_ALL;
    env.TMPDIR = tempDir;
  }
  env.PATH = noNodePath;
  env.HOME = homeDir;
  env.LODY_DATA_DIR = dataDir;
  env.LODY_LOCKS_DIR = locksDir;
  env.LODY_RUNTIME_BASE_URL = runtimeBaseUrl;
  // A system proxy can intercept the loopback mirror even with an empty shell environment.
  env.NO_PROXY = '127.0.0.1,localhost,::1';

  for (const dir of noNodePath.split(path.delimiter).filter(Boolean)) {
    if (existsSync(dir) && hasForbiddenNodeTool(dir)) {
      throw new Error(`No-Node smoke PATH leaked a forbidden directory entry: ${dir}`);
    }
  }

  const directProbeTools =
    process.platform === 'win32' ? ['node', 'node.exe', 'npm', 'npx'] : ['node', 'npm', 'npx'];
  for (const tool of directProbeTools) {
    const probe = spawnSync(tool, ['--version'], { env, encoding: 'utf8' });
    if (!probe.error || probe.error.code !== 'ENOENT') {
      throw new Error(
        `No-Node smoke PATH leaked ${tool} (status=${probe.status}, error=${probe.error?.code})`
      );
    }
  }
  if (process.platform === 'win32') {
    for (const tool of ['node', 'npm', 'npx']) {
      const cmdProbe = spawnSync('cmd.exe', ['/d', '/c', `${tool} --version`], {
        env,
        encoding: 'utf8',
      });
      if (cmdProbe.error) {
        throw new Error(
          `Failed to verify cmd.exe no-Node probe for ${tool}: ${cmdProbe.error.message}`
        );
      }
      if (cmdProbe.status === 0) {
        throw new Error(
          `No-Node smoke PATH resolved ${tool} via cmd.exe/PATHEXT: ${cmdProbe.stdout}`
        );
      }
    }
  }
  return env;
}

function readDaemonFailureContext(dataDir) {
  if (!dataDir) return '';
  const parts = [];
  const metaPath = path.join(dataDir, 'run', 'daemon.json');
  if (existsSync(metaPath)) {
    try {
      parts.push(`daemon.json: ${readFileSync(metaPath, 'utf8').trim()}`);
    } catch {}
  }
  const logsDir = path.join(dataDir, 'logs');
  if (existsSync(logsDir)) {
    try {
      const files = readdirSync(logsDir)
        .filter((f) => f.endsWith('.log') || f.endsWith('.jsonl'))
        .sort();
      const latest = files.at(-1);
      if (latest) {
        const lines = readFileSync(path.join(logsDir, latest), 'utf8')
          .trim()
          .split('\n')
          .slice(-25);
        parts.push(`log(${latest}):\n${lines.join('\n')}`);
      }
    } catch {}
  }
  return parts.length > 0 ? `\n${parts.join('\n')}` : '';
}

async function runLody(binary, args, env, timeoutMs = 60_000) {
  const startedAt = Date.now();
  return await new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let exitState = null;
    let settled = false;
    let pipeHangTimer = null;

    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));

    const finishErr = async (reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(overallTimer);
      if (pipeHangTimer) clearTimeout(pipeHangTimer);
      try {
        if (exitState === null) child.kill('SIGKILL');
      } catch {}
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      const diag = readDaemonFailureContext(env?.LODY_DATA_DIR);
      let stateProbe = '';
      try {
        const metaPath = env?.LODY_DATA_DIR
          ? path.join(env.LODY_DATA_DIR, 'run', 'daemon.json')
          : null;
        if (metaPath && existsSync(metaPath)) {
          const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
          if (meta?.socketPath) {
            const probe = await Promise.race([
              daemonIpcRequest(meta.socketPath, 'GET', '/state', meta.token),
              new Promise((_, rej) =>
                setTimeout(() => rej(new Error('node /state probe timed out after 3s')), 3000)
              ),
            ]);
            stateProbe = `\nnode /state probe: status=${probe.status} body=${probe.body}`;
          }
        }
      } catch (probeErr) {
        stateProbe = `\nnode /state probe error: ${probeErr instanceof Error ? probeErr.message : String(probeErr)}`;
      }
      reject(
        new Error(
          `lody ${args.join(' ')} ${reason} (exit=${JSON.stringify(exitState)}, elapsedMs=${Date.now() - startedAt}):\nstdout: ${stdout}\nstderr: ${stderr}${diag}${stateProbe}`
        )
      );
    };

    const overallTimer = setTimeout(() => {
      void finishErr(`timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    child.once('error', (err) => {
      void finishErr(`spawn error (${err.code ?? err.message})`);
    });

    child.once('exit', (code, signal) => {
      exitState = { code, signal, atMs: Date.now() - startedAt };
      pipeHangTimer = setTimeout(() => {
        void finishErr('exited but stdio pipes remained open for 3000ms');
      }, 3000);
    });

    child.once('close', (code, signal) => {
      if (settled) return;
      clearTimeout(overallTimer);
      if (pipeHangTimer) clearTimeout(pipeHangTimer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      const effectiveCode = code ?? exitState?.code ?? null;
      if (effectiveCode !== 0) {
        settled = true;
        const diag = readDaemonFailureContext(env?.LODY_DATA_DIR);
        reject(
          new Error(
            `lody ${args.join(' ')} failed (code=${effectiveCode}, signal=${signal}):\nstdout: ${stdout}\nstderr: ${stderr}${diag}`
          )
        );
        return;
      }
      settled = true;
      resolve(stdout.trim());
    });
  });
}

function daemonIpcRequest(socketPath, method, reqPath, token, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = {};
    if (token) headers['x-lody-local-token'] = token;
    if (payload !== null) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      {
        socketPath,
        path: reqPath,
        method,
        headers,
        timeout: 60_000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error(`Daemon IPC timeout for ${method} ${reqPath}`)));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function parseControlEnvelope(raw) {
  const parsed = JSON.parse(raw);
  if (Array.isArray(parsed.responses) && parsed.responses.length > 0) {
    return parsed.responses;
  }
  return [parsed];
}

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Expected TCP address'));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function allocateClosedPort() {
  const probe = http.createServer();
  const port = await listenServer(probe);
  await closeServer(probe);
  return port;
}

function verifyGenuineManagedNode(dataDir, spec) {
  const runtimeDir = path.join(dataDir, 'runtimes', 'node', spec.sha256);
  const nodeBin = path.join(runtimeDir, ...spec.nodeRel);
  const readyMarker = path.join(runtimeDir, '.lody-ready');
  if (!existsSync(nodeBin)) {
    throw new Error(`Managed Node executable missing after cold start: ${nodeBin}`);
  }
  if (!existsSync(readyMarker)) {
    throw new Error(`Managed Node .lody-ready marker missing: ${readyMarker}`);
  }
  const st = lstatSync(nodeBin);
  if (st.isSymbolicLink()) {
    throw new Error(`Managed Node must be a real extracted binary, not a symlink: ${nodeBin}`);
  }
  if (st.size < 1_000_000) {
    throw new Error(
      `Managed Node size (${st.size} bytes) is implausibly small; wrapper scripts are disallowed: ${nodeBin}`
    );
  }
  const header = readFileSync(nodeBin).subarray(0, 4);
  if (header[0] === 0x23 && header[1] === 0x21) {
    throw new Error(
      `Managed Node starts with '#!' shebang, indicating a wrapper script: ${nodeBin}`
    );
  }
  if (process.platform === 'win32' && (header[0] !== 0x4d || header[1] !== 0x5a)) {
    throw new Error(`Expected PE executable header ('MZ') for ${nodeBin}`);
  }
  if (
    process.platform === 'linux' &&
    !(header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46)
  ) {
    throw new Error(`Expected ELF executable header for ${nodeBin}`);
  }
  const ver = spawnSync(nodeBin, ['--version'], { encoding: 'utf8', timeout: 10_000 });
  if (ver.error || ver.status !== 0) {
    throw new Error(
      `Managed Node failed to execute --version: ${ver.error?.message ?? ver.stderr}`
    );
  }
  const trimmed = ver.stdout.trim();
  if (trimmed !== `v${NODE_VERSION}`) {
    throw new Error(`Expected managed Node v${NODE_VERSION}, got '${trimmed}' at ${nodeBin}`);
  }
  return nodeBin;
}

/**
 * Pure JS runtime launched directly by embedded `minimax-acp.js` via `process.execPath`
 * (managed Node v26.13.0), avoiding any shell/cmd wrapper or host Node dependency.
 */
function writeMockMinimaxRuntimeScript(scriptPath, tracePath) {
  const script = `import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const TRACE_PATH = ${JSON.stringify(tracePath)};

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\\n');
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false },
        authMethods: [],
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: 'mcode-smoke-acp-1' },
    });
    return;
  }
  if (msg.method === 'session/prompt') {
    const record = {
      pid: process.pid,
      execPath: process.execPath,
      version: process.version,
      argv: process.argv.slice(1),
      sessionId: msg.params?.sessionId ?? null,
    };
    appendFileSync(TRACE_PATH, JSON.stringify(record) + '\\n');
    const sessionId = msg.params?.sessionId ?? 'mcode-smoke-acp-1';
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: \`MINIMAX_AGENT_OK version=\${process.version} exec=\${process.execPath}\`,
          },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn' },
    });
    return;
  }
  if (msg.id !== undefined && msg.id !== null) {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`;
  writeFileSync(scriptPath, script);
}

function verifyEmbeddedJsBundle(dataDir) {
  const jsRoot = path.join(dataDir, 'runtimes', 'js');
  if (!existsSync(jsRoot)) {
    throw new Error(`Missing unpacked JS runtime directory: ${jsRoot}`);
  }
  const dirs = readdirSync(jsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (dirs.length !== 1) {
    throw new Error(`Expected 1 JS bundle digest directory under ${jsRoot}, got ${dirs.length}`);
  }
  const bundleDir = path.join(jsRoot, dirs[0].name);
  for (const rel of EXPECTED_EMBEDDED_FILES) {
    const target = path.join(bundleDir, rel);
    if (!existsSync(target) || statSync(target).size === 0) {
      throw new Error(`Missing or empty embedded JS asset in ${bundleDir}: ${rel}`);
    }
  }
  return bundleDir;
}

async function waitForHandledAssistantText(
  socketPath,
  token,
  workspaceId,
  sessionId,
  timeoutMs = 45_000
) {
  const deadline = Date.now() + timeoutMs;
  let lastBody = '';
  while (Date.now() < deadline) {
    const res = await daemonIpcRequest(socketPath, 'POST', '/session-control', token, {
      type: 'session/history',
      workspaceId,
      sessionId,
    });
    lastBody = res.body;
    if (res.status === 200) {
      const frames = parseControlEnvelope(res.body);
      const history = frames.find((frame) => Array.isArray(frame?.items));
      const items = history?.items ?? [];
      const userTurnFailed = items.find((item) => item.role === 'user' && item.status === 'failed');
      if (userTurnFailed) {
        throw new Error(`Session ${sessionId} turn failed: ${res.body}`);
      }
      const assistant = items.find((item) => item.role === 'assistant');
      const handledUser = items.find((item) => item.role === 'user' && item.status === 'handled');
      const text = (assistant?.items ?? [])
        .filter((block) => block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n');
      if (handledUser && text.includes('MINIMAX_AGENT_OK')) {
        return text;
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(
    `Timed out waiting for handled MiniMax ACP response on ${sessionId}. Last history: ${lastBody}`
  );
}

async function exercisePreviewOnSession(
  controlSocketPath,
  token,
  workspaceId,
  sessionId,
  previewPort,
  previewServerState
) {
  const statusRes = await daemonIpcRequest(controlSocketPath, 'POST', '/session-control', token, {
    type: 'session/preview-status',
    workspaceId,
    sessionId,
  });
  if (statusRes.status !== 200) {
    throw new Error(`session/preview-status failed (${statusRes.status}): ${statusRes.body}`);
  }
  const statusFrames = parseControlEnvelope(statusRes.body);
  if (!statusFrames.some((f) => f.type === 'session/preview-status_response' && f.success)) {
    throw new Error(`Unexpected preview-status response: ${statusRes.body}`);
  }

  const hitsBefore = previewServerState.hits;
  const reportRes = await daemonIpcRequest(controlSocketPath, 'POST', '/session-control', token, {
    type: 'session/preview-candidate-report',
    workspaceId,
    sessionId,
    target: { protocol: 'http', host: '127.0.0.1', port: previewPort, path: '/' },
  });
  if (reportRes.status !== 200) {
    throw new Error(
      `session/preview-candidate-report failed (${reportRes.status}): ${reportRes.body}`
    );
  }
  const reportFrames = parseControlEnvelope(reportRes.body);
  const candidateResp = reportFrames.find(
    (f) => f.type === 'session/preview-candidate-report_response'
  );
  if (!candidateResp?.success || candidateResp?.candidate?.status !== 'available') {
    throw new Error(`Expected available preview candidate response, got: ${reportRes.body}`);
  }
  if (previewServerState.hits <= hitsBefore) {
    throw new Error(
      `Preview worker reported candidate available without hitting local HTTP server (${previewServerState.hits} <= ${hitsBefore})`
    );
  }
}

async function waitForPidExit(pid, timeoutMs = 5_000) {
  if (typeof pid !== 'number' || pid <= 0) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err && typeof err === 'object' && err.code === 'ESRCH') return true;
      return true;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

export async function runSmoke({
  binary = DEFAULT_BINARY,
  nodeArchive = null,
  nodeCacheDir = DEFAULT_NODE_CACHE_DIR,
} = {}) {
  if (!existsSync(binary)) {
    throw new Error(`Release binary not found: ${binary}`);
  }
  const distSpec = currentDistSpec();
  const nodeArchiveBytes = await acquireVerifiedNodeArchive(distSpec, {
    nodeArchive,
    nodeCacheDir,
  });

  const workDir = mkdtempSync(path.join(tmpdir(), 'lody-smoke-'));
  const standaloneDir = path.join(workDir, 'standalone');
  const standaloneBin = path.join(standaloneDir, path.basename(binary));
  const noNodeBinDir = path.join(workDir, 'no-node-bin');
  const homeDir = path.join(workDir, 'home');
  const dataDir = path.join(workDir, 'data');
  const locksDir = path.join(workDir, 'locks');
  const tempDir = path.join(workDir, 'tmp');
  const projectDir = path.join(workDir, 'project');
  const mockMcodePath = path.join(workDir, 'mock-mcode.mjs');
  const mcodeTracePath = path.join(workDir, 'mock-mcode-trace.ndjson');

  for (const dir of [standaloneDir, homeDir, dataDir, locksDir, tempDir, projectDir]) {
    mkdirSync(dir, { recursive: true });
  }
  copyFileSync(binary, standaloneBin);
  if (process.platform !== 'win32') {
    chmodSync(standaloneBin, 0o755);
  }
  if (readdirSync(standaloneDir).length !== 1) {
    throw new Error(`Standalone directory must contain only the single binary: ${standaloneDir}`);
  }

  const noNodePath = buildNoNodePath(noNodeBinDir);
  writeMockMinimaxRuntimeScript(mockMcodePath, mcodeTracePath);

  const expectedMirrorPath = `/api/runtimes/node/${NODE_VERSION}/${distSpec.archive}`;
  let mirrorHits = 0;
  let mirrorActive = true;
  const mirrorServer = http.createServer((req, res) => {
    if (!mirrorActive || req.url !== expectedMirrorPath || req.method !== 'GET') {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    mirrorHits += 1;
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': nodeArchiveBytes.length,
    });
    res.end(nodeArchiveBytes);
  });
  const mirrorPort = await listenServer(mirrorServer);
  const mirrorBaseUrl = `http://127.0.0.1:${mirrorPort}`;

  const previewServerState = { hits: 0 };
  const previewServer = http.createServer((req, res) => {
    previewServerState.hits += 1;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body>Lody Preview Smoke OK</body></html>');
  });
  const previewPort = await listenServer(previewServer);

  const smokeEnv = buildIsolatedEnv({
    noNodePath,
    homeDir,
    dataDir,
    locksDir,
    tempDir,
    runtimeBaseUrl: mirrorBaseUrl,
  });
  const trackedDaemonPids = new Set();

  try {
    await runLody(standaloneBin, ['--version'], smokeEnv);
    await runLody(standaloneBin, ['--help'], smokeEnv);

    await runLody(standaloneBin, ['daemon', 'start'], smokeEnv);
    const daemonMeta = JSON.parse(readFileSync(path.join(dataDir, 'run', 'daemon.json'), 'utf8'));
    if (!daemonMeta?.controlSocketPath || !daemonMeta?.socketPath || !daemonMeta?.pid) {
      throw new Error(`daemon.json missing expected sockets or pid: ${JSON.stringify(daemonMeta)}`);
    }
    trackedDaemonPids.add(daemonMeta.pid);
    const statusJson = JSON.parse(
      await runLody(standaloneBin, ['daemon', 'status', '--json'], smokeEnv)
    );
    if (statusJson.pid !== daemonMeta.pid) {
      throw new Error(`Unexpected daemon status pid: ${JSON.stringify(statusJson)}`);
    }

    const stateRes = await daemonIpcRequest(
      daemonMeta.socketPath,
      'GET',
      '/state',
      daemonMeta.token
    );
    if (stateRes.status !== 200) {
      throw new Error(`GET /state failed (${stateRes.status}): ${stateRes.body}`);
    }
    const machineId = JSON.parse(stateRes.body)?.machineId;
    if (!machineId) {
      throw new Error(`GET /state missing machineId: ${stateRes.body}`);
    }

    await runLody(standaloneBin, ['project', 'add', projectDir, '--json'], smokeEnv);
    await runLody(standaloneBin, ['project', 'list', '--json'], smokeEnv);
    const sessionList = JSON.parse(
      await runLody(standaloneBin, ['session', 'list', '--json'], smokeEnv)
    );
    const workspaceId = sessionList.workspaceId;
    if (!workspaceId) {
      throw new Error(`Missing workspaceId in session list: ${JSON.stringify(sessionList)}`);
    }

    if (existsSync(path.join(dataDir, 'runtimes', 'node'))) {
      throw new Error('Managed Node runtime directory must not be pre-seeded before cold start');
    }

    const saveAgentRes = await daemonIpcRequest(
      daemonMeta.controlSocketPath,
      'POST',
      '/machine-rpc',
      daemonMeta.token,
      {
        method: 'machine/agent-config',
        machineId,
        workspaceId,
        params: {
          action: 'save',
          operationId: '00000000-0000-4000-8000-000000000201',
          expectedRevision: null,
          config: {
            id: 'cfg-minimax-smoke',
            machineId,
            name: 'Smoke MiniMax',
            cliType: 'builtin',
            agentType: 'minimax',
            env: {
              MINIMAX_CODE_PATH: mockMcodePath,
            },
          },
        },
      }
    );
    if (saveAgentRes.status !== 200 || !JSON.parse(saveAgentRes.body)?.result?.outcome?.ok) {
      throw new Error(
        `Failed to save builtin minimax agent config (${saveAgentRes.status}): ${saveAgentRes.body}`
      );
    }

    const coldSessionId = 'smoke-minimax-cold-1';
    const createColdRes = await daemonIpcRequest(
      daemonMeta.controlSocketPath,
      'POST',
      '/session-control',
      daemonMeta.token,
      {
        type: 'session/create',
        workspaceId,
        sessionId: coldSessionId,
        userTurnId: 'turn-smoke-cold-1',
        acpSessionConfig: {
          cliType: 'builtin',
          agentType: 'minimax',
          agentConfigId: 'cfg-minimax-smoke',
          prompt: 'Verify genuine managed Node cold start',
        },
      }
    );
    if (createColdRes.status !== 200) {
      throw new Error(
        `Cold session/create failed (${createColdRes.status}): ${createColdRes.body}`
      );
    }

    const coldAgentText = await waitForHandledAssistantText(
      daemonMeta.controlSocketPath,
      daemonMeta.token,
      workspaceId,
      coldSessionId
    );
    await exercisePreviewOnSession(
      daemonMeta.controlSocketPath,
      daemonMeta.token,
      workspaceId,
      coldSessionId,
      previewPort,
      previewServerState
    );

    const managedNodePath = verifyGenuineManagedNode(dataDir, distSpec);
    const managedNodeRealPath = realpathSync(managedNodePath);
    if (
      !coldAgentText.includes(`version=v${NODE_VERSION}`) ||
      (!coldAgentText.includes(managedNodePath) && !coldAgentText.includes(managedNodeRealPath))
    ) {
      throw new Error(
        `MiniMax agent did not execute on expected managed Node (${managedNodeRealPath}): ${coldAgentText}`
      );
    }
    if (mirrorHits !== 1) {
      throw new Error(`Expected exactly 1 cold Node archive download, got ${mirrorHits}`);
    }
    const bundleDir = verifyEmbeddedJsBundle(dataDir);

    const coldNodeStat = statSync(managedNodePath);
    await runLody(standaloneBin, ['daemon', 'stop'], smokeEnv);
    await waitForPidExit(daemonMeta.pid);
    mirrorActive = false;
    await closeServer(mirrorServer);
    const offlinePort = await allocateClosedPort();
    const offlineEnv = {
      ...smokeEnv,
      LODY_RUNTIME_BASE_URL: `http://127.0.0.1:${offlinePort}`,
      HTTPS_PROXY: `http://127.0.0.1:${offlinePort}`,
      HTTP_PROXY: `http://127.0.0.1:${offlinePort}`,
    };

    writeFileSync(path.join(bundleDir, 'lody-preview-worker.mjs'), '');
    writeFileSync(path.join(bundleDir, 'lody-plugin-worker.mjs'), '');
    writeFileSync(path.join(bundleDir, 'minimax-acp.js'), '');
    writeFileSync(path.join(bundleDir, 'omp-acp.js'), '');
    rmSync(path.join(bundleDir, '.lody-ready'), { force: true });

    await runLody(standaloneBin, ['daemon', 'start'], offlineEnv);
    const offlineMeta = JSON.parse(readFileSync(path.join(dataDir, 'run', 'daemon.json'), 'utf8'));
    if (typeof offlineMeta?.pid === 'number') trackedDaemonPids.add(offlineMeta.pid);

    const offlineSessionId = 'smoke-minimax-offline-2';
    const createOfflineRes = await daemonIpcRequest(
      offlineMeta.controlSocketPath,
      'POST',
      '/session-control',
      offlineMeta.token,
      {
        type: 'session/create',
        workspaceId,
        sessionId: offlineSessionId,
        userTurnId: 'turn-smoke-offline-2',
        acpSessionConfig: {
          cliType: 'builtin',
          agentType: 'minimax',
          agentConfigId: 'cfg-minimax-smoke',
          prompt: 'Verify offline managed Node reuse and JS bundle recovery',
        },
      }
    );
    if (createOfflineRes.status !== 200) {
      throw new Error(
        `Offline session/create failed (${createOfflineRes.status}): ${createOfflineRes.body}`
      );
    }

    const offlineAgentText = await waitForHandledAssistantText(
      offlineMeta.controlSocketPath,
      offlineMeta.token,
      workspaceId,
      offlineSessionId
    );
    await exercisePreviewOnSession(
      offlineMeta.controlSocketPath,
      offlineMeta.token,
      workspaceId,
      offlineSessionId,
      previewPort,
      previewServerState
    );

    verifyEmbeddedJsBundle(dataDir);
    if (
      !offlineAgentText.includes(`version=v${NODE_VERSION}`) ||
      (!offlineAgentText.includes(managedNodePath) &&
        !offlineAgentText.includes(managedNodeRealPath))
    ) {
      throw new Error(
        `Offline MiniMax agent did not reuse managed Node (${managedNodeRealPath}): ${offlineAgentText}`
      );
    }
    const traces = readFileSync(mcodeTracePath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    if (traces.length < 2) {
      throw new Error(
        `Expected >= 2 MiniMax ACP runtime traces (cold + offline), got ${traces.length}`
      );
    }
    for (const trace of traces) {
      if (
        trace.version !== `v${NODE_VERSION}` ||
        realpathSync(trace.execPath) !== managedNodeRealPath
      ) {
        throw new Error(
          `Unexpected MiniMax runtime Node execution trace: ${JSON.stringify(trace)}`
        );
      }
    }
    if (mirrorHits !== 1) {
      throw new Error(
        `Offline phase must reuse cached Node without hitting mirror (hits=${mirrorHits})`
      );
    }
    const offlineNodeStat = statSync(managedNodePath);
    if (
      offlineNodeStat.ino !== coldNodeStat.ino ||
      offlineNodeStat.mtimeMs !== coldNodeStat.mtimeMs
    ) {
      throw new Error(
        `Managed Node binary changed during offline phase (cold mtime=${coldNodeStat.mtimeMs}, offline mtime=${offlineNodeStat.mtimeMs})`
      );
    }

    await runLody(standaloneBin, ['daemon', 'stop'], offlineEnv);
    await waitForPidExit(offlineMeta.pid);
    console.log(
      `Smoke verification passed for ${binary} (${distSpec.key}, managed Node v${NODE_VERSION} at ${managedNodePath}, preview + minimax offline reuse verified)`
    );
  } finally {
    await Promise.all([closeServer(mirrorServer), closeServer(previewServer)]);
    try {
      const daemonPath = path.join(dataDir, 'run', 'daemon.json');
      if (existsSync(daemonPath)) {
        try {
          const meta = JSON.parse(readFileSync(daemonPath, 'utf8'));
          if (typeof meta?.pid === 'number') trackedDaemonPids.add(meta.pid);
        } catch {}
        spawnSync(standaloneBin, ['daemon', 'stop'], {
          env: smokeEnv,
          timeout: 10_000,
          windowsHide: true,
        });
      }
      for (const pid of trackedDaemonPids) {
        const exited = await waitForPidExit(pid, 3_000);
        if (!exited) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {}
          await waitForPidExit(pid, 1_000);
        }
      }
    } catch {}
    rmSync(workDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runSmoke(parseArgs(process.argv));
}
