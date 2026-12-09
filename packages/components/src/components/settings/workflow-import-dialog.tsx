import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Checkbox } from '@lody/ui/checkbox';
import { Input } from '@lody/ui/input';
import { Spinner } from '@lody/ui/spinner';
import { Switch } from '@lody/ui/switch';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { getAllAgentConfigAtom } from '@/atoms/agents';
import {
  machineSupportsSchedulesProtocol,
  type AgentConfigMeta,
  type MachineId,
  type MachineViewMeta,
} from '@lody/shared';
import { useWorkspaceSecurityContext } from '@/hooks/use-machine-access';
import { resolveMachineAccess } from '@/lib/machine-access';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import type { Recipe } from '@/lib/workflow-sharing/portable';
import type {
  InstallPlan,
  PlanRow,
  ResolvedRow,
  WorkflowSharing,
} from '@/lib/workflow-sharing/workspace';
import {
  SLUG_PATTERN,
  resolveRow,
  type Receipt,
  type RowDecision,
} from '@/lib/workflow-sharing/model';
import { Dialog } from '@/ui/dialog';
import { settingsType as type } from './type.stylex';

const styles = stylex.create({
  body: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    paddingBlock: space[1],
    maxHeight: '56vh',
    overflowY: 'auto',
  },
  lead: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: type.leading,
    color: colors.secondaryLabel,
  },
  title: {
    margin: 0,
    fontSize: text.bodySize,
    fontWeight: type.headingWeight,
    lineHeight: type.leading,
    color: colors.label,
  },
  list: {
    margin: 0,
    padding: 0,
    listStyle: 'none',
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[1.5],
  },
  chip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    paddingBlock: '2px',
    paddingInline: space[1.5],
    borderRadius: radius.mini,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
    boxShadow: shadow.inset,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.label,
  },
  chipKind: { color: colors.secondaryLabel },
  field: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space[2] },
  fieldLabel: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: type.leading,
    color: colors.secondaryLabel,
    minWidth: '96px',
  },
  choices: { display: 'flex', flexWrap: 'wrap', gap: space[1.5] },
  rows: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    margin: 0,
    padding: 0,
    listStyle: 'none',
  },
  row: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    paddingBlock: space[2],
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.separator,
  },
  rowLine: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: space[3],
  },
  rowName: { fontSize: text.bodySize, color: colors.label, fontWeight: 500 },
  rowDetail: {
    fontSize: text.footnoteSize,
    lineHeight: type.leading,
    color: colors.secondaryLabel,
  },
  rowActions: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space[1.5] },
  inside: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: text.footnoteSize,
    color: colors.label,
  },
  slugField: { width: '180px' },
  alert: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: type.leading,
    color: colors.destructive,
  },
});

type DialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  service: WorkflowSharing | null;
  recipe: Recipe | null;
  /** The installation whose Update button opened the folder picker. */
  targetReceiptId?: string | null;
  onApplied: () => void;
};

/** Reads the workspace's Agents and machines, then hands them to the view. */
export function WorkflowImportDialog(props: DialogProps) {
  const configs = useAtomValue(getAllAgentConfigAtom);
  const { machines, accessByMachineId } = useVisibleMachineMetas();
  const userId = useWorkspaceLocalAccountId();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const security = useWorkspaceSecurityContext(runtime?.workspaceId);
  const canManageMachine = useCallback(
    (machineId: MachineId) =>
      resolveMachineAccess({
        machineId,
        machineOwnerUserId: machines.get(machineId)?.ownerUserId,
        currentUserId: userId,
        security,
        shareEvidence: { kind: 'visibility_row', access: accessByMachineId.get(machineId) },
      }).canManageResources,
    [machines, accessByMachineId, userId, security]
  );
  return (
    <WorkflowImportDialogView
      {...props}
      configs={configs}
      machines={machines}
      userId={userId}
      canManageMachine={canManageMachine}
    />
  );
}

export function WorkflowImportDialogView({
  open,
  onOpenChange,
  service,
  recipe,
  targetReceiptId = null,
  onApplied,
  configs,
  machines,
  userId,
  canManageMachine,
}: DialogProps & {
  configs: readonly AgentConfigMeta[];
  machines: ReadonlyMap<MachineId, MachineViewMeta>;
  userId: string | null;
  /** A workflow may only be installed on a machine whose resources this person manages. */
  canManageMachine: (machineId: MachineId) => boolean;
}) {
  const { t } = useTranslation();
  const [step, setStep] = useState(1);
  const [configId, setConfigId] = useState<string | null>(null);
  const [useRecommendations, setUseRecommendations] = useState(false);
  const [targetId, setTargetId] = useState<string | null>(null);
  const [plan, setPlan] = useState<InstallPlan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [decisions, setDecisions] = useState<Record<string, RowDecision>>({});
  const [slugDrafts, setSlugDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const openedFor = useRef<string | null>(null);

  const kindName = (kind: PlanRow['kind']) =>
    kind === 'role'
      ? t('workflow.kindRole', 'Role')
      : kind === 'prompt'
        ? t('workflow.kindPrompt', 'Prompt')
        : t('workflow.kindSchedule', 'Schedule');

  const ownedConfigs = useMemo(
    () => configs.filter((entry) => canManageMachine(entry.machineId as MachineId)),
    [configs, canManageMachine]
  );
  const matched = useMemo(
    () => (service && recipe ? service.matching(recipe) : { installed: [], candidates: [] }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [service, recipe, open]
  );
  const target = useMemo<Receipt | undefined>(
    () => (service && targetId ? service.list().find((entry) => entry.id === targetId) : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [service, targetId, open]
  );

  useEffect(() => {
    if (!open || !recipe) {
      openedFor.current = null;
      return;
    }
    const key = `${recipe.originKey}:${recipe.revision}`;
    if (openedFor.current === key) return;
    openedFor.current = key;
    setStep(1);
    setError('');
    setDecisions({});
    setSlugDrafts({});
    setPlan(null);
    setUseRecommendations(false);
    setConfigId(ownedConfigs[0]?.id ?? null);
    const installed = service?.matching(recipe).installed ?? [];
    setTargetId(targetReceiptId ?? (installed.length === 1 ? installed[0]!.id : null));
  }, [open, recipe, service, ownedConfigs, targetReceiptId]);

  const machineId =
    (target?.machineId as MachineId | undefined) ??
    (ownedConfigs.find((entry) => entry.id === configId)?.machineId as MachineId | undefined);
  const agentConfigId = target?.agentConfigId ?? configId ?? undefined;
  const machine = machineId ? machines.get(machineId) : undefined;
  const agent = configs.find((entry) => entry.id === agentConfigId);
  const timeZone =
    target?.settings.timeZone ??
    machine?.timeZone ??
    Intl.DateTimeFormat().resolvedOptions().timeZone;
  const bindingKey =
    machineId && agentConfigId
      ? `${machineId}|${agentConfigId}|${timeZone}|${useRecommendations}`
      : '';

  useEffect(() => {
    if (!open || !service || !recipe || !machineId || !agentConfigId) {
      setPlan(null);
      return;
    }
    let cancelled = false;
    setPlanning(true);
    setError('');
    service
      .preview(
        recipe,
        { machineId, agentConfigId, timeZone, applyRecommendations: useRecommendations },
        targetId ? { receiptId: targetId } : {}
      )
      .then((next) => {
        if (!cancelled) setPlan(next);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!cancelled) setPlanning(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, service, recipe, bindingKey, targetId]);

  const needsScheduleSupport = Boolean(
    recipe?.resources.some((resource) => resource.definition.kind === 'schedule')
  );
  const scheduleUnsupported =
    needsScheduleSupport && machine !== undefined && !machineSupportsSchedulesProtocol(machine);
  const agentsOnMachine = useMemo(
    () =>
      configs
        .filter((entry) => entry.machineId === machineId)
        .sort((left, right) => left.name.localeCompare(right.name)),
    [configs, machineId]
  );

  const chosen = useMemo<ResolvedRow[]>(
    () =>
      (plan?.rows ?? []).map((row) => resolveRow(row, decisions[row.path], slugDrafts[row.path])),
    [plan, decisions, slugDrafts]
  );

  const writing = chosen.filter((entry) => entry.writes || entry.adopt || entry.removes).length;
  const upToDate = plan?.mode === 'current';
  const needsReview = Boolean(
    plan && (plan.mode !== 'install' || plan.rows.some((row) => row.action !== 'add'))
  );
  const updating = Boolean(targetId) || plan?.mode === 'update';
  const recommendations = useMemo(
    () =>
      (recipe?.resources ?? []).flatMap((resource) => {
        const recommended =
          'recommended' in resource.definition ? resource.definition.recommended : undefined;
        if (!recommended) return [];
        const runConfig = recommended.runConfig;
        const detail = [
          runConfig?.modelId
            ? t('workflow.model', 'model {{name}}', { name: runConfig.modelId })
            : '',
          runConfig?.modeId ? t('workflow.mode', 'mode {{name}}', { name: runConfig.modeId }) : '',
          ...Object.entries(runConfig?.configOptionValues ?? {}).map(
            ([key, value]) => `${key} ${value}`
          ),
        ]
          .filter(Boolean)
          .join(' · ');
        return [{ name: resource.definition.name, agent: recommended.agent, detail }];
      }),
    [recipe, t]
  );

  async function submit() {
    if (!service || !recipe || !machineId || !agentConfigId) return;
    setBusy(true);
    setError('');
    try {
      const overrides: Record<string, RowDecision> = { ...decisions };
      for (const [path, value] of Object.entries(slugDrafts)) {
        const slug = value.trim();
        if (slug) overrides[path] = { ...overrides[path], slug };
      }
      await service.apply(
        recipe,
        { machineId, agentConfigId, timeZone, applyRecommendations: useRecommendations },
        { receiptId: targetId ?? undefined, decisions: overrides }
      );
      onApplied();
      onOpenChange(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  const decide = (path: string, patch: RowDecision) =>
    setDecisions((current) => ({ ...current, [path]: { ...current[path], ...patch } }));

  function detailFor(row: PlanRow) {
    switch (row.action) {
      case 'add':
        return t('workflow.row.add', 'Will install');
      case 'restore':
        return t('workflow.row.restore', 'Missing here; will reinstall');
      case 'adopt':
        return t('workflow.row.adopt', 'Already here with the same content');
      case 'update':
        return t('workflow.row.update', 'Changed in this folder');
      case 'keep':
        return t('workflow.row.keep', 'You edited this, so it stays as it is');
      case 'conflict':
        return t('workflow.row.conflict', 'You edited this and it changed in this folder');
      case 'unchanged':
        return t('workflow.row.unchanged', 'No change');
      case 'upstream-removed':
        return t('workflow.row.upstreamRemoved', 'This folder no longer includes it');
      case 'slug-taken':
        return t('workflow.row.slugTaken', 'Another Prompt already uses this shortcut name');
      default:
        return t('workflow.row.nameTaken', 'A {{kind}} with this name already exists', {
          kind: kindName(row.kind),
        });
    }
  }

  function controlsFor(row: PlanRow) {
    if (row.action === 'add' || row.action === 'restore' || row.action === 'adopt')
      return (
        <Checkbox
          checked={decisions[row.path]?.install !== false}
          onCheckedChange={(checked) => decide(row.path, { install: checked })}
          aria-label={row.name}
        />
      );
    if (row.action === 'conflict')
      return (
        <div {...stylex.props(styles.rowActions)}>
          <Button
            size="small"
            variant={decisions[row.path]?.takeUpstream ? 'ghost' : 'secondary'}
            onClick={() => decide(row.path, { takeUpstream: false })}
          >
            {t('workflow.keepMine', 'Keep mine')}
          </Button>
          <Button
            size="small"
            variant={decisions[row.path]?.takeUpstream ? 'secondary' : 'ghost'}
            onClick={() => decide(row.path, { takeUpstream: true })}
          >
            {t('workflow.useNew', 'Use the new version')}
          </Button>
        </div>
      );
    if (row.action === 'slug-taken') {
      const draft = slugDrafts[row.path]?.trim() ?? '';
      return (
        <div {...stylex.props(styles.rowActions)}>
          <div {...stylex.props(styles.slugField)}>
            <Input
              aria-label={t('workflow.newSlug', 'Install under a different shortcut name')}
              placeholder={t('workflow.newSlugPlaceholder', 'new-name')}
              value={slugDrafts[row.path] ?? ''}
              onChange={(event) =>
                setSlugDrafts((current) => ({ ...current, [row.path]: event.target.value }))
              }
            />
          </div>
          <span {...stylex.props(styles.rowDetail)}>
            {draft && !SLUG_PATTERN.test(draft)
              ? t('workflow.slugInvalid', 'Use lowercase letters, digits and hyphens')
              : t('workflow.skipHint', 'Leave it empty to skip this one')}
          </span>
        </div>
      );
    }
    if (row.action === 'name-taken') {
      const choice = decisions[row.path];
      return (
        <div {...stylex.props(styles.rowActions)}>
          <Button
            size="small"
            variant={!choice?.takeUpstream && !choice?.createNew ? 'secondary' : 'ghost'}
            onClick={() => decide(row.path, { takeUpstream: false, createNew: false })}
          >
            {t('workflow.keepExisting', 'Keep the existing one')}
          </Button>
          <Button
            size="small"
            variant={choice?.takeUpstream ? 'secondary' : 'ghost'}
            onClick={() => decide(row.path, { takeUpstream: true, createNew: false })}
          >
            {t('workflow.replaceExisting', 'Replace it with this one')}
          </Button>
          <Button
            size="small"
            variant={choice?.createNew ? 'secondary' : 'ghost'}
            onClick={() => decide(row.path, { takeUpstream: false, createNew: true })}
          >
            {t('workflow.addAnother', 'Add another anyway')}
          </Button>
        </div>
      );
    }
    if (row.action === 'upstream-removed')
      return (
        <label {...stylex.props(styles.inside)}>
          <Checkbox
            checked={Boolean(decisions[row.path]?.remove)}
            onCheckedChange={(checked) => decide(row.path, { remove: checked })}
          />
          {t('workflow.removeMissing', 'Also delete it here')}
        </label>
      );
    return null;
  }

  const finishesHere = step === 2 && !needsReview;
  const label = upToDate
    ? t('workflow.upToDate', 'Everything here is already installed')
    : step < 3 && !finishesHere
      ? t('workflow.continue', 'Continue')
      : updating
        ? t('workflow.applyAction', 'Apply {{count}} updates', { count: writing })
        : t('workflow.installAction', 'Install {{count}} items', { count: writing });
  const disabled = planning || busy || upToDate || (!(step < 3 && !finishesHere) && writing === 0);

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <Dialog.Content data-testid="workflow-import-dialog">
        <Dialog.Header>
          <Dialog.Title>
            {target
              ? t('workflow.updateTitle', 'Update {{title}}', { title: target.title })
              : t('workflow.importTitle', 'Import a workflow')}
          </Dialog.Title>
          <Dialog.Description>
            {t(
              'workflow.dialogHelp',
              'A recipe folder adds its Roles, Prompt Shortcuts and Schedules to one of your Agents. Existing resources are only replaced when you say so.'
            )}
          </Dialog.Description>
        </Dialog.Header>
        <div {...stylex.props(styles.body)}>
          <p {...stylex.props(styles.title)}>{recipe?.title}</p>
          {recipe?.authors.length ? (
            <p {...stylex.props(styles.lead)}>
              {t('workflow.byAuthors', 'by {{authors}}', { authors: recipe.authors.join(', ') })}
            </p>
          ) : null}
          <ul {...stylex.props(styles.list)}>
            {(recipe?.resources ?? []).map((resource) => (
              <li key={resource.path} {...stylex.props(styles.chip)}>
                {resource.definition.name}
                <span {...stylex.props(styles.chipKind)}>{kindName(resource.definition.kind)}</span>
              </li>
            ))}
          </ul>

          {step === 1 && matched.installed.length > 0 ? (
            <>
              <p {...stylex.props(styles.lead)}>
                {t('workflow.alreadyInstalled', 'This workflow is already installed here:')}
              </p>
              <div {...stylex.props(styles.choices)}>
                {matched.installed.map((receipt) => (
                  <Button
                    key={receipt.id}
                    size="small"
                    variant={targetId === receipt.id ? 'primary' : 'secondary'}
                    onClick={() => setTargetId(receipt.id)}
                  >
                    {machines.get(receipt.machineId as MachineId)?.name ?? receipt.machineId}
                    {' · '}
                    {configs.find((entry) => entry.id === receipt.agentConfigId)?.name ??
                      receipt.agentConfigId}
                  </Button>
                ))}
                <Button
                  size="small"
                  variant={targetId === null ? 'primary' : 'ghost'}
                  onClick={() => setTargetId(null)}
                >
                  {t('workflow.installCopy', 'Install another copy')}
                </Button>
              </div>
            </>
          ) : null}

          {step === 1 && matched.installed.length === 0 && matched.candidates.length > 0 ? (
            <>
              <p {...stylex.props(styles.lead)}>
                {t(
                  'workflow.maybeUpdate',
                  'This folder looks like a workflow you already installed. Is it a new version of it?'
                )}
              </p>
              <div {...stylex.props(styles.choices)}>
                {matched.candidates.map((receipt) => (
                  <Button
                    key={receipt.id}
                    size="small"
                    variant={targetId === receipt.id ? 'primary' : 'secondary'}
                    onClick={() => setTargetId(receipt.id)}
                  >
                    {t('workflow.updateThisOne', 'Update {{title}}', { title: receipt.title })}
                  </Button>
                ))}
                <Button
                  size="small"
                  variant={targetId === null ? 'primary' : 'ghost'}
                  onClick={() => setTargetId(null)}
                >
                  {t('workflow.installAsNew', 'Install as a new workflow')}
                </Button>
              </div>
            </>
          ) : null}

          {step >= 2 ? (
            <>
              <div {...stylex.props(styles.field)}>
                <p {...stylex.props(styles.fieldLabel)}>{t('workflow.machine', 'Machine')}</p>
                {target ? (
                  <p {...stylex.props(styles.rowName)}>{machine?.name ?? target.machineId}</p>
                ) : (
                  <div {...stylex.props(styles.choices)}>
                    {[...machines.values()]
                      .filter((entry) => canManageMachine(entry.id))
                      .filter((entry) => configs.some((config) => config.machineId === entry.id))
                      .map((entry) => (
                        <Button
                          key={entry.id}
                          size="small"
                          variant={machineId === entry.id ? 'primary' : 'secondary'}
                          onClick={() => {
                            const first = ownedConfigs.find(
                              (config) => config.machineId === entry.id
                            );
                            setConfigId(first?.id ?? null);
                          }}
                        >
                          {entry.name}
                        </Button>
                      ))}
                  </div>
                )}
              </div>
              <div {...stylex.props(styles.field)}>
                <p {...stylex.props(styles.fieldLabel)}>{t('workflow.agent', 'Agent')}</p>
                {target ? (
                  <p {...stylex.props(styles.rowName)}>{agent?.name ?? target.agentConfigId}</p>
                ) : (
                  <div {...stylex.props(styles.choices)}>
                    {agentsOnMachine.map((entry) => (
                      <Button
                        key={entry.id}
                        size="small"
                        variant={configId === entry.id ? 'primary' : 'secondary'}
                        onClick={() => setConfigId(entry.id)}
                      >
                        {entry.name}
                      </Button>
                    ))}
                  </div>
                )}
              </div>
              {recommendations.length > 0 ? (
                <>
                  <div {...stylex.props(styles.field)}>
                    <p {...stylex.props(styles.fieldLabel)}>
                      {t('workflow.recommendations', 'Recommended settings')}
                    </p>
                    <Switch
                      checked={useRecommendations}
                      onCheckedChange={setUseRecommendations}
                      aria-label={t('workflow.recommendations', 'Recommended settings')}
                    />
                  </div>
                  {recommendations.map((entry) => (
                    <p key={entry.name} {...stylex.props(styles.rowDetail)}>
                      {entry.name}: {entry.agent}
                      {entry.detail ? ` · ${entry.detail}` : ''}
                    </p>
                  ))}
                </>
              ) : null}
              {!machineId ? (
                <p role="alert" {...stylex.props(styles.alert)}>
                  {t('workflow.noMachine', 'Add an Agent on one of your machines first.')}
                </p>
              ) : null}
              {scheduleUnsupported ? (
                <p role="alert" {...stylex.props(styles.alert)}>
                  {t('workflow.upgrade', 'Update the target machine to import Schedules.')}
                </p>
              ) : null}
            </>
          ) : null}

          {step >= 3 && plan ? (
            <ul {...stylex.props(styles.rows)}>
              {plan.rows.map((row) => (
                <li key={row.path} {...stylex.props(styles.row)}>
                  <div {...stylex.props(styles.rowLine)}>
                    <span {...stylex.props(styles.rowName)}>{row.name}</span>
                    <span {...stylex.props(styles.rowDetail)}>
                      {kindName(row.kind)} · {detailFor(row)}
                    </span>
                  </div>
                  {controlsFor(row)}
                </li>
              ))}
            </ul>
          ) : null}

          {upToDate ? (
            <p {...stylex.props(styles.lead)}>
              {t('workflow.upToDateHelp', 'This folder matches what you already installed.')}
            </p>
          ) : null}
          {planning ? <Spinner size="small" /> : null}
          {error ? (
            <p role="alert" {...stylex.props(styles.alert)}>
              {error}
            </p>
          ) : null}
        </div>
        <Dialog.Footer>
          <Button variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>
            {t('common.cancel', 'Cancel')}
          </Button>
          {step === 3 ? (
            <Button variant="secondary" disabled={busy} onClick={() => setStep(2)}>
              {t('workflow.back', 'Back')}
            </Button>
          ) : null}
          <Button
            variant="primary"
            disabled={disabled}
            onClick={() => {
              if (step < 3 && !finishesHere) setStep(step + 1);
              else void submit();
            }}
          >
            {busy ? <Spinner size="small" /> : null}
            {label}
          </Button>
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog.Root>
  );
}
