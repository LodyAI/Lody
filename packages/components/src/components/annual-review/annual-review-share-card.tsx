import { forwardRef, useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy, Download } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { Switch } from '@lody/ui/switch';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { Dialog } from '@/ui/dialog';
import { formatCompactNumber } from '@/lib/format-compact-number';
import { copyShareImage, exportShareImage } from '@/lib/share-image-export';
import { toast } from '@/lib/toast';
import type { AnnualReviewModel } from '@/lib/annual-review';
import { ContributionHeatmap } from './annual-review-charts';
import {
  ANNUAL_REVIEW_WATERCOLOR_MURAL_RIGHT,
  ARCHETYPE_CATALOG,
  EDITION_DEFAULT_NAMES,
  formatTraitTagLabel,
} from './archetype-catalog';
import { formatAgentHours } from './report-markdown';

export type ShareCardTone = 'paper' | 'ink';

const cardStyles = stylex.create({
  card: {
    position: 'relative',
    isolation: 'isolate',
    overflow: 'hidden',
    width: '100%',
    maxWidth: '476px',
    marginInline: 'auto',
    borderRadius: '18px',
    cornerShape: corner.shape,
    padding: '24px 24px 20px',
    display: 'flex',
    flexDirection: 'column',
    gap: '16px',
    boxSizing: 'border-box',
    fontFamily: 'var(--font-sans)',
  },
  cardPaper: {
    backgroundColor: '#FAF9F4',
    color: '#18202C',
    boxShadow:
      '0 0 0 0.5px rgba(24, 32, 44, 0.14), 0 6px 18px -6px rgba(24, 32, 44, 0.1), 0 22px 48px -14px rgba(24, 32, 44, 0.16)',
  },
  cardInk: {
    backgroundColor: '#111622',
    color: '#F4F2EC',
    boxShadow:
      'inset 0 1px 0 rgba(255, 255, 255, 0.08), 0 0 0 0.5px rgba(255, 255, 255, 0.12), 0 24px 52px -14px rgba(0, 0, 0, 0.65)',
  },
  bgWash: {
    position: 'absolute',
    inset: 0,
    width: '100%',
    height: '100%',
    objectFit: 'cover',
    objectPosition: 'right center',
    pointerEvents: 'none',
    userSelect: 'none',
    zIndex: -2,
  },
  bgWashPaper: {
    opacity: 0.72,
  },
  bgWashInk: {
    opacity: 0.24,
    filter: 'saturate(1.25) contrast(1.08)',
  },
  bgScrimPaper: {
    position: 'absolute',
    inset: 0,
    zIndex: -1,
    pointerEvents: 'none',
    backgroundImage:
      'linear-gradient(108deg, rgba(250, 249, 244, 0.92) 0%, rgba(250, 249, 244, 0.78) 48%, rgba(250, 249, 244, 0.18) 100%)',
  },
  bgScrimInk: {
    position: 'absolute',
    inset: 0,
    zIndex: -1,
    pointerEvents: 'none',
    backgroundImage:
      'linear-gradient(108deg, rgba(17, 22, 34, 0.94) 0%, rgba(17, 22, 34, 0.82) 52%, rgba(17, 22, 34, 0.44) 100%)',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    fontFamily: 'var(--font-mono)',
    fontSize: '10.5px',
    letterSpacing: '0.03em',
    fontVariantNumeric: 'tabular-nums',
  },
  headerPaper: { color: 'rgba(24, 32, 44, 0.56)' },
  headerInk: { color: 'rgba(244, 242, 236, 0.56)' },
  workspacePaper: {
    color: '#2B5EA7',
    fontWeight: 600,
    fontFamily: 'var(--font-sans)',
    fontSize: '12px',
    letterSpacing: '-0.01em',
  },
  workspaceInk: {
    color: '#93C5FD',
    fontWeight: 600,
    fontFamily: 'var(--font-sans)',
    fontSize: '12px',
    letterSpacing: '-0.01em',
  },
  heroStage: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) 144px',
    alignItems: 'center',
    gap: '12px',
    minHeight: '148px',
  },
  heroCopy: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    minWidth: 0,
  },
  eyebrow: {
    fontSize: '11.5px',
    fontWeight: 500,
  },
  eyebrowPaper: { color: '#2B5EA7' },
  eyebrowInk: { color: '#7DD3FC' },
  archetypeTitle: {
    margin: 0,
    fontSize: '27px',
    lineHeight: 1.1,
    fontWeight: 600,
    letterSpacing: '-0.03em',
  },
  archetypeSub: {
    margin: 0,
    fontSize: '12.5px',
    lineHeight: 1.45,
  },
  archetypeSubPaper: { color: 'rgba(24, 32, 44, 0.68)' },
  archetypeSubInk: { color: 'rgba(244, 242, 236, 0.7)' },
  tagRow: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: '5px',
    marginTop: '2px',
  },
  tag: {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '3px 8px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    fontSize: '11px',
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
  },
  tagPaper: {
    backgroundColor: 'rgba(255, 255, 255, 0.72)',
    color: 'rgba(24, 32, 44, 0.8)',
    boxShadow: '0 0 0 0.5px rgba(24, 32, 44, 0.12)',
  },
  tagInk: {
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    color: 'rgba(244, 242, 236, 0.86)',
    boxShadow: '0 0 0 0.5px rgba(255, 255, 255, 0.14)',
  },
  jellyWrap: {
    position: 'relative',
    width: '144px',
    height: '144px',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  jellyImg: {
    width: '154px',
    height: '154px',
    objectFit: 'contain',
    pointerEvents: 'none',
    userSelect: 'none',
  },
  jellyImgPaper: {
    filter: 'drop-shadow(0 8px 16px rgba(34, 72, 128, 0.16))',
  },
  jellyImgInk: {
    filter: 'drop-shadow(0 6px 20px rgba(125, 211, 252, 0.24))',
  },
  statsBand: {
    display: 'grid',
    gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
    gap: '10px',
    padding: '12px 14px',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
  },
  statsBandPaper: {
    backgroundColor: 'rgba(255, 255, 255, 0.74)',
    boxShadow: '0 0 0 0.5px rgba(24, 32, 44, 0.1)',
  },
  statsBandInk: {
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    boxShadow: '0 0 0 0.5px rgba(255, 255, 255, 0.1)',
  },
  statLabel: {
    fontSize: '10.5px',
    lineHeight: 1.25,
  },
  statLabelPaper: { color: 'rgba(24, 32, 44, 0.56)' },
  statLabelInk: { color: 'rgba(244, 242, 236, 0.58)' },
  statValue: {
    marginTop: '3px',
    fontSize: '17px',
    lineHeight: 1.15,
    fontWeight: 600,
    letterSpacing: '-0.02em',
    fontVariantNumeric: 'tabular-nums',
  },
  heatWrap: {
    padding: '10px 12px',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
  },
  heatWrapPaper: {
    backgroundColor: 'rgba(255, 255, 255, 0.64)',
    boxShadow: '0 0 0 0.5px rgba(24, 32, 44, 0.08)',
  },
  heatWrapInk: {
    backgroundColor: 'rgba(255, 255, 255, 0.04)',
    boxShadow: '0 0 0 0.5px rgba(255, 255, 255, 0.08)',
  },
  footer: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '12px',
    fontSize: '11px',
    fontVariantNumeric: 'tabular-nums',
  },
  footerPaper: { color: 'rgba(24, 32, 44, 0.56)' },
  footerInk: { color: 'rgba(244, 242, 236, 0.54)' },
  repoFoot: {
    fontFamily: 'var(--font-mono)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    minWidth: 0,
  },
  brandFoot: {
    fontFamily: 'var(--font-mono)',
    flexShrink: 0,
  },
});

const dialogStyles = stylex.create({
  body: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
  },
  stage: {
    padding: space[4],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.secondaryBackground,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  controls: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
  },
  row: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    fontSize: text.subheadlineSize,
    color: colors.label,
  },
  rowLabel: {
    color: colors.secondaryLabel,
    fontSize: text.footnoteSize,
  },
  segmented: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '2px',
    padding: '2px',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: colors.trayBackground,
  },
  segBtn: {
    height: '24px',
    paddingInline: '10px',
    borderWidth: 0,
    borderRadius: '6px',
    backgroundColor: 'transparent',
    color: colors.secondaryLabel,
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    fontWeight: 500,
    cursor: 'pointer',
  },
  segBtnActive: {
    backgroundColor: colors.trayRaised,
    color: colors.label,
    boxShadow: shadow.raised,
  },
  actions: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space[2],
    paddingTop: space[2],
  },
});

export type AnnualReviewShareCardProps = {
  readonly model: AnnualReviewModel;
  readonly locale: string;
  readonly tone?: ShareCardTone;
  readonly showRepos?: boolean;
  readonly showLines?: boolean;
};

export const AnnualReviewShareCard = forwardRef<HTMLDivElement, AnnualReviewShareCardProps>(
  function AnnualReviewShareCard(
    { model, locale, tone = 'paper', showRepos = true, showLines = true },
    ref
  ) {
    const { t } = useTranslation();
    const isInk = tone === 'ink';
    const meta = ARCHETYPE_CATALOG[model.archetype.id];
    const editionName = EDITION_DEFAULT_NAMES[model.archetype.edition.id];
    const worktreePct = Math.round(model.fleet.worktreeRate * 100);
    const repoList = model.territories.topRepos
      .slice(0, 2)
      .map((repo) => repo.fullName)
      .join(' · ');

    const archetypeTitle = t(meta.titleKey, meta.defaultTitle);
    const archetypeSubtitle = t(meta.subtitleKey, meta.defaultSubtitle);

    return (
      <div
        ref={ref}
        data-testid="annual-review-share-card"
        data-tone={tone}
        {...stylex.props(cardStyles.card, isInk ? cardStyles.cardInk : cardStyles.cardPaper)}
      >
        <img
          src={ANNUAL_REVIEW_WATERCOLOR_MURAL_RIGHT}
          alt=""
          aria-hidden="true"
          {...stylex.props(
            cardStyles.bgWash,
            isInk ? cardStyles.bgWashInk : cardStyles.bgWashPaper
          )}
        />
        <div
          aria-hidden="true"
          {...stylex.props(isInk ? cardStyles.bgScrimInk : cardStyles.bgScrimPaper)}
        />

        <div
          {...stylex.props(
            cardStyles.header,
            isInk ? cardStyles.headerInk : cardStyles.headerPaper
          )}
        >
          <span>{`LODY · ${model.year} · EDITION ${model.archetype.edition.roman} (${editionName.toUpperCase()})`}</span>
          <span {...stylex.props(isInk ? cardStyles.workspaceInk : cardStyles.workspacePaper)}>
            {model.workspaceName}
          </span>
        </div>

        <div {...stylex.props(cardStyles.heroStage)}>
          <div {...stylex.props(cardStyles.heroCopy)}>
            <span
              {...stylex.props(
                cardStyles.eyebrow,
                isInk ? cardStyles.eyebrowInk : cardStyles.eyebrowPaper
              )}
            >
              {t('annualReview.shareCard.yearArchetype', '{{year}} Archetype', {
                year: model.year,
              })}
            </span>
            <h3 {...stylex.props(cardStyles.archetypeTitle)}>{archetypeTitle}</h3>
            <p
              {...stylex.props(
                cardStyles.archetypeSub,
                isInk ? cardStyles.archetypeSubInk : cardStyles.archetypeSubPaper
              )}
            >
              {archetypeSubtitle}
            </p>
            {model.archetype.tags.length > 0 ? (
              <div {...stylex.props(cardStyles.tagRow)}>
                {model.archetype.tags.slice(0, 3).map((tag) => (
                  <span
                    key={tag.id}
                    {...stylex.props(
                      cardStyles.tag,
                      isInk ? cardStyles.tagInk : cardStyles.tagPaper
                    )}
                  >
                    {formatTraitTagLabel(tag)}
                  </span>
                ))}
              </div>
            ) : null}
          </div>

          <div {...stylex.props(cardStyles.jellyWrap)}>
            <img
              src={meta.image}
              alt={archetypeTitle}
              {...stylex.props(
                cardStyles.jellyImg,
                isInk ? cardStyles.jellyImgInk : cardStyles.jellyImgPaper
              )}
            />
          </div>
        </div>

        <div
          {...stylex.props(
            cardStyles.statsBand,
            isInk ? cardStyles.statsBandInk : cardStyles.statsBandPaper
          )}
        >
          <div>
            <div
              {...stylex.props(
                cardStyles.statLabel,
                isInk ? cardStyles.statLabelInk : cardStyles.statLabelPaper
              )}
            >
              {t('annualReview.report.sessions', 'Sessions')}
            </div>
            <div {...stylex.props(cardStyles.statValue)}>
              {formatCompactNumber(model.summary.totalSessions, locale)}
            </div>
          </div>

          <div>
            <div
              {...stylex.props(
                cardStyles.statLabel,
                isInk ? cardStyles.statLabelInk : cardStyles.statLabelPaper
              )}
            >
              {showLines
                ? t('annualReview.report.linesChanged', 'Lines changed')
                : t('annualReview.report.agentRuntime', 'Agent runtime')}
            </div>
            <div {...stylex.props(cardStyles.statValue)}>
              {showLines
                ? formatCompactNumber(model.summary.linesChanged, locale)
                : formatAgentHours(model.summary.agentActiveMs)}
            </div>
          </div>

          <div>
            <div
              {...stylex.props(
                cardStyles.statLabel,
                isInk ? cardStyles.statLabelInk : cardStyles.statLabelPaper
              )}
            >
              {t('annualReview.report.mergedPrs', 'Merged PRs')}
            </div>
            <div {...stylex.props(cardStyles.statValue)}>{model.summary.mergedPrs}</div>
          </div>

          <div>
            <div
              {...stylex.props(
                cardStyles.statLabel,
                isInk ? cardStyles.statLabelInk : cardStyles.statLabelPaper
              )}
            >
              {t('annualReview.shareCard.worktreeRate', 'Worktree rate')}
            </div>
            <div {...stylex.props(cardStyles.statValue)}>{`${worktreePct}%`}</div>
          </div>
        </div>

        <div
          {...stylex.props(
            cardStyles.heatWrap,
            isInk ? cardStyles.heatWrapInk : cardStyles.heatWrapPaper
          )}
        >
          <ContributionHeatmap
            days={model.calendar.days}
            totalWeeks={model.calendar.totalWeeks}
            locale={locale}
            cellSize={5.5}
            cellGap={1.5}
            showMonthLabels={false}
            accentColor={isInk ? 'hsl(195 82% 68%)' : 'hsl(216 74% 52%)'}
            interactive={false}
          />
        </div>

        <div
          {...stylex.props(
            cardStyles.footer,
            isInk ? cardStyles.footerInk : cardStyles.footerPaper
          )}
        >
          <span {...stylex.props(cardStyles.repoFoot)}>
            {showRepos && repoList
              ? repoList
              : t('annualReview.shareCard.localFooter', 'Computed locally in Lody')}
          </span>
          <span {...stylex.props(cardStyles.brandFoot)}>lody.ai</span>
        </div>
      </div>
    );
  }
);

export function AnnualReviewShareDialog({
  open,
  onOpenChange,
  model,
  locale,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly model: AnnualReviewModel;
  readonly locale: string;
}) {
  const { t } = useTranslation();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [tone, setTone] = useState<ShareCardTone>('paper');
  const [showRepos, setShowRepos] = useState(true);
  const [showLines, setShowLines] = useState(true);
  const [busy, setBusy] = useState<'copy' | 'save' | null>(null);
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(async () => {
    const node = cardRef.current;
    if (!node || busy) return;
    setBusy('copy');
    try {
      await copyShareImage(node);
      setCopied(true);
      toast.success(t('annualReview.shareCard.copiedToast', 'Summary card copied to clipboard'));
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error(t('annualReview.shareCard.copyError', 'Could not copy image to clipboard'));
    } finally {
      setBusy(null);
    }
  }, [busy, t]);

  const handleSave = useCallback(async () => {
    const node = cardRef.current;
    if (!node || busy) return;
    setBusy('save');
    try {
      const result = await exportShareImage(
        node,
        `lody-${model.year}-annual-report`,
        `lody-${model.year}-annual-report`
      );
      if (result.saved) {
        toast.success(t('annualReview.shareCard.savedToast', 'Summary card saved'));
      }
    } catch {
      toast.error(t('annualReview.shareCard.saveError', 'Could not save summary card'));
    } finally {
      setBusy(null);
    }
  }, [busy, model.year, t]);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content width={560}>
        <Dialog.Header>
          <Dialog.Title>
            {t('annualReview.shareCard.dialogTitle', 'Share summary card')}
          </Dialog.Title>
        </Dialog.Header>

        <div {...stylex.props(dialogStyles.body)}>
          <div {...stylex.props(dialogStyles.stage)}>
            <AnnualReviewShareCard
              ref={cardRef}
              model={model}
              locale={locale}
              tone={tone}
              showRepos={showRepos}
              showLines={showLines}
            />
          </div>

          <div {...stylex.props(dialogStyles.controls)}>
            <div {...stylex.props(dialogStyles.row)}>
              <span {...stylex.props(dialogStyles.rowLabel)}>
                {t('annualReview.shareCard.themeLabel', 'Card theme')}
              </span>
              <div
                role="radiogroup"
                aria-label={t('annualReview.shareCard.themeLabel', 'Card theme')}
                {...stylex.props(dialogStyles.segmented)}
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={tone === 'paper'}
                  onClick={() => setTone('paper')}
                  {...stylex.props(
                    dialogStyles.segBtn,
                    tone === 'paper' && dialogStyles.segBtnActive
                  )}
                >
                  {t('annualReview.shareCard.paper', 'Paper')}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={tone === 'ink'}
                  onClick={() => setTone('ink')}
                  {...stylex.props(
                    dialogStyles.segBtn,
                    tone === 'ink' && dialogStyles.segBtnActive
                  )}
                >
                  {t('annualReview.shareCard.ink', 'Night ink')}
                </button>
              </div>
            </div>

            <label {...stylex.props(dialogStyles.row)}>
              <span>{t('annualReview.shareCard.showRepos', 'Show repository names')}</span>
              <Switch checked={showRepos} onCheckedChange={setShowRepos} />
            </label>

            <label {...stylex.props(dialogStyles.row)}>
              <span>{t('annualReview.shareCard.showLines', 'Show line counts')}</span>
              <Switch checked={showLines} onCheckedChange={setShowLines} />
            </label>
          </div>

          <div {...stylex.props(dialogStyles.actions)}>
            <Button
              variant="secondary"
              size="small"
              disabled={busy !== null}
              onClick={() => void handleSave()}
            >
              <Download size={14} strokeWidth={1.75} />
              <span>{t('annualReview.shareCard.savePng', 'Download PNG')}</span>
            </Button>
            <Button
              variant="primary"
              size="small"
              disabled={busy !== null}
              onClick={() => void handleCopy()}
            >
              {copied ? (
                <Check size={14} strokeWidth={1.75} />
              ) : (
                <Copy size={14} strokeWidth={1.75} />
              )}
              <span>
                {copied
                  ? t('annualReview.shareCard.copied', 'Copied')
                  : t('annualReview.shareCard.copyImage', 'Copy image')}
              </span>
            </Button>
          </div>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
