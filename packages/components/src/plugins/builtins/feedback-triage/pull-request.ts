import { githubSetPullRequestState, type GitHubPullRequestDetails } from '@lody/shared';
import type { TriageCard } from '@lody/shared/plugins/feedback-triage';
import { parseGitHubReferenceUrl } from '../../../components/ai-gui/github-reference-link';
import { withGitHubOperationTokenRetry } from '../../../lib/github-token';

export interface TriagePullRequest {
  repoFullName: string;
  number: number;
}

/**
 * The pull request a card stands for, or null when the card does not say so
 * plainly. An Agent wrote these fields, and closing acts on them directly, so a
 * link that disagrees with the number or repository on the card names nothing.
 */
export function pullRequestOfCard(card: TriageCard): TriagePullRequest | null {
  if (card.sourceKind !== 'github_pr') return null;
  const shown = /^#?(\d+)$/.exec(card.sourceId.trim());
  if (!shown) return null;
  const number = Number(shown[1]);
  const repo = card.repo
    ?.trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\/+$/, '');
  if (!card.url) {
    return repo && /^[\w.-]+\/[\w.-]+$/.test(repo) ? { repoFullName: repo, number } : null;
  }
  const link = parseGitHubReferenceUrl(card.url);
  if (link?.kind !== 'pull' || link.number !== number) return null;
  const linked = `${link.owner}/${link.repo}`;
  if (repo && repo.toLowerCase() !== linked.toLowerCase()) return null;
  return { repoFullName: linked, number };
}

export function setTriagePullRequestState(
  workspaceId: string,
  pr: TriagePullRequest,
  state: 'open' | 'closed'
): Promise<GitHubPullRequestDetails> {
  return withGitHubOperationTokenRetry(workspaceId, pr.repoFullName, 'write', (token) =>
    githubSetPullRequestState(token, pr.repoFullName, pr.number, state)
  );
}
