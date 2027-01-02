// @vitest-environment jsdom
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InteractionArmedProvider, useInteractionArm } from '../src/ui/interaction-arm';
import { ContextMenu, Menu, Popover, Tooltip } from '../src/ui/armed-overlays';

let root: Root;
let container: HTMLDivElement;

function Row({ children }: { children: ReactNode }) {
  const { armed, armHandlers } = useInteractionArm();
  return (
    <InteractionArmedProvider value={armed}>
      <div data-testid="row" data-armed={armed} {...armHandlers}>
        {children}
      </div>
    </InteractionArmedProvider>
  );
}

function CopyButton() {
  return (
    <Tooltip.Provider>
      <Tooltip.Root>
        <Tooltip.Trigger
          delay={0}
          render={<button type="button" className="copy" aria-label="Copy message" />}
        >
          copy
        </Tooltip.Trigger>
        <Tooltip.Content>Copy message</Tooltip.Content>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

const row = () => container.querySelector<HTMLElement>('[data-testid="row"]')!;
const copyButton = () => container.querySelector<HTMLButtonElement>('button.copy')!;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // A hover-capable pointer: touch devices mount eagerly.
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('interaction-armed overlays', () => {
  it('keeps the pressed trigger until its click is dispatched', () => {
    vi.useFakeTimers();
    let clicks = 0;
    act(() =>
      root.render(
        <Row>
          <Tooltip.Provider>
            <Tooltip.Root>
              <Tooltip.Trigger
                delay={0}
                render={<button type="button" className="copy" onClick={() => (clicks += 1)} />}
              >
                copy
              </Tooltip.Trigger>
              <Tooltip.Content>Copy message</Tooltip.Content>
            </Tooltip.Root>
          </Tooltip.Provider>
        </Row>
      )
    );
    const pressed = copyButton();

    // A press with no pointer entry first (a row scrolled under a still
    // pointer): the focus it brings must not swap the node mid-press, or the
    // browser drops the click.
    act(() => {
      pressed.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      pressed.focus();
    });
    expect(row().dataset.armed).toBe('false');
    expect(copyButton()).toBe(pressed);

    act(() => {
      pressed.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      pressed.click();
    });
    expect(clicks).toBe(1);
    expect(copyButton()).toBe(pressed);

    act(() => {
      vi.runAllTimers();
    });
    expect(row().dataset.armed).toBe('true');
    expect(copyButton().hasAttribute('data-base-ui-tooltip-trigger')).toBe(true);
    vi.useRealTimers();
  });

  it('hands a focus that armed the row back to the same trigger', () => {
    act(() =>
      root.render(
        <Row>
          <button type="button" className="first">
            first
          </button>
          <CopyButton />
        </Row>
      )
    );
    const before = copyButton();
    act(() => {
      before.focus();
    });

    expect(row().dataset.armed).toBe('true');
    expect(document.activeElement).toBe(copyButton());
  });

  it('mounts an overlay its owner opens even while the row is unarmed', () => {
    act(() =>
      root.render(
        <Row>
          <Popover.Root open>
            <Popover.Trigger render={<button type="button" />}>config</Popover.Trigger>
            <Popover.Content>Run configuration</Popover.Content>
          </Popover.Root>
        </Row>
      )
    );
    expect(document.body.textContent).toContain('Run configuration');
  });

  it('opens a lazy ContextMenu without remounting its trigger node', () => {
    let selected = 0;
    act(() =>
      root.render(
        <Row>
          <ContextMenu.Root>
            <ContextMenu.Trigger>
              <div data-testid="row-content">Row item</div>
            </ContextMenu.Trigger>
            <ContextMenu.Content>
              <ContextMenu.Item onClick={() => (selected += 1)}>Rename</ContextMenu.Item>
            </ContextMenu.Content>
          </ContextMenu.Root>
        </Row>
      )
    );

    const before = container.querySelector('[data-testid="row-content"]')!;
    expect(document.querySelector('[role="menuitem"]')).toBeNull();

    act(() => {
      before.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 })
      );
    });
    // The trigger subtree stays mounted in place while the menu opens.
    expect(container.querySelector('[data-testid="row-content"]')).toBe(before);
    const item = document.querySelector<HTMLElement>('[role="menuitem"]');
    expect(item?.textContent).toBe('Rename');

    act(() => {
      item!.click();
    });
    expect(selected).toBe(1);
  });

  it('preserves layout on ContextMenu.Trigger with render and supports nested submenus', () => {
    let moved = 0;
    act(() =>
      root.render(
        <Row>
          <ContextMenu.Root>
            <ContextMenu.Trigger
              render={
                <button type="button" data-testid="header-row" className="header-row">
                  Project header
                </button>
              }
            />
            <ContextMenu.Content>
              <ContextMenu.Submenu>
                <ContextMenu.SubmenuTrigger>Move to Section</ContextMenu.SubmenuTrigger>
                <ContextMenu.SubmenuContent>
                  <ContextMenu.Item onClick={() => (moved += 1)}>Maintenance</ContextMenu.Item>
                </ContextMenu.SubmenuContent>
              </ContextMenu.Submenu>
            </ContextMenu.Content>
          </ContextMenu.Root>
        </Row>
      )
    );

    const header = container.querySelector<HTMLButtonElement>('[data-testid="header-row"]')!;
    expect(header.style.display).toBe('');

    act(() => {
      header.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 30 })
      );
    });
    const subTrigger = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (el) => el.textContent === 'Move to Section'
    );
    expect(subTrigger).toBeDefined();

    act(() => {
      subTrigger!.click();
    });
    const subItem = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (el) => el.textContent === 'Maintenance'
    );
    expect(subItem).toBeDefined();

    act(() => {
      subItem!.click();
    });
    expect(moved).toBe(1);
  });

  it('opens an unarmed uncontrolled Popover on the first click without swallowing it', () => {
    vi.useFakeTimers();
    act(() =>
      root.render(
        <Row>
          <Popover.Root>
            <Popover.Trigger render={<button type="button" className="author" />}>
              Author
            </Popover.Trigger>
            <Popover.Content>Sender details</Popover.Content>
          </Popover.Root>
        </Row>
      )
    );

    const trigger = container.querySelector<HTMLButtonElement>('button.author')!;
    act(() => {
      trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      trigger.click();
    });
    expect(document.body.textContent).toContain('Sender details');

    // Subsequent row arming must not remount the popover root and close it.
    act(() => {
      vi.runAllTimers();
    });
    expect(row().dataset.armed).toBe('true');
    expect(document.body.textContent).toContain('Sender details');
    vi.useRealTimers();
  });

  it('opens an unarmed controlled Popover nested inside a Tooltip on the first click', () => {
    vi.useFakeTimers();
    function ControlledTurnConfig() {
      const [open, setOpen] = useState(false);
      return (
        <Row>
          <Popover.Root open={open} onOpenChange={setOpen}>
            <Tooltip.Provider>
              <Tooltip.Root>
                <Tooltip.Trigger
                  render={
                    <Popover.Trigger
                      render={
                        <button type="button" className="turn-config">
                          Info
                        </button>
                      }
                    />
                  }
                />
                <Tooltip.Content>View turn configuration</Tooltip.Content>
              </Tooltip.Root>
            </Tooltip.Provider>
            <Popover.Content>Turn configuration panel</Popover.Content>
          </Popover.Root>
        </Row>
      );
    }

    act(() => root.render(<ControlledTurnConfig />));
    const trigger = container.querySelector<HTMLButtonElement>('button.turn-config')!;
    act(() => {
      trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      trigger.click();
    });
    expect(document.body.textContent).toContain('Turn configuration panel');

    act(() => {
      vi.runAllTimers();
    });
    expect(document.body.textContent).toContain('Turn configuration panel');
    vi.useRealTimers();
  });

  it('opens an unarmed Menu on the first click and keeps it open after arming', () => {
    vi.useFakeTimers();
    act(() =>
      root.render(
        <Row>
          <Menu.Root>
            <Menu.Trigger className="download">Download</Menu.Trigger>
            <Menu.Content>
              <Menu.Item>SVG</Menu.Item>
            </Menu.Content>
          </Menu.Root>
        </Row>
      )
    );

    const trigger = container.querySelector<HTMLButtonElement>('button.download')!;
    act(() => {
      trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      trigger.click();
    });
    expect(document.querySelector('[role="menuitem"]')?.textContent).toBe('SVG');

    act(() => {
      vi.runAllTimers();
    });
    expect(document.querySelector('[role="menuitem"]')?.textContent).toBe('SVG');
    vi.useRealTimers();
  });

  it('replays pointer entry onto a newly armed edge Tooltip trigger', () => {
    vi.useFakeTimers();
    act(() =>
      root.render(
        <Row>
          <CopyButton />
        </Row>
      )
    );

    const trigger = copyButton();
    act(() => {
      trigger.dispatchEvent(
        new MouseEvent('pointerover', { bubbles: true, clientX: 12, clientY: 12 })
      );
      vi.runAllTimers();
    });

    expect(row().dataset.armed).toBe('true');
    expect(document.body.textContent).toContain('Copy message');
    vi.useRealTimers();
  });
});
