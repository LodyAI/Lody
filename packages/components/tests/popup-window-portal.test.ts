// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { focus as focusTokens } from '@lody/ui/tokens/scales.stylex';
import { attachPopupDocumentMirror } from '../src/lib/popup-window-portal';

const FOCUS_RING_WIDTH_VAR = /var\((--[^),\s]+)/.exec(focusTokens.ringWidth)?.[1] ?? '';

function createPopupTarget(title = 'detached') {
  const popupDocument = document.implementation.createHTMLDocument(title);
  const popup = {
    document: popupDocument,
    closed: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as Window;
  return { popup, popupDocument };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

describe('attachPopupDocumentMirror', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it('mirrors head and body stylesheets in cascade order, propagates style textContent updates, and deduplicates owned styles', async () => {
    const dynamicHeadStyle = document.createElement('style');
    dynamicHeadStyle.className = 'monaco-colors';
    dynamicHeadStyle.textContent = '.monaco-editor { color: black; }';
    document.head.appendChild(dynamicHeadStyle);
    cleanups.push(() => dynamicHeadStyle.remove());

    const hoistedStyle = document.createElement('style');
    hoistedStyle.setAttribute('data-href', 'base-ui-disable-scrollbar');
    hoistedStyle.textContent = '.base-ui-disable-scrollbar { scrollbar-width: none; }';
    document.head.appendChild(hoistedStyle);
    cleanups.push(() => hoistedStyle.remove());

    const scopedStyle = document.createElement('style');
    scopedStyle.setAttribute('data-lody-style-id', 'pptx-viewer');
    scopedStyle.textContent = '.pptx { display: block; }';
    document.head.appendChild(scopedStyle);
    cleanups.push(() => scopedStyle.remove());

    const bodyLink = document.createElement('link');
    bodyLink.rel = 'stylesheet';
    bodyLink.href = 'file:///app/assets/main.css';
    document.body.appendChild(bodyLink);
    cleanups.push(() => bodyLink.remove());

    const { popup, popupDocument } = createPopupTarget('detached-styles');
    const nativeHoisted = popupDocument.createElement('style');
    nativeHoisted.setAttribute('data-href', 'base-ui-disable-scrollbar');
    nativeHoisted.textContent = '.base-ui-disable-scrollbar { scrollbar-width: none; }';
    popupDocument.head.appendChild(nativeHoisted);

    const nativeScoped = popupDocument.createElement('style');
    nativeScoped.setAttribute('data-lody-style-id', 'pptx-viewer');
    nativeScoped.textContent = '.pptx { display: block; }';
    popupDocument.head.appendChild(nativeScoped);

    const dispose = attachPopupDocumentMirror(document, popup);
    cleanups.push(dispose);

    expect(
      popupDocument.head.querySelectorAll('style[data-href="base-ui-disable-scrollbar"]')
    ).toHaveLength(1);
    expect(
      popupDocument.head.querySelectorAll('style[data-lody-style-id="pptx-viewer"]')
    ).toHaveLength(1);
    expect(
      Array.from(popupDocument.head.querySelectorAll('link[rel="stylesheet"]')).map((link) =>
        link.getAttribute('href')
      )
    ).toContain(bodyLink.href);

    dynamicHeadStyle.textContent = '.monaco-editor { color: white; }';
    const lateHeadStyle = document.createElement('style');
    lateHeadStyle.textContent = '.late-head-rule { display: block; }';
    document.head.appendChild(lateHeadStyle);
    cleanups.push(() => lateHeadStyle.remove());

    await flushMicrotasks();

    const headNodes = Array.from(popupDocument.head.children);
    expect(headNodes.find((el) => el.classList.contains('monaco-colors'))?.textContent).toContain(
      'color: white'
    );
    const lateHeadIndex = headNodes.findIndex((el) => el.textContent?.includes('.late-head-rule'));
    const bodyLinkIndex = headNodes.findIndex(
      (el) => el.tagName === 'LINK' && el.getAttribute('href') === bodyLink.href
    );
    expect(lateHeadIndex).toBeGreaterThanOrEqual(0);
    expect(bodyLinkIndex).toBeGreaterThan(lateHeadIndex);
  });

  it('mirrors non-boot root data-* attributes while preserving popup-local focus modality across parent theme updates', async () => {
    document.documentElement.setAttribute('data-lody-vscode-theme', 'lody-light');
    document.documentElement.setAttribute('data-lody-boot-state', 'ready');
    cleanups.push(() => {
      document.documentElement.removeAttribute('data-lody-vscode-theme');
      document.documentElement.removeAttribute('data-lody-boot-state');
      document.documentElement.style.removeProperty('--test-theme-token');
    });

    const { popup, popupDocument } = createPopupTarget('detached-theme');
    const dispose = attachPopupDocumentMirror(document, popup);
    cleanups.push(dispose);

    expect(popupDocument.documentElement.getAttribute('data-lody-vscode-theme')).toBe('lody-light');
    expect(popupDocument.documentElement.hasAttribute('data-lody-boot-state')).toBe(false);
    expect(popupDocument.documentElement.getAttribute('data-focus-modality')).toBe('pointer');
    if (FOCUS_RING_WIDTH_VAR) {
      expect(popupDocument.documentElement.style.getPropertyValue(FOCUS_RING_WIDTH_VAR)).toBe(
        '0px'
      );
    }

    document.documentElement.setAttribute('data-lody-vscode-theme', 'vesper');
    document.documentElement.style.setProperty('--test-theme-token', 'dark');
    await flushMicrotasks();

    expect(popupDocument.documentElement.getAttribute('data-lody-vscode-theme')).toBe('vesper');
    expect(popupDocument.documentElement.style.getPropertyValue('--test-theme-token')).toBe('dark');
    expect(popupDocument.documentElement.getAttribute('data-focus-modality')).toBe('pointer');
    if (FOCUS_RING_WIDTH_VAR) {
      expect(popupDocument.documentElement.style.getPropertyValue(FOCUS_RING_WIDTH_VAR)).toBe(
        '0px'
      );
    }
  });

  it('cleans up mirrored styles on dispose so remounting onto the same popup does not duplicate them', () => {
    const headStyle = document.createElement('style');
    headStyle.textContent = '.remount-check { color: red; }';
    document.head.appendChild(headStyle);
    cleanups.push(() => headStyle.remove());

    const bodyLink = document.createElement('link');
    bodyLink.rel = 'stylesheet';
    bodyLink.href = 'file:///app/assets/remount.css';
    document.body.appendChild(bodyLink);
    cleanups.push(() => bodyLink.remove());

    const { popup, popupDocument } = createPopupTarget('detached-remount');
    const firstDispose = attachPopupDocumentMirror(document, popup);
    firstDispose();

    expect(popupDocument.head.querySelectorAll('[data-lody-mirrored-style]')).toHaveLength(0);

    const secondDispose = attachPopupDocumentMirror(document, popup);
    cleanups.push(secondDispose);

    const matchingStyles = Array.from(popupDocument.head.querySelectorAll('style')).filter((el) =>
      el.textContent?.includes('.remount-check')
    );
    const matchingLinks = Array.from(
      popupDocument.head.querySelectorAll('link[rel="stylesheet"]')
    ).filter((el) => el.getAttribute('href') === bodyLink.href);
    expect(matchingStyles).toHaveLength(1);
    expect(matchingLinks).toHaveLength(1);
  });
});
