import { Children, isValidElement, type ReactNode } from 'react';
import { CircleDot, GitPullRequest } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import type { PrDisplayStatus } from '@lody/shared';
import { cn } from '@lody/views/lib/cn';
import { usePullRequestLinkStatus } from '@/hooks/use-pull-request-link-status';
import { getGitHostPresentation } from '@/lib/git-host-presentation';
import { pullRequestLinkKey } from '@/lib/pull-request-link-status';
import { themeFontWeight } from '../../style/theme-scale.stylex';
import { MARKDOWN_DOM } from './markdown-selection-copy';

const styles = stylex.create({
  chip: {
    display: 'inline-flex',
    maxWidth: '100%',
    alignItems: 'baseline',
    alignSelf: 'baseline',
    gap: '0.35em',
  },
  glyph: {
    width: '0.95em',
    height: '0.95em',
    flexShrink: 0,
    alignSelf: 'center',
  },
  label: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  number: {
    flexShrink: 0,
    fontWeight: themeFontWeight.medium,
    fontVariantNumeric: 'tabular-nums',
  },
});

export type GitHubReference = {
  kind: 'pull' | 'issue';
  owner: string;
  repo: string;
  number: number;
};

const GITHUB_REFERENCE_URL_PATTERN =
  /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/(pull|issues)\/(\d+)(?:[/?#].*)?$/i;

/** A github.com pull request or issue URL (any sub-page, query or fragment). */
export function parseGitHubReferenceUrl(href: string | undefined): GitHubReference | null {
  const match = href ? GITHUB_REFERENCE_URL_PATTERN.exec(href.trim()) : null;
  if (!match) return null;
  const [, owner, repo, section, number] = match;
  return {
    kind: section!.toLowerCase() === 'pull' ? 'pull' : 'issue',
    owner: owner!,
    repo: repo!,
    number: Number(number),
  };
}

/**
 * Whether a link's text only names the reference, so a chip can replace it
 * without losing words: the URL itself (an autolink), `#123`, `repo#123`,
 * `owner/repo#123`, or `PR #123` / `Issue #123`. A link with descriptive text
 * ("see the fix") stays an ordinary link.
 */
export function isGitHubReferenceLabel(label: string, reference: GitHubReference): boolean {
  const text = label.trim();
  if (!text) return false;
  const bareUrl = text.replace(/^https?:\/\/(?:www\.)?/i, '').replace(/\/$/, '');
  if (/^github\.com\//i.test(bareUrl)) {
    const parsed = parseGitHubReferenceUrl(`https://${bareUrl}`);
    return (
      parsed !== null &&
      parsed.number === reference.number &&
      parsed.kind === reference.kind &&
      parsed.owner.toLowerCase() === reference.owner.toLowerCase() &&
      parsed.repo.toLowerCase() === reference.repo.toLowerCase()
    );
  }
  const match =
    /^(?:(pr|pull request|issue)\s*)?(?:(?:([\w.-]+)\/)?([\w.-]+))?#(\d+)$/i.exec(text) ?? null;
  if (!match || Number(match[4]) !== reference.number) return false;
  const [, kindWord, owner, repo] = match;
  if (kindWord) {
    const labelKind = kindWord.toLowerCase() === 'issue' ? 'issue' : 'pull';
    if (labelKind !== reference.kind) return false;
  }
  if (owner && owner.toLowerCase() !== reference.owner.toLowerCase()) return false;
  if (repo && repo.toLowerCase() !== reference.repo.toLowerCase()) return false;
  return true;
}

/** The plain text of a markdown link's children. */
export function markdownLinkText(children: ReactNode): string {
  let text = '';
  Children.forEach(children, (child) => {
    if (typeof child === 'string' || typeof child === 'number') {
      text += String(child);
    } else if (isValidElement<{ children?: ReactNode }>(child)) {
      text += markdownLinkText(child.props.children);
    }
  });
  return text;
}

function GitHubReferenceChip({
  reference,
  status,
  className,
}: {
  reference: GitHubReference;
  status: PrDisplayStatus | null;
  className?: string;
}) {
  const visual = status ? getGitHostPresentation('github').getStatusVisual(status) : null;
  const KindIcon = visual?.icon ?? (reference.kind === 'pull' ? GitPullRequest : CircleDot);
  return (
    <span
      {...{ [MARKDOWN_DOM.githubReferenceAttr]: reference.kind }}
      data-pr-status={status ?? undefined}
      className={cn(stylex.props(styles.chip).className, className)}
    >
      {/* Keep the icon out of baseline alignment so the text supplies the inline baseline. */}
      <KindIcon {...stylex.props(styles.glyph, visual?.iconXstyle)} aria-hidden="true" />
      <span {...stylex.props(styles.label)}>{`${reference.owner}/${reference.repo}`}</span>
      <span {...stylex.props(styles.number)}>{`#${reference.number}`}</span>
    </span>
  );
}

/**
 * Pair a GitHub reference chip's inline body (`[icon] owner/repo #123`) with
 * the outer `<a>`'s accessible `aria-label` (`PR owner/repo#123` / `Issue owner/repo#123`).
 * A pull request whose status is known takes that status' icon and colour and
 * names it in the label; an unknown one keeps the plain icon in the link's ink.
 * Keeping the chip body module-private prevents callers from rendering the icon-only
 * chip without its accessible label, while avoiding hidden text nodes that leak into
 * clipboard copies, quotes, and table exports.
 */
export function useGitHubReferenceChip(
  reference: GitHubReference,
  className?: string
): { readonly ariaLabel: string; readonly content: ReactNode } {
  const { t } = useTranslation();
  const status = usePullRequestLinkStatus(
    reference.kind === 'pull'
      ? pullRequestLinkKey(`${reference.owner}/${reference.repo}`, reference.number)
      : null
  );
  const visual = status ? getGitHostPresentation('github').getStatusVisual(status) : null;
  const kindLabel =
    reference.kind === 'pull'
      ? t('sessions.githubReference.pullRequest', 'PR')
      : t('sessions.githubReference.issue', 'Issue');
  const name = `${kindLabel} ${reference.owner}/${reference.repo}#${reference.number}`;
  return {
    ariaLabel: visual ? `${name} · ${t(visual.labelKey, visual.labelFallback)}` : name,
    content: <GitHubReferenceChip reference={reference} status={status} className={className} />,
  };
}
