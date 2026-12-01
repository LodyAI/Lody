// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { createStore, Provider } from 'jotai';

import { TodayConvertDialog } from '../src/components/today/today-convert-dialog';
import { TodayMobileContext } from '../src/components/today/outline.stylex';
import { createTestI18n, withTestI18n } from './test-i18n';

describe('Today "Convert to task" dialog', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
  });

  async function open(mobile: boolean) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () =>
      root?.render(
        withTestI18n(
          <Provider store={createStore()}>
            <TodayMobileContext.Provider value={mobile}>
              <TodayConvertDialog
                open
                prompt="Write the release notes"
                onAccepted={() => {}}
                onOpenChange={() => {}}
              />
            </TodayMobileContext.Provider>
          </Provider>,
          createTestI18n({ keyLabels: true })
        )
      )
    );
    return document.querySelector('[data-testid="today-convert-dialog"]');
  }

  // The phone keyboard bar's button opens the vaul drawer, which has no Base UI
  // dialog root: a Base UI dialog part inside it crashed the page (error #27).
  it.each([
    ['mobile drawer', true],
    ['desktop dialog', false],
  ])('opens the %s with its breadcrumb header', async (_name, mobile) => {
    const surface = await open(mobile);
    expect(surface).not.toBeNull();
    expect(surface?.textContent).toContain('today.convertTitle');
  });
});
