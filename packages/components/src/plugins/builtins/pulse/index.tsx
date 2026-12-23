import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useTranslation } from 'react-i18next';
import { Activity } from 'lucide-react';
import {
  SidebarRow,
  defineClientPlugin,
  lodyQueries,
  useLody,
  useLodyQuery,
  type SessionRef,
  type SidebarItemProps,
  type WorkspaceRef,
} from '@lody/plugin-sdk/client';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Drawer } from '@lody/ui/drawer';
import { ScrollArea } from '@lody/ui/scroll-area';
import { Select } from '@lody/ui/select';
import { Switch } from '@lody/ui/switch';
import { Tooltip } from '@lody/ui/tooltip';
import { space } from '@lody/ui/tokens/scales.stylex';
import { CompactRow, CompactSection } from '../../../components/settings/compact-layout';
import { toIntlLocaleOrEn } from '../../../lib/intl-locale';
import { getPulseCopy } from './copy';
import {
  readPulsePreferences,
  subscribePulsePreferences,
  writePulsePreferences,
  type PulseRange,
  type PulseSampleLimit,
} from './preferences';
import { PulseScreen } from './pulse-screen';
import { TraceInspector } from './trace-inspector';

const styles = stylex.create({
  drawerContent: {
    width: 'min(540px, calc(100vw - 24px))',
    maxWidth: '540px',
    display: 'flex',
    flexDirection: 'column',
  },
  drawerScroll: {
    flex: '1 1 0%',
    minHeight: 0,
  },
  drawerBody: {
    paddingInline: space[4],
    paddingBottom: space[4],
  },
  headerIcon: {
    width: '15px',
    height: '15px',
  },
  sidebarIcon: {
    width: '16px',
    height: '16px',
  },
});

function PulseSidebarEntry({ workspace }: SidebarItemProps) {
  const lody = useLody();
  const prefs = useSyncExternalStore(
    subscribePulsePreferences,
    readPulsePreferences,
    readPulsePreferences
  );
  const sessionsQuery = useLodyQuery(workspace, lodyQueries.sessions, {
    archived: false,
    limit: 120,
  });

  if (!prefs.showSidebarEntry) return null;

  const items = sessionsQuery.status === 'ready' ? sessionsQuery.data.items : [];
  let runningCount = 0;
  let waitingCount = 0;
  for (const s of items) {
    if (s.status === 'waiting') waitingCount += 1;
    else if (s.status === 'busy') runningCount += 1;
  }
  const activeTotal = runningCount + waitingCount;

  return (
    <SidebarRow
      icon={<Activity {...stylex.props(styles.sidebarIcon)} />}
      label="Pulse"
      trailing={
        activeTotal > 0 ? (
          <Badge tone={waitingCount > 0 ? 'warning' : 'running'}>{activeTotal}</Badge>
        ) : undefined
      }
      onClick={() =>
        lody.screens.open(
          workspace,
          'overview',
          activeTotal > 0 ? { tab: 'active' } : undefined
        )
      }
    />
  );
}

function SessionTraceHeaderAction({ session }: { session: SessionRef }) {
  const { i18n } = useTranslation();
  const lody = useLody();
  const prefs = useSyncExternalStore(
    subscribePulsePreferences,
    readPulsePreferences,
    readPulsePreferences
  );
  const [open, setOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const locale = toIntlLocaleOrEn(i18n.resolvedLanguage ?? i18n.language);
  const copy = useMemo(
    () => getPulseCopy(i18n.resolvedLanguage ?? i18n.language),
    [i18n.language, i18n.resolvedLanguage]
  );

  const workspace = useMemo(
    () => ({ workspaceId: session.workspaceId }) as WorkspaceRef,
    [session.workspaceId]
  );
  const sessionsQuery = useLodyQuery(workspace, lodyQueries.sessions, {
    archived: false,
    limit: 150,
  });

  const allSessions = sessionsQuery.status === 'ready' ? sessionsQuery.data.items : [];
  const summary = allSessions.find((s) => s.session.sessionId === session.sessionId);

  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, [open]);

  if (!prefs.showSessionHeaderAction) return null;

  return (
    <>
      <Tooltip.Root>
        <Tooltip.Trigger
          render={
            <Button
              icon
              size="small"
              variant="ghost"
              aria-label={copy.traceDrawerTitle}
              data-testid="pulse-session-trace-trigger"
              onClick={() => setOpen(true)}
            >
              <Activity {...stylex.props(styles.headerIcon)} />
            </Button>
          }
        />
        <Tooltip.Content>{copy.traceDrawerTitle}</Tooltip.Content>
      </Tooltip.Root>

      <Drawer.Root side="end" open={open} onOpenChange={setOpen}>
        {open ? (
          <Drawer.Content
            side="end"
            inset
            closeButton
            closeLabel={copy.close}
            xstyle={styles.drawerContent}
          >
            <Drawer.Header>
              <Drawer.Title>{copy.traceDrawerTitle}</Drawer.Title>
            </Drawer.Header>
            <ScrollArea {...stylex.props(styles.drawerScroll)}>
              <div {...stylex.props(styles.drawerBody)}>
                <TraceInspector
                  session={session}
                  summary={summary}
                  allSessions={allSessions}
                  copy={copy}
                  locale={locale}
                  nowMs={nowMs}
                  onOpenFullPulse={() => {
                    setOpen(false);
                    lody.screens.open(workspace, 'overview', {
                      tab: 'trace',
                      session: session.sessionId,
                    });
                  }}
                />
              </div>
            </ScrollArea>
          </Drawer.Content>
        ) : null}
      </Drawer.Root>
    </>
  );
}

function PulseSettingsPanel() {
  const { t } = useTranslation();
  const prefs = useSyncExternalStore(
    subscribePulsePreferences,
    readPulsePreferences,
    readPulsePreferences
  );

  const rangeItems: Array<{ value: PulseRange; label: string }> = [
    { value: '24h', label: t('extensions.pulse.range.24h', 'Last 24 hours') },
    { value: '7d', label: t('extensions.pulse.range.7d', 'Last 7 days') },
    { value: '30d', label: t('extensions.pulse.range.30d', 'Last 30 days') },
    { value: 'all', label: t('extensions.pulse.range.all', 'All time') },
  ];

  const sampleItems: Array<{ value: string; label: string }> = [
    { value: '25', label: '25' },
    { value: '50', label: '50' },
    { value: '100', label: '100' },
  ];

  return (
    <CompactSection boxed title={t('settings.plugins.preferencesHeading', 'Preferences')}>
      <CompactRow label={t('extensions.pulse.sidebarEntry', 'Show Pulse in sidebar')}>
        <Switch
          checked={prefs.showSidebarEntry}
          onCheckedChange={(showSidebarEntry) => {
            writePulsePreferences({ showSidebarEntry });
          }}
          aria-label={t('extensions.pulse.sidebarEntry', 'Show Pulse in sidebar')}
        />
      </CompactRow>

      <CompactRow
        label={t('extensions.pulse.sessionHeaderAction', 'Show Trace button in session header')}
      >
        <Switch
          checked={prefs.showSessionHeaderAction}
          onCheckedChange={(showSessionHeaderAction) => {
            writePulsePreferences({ showSessionHeaderAction });
          }}
          aria-label={t(
            'extensions.pulse.sessionHeaderAction',
            'Show Trace button in session header'
          )}
        />
      </CompactRow>

      <CompactRow label={t('extensions.pulse.defaultRange', 'Default recap window')}>
        <Select.Root
          items={rangeItems}
          value={prefs.defaultRange}
          onValueChange={(next) => {
            if (next === '24h' || next === '7d' || next === '30d' || next === 'all') {
              writePulsePreferences({ defaultRange: next });
            }
          }}
        >
          <Select.Trigger aria-label={t('extensions.pulse.defaultRange', 'Default recap window')}>
            <Select.Value />
          </Select.Trigger>
          <Select.Content>
            {rangeItems.map((item) => (
              <Select.Item key={item.value} value={item.value}>
                {item.label}
              </Select.Item>
            ))}
          </Select.Content>
        </Select.Root>
      </CompactRow>

      <CompactRow label={t('extensions.pulse.sampleLimit', 'Auto-inspected conversations')}>
        <Select.Root
          items={sampleItems}
          value={String(prefs.sampleLimit)}
          onValueChange={(next) => {
            const num = Number(next);
            if (num === 25 || num === 50 || num === 100) {
              writePulsePreferences({ sampleLimit: num as PulseSampleLimit });
            }
          }}
        >
          <Select.Trigger
            aria-label={t('extensions.pulse.sampleLimit', 'Auto-inspected conversations')}
          >
            <Select.Value />
          </Select.Trigger>
          <Select.Content>
            {sampleItems.map((item) => (
              <Select.Item key={item.value} value={item.value}>
                {item.label}
              </Select.Item>
            ))}
          </Select.Content>
        </Select.Root>
      </CompactRow>
    </CompactSection>
  );
}

export default defineClientPlugin((lody) => {
  lody.screens.add({
    id: 'overview',
    title: 'Pulse',
    nav: 'command-only',
    Component: PulseScreen,
  });

  lody.sidebar.headerItems.add({
    id: 'pulse-sidebar-entry',
    Component: PulseSidebarEntry,
  });

  lody.session.headerActions.add({
    id: 'pulse-session-trace',
    Component: SessionTraceHeaderAction,
  });

  lody.settings.pages.add({
    id: 'preferences',
    title: '',
    binding: 'workspace',
    Component: PulseSettingsPanel,
  });
});

export {
  PulseScreen,
  TraceInspector,
  PulseSettingsPanel,
  SessionTraceHeaderAction,
  PulseSidebarEntry,
};
