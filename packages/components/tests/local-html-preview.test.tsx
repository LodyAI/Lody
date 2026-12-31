// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useLocalHtmlPreview } from '../src/components/sessions/local-html-preview';

const openHtmlPreview = vi.fn();
vi.mock('../src/lib/electron-ipc-client', () => ({
  getIpcServices: () => ({ machineRpc: { openHtmlPreview } }),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function Harness({
  active = true,
  hostPath = '/work/site/index.html',
  onUnavailable = () => {},
}: {
  readonly active?: boolean;
  readonly hostPath?: string | null;
  readonly onUnavailable?: () => void;
}) {
  const preview = useLocalHtmlPreview({
    active,
    machineId: 'local',
    hostPath,
    onUnavailable,
  });
  return (
    <>
      <output data-testid="state">
        {preview.state.status === 'ready'
          ? `ready ${preview.state.url} scripts=${preview.state.allowScripts}`
          : preview.state.status === 'error'
            ? `error ${preview.state.message}`
            : preview.state.status}
      </output>
      <button type="button" onClick={preview.retry}>
        Retry
      </button>
    </>
  );
}

describe('desktop local HTML preview', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    openHtmlPreview.mockReset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = '';
  });

  const state = () => container.querySelector('[data-testid="state"]')?.textContent;

  it('opens immediately with JavaScript enabled and without a confirmation dialog', async () => {
    let answer!: (value: unknown) => void;
    openHtmlPreview.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await act(async () => root.render(<Harness />));

    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(state()).toBe('opening');
    expect(openHtmlPreview).toHaveBeenCalledWith({
      machineId: 'local',
      path: '/work/site/index.html',
      allowScripts: true,
    });

    await act(async () =>
      answer({ status: 'ok', url: 'lody-html-preview://t/work/site/index.html' })
    );

    expect(state()).toBe('ready lody-html-preview://t/work/site/index.html scripts=true');
  });

  it('falls back through onUnavailable when main returns null', async () => {
    openHtmlPreview.mockResolvedValue(null);
    let unavailable = false;
    await act(async () => root.render(<Harness onUnavailable={() => (unavailable = true)} />));

    expect(unavailable).toBe(true);
    expect(state()).toBe('idle');
  });

  it('retries directly after an open error and ignores stale responses after leaving preview', async () => {
    let firstAnswer!: (value: unknown) => void;
    openHtmlPreview.mockReturnValueOnce(new Promise((resolve) => (firstAnswer = resolve)));
    await act(async () => root.render(<Harness active />));
    await act(async () => root.render(<Harness active={false} />));
    await act(async () =>
      firstAnswer({ status: 'ok', url: 'lody-html-preview://stale/index.html' })
    );
    expect(state()).toBe('idle');

    openHtmlPreview.mockResolvedValueOnce({ status: 'error', message: 'Cannot read file' });
    await act(async () => root.render(<Harness active />));
    expect(state()).toBe('error Cannot read file');

    openHtmlPreview.mockResolvedValueOnce({
      status: 'ok',
      url: 'lody-html-preview://t/work/site/index.html',
    });
    await act(async () => container.querySelector('button')!.click());
    expect(state()).toBe('ready lody-html-preview://t/work/site/index.html scripts=true');
  });
});
