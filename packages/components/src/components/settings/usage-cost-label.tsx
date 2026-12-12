import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { SettingsInfo } from './settings-info';
import type { SettingsUsageTimelineData } from './settings-data-cache';

type Totals = SettingsUsageTimelineData['totals'];

export function noCostEstimate(totals: Totals | null | undefined) {
  return totals?.costUSD === 0 && Boolean(totals.unpricedModels?.length);
}

export function costLabelKey(cost: number, incomplete: boolean) {
  if (!incomplete) return 'workspace.usage.cost';
  return cost === 0 ? 'workspace.usage.noEstimate' : 'workspace.usage.partialCost';
}

const styles = stylex.create({
  label: { display: 'inline-flex', alignItems: 'center', verticalAlign: 'middle' },
  models: { display: 'block', overflowWrap: 'anywhere', overflowY: 'auto', maxHeight: '30vh' },
});

export function UsageCostLabel({ totals }: { totals?: Totals | null }) {
  const { t } = useTranslation();
  const models = totals?.unpricedModels;
  const label = t(costLabelKey(totals?.costUSD ?? 0, Boolean(models?.length)));
  return (
    <span {...stylex.props(styles.label)}>
      {label}
      {totals && totals.tokens > 0 ? (
        <SettingsInfo label={label}>
          {t('workspace.usage.priceCoverage')}
          {models?.length ? (
            <span data-text-selectable {...stylex.props(styles.models)}>
              {t('workspace.usage.unpricedModels', { models: models.join(', ') })}
            </span>
          ) : null}
        </SettingsInfo>
      ) : null}
    </span>
  );
}
