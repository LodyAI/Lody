import type { SVGProps } from 'react';
import { cn } from '@/lib/utils';

/**
 * GitHub Primer `git-merge-queue` silhouette drawn on Lucide's 24x24 stroke grid
 * so it matches `GitPullRequest`, `GitMerge`, `GitPullRequestClosed`, and
 * `GitPullRequestDraft` in size, weight, and `MaskedPrCiIcon` compatibility.
 */
export function GitMergeQueueIcon({
  width = 24,
  height = 24,
  strokeWidth = 2,
  className,
  ...props
}: SVGProps<SVGSVGElement>) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={width}
      height={height}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('lucide lucide-git-merge-queue', className)}
      aria-hidden="true"
      {...props}
    >
      <circle cx="5" cy="5" r="2.25" fill="currentColor" stroke="none" />
      <circle cx="10.5" cy="10.5" r="2.25" fill="currentColor" stroke="none" />
      <circle cx="17.5" cy="17.5" r="3.5" />
    </svg>
  );
}
