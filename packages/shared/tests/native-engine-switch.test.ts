import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyNativeEngineSwitch,
  writeNativeEngineRemote,
  writeNativeEngineSetting,
} from '../src/node/native-engine-switch';

describe('native engine switch', () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lody-native-switch-'));
    path = join(dir, 'native-engine.json');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('starts from the stored setting, and an environment variable overrides it', () => {
    expect(applyNativeEngineSwitch({}, path)).toEqual({
      workspaceMeta: false,
      encrypted: false,
      source: 'default',
    });
    writeNativeEngineSetting(path, true);
    const fromSetting: NodeJS.ProcessEnv = {};
    expect(applyNativeEngineSwitch(fromSetting, path)).toEqual({
      workspaceMeta: true,
      encrypted: true,
      source: 'setting',
    });
    expect(fromSetting).toMatchObject({ LODY_NATIVE_WORKSPACE_META: '1', LODY_NATIVE_E2EE: '1' });

    const developer: NodeJS.ProcessEnv = { LODY_NATIVE_WORKSPACE_META: '0' };
    expect(applyNativeEngineSwitch(developer, path)).toEqual({
      workspaceMeta: false,
      encrypted: false,
      source: 'environment',
    });
  });

  it('keeps a launched daemon on the switch main resolved, even after the setting changes', () => {
    writeNativeEngineSetting(path, true);
    const main: NodeJS.ProcessEnv = { HOME: '/home/user' };
    applyNativeEngineSwitch(main, path);
    writeNativeEngineSetting(path, false);
    // The daemon inherits main's environment; the new setting waits for the next start.
    const daemon = { ...main };
    expect(applyNativeEngineSwitch(daemon, path)).toEqual({
      workspaceMeta: true,
      encrypted: true,
      source: 'setting',
    });
    expect(applyNativeEngineSwitch({}, path).workspaceMeta).toBe(false);
  });

  it('turns the engine off when the remote switch says so, over the setting and the environment', () => {
    writeNativeEngineSetting(path, true);
    const developer = { LODY_NATIVE_WORKSPACE_META: '1', LODY_NATIVE_E2EE: '1' };
    writeNativeEngineRemote(path, true);
    // Each start re-reads the cached value, so an offline start stays off.
    for (const env of [{}, { ...developer }]) {
      const started: NodeJS.ProcessEnv = env;
      expect(applyNativeEngineSwitch(started, path)).toEqual({
        workspaceMeta: false,
        encrypted: false,
        source: 'remote',
      });
      expect(started).toMatchObject({ LODY_NATIVE_WORKSPACE_META: '0', LODY_NATIVE_E2EE: '0' });
    }

    writeNativeEngineRemote(path, false);
    expect(applyNativeEngineSwitch({}, path)).toMatchObject({
      workspaceMeta: true,
      source: 'setting',
    });
    expect(applyNativeEngineSwitch({ ...developer }, path).source).toBe('environment');
  });

  it('reads a malformed file as no setting', () => {
    writeFileSync(path, '{not json');
    expect(applyNativeEngineSwitch({}, path).source).toBe('default');
  });
});
