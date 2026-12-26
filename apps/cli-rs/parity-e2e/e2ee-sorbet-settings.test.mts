import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { register } from '../../cli/node_modules/tsx/dist/esm/api/index.mjs';
register({ tsconfig: fileURLToPath(new URL('../../cli/tsconfig.json', import.meta.url)) });

import { journeyDeps, sendEncryptedRpc, waitForDaemonUnlocked } from './e2ee-rig.mts';
import { spawnRustDaemon } from './e2ee-e2e-lib.mts';
import { DataPlaneTestClient, Flock, REPO_ROOT } from './harness.mts';

test(
  'the owner manages Sorbet on another machine of an encrypted workspace',
  { timeout: 120_000 },
  async () => {
    const rig = await journeyDeps.createRig('e2ee-sorbet', 'sorbet-settings-v1');
    const nameCanary = `CANARY_SORBET_${rig.rng.hex(8)}`;
    rig.cloud.registerCanary('CANARY_SORBET_NAME', nameCanary);
    try {
      const machineId = rig.ownerMachineId;
      const dataDir = join(rig.sandbox.dataDir, 'daemon');
      mkdirSync(dataDir, { recursive: true });
      const daemon = await spawnRustDaemon({
        sandbox: rig.sandbox,
        cloudUrl: rig.cloud.baseUrl,
        dataDir,
        binaryPath: rig.rustBin,
        devCustody: true,
        extraEnv: {
          LODY_LORO_STREAMS_WS_ENABLED: 'true',
          LODY_SORBET_STDIO_ENTRY: join(
            REPO_ROOT,
            'apps/cli/node_modules/@sorbetai/acp/dist/stdio-cli.js'
          ),
        },
        credentials: {
          userId: rig.accountId,
          cliToken: rig.cliToken,
          email: 'owner@lody.local',
          machineId,
        },
      });
      const run = daemon.runInfo;
      const { machineDeviceId } = await journeyDeps.pairDaemonWithElectronMain({
        rig,
        run,
        machineId,
      });
      await waitForDaemonUnlocked(rig, journeyDeps, daemon, run);
      const rpc = (method: string, params: Record<string, unknown>) =>
        sendEncryptedRpc(rig, journeyDeps, machineId, machineDeviceId, method, params, 0, {
          signIntent: true,
        });

      const configId = 'cfg-sorbet';
      const dp = new DataPlaneTestClient(run.dataPlaneSocketPath, run.token);
      await dp.connect();
      try {
        const caps = await journeyDeps.waitFor(async () => {
          const snap = await dp.join(rig.workspaceId, `meta-${rig.rng.hex(3)}`, { scope: 'meta' });
          const meta = new Flock('sorbet-caps');
          if (snap.payload?.bundle) meta.importJson(snap.payload.bundle);
          const found = meta.get(['m', `machine-${machineId}`, 'protocolCapabilities']) as any;
          return found?.sorbetProvidersRemote ? found : null;
        });
        assert.deepEqual(
          [
            caps.sorbetCredentialsRemote,
            caps.sorbetProvidersRemote,
            caps.sorbetHostSettingsRemote,
            caps.sorbetPluginsRemote,
          ],
          [2, 3, 4, 1]
        );
        assert.equal(caps.sorbetRemoteRpc, undefined);
      } finally {
        await dp.close();
      }
      await journeyDeps.waitFor(async () => {
        const saved = await journeyDeps.udsRequest(run, '/machine-rpc', {
          method: 'POST',
          control: true,
          body: {
            workspaceId: rig.workspaceId,
            machineId,
            method: 'machine/agent-config',
            params: {
              action: 'save',
              operationId: randomUUID(),
              expectedRevision: null,
              config: {
                id: configId,
                machineId,
                cliType: 'builtin',
                agentType: 'sorbet',
                name: 'Sorbet',
                env: {},
              },
            },
          },
        });
        return saved.status === 200 && saved.data?.ok && saved.data.result?.outcome?.ok
          ? saved.data
          : null;
      });

      const provider = {
        name: nameCanary,
        protocol: 'openai-responses',
        baseUrl: 'https://endpoint.invalid/v1',
        models: [],
      };
      // The owner's own Settings page uses the local socket, also in encrypted workspaces.
      const local = await journeyDeps.waitFor(async () => {
        const { data } = await journeyDeps.udsRequest(run, '/machine-rpc', {
          method: 'POST',
          control: true,
          body: {
            method: 'sorbet/providers-list',
            machineId,
            workspaceId: rig.workspaceId,
            params: { configId },
          },
        });
        return data?.ok ? data.result : null;
      });
      assert.deepEqual(local, { type: 'sorbet/providers-list', providers: [] });

      const created = await rpc('sorbet/providers-create', { configId, provider });
      assert.equal(created.status, 'success', JSON.stringify(created));
      const listed = await rpc('sorbet/providers-list', { configId });
      assert.deepEqual(listed.payload.providers, [
        { ...provider, id: created.payload.provider.id },
      ]);
      const settings = await rpc('sorbet/host-settings-update', {
        patch: { permissionModeCeiling: 'ask' },
      });
      assert.equal(settings.payload.settings.permissionModeCeiling, 'ask');
      const patch = { discovery: { piUser: false } };
      const plugins = await rpc('sorbet/plugins-config-update', { patch });
      assert.deepEqual(plugins.payload?.config, patch, JSON.stringify(plugins));
      const scanned = await rpc('sorbet/plugins-scan', { skipPiPreflight: true });
      assert.deepEqual(scanned.payload?.scan?.config, patch);
      await journeyDeps.assertZeroLeaks(rig, [], 'sorbet settings');
    } finally {
      await rig.sandbox.close();
    }
  }
);
