// Peer for selfhost_e2e_chat_turns. The parent owns the test server, CA and home.
// Never pass the pairing offer on argv, in environment variables or through logs.
import { execFile } from 'node:child_process';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDevBuildOptions, devBuildDirectory } from '../../cli/scripts/dev-build.mjs';
import { type DaemonHandle, startDaemon, waitUntil } from './harness.mts';
import { chat, control, openWorkspace } from './local-workspace-lib.mts';

const input = createInterface({ input: process.stdin, terminal: false });
// Created now, because lines that arrive without a reader are lost.
const lines = input[Symbol.asyncIterator]();
const controller = new AbortController();
const stopped = new Promise<void>((resolve) =>
  input.once('close', () => {
    controller.abort();
    resolve();
  })
);
const home = process.env.HOME!;
assert.ok(process.env.LODY_E2E === '1' && process.env.LODY_DATA_DIR === join(home, 'd'));
const dataDir = process.env.LODY_DATA_DIR!;
const rustBin = process.env.LODY_PARITY_RUST_BIN;
const buildDir = rustBin ? undefined : mkdtempSync(join(devBuildDirectory, 'pair-'));
const rustEnv = {
  LODY_E2EE_DEV_CUSTODY: '1',
  LODY_CA_BUNDLE: process.env.SSL_CERT_FILE!,
};
async function pairRust(bin: string, offer: string) {
  writeFileSync(join(dataDir, 'machine-id'), process.env.LODY_MACHINE_ID! + '\n');
  const receipt = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      bin,
      ['machine', 'pair', '--offer', '-', '--json'],
      {
        env: { ...process.env, ...rustEnv },
        timeout: 60000,
        signal: controller.signal,
      },
      (err, stdout) => (err ? reject(new Error('Rust machine pairing failed')) : resolve(stdout))
    );
    child.stdin!.end(offer);
  });
  const { reference } = JSON.parse(receipt);
  assert.ok(typeof reference === 'string' && reference.split('/').length === 2);
  return { reference, workspaceId: reference.split('/')[1] };
}
async function pairNode(buildDir: string, offer: string) {
  const require = createRequire(new URL('../../cli/package.json', import.meta.url));
  await require('esbuild').build({
    ...createDevBuildOptions(),
    entryPoints: { pair: fileURLToPath(new URL('./mobile-roost-pair.mts', import.meta.url)) },
    outdir: buildDir,
    sourcemap: false,
  });
  const { pair } = await import(pathToFileURL(join(buildDir, 'pair.js')).href);
  return pair(offer, AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]));
}
async function setupRust(daemon: DaemonHandle, machineId: string, workspaceId: string) {
  const { journeyDeps } = await import('./e2ee-rig.mts');
  const acpBin = join(home, 'scripted');
  writeFileSync(
    acpBin,
    '#!/bin/sh\nexec "$LODY_SCRIPTED_ACP_BIN" --event-log "$HOME/events.jsonl" "$@"\n',
    { mode: 0o700 }
  );
  const { localProjectId } = await journeyDeps.setupMachineProjectAndScriptedAcp({
    rig: {
      workspaceId,
      acpBin,
      sandbox: { root: home },
      rng: { hex: (n: number) => randomBytes(n).toString('hex') },
    },
    run: daemon.runInfo,
    machineId,
    configId: 'mobile-roost-agent',
  });
  writeFileSync(join(home, 'project-id'), localProjectId);
}
async function setupNode(daemon: DaemonHandle, machineId: string, workspaceId: string) {
  const project = join(home, 'project');
  mkdirSync(project);
  const added = await waitUntil(
    async () => {
      const result = await daemon.projectControl({
        type: 'local-project/add',
        machineId,
        rootPath: project,
        workspace: workspaceId,
      });
      if (result.json?.error === 'workspace_not_found') throw new Error(result.json?.message);
      return result;
    },
    'paired workspace mounted',
    15000,
    250
  );
  assert.ok(added.json?.ok, JSON.stringify(added.json?.error));
  const saved = await daemon.machineRpc({
    workspaceId,
    machineId,
    method: 'machine/agent-config',
    params: {
      action: 'save',
      operationId: randomUUID(),
      expectedRevision: null,
      config: {
        id: 'mobile-roost-agent',
        machineId,
        cliType: 'custom',
        agentType: 'scripted-acp',
        name: 'Scripted ACP',
        description: 'Mobile encrypted Roost test',
        env: {},
        customAcp: {
          command: process.env.LODY_SCRIPTED_ACP_BIN,
          args: ['--event-log', join(home, 'events.jsonl')],
        },
      },
    },
  });
  assert.ok(
    saved.json?.result?.outcome?.ok,
    JSON.stringify(saved.json?.error ?? saved.json?.result?.outcome?.error)
  );
  writeFileSync(join(home, 'project-id'), added.json.result.localProjectId);
}
const start = (pairedWorkspace?: string) =>
  startDaemon({
    target: rustBin ? 'rust' : 'node',
    rustBin,
    platform: 'cloud',
    tmpRoot: home,
    homeDir: home,
    dataDir,
    nodeEntry: join(devBuildDirectory, 'index.js'),
    pairedWorkspace,
    extraEnv: {
      ...(rustBin ? { ...rustEnv, LODY_SCRIPTED_ACP_BIN: process.env.LODY_SCRIPTED_ACP_BIN! } : {}),
      LODY_NATIVE_E2EE: '1',
      LODY_NATIVE_WORKSPACE_META: '1',
      LODY_LORO_STREAMS_WS_ENABLED: 'false',
      LODY_MACHINE_ID: process.env.LODY_MACHINE_ID!,
      LODY_AUTH_URL: process.env.LODY_AUTH_URL!,
      LODY_AUTH_SITE_URL: process.env.LODY_AUTH_SITE_URL!,
      LODY_SERVER_URL: process.env.LODY_SERVER_URL!,
      LODY_LORO_STREAMS_BASE_URL: process.env.LODY_LORO_STREAMS_BASE_URL!,
    },
  });
/** Gate 6 of specs/local-workspaces.zh.md: the machine was used without the cloud before. */
async function useLocally(prompt: string) {
  const daemon = await start();
  try {
    const directory = join(home, 'My notes');
    const { workspaceId } = await control(daemon, { type: 'create', directory, name: 'My notes' });
    const local = await openWorkspace(daemon, workspaceId);
    const sessions: string[] = [];
    for (const backend of ['loro', 'roost'] as const)
      sessions.push(await chat(local, backend, prompt));
    return { workspaceId, sessions };
  } finally {
    await daemon.stop({ preserveTmp: true });
  }
}
async function moveToCloud(
  daemon: DaemonHandle,
  { workspaceId, sessions }: Awaited<ReturnType<typeof useLocally>>,
  targetWorkspaceId: string
) {
  await control(daemon, { type: 'move', workspaceId, targetWorkspaceId });
  await waitUntil(
    async () => {
      const { workspaces } = await control(daemon, { type: 'list' });
      return !workspaces.some((ws: any) => ws.workspaceId === workspaceId);
    },
    'the local workspace to move',
    25_000
  );
  writeFileSync(join(home, 'moved'), sessions.join('\n'));
}
try {
  const localPrompt = process.env.LODY_E2E_LOCAL_PROMPT;
  const used = localPrompt ? await useLocally(localPrompt) : undefined;
  const { value: offer } = await lines.next();
  assert.ok(offer && !controller.signal.aborted);
  const { reference, workspaceId } = rustBin
    ? await pairRust(rustBin, offer)
    : await pairNode(buildDir!, offer);
  const daemon = await start(reference);
  try {
    assert.equal(daemon.machineId, process.env.LODY_MACHINE_ID);
    const machineId = daemon.machineId;
    const setup = rustBin ? setupRust : setupNode;
    await setup(daemon, machineId, workspaceId);
    if (used) await moveToCloud(daemon, used, workspaceId);
    await Promise.race([
      stopped,
      new Promise<never>((_, reject) =>
        daemon.child.once('exit', () => reject(new Error('paired daemon exited')))
      ),
    ]);
  } finally {
    // Rust owns this TempDir and reads the final ACP log after the peer exits.
    await daemon.stop({ preserveTmp: true });
  }
} finally {
  if (buildDir) rmSync(buildDir, { recursive: true, force: true });
  input.close();
}
