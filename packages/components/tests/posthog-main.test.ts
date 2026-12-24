import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { gunzipSync } from 'node:zlib';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fixture = vi.hoisted(() => ({ local: false, localWorkspaces: false, userData: '' }));
vi.mock('../../../apps/electron/node_modules/electron', () => ({
  app: { getVersion: () => '1.0.0', getPath: () => fixture.userData },
}));
vi.mock('../../../apps/electron/src/main/platform', () => ({
  isLocalPlatform: () => fixture.local,
}));
vi.mock('../../../apps/electron/src/main/app-server-cutover-switch', () => ({
  localWorkspacesAvailable: () => fixture.localWorkspaces,
}));
let server: Server;
let bodies: unknown[];
beforeEach(async () => {
  vi.resetModules();
  fixture.local = false;
  fixture.localWorkspaces = false;
  fixture.userData = await mkdtemp(join(tmpdir(), 'lody-telemetry-main-'));
  vi.stubEnv('LODY_DATA_DIR', fixture.userData);
  bodies = [];
  server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks);
      bodies.push(
        JSON.parse(
          (request.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString()
        )
      );
      response.setHeader('content-type', 'application/json');
      response.end('{}');
    })().catch((error: Error) => response.destroy(error));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing listener');
  vi.stubEnv('VITE_PUBLIC_POSTHOG_KEY', 'synthetic-key');
  vi.stubEnv('VITE_PUBLIC_POSTHOG_HOST', `http://127.0.0.1:${address.port}`);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(fixture.userData, { recursive: true, force: true });
});
it('sends a redacted main exception through the real SDK by default and honors opt-out', async () => {
  const { captureElectronMainException } =
    await import('../../../apps/electron/src/main/posthog-error-reporting');
  const { writeUsageSharing } = await import('@lody/shared/node/usage-sharing');
  await captureElectronMainException(new RangeError('PRIVATE_MESSAGE'), {
    component: 'PRIVATE_COMPONENT',
    extra: {
      source: 'unhandledRejection',
      error_code: 'forbidden',
      nested: { path: 'PRIVATE_PATH' },
    },
  });
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toMatchObject({
    batch: [
      {
        properties: {
          $process_person_profile: false,
          platform: 'electron',
          $exception_list: [{ type: 'RangeError', value: 'forbidden' }],
        },
      },
    ],
  });
  expect(JSON.stringify(bodies)).not.toContain('PRIVATE_');

  writeUsageSharing(false);
  await captureElectronMainException(new Error('after opt-out'));
  expect(bodies).toHaveLength(1);
});
it('keeps local main telemetry and its install-id file disabled', async () => {
  fixture.local = true;
  const { captureElectronMainException } =
    await import('../../../apps/electron/src/main/posthog-error-reporting');
  await captureElectronMainException(new Error('PRIVATE_LOCAL'));
  expect(bodies).toEqual([]);
  expect(await readdir(fixture.userData)).toEqual([]);
});
it('reports nothing before sign-in where the app works without an account', async () => {
  fixture.localWorkspaces = true;
  const { captureElectronMainException, setErrorReportingSignedIn } =
    await import('../../../apps/electron/src/main/posthog-error-reporting');
  await captureElectronMainException(new Error('PRIVATE_SIGNED_OUT'));
  expect(bodies).toEqual([]);

  setErrorReportingSignedIn(() => true);
  await captureElectronMainException(new Error('signed in'));
  expect(bodies).toHaveLength(1);
});
