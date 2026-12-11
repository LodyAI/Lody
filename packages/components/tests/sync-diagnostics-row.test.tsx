// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLOUD_PLATFORM_CAPABILITIES,
  LOCAL_PLATFORM_CAPABILITIES,
  createStaticStore,
  type PlatformProvider,
} from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import { SyncDiagnosticsRow } from '../src/components/settings/sync-diagnostics-row';
import {
  readDeviceSyncDiagnosticsOptIn,
  registerSyncDiagnosticsLocalExporter,
  setSelfhostSyncDiagnosticsDisabledForTest,
  writeDeviceSyncDiagnosticsOptIn,
} from '../src/lib/sync-diagnostics';
import { writeDeviceUsageSharing } from '../src/lib/usage-sharing';
import { initI18n } from '../src/i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function makePlatform(kind: 'cloud' | 'local'): PlatformProvider {
  return {
    kind,
    identity: {
      session: createStaticStore({ status: 'unauthenticated' }),
      signOut: async () => {},
    },
    workspaces: {
      state: createStaticStore({
        status: 'ready',
        workspaces: [],
        activeWorkspaceId: null,
      }),
      setActive: async () => {},
    },
    capabilities: kind === 'cloud' ? CLOUD_PLATFORM_CAPABILITIES : LOCAL_PLATFORM_CAPABILITIES,
    cloudApi: null,
    sync: { mode: kind },
  };
}

beforeEach(async () => {
  window.localStorage.clear();
  setSelfhostSyncDiagnosticsDisabledForTest(null);
  await initI18n('en');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  window.localStorage.clear();
  setSelfhostSyncDiagnosticsDisabledForTest(null);
});

describe('SyncDiagnosticsRow', () => {
  it('defaults strictly to false, stays independent of usageSharing, and persists toggles', () => {
    writeDeviceUsageSharing(true);
    expect(readDeviceSyncDiagnosticsOptIn()).toBe(false);

    const onOptInChange = vi.fn();
    const onExportLocal = vi.fn();
    const cloudPlatform = makePlatform('cloud');

    act(() => {
      root.render(
        createElement(
          PlatformContext.Provider,
          { value: cloudPlatform },
          createElement(SyncDiagnosticsRow, { onOptInChange, onExportLocal })
        )
      );
    });

    const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-checked')).toBe('false');
    expect(host.textContent).toContain('On-demand sync diagnostics');
    expect(host.textContent).toContain('opaque stream IDs');

    act(() => toggle?.click());
    expect(toggle?.getAttribute('aria-checked')).toBe('true');
    expect(readDeviceSyncDiagnosticsOptIn()).toBe(true);
    expect(onOptInChange).toHaveBeenCalledWith(true);

    act(() => root.render(null));
    act(() => {
      root.render(
        createElement(
          PlatformContext.Provider,
          { value: cloudPlatform },
          createElement(SyncDiagnosticsRow, { onOptInChange, onExportLocal })
        )
      );
    });
    const remountToggle = host.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(remountToggle?.getAttribute('aria-checked')).toBe('true');

    const exportButton = [...host.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('Export logs')
    );
    expect(exportButton).toBeDefined();
    act(() => exportButton?.click());
    expect(onExportLocal).toHaveBeenCalledTimes(1);
  });

  it('hard-disables remote opt-in in local (OSS) mode while allowing local export', () => {
    const onExportLocal = vi.fn();
    const localPlatform = makePlatform('local');

    expect(writeDeviceSyncDiagnosticsOptIn(true, { platformKind: 'local' })).toBe(false);
    expect(readDeviceSyncDiagnosticsOptIn({ platformKind: 'local' })).toBe(false);

    act(() => {
      root.render(
        createElement(
          PlatformContext.Provider,
          { value: localPlatform },
          createElement(SyncDiagnosticsRow, { onExportLocal })
        )
      );
    });

    expect(host.querySelector('[role="switch"]')).toBeNull();
    const exportButton = [...host.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('Export logs')
    );
    expect(exportButton).toBeDefined();
    act(() => exportButton?.click());
    expect(onExportLocal).toHaveBeenCalledTimes(1);
  });

  it('hard-disables remote opt-in in lody-selfhost mode (runtime and prop) and supports mobile layout', () => {
    const cloudPlatform = makePlatform('cloud');
    writeDeviceSyncDiagnosticsOptIn(true);
    expect(readDeviceSyncDiagnosticsOptIn()).toBe(true);

    const unregister = registerSyncDiagnosticsLocalExporter(vi.fn());
    try {
      act(() => {
        root.render(
          createElement(
            PlatformContext.Provider,
            { value: cloudPlatform },
            createElement(SyncDiagnosticsRow, { mobile: true, deploymentMode: 'selfhost' })
          )
        );
      });
      expect(host.querySelector('[role="switch"]')).toBeNull();
      expect(host.textContent).toContain('Export local sync logs');

      setSelfhostSyncDiagnosticsDisabledForTest(true);
      expect(readDeviceSyncDiagnosticsOptIn()).toBe(false);
      expect(writeDeviceSyncDiagnosticsOptIn(true)).toBe(false);

      act(() => {
        root.render(
          createElement(
            PlatformContext.Provider,
            { value: cloudPlatform },
            createElement(SyncDiagnosticsRow, { mobile: true })
          )
        );
      });
      expect(host.querySelector('[role="switch"]')).toBeNull();
      expect(host.textContent).toContain('Export logs');
    } finally {
      unregister();
    }
  });
});
