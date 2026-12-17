/** Extracts the active session or Bot ID from a workspace route pathname. */
export function extractActiveSessionIdFromPathname(pathname: string): string | null {
  const sessionMatch = pathname.match(/\/sessions\/([^/?#]+)/);
  if (sessionMatch?.[1]) return decodeURIComponent(sessionMatch[1]);
  const botMatch = pathname.match(/\/bots\/([^/?#]+)/);
  if (botMatch?.[1] && botMatch[1] !== 'new') return decodeURIComponent(botMatch[1]);
  return null;
}
