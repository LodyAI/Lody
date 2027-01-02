import { runConfirmedAction } from '@/lib/run-confirmed-action';
import {
  createContext,
  useContext,
  useEffect,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Alert } from '@lody/ui/alert';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Select } from '@lody/ui/select';
import { Switch } from '@lody/ui/switch';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { Dialog } from '../ui/dialog';
import { CompactLinkRow, CompactRow, CompactSection } from '../components/settings/compact-layout';
import { Field, FormMessage } from '../components/settings/form-primitives';
import type {
  ClientHostBindings,
  PluginConfigFormProps,
  PluginSecretFieldProps,
} from '@lody/plugin-sdk/client';
import type { PluginConfigField } from '@lody/plugin-sdk/manifest';
import type { ClientCatalogInstallation } from './client-host-provider';

interface SecretRequest {
  label: string;
  signal: AbortSignal;
  save: (value: string) => Promise<void>;
}
const SecretEditor = createContext<((r: SecretRequest) => void) | null>(null);

const styles = stylex.create({
  /** A field's well inside a row: full width on narrow screens, aligned 240px on desktop. */
  field: { width: { default: '100%', '@media (min-width: 640px)': '240px' }, maxWidth: '100%' },
  dialogForm: { display: 'flex', flexDirection: 'column', gap: space[3] },
  /** A message is a line of the group, so it keeps the rows' own inset. */
  messageLine: { paddingInline: space[4], paddingBlock: space[2] },
  selectOption: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    paddingBlock: space[1],
  },
  selectOptionLabel: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  selectOptionDescription: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    fontWeight: 400,
    color: colors.secondaryLabel,
  },
});

/**
 * One declared setting, in the control its type names. A select keeps the
 * declaration's own options; a boolean is a switch, because a settings row's
 * answer is one control and not a checkbox and a label.
 */
function ConfigControl({
  field,
  labelId,
  value,
  onChange,
}: {
  field: PluginConfigField;
  /** The row's visible label: the control is named by it, not by a second copy. */
  labelId: string;
  value: unknown;
  onChange: (value: string | boolean) => void;
}) {
  if (field.type === 'select') {
    return (
      <Select.Root
        items={field.options.map((option) => ({ value: option.value, label: option.label }))}
        value={typeof value === 'string' ? value : ''}
        onValueChange={(next) => onChange(next ?? '')}
        required={field.required}
      >
        <Select.Trigger aria-labelledby={labelId}>
          <Select.Value />
        </Select.Trigger>
        <Select.Content>
          {field.options.map((option) => (
            <Select.Item key={option.value} value={option.value}>
              {option.description ? (
                <span {...stylex.props(styles.selectOption)}>
                  <span {...stylex.props(styles.selectOptionLabel)}>{option.label}</span>
                  <span {...stylex.props(styles.selectOptionDescription)}>
                    {option.description}
                  </span>
                </span>
              ) : (
                option.label
              )}
            </Select.Item>
          ))}
        </Select.Content>
      </Select.Root>
    );
  }
  if (field.type === 'boolean') {
    return <Switch checked={value === true} onCheckedChange={onChange} aria-labelledby={labelId} />;
  }
  return (
    <div {...stylex.props(styles.field)}>
      {field.type === 'number' ? (
        <Input
          aria-labelledby={labelId}
          type="number"
          value={String(value ?? '')}
          required={field.required}
          min={field.min}
          max={field.max}
          step={field.step ?? 'any'}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
      ) : (
        <Input
          aria-labelledby={labelId}
          type="text"
          value={String(value ?? '')}
          required={field.required}
          placeholder={field.placeholder}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
      )}
    </div>
  );
}

export function PluginSecretEditorProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<SecretRequest | null>(null);
  return (
    <SecretEditor.Provider value={setRequest}>
      {children}
      {request && <SecretEditorDialog request={request} close={() => setRequest(null)} />}
    </SecretEditor.Provider>
  );
}
// Keep password inputs outside the plugin's DOM and React event ancestry.
function SecretEditorDialog({ request, close }: { request: SecretRequest; close: () => void }) {
  const { t } = useTranslation();
  useEffect(() => {
    if (request.signal.aborted) {
      close();
      return;
    }
    request.signal.addEventListener('abort', close);
    return () => request.signal.removeEventListener('abort', close);
  }, [request, close]);
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Dialog.Content>
        <Dialog.Title>{request.label}</Dialog.Title>
        <form
          {...stylex.props(styles.dialogForm)}
          onSubmit={(e) => {
            e.preventDefault();
            const form = e.currentTarget;
            const value = String(new FormData(form).get('value'));
            form.reset();
            close();
            void runConfirmedAction(
              t,
              async () => {
                // Its plugin page is gone; there is no field left to save.
                if (request.signal.aborted) return;
                await request.save(value);
              },
              {
                pendingTitle: t('common.saving'),
                failureTitle: t('common.saveNamedFailed', { name: request.label }),
              }
            );
          }}
        >
          <Field label={request.label}>
            <Input name="value" type="password" autoComplete="new-password" required />
          </Field>
          <div>
            <Button type="submit" variant="primary">
              {t('common.save')}
            </Button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}

type MachineUnavailableReason = 'machine_offline' | 'local_only' | 'unavailable';

type MachineLookupResult =
  | { readonly status: 'ready'; readonly installation: ClientCatalogInstallation }
  | { readonly status: 'aborted' }
  | { readonly status: 'unavailable'; readonly reason: MachineUnavailableReason };

function lookupErrorCode(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

export function settingsFields(
  entry: ClientCatalogInstallation,
  signal: AbortSignal,
  resolveMachine: (id: string) => ClientCatalogInstallation
): Pick<ClientHostBindings, 'PluginConfigForm' | 'PluginSecretField'> {
  const lookup = (id: string) => {
    signal.throwIfAborted();
    return resolveMachine(id);
  };

  const tryLookup = (id: string): MachineLookupResult => {
    if (signal.aborted) return { status: 'aborted' };
    try {
      return { status: 'ready', installation: lookup(id) };
    } catch (error) {
      if (signal.aborted) return { status: 'aborted' };
      const code = lookupErrorCode(error);
      if (code === 'forbidden') throw error;
      return {
        status: 'unavailable',
        reason:
          code === 'machine_offline'
            ? 'machine_offline'
            : code === 'local_only'
              ? 'local_only'
              : 'unavailable',
      };
    }
  };

  const describeUnavailable = (
    t: ReturnType<typeof useTranslation>['t'],
    reason: MachineUnavailableReason
  ) =>
    reason === 'machine_offline'
      ? t(
          'settings.plugins.machineOffline',
          'This machine is offline. Connect it to view or edit settings.'
        )
      : reason === 'local_only'
        ? t(
            'settings.plugins.machineLocalOnly',
            'Configure this extension directly on the selected machine.'
          )
        : t(
            'settings.plugins.machineUnavailable',
            'This extension is not available on the selected machine.'
          );

  /**
   * One declared secret, as a settings row that opens the host's password
   * editor. The row is the whole target: a stored value is never rendered back,
   * only whether one exists.
   */
  function SecretRow({
    fieldKey,
    target,
    onSaved,
    destination,
  }: PluginSecretFieldProps & { destination?: ClientCatalogInstallation }) {
    const { t } = useTranslation();
    const open = useContext(SecretEditor);
    const [savedMachineId, setSavedMachineId] = useState<string | null>(null);
    const field = entry.dev.manifest.config?.[fieldKey];
    if (target.workspaceId !== entry.workspaceId || field?.type !== 'secret')
      throw Error('Invalid secret field');
    let resolved = destination;
    if (!resolved) {
      const result = tryLookup(target.machineId);
      if (result.status === 'aborted') return null;
      if (result.status === 'unavailable') {
        return (
          <div {...stylex.props(styles.messageLine)}>
            <FormMessage tone="error">{describeUnavailable(t, result.reason)}</FormMessage>
          </div>
        );
      }
      resolved = result.installation;
    }
    const configured =
      savedMachineId === target.machineId ||
      Boolean(resolved.inspection?.configured.includes(fieldKey));
    const canSaveSecret = Boolean(open && resolved.setSecret);
    return (
      <CompactLinkRow
        label={field.label}
        helper={field.description}
        to="open"
        disabled={!canSaveSecret}
        detail={configured ? t('common.saved', 'Saved') : null}
        onClick={() =>
          open?.({
            label: field.label,
            signal,
            save: async (value) => {
              const dest = lookup(target.machineId);
              if (!dest.setSecret || dest.dev.manifest.config?.[fieldKey]?.type !== 'secret')
                throw Error('Secret field unavailable');
              await dest.setSecret(fieldKey, value);
              signal.throwIfAborted();
              setSavedMachineId(target.machineId);
              onSaved?.({ configured: true });
            },
          })
        }
      />
    );
  }

  /** A page that shows one secret on its own still gives it the settings card. */
  function PluginSecretField(props: PluginSecretFieldProps) {
    return (
      <CompactSection boxed>
        <SecretRow {...props} />
      </CompactSection>
    );
  }

  function ConfigFormBody({ target, scope, fields }: PluginConfigFormProps) {
    const { t } = useTranslation();
    const [busy, setBusy] = useState(false),
      [error, setError] = useState(false),
      [draft, setDraft] = useState<Record<string, string | boolean>>({});
    const rows = Object.entries(entry.dev.manifest.config ?? {}).filter(
      ([key, f]) =>
        (!fields || fields.includes(key)) &&
        (f.scope === 'both'
          ? scope === 'workspace' || scope === 'machine'
          : (f.type === 'secret' || f.scope === 'machine'
              ? 'machine'
              : f.scope === 'project'
                ? 'project'
                : 'workspace') === scope)
    );
    if (rows.length === 0) return null;
    const secrets = rows.filter(([, f]) => f.type === 'secret');
    const editable = rows.filter(([, f]) => f.type !== 'secret');
    let destination = entry;
    if ('machineId' in target && !(scope === 'project' && entry.readProject)) {
      const result = tryLookup(target.machineId);
      if (result.status === 'aborted') return null;
      if (result.status === 'unavailable') {
        return (
          <Alert.Root tone="warning">
            <Alert.Description>{describeUnavailable(t, result.reason)}</Alert.Description>
          </Alert.Root>
        );
      }
      destination = result.installation;
    }
    const projectId = 'projectId' in target ? target.projectId : undefined;
    const prefs = projectId
      ? (('machineId' in target ? entry.readProject?.(target.machineId, projectId) : undefined) ??
        destination.projectValues?.[projectId])
      : destination.inspection?.preferences;
    const canSave =
      scope === 'project'
        ? Boolean(projectId && 'machineId' in target && destination.configureProject)
        : scope === 'workspace'
          ? Boolean(destination.configureClient || destination.control)
          : Boolean(destination.control);
    const changed = Object.keys(draft).length > 0;
    const edit = (key: string, value: string | boolean) =>
      setDraft((current) => ({ ...current, [key]: value }));

    /**
     * Only the values the reader changed are written: a field left alone keeps
     * whatever the machine already stored, and an emptied one is not a value.
     */
    const submit = async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const changes: Record<string, string | number | boolean> = {};
      for (const [key, f] of editable) {
        const value = draft[key];
        if (value === undefined) continue;
        if (f.type === 'boolean') changes[key] = value === true;
        else if (value !== '') changes[key] = f.type === 'number' ? Number(value) : String(value);
      }
      if (Object.keys(changes).length === 0) return;
      setBusy(true);
      setError(false);
      try {
        signal.throwIfAborted();
        const dest =
          scope !== 'project' && 'machineId' in target ? lookup(target.machineId) : entry;
        if (scope === 'project') {
          if (!projectId || !('machineId' in target) || !dest.configureProject)
            throw Error('Project configuration unavailable');
          await dest.configureProject(target.machineId, projectId, changes);
        } else if (dest.configureClient && scope === 'workspace')
          await dest.configureClient(changes);
        else if (dest.control) await dest.control('configure', changes);
        else throw Error();
        setDraft({});
      } catch {
        setError(true);
      } finally {
        setBusy(false);
      }
    };

    const section = (
      <CompactSection
        boxed
        title={t('settings.plugins.configuration')}
        headerRight={
          editable.length > 0 ? (
            <Button
              type="submit"
              size="small"
              variant="secondary"
              disabled={busy || !changed || !canSave}
            >
              {t('settings.plugins.save')}
            </Button>
          ) : null
        }
      >
        {secrets.map(([key]) => (
          <SecretRow
            key={key}
            fieldKey={key}
            target={target as import('@lody/plugin-sdk').MachineRef}
            destination={destination}
          />
        ))}
        {editable.map(([key, f]) => {
          const labelId = `plugin-config-${entry.pluginId}-${key}`;
          return (
            <CompactRow key={key} label={f.label} labelId={labelId} helper={f.description}>
              <ConfigControl
                field={f}
                labelId={labelId}
                value={draft[key] ?? prefs?.[key] ?? ('default' in f ? f.default : undefined)}
                onChange={(value) => edit(key, value)}
              />
            </CompactRow>
          );
        })}
        {error ? (
          <div {...stylex.props(styles.messageLine)}>
            <FormMessage tone="error">{t('settings.plugins.failed')}</FormMessage>
          </div>
        ) : null}
      </CompactSection>
    );
    return editable.length > 0 ? <form onSubmit={submit}>{section}</form> : section;
  }

  return {
    PluginSecretField,
    PluginConfigForm(props: PluginConfigFormProps) {
      const { target, scope } = props;
      if (
        target.workspaceId !== entry.workspaceId ||
        (scope === 'machine' && !('machineId' in target)) ||
        (scope === 'project' && !('projectId' in target))
      )
        throw Error('Invalid configuration target');
      const targetKey = JSON.stringify([
        scope,
        target.workspaceId,
        'machineId' in target ? target.machineId : '',
        'projectId' in target ? target.projectId : '',
      ]);
      return <ConfigFormBody key={targetKey} {...props} />;
    },
  };
}
