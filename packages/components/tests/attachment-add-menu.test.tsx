// @vitest-environment jsdom
import { act, useState } from 'react';
import { Provider, createStore } from 'jotai';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AttachmentAddMenu } from '../src/components/chat/attachment-add-menu';
import { initI18n } from '../src/i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

class TestPointerEvent extends MouseEvent {
  readonly pointerType: string;

  constructor(type: string, init: MouseEventInit & { pointerType?: string } = {}) {
    super(type, init);
    this.pointerType = init.pointerType ?? '';
  }
}

describe('AttachmentAddMenu', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    await initI18n('en');
    vi.stubGlobal('PointerEvent', TestPointerEvent);
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = '';
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('offers one attachment action for the unified picker', async () => {
    const onAddAttachment = vi.fn();
    await act(async () => {
      root.render(<AttachmentAddMenu isMobile={false} onAddAttachment={onAddAttachment} />);
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add attachment"]'
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('data-variant')).toBe('ghost');
    expect(trigger?.getAttribute('data-size')).toBe('small');
    expect(trigger?.querySelector('button')).toBeNull();
    expect(trigger?.querySelector('svg')?.getAttribute('stroke-width')).toBe('1.5');
    await act(async () => {
      trigger!.dispatchEvent(
        new TestPointerEvent('mousedown', {
          bubbles: true,
          button: 0,
          pointerType: 'mouse',
        })
      );
      await vi.advanceTimersByTimeAsync(40);
    });

    const items = document.body.querySelectorAll<HTMLElement>('[role="menuitem"]');
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toContain('Add attachment');
    expect(items[0]?.querySelector('svg')?.getAttribute('stroke-width')).toBe('1.5');
    expect(document.body.textContent).not.toContain('Upload image');
    expect(document.body.textContent).not.toContain('Upload file');

    await act(async () => items[0]!.click());
    expect(onAddAttachment).toHaveBeenCalledOnce();
  });

  // iOS dismisses the file picker the moment focus returns to the prompt (the
  // keyboard comes back instead), so choosing the picker must not refocus it.
  it('leaves composer focus alone when the file picker is opened', async () => {
    const onAddAttachment = vi.fn();
    await act(async () => {
      root.render(
        <>
          <textarea data-keyboard-nav="composer" aria-label="Prompt" />
          <AttachmentAddMenu isMobile onAddAttachment={onAddAttachment} />
        </>
      );
    });
    const composer = container.querySelector('textarea')!;
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add attachment"]'
    )!;
    await act(async () => {
      trigger.dispatchEvent(
        new TestPointerEvent('mousedown', { bubbles: true, button: 0, pointerType: 'touch' })
      );
      await vi.advanceTimersByTimeAsync(40);
    });
    const item = document.body.querySelector<HTMLElement>('[role="menuitem"]')!;
    await act(async () => {
      item.focus();
      item.click();
      await vi.advanceTimersByTimeAsync(400);
    });

    expect(onAddAttachment).toHaveBeenCalledOnce();
    expect(document.body.querySelector('[role="menuitem"]')).toBeNull();
    expect(document.activeElement).not.toBe(composer);
  });

  it.each([false, true])(
    'permits encrypted attachments and schedule send (mobile %s)',
    async (isMobile) => {
      const store = createStore();
      store.set(workspaceContentModeAtom, {
        accountId: 'user',
        workspaceSlug: 'encrypted',
        workspaceId: 'workspace',
        descriptor: { contentMode: 'e2ee', contentModeVersion: 1 },
      } as never);
      function Menu() {
        const [scheduled, setScheduled] = useState(false);
        const [attached, setAttached] = useState(false);
        return (
          <>
            <AttachmentAddMenu
              isMobile={isMobile}
              onAddAttachment={() => setAttached(true)}
              onScheduleSend={() => setScheduled(true)}
            />
            {attached && <output data-testid="attached">Attachment picker opened</output>}
            {scheduled && <output data-testid="scheduled">Schedule time picker opened</output>}
          </>
        );
      }
      await act(async () =>
        root.render(
          <Provider store={store}>
            <Menu />
          </Provider>
        )
      );
      const trigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Add attachment"]'
      );
      expect(trigger).not.toBeNull();
      await act(async () => {
        trigger!.dispatchEvent(
          new TestPointerEvent('mousedown', { bubbles: true, button: 0, pointerType: 'mouse' })
        );
        await vi.advanceTimersByTimeAsync(40);
      });
      const items = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
      expect(items).toHaveLength(2);
      expect(items[0]?.getAttribute('aria-disabled')).not.toBe('true');
      expect(items[1]?.getAttribute('aria-disabled')).not.toBe('true');
      await act(async () => items[0]?.click());
      expect(container.querySelector('[data-testid=attached]')?.textContent).toBe(
        'Attachment picker opened'
      );
      await act(async () => {
        trigger!.dispatchEvent(
          new TestPointerEvent('mousedown', { bubbles: true, button: 0, pointerType: 'mouse' })
        );
        await vi.advanceTimersByTimeAsync(40);
      });
      await act(async () =>
        document.body.querySelectorAll<HTMLElement>('[role=menuitem]')[1]?.click()
      );
      expect(container.querySelector('[data-testid=scheduled]')?.textContent).toBe(
        'Schedule time picker opened'
      );
    }
  );

  // A selection nothing is known about must not read as one that failed: the
  // machine is named once and each row carries only its own short state.
  it.each([
    {
      name: 'all unknown',
      availability: [
        ['posthog', 'not_reported'],
        ['linear', 'not_reported'],
      ],
      tally: {
        kind: 'unknown-only',
        text: 'Selected: 2. None can be confirmed yet.',
      },
    },
    {
      name: 'one confirmed failure',
      availability: [
        ['posthog', 'needs_sign_in'],
        ['linear', 'available'],
      ],
      tally: { kind: 'mixed', text: 'Available 1Needs attention 1' },
    },
  ] as const)('tells $name apart in the MCP panel', async ({ availability, tally }) => {
    const servers = [
      {
        id: 'posthog',
        name: 'PostHog',
        transport: 'http' as const,
        connection: { transport: 'http' as const, url: 'https://mcp.posthog.example/mcp' },
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'linear',
        name: 'Linear',
        transport: 'http' as const,
        connection: { transport: 'http' as const, url: 'https://mcp.linear.example/mcp' },
        createdAt: 1,
        updatedAt: 1,
      },
    ] as never;
    await act(async () =>
      root.render(
        <AttachmentAddMenu
          isMobile
          mcp={{
            servers,
            selectedIds: ['posthog', 'linear'] as never,
            onSelectedIdsChange: () => {},
            target: { machineName: 'Tonbo', availability: new Map(availability) },
          }}
        />
      )
    );
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="MCP servers"]')!;
    await act(async () => {
      trigger.dispatchEvent(
        new TestPointerEvent('mousedown', { bubbles: true, button: 0, pointerType: 'touch' })
      );
      await vi.advanceTimersByTimeAsync(40);
    });
    await act(async () => {
      document.body.querySelector<HTMLElement>('[role="menuitem"]')?.click();
      await vi.advanceTimersByTimeAsync(200);
    });
    const header = document.body.querySelector('[data-mcp-target]');
    expect(header?.textContent?.startsWith('Runs on Tonbo')).toBe(true);
    const counted = header?.querySelector('[data-mcp-tally]');
    expect([counted?.getAttribute('data-mcp-tally'), counted?.textContent]).toEqual([
      tally.kind,
      tally.text,
    ]);
    const rows = [...document.body.querySelectorAll('[role="menuitemcheckbox"]')];
    expect(
      rows.map((row) =>
        row.querySelector('[data-mcp-availability]')?.getAttribute('data-mcp-availability')
      )
    ).toEqual(availability.map(([, state]) => state));
    // The machine is not repeated on every row.
    for (const row of rows) expect(row.textContent).not.toContain('Tonbo');
  });
});
