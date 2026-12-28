import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { ArrowLeft, Check, ChevronRight, Plus, RefreshCw, X } from 'lucide-react';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Checkbox } from '@lody/ui/checkbox';
import { Input } from '@lody/ui/input';
import { Spinner } from '@lody/ui/spinner';
import { Tabs } from '@lody/ui/tabs';
import { Textarea } from '@lody/ui/textarea';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { control, corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import {
  LODY_MEMORY_PROVIDER_ID,
  MemoryCreateInputSchema,
  type MachineId,
  type MemoryAssociation,
  type MemoryIdentity,
} from '@lody/shared';
import { Dialog } from '@/ui/dialog';
import {
  resolveConnectedMemoryAgents,
  type MemoryAgentConfigSummary,
} from '@/lib/memory-agent-rows';
import { Field, FormMessage } from './form-primitives';
import { MachineSettingsLink } from './machine-settings-link';
import { MemoryAgentConnectList } from './memory-agent-connect';
import { MemoryInstallCard } from './memory-install';
import { MemoryProviderLogo } from './memory-provider-logo';
import type { MemoryProviderController } from './memory-provider-model';
import { MemorySignInCard } from './memory-sign-in';
import { useMemoryUninstall } from './memory-uninstall';
import { SettingsEmptyList } from './compact-layout';
import { settingsCatalog as catalog, settingsSurface as surface } from './surface';
import { settingsType as type } from './type.stylex';

const REGION = `color-mix(in oklab, transparent, ${colors.label} 3%)`;

const PANEL_STYLE: CSSProperties = {
  width: 'min(900px, 96dvw)',
  maxWidth: 'none',
  height: 'min(640px, 92dvh)',
  padding: 0,
  gap: 0,
  overflow: 'hidden',
};

const PANEL_STYLE_NARROW: CSSProperties = {
  insetBlockStart: 0,
  insetInlineStart: 0,
  transform: 'none',
  width: '100vw',
  maxWidth: 'none',
  height: 'calc(100dvh - var(--native-keyboard-height, 0px))',
  maxHeight: 'none',
  paddingTop: 'var(--safe-area-top)',
  paddingBottom: 'max(0px, var(--safe-area-bottom, 0px) - var(--native-keyboard-height, 0px))',
  paddingLeft: 'var(--safe-area-left)',
  paddingRight: 'var(--safe-area-right)',
  gap: 0,
  borderRadius: 0,
  overflow: 'hidden',
};

const styles = stylex.create({
  layout: {
    display: 'flex',
    flexGrow: 1,
    height: '100%',
    minHeight: 0,
    minWidth: 0,
  },
  rail: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
    width: '264px',
    height: '100%',
    minHeight: 0,
    paddingTop: space[4],
    backgroundColor: REGION,
    borderInlineEndWidth: '1px',
    borderInlineEndStyle: 'solid',
    borderInlineEndColor: colors.separator,
  },
  railNarrow: {
    flexShrink: 1,
    width: '100%',
    paddingTop: 0,
    backgroundColor: 'transparent',
    borderInlineEndWidth: 0,
  },
  railHeader: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[2],
    minHeight: control.large,
    paddingInline: space[4],
  },
  railHeaderNarrow: {
    minHeight: '56px',
    paddingInlineStart: space[2],
    paddingInlineEnd: space[4],
  },
  railTitle: {
    flexGrow: 1,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    color: colors.label,
  },
  railSectionLabel: {
    paddingInline: space[4],
    paddingBottom: space[1.5],
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
  },
  railList: {
    flexGrow: 1,
    minHeight: 0,
    overflowY: 'auto',
    paddingInline: space[2],
    paddingBottom: space[3],
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
  },
  railItem: {
    gap: '10px',
    fontSize: text.subheadlineSize,
    lineHeight: text.subheadlineLeading,
    alignItems: 'center',
  },
  railItemNarrow: {
    paddingBlock: '10px',
    fontSize: text.calloutSize,
    lineHeight: text.calloutLeading,
  },
  railItemDisabled: {
    opacity: control.disabledOpacity,
    cursor: 'not-allowed',
    backgroundColor: { default: 'transparent', ':hover': 'transparent' },
  },
  railIcon: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
  },
  railText: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minWidth: 0,
    textAlign: 'start',
    gap: '1px',
  },
  railNameRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
  },
  railName: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.label,
  },
  railMeta: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.tertiaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  railCheck: { flexShrink: 0, width: '12px', height: '12px', color: colors.accent },
  railChevron: { flexShrink: 0, width: '16px', height: '16px', color: colors.tertiaryLabel },
  pane: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
    padding: space[4],
    gap: space[4],
  },
  paneNarrow: { gap: 0, padding: 0 },
  header: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    minHeight: control.large,
  },
  headerNarrow: {
    minHeight: '56px',
    paddingInlineStart: space[2],
    paddingInlineEnd: space[4],
  },
  headerMain: { display: 'flex', alignItems: 'center', gap: space[2], minWidth: 0 },
  headerGlyph: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    width: control.large,
    height: control.large,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 5%)`,
  },
  headerText: { minWidth: 0, display: 'flex', flexDirection: 'column', gap: '2px' },
  titleRow: { display: 'flex', alignItems: 'center', gap: space[2], minWidth: 0 },
  title: {
    margin: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.bodySize,
    fontWeight: type.headingWeight,
    lineHeight: text.bodyLeading,
    color: colors.label,
  },
  subtitle: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  headerActions: {
    display: 'inline-flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[1],
  },
  body: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minHeight: 0,
    gap: space[4],
  },
  bodyNarrow: {
    paddingInline: space[4],
    paddingBlock: space[4],
  },
  scroll: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    overflowY: 'auto',
    flexGrow: 1,
    minHeight: 0,
    padding: space[1],
  },
  form: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, gap: space[4] },
  fields: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: space[4] },
  fullField: { gridColumn: '1 / -1' },
  statusBox: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    alignItems: 'flex-start',
  },
  loadingRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: space[2],
  },
  row: { display: 'flex', alignItems: 'center', gap: space[2] },
  identityRow: {
    minHeight: '52px',
    paddingInline: space[4],
    paddingBlock: space[2],
  },
  description: {
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: 1,
    overflow: 'hidden',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
    whiteSpace: 'pre-wrap',
  },
  importedTag: { flexShrink: 0, whiteSpace: 'nowrap' },
  glyphFill: { width: '16px', height: '16px' },
});

function useNarrowDialogLayout() {
  const [narrow, setNarrow] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(max-width: 767px)').matches;
  });
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mql = window.matchMedia('(max-width: 767px)');
    const handler = (event: MediaQueryListEvent) => setNarrow(event.matches);
    setNarrow(mql.matches);
    mql.addEventListener('change', handler);
    return () => mql.removeEventListener('change', handler);
  }, []);
  return narrow;
}

/** Multiple selection of provider identities in the Import tab. */
export function MemoryIdentityList({
  memories,
  linkedIds = [],
  selected = [],
  onSelect,
  disabled = false,
}: {
  memories: MemoryIdentity[];
  linkedIds?: string[];
  selected?: string[];
  onSelect?: (ids: string[]) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  if (!memories.length) return <SettingsEmptyList>{t('settings.memory.empty')}</SettingsEmptyList>;
  return (
    <div role="group" aria-label={t('settings.memory.identities')}>
      {memories.map((memory) => (
        <label
          key={memory.id}
          {...stylex.props(
            surface.listRow,
            selected.includes(memory.id) && surface.listRowSelected,
            styles.row,
            styles.identityRow
          )}
        >
          <Checkbox
            checked={selected.includes(memory.id) && !linkedIds.includes(memory.id)}
            onCheckedChange={(checked) =>
              onSelect?.(
                checked ? [...selected, memory.id] : selected.filter((id) => id !== memory.id)
              )
            }
            aria-label={memory.name}
            disabled={disabled || linkedIds.includes(memory.id)}
          />
          <div {...stylex.props(catalog.body)}>
            <span {...stylex.props(catalog.name)}>{memory.name}</span>
            {memory.description ? (
              <span {...stylex.props(styles.description)} title={memory.description}>
                {memory.description}
              </span>
            ) : null}
          </div>
          {linkedIds.includes(memory.id) ? (
            <span {...stylex.props(catalog.meta, styles.importedTag)}>
              {t('settings.memory.imported')}
            </span>
          ) : null}
        </label>
      ))}
    </div>
  );
}

/**
 * Two-column dialog for adding and configuring any memory provider,
 * modeled after Agent Provider configuration: providers in the left rail,
 * unified stage/configuration pane on the right.
 */
export function MemoryProviderDialog({
  machineId,
  controllers,
  associations,
  agentConfigs,
  initialProviderId,
  entry,
  onCreateLodyMemory,
  lodyMemoryDisabled = false,
  lodyMemoryUnsupported = false,
  lodyMemoryActive = false,
  onClose,
  onRefresh,
  failedDraft,
  onSaveRole,
  save,
}: {
  machineId: MachineId;
  controllers: readonly MemoryProviderController[];
  associations: readonly MemoryAssociation[];
  agentConfigs: readonly MemoryAgentConfigSummary[];
  initialProviderId?: string;
  entry?: MemoryAssociation;
  onCreateLodyMemory?: () => void;
  lodyMemoryDisabled?: boolean;
  lodyMemoryUnsupported?: boolean;
  lodyMemoryActive?: boolean;
  onClose: () => void;
  onRefresh: () => void;
  failedDraft?: RoleMemoryDraft;
  /** Closes the dialog and saves a Role memory in the background. */
  onSaveRole: SaveRoleMemory;
  save: (entry: MemoryAssociation, edit: boolean) => Promise<void>;
}) {
  const { t } = useTranslation();
  const isNarrow = useNarrowDialogLayout();
  const defaultId = entry?.providerId ?? initialProviderId ?? controllers[0]?.provider.id ?? '';
  const [selectedId, setSelectedId] = useState(defaultId);
  const [mobileView, setMobileView] = useState<'picker' | 'form'>(
    entry || initialProviderId ? 'form' : 'picker'
  );
  const [paneBusy, setPaneBusy] = useState(false);

  const isEditing = Boolean(entry);
  const isLodySelected =
    Boolean(onCreateLodyMemory) && !isEditing && selectedId === LODY_MEMORY_PROVIDER_ID;
  const selected =
    controllers.find((controller) => controller.provider.id === selectedId) ?? controllers[0];
  if (!selected && !isLodySelected) return null;

  const showPicker = !isNarrow || mobileView === 'picker';
  const showForm = !isNarrow || mobileView === 'form';
  const canGoBack = isNarrow && !isEditing && mobileView === 'form';

  const selectProvider = (providerId: string) => {
    if (isEditing || paneBusy) return;
    setSelectedId(providerId);
    if (isNarrow) setMobileView('form');
  };

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !paneBusy) onClose();
      }}
    >
      <Dialog.Content
        data-testid="memory-provider-dialog"
        data-machine-id={machineId}
        closeButton={false}
        style={isNarrow ? PANEL_STYLE_NARROW : PANEL_STYLE}
      >
        <Dialog.Title className={stylex.props(catalog.srOnly).className}>
          {t(isEditing ? 'settings.memory.edit' : 'settings.memory.add')}
        </Dialog.Title>
        <Dialog.Description className={stylex.props(catalog.srOnly).className}>
          {t('settings.memory.dialog.a11yDescription')}
        </Dialog.Description>
        <div {...stylex.props(styles.layout)}>
          {showPicker ? (
            <aside
              aria-label={t('settings.memory.dialog.providers')}
              {...stylex.props(styles.rail, isNarrow && styles.railNarrow)}
            >
              {isNarrow ? (
                <div {...stylex.props(styles.railHeader, styles.railHeaderNarrow)}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="medium"
                    icon
                    onClick={() => {
                      if (!paneBusy) onClose();
                    }}
                    aria-label={t('common.close')}
                  >
                    <ArrowLeft {...stylex.props(styles.glyphFill)} />
                  </Button>
                  <div {...stylex.props(styles.railTitle)}>
                    {t('settings.memory.dialog.chooseProvider')}
                  </div>
                </div>
              ) : (
                <div {...stylex.props(styles.railSectionLabel)}>
                  {t('settings.memory.dialog.providers')}
                </div>
              )}
              <nav role="listbox" {...stylex.props(styles.railList)}>
                {onCreateLodyMemory ? (
                  <button
                    type="button"
                    role="option"
                    aria-selected={isLodySelected}
                    disabled={(isEditing || paneBusy) && !isLodySelected}
                    onClick={() => selectProvider(LODY_MEMORY_PROVIDER_ID)}
                    {...stylex.props(
                      surface.listRow,
                      isLodySelected && surface.listRowSelected,
                      styles.railItem,
                      isNarrow && styles.railItemNarrow,
                      (isEditing || paneBusy) && !isLodySelected && styles.railItemDisabled
                    )}
                  >
                    <span {...stylex.props(styles.railIcon)} aria-hidden="true">
                      <MemoryProviderLogo
                        providerId={LODY_MEMORY_PROVIDER_ID}
                        brandColor
                        decorative
                      />
                    </span>
                    <span {...stylex.props(styles.railText)}>
                      <span {...stylex.props(styles.railNameRow)}>
                        <span {...stylex.props(styles.railName)}>
                          {t('settings.memory.lodyMemory.title', 'Lody Memory')}
                        </span>
                        {lodyMemoryActive ? (
                          <span
                            aria-hidden="true"
                            {...stylex.props(catalog.statusDot, catalog.statusDotOnline)}
                          />
                        ) : null}
                      </span>
                      <span {...stylex.props(styles.railMeta)}>
                        {t('settings.memory.lodyMemory.builtIn', 'Built-in')}
                      </span>
                    </span>
                    {isLodySelected && !isNarrow ? (
                      <Check aria-hidden="true" {...stylex.props(styles.railCheck)} />
                    ) : null}
                    {isNarrow ? (
                      <ChevronRight aria-hidden="true" {...stylex.props(styles.railChevron)} />
                    ) : null}
                  </button>
                ) : null}
                {controllers.map((controller) => {
                  const isSelected =
                    !isLodySelected && controller.provider.id === selected?.provider.id;
                  const unavailable = (isEditing || paneBusy) && !isSelected;
                  const active =
                    controller.provider.scope === 'global'
                      ? resolveConnectedMemoryAgents(agentConfigs, controller.agents).length > 0
                      : associations.some((item) => item.providerId === controller.provider.id);
                  return (
                    <button
                      key={controller.provider.id}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      disabled={unavailable}
                      onClick={() => selectProvider(controller.provider.id)}
                      {...stylex.props(
                        surface.listRow,
                        isSelected && surface.listRowSelected,
                        styles.railItem,
                        isNarrow && styles.railItemNarrow,
                        unavailable && styles.railItemDisabled
                      )}
                    >
                      <span {...stylex.props(styles.railIcon)} aria-hidden="true">
                        <MemoryProviderLogo
                          providerId={controller.provider.id}
                          brandColor
                          decorative
                        />
                      </span>
                      <span {...stylex.props(styles.railText)}>
                        <span {...stylex.props(styles.railNameRow)}>
                          <span {...stylex.props(styles.railName)}>{controller.provider.name}</span>
                          {active ? (
                            <span
                              aria-hidden="true"
                              {...stylex.props(catalog.statusDot, catalog.statusDotOnline)}
                            />
                          ) : null}
                        </span>
                        <span {...stylex.props(styles.railMeta)}>
                          {t(`settings.memory.scope.${controller.provider.scope}`)}
                        </span>
                      </span>
                      {isSelected && !isNarrow ? (
                        <Check aria-hidden="true" {...stylex.props(styles.railCheck)} />
                      ) : null}
                      {isNarrow ? (
                        <ChevronRight aria-hidden="true" {...stylex.props(styles.railChevron)} />
                      ) : null}
                    </button>
                  );
                })}
              </nav>
            </aside>
          ) : null}

          {showForm ? (
            isLodySelected && onCreateLodyMemory ? (
              <LodyMemoryDialogPane
                machineId={machineId}
                disabled={lodyMemoryDisabled}
                unsupported={lodyMemoryUnsupported}
                isNarrow={isNarrow}
                canGoBack={canGoBack}
                onBack={() => setMobileView('picker')}
                onClose={onClose}
                onCreate={onCreateLodyMemory}
              />
            ) : selected ? (
              <MemoryProviderPane
                key={`${selected.provider.id}:${entry?.memoryId ?? 'new'}`}
                machineId={machineId}
                controller={selected}
                entries={associations.filter((item) => item.providerId === selected.provider.id)}
                agentConfigs={agentConfigs}
                entry={entry}
                isNarrow={isNarrow}
                canGoBack={canGoBack}
                onBack={() => setMobileView('picker')}
                onClose={onClose}
                onRefresh={onRefresh}
                onBusyChange={setPaneBusy}
                failedDraft={failedDraft}
                onSaveRole={onSaveRole}
                save={save}
              />
            ) : null
          ) : null}
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}

function LodyMemoryDialogPane({
  machineId,
  disabled,
  unsupported,
  isNarrow,
  canGoBack,
  onBack,
  onClose,
  onCreate,
}: {
  machineId: MachineId;
  disabled: boolean;
  unsupported: boolean;
  isNarrow: boolean;
  canGoBack: boolean;
  onBack: () => void;
  onClose: () => void;
  onCreate: () => void;
}) {
  const { t } = useTranslation();
  return (
    <section {...stylex.props(styles.pane, isNarrow && styles.paneNarrow)}>
      <header {...stylex.props(styles.header, isNarrow && styles.headerNarrow)}>
        <div {...stylex.props(styles.headerMain)}>
          {isNarrow ? (
            <Button
              type="button"
              variant="ghost"
              size="medium"
              icon
              onClick={() => (canGoBack ? onBack() : onClose())}
              aria-label={canGoBack ? t('settings.memory.dialog.back') : t('common.close')}
            >
              <ArrowLeft {...stylex.props(styles.glyphFill)} />
            </Button>
          ) : null}
          <span {...stylex.props(styles.headerGlyph)} aria-hidden="true">
            <MemoryProviderLogo providerId={LODY_MEMORY_PROVIDER_ID} brandColor decorative />
          </span>
          <div {...stylex.props(styles.headerText)}>
            <div {...stylex.props(styles.titleRow)}>
              <h2 {...stylex.props(styles.title)}>
                {t('settings.memory.lodyMemory.title', 'Lody Memory')}
              </h2>
              <Badge>{t('settings.memory.lodyMemory.builtIn', 'Built-in')}</Badge>
            </div>
            <p {...stylex.props(styles.subtitle)}>
              {t(
                'settings.memory.lodyMemory.about',
                'Markdown-backed memory repositories managed directly inside Lody for Bots.'
              )}
            </p>
          </div>
        </div>
        {!isNarrow ? (
          <div {...stylex.props(styles.headerActions)}>
            <Button
              type="button"
              variant="ghost"
              size="small"
              icon
              aria-label={t('common.close')}
              onClick={onClose}
            >
              <X {...stylex.props(styles.glyphFill)} />
            </Button>
          </div>
        ) : null}
      </header>
      <div {...stylex.props(styles.body, isNarrow && styles.bodyNarrow)}>
        <div {...stylex.props(styles.statusBox)}>
          {disabled ? (
            <>
              <span {...stylex.props(catalog.meta)}>
                {unsupported
                  ? t(
                      'settings.memory.lodyMemory.unsupported',
                      'Update this machine’s Lody agent to create or browse Lody Memory repositories.'
                    )
                  : t('settings.memory.offline')}
              </span>
              <MachineSettingsLink machineId={machineId} />
            </>
          ) : null}
          <Button
            type="button"
            size="small"
            variant="primary"
            disabled={disabled}
            onClick={() => {
              onClose();
              onCreate();
            }}
          >
            <Plus {...stylex.props(catalog.icon)} />
            {t('settings.memory.lodyMemory.createRepository', 'Create repository')}
          </Button>
        </div>
      </div>
    </section>
  );
}

function MemoryProviderPane({
  machineId,
  controller,
  entries,
  agentConfigs,
  entry,
  isNarrow,
  canGoBack,
  onBack,
  onClose,
  onRefresh,
  onBusyChange,
  failedDraft,
  onSaveRole,
  save,
}: {
  machineId: MachineId;
  controller: MemoryProviderController;
  entries: readonly MemoryAssociation[];
  agentConfigs: readonly MemoryAgentConfigSummary[];
  entry?: MemoryAssociation;
  isNarrow: boolean;
  canGoBack: boolean;
  onBack: () => void;
  onClose: () => void;
  onRefresh: () => void;
  onBusyChange: (busy: boolean) => void;
  failedDraft?: RoleMemoryDraft;
  /** Closes the dialog and saves a Role memory in the background. */
  onSaveRole: SaveRoleMemory;
  save: (entry: MemoryAssociation, edit: boolean) => Promise<void>;
}) {
  const { t } = useTranslation();
  const { provider, stage, state } = controller;
  const uninstall = useMemoryUninstall({
    name: provider.name,
    providerKey: provider.id,
    state,
    onUninstalled: controller.clearInstalled,
  });
  const busy = uninstall.busy;
  useEffect(() => {
    onBusyChange(busy);
    return () => onBusyChange(false);
  }, [busy, onBusyChange]);

  const scopeBadge = <Badge>{t(`settings.memory.scope.${provider.scope}`)}</Badge>;

  const canRefresh =
    stage.kind !== 'local_only' &&
    stage.kind !== 'outdated' &&
    stage.kind !== 'offline' &&
    stage.kind !== 'unsupported';

  return (
    <section {...stylex.props(styles.pane, isNarrow && styles.paneNarrow)}>
      <header {...stylex.props(styles.header, isNarrow && styles.headerNarrow)}>
        <div {...stylex.props(styles.headerMain)}>
          {isNarrow ? (
            <Button
              type="button"
              variant="ghost"
              size="medium"
              icon
              disabled={busy}
              onClick={() => (canGoBack ? onBack() : onClose())}
              aria-label={canGoBack ? t('settings.memory.dialog.back') : t('common.close')}
            >
              <ArrowLeft {...stylex.props(styles.glyphFill)} />
            </Button>
          ) : null}
          <span {...stylex.props(styles.headerGlyph)} aria-hidden="true">
            <MemoryProviderLogo providerId={provider.id} brandColor decorative />
          </span>
          <div {...stylex.props(styles.headerText)}>
            <div {...stylex.props(styles.titleRow)}>
              <h2 {...stylex.props(styles.title)}>
                {entry ? t('settings.memory.edit') : provider.name}
              </h2>
              {scopeBadge}
            </div>
            <p {...stylex.props(styles.subtitle)}>
              {entry
                ? t('settings.memory.editHint')
                : t(`settings.memory.about.${provider.id}`, { defaultValue: '' })}
            </p>
          </div>
        </div>
        <div {...stylex.props(styles.headerActions)}>
          {canRefresh ? (
            <Button
              type="button"
              variant="ghost"
              size="small"
              icon
              disabled={busy}
              aria-label={t('settings.memory.refresh')}
              onClick={onRefresh}
            >
              <RefreshCw size={14} />
            </Button>
          ) : null}
          {!isNarrow ? (
            <Button
              type="button"
              variant="ghost"
              size="small"
              icon
              disabled={busy}
              aria-label={t('common.close')}
              onClick={onClose}
            >
              <X {...stylex.props(styles.glyphFill)} />
            </Button>
          ) : null}
        </div>
      </header>

      <div {...stylex.props(styles.body, isNarrow && styles.bodyNarrow)}>
        {stage.kind === 'loading' ? (
          <div {...stylex.props(styles.loadingRow)}>
            <Spinner size="small" label={null} />
            <span {...stylex.props(catalog.meta)}>{t('settings.memory.everme.checking')}</span>
          </div>
        ) : stage.kind === 'local_only' || stage.kind === 'outdated' ? (
          <div {...stylex.props(styles.statusBox)}>
            <span {...stylex.props(catalog.meta)}>
              {stage.kind === 'local_only'
                ? provider.signsIn
                  ? t('settings.memory.everme.otherMachine', { provider: provider.name })
                  : t('settings.memory.remoteLocalOnlyHint', { providers: provider.name })
                : t('settings.memory.everme.updateLody', { provider: provider.name })}
            </span>
            <MachineSettingsLink machineId={machineId} />
          </div>
        ) : stage.kind === 'offline' || stage.kind === 'unsupported' ? (
          <div {...stylex.props(styles.statusBox)}>
            <span {...stylex.props(catalog.meta)}>
              {t(
                stage.kind === 'offline' ? 'settings.memory.offline' : 'settings.memory.unsupported'
              )}
            </span>
            <MachineSettingsLink machineId={machineId} />
          </div>
        ) : stage.kind === 'install' ? (
          <div {...stylex.props(styles.scroll)}>
            <MemoryInstallCard
              embedded
              name={provider.name}
              providerKey={provider.id}
              installUrl={provider.installUrl}
              reason={stage.reason}
              onInstalled={controller.markInstalled}
              state={state}
            />
            {uninstall.message}
          </div>
        ) : stage.kind === 'sign_in' ? (
          <div {...stylex.props(styles.scroll)}>
            <MemorySignInCard
              embedded
              name={provider.name}
              providerKey={provider.id}
              autoStart={controller.justInstalled}
              onPendingChange={controller.setSignInPending}
              state={state}
              secondaryAction={
                controller.uninstallable ? uninstall.action(controller.signInPending) : undefined
              }
            />
            {uninstall.message}
          </div>
        ) : provider.scope === 'role' ? (
          <RoleMemoryConfigForm
            machineId={machineId}
            controller={controller}
            entries={entries}
            entry={entry}
            failedDraft={failedDraft}
            onSave={onSaveRole}
            onClose={onClose}
            save={save}
          />
        ) : stage.kind === 'ready' || controller.agents.length > 0 ? (
          <>
            <div {...stylex.props(styles.scroll)}>
              <MemoryAgentConnectList
                embedded
                name={provider.name}
                providerKey={provider.id}
                machineId={machineId}
                configs={agentConfigs}
                agents={controller.agents}
                state={state}
                disabled={stage.kind !== 'ready' || uninstall.busy}
                notice={
                  stage.kind !== 'ready' || uninstall.message ? (
                    <>
                      {stage.kind !== 'ready' ? (
                        <span {...stylex.props(catalog.meta)}>
                          {t(
                            [
                              `settings.memory.status.${provider.id}.${stage.kind}`,
                              `settings.memory.status.${stage.kind}`,
                            ],
                            { provider: provider.name }
                          )}
                        </span>
                      ) : null}
                      {uninstall.message}
                    </>
                  ) : null
                }
                secondaryAction={controller.uninstallable ? uninstall.action(false) : undefined}
              />
            </div>
            <Dialog.Footer>
              <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>
                {t('common.done')}
              </Button>
            </Dialog.Footer>
          </>
        ) : (
          <div {...stylex.props(styles.statusBox)}>
            <span {...stylex.props(catalog.meta)}>
              {t(
                [
                  `settings.memory.status.${provider.id}.${stage.kind}`,
                  `settings.memory.status.${stage.kind}`,
                ],
                { provider: provider.name }
              )}
            </span>
            <Button type="button" size="small" variant="secondary" onClick={onRefresh}>
              <RefreshCw size={14} {...stylex.props(catalog.icon)} />
              {t('settings.memory.refresh')}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}

/** `current` is read after a failure, so the form reopens without what already succeeded. */
export type SaveRoleMemory = (
  providerId: string,
  name: string,
  run: () => Promise<void>,
  current: () => RoleMemoryDraft
) => void;

/** A Role memory form as typed, and what an attempt to save it already finished. */
export type RoleMemoryDraft = {
  readonly tab: string;
  readonly values: Record<string, string>;
  readonly idEdited: boolean;
  readonly selected: readonly string[];
  readonly created?: MemoryIdentity;
};

function RoleMemoryConfigForm({
  failedDraft,
  machineId,
  controller,
  entries,
  entry,
  onClose,
  onSave,
  save,
}: {
  failedDraft?: RoleMemoryDraft;
  /** Closes the dialog and runs the save in the background. */
  onSave: SaveRoleMemory;
  machineId: MachineId;
  controller: MemoryProviderController;
  entries: readonly MemoryAssociation[];
  entry?: MemoryAssociation;
  onClose: () => void;
  save: (entry: MemoryAssociation, edit: boolean) => Promise<void>;
}) {
  const { t } = useTranslation();
  const { provider, stage, state } = controller;
  const [tab, setTab] = useState(failedDraft?.tab ?? 'create');
  const identity = entry
    ? state.result?.memories.find((memory) => memory.id === entry.memoryId)
    : undefined;
  const hydrated = useRef(failedDraft !== undefined);
  const [values, setValues] = useState<Record<string, string>>(
    failedDraft?.values ?? {
      id: entry?.memoryId ?? '',
      role: identity?.role ?? '',
      name: identity?.name ?? entry?.name ?? '',
      description: identity?.description ?? entry?.description ?? '',
    }
  );
  useEffect(() => {
    if (identity && !hydrated.current) {
      hydrated.current = true;
      setValues({
        id: identity.id,
        name: identity.name,
        description: identity.description ?? '',
        role: identity.role ?? '',
      });
    }
  }, [identity]);
  const [selected, setSelected] = useState<string[]>([...(failedDraft?.selected ?? [])]);
  const [idEdited, setIdEdited] = useState(failedDraft?.idEdited ?? false);
  const created = failedDraft?.created;
  const [error, setError] = useState(failedDraft !== undefined);

  const busy = state.busy;
  const available = stage.kind === 'ready';
  const candidates =
    state.result?.memories.filter(
      (memory) => !entries.some((saved) => saved.memoryId === memory.id)
    ) ?? [];

  const submit = () => {
    if (busy || !available) return;
    const saveIdentity = (memory: MemoryIdentity) =>
      save(
        {
          machineId,
          providerId: provider.id,
          memoryId: memory.id,
          name: memory.name,
          description: memory.description,
        },
        Boolean(entry)
      );
    if (!entry && tab === 'link') {
      let pending = candidates.filter((memory) => selected.includes(memory.id));
      if (!pending.length) return;
      onSave(
        provider.id,
        pending.map((memory) => memory.name).join(', '),
        async () => {
          for (const memory of pending) {
            await saveIdentity(memory);
            pending = pending.filter((item) => item.id !== memory.id);
          }
        },
        () => ({ tab, values, idEdited, selected: pending.map((memory) => memory.id) })
      );
      return;
    }
    const parsed = MemoryCreateInputSchema.safeParse(
      entry ? { ...values, id: entry.memoryId } : values
    );
    if (!parsed.success) {
      setError(true);
      return;
    }
    const input = parsed.data;
    // The provider keeps what it created, so another attempt only links it.
    let identityCreated = created;
    onSave(
      provider.id,
      input.name,
      async () => {
        let savedIdentity = identityCreated;
        if (!savedIdentity) {
          const result = await (entry ? state.update(input) : state.create(input));
          savedIdentity =
            result?.status === 'ready'
              ? result.memories.find((memory) => memory.id === input.id)
              : undefined;
          if (!savedIdentity) throw new Error(t('settings.memory.saveError'));
          if (!entry) identityCreated = savedIdentity;
        }
        await saveIdentity(savedIdentity);
      },
      () => ({
        tab,
        values,
        idEdited,
        selected,
        ...(identityCreated ? { created: identityCreated } : {}),
      })
    );
  };

  return (
    <>
      {!entry ? (
        <Tabs.Root
          value={tab}
          onValueChange={(value) => {
            setTab(String(value));
            setError(false);
          }}
        >
          <Tabs.List>
            <Tabs.Tab value="create" disabled={busy}>
              {t('settings.memory.createTab')}
            </Tabs.Tab>
            <Tabs.Tab value="link" disabled={busy}>
              {t('settings.memory.linkTab')}
            </Tabs.Tab>
          </Tabs.List>
        </Tabs.Root>
      ) : null}
      <form
        {...stylex.props(styles.form)}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div {...stylex.props(styles.scroll)}>
          {!available ? (
            <span {...stylex.props(catalog.meta)}>
              {t(
                [
                  `settings.memory.status.${provider.id}.${stage.kind}`,
                  `settings.memory.status.${stage.kind}`,
                ],
                { provider: provider.name }
              )}
            </span>
          ) : null}
          {entry || (available && tab === 'create') ? (
            <div {...stylex.props(styles.fields)}>
              {provider.createFields.map((key) => (
                <div
                  key={key}
                  {...stylex.props(key !== 'name' && key !== 'id' && styles.fullField)}
                >
                  <Field
                    label={t(
                      key === 'name' ? 'settings.memory.name' : `settings.memory.fields.${key}`
                    )}
                  >
                    {key === 'description' ? (
                      <Textarea
                        aria-label={t(`settings.memory.fields.${key}`)}
                        value={values[key] ?? ''}
                        disabled={Boolean(created) || (Boolean(entry) && !identity)}
                        onChange={(event) => setValues({ ...values, [key]: event.target.value })}
                      />
                    ) : (
                      <Input
                        aria-label={t(
                          key === 'name' ? 'settings.memory.name' : `settings.memory.fields.${key}`
                        )}
                        required={key === 'id' || key === 'name'}
                        readOnly={Boolean(entry) && key === 'id'}
                        value={values[key] ?? ''}
                        disabled={Boolean(created) || (Boolean(entry) && !identity)}
                        onChange={(event) => {
                          const value = event.target.value;
                          if (key === 'id') setIdEdited(value !== '');
                          setValues((previous) => ({
                            ...previous,
                            [key]: value,
                            ...(key === 'name' && !idEdited && !entry
                              ? { id: value.toLowerCase() }
                              : {}),
                          }));
                        }}
                      />
                    )}
                  </Field>
                </div>
              ))}
            </div>
          ) : null}
          {!entry && available && tab === 'link' ? (
            <MemoryIdentityList
              memories={state.result?.memories ?? []}
              linkedIds={entries.map((saved) => saved.memoryId)}
              selected={selected}
              onSelect={setSelected}
              disabled={busy}
            />
          ) : null}
          {error ? (
            <FormMessage tone="error">
              {t(created ? 'settings.memory.createdSaveError' : 'settings.memory.saveError')}
            </FormMessage>
          ) : null}
        </div>
        <Dialog.Footer>
          <Button type="button" variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            type="submit"
            disabled={
              busy ||
              (Boolean(entry) && (!available || !identity)) ||
              (!entry &&
                (!available ||
                  (tab === 'link' && !candidates.some((memory) => selected.includes(memory.id)))))
            }
          >
            {t(
              entry
                ? 'common.save'
                : tab === 'create' && !created
                  ? 'settings.memory.createAndLink'
                  : 'settings.memory.import'
            )}
          </Button>
        </Dialog.Footer>
      </form>
    </>
  );
}
