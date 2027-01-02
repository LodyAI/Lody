/** Leading `/plan` is a command. A second `/` in that token (`/tmp/a.md`) is a path. */
export function isLeadingSlashCommandPrompt(prompt: string): boolean {
  const trimmed = prompt.trimStart();
  if (!trimmed.startsWith('/')) return false;
  const splitAt = trimmed.search(/\s/);
  const token = splitAt === -1 ? trimmed : trimmed.slice(0, splitAt);
  return !token.slice(1).includes('/');
}

/**
 * Compose execution text from optional instruction prefixes (e.g. Agent Config
 * and Role instructions) and the user's authored prompt. An authored slash
 * command is dispatched verbatim so agent command parsing still matches.
 */
export function buildAgentPrompt(
  prompt: string,
  ...prefixes: readonly (string | null | undefined)[]
): string {
  if (isLeadingSlashCommandPrompt(prompt)) return prompt;
  return [...prefixes, prompt].filter((part) => part?.trim()).join('\n\n');
}
