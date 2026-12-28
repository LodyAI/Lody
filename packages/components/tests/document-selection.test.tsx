// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DocumentSelection } from '../src/lib/document-selection';
import { DocumentSelectionEditor } from '../src/components/sessions/document-selection-editor';
import {
  DocumentCaptureButton,
  DocumentSelectionSurface,
  useDocumentSelection,
} from '../src/components/sessions/document-selection-surface';
import { createTestI18n, withTestI18n } from './test-i18n';

const testI18n = createTestI18n();

describe('document selection ownership', () => {
  let root: Root, container: HTMLDivElement;
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const button = (label: string) =>
    Array.from(container.querySelectorAll('button')).find(
      (element) => element.textContent === label || element.getAttribute('aria-label') === label
    )!;
  function Picker({ read }: { read: (signal: AbortSignal) => Promise<DocumentSelection> }) {
    const select = useDocumentSelection();
    return createElement(
      'button',
      { disabled: !select, onClick: () => select?.(read) },
      'Pick cells'
    );
  }
  const render = async (
    child: ReactNode,
    source = 'revision-1',
    active = true,
    onAdd: (selection: DocumentSelection) => boolean = () => true
  ) => {
    await act(async () =>
      root.render(
        withTestI18n(
          <DocumentSelectionSurface
            path="report.xlsx"
            source={source}
            active={active}
            onAdd={onAdd}
          >
            {child}
          </DocumentSelectionSurface>,
          testI18n
        )
      )
    );
  };
  it.each(['source', 'hidden'] as const)(
    'discards a late selection when the %s changes',
    async (change) => {
      let finish!: (value: DocumentSelection) => void;
      let signal!: AbortSignal;
      const pending = new Promise<DocumentSelection>((resolve) => {
        finish = resolve;
      });
      const child = createElement(Picker, {
        read: (current) => {
          signal = current;
          return pending;
        },
      });
      await render(child);
      await act(async () => button('Pick cells').click());
      await render(child, change === 'source' ? 'revision-2' : 'revision-1', change !== 'hidden');
      expect(signal.aborted).toBe(true);
      await act(async () => finish({ path: 'report.xlsx', location: 'A1', text: 'old selection' }));
      expect(container.textContent).not.toContain('old selection');
      expect(container.querySelector('[aria-label="Selection annotation"]')).toBeNull();
    }
  );
  it('retains a rejected selection for retry and clears it only after handoff', async () => {
    let accepted = false;
    const received: DocumentSelection[] = [];
    await render(
      createElement(Picker, {
        read: async () => ({ path: 'report.xlsx', location: 'A1', text: 'North' }),
      }),
      'revision-1',
      true,
      (selection) => {
        if (!accepted) return false;
        received.push(selection);
        return true;
      }
    );
    await act(async () => button('Pick cells').click());
    await act(async () => button('Add to chat').click());
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).toContain('North');
    accepted = true;
    await act(async () => button('Add to chat').click());
    expect(received).toEqual([{ path: 'report.xlsx', location: 'A1', text: 'North', comment: '' }]);
    expect(container.querySelector('[aria-label="Selection annotation"]')).toBeNull();
  });
  it('cancels region mode with Escape without staging any content', async () => {
    await render(createElement(DocumentCaptureButton));
    await act(async () => button('Select screenshot area').click());
    const overlay = container.querySelector<HTMLElement>('[data-document-selection-overlay]')!;
    expect(document.activeElement).toBe(overlay);
    await act(async () =>
      overlay.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    );
    expect(container.querySelector('[data-document-selection-overlay]')).toBeNull();
    expect(container.querySelector('[aria-label="Selection annotation"]')).toBeNull();
  });
});

describe('image markup editor header and swatch selection', () => {
  let root: Root, container: HTMLDivElement;
  let getContextSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    getContextSpy.mockRestore();
  });

  const button = (label: string) =>
    Array.from(container.querySelectorAll('button')).find(
      (element) => element.textContent === label || element.getAttribute('aria-label') === label
    );

  const createCanvas = () => {
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 200;
    return canvas;
  };

  it('renders top header actions separate from bottom markup tools and invokes cancel from Cancel and Close', async () => {
    const onCancel = vi.fn();
    await act(async () =>
      root.render(
        withTestI18n(
          <DocumentSelectionEditor
            allowMarkup
            selection={{ path: 'captures/screenshot.png', location: 'Image' }}
            image={createCanvas()}
            onCancel={onCancel}
            onAdd={() => true}
          />,
          testI18n
        )
      )
    );

    expect(container.textContent).toContain('screenshot.png');
    const cancelButton = button('Cancel');
    const doneButton = button('Done');
    const closeButton = button('Close');
    const toolsGroup = container.querySelector('[aria-label="Markup tools"]');
    expect(cancelButton).toBeTruthy();
    expect(doneButton).toBeTruthy();
    expect(closeButton).toBeTruthy();
    expect(toolsGroup).toBeTruthy();
    expect(toolsGroup?.contains(cancelButton!)).toBe(false);
    expect(toolsGroup?.contains(doneButton!)).toBe(false);

    await act(async () => cancelButton!.click());
    await act(async () => closeButton!.click());
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it('updates aria-pressed and selected swatch ring styling when switching colors', async () => {
    await act(async () =>
      root.render(
        withTestI18n(
          <DocumentSelectionEditor
            allowMarkup
            selection={{ path: 'screenshot.png', location: 'Image' }}
            image={createCanvas()}
            onCancel={() => {}}
            onAdd={() => true}
          />,
          testI18n
        )
      )
    );

    const coral = button('Coral')!;
    const red = button('Red')!;
    const coralSwatch = coral.querySelector<HTMLSpanElement>('span[style]')!;
    const redSwatch = red.querySelector<HTMLSpanElement>('span[style]')!;

    expect(coral.getAttribute('aria-pressed')).toBe('true');
    expect(red.getAttribute('aria-pressed')).toBe('false');
    expect(coralSwatch.className).not.toBe(redSwatch.className);
    const unselectedClass = redSwatch.className;
    const selectedClass = coralSwatch.className;

    await act(async () => red.click());

    expect(coral.getAttribute('aria-pressed')).toBe('false');
    expect(red.getAttribute('aria-pressed')).toBe('true');
    expect(coralSwatch.className).toBe(unselectedClass);
    expect(redSwatch.className).toBe(selectedClass);
  });

  it('surfaces submission errors in markup mode even when no canvas image is present and allows retry', async () => {
    let accepted = false;
    const received: DocumentSelection[] = [];
    await act(async () =>
      root.render(
        withTestI18n(
          <DocumentSelectionEditor
            allowMarkup
            selection={{ path: 'folder/', location: 'Image' }}
            onCancel={() => {}}
            onAdd={(selection) => {
              if (!accepted) return false;
              received.push(selection);
              return true;
            }}
          />,
          testI18n
        )
      )
    );

    expect(container.textContent).toContain('folder/');
    await act(async () => button('Done')!.click());
    expect(container.querySelector('[role="alert"]')).not.toBeNull();

    accepted = true;
    await act(async () => button('Done')!.click());
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(received).toEqual([{ path: 'folder/', location: 'Image', comment: '' }]);
  });
});
