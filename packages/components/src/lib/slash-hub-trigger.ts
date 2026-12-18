import { hasBlockingOverlay, MODAL_ANCESTOR_SELECTOR } from './blocking-overlay';
import { isPreviewFocusCaptured } from './commands/preview-focus-capture';
import { isImeComposingNativeKeyboardEvent } from './ime';
import { COMPOSER_FOCUS_SELECTOR } from './menu-focus';

export type SlashTriggerChar = '/' | '、';

export type StaticSlashHubScope =
  | 'role'
  | 'agent'
  | 'model'
  | 'reasoning'
  | 'usage'
  | 'machine'
  | 'cloud-machine'
  | 'project'
  | 'branch'
  | 'permission'
  | 'mcp'
  | 'session-actions'
  | 'snooze'
  | 'status'
  | 'fork'
  | 'automation'
  | 'share'
  | 'copy'
  | 'open'
  | 'prompts'
  | 'commands';

export type SlashHubScope = StaticSlashHubScope | `config:${string}`;

export type SlashTriggerMatch = {
  trigger: SlashTriggerChar;
  triggerIndex: number;
  replaceEnd: number;
  rawQuery: string;
  inlineScope: SlashHubScope | null;
  query: string;
  hasBodyText: boolean;
  isMidSentence: boolean;
};

const INLINE_SCOPE_ALIAS_MAP: Readonly<Record<string, StaticSlashHubScope>> = {
  role: 'role',
  roles: 'role',
  agent: 'agent',
  harness: 'agent',
  model: 'model',
  reasoning: 'reasoning',
  effort: 'reasoning',
  usage: 'usage',
  quota: 'usage',
  machine: 'machine',
  cloud: 'cloud-machine',
  'cloud-machine': 'cloud-machine',
  power: 'cloud-machine',
  project: 'project',
  branch: 'branch',
  permission: 'permission',
  mode: 'permission',
  mcp: 'mcp',
  actions: 'session-actions',
  session: 'session-actions',
  'session-actions': 'session-actions',
  more: 'session-actions',
  会话: 'session-actions',
  会话操作: 'session-actions',
  操作: 'session-actions',
  更多: 'session-actions',
  snooze: 'snooze',
  later: 'snooze',
  稍后: 'snooze',
  status: 'status',
  状态: 'status',
  fork: 'fork',
  分叉: 'fork',
  automation: 'automation',
  自动化: 'automation',
  share: 'share',
  分享: 'share',
  copy: 'copy',
  复制: 'copy',
  open: 'open',
  打开: 'open',
  prompt: 'prompts',
  prompts: 'prompts',
  command: 'commands',
  commands: 'commands',
};

export function getScopeSlashToken(scope: SlashHubScope): string {
  if (scope.startsWith('config:')) {
    return scope.slice('config:'.length);
  }
  return scope;
}

export function isSlashTriggerChar(char: string | undefined): char is SlashTriggerChar {
  return char === '/' || char === '、';
}

export type DetectSlashHubTriggerOptions = {
  /** Committed mention ranges (e.g., committed `/status` command chips) that must not re-trigger the hub. */
  blockedRanges?: ReadonlyArray<{ start: number; end: number }>;
  /** Lowercase ACP command tokens that own `/<token> ` inline typing unless a scope was explicitly entered. */
  blockedInlineTokens?: ReadonlySet<string>;
};

export function detectSlashHubTrigger(
  text: string,
  caret: number,
  activeScope: SlashHubScope | null = null,
  options?: DetectSlashHubTriggerOptions
): SlashTriggerMatch | null {
  if (!text) return null;
  const clampedCaret = Math.max(0, Math.min(caret, text.length));
  if (clampedCaret === 0) return null;

  const lineStart = text.lastIndexOf('\n', clampedCaret - 1) + 1;
  const blockedRanges = options?.blockedRanges;
  const blockedInlineTokens = options?.blockedInlineTokens;

  for (let index = clampedCaret - 1; index >= lineStart; index -= 1) {
    const ch = text[index];
    if (!isSlashTriggerChar(ch)) continue;

    if (index > 0 && !/\s/.test(text[index - 1] ?? '')) {
      continue;
    }

    if (blockedRanges?.some((range) => range.start <= index && index < range.end)) {
      continue;
    }

    const rawQuery = text.slice(index + 1, clampedCaret);

    const before = text.slice(0, index);
    const after = text.slice(clampedCaret);
    const hasBodyText = before.trim().length > 0 || after.trim().length > 0;
    const isMidSentence = before.trim().length > 0;
    const makeMatch = (inlineScope: SlashHubScope | null, query: string): SlashTriggerMatch => ({
      trigger: ch,
      triggerIndex: index,
      replaceEnd: clampedCaret,
      rawQuery,
      inlineScope,
      query,
      hasBodyText,
      isMidSentence,
    });

    const scopeSepIndex = rawQuery.search(/[\s:]/);
    if (activeScope !== null) {
      const expectedToken = getScopeSlashToken(activeScope).toLowerCase();
      if (scopeSepIndex !== -1) {
        const prefixToken = rawQuery.slice(0, scopeSepIndex).toLowerCase();
        if (prefixToken === expectedToken || INLINE_SCOPE_ALIAS_MAP[prefixToken] === activeScope) {
          return makeMatch(activeScope, rawQuery.slice(scopeSepIndex + 1));
        }
      }
      if (rawQuery.toLowerCase() === expectedToken) {
        return makeMatch(activeScope, '');
      }
    }

    if (scopeSepIndex !== -1) {
      const separator = rawQuery[scopeSepIndex];
      const prefixToken = rawQuery.slice(0, scopeSepIndex).toLowerCase();
      const mappedScope = INLINE_SCOPE_ALIAS_MAP[prefixToken] ?? null;
      if (
        mappedScope &&
        (separator === ':' || (!isMidSentence && !blockedInlineTokens?.has(prefixToken)))
      ) {
        return makeMatch(mappedScope, rawQuery.slice(scopeSepIndex + 1));
      }
      return null;
    }

    if (rawQuery.includes('/') || rawQuery.includes('.')) {
      return null;
    }

    return makeMatch(null, rawQuery);
  }

  return null;
}

export function shouldDefaultHighlightSlashMatch({
  isMidSentence,
  query,
  topMatchTier,
  inSubScope = false,
}: {
  isMidSentence: boolean;
  query: string;
  topMatchTier: number | null;
  inSubScope?: boolean;
}): boolean {
  if (inSubScope) return true;
  if (!isMidSentence) return true;
  if (query.trim().length === 0) return true;
  if (topMatchTier === null) return false;
  return topMatchTier <= 2;
}

export function shouldAutoDismissZeroMatches(consecutiveZeroMatchChars: number): boolean {
  return consecutiveZeroMatchChars > 2;
}

export function stripSlashTriggerSpan(
  text: string,
  triggerIndex: number,
  replaceEnd: number
): { nextValue: string; nextCaret: number } {
  const before = text.slice(0, triggerIndex);
  const after = text.slice(replaceEnd);

  if (before.endsWith(' ') && (after.length === 0 || after.startsWith(' '))) {
    const trimmedBefore = before.slice(0, -1);
    return {
      nextValue: trimmedBefore + after,
      nextCaret: trimmedBefore.length,
    };
  }

  return {
    nextValue: before + after,
    nextCaret: before.length,
  };
}

export function replaceSlashTriggerSpan(
  text: string,
  triggerIndex: number,
  replaceEnd: number,
  replacement: string
): { nextValue: string; nextCaret: number } {
  const before = text.slice(0, triggerIndex);
  const after = text.slice(replaceEnd);
  return {
    nextValue: before + replacement + after,
    nextCaret: before.length + replacement.length,
  };
}

const EDITABLE_ANCESTOR_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="textbox"]',
  '[role="searchbox"]',
  '[role="combobox"]',
  '.monaco-editor',
  '.cm-editor',
  '.ProseMirror',
  '[data-today-node]',
  '[data-lody-composer-input]',
  COMPOSER_FOCUS_SELECTOR,
].join(', ');

function isEditableTarget(node: EventTarget | Element | null): boolean {
  if (!node || typeof (node as Element).tagName !== 'string') return false;
  const el = node as HTMLElement;
  const tag = el.tagName.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  const attr = el.getAttribute('contenteditable');
  if (attr !== null && attr.toLowerCase() !== 'false') return true;
  if (typeof el.closest === 'function') {
    if (el.closest(EDITABLE_ANCESTOR_SELECTOR) !== null) return true;
    if (el.closest(MODAL_ANCESTOR_SELECTOR) !== null) return true;
  }
  return false;
}

export function shouldTriggerGlobalSlashComposer(
  event: KeyboardEvent,
  doc: Document | null = typeof document !== 'undefined' ? document : null
): boolean {
  if (event.defaultPrevented) return false;
  if (event.key !== '/') return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  if (isImeComposingNativeKeyboardEvent(event)) return false;
  if (isPreviewFocusCaptured()) return false;
  if (isEditableTarget(event.target)) return false;
  const ownerDoc =
    doc ??
    (event.target && 'ownerDocument' in event.target
      ? ((event.target as Node).ownerDocument ?? null)
      : null);
  if (ownerDoc) {
    if (isEditableTarget(ownerDoc.activeElement)) return false;
    if (hasBlockingOverlay(ownerDoc, { includeMenus: true })) return false;
  }
  return true;
}
