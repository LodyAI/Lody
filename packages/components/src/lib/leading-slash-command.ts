/** Leading `/plan` is a command. A second `/` in that token (`/tmp/a.md`) is a path. */
export function isLeadingSlashCommandPrompt(prompt: string): boolean {
  const trimmed = prompt.trimStart();
  if (!trimmed.startsWith('/')) return false;
  const splitAt = trimmed.search(/\s/);
  const token = splitAt === -1 ? trimmed : trimmed.slice(0, splitAt);
  return !token.slice(1).includes('/');
}
