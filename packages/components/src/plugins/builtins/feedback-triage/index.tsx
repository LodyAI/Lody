import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from 'i18next';
import * as stylex from '@stylexjs/stylex';
import {
  CircleDot,
  ExternalLink,
  GitPullRequest,
  Layers,
  MessageSquareText,
  Sparkles,
} from 'lucide-react';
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
import { colors, shadow, sheen } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  FEEDBACK_TRIAGE_PLUGIN_ID,
  FEEDBACK_TRIAGE_TOOL_IDS,
  TriageUpsertCardInputSchema,
  TriageUpsertCardOutputSchema,
} from '@lody/shared/plugins/feedback-triage';
import { getFeedbackTriageCopy } from './copy';
import { getDeckDescriptor, triageMachineInstallations } from './descriptors';
import { FeedbackTriageScreen } from './triage-deck-screen';
import { FeedbackTriageSettingsPage } from './triage-settings';

const styles = stylex.create({
  sidebarIcon: {
    width: '16px',
    height: '16px',
  },
  toolCard: {
    position: 'relative',
    marginTop: space[2],
    borderRadius: radius.large,
    cornerShape: corner.shape,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: `color-mix(in oklab, transparent, ${colors.accent} 24%)`,
    backgroundColor: colors.raisedBackground,
    backgroundImage: sheen.raised,
    boxShadow: shadow.card,
    overflow: 'hidden',
    display: 'flex',
    flexDirection: 'column',
  },
  toolAccentBar: {
    height: '2px',
    width: '100%',
    backgroundImage: `linear-gradient(90deg, ${colors.accent}, ${colors.success})`,
  },
  toolBody: {
    padding: space[3],
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
  },
  toolHeader: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  toolMeta: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1.5],
  },
  toolTitle: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 600,
    color: colors.label,
  },
  toolSummary: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  icon14: {
    width: '14px',
    height: '14px',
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

  const sourceKind = output?.success
    ? output.data.card.sourceKind
    : input.success
      ? input.data.sourceKind
      : null;
  const priority = output?.success
    ? output.data.card.priority
    : input.success
      ? input.data.priority
      : undefined;
  const title = output?.success
    ? output.data.card.title
    : input.success
      ? input.data.title
      : call.title;
  const summary = output?.success
    ? output.data.card.summary
    : input.success
      ? input.data.summary
      : undefined;
  const badgeText = output?.success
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
      <div {...stylex.props(styles.toolAccentBar)} aria-hidden="true" />
      <div {...stylex.props(styles.toolBody)}>
        <div {...stylex.props(styles.toolHeader)}>
          <div {...stylex.props(styles.toolMeta)}>
            {badgeText ? (
              <Badge tone={output?.success && output.data.deduplicated ? 'neutral' : 'running'}>
                {sourceKind === 'github_issue' ? (
                  <CircleDot {...stylex.props(styles.icon14)} />
                ) : sourceKind === 'github_pr' ? (
                  <GitPullRequest {...stylex.props(styles.icon14)} />
                ) : sourceKind === 'lody_feedback' ? (
                  <MessageSquareText {...stylex.props(styles.icon14)} />
                ) : (
                  <Sparkles {...stylex.props(styles.icon14)} />
                )}
                {badgeText}
              </Badge>
            ) : null}
            {priority ? (
              <Badge
                tone={
                  priority === 'p0'
                    ? 'danger'
                    : priority === 'p1'
                      ? 'warning'
                      : priority === 'p2'
                        ? 'running'
                        : 'neutral'
                }
              >
                {priority.toUpperCase()}
              </Badge>
            ) : null}
            {output?.success ? <Badge tone="neutral">{output.data.sourceKey}</Badge> : null}
          </div>
          <Button
            size="mini"
            variant="secondary"
            onClick={() =>
              lody.screens.open({ workspaceId: session.workspaceId } as WorkspaceRef, 'deck')
            }
          >
            <ExternalLink {...stylex.props(styles.icon14)} />
            {copy.actions.openDeck}
          </Button>
        </div>
        <p {...stylex.props(styles.toolTitle)}>{title}</p>
        {summary ? <p {...stylex.props(styles.toolSummary)}>{summary}</p> : null}
      </div>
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

export { FeedbackTriageScreen, FeedbackTriageSettingsPage, FeedbackTriageSidebarEntry };
