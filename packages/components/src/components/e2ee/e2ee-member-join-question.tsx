import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleAlert, Link2 } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import type { SeatInvitePreview } from '@lody/cloud-api';
import { memberSafetyNumber } from '@lody/e2ee-client/member';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { Accordion } from '@lody/ui/accordion';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text as type } from '@lody/ui/tokens/scales.stylex';
import { createMemberLink } from '@/lib/create-member-link';
import { useSmoothPanelHeight } from '@/hooks/use-smooth-panel-height';
import { memberJoinName } from '@/lib/e2ee-member-join-name';
import { classifyMemberJoinTrust, type MemberJoinRequest } from '@/lib/e2ee-member-join-trust';
import { teamChangeFailureKey } from '@/lib/e2ee-team-change-failure';
import { Dialog } from '@/ui/dialog';
import { CopyCodeButton } from './e2ee-copy-code-button';
import {
  isSeatAdmissionReady,
  isSeatInvitePreviewReady,
  SeatAdmissionActions,
  SeatCostNotice,
} from '../settings/invite-member-dialog';
import { settingsSurface } from '../settings/surface';
import { E2eeCodeToCompare } from './e2ee-code-to-compare';
import { E2eeStep } from './e2ee-step';
import { E2eeWaitingLine } from './e2ee-waiting-line';

const SIDEWAYS = '@media (min-width: 700px) and (max-height: 448px)';

const styles = stylex.create({
  // Names and addresses are as long as their owners made them.
  panel: { overflowWrap: 'anywhere', overflowY: 'auto' },
  problem: {
    margin: 0,
    fontSize: type.subheadlineSize,
    lineHeight: type.subheadlineLeading,
    color: colors.warning,
  },
  note: {
    margin: 0,
    fontSize: type.subheadlineSize,
    lineHeight: type.subheadlineLeading,
    color: colors.secondaryLabel,
    textWrap: 'pretty',
  },
  identity: {
    display: 'grid',
    gridTemplateColumns: 'fit-content(32%) minmax(0, 1fr)',
    columnGap: space[4],
    rowGap: space[2],
    alignItems: 'baseline',
    fontSize: type.subheadlineSize,
    lineHeight: type.subheadlineLeading,
    color: colors.secondaryLabel,
  },
  value: {
    margin: 0,
    fontSize: type.bodySize,
    lineHeight: type.bodyLeading,
    color: colors.label,
    textWrap: 'pretty',
  },
  name: { display: 'block', fontWeight: 500 },
  trust: { display: 'flex', gap: space[1.5], alignItems: 'baseline' },
  cue: { flexShrink: 0, alignSelf: 'start', marginTop: `calc((${type.bodyLeading} - 1em) / 2)` },
  caution: { color: colors.warning },
  comparison: {
    display: 'grid',
    gap: space[3],
    fontSize: type.calloutSize,
    lineHeight: type.calloutLeading,
    textWrap: 'pretty',
    color: colors.label,
  },
  // The row brings its own room: a whole gap on top of it would set it adrift.
  optional: {
    marginBlockStart: `calc(-1 * ${space[2]})`,
    marginBlockEnd: `calc(-1 * ${space[1]})`,
  },
  instruction: { display: 'grid', gap: space[1] },
  call: { margin: 0, fontSize: 'inherit', lineHeight: 'inherit', fontWeight: 500 },
  // Directly above the answers: they are the answer to its question.
  match: {
    display: 'grid',
    gap: { default: space[4], [SIDEWAYS]: space[3] },
    overflowWrap: 'anywhere',
  },
  // A phone on its side has no height for all of it and for who is asking.
  roomy: { minWidth: { default: null, [SIDEWAYS]: '40rem' } },
  required: {
    gridTemplateColumns: {
      default: 'minmax(0, 1fr)',
      [SIDEWAYS]: 'minmax(0, 1fr) max-content',
    },
    alignItems: 'center',
  },
  answer: { gridColumn: '1 / -1' },
  price: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
  },
  payment: {
    display: 'flex',
    flexDirection: { default: 'row', '@media (max-width: 480px)': 'column-reverse' },
    justifyContent: 'flex-end',
    flexWrap: 'wrap',
    gap: space[1],
  },
});

/**
 * Asks an owner or admin about one person who wants to join, as far as this device can
 * check the request: it came through the link; this device cannot tell, so the two compare
 * the code of the joining device; or the check failed and nobody is let in. Closing it
 * answers nothing.
 */
export function E2eeMemberJoinQuestion({
  runtime,
  workspaceId,
  workspaceName,
  request,
  seatPreview,
  lettingIn,
  onAllow,
  onDecline,
  onClose,
  onOpenBilling,
  onCheckPayment,
  onCheckPrice,
}: {
  runtime: Partial<Pick<E2eeWorkspaceRuntime, 'createMemberInvitation'>> | undefined;
  workspaceId: string;
  workspaceName: string;
  /** Who is asked about; null closes the question. */
  request: MemberJoinRequest | null;
  /** Undefined while it is read, null where nobody could say. */
  seatPreview: SeatInvitePreview | null | undefined;
  /** Who is let in before anyone else: what the next seat costs depends on it. */
  lettingIn: string | null;
  onAllow: (request: MemberJoinRequest) => void;
  onDecline: (request: MemberJoinRequest) => void;
  onClose: () => void;
  onOpenBilling?: () => void;
  /** Reads the seat and payment state again. */
  onCheckPayment?: () => Promise<unknown>;
  /** Reads again what a seat costs. */
  onCheckPrice: () => Promise<unknown>;
}) {
  const { t } = useTranslation();
  const panel = useRef<HTMLDivElement>(null);
  const smoothPanel = useSmoothPanelHeight(panel);
  const matchId = useId();
  // Stays on screen while the dialog closes, like the link below.
  const [shown, setShown] = useState(request);
  /** The package this question opened with. The server may list another one while the two
   * compare the code, and nobody would notice that it changed. */
  const [opened, setOpened] = useState(request?.keyPackageHex);
  if (request && request !== shown) {
    setShown(request);
    if (request.requestId !== shown?.requestId) setOpened(request.keyPackageHex);
  }
  const [link, setLink] = useState<{ url: string; open: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  /** Counts the times it was closed: what was started before that must not open it again, or
   * speak in the question about the next person. */
  const closings = useRef(0);
  if (!shown) return null;

  const run = async (action: (isOpen: () => boolean) => Promise<unknown>) => {
    const before = closings.current;
    const isOpen = () => closings.current === before;
    setBusy(true);
    setFailure(null);
    try {
      await action(isOpen);
    } catch (error) {
      if (isOpen()) setFailure(teamChangeFailureKey(error));
    } finally {
      if (isOpen()) setBusy(false);
    }
  };
  const close = () => {
    closings.current += 1;
    setBusy(false);
    setLink((made) => made && { ...made, open: false });
    setFailure(null);
    onClose();
  };
  const name = memberJoinName(t, shown);
  const email = shown.applicantEmail || name;
  const trust =
    shown.keyPackageHex === opened ? classifyMemberJoinTrust(workspaceId, shown) : 'tampered';
  // The relay checks seats and limits on a first approval, not on one it already accepted.
  const pending = shown.state === 'pending';
  const full = pending && Boolean(shown.memberLimitReached);
  const mayAllow = !lettingIn && (!pending || (!full && isSeatAdmissionReady(seatPreview)));
  const unpriced = seatPreview !== undefined && !isSeatInvitePreviewReady(seatPreview);

  const failed = failure && (
    <p role="status" {...stylex.props(styles.problem)}>
      {t(failure)}
    </p>
  );
  const unverified = trust === 'unverified';
  const rule = <p {...stylex.props(styles.call)}>{t('e2ee.joinRequest.codeMatches')}</p>;
  const callFirst = (
    <div {...stylex.props(styles.comparison, styles.instruction)}>
      <h3 {...stylex.props(styles.call)}>{t('e2ee.joinRequest.callTitle')}</h3>
      <p {...stylex.props(styles.note)}>{t('e2ee.joinRequest.askForCode')}</p>
      {/* Optional here, and it may scroll: the rule comes before the code it is about. */}
      {!unverified && rule}
    </div>
  );
  /** Not made for a request that failed the check: its package may not even parse. */
  const compare = () => (
    <div {...stylex.props(styles.comparison, styles.match, unverified && styles.required)}>
      {callFirst}
      <E2eeCodeToCompare code={memberSafetyNumber(shown.keyPackageHex)} />
      <div id={matchId} {...stylex.props(styles.instruction, unverified && styles.answer)}>
        {unverified && rule}
        <p {...stylex.props(styles.note)}>{t('e2ee.joinRequest.otherCode')}</p>
      </div>
    </div>
  );
  const question = () => (
    <E2eeStep
      dialog
      title={t('e2ee.joinRequest.title', { workspace: workspaceName })}
      links={
        pending && (
          <Button
            variant="ghost"
            size="small"
            data-testid="e2ee-join-reject"
            onClick={() => {
              onDecline(shown);
              close();
            }}
          >
            {t('e2ee.joinRequest.dontAllow')}
          </Button>
        )
      }
      pinned={
        <>
          {/* Beside the decision, so no window is too short to show what it depends on. */}
          {unverified && compare()}
          {failed}
          {lettingIn ? (
            <E2eeWaitingLine>
              {t('e2ee.joinRequest.lettingIn', { name: lettingIn })}
            </E2eeWaitingLine>
          ) : full ? (
            <div {...stylex.props(settingsSurface.formBlock, styles.price)}>
              <p data-testid="e2ee-join-member-limit" {...stylex.props(styles.problem)}>
                {t('e2ee.team.memberLimit')}
              </p>
              {onOpenBilling && (
                <Button onClick={onOpenBilling}>{t('workspace.invite.upgradeButton')}</Button>
              )}
            </div>
          ) : unpriced ? (
            <div {...stylex.props(settingsSurface.formBlock, styles.price)}>
              <p role="status" {...stylex.props(styles.problem)}>
                {t('e2ee.joinRequest.unpriced')}
              </p>
              <Button
                size="small"
                data-testid="e2ee-join-check-price"
                disabled={busy}
                // A read that fails leaves this line where it is.
                onClick={() => void run(() => onCheckPrice().catch(() => undefined))}
              >
                {t('e2ee.team.checkStatus')}
              </Button>
            </div>
          ) : (
            <SeatCostNotice preview={seatPreview} mode="approve-compact" />
          )}
          {pending &&
            !lettingIn &&
            !full &&
            seatPreview?.status === 'billed' &&
            seatPreview.paymentAction && (
              <div {...stylex.props(styles.payment)}>
                <SeatAdmissionActions
                  preview={seatPreview}
                  pending={busy}
                  onOpenBilling={onOpenBilling}
                  onRefresh={onCheckPayment && (() => void run(onCheckPayment))}
                />
              </div>
            )}
        </>
      }
      actions={
        <Button
          data-testid="e2ee-join-approve"
          aria-describedby={unverified ? matchId : undefined}
          variant={mayAllow ? 'primary' : 'secondary'}
          disabled={!mayAllow}
          onClick={() => {
            onAllow(shown);
            close();
          }}
        >
          {t('e2ee.joinRequest.allow')}
        </Button>
      }
    >
      <Dialog.Description render={<dl />} xstyle={styles.identity} aria-live="polite">
        <dt>{t('e2ee.joinRequest.requester')}</dt>
        <dd data-text-selectable="" {...stylex.props(styles.value)}>
          <bdi {...stylex.props(styles.name)}>{name}</bdi>
          {email !== name && <bdi {...stylex.props(styles.note)}>{email}</bdi>}
        </dd>
        <dt>{t('e2ee.joinRequest.verification')}</dt>
        <dd {...stylex.props(styles.value, styles.trust)}>
          {trust === 'verified' ? (
            <>
              <Link2 aria-hidden="true" size="1em" {...stylex.props(styles.cue)} />
              <div>
                {t('e2ee.joinRequest.verified')}
                <p {...stylex.props(styles.note)}>{t('e2ee.joinRequest.identityUnverified')}</p>
              </div>
            </>
          ) : (
            <>
              <CircleAlert
                aria-hidden="true"
                size="1em"
                {...stylex.props(styles.cue, styles.caution)}
              />
              {t('e2ee.joinRequest.unverified')}
            </>
          )}
        </dd>
        <dt>{t('e2ee.joinRequest.access')}</dt>
        <dd {...stylex.props(styles.value)}>{t('e2ee.joinRequest.scope')}</dd>
      </Dialog.Description>
      {!unverified && (
        <div {...stylex.props(styles.optional)}>
          <Accordion.Root key={shown.requestId}>
            <Accordion.Item>
              <Accordion.Trigger data-testid="e2ee-join-compare">
                {t('e2ee.joinRequest.compareCode')}
              </Accordion.Trigger>
              <Accordion.Panel>{compare()}</Accordion.Panel>
            </Accordion.Item>
          </Accordion.Root>
        </div>
      )}
    </E2eeStep>
  );

  return (
    <Dialog.Root
      open={Boolean(request) || Boolean(link?.open)}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      onOpenChangeComplete={(open) => {
        if (!open) setLink(null);
      }}
    >
      <Dialog.Content
        ref={smoothPanel}
        width={440}
        xstyle={[styles.panel, trust === 'unverified' && !link && styles.roomy]}
        tabIndex={-1}
        // It opens by itself: whatever is being typed must not press a button.
        initialFocus={panel}
        data-e2ee-pairing-surface=""
        data-testid="e2ee-join-question"
        data-request-id={shown.requestId}
        data-trust={trust}
      >
        {link ? (
          <E2eeStep
            dialog
            title={t('e2ee.invite.title', { workspace: workspaceName })}
            text={t('e2ee.invite.text', { workspace: workspaceName })}
            actions={
              <CopyCodeButton value={link.url} label={t('e2ee.team.copyLink')} variant="primary" />
            }
          >
            <Input
              data-testid="e2ee-invitation-link"
              aria-label={t('e2ee.team.invitationLink')}
              readOnly
              value={link.url}
              onFocus={(event) => event.target.select()}
            />
          </E2eeStep>
        ) : trust === 'tampered' ? (
          <E2eeStep
            dialog
            title={t('e2ee.joinRequest.tamperedTitle')}
            text={t('e2ee.joinRequest.tampered', { name, email })}
            links={
              <Button variant="ghost" size="small" onClick={close}>
                {t('common.close')}
              </Button>
            }
            actions={
              <Button
                data-testid="e2ee-join-new-link"
                disabled={busy}
                aria-busy={busy || undefined}
                onClick={() =>
                  void run(async (isOpen) => {
                    const { url } = await createMemberLink(runtime!, workspaceId);
                    if (isOpen()) setLink({ url, open: true });
                    // Whoever sent this request has to ask again, through the new link.
                    if (pending) onDecline(shown);
                  })
                }
              >
                {busy && <Spinner size="small" label={null} />}
                {t('e2ee.invite.newLink')}
              </Button>
            }
          >
            {failed}
          </E2eeStep>
        ) : (
          question()
        )}
      </Dialog.Content>
    </Dialog.Root>
  );
}
