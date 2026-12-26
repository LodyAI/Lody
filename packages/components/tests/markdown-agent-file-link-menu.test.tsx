// @vitest-environment jsdom

import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Copy, ExternalLink, FolderOpen } from 'lucide-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentFileLinkContextMenuItemsContext,
  AgentFileLinkModifierClickContext,
  MarkdownRenderer,
} from '../src/components/ai-gui/markdown-renderer';
import {
  ExternalLinkBrowserProvider,
  resolveBuiltInBrowserLinkTarget,
} from '../src/components/ai-gui/external-link-browser-context';
import { SessionReadonlyContext } from '../src/components/ai-gui/session-readonly-context';
import { SessionSearchProvider } from '../src/components/sessions/session-search-context';
import type { MarkdownAgentFileLinkMenuItem } from '../src/hooks/use-session-file-actions';
import { InteractionArmedProvider } from '../src/ui/interaction-arm';
import { FileLinkCandidateDialog } from '../src/components/sessions/file-link-candidate-dialog';
import { initI18n } from '../src/i18n';

describe('markdown-agent-file-link-menu', () => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;

  const FILE_LINK = '[submit.ts](/Users/dev/project/src/ledger/submit.ts:366)';

  describe('agent Markdown file-link context menu', () => {
    let root: Root | undefined;
    let container: HTMLDivElement | undefined;

    beforeEach(() => {
      container = document.createElement('div');
      document.body.append(container);
      root = createRoot(container);
    });

    afterEach(async () => {
      await act(async () => root?.unmount());
      root = undefined;
      container?.remove();
      container = undefined;
      document.querySelectorAll('[role="menu"]').forEach((node) => node.remove());
    });

    const render = async (
      getItems: (href: string) => readonly MarkdownAgentFileLinkMenuItem[],
      onAgentFileLinkClick = vi.fn()
    ) => {
      await act(async () => {
        root?.render(
          createElement(
            AgentFileLinkContextMenuItemsContext.Provider,
            { value: getItems },
            createElement(MarkdownRenderer, { text: FILE_LINK, onAgentFileLinkClick })
          )
        );
      });
      const link = container?.querySelector('button[title]');
      if (!link) throw new Error('Markdown file link did not render');
      return { link, onAgentFileLinkClick };
    };

    it('keeps left-click navigation and exposes the local menu on right-click', async () => {
      const onCopy = vi.fn();
      const onOpen = vi.fn();
      const onReveal = vi.fn();
      const { link, onAgentFileLinkClick } = await render(() => [
        { kind: 'action', id: 'copy-path', label: 'Copy Path', icon: Copy, run: onCopy },
        { kind: 'action', id: 'open-file', label: 'Open File', icon: ExternalLink, run: onOpen },
        { kind: 'action', id: 'reveal', label: 'Show in Finder', icon: FolderOpen, run: onReveal },
      ]);

      await act(async () => {
        link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(onAgentFileLinkClick).toHaveBeenCalledWith(
        '/Users/dev/project/src/ledger/submit.ts:366'
      );

      await act(async () => {
        link.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            clientX: 20,
            clientY: 20,
          })
        );
        await Promise.resolve();
      });
      expect(document.body.textContent).toContain('Copy Path');
      expect(document.body.textContent).toContain('Open File');
      expect(document.body.textContent).toContain('Show in Finder');
    });

    it('arms a file link beside search highlights without losing React-owned text', async () => {
      const items = () =>
        [
          { kind: 'action', id: 'copy-path', label: 'Copy Path', icon: Copy, run: vi.fn() },
        ] as const;
      const search = {
        isOpen: true,
        query: 'ledger',
        activeBlockId: 'block',
        activeResultId: 'r1',
        blockMatches: new Map([
          [
            'block',
            {
              blockId: 'block',
              resultIds: ['r0', 'r1'],
              activeResultId: 'r1',
              activeOccurrenceIndex: 1,
            },
          ],
        ]),
        hasMatchedPrefix: () => true,
        hasActivePrefix: () => true,
      };
      const renderRow = (armed: boolean, isOpen = true) =>
        root?.render(
          createElement(
            SessionSearchProvider,
            { value: { ...search, isOpen } },
            createElement(
              InteractionArmedProvider,
              { value: armed },
              createElement(
                AgentFileLinkContextMenuItemsContext.Provider,
                { value: items },
                createElement(MarkdownRenderer, {
                  text: '1. [ledger/submit.ts](/Users/dev/project/src/ledger/submit.ts:366) posts the ledger entry',
                  searchBlockId: 'block',
                })
              )
            )
          )
        );

      await act(async () => renderRow(false));
      const marks = () =>
        [...(container?.querySelectorAll('mark[data-session-search-mark="true"]') ?? [])].map(
          (mark) => mark.getAttribute('data-search-result-id')
        );
      expect(marks()).toEqual(['r0', 'r1']);

      await act(async () => renderRow(true));
      expect(container?.querySelector('li')?.textContent).toBe(
        'ledger/submit.ts posts the ledger entry'
      );
      expect(container?.querySelector('mark[data-search-result-id="r1"]')?.textContent).toBe(
        'ledger'
      );

      await act(async () => renderRow(true, false));
      expect(marks()).toEqual([]);
      expect(container?.querySelector('li')?.textContent).toBe(
        'ledger/submit.ts posts the ledger entry'
      );
    });

    it('delegates modifier-clicks on file:/// links and Codex file cards before built-in preview', async () => {
      const handledModifierHrefs: string[] = [];
      const onAgentFileLinkClick = vi.fn();
      const onModifierClick = vi.fn(
        (href: string, event: { metaKey: boolean; shiftKey: boolean }) => {
          if (event.metaKey && !event.shiftKey) {
            handledModifierHrefs.push(href);
            return true;
          }
          return false;
        }
      );

      await act(async () => {
        root?.render(
          createElement(
            AgentFileLinkModifierClickContext.Provider,
            { value: onModifierClick },
            createElement(MarkdownRenderer, {
              text: '[report.pdf](file:///Users/dev/project/report.pdf)\n\n:codex-file-citation{path="/Users/dev/project/sheet.xlsx"}',
              onAgentFileLinkClick,
            })
          )
        );
      });

      const fileLink = container?.querySelector<HTMLButtonElement>(
        'button[title="file:///Users/dev/project/report.pdf"]'
      );
      const cardButton = container?.querySelector<HTMLButtonElement>(
        'button[aria-label="sheet.xlsx"]'
      );
      if (!fileLink || !cardButton) throw new Error('File link and Codex citation did not render');

      await act(async () => {
        fileLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(onAgentFileLinkClick).toHaveBeenCalledTimes(1);
      expect(onAgentFileLinkClick).toHaveBeenLastCalledWith('file:///Users/dev/project/report.pdf');
      expect(handledModifierHrefs).toEqual([]);

      await act(async () => {
        fileLink.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true })
        );
        cardButton.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true })
        );
      });
      expect(handledModifierHrefs).toEqual([
        'file:///Users/dev/project/report.pdf',
        '/Users/dev/project/sheet.xlsx',
      ]);
      expect(onAgentFileLinkClick).toHaveBeenCalledTimes(1);

      await act(async () => {
        cardButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(onAgentFileLinkClick).toHaveBeenCalledTimes(2);
      expect(onAgentFileLinkClick).toHaveBeenLastCalledWith('/Users/dev/project/sheet.xlsx');
    });
  });

  describe('external Markdown web-link built-in browser context menu', () => {
    let root: Root | undefined;
    let container: HTMLDivElement | undefined;

    beforeEach(() => {
      container = document.createElement('div');
      document.body.append(container);
      root = createRoot(container);
    });

    afterEach(async () => {
      await act(async () => root?.unmount());
      root = undefined;
      container?.remove();
      container = undefined;
      document.querySelectorAll('[role="menu"]').forEach((node) => node.remove());
    });

    const rightClick = async (element: Element) => {
      await act(async () => {
        element.dispatchEvent(
          new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            clientX: 24,
            clientY: 24,
          })
        );
        await Promise.resolve();
      });
    };

    it('reveals the real destination host and opens public links in the built-in browser on Electron', async () => {
      const onOpenUrl = vi.fn();
      await act(async () => {
        root?.render(
          createElement(
            ExternalLinkBrowserProvider,
            { onOpenUrl, isElectron: true, canOpenManagedPreview: true },
            createElement(MarkdownRenderer, {
              text: '[https://trusted.example](https://evil.example/docs?q=1)',
            })
          )
        );
      });

      const anchor = container?.querySelector('a');
      expect(anchor).not.toBeNull();
      await rightClick(anchor!);

      const menu = document.querySelector('[role="menu"]');
      expect(menu).not.toBeNull();
      expect(menu?.textContent).toContain('evil.example');
      const labels = [...(menu?.querySelectorAll('[role="menuitem"]') ?? [])].map((item) =>
        item.textContent?.trim()
      );
      expect(labels).toEqual(['Open in Lody Browser', 'Open in system browser', 'Copy link']);

      const openBuiltInItem = [
        ...(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []),
      ].find((item) => item.textContent?.includes('Open in Lody Browser'));
      expect(openBuiltInItem).toBeDefined();
      await act(async () => {
        openBuiltInItem?.click();
      });
      expect(onOpenUrl).toHaveBeenCalledWith('https://evil.example/docs?q=1');
    });

    it('keeps the custom context menu on Electron for private-LAN links while hiding built-in browser open', async () => {
      const onOpenUrl = vi.fn();
      await act(async () => {
        root?.render(
          createElement(
            ExternalLinkBrowserProvider,
            { onOpenUrl, isElectron: true, canOpenManagedPreview: true },
            createElement(MarkdownRenderer, { text: '[Router](http://192.168.1.1/admin)' })
          )
        );
      });

      const anchor = container?.querySelector('a');
      expect(anchor).not.toBeNull();
      await rightClick(anchor!);

      const menu = document.querySelector('[role="menu"]');
      expect(menu).not.toBeNull();
      expect(menu?.textContent).toContain('192.168.1.1');
      const labels = [...(menu?.querySelectorAll('[role="menuitem"]') ?? [])].map((item) =>
        item.textContent?.trim()
      );
      expect(labels).toEqual(['Open in system browser', 'Copy link']);
      expect(onOpenUrl).not.toHaveBeenCalled();
    });

    it('enforces security and platform boundaries for private-LAN, prohibited, preview-token, non-Electron, and readonly links', async () => {
      expect(
        resolveBuiltInBrowserLinkTarget('http://192.168.1.1/admin', {
          isElectron: true,
          canOpenManagedPreview: true,
        })
      ).toBeNull();
      expect(
        resolveBuiltInBrowserLinkTarget('http://169.254.169.254/latest/meta-data/', {
          isElectron: true,
          canOpenManagedPreview: true,
        })
      ).toBeNull();
      expect(
        resolveBuiltInBrowserLinkTarget('https://user:pass@example.com', {
          isElectron: true,
          canOpenManagedPreview: true,
        })
      ).toBeNull();
      expect(
        resolveBuiltInBrowserLinkTarget(
          'https://demo-preview.trycloudflare.com/?__lody_preview_token=secret',
          { isElectron: true, canOpenManagedPreview: true }
        )
      ).toBeNull();
      expect(
        resolveBuiltInBrowserLinkTarget('http://demo-preview.trycloudflare.com/', {
          isElectron: true,
          canOpenManagedPreview: true,
        })
      ).toBeNull();
      expect(
        resolveBuiltInBrowserLinkTarget('https://demo-preview.trycloudflare.com.:8443/', {
          isElectron: true,
          canOpenManagedPreview: true,
        })
      ).toBeNull();
      expect(
        resolveBuiltInBrowserLinkTarget('https://example.com', {
          isElectron: false,
          canOpenManagedPreview: true,
        })
      ).toBeNull();
      expect(
        resolveBuiltInBrowserLinkTarget('http://localhost:5173/app', {
          isElectron: true,
          canOpenManagedPreview: false,
        })
      ).toBeNull();
      expect(
        resolveBuiltInBrowserLinkTarget('http://localhost:5173/app', {
          isElectron: false,
          canOpenManagedPreview: true,
        })
      ).toEqual({
        logicalUrl: 'http://localhost:5173/app',
        engine: 'managed-preview',
      });

      const onOpenUrl = vi.fn();
      await act(async () => {
        root?.render(
          createElement(
            SessionReadonlyContext.Provider,
            { value: { renderImage: () => null, renderFiles: () => null } },
            createElement(
              ExternalLinkBrowserProvider,
              { onOpenUrl, isElectron: true, canOpenManagedPreview: true },
              createElement(MarkdownRenderer, { text: '[Docs](https://example.com/docs)' })
            )
          )
        );
      });

      const readonlyAnchor = container?.querySelector('a');
      expect(readonlyAnchor).not.toBeNull();
      await rightClick(readonlyAnchor!);
      expect(document.querySelector('[role="menu"]')).toBeNull();
    });
  });
});

describe('file-link-candidate-dialog', () => {
  const candidates = ['main', 'nested'].map((name) => ({
    path: `${name}/docs/guide.md`,
    absolutePath: `/repo/${name}/docs/guide.md`,
    worktreeRoot: `/repo/${name}`,
    branch: `refs/heads/${name}`,
    head: 'a'.repeat(40),
    mtimeMs: 1000,
  }));

  it.each(['select', 'cancel'])(
    'shows both identities and handles %s without guessing',
    async (action) => {
      await initI18n();
      const host = document.createElement('div');
      document.body.append(host);
      const root = createRoot(host);
      function Harness() {
        const [selected, setSelected] = useState<string | null>(null);
        return selected === null ? (
          <FileLinkCandidateDialog
            candidates={candidates}
            onSelect={(candidate) => setSelected(candidate.path)}
            onClose={() => setSelected('cancelled')}
          />
        ) : (
          <output>{selected}</output>
        );
      }
      try {
        await act(async () => root.render(<Harness />));
        expect(document.body.textContent).toContain('/repo/main/docs/guide.md');
        expect(document.body.textContent).toContain('/repo/nested/docs/guide.md');
        expect(host.querySelector('output')).toBeNull();
        const buttons = [...document.querySelectorAll('button')];
        const button =
          action === 'select'
            ? buttons.filter((item) => item.textContent === 'Open this file')[1]
            : buttons.find((item) => item.textContent === 'Cancel');
        if (!button) throw new Error('Missing file choice action');
        await act(async () => button.click());
        expect(host.querySelector('output')?.textContent).toBe(
          action === 'select' ? 'nested/docs/guide.md' : 'cancelled'
        );
      } finally {
        await act(async () => root.unmount());
        host.remove();
      }
    }
  );
});
