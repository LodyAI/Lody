const UUID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const PREFIXED_WORKTREE_ID_PATTERN =
  /\b(?:session[-_]|sess[-_]|t3[-_]|lody[-_]|wt[-_])[0-9a-f]{8}(?:-[0-9a-f]{8,})+\b/i;
const OPAQUE_ID_PATTERN = /^(?:session[-_]|sess[-_]|t3[-_]|lody[-_]|wt[-_])?[0-9a-f]{16,}$/i;

export function isOpaqueTerminalTitle(title: string, sessionId?: string): boolean {
  const trimmed = title.trim();
  if (!trimmed || trimmed.toLowerCase() === 'shell') return true;
  if (
    UUID_PATTERN.test(trimmed) ||
    PREFIXED_WORKTREE_ID_PATTERN.test(trimmed) ||
    OPAQUE_ID_PATTERN.test(trimmed)
  ) {
    return true;
  }
  if (sessionId && sessionId.length >= 8 && trimmed.includes(sessionId)) {
    return true;
  }
  return false;
}

export function resolveTerminalTabTitle(
  rawTitle: string | undefined,
  options: {
    sessionId?: string;
    defaultTitle?: string;
    fallbackLabel: string;
  }
): string {
  const candidate = rawTitle?.trim() ?? '';
  if (candidate && !isOpaqueTerminalTitle(candidate, options.sessionId)) {
    return candidate;
  }
  const preferred = options.defaultTitle?.trim() ?? '';
  if (preferred && !isOpaqueTerminalTitle(preferred, options.sessionId)) {
    return preferred;
  }
  return options.fallbackLabel;
}
