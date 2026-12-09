import { useEffect, useMemo, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Switch } from '@lody/ui/switch';
import { colors, shadow } from '@lody/ui/tokens/colors.stylex';
import { corner, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { getAllAgentConfigAtom } from '@/atoms/agents';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useWorkspaceSecurityContext } from '@/hooks/use-machine-access';
import { resolveMachineAccess } from '@/lib/machine-access';
import { usePromptShortcuts } from '../../providers/prompt-shortcut-provider';
import { machineSupportsSchedulesProtocol, type MachineId } from '@lody/shared';
import { parseRecipe, recipeZip, type Recipe } from '@/lib/workflow-sharing/portable';
import { WorkflowSharing, type Receipt } from '@/lib/workflow-sharing/workspace';
import { AlertDialog } from '@/ui/dialog';
import { Spinner } from '@lody/ui/spinner';
import { CompactRow, CompactSection } from './compact-layout';
import { settingsType as type } from './type.stylex';

const styles = stylex.create({
  /** One workflow entry or the recipe preview, laid out as the card's own block. */
  block: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    paddingInline: space[4],
    paddingBlock: space[3],
    minWidth: 0,
  },
  blockTitle: {
    margin: 0,
    fontSize: text.bodySize,
    lineHeight: type.leading,
    fontWeight: type.headingWeight,
    color: colors.label,
  },
  blockText: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: type.leading,
    color: colors.secondaryLabel,
  },
  resourceList: {
    margin: 0,
    padding: 0,
    listStyle: 'none',
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[1.5],
  },
  resourceChip: {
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
  resourceKind: { color: colors.secondaryLabel },
  choiceRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
  },
  choiceLabel: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: type.leading,
    color: colors.label,
  },
  configChoices: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: space[1.5],
  },
  actions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space[2],
  },
  recommendations: {
    margin: 0,
    padding: space[2],
    maxHeight: '160px',
    overflow: 'auto',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
    boxShadow: shadow.inset,
    fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.label,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
  authorField: { width: '240px', maxWidth: '100%' },
  receiptMeta: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: type.leading,
    color: colors.secondaryLabel,
  },
  alert: {
    margin: 0,
    paddingInline: space[4],
    paddingBlock: space[2],
    fontSize: text.footnoteSize,
    lineHeight: type.leading,
    color: colors.destructive,
  },
});

export function WorkflowSharingSetting() {
  const { t } = useTranslation();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const userId = useWorkspaceLocalAccountId();
  const shortcuts = usePromptShortcuts();
  const configs = useAtomValue(getAllAgentConfigAtom);
  const { machines, accessByMachineId } = useVisibleMachineMetas();
  const security = useWorkspaceSecurityContext(runtime?.workspaceId);
  const currentScope = useRef({ runtime, userId });
  currentScope.current = { runtime, userId };
  useEffect(
    () => () => {
      currentScope.current = { runtime: null, userId: null };
    },
    []
  );
  const service = useMemo(
    () =>
      runtime && userId && shortcuts.runtime
        ? new WorkflowSharing(
            runtime,
            userId,
            shortcuts.runtime,
            () =>
              currentScope.current.runtime === runtime && currentScope.current.userId === userId,
            (id) => {
              const config = configs.find((entry) => entry.id === id);
              return config && config.cliType !== 'custom' ? config.agentType : undefined;
            }
          )
        : null,
    [runtime, userId, shortcuts.runtime, configs]
  );
  const picker = useRef<HTMLInputElement>(null);
  const [recipe, setRecipe] = useState<Recipe | null>(null);
  const [selection, setSelection] = useState('');
  const [author, setAuthor] = useState('');
  const [applyRecommendations, setApplyRecommendations] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  const [removing, setRemoving] = useState<string | null>(null);
  const listing = useMemo(() => {
    try {
      return { rows: service?.list() ?? [], failed: false };
    } catch {
      return { rows: [], failed: true };
    }
  }, [service, version]);
  const receipts = listing.rows;
  const selected = configs.find((entry) => entry.id === selection);
  const machine = selected ? machines.get(selected.machineId as MachineId) : undefined;
  const canManageMachine = (machineId: MachineId) =>
    resolveMachineAccess({
      machineId,
      machineOwnerUserId: machines.get(machineId)?.ownerUserId,
      currentUserId: userId,
      security,
      shareEvidence: {
        kind: 'visibility_row',
        access: accessByMachineId.get(machineId),
      },
    }).canManageResources;
  const ownedConfigs = configs.filter((entry) => canManageMachine(entry.machineId as MachineId));
  async function act(run: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await run();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t('workflow.failed', 'Workflow operation failed')
      );
    } finally {
      setBusy(false);
      setVersion((value) => value + 1);
    }
  }
  async function choose(files: FileList) {
    const sources = new Map<string, string>();
    let root = '';
    if (files.length > 500)
      throw Error(t('workflow.tooManyFiles', 'Select a recipe folder with at most 500 files.'));
    let total = 0;
    for (const file of Array.from(files)) {
      total += file.size;
      if (file.size > 1024 * 1024 || total > 8 * 1024 * 1024)
        throw Error(t('workflow.tooLarge', 'Recipe files exceed the import size limit.'));
      const [folder, ...parts] = file.webkitRelativePath.split('/');
      if (!folder || !parts.length)
        throw Error(t('workflow.folderRequired', 'Select the recipe folder.'));
      root = folder;
      sources.set(parts.join('/'), await file.text());
    }
    setRecipe(await parseRecipe(sources, root));
  }
  async function download(receipt: Receipt) {
    if (!service) return;
    if (!author.trim())
      throw Error(t('workflow.authorRequired', 'Enter a public author name before exporting.'));
    const resources = await service.export(receipt.id);
    const bytes = recipeZip(receipt.title, author.trim(), resources);
    const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'application/zip' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'workflow.zip';
    anchor.click();
    URL.revokeObjectURL(url);
  }
  const removingReceipt = removing ? receipts.find((r) => r.id === removing) : undefined;
  return (
    <CompactSection
      title={t('workflow.title', 'Workflow sharing')}
      description={t(
        'workflow.help',
        'Import awesome-lody v1 recipes containing Roles, Prompt Shortcuts and recurring Schedules. Skills and MCP resources are not supported.'
      )}
    >
      <input
        ref={picker}
        type="file"
        hidden
        multiple
        {...{ webkitdirectory: '' }}
        onChange={(event) => {
          const files = event.currentTarget.files;
          if (files) void act(() => choose(files));
          event.currentTarget.value = '';
        }}
      />
      {recipe ? (
        <div {...stylex.props(styles.block)}>
          <p {...stylex.props(styles.blockTitle)}>{recipe.title}</p>
          <ul {...stylex.props(styles.resourceList)}>
            {recipe.resources.map((resource) => (
              <li key={resource.path} {...stylex.props(styles.resourceChip)}>
                {resource.definition.name}
                <span {...stylex.props(styles.resourceKind)}>{resource.definition.kind}</span>
              </li>
            ))}
          </ul>
          <p {...stylex.props(styles.blockText)}>
            {t(
              'workflow.bindingHelp',
              'Choose an existing Agent configuration. Existing resources are never overwritten. Imported Schedules are paused; enable them in Schedules when ready. The selected machine’s time zone and the current time supply omitted timing bindings.'
            )}
          </p>
          <div {...stylex.props(styles.choiceRow)}>
            <p {...stylex.props(styles.choiceLabel)}>
              {t('workflow.useRecommendations', 'Use recipe model, mode and options')}
            </p>
            <Switch
              checked={applyRecommendations}
              onCheckedChange={setApplyRecommendations}
              aria-label={t('workflow.useRecommendations', 'Use recipe model, mode and options')}
            />
          </div>
          {applyRecommendations && (
            <pre data-text-selectable {...stylex.props(styles.recommendations)}>
              {JSON.stringify(
                recipe.resources.flatMap((r) =>
                  'recommended' in r.definition && r.definition.recommended
                    ? [{ resource: r.definition.name, ...r.definition.recommended }]
                    : []
                ),
                null,
                2
              )}
            </pre>
          )}
          <div {...stylex.props(styles.configChoices)}>
            {ownedConfigs.map((entry) => (
              <Button
                key={entry.id}
                size="small"
                variant={selection === entry.id ? 'primary' : 'secondary'}
                disabled={busy}
                aria-pressed={selection === entry.id}
                onClick={() => setSelection(entry.id)}
              >
                {machines.get(entry.machineId as MachineId)?.name} / {entry.name}
              </Button>
            ))}
          </div>
          <div {...stylex.props(styles.actions)}>
            <Button
              size="small"
              variant="secondary"
              disabled={busy}
              onClick={() => setRecipe(null)}
            >
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button
              size="small"
              disabled={busy || !service || !selected || !machine}
              onClick={() =>
                void act(async () => {
                  if (!service || !selected || !machine || !canManageMachine(machine.id))
                    throw Error(
                      t('workflow.bindingRequired', 'Choose an owned machine and Agent.')
                    );
                  if (
                    recipe.resources.some((r) => r.definition.kind === 'schedule') &&
                    !machineSupportsSchedulesProtocol(machine)
                  )
                    throw Error(
                      t('workflow.upgrade', 'Update the target machine to import Schedules.')
                    );
                  await service.install(recipe, {
                    machineId: selected.machineId,
                    agentConfigId: selected.id,
                    applyRecommendations,
                    timeZone: machine.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
                  });
                  setRecipe(null);
                })
              }
            >
              {t('workflow.import', 'Import workflow')}
            </Button>
          </div>
        </div>
      ) : (
        <CompactRow
          label={t('workflow.importRow', 'Import a recipe')}
          helper={t(
            'workflow.importRowHelper',
            'A recipe folder adds its Roles, Prompt Shortcuts and Schedules to one of your agents.'
          )}
        >
          <Button
            size="small"
            variant="secondary"
            disabled={busy || !service}
            onClick={() => picker.current?.click()}
          >
            {t('workflow.choose', 'Choose recipe folder')}
          </Button>
        </CompactRow>
      )}
      <CompactRow
        label={t('workflow.exportRow', 'Export a workflow')}
        helper={t(
          'workflow.exportHelp',
          'Exports contain current resource text, not credentials, machine IDs or runtime state. Review prompt text before sharing; text may contain information you entered yourself.'
        )}
      >
        <div {...stylex.props(styles.authorField)}>
          <Input
            aria-label={t('workflow.author', 'Public export author')}
            placeholder={t('workflow.author', 'Public export author')}
            value={author}
            onChange={(event) => setAuthor(event.target.value)}
          />
        </div>
      </CompactRow>
      {receipts.map((receipt) => {
        const pending = receipt.rows.filter((r) => r.state === 'pending').length;
        const installed = receipt.rows.filter((r) => r.state === 'created').length;
        const preserved = receipt.rows.filter((r) => r.state === 'preserved').length;
        return (
          <CompactRow
            key={receipt.id}
            label={receipt.title}
            helper={
              <>
                {pending > 0
                  ? `${pending} ${t('workflow.pending', 'pending; choose the same folder and bindings to retry')} · `
                  : ''}
                {installed} {t('workflow.installed', 'installed')} / {preserved}{' '}
                {t('workflow.preserved', 'preserved')}
                {receipt.source ? ` · ${receipt.source}` : ''}
              </>
            }
          >
            <Button
              size="small"
              variant="secondary"
              disabled={busy}
              onClick={() => void act(() => download(receipt))}
            >
              {t('workflow.export', 'Export current resources')}
            </Button>
            <Button
              size="small"
              variant="secondary"
              disabled={busy}
              onClick={() => setRemoving(receipt.id)}
            >
              {t('workflow.remove', 'Remove workflow')}
            </Button>
          </CompactRow>
        );
      })}
      {listing.failed && (
        <p role="alert" {...stylex.props(styles.alert)}>
          {t(
            'workflow.receiptError',
            'Installation records could not be read. They were not replaced or removed.'
          )}
        </p>
      )}
      {error && (
        <p role="alert" {...stylex.props(styles.alert)}>
          {error}
        </p>
      )}
      <AlertDialog.Root
        open={removingReceipt !== undefined}
        onOpenChange={(open) => {
          if (!open && !busy) setRemoving(null);
        }}
      >
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>{t('workflow.remove', 'Remove workflow')}</AlertDialog.Title>
            <AlertDialog.Description>
              {t(
                'workflow.removeHelp',
                'Remove only unchanged resources created by this import. Modified resources are kept.'
              )}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel disabled={busy}>{t('common.cancel', 'Cancel')}</AlertDialog.Cancel>
            <Button
              disabled={busy}
              variant="destructive"
              onClick={() => {
                const receipt = removingReceipt;
                if (!receipt) return;
                void act(async () => {
                  await service?.remove(receipt.id);
                  setRemoving(null);
                });
              }}
            >
              {busy ? <Spinner size="small" /> : null}
              {t('workflow.confirmRemove', 'Confirm removal')}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </CompactSection>
  );
}
