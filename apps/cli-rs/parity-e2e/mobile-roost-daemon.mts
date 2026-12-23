// Peer for selfhost_e2e_chat_turns. The parent owns the test server, CA and home.
// Never pass the pairing offer on argv, in environment variables or through logs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDevBuildOptions, devBuildDirectory } from '../../cli/scripts/dev-build.mjs';
import { startDaemon, waitUntil } from './harness.mts';

const input = createInterface({ input: process.stdin, terminal: false });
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
const buildDir = mkdtempSync(join(devBuildDirectory, 'pair-'));
try {
  const { value: offer } = await input[Symbol.asyncIterator]().next();
  assert.ok(offer && !controller.signal.aborted);
  const require = createRequire(new URL('../../cli/package.json', import.meta.url));
  await require('esbuild').build({
    ...createDevBuildOptions(),
    entryPoints: { pair: fileURLToPath(new URL('./mobile-roost-pair.mts', import.meta.url)) },
    outdir: buildDir,
    sourcemap: false,
  });
  const { pair } = await import(pathToFileURL(join(buildDir, 'pair.js')).href);
  const { reference, workspaceId } = await pair(
    offer,
    AbortSignal.any([controller.signal, AbortSignal.timeout(60000)])
  );
  const daemon = await startDaemon({
    target: 'node',
    platform: 'cloud',
    tmpRoot: home,
    homeDir: home,
    dataDir,
    nodeEntry: join(devBuildDirectory, 'index.js'),
    pairedWorkspace: reference,
    extraEnv: {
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
  try {
    assert.equal(daemon.machineId, process.env.LODY_MACHINE_ID);
    const machineId = daemon.machineId;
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
  rmSync(buildDir, { recursive: true, force: true });
  input.close();
}
