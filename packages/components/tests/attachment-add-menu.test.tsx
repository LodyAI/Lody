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

  it('opens settings only for an unselected missing MCP connection and keeps selected rows toggleable', async () => {
    const opened: string[] = [];
    const selections: string[][] = [];
    const server = (id: string, selected: boolean) => ({
      id,
      name: id,
      transport: 'stdio' as const,
      createdAt: 1,
      updatedAt: 1,
      selected,
    });
    const openMenu = async () => {
      const trigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Add attachment"]'
      )!;
      await act(async () => {
        trigger.dispatchEvent(
          new TestPointerEvent('mousedown', { bubbles: true, button: 0, pointerType: 'mouse' })
        );
        await vi.advanceTimersByTimeAsync(40);
      });
      const entry = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (item) => item.textContent?.includes('MCP')
      )!;
      await act(async () => entry.click());
    };
    await act(async () => {
      root.render(
        <AttachmentAddMenu
          isMobile
          onAddAttachment={() => {}}
          mcp={{
            servers: [
              { ...server('unconfigured', false), connection: undefined },
              { ...server('chosen', true), connection: undefined },
            ].map(({ selected: _selected, ...row }) => row) as never,
            selectedIds: ['chosen', 'removed'] as never,
            missingServerIds: ['removed'] as never,
            onSelectedIdsChange: (ids) => selections.push(ids as string[]),
            onOpenServer: (id) => opened.push(id),
          }}
        />
      );
    });

    await openMenu();
    const row = (name: string) =>
      [...document.body.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find((item) =>
        item.textContent?.includes(name)
      )!;
    await act(async () => row('unconfigured').click());
    expect(opened).toEqual(['unconfigured']);
    expect(selections).toEqual([]);

    await openMenu();
    await act(async () => row('chosen').click());
    expect(opened).toEqual(['unconfigured']);
    expect(selections).toEqual([['removed']]);

    await act(async () => row('removed').click());
    expect(opened).toEqual(['unconfigured']);
    expect(selections).toEqual([['removed'], ['chosen']]);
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
});
