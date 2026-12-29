import type { ComponentType, ReactNode, SVGProps } from 'react';
import * as stylex from '@stylexjs/stylex';
import {
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Github,
} from 'lucide-react';

export type GitHostKind = 'github' | 'gitlab';
export type PrStatus = 'open' | 'merged' | 'closed' | 'draft';
/** `PrStatus` plus `queued`: an open change request waiting in the host's merge queue. */
export type PrDisplayStatus = PrStatus | 'queued';

export type ParsedPullRequestUrl = {
  provider: GitHostKind;
  number: number;
};

export function parsePullRequestUrl(url: string): ParsedPullRequestUrl | null {
  try {
    const parsed = new URL(url);
    const githubMatch = parsed.pathname.match(/\/pull\/(\d+)(?:\/|$)/);
    if (githubMatch?.[1]) {
      return { provider: 'github', number: Number(githubMatch[1]) };
    }
    const gitlabMatch = parsed.pathname.match(/\/-\/merge_requests\/(\d+)(?:\/|$)/);
    if (gitlabMatch?.[1]) {
      return { provider: 'gitlab', number: Number(gitlabMatch[1]) };
    }
    return null;
  } catch {
    return null;
  }
}

export function formatPullRequestNumber(provider: GitHostKind, number: number): string {
  return provider === 'gitlab' ? `!${number}` : `#${number}`;
}

export type GitHostIconProps = SVGProps<SVGSVGElement> & {
  size?: number | string;
  strokeWidth?: number | string;
};

export type GitHostIconComponent = ComponentType<GitHostIconProps>;

export type ChangeRequestStatusVisual = {
  icon: GitHostIconComponent;
  iconXstyle: stylex.StyleXStyles;
  labelKey: string;
  labelFallback: string;
};

type GitHostPresentationBase = {
  readonly displayName: string;
  readonly BrandIcon: GitHostIconComponent;
  formatNumber(number: number): string;
  formatShortRef(number: number): string;
  readonly statusVisuals: Record<PrDisplayStatus, ChangeRequestStatusVisual>;
  getStatusVisual(status: PrDisplayStatus): ChangeRequestStatusVisual;
  readonly openExternalLabelKey: string;
  readonly openExternalLabelFallback: string;
};

export type GitHostPresentation =
  | (GitHostPresentationBase & {
      readonly kind: 'github';
      readonly shortLabel: 'PR';
    })
  | (GitHostPresentationBase & {
      readonly kind: 'gitlab';
      readonly shortLabel: 'MR';
    });

const statusToneStyles = stylex.create({
  open: { color: 'hsl(var(--github-open) / 1)' },
  merged: { color: 'hsl(var(--github-merged))' },
  closed: { color: 'hsl(var(--github-closed) / 1)' },
  draft: { color: 'hsl(var(--github-draft) / 1)' },
  queued: { color: 'hsl(var(--github-queued) / 1)' },
});

function SvgIcon({
  size,
  strokeWidth = 2,
  children,
  ...props
}: GitHostIconProps & { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      width={size ?? props.width ?? 24}
      height={size ?? props.height ?? 24}
      {...props}
    >
      {children}
    </svg>
  );
}

export const GitLabIcon: GitHostIconComponent = (props) => (
  <SvgIcon {...props}>
    <path d="m22 13.29-3.33-10a.42.42 0 0 0-.14-.18.38.38 0 0 0-.22-.11.39.39 0 0 0-.23.07.42.42 0 0 0-.14.18l-2.26 6.67H8.32L6.1 3.26a.42.42 0 0 0-.1-.18.38.38 0 0 0-.26-.08.39.39 0 0 0-.23.07.42.42 0 0 0-.14.18L2 13.29a.74.74 0 0 0 .27.83L12 21l9.69-6.88a.71.71 0 0 0 .31-.83Z" />
  </SvgIcon>
);

const GitLabMergeRequestIcon: GitHostIconComponent = (props) => (
  <SvgIcon {...props}>
    <circle cx="6" cy="6" r="3" />
    <circle cx="6" cy="18" r="3" />
    <circle cx="18" cy="18" r="3" />
    <path d="M6 9v6" />
    <path d="M18 15v-3a6 6 0 0 0-6-6h-1" />
    <path d="m14 3-3 3 3 3" />
  </SvgIcon>
);

const GitLabMergeRequestDraftIcon: GitHostIconComponent = (props) => (
  <SvgIcon {...props}>
    <circle cx="6" cy="6" r="3" />
    <circle cx="6" cy="18" r="3" />
    <circle cx="18" cy="18" r="3" />
    <path d="M6 9v6" />
    <path d="M18 15v-1" />
    <path d="M18 10V9" />
    <path d="M13 6h-2" />
  </SvgIcon>
);

const GitLabMergeRequestClosedIcon: GitHostIconComponent = (props) => (
  <SvgIcon {...props}>
    <circle cx="6" cy="6" r="3" />
    <circle cx="6" cy="18" r="3" />
    <circle cx="18" cy="18" r="3" />
    <path d="M6 9v6" />
    <path d="m15 4 6 6" />
    <path d="m21 4-6 6" />
    <path d="M18 15v-2" />
  </SvgIcon>
);

/**
 * GitHub Primer `git-merge-queue` silhouette on Lucide's 24x24 stroke grid, so it
 * matches the other status marks in size and weight and works under the sidebar's
 * CI verdict mask.
 */
export const GitMergeQueueIcon: GitHostIconComponent = ({ className, ...props }) => (
  <SvgIcon
    {...props}
    className={
      className ? `lucide lucide-git-merge-queue ${className}` : 'lucide lucide-git-merge-queue'
    }
  >
    <circle cx="5" cy="5" r="2.25" fill="currentColor" stroke="none" />
    <circle cx="10.5" cy="10.5" r="2.25" fill="currentColor" stroke="none" />
    <circle cx="17.5" cy="17.5" r="3.5" />
  </SvgIcon>
);

const STATUS_META: Record<PrDisplayStatus, Omit<ChangeRequestStatusVisual, 'icon'>> = {
  open: {
    iconXstyle: statusToneStyles.open,
    labelKey: 'sessions.pr.statusOpen',
    labelFallback: 'Open',
  },
  merged: {
    iconXstyle: statusToneStyles.merged,
    labelKey: 'sessions.pr.statusMerged',
    labelFallback: 'Merged',
  },
  closed: {
    iconXstyle: statusToneStyles.closed,
    labelKey: 'sessions.pr.statusClosed',
    labelFallback: 'Closed',
  },
  draft: {
    iconXstyle: statusToneStyles.draft,
    labelKey: 'sessions.pr.statusDraft',
    labelFallback: 'Draft',
  },
  queued: {
    iconXstyle: statusToneStyles.queued,
    labelKey: 'sessions.pr.statusQueued',
    labelFallback: 'Queued',
  },
};

function makeStatusVisuals(
  icons: Record<PrDisplayStatus, GitHostIconComponent>
): Record<PrDisplayStatus, ChangeRequestStatusVisual> {
  return {
    open: { icon: icons.open, ...STATUS_META.open },
    merged: { icon: icons.merged, ...STATUS_META.merged },
    closed: { icon: icons.closed, ...STATUS_META.closed },
    draft: { icon: icons.draft, ...STATUS_META.draft },
    queued: { icon: icons.queued, ...STATUS_META.queued },
  };
}

const GITHUB_STATUS_VISUALS = makeStatusVisuals({
  open: GitPullRequest,
  merged: GitMerge,
  closed: GitPullRequestClosed,
  draft: GitPullRequestDraft,
  queued: GitMergeQueueIcon,
});

const GITLAB_STATUS_VISUALS = makeStatusVisuals({
  open: GitLabMergeRequestIcon,
  merged: GitMerge,
  closed: GitLabMergeRequestClosedIcon,
  draft: GitLabMergeRequestDraftIcon,
  queued: GitMergeQueueIcon,
});

const PRESENTATIONS: Record<GitHostKind, GitHostPresentation> = {
  github: {
    kind: 'github',
    displayName: 'GitHub',
    shortLabel: 'PR',
    BrandIcon: Github,
    formatNumber: (n) => formatPullRequestNumber('github', n),
    formatShortRef: (n) => `PR ${formatPullRequestNumber('github', n)}`,
    statusVisuals: GITHUB_STATUS_VISUALS,
    getStatusVisual: (status) => GITHUB_STATUS_VISUALS[status] ?? GITHUB_STATUS_VISUALS.open,
    openExternalLabelKey: 'sessions.prTab.openOnGitHub',
    openExternalLabelFallback: 'Open on GitHub',
  },
  gitlab: {
    kind: 'gitlab',
    displayName: 'GitLab',
    shortLabel: 'MR',
    BrandIcon: GitLabIcon,
    formatNumber: (n) => formatPullRequestNumber('gitlab', n),
    formatShortRef: (n) => `MR ${formatPullRequestNumber('gitlab', n)}`,
    statusVisuals: GITLAB_STATUS_VISUALS,
    getStatusVisual: (status) => GITLAB_STATUS_VISUALS[status] ?? GITLAB_STATUS_VISUALS.open,
    openExternalLabelKey: 'sessions.prTab.openOnGitLab',
    openExternalLabelFallback: 'Open on GitLab',
  },
};

export function getGitHostPresentation(provider?: GitHostKind | null): GitHostPresentation {
  return provider && Object.hasOwn(PRESENTATIONS, provider)
    ? PRESENTATIONS[provider]
    : PRESENTATIONS.github;
}

export function findGitHostPresentationFromUrl(url?: string | null): GitHostPresentation | null {
  const provider = url ? parsePullRequestUrl(url)?.provider : undefined;
  return provider ? PRESENTATIONS[provider] : null;
}

export function resolveGitHostPresentationFromUrl(url?: string | null): GitHostPresentation {
  return findGitHostPresentationFromUrl(url) ?? PRESENTATIONS.github;
}
