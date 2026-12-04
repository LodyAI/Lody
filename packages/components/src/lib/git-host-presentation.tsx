import type { ComponentType, SVGProps } from 'react';
import * as stylex from '@stylexjs/stylex';
import {
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Github,
} from 'lucide-react';
import {
  formatPullRequestNumber,
  parsePullRequestUrl,
  pullRequestShortLabel,
  type GitHostKind,
  type PrStatus,
} from '@lody/shared';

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

export interface GitHostPresentation {
  readonly kind: GitHostKind;
  readonly displayName: string;
  readonly shortLabel: 'PR' | 'MR';
  readonly BrandIcon: GitHostIconComponent;
  formatNumber(number: number): string;
  getStatusVisual(status: PrStatus): ChangeRequestStatusVisual;
  readonly statusVisuals: Record<PrStatus, ChangeRequestStatusVisual>;
  readonly openExternalLabelKey: string;
  readonly openExternalLabelFallback: string;
}

const statusToneStyles = stylex.create({
  open: { color: 'hsl(var(--github-open) / 1)' },
  merged: { color: 'hsl(var(--github-merged))' },
  closed: { color: 'hsl(var(--github-closed) / 1)' },
  draft: { color: 'hsl(var(--github-draft) / 1)' },
});

export function GitLabIcon({ size, strokeWidth = 2, ...props }: GitHostIconProps) {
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
      <path d="m22 13.29-3.33-10a.42.42 0 0 0-.14-.18.38.38 0 0 0-.22-.11.39.39 0 0 0-.23.07.42.42 0 0 0-.14.18l-2.26 6.67H8.32L6.1 3.26a.42.42 0 0 0-.1-.18.38.38 0 0 0-.26-.08.39.39 0 0 0-.23.07.42.42 0 0 0-.14.18L2 13.29a.74.74 0 0 0 .27.83L12 21l9.69-6.88a.71.71 0 0 0 .31-.83Z" />
    </svg>
  );
}

export function GitLabMergeRequestIcon({ size, strokeWidth = 2, ...props }: GitHostIconProps) {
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
      <circle cx="6" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <circle cx="18" cy="18" r="3" />
      <path d="M6 9v6" />
      <path d="M18 15v-3a6 6 0 0 0-6-6h-1" />
      <path d="m14 3-3 3 3 3" />
    </svg>
  );
}

export function GitLabMergeRequestDraftIcon({
  size,
  strokeWidth = 2,
  ...props
}: GitHostIconProps) {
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
      <circle cx="6" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <circle cx="18" cy="18" r="3" />
      <path d="M6 9v6" />
      <path d="M18 15v-1" />
      <path d="M18 10V9" />
      <path d="M13 6h-2" />
    </svg>
  );
}

export function GitLabMergeRequestClosedIcon({
  size,
  strokeWidth = 2,
  ...props
}: GitHostIconProps) {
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
      <circle cx="6" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <circle cx="18" cy="18" r="3" />
      <path d="M6 9v6" />
      <path d="m15 4 6 6" />
      <path d="m21 4-6 6" />
      <path d="M18 15v-2" />
    </svg>
  );
}

const GITHUB_STATUS_VISUALS: Record<PrStatus, ChangeRequestStatusVisual> = {
  open: {
    icon: GitPullRequest,
    iconXstyle: statusToneStyles.open,
    labelKey: 'sessions.pr.statusOpen',
    labelFallback: 'Open',
  },
  merged: {
    icon: GitMerge,
    iconXstyle: statusToneStyles.merged,
    labelKey: 'sessions.pr.statusMerged',
    labelFallback: 'Merged',
  },
  closed: {
    icon: GitPullRequestClosed,
    iconXstyle: statusToneStyles.closed,
    labelKey: 'sessions.pr.statusClosed',
    labelFallback: 'Closed',
  },
  draft: {
    icon: GitPullRequestDraft,
    iconXstyle: statusToneStyles.draft,
    labelKey: 'sessions.pr.statusDraft',
    labelFallback: 'Draft',
  },
};

const GITLAB_STATUS_VISUALS: Record<PrStatus, ChangeRequestStatusVisual> = {
  open: {
    icon: GitLabMergeRequestIcon,
    iconXstyle: statusToneStyles.open,
    labelKey: 'sessions.pr.statusOpen',
    labelFallback: 'Open',
  },
  merged: {
    icon: GitMerge,
    iconXstyle: statusToneStyles.merged,
    labelKey: 'sessions.pr.statusMerged',
    labelFallback: 'Merged',
  },
  closed: {
    icon: GitLabMergeRequestClosedIcon,
    iconXstyle: statusToneStyles.closed,
    labelKey: 'sessions.pr.statusClosed',
    labelFallback: 'Closed',
  },
  draft: {
    icon: GitLabMergeRequestDraftIcon,
    iconXstyle: statusToneStyles.draft,
    labelKey: 'sessions.pr.statusDraft',
    labelFallback: 'Draft',
  },
};

const GITHUB_PRESENTATION: GitHostPresentation = {
  kind: 'github',
  displayName: 'GitHub',
  shortLabel: pullRequestShortLabel('github'),
  BrandIcon: Github,
  formatNumber: (number) => formatPullRequestNumber('github', number),
  statusVisuals: GITHUB_STATUS_VISUALS,
  getStatusVisual: (status) => GITHUB_STATUS_VISUALS[status] ?? GITHUB_STATUS_VISUALS.open,
  openExternalLabelKey: 'sessions.prTab.openOnGitHub',
  openExternalLabelFallback: 'Open on GitHub',
};

const GITLAB_PRESENTATION: GitHostPresentation = {
  kind: 'gitlab',
  displayName: 'GitLab',
  shortLabel: pullRequestShortLabel('gitlab'),
  BrandIcon: GitLabIcon,
  formatNumber: (number) => formatPullRequestNumber('gitlab', number),
  statusVisuals: GITLAB_STATUS_VISUALS,
  getStatusVisual: (status) => GITLAB_STATUS_VISUALS[status] ?? GITLAB_STATUS_VISUALS.open,
  openExternalLabelKey: 'sessions.prTab.openOnGitLab',
  openExternalLabelFallback: 'Open on GitLab',
};

const PRESENTATIONS: Record<GitHostKind, GitHostPresentation> = {
  github: GITHUB_PRESENTATION,
  gitlab: GITLAB_PRESENTATION,
};

export function getGitHostPresentation(provider?: GitHostKind | null): GitHostPresentation {
  return provider && Object.hasOwn(PRESENTATIONS, provider)
    ? PRESENTATIONS[provider]
    : GITHUB_PRESENTATION;
}

export function resolveGitHostPresentationFromUrl(url?: string | null): GitHostPresentation {
  const provider = url ? parsePullRequestUrl(url)?.provider : undefined;
  return getGitHostPresentation(provider);
}
