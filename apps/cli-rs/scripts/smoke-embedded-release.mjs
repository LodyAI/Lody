#!/usr/bin/env node
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '../../..');
const DEFAULT_BINARY = path.join(
  REPO_ROOT,
  'apps/cli-rs/target/release',
  process.platform === 'win32' ? 'lody.exe' : 'lody'
);

const NODE_ARCHIVE_SHA256 = {
  'linux-arm64': '439e9c438acdf6a6ffe47418da709153d66c4bed812e30a473faacb107dd2791',
  'linux-x64': '5848553868b402d3fabb5b09270649977780a390f832155721025a08b5104455',
  'darwin-arm64': 'd38bd5e5a2ddce6bbb5ce45e46e208337da4d51fffe611e567fd32073d6439f6',
  'darwin-x64': '525c9b29bb0263d687de60a4cec0e2a6db876a8eb032369e5795eca71e7c358e',
};

const EXPECTED_EMBEDDED_FILES = [
  'package.json',
  '.lody-ready',
  'lody-preview-worker.mjs',
  'cloudflared-worker.js',
  'codex-acp.js',
  'claude-acp.js',
  'devin-acp.js',
  'grok-acp.js',
  'deepseek-acp.js',
  'minimax-acp.js',
  'deepseek-agent-presets/standard.yml',
  'deepseek-agent-presets/ptc.yml',
  'deepseek-agent-presets/minimal.yml',
  'deepseek-agent-presets/cordis.yml',
];

function parseArgs(argv) {
  let binary = DEFAULT_BINARY;
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--binary') {
      binary = argv[++i];
      if (!binary) throw new Error('--binary requires a path');
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return { binary: path.resolve(binary) };
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function buildNoNodePath(binDir) {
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
    for (const dir of searchDirs) {
      const candidate = path.join(dir, tool);
      if (existsSync(candidate)) {
        const dest = path.join(binDir, tool);
        if (!existsSync(dest)) symlinkSync(candidate, dest);
        break;
      }
    }
  }
  for (const forbidden of ['node', 'npx', 'npm']) {
    const probe = spawnSync(forbidden, ['--version'], {
      env: { PATH: binDir },
      encoding: 'utf8',
    });
    if (probe.error?.code !== 'ENOENT') {
      throw new Error(`Expected ${forbidden} to be absent from isolated PATH ${binDir}`);
    }
  }
}

function runLody(binary, args, env) {
  const res = spawnSync(binary, args, { env, encoding: 'utf8', timeout: 30_000 });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(
      `lody ${args.join(' ')} failed (${res.status}):\nstdout: ${res.stdout}\nstderr: ${res.stderr}`
    );
  }
  return res.stdout.trim();
}

function unixHttpPost(socketPath, reqPath, token, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        socketPath,
        path: reqPath,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          ...(token ? { 'x-lody-local-token': token } : {}),
        },
      },
      (res) => {
        let chunks = '';
        res.setEncoding('utf8');
        res.on('data', (d) => {
          chunks += d;
        });
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: chunks });
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(30_000, () => req.destroy(new Error(`Unix HTTP timeout for ${reqPath}`)));
    req.write(payload);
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

function seedManagedNodeWrapper(dataDir) {
  const key = `${process.platform}-${process.arch}`;
  const sha = NODE_ARCHIVE_SHA256[key];
  if (!sha) throw new Error(`Unsupported smoke host platform: ${key}`);
  const runtimeDir = path.join(dataDir, 'runtimes', 'node', sha);
  const nodeBin = path.join(runtimeDir, 'bin', 'node');
  const npxScript = path.join(runtimeDir, 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js');
  mkdirSync(path.dirname(nodeBin), { recursive: true });
  mkdirSync(path.dirname(npxScript), { recursive: true });
  writeFileSync(nodeBin, `#!/bin/sh\nexec ${shellQuote(process.execPath)} "$@"\n`);
  chmodSync(nodeBin, 0o755);
  writeFileSync(npxScript, "console.log('npx-smoke');\n");
  writeFileSync(path.join(runtimeDir, '.lody-ready'), `${sha}\n`);
  return { sha, nodeBin };
}

function writeStubAcpScript(scriptPath) {
  const script = `#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s\\n' "$line" | sed -n 's/.*"id":\\([0-9][0-9]*\\).*/\\1/p')
  method=$(printf '%s\\n' "$line" | sed -n 's/.*"method":"\\([^"]*\\)".*/\\1/p')
  case "$method" in
    initialize)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false}}}\\n' "$id"
      ;;
    session/new)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"smoke-acp-1"}}\\n' "$id"
      ;;
    session/prompt)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\\n' "$id"
      ;;
  esac
done
`;
  writeFileSync(scriptPath, script);
  chmodSync(scriptPath, 0o755);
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

export async function runSmoke({ binary = DEFAULT_BINARY } = {}) {
  if (!existsSync(binary)) {
    throw new Error(`Release binary not found: ${binary}`);
  }
  const workDir = mkdtempSync(path.join(tmpdir(), 'lody-smoke-'));
  const standaloneDir = path.join(workDir, 'standalone');
  const standaloneBin = path.join(standaloneDir, path.basename(binary));
  const noNodeBinDir = path.join(workDir, 'no-node-bin');
  const homeDir = path.join(workDir, 'home');
  const dataDir = path.join(workDir, 'data');
  const locksDir = path.join(workDir, 'locks');
  const projectDir = path.join(workDir, 'project');
  const stubAcpPath = path.join(workDir, 'stub-acp.sh');

  mkdirSync(standaloneDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(locksDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  copyFileSync(binary, standaloneBin);
  chmodSync(standaloneBin, 0o755);
  if (readdirSync(standaloneDir).length !== 1) {
    throw new Error(`Standalone directory must contain only the single binary: ${standaloneDir}`);
  }

  buildNoNodePath(noNodeBinDir);
  writeStubAcpScript(stubAcpPath);
  writeFileSync(path.join(projectDir, 'README.md'), 'smoke\n');

  const smokeEnv = {
    PATH: noNodeBinDir,
    HOME: homeDir,
    USER: 'lody-smoke',
    LODY_DATA_DIR: dataDir,
    LODY_LOCKS_DIR: locksDir,
    NO_PROXY: '127.0.0.1,localhost,::1',
    no_proxy: '127.0.0.1,localhost,::1',
  };

  try {
    runLody(standaloneBin, ['--version'], smokeEnv);
    runLody(standaloneBin, ['--help'], smokeEnv);

    runLody(standaloneBin, ['daemon', 'start'], smokeEnv);
    const daemonMeta = JSON.parse(readFileSync(path.join(dataDir, 'run', 'daemon.json'), 'utf8'));
    if (!daemonMeta?.controlSocketPath || !daemonMeta?.pid) {
      throw new Error('daemon.json missing controlSocketPath or pid');
    }
    const statusJson = JSON.parse(runLody(standaloneBin, ['daemon', 'status', '--json'], smokeEnv));
    if (statusJson.pid !== daemonMeta.pid) {
      throw new Error(`Unexpected daemon status pid: ${JSON.stringify(statusJson)}`);
    }

    runLody(standaloneBin, ['project', 'add', projectDir, '--json'], smokeEnv);
    runLody(standaloneBin, ['project', 'list', '--json'], smokeEnv);
    const sessionList = JSON.parse(runLody(standaloneBin, ['session', 'list', '--json'], smokeEnv));
    const workspaceId = sessionList.workspaceId;
    if (!workspaceId) {
      throw new Error(`Missing workspaceId in session list: ${JSON.stringify(sessionList)}`);
    }

    seedManagedNodeWrapper(dataDir);

    const sessionId = 'smoke-preview-1';
    const createRes = await unixHttpPost(
      daemonMeta.controlSocketPath,
      '/session-control',
      daemonMeta.token,
      {
        type: 'session/create',
        workspaceId,
        sessionId,
        userTurnId: 'turn-smoke-1',
        acpSessionConfig: {
          cliType: 'custom',
          agentType: 'custom-acp',
          customAcp: { command: stubAcpPath, args: [] },
          prompt: 'smoke',
        },
      }
    );
    if (createRes.status !== 200) {
      throw new Error(`session/create failed (${createRes.status}): ${createRes.body}`);
    }

    const previewRes = await unixHttpPost(
      daemonMeta.controlSocketPath,
      '/session-control',
      daemonMeta.token,
      {
        type: 'session/preview-status',
        workspaceId,
        sessionId,
      }
    );
    if (previewRes.status !== 200) {
      throw new Error(`session/preview-status failed (${previewRes.status}): ${previewRes.body}`);
    }
    const previewFrames = parseControlEnvelope(previewRes.body);
    if (!previewFrames.some((f) => f.type === 'session/preview-status_response' && f.success)) {
      throw new Error(`Unexpected preview-status response: ${previewRes.body}`);
    }
    const bundleDir = verifyEmbeddedJsBundle(dataDir);

    runLody(standaloneBin, ['daemon', 'stop'], smokeEnv);

    writeFileSync(path.join(bundleDir, 'lody-preview-worker.mjs'), '');
    rmSync(path.join(bundleDir, '.lody-ready'), { force: true });

    runLody(standaloneBin, ['daemon', 'start'], smokeEnv);
    const restartedMeta = JSON.parse(
      readFileSync(path.join(dataDir, 'run', 'daemon.json'), 'utf8')
    );
    const recoveredRes = await unixHttpPost(
      restartedMeta.controlSocketPath,
      '/session-control',
      restartedMeta.token,
      {
        type: 'session/preview-status',
        workspaceId,
        sessionId,
      }
    );
    if (recoveredRes.status !== 200) {
      throw new Error(
        `Recovered session/preview-status failed (${recoveredRes.status}): ${recoveredRes.body}`
      );
    }
    const recoveredFrames = parseControlEnvelope(recoveredRes.body);
    if (!recoveredFrames.some((f) => f.type === 'session/preview-status_response' && f.success)) {
      throw new Error(`Unexpected recovered preview-status response: ${recoveredRes.body}`);
    }
    verifyEmbeddedJsBundle(dataDir);

    runLody(standaloneBin, ['daemon', 'stop'], smokeEnv);
    console.log(
      `Smoke verification passed for ${binary} (embedded JS unpacked to ${bundleDir} without system Node)`
    );
  } finally {
    try {
      const daemonPath = path.join(dataDir, 'run', 'daemon.json');
      if (existsSync(daemonPath)) {
        spawnSync(standaloneBin, ['daemon', 'stop'], { env: smokeEnv, timeout: 10_000 });
        try {
          const meta = JSON.parse(readFileSync(daemonPath, 'utf8'));
          if (typeof meta?.pid === 'number') process.kill(meta.pid, 'SIGKILL');
        } catch {}
      }
    } catch {}
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { binary } = parseArgs(process.argv);
  await runSmoke({ binary });
}
