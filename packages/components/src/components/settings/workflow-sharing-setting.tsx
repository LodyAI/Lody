import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { getAllAgentConfigAtom } from '@/atoms/agents';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { usePlaintextCopy } from '@/hooks/use-plaintext-copy';
import { usePromptShortcuts } from '../../providers/prompt-shortcut-provider';
import type { MachineId } from '@lody/shared';
import { parseRecipe, recipeZip, type Recipe } from '@/lib/workflow-sharing/portable';
import { WorkflowSharing, type InspectedRow, type Receipt } from '@/lib/workflow-sharing/workspace';
import { AlertDialog } from '@/ui/dialog';
import { Spinner } from '@lody/ui/spinner';
import { CompactRow, CompactSection } from './compact-layout';
import { WorkflowImportDialog } from './workflow-import-dialog';
import { settingsType as type } from './type.stylex';

const styles = stylex.create({
  authorField: { width: '240px', maxWidth: '100%' },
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
  const { machines } = useVisibleMachineMetas();
  const plaintextCopy = usePlaintextCopy(runtime, runtime?.workspaceId ?? null);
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
  const updateTarget = useRef<string | null>(null);
  const [recipe, setRecipe] = useState<Recipe | null>(null);
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [author, setAuthor] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  const [removing, setRemoving] = useState<string | null>(null);
  const [rows, setRows] = useState<Record<string, InspectedRow[]>>({});
  const listing = useMemo(() => {
    try {
      return { receipts: service?.list() ?? [], failed: false };
    } catch {
      return { receipts: [], failed: true };
    }
  }, [service, version]);
  const receipts = listing.receipts;

  useEffect(() => {
    if (!service) return;
    let cancelled = false;
    const load = async () => {
      const next: Record<string, InspectedRow[]> = {};
      for (const receipt of receipts) {
        try {
          next[receipt.id] = await service.inspect(receipt.id);
        } catch {
          next[receipt.id] = [];
        }
      }
      if (!cancelled) setRows(next);
    };
    void load();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service, version]);

  const act = useCallback(
    async (run: () => Promise<void>) => {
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
    },
    [t]
  );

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
    const parsed = await parseRecipe(sources, root);
    setRecipe(parsed);
    setOpenedFor(updateTarget.current);
    setDialogOpen(true);
  }

  async function download(receipt: Receipt) {
    if (!service) return;
    if (!author.trim())
      throw Error(t('workflow.authorRequired', 'Enter a public author name before exporting.'));
    const trimmedAuthor = author.trim();
    await plaintextCopy.run(async (assertCurrent, admitOutput) => {
      assertCurrent();
      const resources = await service.export(receipt.id);
      assertCurrent();
      const bytes = recipeZip(receipt.title, trimmedAuthor, resources);
      await admitOutput();
      const url = URL.createObjectURL(
        new Blob([new Uint8Array(bytes)], { type: 'application/zip' })
      );
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'workflow.zip';
      anchor.click();
      URL.revokeObjectURL(url);
    });
  }

  const removingReceipt = removing
    ? receipts.find((receipt) => receipt.id === removing)
    : undefined;
  const placedOn = (receipt: Receipt) =>
    [
      machines.get(receipt.machineId as MachineId)?.name ?? receipt.machineId,
      configs.find((entry) => entry.id === receipt.agentConfigId)?.name ?? receipt.agentConfigId,
    ].join(' · ');

  return (
    <CompactSection
      title={t('workflow.title', 'Workflow sharing')}
      description={t(
        'workflow.help',
        'Install awesome-lody v1 recipes with Roles, Prompt Shortcuts and recurring Schedules. Choosing the same folder again updates what you installed and keeps your edits.'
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
      <CompactRow
        label={t('workflow.importRow', 'Import a workflow')}
        helper={t(
          'workflow.importRowHelper',
          'A recipe folder adds its Roles, Prompt Shortcuts and Schedules to one of your Agents.'
        )}
      >
        <Button
          size="small"
          variant="secondary"
          disabled={busy || !service}
          onClick={() => {
            updateTarget.current = null;
            picker.current?.click();
          }}
        >
          {t('workflow.choose', 'Choose recipe folder')}
        </Button>
      </CompactRow>
      {receipts.map((receipt) => {
        const inspected = rows[receipt.id] ?? [];
        const edited = inspected.filter((row) => row.state === 'edited').length;
        const missing = inspected.filter((row) => row.state === 'missing').length;
        return (
          <CompactRow
            key={receipt.id}
            label={receipt.title}
            helper={
              <>
                {placedOn(receipt)}
                {' · '}
                {t('workflow.items', '{{count}} items', { count: inspected.length })}
                {edited > 0
                  ? ` · ${t('workflow.edited', '{{count}} edited by you', { count: edited })}`
                  : ''}
                {missing > 0
                  ? ` · ${t('workflow.missing', '{{count}} missing', { count: missing })}`
                  : ''}
              </>
            }
          >
            <Button
              size="small"
              variant="secondary"
              disabled={busy}
              onClick={() => {
                updateTarget.current = receipt.id;
                picker.current?.click();
              }}
            >
              {t('workflow.update', 'Update from folder')}
            </Button>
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
      {plaintextCopy.confirmation}
      <WorkflowImportDialog
        open={dialogOpen}
        onOpenChange={(open) => {
          setDialogOpen(open);
          if (!open) setRecipe(null);
        }}
        service={service}
        recipe={recipe}
        targetReceiptId={openedFor}
        onApplied={() => setVersion((value) => value + 1)}
      />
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
                'Remove only resources this workflow installed or recognized, and only while they are unchanged. Anything you edited is kept.'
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
