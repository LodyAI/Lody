import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Tabs } from '@lody/ui/tabs';
import { text } from '@lody/ui/tokens/scales.stylex';

export const panelSegmentedTabsStyles = stylex.create({
  root: {
    flexShrink: 0,
  },
  track: {
    height: '26px',
  },
  viewTab: {
    minWidth: '44px',
    paddingInline: '10px',
    fontSize: text.footnoteSize,
  },
  scopeTab: {
    paddingInline: '9px',
    fontSize: text.footnoteSize,
  },
});

export type DiffFileViewModeTabsProps = {
  value: 'diff' | 'file';
  onSelectDiff?: () => void;
  onSelectFile?: () => void;
  xstyle?: stylex.StyleXStyles;
};

export function DiffFileViewModeTabs({
  value,
  onSelectDiff,
  onSelectFile,
  xstyle,
}: DiffFileViewModeTabsProps) {
  const { t } = useTranslation();

  return (
    <Tabs.Root
      value={value}
      onValueChange={(nextValue) => {
        if (nextValue === 'diff') {
          onSelectDiff?.();
        } else if (nextValue === 'file') {
          onSelectFile?.();
        }
      }}
      xstyle={[panelSegmentedTabsStyles.root, xstyle]}
    >
      <Tabs.List
        size="small"
        aria-label={t('sessions.fileDiff.viewModeLabel', 'View mode')}
        xstyle={panelSegmentedTabsStyles.track}
      >
        <Tabs.Tab value="diff" xstyle={panelSegmentedTabsStyles.viewTab}>
          {t('sessions.fileDiff.viewModeDiff', 'Diff')}
        </Tabs.Tab>
        <Tabs.Tab value="file" xstyle={panelSegmentedTabsStyles.viewTab}>
          {t('sessions.fileDiff.viewModeFile', 'File')}
        </Tabs.Tab>
      </Tabs.List>
    </Tabs.Root>
  );
}
