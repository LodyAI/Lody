// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';

import { AcpBottomBarModeSelector } from '../src/components/shared/acp-inline-selector-group';
import { BranchSelector, ModeSelector } from '../src/components/chat/chat-landing-selectors';
import type {
  AcpConfigOptionSelector,
  AcpConfigOptionValue,
} from '../src/components/shared/acp-selector-options';
import { initI18n } from '../src/i18n';
import { Tooltip } from '@lody/ui/tooltip';

const selectors: AcpConfigOptionSelector[] = [
  {
    configId: 'fast-mode',
    label: 'Fast Mode',
    type: 'select',
    currentValue: 'off',
    options: [
      { value: 'off', label: 'Off' },
      { value: 'on', label: 'On' },
    ],
  },
  {
    configId: 'collaboration_mode',
    label: 'Collaboration mode',
    category: 'collaboration_mode',
    type: 'select',
    currentValue: 'default',
    options: [
      { value: 'default', label: 'Default' },
      { value: 'plan', label: 'Plan' },
    ],
  },
];

describe('AcpBottomBarModeSelector UI', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
  });

  afterEach(() => {
    if (root) {
      flushSync(() => {
        root?.unmount();
      });
    }
    root = undefined;
    container?.remove();
    container = undefined;
  });

  function renderSelector(
    configOptionValues: Record<string, AcpConfigOptionValue>,
    options?: {
      selectors?: AcpConfigOptionSelector[];
      modeOptions?: Array<{ value: string; label: string }>;
      selectedModeId?: string;
      onConfigOptionChange?: (configId: string, value: AcpConfigOptionValue) => void;
    }
  ) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    flushSync(() => {
      root?.render(
        createElement(
          Tooltip.Provider,
          null,
          createElement(AcpBottomBarModeSelector, {
            tone: 'light',
            configOptionSelectors: options?.selectors ?? selectors,
            configOptionValues,
            modeOptions: options?.modeOptions,
            selectedModeId: options?.selectedModeId,
            onConfigOptionChange: options?.onConfigOptionChange ?? vi.fn(),
          })
        )
      );
    });
  }

  it('renders Core planning and sends boolean changes while preserving permission', () => {
    const values: Record<string, AcpConfigOptionValue> = { plan_mode: false, mode: 'agent' };
    renderSelector(values, {
      selectors: [
        {
          configId: 'plan_mode',
          label: 'Plan',
          type: 'boolean',
          currentValue: false,
          options: [],
        },
      ],
      onConfigOptionChange: (id, value) => {
        values[id] = value;
      },
    });
    const button = container?.querySelector<HTMLButtonElement>('button[aria-label="Plan"]');
    expect(button?.textContent).toBe('Plan');
    flushSync(() => button?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(values).toEqual({ plan_mode: true, mode: 'agent' });
  });

  it('shows an explicit permission selector instead of the provider interaction modes', () => {
    renderSelector(
      { permission_mode: 'ask' },
      {
        modeOptions: [
          { value: 'agent', label: 'Agent' },
          { value: 'plan', label: 'Plan' },
        ],
        selectedModeId: 'agent',
        selectors: [
          {
            configId: 'interaction_mode',
            label: 'Interaction Mode',
            category: 'mode',
            type: 'select',
            currentValue: 'agent',
            options: [
              { value: 'agent', label: 'Agent' },
              { value: 'plan', label: 'Plan' },
            ],
          },
          {
            configId: 'permission_mode',
            label: 'Permission Mode',
            category: '_permission',
            type: 'select',
            currentValue: 'ask',
            options: [
              { value: 'ask', label: 'Ask Every Time' },
              { value: 'always-approve', label: 'Always Approve' },
            ],
          },
        ],
      }
    );

    const permissionButton = container?.querySelector<HTMLButtonElement>(
      'button[aria-label^="Permission Mode"]'
    );
    // The selector is icon-only; the selected mode is named in its label.
    expect(permissionButton?.getAttribute('aria-label')).toBe('Permission Mode: Ask Every Time');
    expect(container?.textContent).not.toContain('Agent');
  });

  it('includes the active mode display name in ModeSelector triggerTitle without duplicating colons', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const options = [
      { value: 'plan', label: 'Plan' },
      { value: 'accept-edits', label: 'Accept edits' },
    ];

    flushSync(() => {
      root?.render(
        createElement(ModeSelector, {
          value: 'plan',
          onChange: vi.fn(),
          options,
          tone: 'light',
        })
      );
    });
    const selectedBtn = container.querySelector('button');
    expect(selectedBtn?.getAttribute('title')).toBe('Mode: Plan');
    expect(selectedBtn?.getAttribute('aria-label')).toBe('Mode: Plan');

    flushSync(() => {
      root?.render(
        createElement(ModeSelector, {
          value: null,
          onChange: vi.fn(),
          options,
          tone: 'light',
        })
      );
    });
    const unselectedBtn = container.querySelector('button');
    expect(unselectedBtn?.getAttribute('title')).toBe('Mode');
    expect(unselectedBtn?.getAttribute('aria-label')).toBe('Mode');
  });

  it('keeps displaying valueLabel on BranchSelector when search empties options', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    flushSync(() => {
      root?.render(
        createElement(BranchSelector, {
          value: 'lody:branch:local:main',
          valueLabel: 'main (Local)',
          onChange: vi.fn(),
          options: [],
          remoteSearchable: true,
        })
      );
    });
    expect(container.querySelector('button')?.textContent).toBe('main (Local)');

    flushSync(() => {
      root?.render(
        createElement(BranchSelector, {
          value: 'lody:branch:local:literal-name',
          onChange: vi.fn(),
          options: [],
          remoteSearchable: true,
        })
      );
    });
    expect(container.querySelector('button')?.textContent).toBe('lody:branch:local:literal-name');

    flushSync(() => {
      root?.render(
        createElement(BranchSelector, {
          value: 'lody:branch:local:main',
          valueLabel: 'main (Local)',
          onChange: vi.fn(),
          options: [{ value: 'lody:branch:local:main', label: 'main (option)' }],
          remoteSearchable: true,
        })
      );
    });
    expect(container.querySelector('button')?.textContent).toBe('main (option)');
  });
});
