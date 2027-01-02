/*
 * Curates which models a custom or local gateway exposes to Sorbet and Lody's
 * model pickers. Keeps the full `/v1/models` discovered pool browsable by
 * vendor and search while letting users switch between all discovered models
 * and an explicit selected subset plus permissive manual model IDs.
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Check, Plus, RefreshCw, Search, X } from 'lucide-react';
import { Input } from '@lody/ui';
import { text } from '@lody/ui/tokens/scales.stylex';

import { Dialog } from '@/ui/dialog';
import { withClassName } from '@/lib/stylex';

import { hx } from './harness.tokens.stylex';
import { ModelVendorMark } from './model-vendor-mark';
import { Button, Segmented, Spinner } from './primitives';
import {
  ROUTING_GROUP_VENDOR_KEY,
  groupModelsByVendor,
  mergeEndpointModelPool,
  parsePermissiveModelIds,
  type EndpointPoolModel,
} from './model-vendor';
import type { CustomProvider, EndpointModel, EndpointModelSelection } from './store';

const styles = stylex.create({
  body: {
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
    minHeight: 0,
  },
  modeRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
    flexWrap: 'wrap',
  },
  modeHint: {
    fontSize: text.captionSize,
    color: hx.muted,
    lineHeight: 1.4,
  },
  toolbar: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
  },
  searchWrap: {
    position: 'relative',
    flex: '1 1 220px',
    minWidth: '160px',
  },
  searchIcon: {
    position: 'absolute',
    insetInlineStart: '9px',
    top: '50%',
    transform: 'translateY(-50%)',
    color: hx.faint,
    pointerEvents: 'none',
    display: 'flex',
    alignItems: 'center',
  },
  searchInput: {
    paddingInlineStart: '28px',
  },
  vendorBar: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    flexWrap: 'wrap',
    maxHeight: '76px',
    overflowY: 'auto',
    paddingBlock: '2px',
  },
  pill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '5px',
    height: '24px',
    padding: '0 9px',
    borderRadius: '999px',
    borderWidth: 0,
    fontSize: text.captionSize,
    fontWeight: 500,
    color: hx.muted,
    backgroundColor: hx.sunken,
    boxShadow: `inset 0 0 0 1px ${hx.line}`,
    cursor: 'pointer',
    transition: 'background-color 120ms ease, color 120ms ease, box-shadow 120ms ease',
    ':hover': {
      color: hx.ink,
      backgroundColor: hx.hover,
    },
  },
  pillActive: {
    color: hx.accent,
    backgroundColor: hx.accentSoft,
    boxShadow: `inset 0 0 0 1px ${hx.accent}`,
    ':hover': {
      color: hx.accent,
      backgroundColor: hx.accentSoft,
    },
  },
  pillCount: {
    fontSize: '11px',
    opacity: 0.72,
    fontVariantNumeric: 'tabular-nums',
  },
  bulkBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
    flexWrap: 'wrap',
    fontSize: text.captionSize,
    color: hx.muted,
  },
  bulkActions: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    flexWrap: 'wrap',
  },
  linkBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    padding: '2px 6px',
    borderWidth: 0,
    borderRadius: '5px',
    backgroundColor: 'transparent',
    fontSize: text.captionSize,
    fontWeight: 500,
    color: hx.muted,
    cursor: 'pointer',
    ':hover': {
      color: hx.ink,
      backgroundColor: hx.hover,
    },
    ':disabled': {
      opacity: 0.45,
      cursor: 'default',
    },
  },
  linkBtnActive: {
    color: hx.accent,
    backgroundColor: hx.accentSoft,
  },
  listFrame: {
    display: 'flex',
    flexDirection: 'column',
    maxHeight: '320px',
    minHeight: '140px',
    overflowY: 'auto',
    borderRadius: '10px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: hx.line,
    backgroundColor: hx.panel,
  },
  groupHeader: {
    position: 'sticky',
    top: 0,
    zIndex: 1,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: '6px 12px',
    fontSize: '11px',
    fontWeight: 600,
    letterSpacing: '0.02em',
    color: hx.muted,
    backgroundColor: hx.sunken,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: hx.line,
  },
  groupHeaderTitle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
  },
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    padding: '7px 12px',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: hx.line,
    cursor: 'pointer',
    userSelect: 'none',
    backgroundColor: 'transparent',
    ':hover': {
      backgroundColor: hx.hover,
    },
  },
  rowLast: {
    borderBottomWidth: 0,
  },
  checkbox: {
    width: '16px',
    height: '16px',
    borderRadius: '4px',
    flexShrink: 0,
    display: 'grid',
    placeItems: 'center',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: hx.line,
    backgroundColor: hx.panel,
    color: 'transparent',
    transition: 'background-color 120ms ease, border-color 120ms ease',
  },
  checkboxChecked: {
    borderColor: hx.accent,
    backgroundColor: hx.accent,
    color: '#ffffff',
  },
  rowText: {
    flex: 1,
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: '1px',
  },
  rowLabel: {
    fontSize: text.subheadlineSize,
    color: hx.ink,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  rowId: {
    fontSize: '11px',
    fontFamily: 'var(--font-mono, ui-monospace, "SF Mono", Menlo, monospace)',
    color: hx.faint,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  manualBadge: {
    fontSize: '11px',
    padding: '1px 6px',
    borderRadius: '4px',
    color: hx.muted,
    backgroundColor: hx.sunken,
    flexShrink: 0,
  },
  removeBtn: {
    display: 'grid',
    placeItems: 'center',
    width: '22px',
    height: '22px',
    borderWidth: 0,
    borderRadius: '5px',
    backgroundColor: 'transparent',
    color: hx.faint,
    cursor: 'pointer',
    flexShrink: 0,
    ':hover': {
      color: hx.err,
      backgroundColor: hx.hover,
    },
  },
  empty: {
    padding: '28px 16px',
    textAlign: 'center',
    fontSize: text.subheadlineSize,
    color: hx.muted,
  },
  manualAddForm: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
  },
  manualAddInput: {
    flex: 1,
    minWidth: 0,
  },
  error: {
    fontSize: text.captionSize,
    color: hx.err,
  },
  footerSummary: {
    marginInlineEnd: 'auto',
    fontSize: text.captionSize,
    color: hx.muted,
  },
});

export interface ManageModelsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  custom: CustomProvider;
  /** Live discovered models fallback when `custom.discoveredModels` is absent. */
  fallbackDiscovered: readonly EndpointModel[];
  refreshing: boolean;
  onRefresh: () => Promise<void>;
  onSave: (next: {
    modelSelection: EndpointModelSelection;
    models: EndpointModel[];
  }) => Promise<void>;
}

export function ManageModelsDialog({
  open,
  onOpenChange,
  custom,
  fallbackDiscovered,
  refreshing,
  onRefresh,
  onSave,
}: ManageModelsDialogProps) {
  const { t } = useTranslation();
  const discoveredSource = useMemo<readonly EndpointModel[]>(() => {
    if (custom.discoveredModels && custom.discoveredModels.length > 0) {
      return custom.discoveredModels;
    }
    return fallbackDiscovered;
  }, [custom.discoveredModels, fallbackDiscovered]);

  const [mode, setMode] = useState<EndpointModelSelection>(custom.modelSelection ?? 'all');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [manualModels, setManualModels] = useState<EndpointModel[]>([]);
  const [search, setSearch] = useState('');
  const [activeVendor, setActiveVendor] = useState<string | null>(null);
  const [onlySelected, setOnlySelected] = useState(false);
  const [manualInput, setManualInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // Re-initialize dialog draft each time it opens.
  useEffect(() => {
    if (!open) return;
    const initialMode: EndpointModelSelection = custom.modelSelection ?? 'all';
    const discoveredIds = new Set(discoveredSource.map((m) => m.id.trim()).filter(Boolean));
    const initialManual = custom.models.filter((m) => {
      const id = m.id.trim();
      return id.length > 0 && !discoveredIds.has(id);
    });
    setMode(initialMode);
    setManualModels(initialManual);
    if (initialMode === 'selected') {
      setSelectedIds(new Set(custom.models.map((m) => m.id.trim()).filter(Boolean)));
    } else {
      const allIds = new Set<string>();
      for (const m of discoveredSource) {
        if (m.id.trim()) allIds.add(m.id.trim());
      }
      for (const m of custom.models) {
        if (m.id.trim()) allIds.add(m.id.trim());
      }
      setSelectedIds(allIds);
    }
    setSearch('');
    setActiveVendor(null);
    setOnlySelected(false);
    setManualInput('');
    setError('');
  }, [open, custom.id]);

  // Keep `all` mode's checked state aligned when the user refreshes discovery while open.
  useEffect(() => {
    if (!open || mode !== 'all') return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const m of discoveredSource) {
        if (m.id.trim()) next.add(m.id.trim());
      }
      for (const m of manualModels) {
        if (m.id.trim()) next.add(m.id.trim());
      }
      return next;
    });
  }, [discoveredSource, manualModels, mode, open]);

  const otherLabel = t('harness.endpoint.vendorOther', 'Other');
  const routingGroupLabel = t('harness.endpoint.vendorRoutingGroup', 'Routing groups');

  const pool = useMemo<EndpointPoolModel[]>(() => {
    const configured = [...custom.models, ...manualModels];
    return mergeEndpointModelPool(discoveredSource, configured, { presetId: custom.presetId });
  }, [custom.models, custom.presetId, discoveredSource, manualModels]);

  const manualOnlyIds = useMemo(
    () => new Set(manualModels.map((m) => m.id.trim()).filter(Boolean)),
    [manualModels]
  );

  const effectiveChecked = (id: string) => (mode === 'all' ? true : selectedIds.has(id));

  const vendorBuckets = useMemo(
    () => groupModelsByVendor(pool, otherLabel, routingGroupLabel),
    [otherLabel, pool, routingGroupLabel]
  );

  const filteredPool = useMemo(() => {
    const q = search.trim().toLowerCase();
    return pool.filter((model) => {
      if (onlySelected && !effectiveChecked(model.id)) return false;
      if (activeVendor !== null) {
        const bucketKey = model.vendor?.trim() || '__other__';
        if (bucketKey !== activeVendor) return false;
      }
      if (!q) return true;
      const vendorLabel =
        model.vendor === ROUTING_GROUP_VENDOR_KEY ? routingGroupLabel : (model.vendor ?? '');
      return (
        model.id.toLowerCase().includes(q) ||
        (model.name?.toLowerCase().includes(q) ?? false) ||
        vendorLabel.toLowerCase().includes(q) ||
        (model.brandVendor?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [activeVendor, mode, onlySelected, pool, routingGroupLabel, search, selectedIds]);

  const filteredGroups = useMemo(
    () => groupModelsByVendor(filteredPool, otherLabel, routingGroupLabel),
    [filteredPool, otherLabel, routingGroupLabel]
  );

  const toggleModel = (id: string) => {
    if (mode === 'all') {
      // Switching directly from 'all' when unchecking a model: keep every other model checked.
      const next = new Set(pool.map((m) => m.id));
      next.delete(id);
      setMode('selected');
      setSelectedIds(next);
      return;
    }
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectFiltered = () => {
    setMode('selected');
    setSelectedIds((prev) => {
      const next = new Set(mode === 'all' ? pool.map((m) => m.id) : prev);
      for (const m of filteredPool) next.add(m.id);
      return next;
    });
  };

  const clearFiltered = () => {
    setMode('selected');
    setSelectedIds((prev) => {
      const next = new Set(mode === 'all' ? pool.map((m) => m.id) : prev);
      for (const m of filteredPool) next.delete(m.id);
      return next;
    });
  };

  const clearAllAndPick = () => {
    setMode('selected');
    setSelectedIds(new Set());
  };

  const addManualModels = () => {
    const parsed = parsePermissiveModelIds(manualInput);
    if (parsed.length === 0) return;
    setManualModels((prev) => {
      const existing = new Set(prev.map((m) => m.id));
      const added = parsed.filter((m) => !existing.has(m.id));
      return added.length > 0 ? [...prev, ...added] : prev;
    });
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const m of parsed) next.add(m.id);
      return next;
    });
    setManualInput('');
  };

  const removeManualModel = (id: string) => {
    setManualModels((prev) => prev.filter((m) => m.id !== id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  };

  const selectedCount = useMemo(() => {
    if (mode === 'all') return pool.length;
    let count = 0;
    for (const m of pool) {
      if (selectedIds.has(m.id)) count += 1;
    }
    return count;
  }, [mode, pool, selectedIds]);

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      const modelsToSave: EndpointModel[] =
        mode === 'selected'
          ? pool
              .filter((m) => selectedIds.has(m.id))
              .map((m) => ({
                id: m.id,
                ...(m.name && m.name !== m.id ? { name: m.name } : {}),
                ...(m.ownedBy ? { ownedBy: m.ownedBy } : {}),
              }))
          : manualModels.map((m) => ({
              id: m.id,
              ...(m.name ? { name: m.name } : {}),
              ...(m.ownedBy ? { ownedBy: m.ownedBy } : {}),
            }));
      await onSave({ modelSelection: mode, models: modelsToSave });
      onOpenChange(false);
    } catch {
      setError(t('harness.endpoint.manageModelsSaveFailed', 'Could not save model selection.'));
    } finally {
      setSaving(false);
    }
  };

  const displayName =
    custom.name.trim() || t('lodyAgentConnections.unnamedEndpoint', 'Unnamed endpoint');

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Content width={620}>
        <Dialog.Header>
          <Dialog.Title>
            {t('harness.endpoint.manageModelsTitle', 'Manage models · {{name}}', {
              name: displayName,
            })}
          </Dialog.Title>
          <Dialog.Description>
            {t(
              'harness.endpoint.manageModelsDesc',
              'Choose which models this endpoint exposes to Lody Agent and model pickers, or add model IDs manually.'
            )}
          </Dialog.Description>
        </Dialog.Header>

        <div {...stylex.props(styles.body)}>
          <div {...stylex.props(styles.modeRow)}>
            <Segmented<EndpointModelSelection>
              label={t('harness.endpoint.modelSelectionMode', 'Model selection mode')}
              size="sm"
              value={mode}
              onChange={(nextMode) => {
                setMode(nextMode);
                if (nextMode === 'selected' && selectedIds.size === 0 && pool.length > 0) {
                  // Keep existing selected set if any; if empty on switch from 'all', start empty so user can pick cleanly.
                  setSelectedIds(new Set());
                }
              }}
              options={[
                {
                  id: 'all',
                  label: t('harness.endpoint.modeAll', 'All discovered ({{count}})', {
                    count: pool.length,
                  }),
                },
                {
                  id: 'selected',
                  label: t('harness.endpoint.modeSelected', 'Selected only ({{count}})', {
                    count: mode === 'selected' ? selectedCount : selectedIds.size,
                  }),
                },
              ]}
            />
            <Button
              size="sm"
              variant="ghost"
              disabled={refreshing}
              onClick={() => void onRefresh()}
            >
              {refreshing ? <Spinner size={12} /> : <RefreshCw size={12} />}{' '}
              {t('harness.endpoint.refreshModels', 'Refresh models')}
            </Button>
          </div>

          <div {...stylex.props(styles.toolbar)}>
            <div {...stylex.props(styles.searchWrap)}>
              <span {...stylex.props(styles.searchIcon)} aria-hidden="true">
                <Search size={13} />
              </span>
              <Input
                size="small"
                xstyle={styles.searchInput}
                value={search}
                onValueChange={setSearch}
                placeholder={t(
                  'harness.endpoint.searchModelsPlaceholder',
                  'Search by model ID, name, or vendor…'
                )}
              />
            </div>
            <button
              type="button"
              {...stylex.props(styles.linkBtn, onlySelected && styles.linkBtnActive)}
              onClick={() => setOnlySelected((v) => !v)}
            >
              {t('harness.endpoint.onlySelected', 'Selected ({{count}})', {
                count: selectedCount,
              })}
            </button>
          </div>

          {vendorBuckets.length > 1 ? (
            <div {...stylex.props(styles.vendorBar)} role="tablist" aria-label="Vendor filter">
              <button
                type="button"
                role="tab"
                aria-selected={activeVendor === null}
                {...stylex.props(styles.pill, activeVendor === null && styles.pillActive)}
                onClick={() => setActiveVendor(null)}
              >
                {t('harness.endpoint.vendorAll', 'All')}
                <span {...stylex.props(styles.pillCount)}>{pool.length}</span>
              </button>
              {vendorBuckets.map((bucket) => (
                <button
                  key={bucket.key}
                  type="button"
                  role="tab"
                  aria-selected={activeVendor === bucket.key}
                  {...stylex.props(styles.pill, activeVendor === bucket.key && styles.pillActive)}
                  onClick={() =>
                    setActiveVendor((current) => (current === bucket.key ? null : bucket.key))
                  }
                >
                  {!bucket.isOther ? (
                    <ModelVendorMark vendor={bucket.key} size={14} hideFallback />
                  ) : null}
                  {bucket.vendor}
                  <span {...stylex.props(styles.pillCount)}>{bucket.models.length}</span>
                </button>
              ))}
            </div>
          ) : null}

          <div {...stylex.props(styles.bulkBar)}>
            <span>
              {t('harness.endpoint.showingModelsCount', 'Showing {{shown}} of {{total}}', {
                shown: filteredPool.length,
                total: pool.length,
              })}
            </span>
            <div {...stylex.props(styles.bulkActions)}>
              <button
                type="button"
                {...stylex.props(styles.linkBtn)}
                disabled={filteredPool.length === 0}
                onClick={selectFiltered}
              >
                {t('harness.endpoint.selectVisible', 'Select shown')}
              </button>
              <button
                type="button"
                {...stylex.props(styles.linkBtn)}
                disabled={filteredPool.length === 0}
                onClick={clearFiltered}
              >
                {t('harness.endpoint.unselectVisible', 'Unselect shown')}
              </button>
              {pool.length > 0 ? (
                <button type="button" {...stylex.props(styles.linkBtn)} onClick={clearAllAndPick}>
                  {t('harness.endpoint.clearAll', 'Clear all')}
                </button>
              ) : null}
            </div>
          </div>

          <div {...withClassName(stylex.props(styles.listFrame), 'scroll-pro scrollbar-pro')}>
            {filteredGroups.length === 0 ? (
              <div {...stylex.props(styles.empty)}>
                {pool.length === 0
                  ? t(
                      'harness.endpoint.manageModelsEmptyPool',
                      'No models discovered yet. Refresh from the endpoint or add model IDs below.'
                    )
                  : t('harness.endpoint.manageModelsNoMatch', 'No models match this filter.')}
              </div>
            ) : (
              filteredGroups.map((group) => (
                <div key={group.key}>
                  {filteredGroups.length > 1 || !group.isOther ? (
                    <div {...stylex.props(styles.groupHeader)}>
                      <span {...stylex.props(styles.groupHeaderTitle)}>
                        {!group.isOther ? (
                          <ModelVendorMark vendor={group.key} size={14} hideFallback />
                        ) : null}
                        {group.vendor}
                      </span>
                      <span>{group.models.length}</span>
                    </div>
                  ) : null}
                  {group.models.map((model, index) => {
                    const checked = effectiveChecked(model.id);
                    const label = model.name?.trim() || model.id;
                    const showIdSub = Boolean(model.name?.trim() && model.name.trim() !== model.id);
                    const isManualOnly = model.source === 'manual' || manualOnlyIds.has(model.id);
                    return (
                      <div
                        key={model.id}
                        role="checkbox"
                        aria-checked={checked}
                        tabIndex={0}
                        {...stylex.props(
                          styles.row,
                          index === group.models.length - 1 && styles.rowLast
                        )}
                        onClick={() => toggleModel(model.id)}
                        onKeyDown={(event) => {
                          if (event.key === ' ' || event.key === 'Enter') {
                            event.preventDefault();
                            toggleModel(model.id);
                          }
                        }}
                      >
                        <span
                          {...stylex.props(styles.checkbox, checked && styles.checkboxChecked)}
                          aria-hidden="true"
                        >
                          {checked ? <Check size={11} strokeWidth={3} /> : null}
                        </span>
                        <ModelVendorMark
                          vendor={model.brandVendor}
                          modelId={model.id}
                          displayName={label}
                          size={20}
                        />
                        <div {...stylex.props(styles.rowText)}>
                          <span {...stylex.props(styles.rowLabel)} title={label}>
                            <bdi dir="auto">{label}</bdi>
                          </span>
                          {showIdSub ? (
                            <span {...stylex.props(styles.rowId)} title={model.id}>
                              <bdi dir="auto">{model.id}</bdi>
                            </span>
                          ) : null}
                        </div>
                        {model.isRoutingGroup && activeVendor !== ROUTING_GROUP_VENDOR_KEY ? (
                          <span {...stylex.props(styles.manualBadge)}>{routingGroupLabel}</span>
                        ) : null}
                        {isManualOnly ? (
                          <>
                            <span {...stylex.props(styles.manualBadge)}>
                              {t('harness.endpoint.manualBadge', 'Manual')}
                            </span>
                            <button
                              type="button"
                              {...stylex.props(styles.removeBtn)}
                              aria-label={t('harness.endpoint.removeModelAria', 'Remove {{id}}', {
                                id: model.id,
                              })}
                              onClick={(event) => {
                                event.stopPropagation();
                                removeManualModel(model.id);
                              }}
                            >
                              <X size={12} />
                            </button>
                          </>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ))
            )}
          </div>

          <form
            {...stylex.props(styles.manualAddForm)}
            onSubmit={(event) => {
              event.preventDefault();
              addManualModels();
            }}
          >
            <div {...stylex.props(styles.manualAddInput)}>
              <Input
                size="small"
                value={manualInput}
                onValueChange={setManualInput}
                placeholder={t(
                  'harness.endpoint.manualAddPlaceholder',
                  'Add model IDs manually (comma or newline separated, e.g. claude-opus-4-6, gpt-5.4)'
                )}
              />
            </div>
            <Button size="sm" variant="secondary" type="submit" disabled={!manualInput.trim()}>
              <Plus size={12} /> {t('harness.endpoint.manualAddButton', 'Add')}
            </Button>
          </form>

          {error ? (
            <span {...stylex.props(styles.error)} role="alert">
              {error}
            </span>
          ) : null}
        </div>

        <Dialog.Footer>
          <span {...stylex.props(styles.footerSummary)}>
            {mode === 'selected'
              ? t(
                  'harness.endpoint.manageModelsSummarySelected',
                  'Exposing {{selected}} of {{total}} models',
                  { selected: selectedCount, total: pool.length }
                )
              : t('harness.endpoint.manageModelsSummaryAll', 'Exposing all {{total}} models', {
                  total: pool.length,
                })}
          </span>
          <Button size="sm" variant="ghost" disabled={saving} onClick={() => onOpenChange(false)}>
            {t('common.cancel', 'Cancel')}
          </Button>
          <Button size="sm" variant="primary" disabled={saving} onClick={() => void handleSave()}>
            {saving ? <Spinner size={12} /> : null} {t('common.save', 'Save')}
          </Button>
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog.Root>
  );
}
