import type { PullRequestProvider } from '@lody/shared';
import type { TFunction } from 'i18next';

type PrPromptTarget = {
  provider?: PullRequestProvider | null;
  repoFullName: string;
  prNumber: number | null;
  prUrl: string;
};

const prLabel = (args: PrPromptTarget) => {
  if (!args.prNumber) return args.prUrl;
  return args.provider === 'gitlab' ? `!${args.prNumber}` : `#${args.prNumber}`;
};

/** The user's request plus the PR/MR identity; the agent reads the failing checks itself. */
export function buildFixCiErrorsPrompt(args: PrPromptTarget, t: TFunction): string {
  const key =
    args.provider === 'gitlab' ? 'sessions.prompts.fixCiErrorsMr' : 'sessions.prompts.fixCiErrors';
  return t(key, {
    repoFullName: args.repoFullName,
    prLabel: prLabel(args),
    prUrl: args.prUrl,
  });
}

export function buildResolvePrConflictsPrompt(args: PrPromptTarget, t: TFunction): string {
  const key =
    args.provider === 'gitlab'
      ? 'sessions.prompts.resolveConflictsMr'
      : 'sessions.prompts.resolveConflicts';
  return t(key, {
    repoFullName: args.repoFullName,
    prLabel: prLabel(args),
    prUrl: args.prUrl,
  });
}
