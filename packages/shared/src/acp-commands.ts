import type { AcpCommandSummary } from './ai';

/** An agent's own \`/compact\` command; a same-named skill does not count. */
export function supportsNativeCompact(commands: readonly AcpCommandSummary[] | undefined): boolean {
  const matches = commands?.filter(({ name }) => name === 'compact' || name === '/compact');
  return !!matches?.length && matches.every(({ kind }) => kind !== 'skill');
}
