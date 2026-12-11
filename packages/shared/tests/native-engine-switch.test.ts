import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyNativeEngineSwitch,
  readNativeEngineSwitchState,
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

  it('keeps non-Nightly channels off by default and ignores stored Nightly settings', () => {
    writeNativeEngineSetting(path, true);
    const stable: NodeJS.ProcessEnv = {};
    expect(applyNativeEngineSwitch(stable, path)).toEqual({
      workspaceMeta: false,
      encrypted: false,
      source: 'default',
    });
    expect(stable).toMatchObject({ LODY_NATIVE_WORKSPACE_META: '0', LODY_NATIVE_E2EE: '0' });
    expect(
      applyNativeEngineSwitch({ LODY_NATIVE_WORKSPACE_META: '1', LODY_NATIVE_E2EE: '1' }, path)
    ).toEqual({ workspaceMeta: true, encrypted: true, source: 'environment' });
  });

  it('defaults Nightly to on, lets local settings turn it off/on, and gives env vars highest precedence', () => {
    const nightlyOptions = { settingEnables: true, defaultEnabled: true };

    const nightlyDefault: NodeJS.ProcessEnv = {};
    expect(applyNativeEngineSwitch(nightlyDefault, path, nightlyOptions)).toEqual({
      workspaceMeta: true,
      encrypted: true,
      source: 'default',
    });
    expect(nightlyDefault).toMatchObject({
      LODY_NATIVE_WORKSPACE_META: '1',
      LODY_NATIVE_E2EE: '1',
    });

    writeNativeEngineSetting(path, false);
    const optedOut: NodeJS.ProcessEnv = {};
    expect(applyNativeEngineSwitch(optedOut, path, nightlyOptions)).toEqual({
      workspaceMeta: false,
      encrypted: false,
      source: 'setting',
    });
    expect(optedOut).toMatchObject({ LODY_NATIVE_WORKSPACE_META: '0', LODY_NATIVE_E2EE: '0' });

    const envForcedOn: NodeJS.ProcessEnv = {
      LODY_NATIVE_WORKSPACE_META: '1',
      LODY_NATIVE_E2EE: '1',
    };
    expect(applyNativeEngineSwitch(envForcedOn, path, nightlyOptions)).toEqual({
      workspaceMeta: true,
      encrypted: true,
      source: 'environment',
    });

    writeNativeEngineSetting(path, true);
    const optedBackIn: NodeJS.ProcessEnv = {};
    expect(applyNativeEngineSwitch(optedBackIn, path, nightlyOptions)).toEqual({
      workspaceMeta: true,
      encrypted: true,
      source: 'setting',
    });

    const envForcedOff: NodeJS.ProcessEnv = { LODY_NATIVE_WORKSPACE_META: '0' };
    expect(applyNativeEngineSwitch(envForcedOff, path, nightlyOptions)).toEqual({
      workspaceMeta: false,
      encrypted: false,
      source: 'environment',
    });
  });

  it('keeps a launched daemon on the switch main resolved, even after the setting changes', () => {
    const nightlyOptions = { settingEnables: true, defaultEnabled: true };
    writeNativeEngineSetting(path, true);
    const main: NodeJS.ProcessEnv = { HOME: '/home/user' };
    applyNativeEngineSwitch(main, path, nightlyOptions);
    writeNativeEngineSetting(path, false);
    const daemon = { ...main };
    expect(applyNativeEngineSwitch(daemon, path, nightlyOptions)).toEqual({
      workspaceMeta: true,
      encrypted: true,
      source: 'setting',
    });
    expect(applyNativeEngineSwitch({}, path, nightlyOptions).workspaceMeta).toBe(false);
  });

  it('ignores stale remote fields in existing native-engine.json gracefully', () => {
    writeFileSync(
      path,
      JSON.stringify({ setting: true, remote: { disabled: true, receivedAt: 123456 } })
    );
    expect(readNativeEngineSwitchState(path)).toEqual({ setting: true });
    expect(
      applyNativeEngineSwitch({}, path, { settingEnables: true, defaultEnabled: true })
    ).toEqual({
      workspaceMeta: true,
      encrypted: true,
      source: 'setting',
    });

    writeFileSync(path, JSON.stringify({ remote: { disabled: true, receivedAt: 123456 } }));
    expect(readNativeEngineSwitchState(path)).toEqual({});
    expect(
      applyNativeEngineSwitch({}, path, { settingEnables: true, defaultEnabled: true })
    ).toEqual({
      workspaceMeta: true,
      encrypted: true,
      source: 'default',
    });
    expect(applyNativeEngineSwitch({}, path)).toEqual({
      workspaceMeta: false,
      encrypted: false,
      source: 'default',
    });
  });

  it('reads a malformed file as no setting', () => {
    writeFileSync(path, '{not json');
    expect(applyNativeEngineSwitch({}, path).source).toBe('default');
  });
});
