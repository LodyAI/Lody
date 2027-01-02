import { LocalMachineRpcRequestSchema } from '../src/local-machine-rpc';
import { isE2eeFeatureMethod } from '../src/e2ee-rpc';
import {
  pluginControlParams,
  pluginInspectionSchema,
  pluginRpcResultSchema,
} from '../src/plugins/machine-rpc';
import {
  projectPluginValues,
  readStoredProjectPluginValues,
} from '../src/plugins/project-config';
import { describe, it, expect } from 'vitest';
import { normalizePluginAuthor, pluginManifestSchema } from '../src/plugins/manifest-schema';
const manifest = {
  id: 'sample',
  sdk: '^1.0.0' as const,
  version: '1.0.0',
  title: 'Sample',
  machine: 'machine.js',
};
describe('plugin wire boundaries', () => {
  it('admits built-in catalogs and refuses executable distribution across machine transports', () => {
    const catalog = (source: unknown) => ({
      type: 'plugin/catalog',
      installations: [{ source, manifest, enabled: true }],
    });
    expect(pluginRpcResultSchema.safeParse(catalog({ kind: 'builtin' })).success).toBe(true);
    expect(pluginRpcResultSchema.safeParse(catalog({ kind: 'local', origin: 'dir' })).success).toBe(
      false
    );
    const base = { workspaceId: 'workspace', machineId: 'machine' };
    expect(
      LocalMachineRpcRequestSchema.safeParse({ ...base, method: 'plugin/catalog', params: {} })
        .success
    ).toBe(true);
    expect(
      LocalMachineRpcRequestSchema.safeParse({
        ...base,
        method: 'plugin/bundle-chunk',
        params: { pluginId: 'sample', clientDigest: 'a'.repeat(64), offset: 0 },
      }).success
    ).toBe(false);
    expect(isE2eeFeatureMethod('plugin/bundle-chunk')).toBe(false);
    expect(
      LocalMachineRpcRequestSchema.safeParse({
        ...base,
        method: 'plugin/control',
        params: {
          action: 'resolve-proposal',
          decision: {
            sessionId: 'session',
            requestId: 'request',
            sha256: 'a'.repeat(64),
            decision: 'approve',
          },
        },
      }).success
    ).toBe(false);
  });
  it('normalizes package-relative fixture entries before digest or file reads', () => {
    expect(pluginManifestSchema.parse({ ...manifest, client: './client.tsx' }).client).toBe(
      'client.tsx'
    );
  });
  it('rejects client-readable secrets and paths outside custody', () => {
    for (const extra of [
      { config: { token: { type: 'secret', label: 'Token', scope: 'both' } } },
      { assets: ['../secret'] },
      { client: 'C:\\secret' },
    ])
      expect(pluginManifestSchema.safeParse({ ...manifest, ...extra }).success).toBe(false);
  });
  it('accepts legacy and structured host inspection diagnostics while rejecting unknown enums', () => {
    const legacy = {
      lifecycle: 'Running',
      registrations: ['query: status'],
      diagnostics: [],
      logs: [],
      preferences: {},
      configured: [],
    };
    expect(pluginInspectionSchema.safeParse(legacy).success).toBe(true);
    expect(
      pluginInspectionSchema.safeParse({
        ...legacy,
        lifecycle: 'Stopping',
        phase: 'draining',
        pendingWork: ['event: session.turn.completed'],
        lastError: {
          stage: 'cleanup',
          message: 'Handle busy',
          code: 'EBUSY',
          at: '2026-12-05T10:00:00.000Z',
        },
        restartBlocker: { code: 'pending_work' },
        recoveryActions: ['wait_pending_work', 'restart_daemon'],
      }).success
    ).toBe(true);
    expect(
      pluginInspectionSchema.safeParse({
        ...legacy,
        phase: 'unknown_phase',
      }).success
    ).toBe(false);
  });

  it('validates author and stage metadata and normalizes creator vs official authors', () => {
    const personal = pluginManifestSchema.parse({
      ...manifest,
      author: '@wibus',
      stage: 'experimental',
    });
    expect(personal.stage).toBe('experimental');
    expect(normalizePluginAuthor(personal.author)).toEqual({
      name: '@wibus',
      official: false,
    });

    const official = pluginManifestSchema.parse({
      ...manifest,
      author: { name: 'Lody', official: true, url: 'https://lody.ai' },
      stage: 'beta',
    });
    expect(normalizePluginAuthor(official.author)).toEqual({
      name: 'Lody',
      url: 'https://lody.ai',
      official: true,
    });

    expect(pluginManifestSchema.safeParse({ ...manifest, author: '' }).success).toBe(false);
    expect(
      pluginManifestSchema.safeParse({
        ...manifest,
        author: { name: 'Lody', url: 'not-a-url' },
      }).success
    ).toBe(false);
    expect(pluginManifestSchema.safeParse({ ...manifest, stage: 'alpha' }).success).toBe(false);
  });

  it('accepts theme paint tokens and refuses theme stylesheets or unknown token names', () => {
    const theme = {
      id: 'classic',
      label: 'Classic',
      appearance: 'light' as const,
      seed: { bg: '#fff', fg: '#111', accent: '#2f7de0' },
      tokens: {
        fontSans: 'sans-serif',
        geometry: { buttonRadiusSmall: '999px' },
        paint: {
          buttonPrimaryBackground: '#2f7de0',
          buttonPrimarySheen: 'linear-gradient(#fff, #2f7de0)',
          popupShadow: '0 0 0 1px #999',
        },
      },
    };
    expect(pluginManifestSchema.safeParse({ ...manifest, themes: [theme] }).success).toBe(true);
    expect(
      pluginManifestSchema.safeParse({
        ...manifest,
        themes: [{ ...theme, styles: ['aqua.css'] }],
      }).success
    ).toBe(false);
    expect(
      pluginManifestSchema.safeParse({
        ...manifest,
        themes: [{ ...theme, tokens: { ...theme.tokens, radius: '12px' } }],
      }).success
    ).toBe(false);
    expect(
      pluginManifestSchema.safeParse({
        ...manifest,
        themes: [
          {
            ...theme,
            tokens: { ...theme.tokens, paint: { buttonPrimaryBackground: '#fff', unknown: 'x' } },
          },
        ],
      }).success
    ).toBe(false);
    expect(
      pluginManifestSchema.safeParse({
        ...manifest,
        themes: [{ ...theme, tokens: { ...theme.tokens, geometry: { buttonRadiusSmall: 12 } } }],
      }).success
    ).toBe(false);
  });

  it('accepts null field-clearing changes and empty secret clears on control RPC while keeping inspection preferences non-null', () => {
    const base = { workspaceId: 'workspace', machineId: 'machine' };
    expect(
      LocalMachineRpcRequestSchema.safeParse({
        ...base,
        method: 'plugin/control',
        params: {
          action: 'configure-many',
          pluginId: 'sample',
          changes: { bootstrapCommand: null, autoSuspendSeconds: 900, enabledFlag: true },
        },
      }).success
    ).toBe(true);
    expect(
      pluginControlParams.safeParse({
        action: 'set-secret',
        pluginId: 'sample',
        fieldKey: 'registrationToken',
        value: '',
      }).success
    ).toBe(true);
    expect(
      pluginInspectionSchema.safeParse({
        lifecycle: 'Running',
        registrations: [],
        diagnostics: [],
        logs: [],
        preferences: { templateId: 'agent-browser', autoSuspendSeconds: 900 },
        configured: ['templateId', 'autoSuspendSeconds'],
      }).success
    ).toBe(true);
    expect(
      pluginInspectionSchema.safeParse({
        lifecycle: 'Running',
        registrations: [],
        diagnostics: [],
        logs: [],
        preferences: { bootstrapCommand: null },
        configured: [],
      }).success
    ).toBe(false);
  });

  it('reads stored project values leniently across unconfigured or evolved manifests while keeping writes strict', () => {
    const projectManifest = pluginManifestSchema.parse({
      ...manifest,
      config: {
        branchPrefix: { type: 'string', scope: 'project', label: 'Branch prefix' },
        maxRetries: {
          type: 'number',
          scope: 'project',
          label: 'Max retries',
          min: 1,
          max: 5,
        },
        mode: {
          type: 'select',
          scope: 'project',
          label: 'Mode',
          options: [
            { value: 'fast', label: 'Fast' },
            { value: 'safe', label: 'Safe' },
          ],
        },
      },
    });
    expect(readStoredProjectPluginValues(projectManifest, undefined)).toEqual({});
    expect(readStoredProjectPluginValues(projectManifest, null)).toEqual({});
    expect(
      readStoredProjectPluginValues(projectManifest, {
        branchPrefix: 'feat/',
        removedLegacyField: 'stale',
        maxRetries: 99,
        mode: 'removed-option',
      })
    ).toEqual({ branchPrefix: 'feat/' });
    expect(() => projectPluginValues(projectManifest, undefined)).toThrow(
      'Invalid project configuration'
    );
    expect(() =>
      projectPluginValues(projectManifest, { branchPrefix: 'feat/', removedLegacyField: 'stale' })
    ).toThrow('Invalid project configuration field');
    expect(
      projectPluginValues(projectManifest, { branchPrefix: 'feat/', maxRetries: 3, mode: 'safe' })
    ).toEqual({ branchPrefix: 'feat/', maxRetries: 3, mode: 'safe' });
  });
});
