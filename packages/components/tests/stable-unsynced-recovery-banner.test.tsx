// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import i18next from 'i18next';
import { StableUnsyncedRecoveryBanner } from '../src/components/stable-unsynced-recovery-banner';
import type { StableUnsyncedScanResult } from '../src/lib/stable-unsynced-recovery';
import en from '../../../locales/en.json';
import zhCN from '../../../locales/zh_CN.json';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function makeI18n(lng: 'en' | 'zh_CN') {
  const instance = i18next.createInstance();
  void instance.init({
    lng,
    fallbackLng: 'en',
    interpolation: { escapeValue: false },
    resources: {
      en: { translation: en },
      zh_CN: { translation: zhCN },
    },
  });
  return instance;
}

const sampleResult: StableUnsyncedScanResult = {
  workspaceId: 'ws_demo',
  accountId: 'user_alice',
  skippedEncrypted: false,
  items: [
    {
      source: 'loro',
      sessionId: 'sess_1',
      sessionTitle: 'Offline notes',
      entryId: 'e_1',
      role: 'user',
      timestampMs: 1_700_000_001_000,
      text: 'saved while offline',
      syncState: 'unsynced',
    },
    {
      source: 'pending_input',
      sessionId: 'sess_2',
      entryId: 'e_2',
      role: 'user',
      timestampMs: 1_700_000_002_000,
      text: 'sent right before crash',
      syncState: 'uncertain_execution',
    },
    {
      source: 'roost',
      sessionId: 'sess_3',
      entryId: 'e_3',
      role: 'user',
      timestampMs: 1_700_000_003_000,
      text: 'shared roost replica turn',
      syncState: 'may_auto_send',
    },
  ],
  sourceErrors: [{ source: 'roost', code: 'corrupt', detail: 'bad header' }],
  warnings: [],
  skippedOtherAccount: 1,
  skippedUnverifiedAccount: 0,
  shouldShow: true,
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

function mount(element: React.ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  return act(async () => {
    root?.render(element);
  });
}

describe('StableUnsyncedRecoveryBanner', () => {
  it('renders nothing when there are no unsynced items or errors, or when encrypted', async () => {
    const i18n = makeI18n('en');
    await mount(
      <I18nextProvider i18n={i18n}>
        <StableUnsyncedRecoveryBanner
          result={{ ...sampleResult, items: [], sourceErrors: [], shouldShow: false }}
          onDismiss={vi.fn()}
        />
      </I18nextProvider>
    );
    expect(document.querySelector('[data-testid="stable-unsynced-banner"]')).toBeNull();

    await act(async () => {
      root?.render(
        <I18nextProvider i18n={i18n}>
          <StableUnsyncedRecoveryBanner
            result={{ ...sampleResult, skippedEncrypted: true }}
            onDismiss={vi.fn()}
          />
        </I18nextProvider>
      );
    });
    expect(document.querySelector('[data-testid="stable-unsynced-banner"]')).toBeNull();
  });

  it('opens list dialog with Chinese labels, uncertain state, copy, export, and dismiss', async () => {
    const i18n = makeI18n('zh_CN');
    const onDismiss = vi.fn();
    const onCopy = vi.fn();
    const onExport = vi.fn();

    await mount(
      <I18nextProvider i18n={i18n}>
        <StableUnsyncedRecoveryBanner
          result={sampleResult}
          onDismiss={onDismiss}
          onCopy={onCopy}
          onExport={onExport}
        />
      </I18nextProvider>
    );

    const banner = document.querySelector('[data-testid="stable-unsynced-banner"]');
    expect(banner?.textContent).toContain('发现 3 条未同步内容');

    await act(async () => {
      (document.querySelector('[data-testid="stable-unsynced-view"]') as HTMLButtonElement).click();
    });

    const dialog = document.querySelector('[data-testid="stable-unsynced-dialog"]');
    expect(dialog?.textContent).toContain('Offline notes');
    expect(dialog?.textContent).toContain('saved while offline');
    expect(dialog?.textContent).toContain('sent right before crash');
    expect(dialog?.textContent).toContain('不确定是否已执行');
    expect(dialog?.textContent).toContain('可能会自动发送');
    expect(dialog?.textContent).toContain('数据损坏');

    const bodyPre = dialog?.querySelector('pre');
    expect(bodyPre?.hasAttribute('data-text-selectable')).toBe(true);

    await act(async () => {
      (
        document.querySelector('[data-testid="stable-unsynced-copy-all"]') as HTMLButtonElement
      ).click();
    });
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(String(onCopy.mock.calls[0]?.[0])).toContain('saved while offline');

    await act(async () => {
      (
        document.querySelector('[data-testid="stable-unsynced-export"]') as HTMLButtonElement
      ).click();
    });
    expect(onExport).toHaveBeenCalledTimes(1);
    expect(onExport.mock.calls[0]?.[0]).toBe('lody-unsynced-recovery-ws_demo.json');
    expect(String(onExport.mock.calls[0]?.[1])).toContain('sent right before crash');

    await act(async () => {
      (
        document.querySelector('[data-testid="stable-unsynced-dismiss"]') as HTMLButtonElement
      ).click();
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
