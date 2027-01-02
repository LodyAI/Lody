// Runs only against a staged release, with an isolated data directory.
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);
const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lody-native-probe-'));
try {
  const Database = require('better-sqlite3');
  const db = new Database(path.join(directory, 'probe.sqlite3'));
  try {
    db.exec("create table probe(value text); insert into probe values ('ok')");
    if (db.prepare('select value from probe').get().value !== 'ok')
      throw new Error('SQLite probe failed');
  } finally {
    db.close();
  }
  if (typeof require('@lydell/node-pty').spawn !== 'function')
    throw new Error('PTY binding unavailable');
  require('@loro-dev/roost-node/native');
  const { LoroDoc } = require('loro-crdt');
  const doc = new LoroDoc();
  doc.getText('probe').insert(0, 'ok');
  if (doc.getText('probe').toString() !== 'ok') throw new Error('Loro WASM probe failed');
  const sorbetIndexUrl = import.meta.resolve('@sorbetai/acp');
  const sorbetStdioEntry = fileURLToPath(new URL('./stdio-cli.js', sorbetIndexUrl));
  const sorbetManifestPath = path.resolve(
    path.dirname(fileURLToPath(sorbetIndexUrl)),
    '..',
    'package.json'
  );
  const sorbetManifest = JSON.parse(await fs.readFile(sorbetManifestPath, 'utf8'));
  const sorbetRoot = path.dirname(sorbetManifestPath);
  const sorbetKoffiDir = path.join(sorbetRoot, 'node_modules', 'koffi');
  const sorbetKoromixDir = path.join(sorbetRoot, 'node_modules', '@koromix');
  const stagingRoot = path.dirname(fileURLToPath(import.meta.url));
  const cliKoffiDir = path.join(stagingRoot, 'node_modules', 'koffi');
  const cliKoromixDir = path.join(stagingRoot, 'node_modules', '@koromix');
  const nodeExecutable = globalThis[Symbol.for('lody.sea.context')]?.nodePath ?? process.execPath;
  if (process.platform === 'win32') {
    if (process.arch !== 'ia32') {
      const koffiNodePath = path.join(
        sorbetKoromixDir,
        `koffi-win32-${process.arch}`,
        `win32_${process.arch}`,
        'koffi.node'
      );
      await fs.access(path.join(sorbetKoffiDir, 'index.js'));
      await fs.access(koffiNodePath);
      const koffiProbe = execFileSync(
        nodeExecutable,
        [
          '--input-type=module',
          '-e',
          `import { createRequire } from 'node:module';
           const req = createRequire(${JSON.stringify(path.join(sorbetRoot, 'dist', 'index.js'))});
           if (typeof req('koffi').load !== 'function') throw new Error('koffi CJS load missing');
           const { default: koffi } = await import(${JSON.stringify(pathToFileURL(path.join(sorbetKoffiDir, 'index.js')).href)});
           koffi.load('kernel32.dll');
           process.stdout.write('ok');`,
        ],
        { encoding: 'utf8', timeout: 20000 }
      ).trim();
      if (koffiProbe !== 'ok') {
        throw new Error(`Sorbet Windows koffi probe failed: ${koffiProbe}`);
      }
      await fs.access(path.join(cliKoffiDir, 'index.js'));
      await fs.access(
        path.join(cliKoromixDir, `koffi-win32-${process.arch}`, `win32_${process.arch}`, 'koffi.node')
      );
      const cliKoffiProbe = execFileSync(
        nodeExecutable,
        [
          '--input-type=module',
          '-e',
          `import { createRequire } from 'node:module';
           const req = createRequire(${JSON.stringify(path.join(stagingRoot, 'package.json'))});
           const koffi = req('koffi');
           if (typeof koffi.load !== 'function') throw new Error('koffi CJS load missing');
           koffi.load('kernel32.dll');
           process.stdout.write('ok');`,
        ],
        { encoding: 'utf8', timeout: 20000 }
      ).trim();
      if (cliKoffiProbe !== 'ok') {
        throw new Error(`CLI Windows koffi probe failed: ${cliKoffiProbe}`);
      }
    }
  } else {
    for (const unexpected of [sorbetKoffiDir, sorbetKoromixDir, cliKoffiDir, cliKoromixDir]) {
      const exists = await fs
        .access(unexpected)
        .then(() => true)
        .catch(() => false);
      if (exists) {
        throw new Error(`Unexpected Windows koffi artifact in non-win32 SEA stage: ${unexpected}`);
      }
    }
  }
  const sorbetVersion = execFileSync(nodeExecutable, [sorbetStdioEntry, '--version'], {
    encoding: 'utf8',
    timeout: 20000,
  }).trim();
  if (sorbetVersion !== sorbetManifest.version) {
    throw new Error(
      `Sorbet probe version mismatch: expected ${sorbetManifest.version}, got ${sorbetVersion}`
    );
  }
  const sorbetDataDir = path.join(directory, 'sorbet-data');
  const sorbetWorkDir = path.join(directory, 'sorbet-work');
  await fs.mkdir(sorbetDataDir, { recursive: true });
  await fs.mkdir(sorbetWorkDir, { recursive: true });
  const sorbetProxyOutcome = await new Promise((resolve, reject) => {
    const child = spawn(nodeExecutable, [sorbetStdioEntry, '--standalone', '--no-session-title'], {
      cwd: sorbetWorkDir,
      env: {
        ...process.env,
        HOME: directory,
        SORBET_DATA_DIR: sorbetDataDir,
        SORBET_OBSERVABILITY_RECORDING: 'false',
        SORBET_OBSERVABILITY_CONFIG: '',
        HTTP_PROXY: 'http://127.0.0.1:7890',
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: 'localhost,127.0.0.1',
        NODE_PATH: '',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let initResponse;
    let settled = false;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      if (!settled) {
        settled = true;
        reject(new Error(`Timed out waiting for Sorbet proxy initialize:\n${stderr}`));
      }
    }, 30_000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      let newlineIndex;
      while ((newlineIndex = stdout.indexOf('\n')) !== -1) {
        const line = stdout.slice(0, newlineIndex).trim();
        stdout = stdout.slice(newlineIndex + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 1) {
            initResponse = msg;
            child.stdin.end();
          }
        } catch {}
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve({ code, stderr, initResponse });
    });
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientCapabilities: {} },
      })}\n`
    );
  });
  const sorbetProxyInitOk =
    sorbetProxyOutcome.code === 0 &&
    sorbetProxyOutcome.initResponse?.result?.agentInfo?.name === 'sorbet-acp' &&
    sorbetProxyOutcome.initResponse?.result?.agentInfo?.version === sorbetManifest.version;
  const sorbetHostSandboxUnavailable =
    (process.platform === 'linux' || process.platform === 'win32') &&
    sorbetProxyOutcome.stderr.includes('Required OS sandbox is unavailable') &&
    !/^\s*TypeError:/m.test(sorbetProxyOutcome.stderr);
  if (!sorbetProxyInitOk && !sorbetHostSandboxUnavailable) {
    throw new Error(
      `Sorbet proxy ACP initialize failed (exit ${String(sorbetProxyOutcome.code)}):\n${sorbetProxyOutcome.stderr}`
    );
  }
  const worker = new Worker(new URL('./__managed-probe-worker.mjs', import.meta.url), {
    workerData: { directory },
  });
  await new Promise((resolve, reject) => {
    let ready = false;
    worker.once('message', (value) => {
      ready = value === 'ok';
    });
    worker.once('error', reject);
    worker.once('exit', (code) =>
      code === 0 && ready ? resolve() : reject(new Error('Native Worker probe failed'))
    );
  });
  console.log(
    JSON.stringify({ ok: true, node: process.versions.node, napi: process.versions.napi })
  );
} finally {
  await fs.rm(directory, { recursive: true, force: true });
}
