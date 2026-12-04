import { useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { getAllAgentConfigAtom } from '@/atoms/agents';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { usePromptShortcuts } from '../../providers/prompt-shortcut-provider';
import { machineSupportsSchedulesProtocol, type MachineId } from '@lody/shared';
import { parseRecipe, recipeZip, type Recipe } from '@/lib/workflow-sharing/portable';
import { WorkflowSharing, type Receipt } from '@/lib/workflow-sharing/workspace';

export function WorkflowSharingSetting() {
  const { t } = useTranslation();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const userId = useWorkspaceLocalAccountId();
  const shortcuts = usePromptShortcuts();
  const configs = useAtomValue(getAllAgentConfigAtom);
  const { machines } = useVisibleMachineMetas();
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
  return (
    <section>
      <h3>{t('workflow.title', 'Workflow sharing')}</h3>
      <p>
        {t(
          'workflow.help',
          'Import awesome-lody v1 recipes containing Roles, Prompt Shortcuts and recurring Schedules. Skills and MCP resources are not supported.'
        )}
      </p>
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
      <Button disabled={busy || !service} onClick={() => picker.current?.click()}>
        {t('workflow.choose', 'Choose recipe folder')}
      </Button>
      {recipe && (
        <div>
          <h4>{recipe.title}</h4>
          <ul>
            {recipe.resources.map((resource) => (
              <li key={resource.path}>
                {resource.definition.name} ({resource.definition.kind})
              </li>
            ))}
          </ul>
          <p>
            {t(
              'workflow.bindingHelp',
              'Choose an existing Agent configuration. Existing resources are never overwritten. Imported Schedules are paused; enable them in Schedules when ready. The selected machine’s time zone and the current time supply omitted timing bindings.'
            )}
          </p>
          <Button
            disabled={busy}
            aria-pressed={applyRecommendations}
            onClick={() => setApplyRecommendations((value) => !value)}
          >
            {applyRecommendations
              ? t('workflow.useRecommendations', 'Use recipe model, mode and options')
              : t('workflow.useDefaults', 'Use selected Agent defaults instead of recommendations')}
          </Button>
          <pre data-text-selectable>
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
          {configs
            .filter((entry) => machines.get(entry.machineId as MachineId)?.ownerUserId === userId)
            .map((entry) => (
              <Button
                key={entry.id}
                disabled={busy}
                aria-pressed={selection === entry.id}
                onClick={() => setSelection(entry.id)}
              >
                {machines.get(entry.machineId as MachineId)?.name} / {entry.name}
              </Button>
            ))}
          <Button
            disabled={busy || !service || !selected || !machine}
            onClick={() =>
              void act(async () => {
                if (!service || !selected || !machine || machine.ownerUserId !== userId)
                  throw Error(t('workflow.bindingRequired', 'Choose an owned machine and Agent.'));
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
      )}
      <Input
        aria-label={t('workflow.author', 'Public export author')}
        placeholder={t('workflow.author', 'Public export author')}
        value={author}
        onChange={(event) => setAuthor(event.target.value)}
      />
      <p>
        {t(
          'workflow.exportHelp',
          'Exports contain current resource text, not credentials, machine IDs or runtime state. Review prompt text before sharing; text may contain information you entered yourself.'
        )}
      </p>
      {receipts.map((receipt) => (
        <div key={receipt.id}>
          <strong>{receipt.title}</strong>
          <span>
            {' '}
            {receipt.rows.filter((r) => r.state === 'pending').length}{' '}
            {t('workflow.pending', 'pending; choose the same folder and bindings to retry')}
          </span>{' '}
          <span>{receipt.source}</span>
          <span>
            {' '}
            {receipt.rows.filter((r) => r.state === 'created').length}{' '}
            {t('workflow.installed', 'installed')} /{' '}
            {receipt.rows.filter((r) => r.state === 'preserved').length}{' '}
            {t('workflow.preserved', 'preserved')}
          </span>
          <Button disabled={busy} onClick={() => void act(() => download(receipt))}>
            {t('workflow.export', 'Export current resources')}
          </Button>
          {removing !== receipt.id ? (
            <Button disabled={busy} onClick={() => setRemoving(receipt.id)}>
              {t('workflow.remove', 'Remove workflow')}
            </Button>
          ) : (
            <>
              <p>
                {t(
                  'workflow.removeHelp',
                  'Remove only unchanged resources created by this import. Modified resources are kept.'
                )}
              </p>
              <Button
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    await service?.remove(receipt.id);
                    setRemoving(null);
                  })
                }
              >
                {t('workflow.confirmRemove', 'Confirm removal')}
              </Button>
              <Button disabled={busy} onClick={() => setRemoving(null)}>
                {t('common.cancel', 'Cancel')}
              </Button>
            </>
          )}
        </div>
      ))}
      {listing.failed && (
        <p role="alert">
          {t(
            'workflow.receiptError',
            'Installation records could not be read. They were not replaced or removed.'
          )}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
