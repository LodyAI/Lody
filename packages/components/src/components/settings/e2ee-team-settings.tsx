import { hostLedgerHistory, type VerifiedLedgerHistory } from '@/lib/e2ee-ledger-history';
import { memberKeyRetryErrorKey } from '@/lib/follow-member-key-delivery';
import { e2eeErrorCode } from '@/lib/e2ee-admission-refusals';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Ellipsis } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Card } from '@lody/ui/card';
import { Menu } from '@lody/ui/menu';
import { Spinner } from '@lody/ui/spinner';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { useAnswerMemberJoin } from '@/hooks/use-answer-member-join';
import { useLatestRef } from '@/hooks/use-latest-ref';
import { useMemberJoinRequests } from '@/hooks/use-member-join-requests';
import { useMemberKeyDeliveries } from '@/hooks/use-member-key-deliveries';
import { needsSeatInvitePreviewRefresh } from '@/hooks/use-seat-invite-preview-refresh';
import { copyTextToClipboard } from '@/lib/clipboard';
import { createMemberLink } from '@/lib/create-member-link';
import { memberJoinName } from '@/lib/e2ee-member-join-name';
import { classifyMemberJoinTrust } from '@/lib/e2ee-member-join-trust';
import { readMemberInviteLink, retireMemberInviteLink } from '@/lib/e2ee-member-offer';
import { teamChangeFailureKey } from '@/lib/e2ee-team-change-failure';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { mayManageMembers } from '@/lib/may-manage-members';
import { memberInvitationUrl } from '@/lib/member-invitation-url';
import { E2eeMemberJoinQuestion } from '../e2ee/e2ee-member-join-question';
import { E2eeSwitchLabel } from '../e2ee/e2ee-switch-label';
import { SeatCostNotice } from './invite-member-dialog';

type Runtime = Pick<
  E2eeWorkspaceRuntime,
  | 'createMemberInvitation'
  | 'memberJoinRequests'
  | 'approveMemberJoin'
  | 'rejectMemberJoin'
  | 'revokeMemberInvitation'
> &
  Partial<
    Pick<
      E2eeWorkspaceRuntime,
      | 'managementState'
      | 'memberKeyDeliveries'
      | 'retryMemberKeyDelivery'
      | 'subscribePendingMemberRequests'
    >
  >;
type TeamProps = {
  workspaceId: string;
  workspaceName?: string;
  onOpenBilling?: () => void;
  onRefreshBilling?: () => Promise<unknown>;
  onMembersChanged?: () => Promise<void>;
};

const styles = stylex.create({
  stack: { display: 'flex', flexDirection: 'column', gap: space[3] },
  section: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    paddingTop: space[3],
  },
  sectionHeading: {
    margin: 0,
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    fontWeight: 600,
    letterSpacing: '-0.005em',
    color: colors.label,
  },
  statusMessage: {
    overflowWrap: 'anywhere',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    color: colors.label,
  },
  note: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space[2] },
  inviteHeading: { justifyContent: 'space-between', overflowWrap: 'anywhere' },
  link: { display: 'grid', gap: space[2], gridTemplateColumns: 'minmax(0, 1fr)' },
  copy: { display: 'flex', alignItems: 'center', gap: space[2] },
  url: { textOverflow: 'ellipsis' },
  listRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingBlock: space[1],
  },
  person: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    flexGrow: 1,
    flexBasis: '10rem',
    minWidth: 0,
    overflowWrap: 'anywhere',
  },
  name: {
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    fontWeight: 500,
    color: colors.label,
  },
  label: {
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  problem: { color: colors.warning },
  busy: { display: 'inline-flex', alignItems: 'center', gap: space[2] },
});

function BusyLabel({ children }: { children: ReactNode }) {
  return (
    <span role="status" {...stylex.props(styles.busy, styles.label)}>
      <Spinner size="small" label={null} />
      {children}
    </span>
  );
}

function KeyDeliveryRetry({ retry }: { retry?: () => Promise<void> }) {
  const { t } = useTranslation();
  const [message, setMessage] = useState('e2ee.team.keyFailed');
  const running = useRef(false);
  const run = async () => {
    if (!retry || running.current) return;
    running.current = true;
    setMessage('e2ee.team.keyRetrying');
    try {
      await retry();
      setMessage('e2ee.team.keyFailed');
    } catch (error) {
      setMessage(memberKeyRetryErrorKey(error));
    } finally {
      running.current = false;
    }
  };
  return (
    <>
      <span role="status" {...stylex.props(styles.label)}>
        {t(message)}
      </span>
      {retry && (
        <Button
          variant="secondary"
          size="small"
          disabled={message === 'e2ee.team.keyRetrying'}
          onClick={() => void run()}
        >
          {t('e2ee.team.keyRetry')}
        </Button>
      )}
    </>
  );
}

export function E2eeTeamSettings(props: TeamProps & { runtime: Runtime }) {
  return <TeamSession key={props.workspaceId} {...props} />;
}
function TeamSession({
  runtime,
  workspaceId,
  workspaceName: knownName,
  onOpenBilling,
  onRefreshBilling,
  onMembersChanged,
}: TeamProps & { runtime: Runtime }) {
  const { t, i18n } = useTranslation();
  const workspaceName = knownName ?? t('e2ee.join.unnamed');
  // Product language, not the OS locale.
  const formatExpiry = (value: number) =>
    new Intl.DateTimeFormat(toIntlLocaleOrEn(i18n?.language), {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(new Date(value));
  const [email, setEmail] = useState('');
  const [byEmail, setByEmail] = useState(false);
  /** The button that opened the form comes back with the focus. */
  const [cancelled, setCancelled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // The link just made, until the list of invitations carries it.
  const [made, setMade] = useState<{ token: string; expiresAt: number; url: string } | null>(null);
  // The invitation whose link the clipboard refused: shown, so it can be copied by hand.
  const [refused, setRefused] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Applicants leave the request list once committed; keep their label for delivery rows.
  const applicants = useRef(new Map<string, string>());
  const owner = useLatestRef(runtime);
  const live = useRef(true);
  const working = useRef(false);
  const current = () => live.current && owner.current === runtime;
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      clearTimeout(copiedTimer.current);
    };
  }, []);
  const { joins, lettingIn, failed, wake, refresh } = useMemberJoinRequests({
    runtime,
    workspaceId,
    onRead: (value) => {
      settle(value.items);
      for (const item of value.items)
        applicants.current.set(item.requestId, memberJoinName(t, item));
      setMade((link) =>
        link && value.invitations.some((offer) => offer.token === link.token) ? null : link
      );
    },
  });
  const { deliveries, setDelivery } = useMemberKeyDeliveries({ runtime, workspaceId });
  const { standing, asking, ask, allow, decline, settle } = useAnswerMemberJoin({
    surface: 'members',
    runtime,
    workspaceId,
    workspaceName,
    refresh,
    onAdmitted: (delivery) => {
      if (delivery) setDelivery(delivery);
      void onMembersChanged?.().catch(() => undefined);
    },
  });
  const [refreshingPrice, setRefreshingPrice] = useState(false);
  const refreshingPriceNow = useRef(false);
  const priceAutoRefreshed = useRef(false);
  const refreshPrice = async () => {
    if (!onRefreshBilling || refreshingPriceNow.current) return;
    refreshingPriceNow.current = true;
    setRefreshingPrice(true);
    try {
      await onRefreshBilling();
    } catch {
      // Best-effort: the notice keeps its Refresh button.
    } finally {
      await refresh().catch(() => undefined);
      refreshingPriceNow.current = false;
      if (current()) setRefreshingPrice(false);
    }
  };
  const priceStale = !!onRefreshBilling && needsSeatInvitePreviewRefresh(joins?.seatPreview);
  useEffect(() => {
    // Once per workspace; TeamSession is keyed by it.
    if (!priceStale || priceAutoRefreshed.current) return;
    priceAutoRefreshed.current = true;
    void refreshPrice();
  }, [priceStale]);
  const copy = async (token: string, url: string) => {
    try {
      await copyTextToClipboard(url);
    } catch {
      return false;
    }
    if (current()) {
      clearTimeout(copiedTimer.current);
      setCopied(token);
      copiedTimer.current = setTimeout(() => setCopied(null), 2_000);
    }
    return true;
  };
  const copyOrShow = async (token: string, url: string) => {
    const done = await copy(token, url);
    if (!current()) return;
    if (!done) setByEmail(false);
    setRefused(done ? null : token);
    setMessage(done ? null : t('e2ee.invite.copyFailed'));
  };
  /** After a change that went through: a list that cannot be read says nothing about it. */
  const reread = () => refresh().catch(wake);
  const perform = async (action: () => Promise<void>) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setMessage(null);
    try {
      await action();
    } catch (error) {
      if (current())
        setMessage(
          t(
            // An applicant of the unsigned invitation for this email is still waiting.
            e2eeErrorCode(error) === 'e2ee_member_invitation_request_pending'
              ? 'e2ee.team.invitationRequestPending'
              : teamChangeFailureKey(error)
          )
        );
    } finally {
      working.current = false;
      if (current()) setBusy(false);
    }
  };
  if (
    !runtime.createMemberInvitation ||
    !runtime.memberJoinRequests ||
    !runtime.approveMemberJoin ||
    !runtime.rejectMemberJoin ||
    !runtime.revokeMemberInvitation
  )
    return <p>{t('e2ee.team.upgrade')}</p>;
  const makeLink = () =>
    perform(async () => {
      const { offer, url } = await createMemberLink(runtime, workspaceId);
      if (current()) {
        setRefused(null);
        setMade({ token: offer.token, expiresAt: offer.expiresAt, url });
      }
      // A browser may refuse this long after the press; the link is on screen by now.
      await copyOrShow(offer.token, url);
      await reread();
    });
  const inviteByEmail = () =>
    perform(async () => {
      await runtime.createMemberInvitation!({ workspaceId, mode: 'email', email });
      if (current()) {
        setEmail('');
        setMessage(t('e2ee.team.emailSent', { email }));
      }
      await reread();
    });
  const revoke = (token: string) =>
    perform(async () => {
      await runtime.revokeMemberInvitation!(workspaceId, token);
      // The secret stays: without it, a request that failed the check would only be unverified.
      retireMemberInviteLink(workspaceId, token);
      if (current()) setMade((link) => (link?.token === token ? null : link));
      await reread();
    });
  const invitations = (joins?.invitations ?? []).map((offer) => {
    // This list is the server's, and could lead people into another workspace. A link is only
    // handed out as this device signed it; an email invitation trusts the server anyway.
    const own = readMemberInviteLink(workspaceId, offer.token);
    const url = own
      ? memberInvitationUrl(own.offer, own.secret)
      : offer.mode === 'email'
        ? memberInvitationUrl(offer)
        : null;
    return { offer, url };
  });
  const newest = invitations
    .filter(({ offer, url }) => offer.mode === 'link' && url)
    .toSorted((a, b) => b.offer.expiresAt - a.offer.expiresAt)[0];
  const shown = invitations.find(({ offer }) => offer.token === refused) ?? newest;
  const link = made ?? (shown?.url ? { ...shown.offer, url: shown.url } : null);
  const linkCopied = copied === link?.token;
  const others = invitations.filter(({ offer }) => offer.token !== link?.token);
  const waiting = (joins?.items ?? []).filter(
    ({ requestId }) =>
      standing.get(requestId)?.state !== 'answered' &&
      !deliveries.some((delivery) => delivery.requestId === requestId)
  );
  return (
    <div {...stylex.props(styles.stack)}>
      {(waiting.length > 0 || deliveries.length > 0) && (
        <Card.Root>
          <Card.Header>
            <Card.Title>{t('e2ee.team.requests')}</Card.Title>
          </Card.Header>
          <div {...stylex.props(styles.stack)}>
            {waiting.map((request) => (
              <div
                data-testid="e2ee-join-request"
                data-request-id={request.requestId}
                key={request.requestId}
                {...stylex.props(styles.listRow)}
              >
                <div {...stylex.props(styles.person)}>
                  <span {...stylex.props(styles.name)}>{memberJoinName(t, request)}</span>
                  <span {...stylex.props(styles.label)}>{request.applicantEmail}</span>
                  {classifyMemberJoinTrust(workspaceId, request) === 'tampered' && (
                    <span {...stylex.props(styles.label, styles.problem)}>
                      {t('e2ee.joinRequest.notYourLink')}
                    </span>
                  )}
                </div>
                {standing.get(request.requestId)?.state === 'allowing' ? (
                  <BusyLabel>{t('e2ee.team.submitting')}</BusyLabel>
                ) : (
                  <Button size="small" data-testid="e2ee-join-review" onClick={() => ask(request)}>
                    {t('e2ee.joinRequest.review')}
                  </Button>
                )}
              </div>
            ))}
            {joins?.hasMore && <p {...stylex.props(styles.note)}>{t('e2ee.team.moreRequests')}</p>}
            {deliveries.map((delivery) => (
              <div
                data-testid="e2ee-key-delivery"
                data-key-delivery-id={delivery.requestId}
                key={delivery.requestId}
                {...stylex.props(styles.listRow)}
              >
                <span {...stylex.props(styles.person, styles.name)}>
                  {applicants.current.get(delivery.requestId) ?? t('e2ee.team.applicant')}
                </span>
                {delivery.state === 'failed' ? (
                  <div {...stylex.props(styles.row)}>
                    <KeyDeliveryRetry
                      retry={
                        runtime.retryMemberKeyDelivery
                          ? async () => {
                              const next = await runtime.retryMemberKeyDelivery!(
                                workspaceId,
                                delivery.requestId
                              );
                              if (current()) setDelivery(next);
                            }
                          : undefined
                      }
                    />
                  </div>
                ) : (
                  <BusyLabel>{t('e2ee.team.keySending', { workspace: workspaceName })}</BusyLabel>
                )}
              </div>
            ))}
          </div>
        </Card.Root>
      )}
      <Card.Root data-testid="e2ee-team-settings">
        <Card.Header>
          <div {...stylex.props(styles.row, styles.inviteHeading)}>
            <Card.Title>{t('e2ee.invite.title', { workspace: workspaceName })}</Card.Title>
            {!byEmail && (
              <Button
                data-testid="e2ee-invite-by-email"
                variant="ghost"
                size="small"
                autoFocus={cancelled}
                onClick={() => setByEmail(true)}
              >
                {t('e2ee.invite.byEmail')}
              </Button>
            )}
          </div>
          <Card.Description>
            {t(byEmail ? 'e2ee.invite.emailText' : 'e2ee.invite.text', {
              workspace: workspaceName,
            })}
          </Card.Description>
        </Card.Header>
        <div {...stylex.props(styles.stack)}>
          {byEmail ? (
            <form
              {...stylex.props(styles.stack)}
              onSubmit={(event) => {
                event.preventDefault();
                void inviteByEmail();
              }}
            >
              <label {...stylex.props(styles.stack, styles.label)}>
                {t('e2ee.team.email')}
                <Input
                  type="email"
                  required
                  autoFocus
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  disabled={busy}
                />
              </label>
              <div {...stylex.props(styles.row)}>
                <Button data-testid="e2ee-invite-email" type="submit" disabled={busy || !joins}>
                  {t('e2ee.team.invite')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="small"
                  onClick={() => {
                    setByEmail(false);
                    setCancelled(true);
                  }}
                >
                  {t('common.cancel')}
                </Button>
              </div>
            </form>
          ) : (
            <div {...stylex.props(styles.link)}>
              <div {...stylex.props(styles.copy)}>
                {link && (
                  <Input
                    data-testid="e2ee-invitation-link"
                    aria-label={t('e2ee.team.invitationLink')}
                    xstyle={styles.url}
                    readOnly
                    value={link.url}
                    onFocus={(event) => event.target.select()}
                  />
                )}
                <Button
                  data-testid="e2ee-invitation-link-copy"
                  variant={waiting.length > 0 ? 'secondary' : 'primary'}
                  disabled={busy || !joins}
                  onClick={() => void (link ? copyOrShow(link.token, link.url) : makeLink())}
                >
                  <E2eeSwitchLabel
                    active={linkCopied}
                    initial={t('e2ee.team.copyLink')}
                    alternate={t('e2ee.team.copied')}
                  />
                </Button>
                {link && (
                  <Menu.Root key={link.token}>
                    <Menu.Trigger
                      render={
                        <Button
                          icon
                          variant="ghost"
                          disabled={busy}
                          aria-label={t('e2ee.invite.linkOptions')}
                          data-testid="e2ee-invite-link-options"
                        />
                      }
                    >
                      <Ellipsis size={16} aria-hidden="true" />
                    </Menu.Trigger>
                    <Menu.Content align="end" width="compact">
                      <Menu.Item
                        data-testid="e2ee-invite-link-create"
                        disabled={busy || !joins}
                        onClick={() => void makeLink()}
                      >
                        {t('e2ee.invite.newLink')}
                      </Menu.Item>
                      <Menu.Item
                        data-testid="e2ee-invite-link-revoke"
                        tone="destructive"
                        disabled={busy}
                        onClick={() => void revoke(link.token)}
                      >
                        {t('e2ee.team.revoke')}
                      </Menu.Item>
                    </Menu.Content>
                  </Menu.Root>
                )}
              </div>
              {link && (
                <span {...stylex.props(styles.label)}>
                  {t('joinRequest.admin.expires', { date: formatExpiry(link.expiresAt) })}
                </span>
              )}
            </div>
          )}
          {(failed || message) && (
            <div role="status" {...stylex.props(styles.statusMessage, styles.row)}>
              {failed ? t('e2ee.team.loadFailed') : message}
              {failed && (
                <Button
                  type="button"
                  size="small"
                  variant="secondary"
                  data-testid="e2ee-team-load-retry"
                  onClick={wake}
                >
                  {t('common.retry')}
                </Button>
              )}
            </div>
          )}
          <SeatCostNotice
            preview={joins?.seatPreview}
            onOpenBilling={onOpenBilling}
            onRefresh={onRefreshBilling && (() => void refreshPrice())}
            refreshing={refreshingPrice}
          />
          {others.length > 0 && (
            <div {...stylex.props(styles.section)}>
              <h3 {...stylex.props(styles.sectionHeading)}>{t('e2ee.team.activeInvitations')}</h3>
              {others.map(({ offer, url }) => (
                <div key={offer.token} {...stylex.props(styles.listRow)}>
                  <span {...stylex.props(styles.person, styles.label)}>
                    {[
                      t(
                        offer.mode === 'email'
                          ? 'e2ee.team.emailInvitation'
                          : 'e2ee.team.linkInvitation'
                      ),
                      t('e2ee.team.worksUntil', { time: formatExpiry(offer.expiresAt) }),
                      offer.email,
                      offer.needsReissue && t('e2ee.team.invitationNeedsReissue'),
                      !url && t('e2ee.team.linkSecretMissing'),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                  <div {...stylex.props(styles.row)}>
                    {url && (
                      <Button
                        data-testid="e2ee-invitation-copy"
                        variant="secondary"
                        size="small"
                        onClick={() => void copyOrShow(offer.token, url)}
                      >
                        {t(copied === offer.token ? 'e2ee.team.copied' : 'e2ee.team.copyLink')}
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      tone="destructive"
                      size="small"
                      disabled={busy}
                      onClick={() => void revoke(offer.token)}
                    >
                      {t('e2ee.team.revoke')}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </Card.Root>
      <E2eeMemberJoinQuestion
        runtime={runtime}
        workspaceId={workspaceId}
        workspaceName={workspaceName}
        request={waiting.find(({ requestId }) => requestId === asking?.requestId) ?? null}
        seatPreview={joins?.seatPreview}
        lettingIn={lettingIn}
        onAllow={allow}
        onDecline={decline}
        onClose={() => ask(null)}
        onOpenBilling={onOpenBilling}
        onCheckPayment={onRefreshBilling && (() => onRefreshBilling().finally(refresh))}
        onCheckPrice={onRefreshBilling ? refreshPrice : refresh}
      />
    </div>
  );
}

/** Surface verified team management state instead of silently disappearing. */
export function E2eeTeamSettingsHost(
  props: TeamProps & {
    runtime?: E2eeWorkspaceRuntime;
    accountId: string;
    /** Supplied by a live verified ledger owner; replaces this host's ledger polling. */
    ledgerVersion?: string;
  }
) {
  return <TeamHostSession key={`${props.accountId}:${props.workspaceId}`} {...props} />;
}
type HostState = {
  kind: 'loading' | 'ready' | 'desktop-required' | 'hidden' | 'error';
  runtime: E2eeWorkspaceRuntime;
};

function TeamHostSession({
  runtime,
  workspaceId,
  workspaceName,
  onOpenBilling,
  onRefreshBilling,
  onMembersChanged,
  ledgerVersion,
}: TeamProps & { runtime?: E2eeWorkspaceRuntime; ledgerVersion?: string }) {
  const { t } = useTranslation();
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<HostState | null>(null);
  useEffect(() => {
    if (!runtime) return undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let latestHistory: VerifiedLedgerHistory | undefined;
    setState((prev) => (prev?.runtime === runtime ? prev : { kind: 'loading', runtime }));
    const read = async () => {
      try {
        const view = await runtime.ledgerView(workspaceId);
        const status = view.status;
        if (stopped) return;
        if (status.memberRole === 'member' || status.memberRole === 'guest') {
          latestHistory = undefined;
          setState({ kind: 'hidden', runtime });
          return;
        }
        if (!mayManageMembers(status)) {
          latestHistory = undefined;
          setState({ kind: 'desktop-required', runtime });
          return;
        }
        // Verify before offering management; the page's own reader shows the members.
        latestHistory = hostLedgerHistory(view, latestHistory);
        setState({ kind: 'ready', runtime });
      } catch {
        if (!stopped) setState({ kind: 'error', runtime });
      } finally {
        if (!stopped && ledgerVersion === undefined) timer = setTimeout(() => void read(), 10_000);
      }
    };
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [runtime, workspaceId, revision, ledgerVersion]);
  const active = !runtime
    ? null
    : state?.runtime === runtime
      ? state
      : { kind: 'loading' as const, runtime };
  if (active?.kind === 'hidden') return null;
  if (active?.kind === 'loading') {
    return (
      <Card.Root data-testid="e2ee-team-host-loading">
        <Card.Header>
          <Card.Title>{t('e2ee.team.title')}</Card.Title>
        </Card.Header>
        <BusyLabel>{t('e2ee.team.hostLoading')}</BusyLabel>
      </Card.Root>
    );
  }
  if (active?.kind === 'error') {
    return (
      <Card.Root data-testid="e2ee-team-host-error">
        <Card.Header>
          <Card.Title>{t('e2ee.team.title')}</Card.Title>
          <Card.Description>{t('e2ee.team.hostLoadFailed')}</Card.Description>
        </Card.Header>
        <div {...stylex.props(styles.row)}>
          <Button
            data-testid="e2ee-team-host-retry"
            variant="secondary"
            onClick={() => setRevision((value) => value + 1)}
          >
            {t('e2ee.team.hostRetry')}
          </Button>
        </div>
      </Card.Root>
    );
  }
  if (!runtime || active?.kind === 'desktop-required') {
    return (
      <Card.Root data-testid="e2ee-team-host-desktop-required">
        <Card.Header>
          <Card.Title>{t('e2ee.team.title')}</Card.Title>
          <Card.Description>{t('e2ee.team.desktopManageRequired')}</Card.Description>
        </Card.Header>
      </Card.Root>
    );
  }
  return (
    <E2eeTeamSettings
      runtime={runtime}
      workspaceId={workspaceId}
      workspaceName={workspaceName}
      onOpenBilling={onOpenBilling}
      onRefreshBilling={onRefreshBilling}
      onMembersChanged={async () => {
        setRevision((value) => value + 1);
        await onMembersChanged?.();
      }}
    />
  );
}
