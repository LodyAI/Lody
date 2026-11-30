import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { appUsesNativeWorkspaceMeta, createIsolatedEnvironment } from './electron-harness.js';

void describe('Electron harness environment', () => {
  void it('inherits the Xvfb display authorization without leaking unrelated variables', () => {
    const env = createIsolatedEnvironment(
      { NODE_ENV: 'test' },
      {
        DISPLAY: ':99',
        LODY_E2E_SHOW_WINDOW: '1',
        LODY_PRIVATE_VALUE: 'excluded',
        XAUTHORITY: '/tmp/xvfb-auth',
      }
    );

    assert.deepEqual(env, {
      DISPLAY: ':99',
      LODY_E2E_SHOW_WINDOW: '1',
      XAUTHORITY: '/tmp/xvfb-auth',
      NODE_ENV: 'test',
    });
  });
});

void describe('the app under test decides native Workspace Meta', () => {
  const withEnv = (env: Record<string, string | undefined>, run: () => void) => {
    const saved = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
    for (const [name, value] of Object.entries(env))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    try {
      run();
    } finally {
      for (const [name, value] of Object.entries(saved))
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
  };

  void it('reads the app config a run launches the app with, over this process', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-e2e-app-config-'));
    try {
      const config = join(dir, 'app-config.json');
      writeFileSync(config, JSON.stringify({ env: { LODY_NATIVE_WORKSPACE_META: '1' }, args: [] }));
      withEnv({ LODY_E2E_APP_CONFIG: config, LODY_NATIVE_WORKSPACE_META: undefined }, () =>
        assert.equal(appUsesNativeWorkspaceMeta(), true)
      );
      writeFileSync(config, JSON.stringify({ env: { LODY_NATIVE_WORKSPACE_META: '0' }, args: [] }));
      withEnv({ LODY_E2E_APP_CONFIG: config, LODY_NATIVE_WORKSPACE_META: '1' }, () =>
        assert.equal(appUsesNativeWorkspaceMeta(), false)
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it('falls back to the forwarded variable without an app config', () => {
    withEnv({ LODY_E2E_APP_CONFIG: undefined, LODY_NATIVE_WORKSPACE_META: '1' }, () =>
      assert.equal(appUsesNativeWorkspaceMeta(), true)
    );
    withEnv({ LODY_E2E_APP_CONFIG: undefined, LODY_NATIVE_WORKSPACE_META: undefined }, () =>
      assert.equal(appUsesNativeWorkspaceMeta(), false)
    );
  });
});
