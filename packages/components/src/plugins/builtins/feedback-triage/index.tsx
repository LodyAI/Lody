import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from 'i18next';
import * as stylex from '@stylexjs/stylex';
import { Layers } from 'lucide-react';
import {
  SidebarRow,
  defineClientPlugin,
  lodyQueries,
  useLody,
  useLodyQuery,
  useQuery,
  type MachineRef,
  type MatchedToolRenderProps,
  type SidebarItemProps,
  type WorkspaceRef,
} from '@lody/plugin-sdk/client';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  FEEDBACK_TRIAGE_PLUGIN_ID,
  FEEDBACK_TRIAGE_TOOL_IDS,
  TriageUpsertCardInputSchema,
  TriageUpsertCardOutputSchema,
} from '@lody/shared/plugins/feedback-triage';
import { renderInlineMarkdown } from '../../../components/settings/skill-markdown';
import { PriorityBadge, SourceMark } from './card-parts';
import { getFeedbackTriageCopy } from './copy';
import { getDeckDescriptor, triageMachineInstallations } from './descriptors';
import { FeedbackTriageScreen } from './triage-deck-screen';
import { FeedbackTriageSettingsPage } from './triage-settings';

const styles = stylex.create({
  sidebarIcon: {
    width: '16px',
    height: '16px',
  },
  // The same card the deck deals, small enough to sit in a conversation.
  toolCard: {
    marginTop: space[2],
    paddingBlock: space[3],
    paddingInline: space[4],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    backgroundColor: colors.elevatedBackground,
    boxShadow: shadow.card,
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  toolHeader: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
    minHeight: '24px',
  },
  toolStatus: {
    marginInlineStart: 'auto',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  toolTitle: {
    margin: 0,
    fontSize: text.calloutSize,
    lineHeight: text.calloutLeading,
    fontWeight: 600,
    letterSpacing: text.headingTracking,
    textWrap: 'balance',
    color: colors.label,
  },
  toolSummary: {
    margin: 0,
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: 3,
    overflow: 'hidden',
    fontSize: text.subheadlineSize,
    lineHeight: 1.55,
    color: colors.secondaryLabel,
  },
});

function SidebarPendingBadge({ machine }: { machine: MachineRef }) {
  const deck = useQuery(machine, getDeckDescriptor, { status: 'pending', limit: 1 });
  if (deck.status !== 'ready' || deck.data.counts.pending === 0) return null;
  return <Badge tone="running">{deck.data.counts.pending}</Badge>;
}

function FeedbackTriageSidebarEntry({ workspace }: SidebarItemProps) {
  const { i18n } = useTranslation();
  const copy = useMemo(
    () => getFeedbackTriageCopy(i18n.resolvedLanguage ?? i18n.language),
    [i18n.language, i18n.resolvedLanguage]
  );
  const lody = useLody();
  const machines = useLodyQuery(workspace, lodyQueries.machines);
  const installed = useLodyQuery(workspace, lodyQueries.plugins);

  const activeMachine = useMemo(() => {
    if (machines.status !== 'ready' || installed.status !== 'ready') return null;
    const { enabled } = triageMachineInstallations(installed.data.items);
    const online = machines.data.items.find(
      (row) => row.presence === 'online' && enabled.has(row.machine.machineId)
    );
    return online?.machine ?? null;
  }, [installed, machines]);

  return (
    <SidebarRow
      icon={<Layers {...stylex.props(styles.sidebarIcon)} />}
      label={copy.title}
      trailing={activeMachine ? <SidebarPendingBadge machine={activeMachine} /> : undefined}
      onClick={() => lody.screens.open(workspace, 'deck')}
    />
  );
}

function InlineUpsertCardPreview({ call, session }: MatchedToolRenderProps) {
  const { i18n } = useTranslation();
  const copy = useMemo(
    () => getFeedbackTriageCopy(i18n.resolvedLanguage ?? i18n.language),
    [i18n.language, i18n.resolvedLanguage]
  );
  const lody = useLody();
  const input = TriageUpsertCardInputSchema.safeParse(call.rawInput);
  const output =
    call.status === 'completed' ? TriageUpsertCardOutputSchema.safeParse(call.rawOutput) : null;

  // The saved card wins; until it exists, show what the Agent is writing.
  const card = output?.success ? output.data.card : input.success ? input.data : null;
  const statusText = output?.success
    ? output.data.deduplicated
      ? copy.status.deduplicated
      : output.data.created
        ? copy.status.cardAdded
        : copy.status.cardUpdated
    : call.status === 'running'
      ? copy.status.savingCard
      : null;

  return (
    <div {...stylex.props(styles.toolCard)}>
      <div {...stylex.props(styles.toolHeader)}>
        {card ? (
          <>
            <SourceMark kind={card.sourceKind} sourceId={card.sourceId} copy={copy} />
            <PriorityBadge priority={card.priority} />
          </>
        ) : null}
        <span {...stylex.props(styles.toolStatus)}>{statusText}</span>
        <Button
          size="mini"
          variant="secondary"
          onClick={() =>
            lody.screens.open({ workspaceId: session.workspaceId } as WorkspaceRef, 'deck')
          }
        >
          {copy.actions.openDeck}
        </Button>
      </div>
      <p {...stylex.props(styles.toolTitle)}>{card?.title ?? call.title}</p>
      {card ? (
        <p {...stylex.props(styles.toolSummary)}>{renderInlineMarkdown(card.summary, 'summary')}</p>
      ) : null}
    </div>
  );
}

export default defineClientPlugin((lody) => {
  lody.screens.add({
    id: 'deck',
    title: i18next.t('extensions.feedbackTriage.title', 'Feedback Triage'),
    nav: 'command-only',
    Component: FeedbackTriageScreen,
  });

  lody.sidebar.headerItems.add({
    id: 'feedback-triage-sidebar-entry',
    Component: FeedbackTriageSidebarEntry,
  });

  lody.settings.pages.add({
    id: 'feedback-triage',
    title: i18next.t('extensions.feedbackTriage.title', 'Feedback Triage'),
    binding: 'workspace',
    Component: FeedbackTriageSettingsPage,
  });

  lody.tools.matchRender({
    id: 'feedback-triage-upsert-card',
    match: {
      toolNames: [`plugin__${FEEDBACK_TRIAGE_PLUGIN_ID}__${FEEDBACK_TRIAGE_TOOL_IDS.upsertCard}`],
    },
    mode: 'enhance',
    Component: InlineUpsertCardPreview,
  });
});

export {
  FeedbackTriageScreen,
  FeedbackTriageSettingsPage,
  FeedbackTriageSidebarEntry,
  InlineUpsertCardPreview,
};
