/**
 * Host capability manifest exposed to ` ```genui ` surfaces under the `lody`
 * namespace. Every member is fire-and-forget (the confined evaluator is
 * synchronous and has no Promise support), validates untrusted model arguments,
 * and is gated by `GenuiSurface` to run only inside user-triggered event
 * handlers — never passively during render.
 */
import {
  GenuiConnectorSetupRequestSchema,
  parseTodayDate,
  parseTodayFocus,
  type GenuiConnectorSetupRequest,
  type SessionId,
  type TodayDate,
} from '@lody/shared';
import { parseSessionLink, parseTodayLink, type TodayLink } from '@lody/shared/session-link';
import type { SessionNavigationTarget } from '@/lib/session-navigation';

export type GenuiToastTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger' | 'error';

export interface GenuiOpenFileOptions {
  readonly line?: number;
  readonly endLine?: number;
}

export interface GenuiOpenTodayOptions {
  readonly date?: string;
  readonly focus?: string;
  readonly userId?: string;
}

export interface GenuiCapabilitiesHost {
  readonly workspaceId?: string | null;
  readonly currentUserId?: string | null;
  readonly sendPrompt: (prompt: string) => void;
  readonly fillPrompt?: (text: string) => void;
  readonly copyText?: (text: string) => Promise<void> | void;
  readonly openFile?: (filePath: string) => void;
  readonly openSession?: (target: SessionNavigationTarget & { workspaceId?: string }) => void;
  readonly openToday?: (target: TodayLink) => void;
  /** Opens a trusted native connector setup/pairing dialog (never collects secrets in GenUI). */
  readonly openConnectorSetup?: (request: GenuiConnectorSetupRequest) => void;
  readonly showToast?: (
    message: string,
    tone: 'neutral' | 'success' | 'warning' | 'danger'
  ) => void;
  readonly downloadFile?: (filename: string, content: string, mimeType: string) => void;
  /** Override for deterministic tests; defaults to local calendar YYYY-MM-DD. */
  readonly getTodayDate?: () => TodayDate;
  readonly copiedLabel?: string;
  readonly copyFailedLabel?: string;
  readonly downloadTooLargeLabel?: string;
  readonly sessionUnavailableLabel?: string;
}

export type GenuiCapabilities = {
  readonly sendPrompt: (prompt: unknown) => void;
  readonly fillPrompt: (text: unknown) => void;
  readonly copy: (text: unknown) => void;
  readonly openFile: (path: unknown, options?: unknown) => void;
  readonly openSession: (target: unknown) => void;
  readonly openToday: (target?: unknown) => void;
  readonly openConnectorSetup: (request: unknown) => void;
  readonly downloadText: (filename: unknown, content: unknown) => void;
  readonly toast: (message: unknown, tone?: unknown) => void;
};

const BARE_SESSION_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/u;
const EXISTING_LINE_SUFFIX_PATTERN = /(?::\d+(?:-\d+)?|#L\d+(?:C\d+)?(?:-L\d+(?:C\d+)?)?)$/iu;
const URI_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;
const MAX_DOWNLOAD_FILENAME_CHARS = 120;
const MAX_DOWNLOAD_CONTENT_CHARS = 5 * 1024 * 1024;
const MAX_TOAST_MESSAGE_CHARS = 240;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function localTodayDate(): TodayDate {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}` as TodayDate;
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const rounded = Math.floor(value);
  return rounded >= 1 ? rounded : undefined;
}

/** Format and validate a path argument for `lody.openFile`. */
export function resolveGenuiOpenFileTarget(rawPath: unknown, options?: unknown): string | null {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (!trimmed || hasControlChar(trimmed)) return null;
  // Refuse non-file URI schemes (`https:`, `javascript:`, etc.). Windows drive
  // letters (`C:\...` / `C:/...`) have a single-letter prefix followed by a slash.
  if (
    URI_SCHEME_PATTERN.test(trimmed) &&
    !/^file:\/\//iu.test(trimmed) &&
    !/^[a-zA-Z]:[/\\]/u.test(trimmed)
  ) {
    return null;
  }
  if (options && typeof options === 'object' && !EXISTING_LINE_SUFFIX_PATTERN.test(trimmed)) {
    const opts = options as Record<string, unknown>;
    const line = positiveInt(opts.line);
    if (line !== undefined) {
      const endLine = positiveInt(opts.endLine);
      return endLine !== undefined && endLine >= line
        ? `${trimmed}:${line}-${endLine}`
        : `${trimmed}:${line}`;
    }
  }
  return trimmed;
}

/** Sanitize a model-supplied filename into a safe single-segment basename. */
export function sanitizeGenuiDownloadFilename(rawName: unknown): string {
  const input = typeof rawName === 'string' ? rawName : '';
  const stripped = input
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .replace(/[/\\:*?"<>|]/gu, '-')
    .trim()
    .replace(/^\.+/u, '')
    .replace(/\.+$/u, '');
  if (!stripped) return 'download.txt';
  if (stripped.length <= MAX_DOWNLOAD_FILENAME_CHARS) return stripped;
  const dot = stripped.lastIndexOf('.');
  if (dot > 0 && stripped.length - dot <= 12) {
    const ext = stripped.slice(dot);
    return `${stripped.slice(0, MAX_DOWNLOAD_FILENAME_CHARS - ext.length)}${ext}`;
  }
  return stripped.slice(0, MAX_DOWNLOAD_FILENAME_CHARS);
}

/** Plain-text MIME type by extension; never emits active HTML/SVG MIME types. */
export function resolveGenuiDownloadMimeType(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.json')) return 'application/json;charset=utf-8';
  if (lower.endsWith('.csv')) return 'text/csv;charset=utf-8';
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'text/markdown;charset=utf-8';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'text/yaml;charset=utf-8';
  return 'text/plain;charset=utf-8';
}

function defaultDownloadTextFile(filename: string, content: string, mimeType: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  if (typeof URL.createObjectURL !== 'function') return;
  const blob = new Blob([content], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    queueMicrotask(() => URL.revokeObjectURL(objectUrl));
  }
}

function normalizeToastTone(raw: unknown): 'neutral' | 'success' | 'warning' | 'danger' {
  switch (raw) {
    case 'success':
      return 'success';
    case 'warning':
      return 'warning';
    case 'danger':
    case 'error':
      return 'danger';
    default:
      return 'neutral';
  }
}

export function createGenuiCapabilities(host: GenuiCapabilitiesHost): GenuiCapabilities {
  const showToast = host.showToast;
  const downloadFile = host.downloadFile ?? defaultDownloadTextFile;
  const getTodayDate = host.getTodayDate ?? localTodayDate;

  return {
    sendPrompt(prompt) {
      if (prompt === undefined || prompt === null) return;
      const text = String(prompt).trim();
      if (!text) return;
      host.sendPrompt(text);
    },

    fillPrompt(text) {
      if (text === undefined || text === null) return;
      host.fillPrompt?.(String(text));
    },

    copy(text) {
      if (text === undefined || text === null || !host.copyText) return;
      const value = String(text);
      if (!value) return;
      Promise.resolve(host.copyText(value)).then(
        () => showToast?.(host.copiedLabel ?? 'Copied', 'success'),
        () => showToast?.(host.copyFailedLabel ?? 'Unable to copy', 'danger')
      );
    },

    openFile(path, options) {
      if (!host.openFile) return;
      const target = resolveGenuiOpenFileTarget(path, options);
      if (!target) return;
      host.openFile(target);
    },

    openSession(target) {
      const notifyUnavailable = () =>
        showToast?.(host.sessionUnavailableLabel ?? 'Unable to open this conversation.', 'danger');
      if (!host.openSession || typeof target !== 'string') {
        notifyUnavailable();
        return;
      }
      const trimmed = target.trim();
      if (!trimmed) {
        notifyUnavailable();
        return;
      }
      const parsedLink = parseSessionLink(trimmed);
      if (parsedLink) {
        const workspaceId = parsedLink.workspaceId ?? host.workspaceId ?? undefined;
        host.openSession({
          sessionId: (parsedLink.tabSessionId ?? parsedLink.sessionId) as SessionId,
          ...(workspaceId ? { workspaceId } : {}),
        });
        return;
      }
      if (trimmed === '.' || trimmed === '..' || !BARE_SESSION_ID_PATTERN.test(trimmed)) {
        notifyUnavailable();
        return;
      }
      host.openSession({
        sessionId: trimmed as SessionId,
        ...(host.workspaceId ? { workspaceId: host.workspaceId } : {}),
      });
    },

    openToday(target) {
      if (!host.openToday) return;
      if (typeof target === 'string') {
        const trimmed = target.trim();
        if (trimmed) {
          const parsedLink = parseTodayLink(trimmed);
          if (parsedLink) {
            host.openToday(parsedLink);
            return;
          }
          if (!host.workspaceId || !host.currentUserId) return;
          const asDate = parseTodayDate(trimmed);
          if (asDate) {
            host.openToday({
              workspaceId: host.workspaceId,
              userId: host.currentUserId,
              date: asDate,
            });
            return;
          }
          const asFocus = parseTodayFocus(trimmed);
          if (asFocus) {
            host.openToday({
              workspaceId: host.workspaceId,
              userId: host.currentUserId,
              date: getTodayDate(),
              focus: asFocus,
            });
          }
          return;
        }
      }

      if (!host.workspaceId) return;
      const opts =
        target && typeof target === 'object' ? (target as Record<string, unknown>) : undefined;
      const userId =
        typeof opts?.userId === 'string' && opts.userId.trim()
          ? opts.userId.trim()
          : host.currentUserId;
      if (!userId) return;
      const date =
        typeof opts?.date === 'string' && opts.date.trim()
          ? parseTodayDate(opts.date.trim())
          : getTodayDate();
      if (!date) return;
      let focus: TodayLink['focus'];
      if (opts?.focus !== undefined && opts.focus !== null && opts.focus !== '') {
        if (typeof opts.focus !== 'string') return;
        const parsedFocus = parseTodayFocus(opts.focus.trim());
        if (!parsedFocus) return;
        focus = parsedFocus;
      }
      host.openToday({
        workspaceId: host.workspaceId,
        userId,
        date,
        ...(focus ? { focus } : {}),
      });
    },

    openConnectorSetup(request) {
      if (!host.openConnectorSetup) return;
      const raw =
        typeof request === 'string'
          ? { pluginId: request.trim(), mode: 'credentials' as const }
          : request;
      const parsed = GenuiConnectorSetupRequestSchema.safeParse(raw);
      if (!parsed.success) return;
      host.openConnectorSetup(parsed.data);
    },

    downloadText(filename, content) {
      if (content === undefined || content === null) return;
      const text = String(content);
      if (text.length > MAX_DOWNLOAD_CONTENT_CHARS) {
        showToast?.(host.downloadTooLargeLabel ?? 'Download content exceeds size limit', 'danger');
        return;
      }
      const safeName = sanitizeGenuiDownloadFilename(filename);
      const mimeType = resolveGenuiDownloadMimeType(safeName);
      downloadFile(safeName, text, mimeType);
    },

    toast(message, tone) {
      if (!showToast || message === undefined || message === null) return;
      const text = String(message).trim();
      if (!text) return;
      const clipped =
        text.length > MAX_TOAST_MESSAGE_CHARS
          ? `${text.slice(0, MAX_TOAST_MESSAGE_CHARS - 1).trimEnd()}…`
          : text;
      showToast(clipped, normalizeToastTone(tone));
    },
  };
}
