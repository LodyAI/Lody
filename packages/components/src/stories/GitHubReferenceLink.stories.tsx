import { useLayoutEffect } from 'react';
import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import type { PrDisplayStatus } from '@lody/shared';
import { MarkdownRenderer } from '@/components/ai-gui/markdown-renderer';
import { pullRequestLinkKey, pullRequestLinkStatusStore } from '@/lib/pull-request-link-status';

const styles = stylex.create({
  page: { maxWidth: '48rem', padding: '1.5rem' },
});

const REPO = 'acme/app';
const STATUSES: Record<number, PrDisplayStatus> = {
  101: 'open',
  102: 'draft',
  103: 'queued',
  104: 'merged',
  105: 'closed',
};

const TEXT = `### Pull requests in this release

- https://github.com/${REPO}/pull/101 — Open
- https://github.com/${REPO}/pull/102 — Draft
- https://github.com/${REPO}/pull/103 — In the merge queue
- https://github.com/${REPO}/pull/104 — Merged
- https://github.com/${REPO}/pull/105 — Closed
- https://github.com/${REPO}/pull/106 — Status not known: still loading, no access, or the request failed
- https://github.com/${REPO}/issues/107 — An issue keeps its own icon

In a sentence, [#104](https://github.com/${REPO}/pull/104) follows [#105](https://github.com/${REPO}/pull/105), and [a link with its own words](https://github.com/${REPO}/pull/101) stays a plain link.`;

function GitHubReferenceLinks() {
  // No workspace resolves statuses in Storybook, so the story publishes them.
  useLayoutEffect(() => {
    pullRequestLinkStatusStore.publish(
      new Map(
        Object.entries(STATUSES).map(([number, status]) => [
          pullRequestLinkKey(REPO, Number(number)),
          status,
        ])
      )
    );
    return () => pullRequestLinkStatusStore.clear();
  }, []);
  return (
    <div {...stylex.props(styles.page)}>
      <MarkdownRenderer text={TEXT} />
    </div>
  );
}

const meta: Meta<typeof GitHubReferenceLinks> = {
  title: 'Conversation/GitHub reference link',
  component: GitHubReferenceLinks,
};

export default meta;
type Story = StoryObj<typeof GitHubReferenceLinks>;

export const Light: Story = { globals: { theme: 'light' } };
export const Dark: Story = { globals: { theme: 'dark' } };
