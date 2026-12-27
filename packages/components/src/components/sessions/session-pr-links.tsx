import * as stylex from '@stylexjs/stylex';
import { CircleAlert, Copy, Ellipsis, ExternalLink, Unlink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  formatPullRequestNumber,
  parsePullRequestUrl,
  planSessionPullRequestUnlink,
  type SessionPullRequestLinkListItem,
} from '@lody/shared';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, focus, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Spinner } from '@lody/ui/spinner';
import { Menu } from '@/ui/menu';
import { toast } from '@/lib/toast';
import { useWindowClipboard } from '@/lib/popup-window-context';
import { openExternalUrl } from '@/lib/native-browser';
import { SessionPrIcon } from '@/components/sidebar-row-shared';
import {
  findGitHostPresentationFromUrl,
  getGitHostPresentation,
} from '@/lib/git-host-presentation';

type MetaWrite = (patch: Record<string, unknown>) => Promise<void>;

/** The user's own unlink record; the renderer never writes `pullRequests`. */
export async function unlinkSessionPullRequestFromUi(
  meta: Record<string, unknown> | null | undefined,
  url: string,
  write: MetaWrite,
  nowMs: () => number = Date.now
): Promise<boolean> {
  const plan = planSessionPullRequestUnlink(meta, url, nowMs());
  if (!plan.ok) return false;
  await write({ [plan.field]: plan.value });
  return true;
}

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', minWidth: 0 },
  header: {
    display: 'flex',
    alignItems: 'baseline',
    gap: space[2],
    padding: space[2],
    borderBottom: `1px solid ${colors.separator}`,
    fontSize: text.footnoteSize,
  },
  title: { color: colors.label, fontWeight: 500 },
  count: { color: colors.secondaryLabel, fontVariantNumeric: 'tabular-nums' },
  empty: { padding: space[2], color: colors.secondaryLabel, fontSize: text.footnoteSize },
  list: { maxHeight: 280, overflowY: 'auto', padding: space[1], margin: 0, listStyle: 'none' },
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minHeight: '30px',
    paddingInline: space[1.5],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    fontSize: text.footnoteSize,
  },
  open: {
    display: 'flex',
    flex: 1,
    minWidth: 0,
    alignItems: 'flex-start',
    gap: space[2],
    paddingBlock: space[1],
    borderRadius: radius.small,
    cornerShape: corner.round,
    outlineStyle: 'none',
    boxShadow: { default: 'none', ':focus-visible': `0 0 0 ${focus.ringWidth} ${colors.accent}` },
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
  },
  label: {
    flexShrink: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.label,
    fontVariantNumeric: 'tabular-nums',
  },
  reason: {
    flexShrink: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.secondaryLabel,
  },
  glyph: { display: 'inline-flex', flexShrink: 0, marginTop: '2px', color: colors.secondaryLabel },
  text: { display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, gap: '2px' },
  labelLine: { display: 'flex', alignItems: 'center', gap: space[2], minWidth: 0 },
  detail: { color: colors.secondaryLabel, lineHeight: 1.35 },
});

function itemProvider(item: SessionPullRequestLinkListItem) {
  if (item.kind === 'associated' && item.view.provider) return item.view.provider;
  return parsePullRequestUrl(item.url)?.provider ?? null;
}

function itemLabel(item: SessionPullRequestLinkListItem): string {
  const repo = item.kind === 'associated' ? item.view.repoFullName : item.repoFullName;
  const number = item.kind === 'associated' ? item.view.number : item.number;
  const provider = itemProvider(item);
  return repo && number != null && provider
    ? `${repo}${formatPullRequestNumber(provider, number)}`
    : item.url;
}

/**
 * Every pull request a Session holds, across repositories: the primary PR
 * first, then other associations, then links the machine has not confirmed
 * (with the reason). Each row's menu opens it on GitHub, copies its link, or
 * unlinks it from the Session.
 */
export type SessionPullRequestLinksProps = {
  items: readonly SessionPullRequestLinkListItem[];
  onOpen?: (item: SessionPullRequestLinkListItem) => void;
  onUnlink?: (url: string) => void | Promise<void>;
};

export function SessionPullRequestLinksPanel({
  items,
  onOpen,
  onUnlink,
}: SessionPullRequestLinksProps) {
  const { writeTextToClipboard } = useWindowClipboard();
  const { t } = useTranslation();
  const reasonText = {
    checking: t('sessions.prLinks.checking', 'Checking with GitHub…'),
    unreadable: t(
      'sessions.prLinks.unreadable',
      "GitHub did not return this pull request. It may not exist, or this machine's GitHub account cannot read it."
    ),
    unsupported: t('sessions.prLinks.unsupportedRecord', 'This provider is not supported yet.'),
  } as const;

  return (
    <div {...stylex.props(styles.root)}>
      <div {...stylex.props(styles.header)}>
        <span {...stylex.props(styles.title)}>
          {t('sessions.prLinks.title', 'Linked pull requests')}
        </span>
        <span {...stylex.props(styles.count)}>{items.length}</span>
      </div>
      <ul {...stylex.props(styles.list)}>
        {items.length === 0 && (
          <li {...stylex.props(styles.empty)}>
            {t('sessions.prLinks.empty', 'No linked pull requests.')}
          </li>
        )}
        {items.map((item) => {
          const label = itemLabel(item);
          const provider = itemProvider(item);
          const isGitLab = provider === 'gitlab';
          const itemReasonText = isGitLab
            ? {
                checking: t('sessions.prLinks.checkingGitLab', 'Checking with GitLab…'),
                unreadable: t(
                  'sessions.prLinks.unreadableGitLab',
                  "GitLab did not return this merge request. It may not exist, or this machine's GitLab host credentials cannot read it."
                ),
                unsupported: reasonText.unsupported,
              }
            : reasonText;
          const presentation = provider
            ? getGitHostPresentation(provider)
            : findGitHostPresentationFromUrl(item.url);
          return (
            <li key={item.url} {...stylex.props(styles.row)}>
              <button
                type="button"
                title={item.url}
                onClick={() => onOpen?.(item)}
                {...stylex.props(styles.open)}
              >
                <span {...stylex.props(styles.glyph)} aria-hidden="true">
                  {item.kind === 'associated' ? (
                    <SessionPrIcon
                      prStatus={item.view.displayStatus}
                      prCiState={item.view.ci}
                      provider={provider ?? undefined}
                      prUrl={item.url}
                    />
                  ) : item.reason === 'checking' ? (
                    <Spinner diameter="14px" label={null} />
                  ) : (
                    <CircleAlert size={14} />
                  )}
                </span>
                <span {...stylex.props(styles.text)}>
                  <span {...stylex.props(styles.labelLine)}>
                    <span {...stylex.props(styles.label)}>{label}</span>
                    {item.kind === 'associated' && item.primary ? (
                      <Badge>{t('sessions.prLinks.primary', 'Primary')}</Badge>
                    ) : null}
                    {item.kind === 'pending' && item.reason === 'checking' ? (
                      <span {...stylex.props(styles.reason)} title={itemReasonText.checking}>
                        {t('sessions.prLinks.checkingShort', 'Checking')}
                      </span>
                    ) : null}
                  </span>
                  {item.kind === 'pending' && item.reason !== 'checking' ? (
                    <span {...stylex.props(styles.detail)}>{itemReasonText[item.reason]}</span>
                  ) : null}
                </span>
              </button>
              <Menu.Root>
                <Menu.Trigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="mini"
                      icon
                      aria-label={`${t('sessions.moreActions', 'More actions')}: ${label}`}
                    />
                  }
                >
                  <Ellipsis aria-hidden="true" />
                </Menu.Trigger>
                <Menu.Content align="end">
                  <Menu.Item icon={ExternalLink} onClick={() => void openExternalUrl(item.url)}>
                    {presentation
                      ? t(presentation.openExternalLabelKey, presentation.openExternalLabelFallback)
                      : t('sessions.fileActions.openInBrowser', 'Open in browser')}
                  </Menu.Item>
                  <Menu.Item
                    icon={Copy}
                    onClick={() => {
                      void writeTextToClipboard(item.url).then((copied) => {
                        if (copied) toast.success(t('today.linkCopied', 'Link copied'));
                      });
                    }}
                  >
                    {t('today.copyLink', 'Copy link')}
                  </Menu.Item>
                  {onUnlink ? (
                    <>
                      <Menu.Separator />
                      <Menu.Item icon={Unlink} onClick={() => void onUnlink(item.url)}>
                        {t('sessions.prLinks.unlink', 'Unlink')}
                      </Menu.Item>
                    </>
                  ) : null}
                </Menu.Content>
              </Menu.Root>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
