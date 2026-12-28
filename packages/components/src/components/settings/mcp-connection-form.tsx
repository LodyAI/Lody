import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import * as stylex from '@stylexjs/stylex';
import { KeyRound, Plus, Trash2 } from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import { useTranslation } from 'react-i18next';
import {
  publicMcpServer,
  splitMcpAuthentication,
  type McpConnectionSpec,
  type McpLocalAuthentication,
  type McpTransport,
  type OfficialMcpTemplate,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import {
  MCP_TRANSPORT_SHORT_LABELS,
  MCP_TRANSPORTS,
  McpTransportIcon,
} from '@/components/shared/mcp-transport';
import { withClassName } from '@/lib/stylex';
import { Button } from '@lody/ui/button';
import { Dialog } from '@lody/ui/dialog';
import { Input } from '@lody/ui/input';
import { Field as UiField } from '@lody/ui/field';
import { Tabs } from '@lody/ui/tabs';
import { Switch } from '@lody/ui/switch';
import { Textarea } from '@lody/ui/textarea';
import { space } from '@lody/ui/tokens/scales.stylex';
import { CollapsibleSection, Field, FormMessage, Section } from './form-primitives';
import { settingsCatalog as catalog, settingsSurface as surface } from './surface';

const styles = stylex.create({
  list: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: space[1.5],
    width: '100%',
  },
  listRow: { display: 'flex', alignItems: 'center', gap: space[1.5], width: '100%' },
  keyValueRow: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 0.8fr) minmax(0, 1.2fr) auto',
    alignItems: 'center',
    gap: space[1.5],
    width: '100%',
  },
  grow: { flexGrow: 1, minWidth: 0 },
});

type KeyValueDraft = { key: string; value: string };

export type McpConnectionFormDraft = {
  name: string;
  description: string;
  transport: McpTransport;
  enabledByDefault: boolean;
  command: string;
  args: string[];
  env: KeyValueDraft[];
  envPassthrough: string[];
  url: string;
  bearerToken: string;
  headers: KeyValueDraft[];
};

export type McpConnectionFormValue = {
  name: string;
  description?: string;
  transport: McpTransport;
  enabledByDefault: boolean;
  connection?: McpConnectionSpec;
  localAuthentication?: McpLocalAuthentication;
};

const emptyConnectionFields = (transport: McpTransport) => ({
  command: '',
  args: transport === 'stdio' ? [''] : [],
  env: [] as KeyValueDraft[],
  envPassthrough: [] as string[],
  url: '',
  bearerToken: '',
  headers: [] as KeyValueDraft[],
});

const createMcpConnectionFormDraft = (
  entry?: WorkspaceMcpServerMeta,
  defaultEnabled?: boolean
): McpConnectionFormDraft => {
  const transport = entry?.transport ?? 'stdio';
  const connection = entry ? publicMcpServer(entry).connection : undefined;
  return {
    name: entry?.name ?? '',
    description: entry?.description ?? '',
    transport,
    enabledByDefault: defaultEnabled ?? entry?.enabledByDefault ?? false,
    ...emptyConnectionFields(transport),
    ...(connection?.transport === 'stdio'
      ? {
          command: connection.command,
          args: connection.args?.length ? [...connection.args] : [''],
          env: Object.entries(connection.env ?? {}).map(([key, value]) => ({ key, value })),
          envPassthrough: connection.envPassthrough?.length ? [...connection.envPassthrough] : [],
        }
      : connection?.transport === 'http'
        ? {
            url: connection.url,
            bearerToken: connection.bearerToken ?? '',
            headers: Object.entries(connection.headers ?? {}).map(([key, value]) => ({
              key,
              value,
            })),
          }
        : {}),
  };
};

const compactRecord = (rows: readonly KeyValueDraft[]): Record<string, string> | undefined => {
  const entries = rows
    .map(({ key, value }) => [key.trim(), value] as const)
    .filter(([key]) => key.length > 0);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
};

const buildStdioConnection = (draft: McpConnectionFormDraft): McpConnectionSpec | undefined => {
  const command = draft.command.trim();
  if (!command) return undefined;
  const args = draft.args.filter((arg) => arg.length > 0);
  const env = compactRecord(draft.env);
  const envPassthrough = [...new Set(draft.envPassthrough.map((name) => name.trim()))].filter(
    Boolean
  );
  return {
    transport: 'stdio',
    command,
    ...(args.length > 0 ? { args } : {}),
    ...(env ? { env } : {}),
    ...(envPassthrough.length > 0 ? { envPassthrough } : {}),
  };
};

const buildHttpConnection = (draft: McpConnectionFormDraft): McpConnectionSpec | undefined => {
  const url = draft.url.trim();
  if (!url) return undefined;
  const headers = compactRecord(draft.headers);
  const bearerToken = draft.bearerToken || undefined;
  return {
    transport: 'http',
    url,
    ...(bearerToken ? { bearerToken } : {}),
    ...(headers ? { headers } : {}),
  };
};

const buildMcpConnectionFormValue = (
  draft: McpConnectionFormDraft,
  initialEntry?: WorkspaceMcpServerMeta
): McpConnectionFormValue => {
  const description = draft.description.trim() || undefined;
  const connection =
    draft.transport === 'stdio' ? buildStdioConnection(draft) : buildHttpConnection(draft);
  const split = connection ? splitMcpAuthentication(connection) : undefined;
  const hasLocalValues = Boolean(split && Object.keys(split.authentication).length);
  const shared = split?.connection;
  const previous = initialEntry?.connection;
  const sameDestination =
    shared?.transport === 'http' && previous?.transport === 'http'
      ? shared.url === previous.url
      : shared?.transport === 'stdio' &&
        previous?.transport === 'stdio' &&
        shared.command === previous.command &&
        JSON.stringify(shared.args ?? []) === JSON.stringify(previous.args ?? []);
  if (shared && previous?.authentication === 'local' && sameDestination)
    shared.authentication = 'local';
  return {
    name: draft.name.trim(),
    ...(description ? { description } : {}),
    transport: draft.transport,
    enabledByDefault: draft.enabledByDefault,
    ...(shared ? { connection: shared } : {}),
    ...(hasLocalValues && split
      ? { localAuthentication: { mode: 'manual' as const, ...split.authentication } }
      : {}),
  };
};

/** Server editor body: a scrolling field stack plus the sticky action footer.
 *  It is sized by its container (the settings dialog), so it stays a plain
 *  `flex` column instead of owning any width or backdrop of its own. */
/**
 * What the service needs before it works. `oauth` puts sign-in first; `token`
 * also lifts the bearer field out of the collapsed manual credentials, so the
 * one thing a user must supply is the first thing they see. The form reads it
 * once: moving the sign-in section while an authorization runs would remount
 * and cancel it.
 */
export function mcpEditorAccess(
  official: OfficialMcpTemplate | undefined,
  entry: WorkspaceMcpServerMeta | undefined
): 'oauth' | 'token' | undefined {
  if (official?.authentication === 'oauth' || official?.authentication === 'token')
    return official.authentication;
  return entry?.connection?.authentication === 'local' ? 'oauth' : undefined;
}

export function McpConnectionForm({
  initialEntry,
  initialDraft,
  initialDefaultEnabled,
  defaultMachineName,
  defaultDisabled = false,
  submitting = false,
  error,
  onSubmit,
  onCancel,
  className,
  xstyle,
  authentication,
  official,
  machineFirst = false,
}: {
  initialEntry?: WorkspaceMcpServerMeta;
  /** What was typed before a failed save; `initialEntry` stays the saved baseline. */
  initialDraft?: McpConnectionFormDraft;
  /** Overrides `initialEntry.enabledByDefault` when editing defaults for a specific machine. */
  initialDefaultEnabled?: boolean;
  /** When set, labels the default switch as applying to this machine. */
  defaultMachineName?: string;
  /** Disables changing the default switch (e.g. viewing a shared machine owned by someone else). */
  defaultDisabled?: boolean;
  submitting?: boolean;
  error?: string;
  onSubmit: (value: McpConnectionFormValue, draft: McpConnectionFormDraft) => void | Promise<void>;
  onCancel: () => void;
  className?: string;
  xstyle?: stylex.StyleXStyles;
  authentication?: (dirty: boolean, transport: McpTransport) => ReactNode;
  /**
   * The official service being configured. It describes itself in the reader's
   * language, so the description field goes, and its manual credentials read as
   * optional.
   */
  official?: OfficialMcpTemplate;
  /**
   * An existing entry read from one machine: that machine's result and
   * sign-in lead, and the configuration every machine shares folds below.
   */
  machineFirst?: boolean;
}) {
  const { t } = useTranslation();
  const fieldId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const pendingNameFocusRef = useRef(false);
  const [submitted, setSubmitted] = useState(false);
  const [nameTouched, setNameTouched] = useState(false);
  const [sharedConfigOpen, setSharedConfigOpen] = useState(false);
  const [access] = useState(() => mcpEditorAccess(official, initialEntry));
  const hideDescription = Boolean(official);
  const advancedCredentials = Boolean(official);
  const tokenHint =
    official?.authentication === 'token'
      ? t('settings.mcp.official.hint.bearer', {
          reference: `\${${official.tokenEnvironmentVariable}}`,
          interpolation: { escapeValue: false },
        })
      : undefined;
  const [draft, setDraft] = useState(
    () => initialDraft ?? createMcpConnectionFormDraft(initialEntry, initialDefaultEnabled)
  );
  const setTransport = (transport: McpTransport) => {
    setDraft((current) => ({
      name: current.name,
      description: current.description,
      enabledByDefault: current.enabledByDefault,
      transport,
      ...emptyConnectionFields(transport),
    }));
  };
  const nameMissing = draft.name.trim().length === 0;
  const showNameRequired = nameMissing && (submitted || nameTouched);
  useEffect(() => {
    if (!sharedConfigOpen || !pendingNameFocusRef.current) return;
    pendingNameFocusRef.current = false;
    nameRef.current?.focus();
  }, [sharedConfigOpen]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (nameMissing) {
      setSubmitted(true);
      if (machineFirst && !sharedConfigOpen) {
        pendingNameFocusRef.current = true;
        setSharedConfigOpen(true);
      } else {
        nameRef.current?.focus();
      }
      return;
    }
    void onSubmit(buildMcpConnectionFormValue(draft, initialEntry), draft);
  };
  const isStdio = draft.transport === 'stdio';
  const dirty =
    !initialEntry ||
    JSON.stringify(buildMcpConnectionFormValue(draft, initialEntry)) !==
      JSON.stringify(
        buildMcpConnectionFormValue(
          createMcpConnectionFormDraft(initialEntry, initialDefaultEnabled),
          initialEntry
        )
      );

  const tokenFirst = access === 'token' && !isStdio;
  const tokenField = (
    <Field
      htmlFor={`${fieldId}-token`}
      label={t('settings.mcp.form.bearerToken')}
      icon={<KeyRound {...stylex.props(catalog.icon)} aria-hidden="true" />}
      hint={tokenFirst ? tokenHint : undefined}
    >
      <Input
        id={`${fieldId}-token`}
        type="password"
        autoComplete="off"
        spellCheck={false}
        placeholder="${MCP_TOKEN}"
        value={draft.bearerToken}
        onChange={(event) =>
          setDraft((current) => ({ ...current, bearerToken: event.target.value }))
        }
      />
    </Field>
  );

  const identitySection = (
    <>
      <Section title={t('settings.mcp.form.sectionIdentity')}>
        <Field
          htmlFor={`${fieldId}-name`}
          label={t('settings.mcp.form.name')}
          errorId={`${fieldId}-name-error`}
          error={
            showNameRequired
              ? t('settings.mcp.errors.nameRequired', 'Give this server a name.')
              : undefined
          }
        >
          <Input
            ref={nameRef}
            id={`${fieldId}-name`}
            autoComplete="off"
            placeholder={t('settings.mcp.form.namePlaceholder')}
            aria-invalid={showNameRequired || undefined}
            aria-describedby={showNameRequired ? `${fieldId}-name-error` : undefined}
            value={draft.name}
            onBlur={() => setNameTouched(true)}
            onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))}
          />
        </Field>
        <Field label={t('settings.mcp.form.transport')}>
          <TransportToggle value={draft.transport} onChange={setTransport} />
        </Field>
        {hideDescription ? null : (
          <Field
            htmlFor={`${fieldId}-description`}
            label={t('settings.mcp.form.description')}
            hint={t('settings.mcp.form.descriptionHint')}
          >
            <Textarea
              id={`${fieldId}-description`}
              rows={2}
              resize="none"
              value={draft.description}
              onChange={(event) =>
                setDraft((current) => ({ ...current, description: event.target.value }))
              }
            />
          </Field>
        )}
      </Section>

      {tokenFirst ? (
        <Section title={t('settings.mcp.form.sectionAccessToken')}>{tokenField}</Section>
      ) : null}
    </>
  );
  const connectionSection = (
    <Section title={t('settings.mcp.form.sectionConnection')} info={t('settings.mcp.form.envHint')}>
      {isStdio ? (
        <>
          <Field
            htmlFor={`${fieldId}-command`}
            label={t('settings.mcp.form.command')}
            icon={<McpTransportIcon transport="stdio" />}
          >
            <Input
              id={`${fieldId}-command`}
              autoComplete="off"
              spellCheck={false}
              placeholder="/absolute/path/to/mcp-server"
              value={draft.command}
              onChange={(event) =>
                setDraft((current) => ({ ...current, command: event.target.value }))
              }
            />
          </Field>
          <StringListEditor
            label={t('settings.mcp.form.arguments')}
            addLabel={t('settings.mcp.form.addArgument')}
            values={draft.args}
            placeholder="--flag"
            onChange={(args) => setDraft((current) => ({ ...current, args }))}
          />
          <KeyValueEditor
            label={t('settings.mcp.form.environment')}
            addLabel={t('settings.mcp.form.addEnvironment')}
            rows={draft.env}
            onChange={(env) => setDraft((current) => ({ ...current, env }))}
          />
          <StringListEditor
            label={t('settings.mcp.form.envPassthrough')}
            addLabel={t('settings.mcp.form.addPassthrough')}
            hint={t('settings.mcp.form.envPassthroughHint')}
            values={draft.envPassthrough}
            placeholder="API_TOKEN"
            onChange={(envPassthrough) => setDraft((current) => ({ ...current, envPassthrough }))}
          />
        </>
      ) : (
        <>
          <Field
            htmlFor={`${fieldId}-url`}
            label={t('settings.mcp.form.url')}
            icon={<McpTransportIcon transport="http" />}
          >
            <Input
              id={`${fieldId}-url`}
              autoComplete="off"
              spellCheck={false}
              placeholder="https://mcp.example.com/mcp"
              value={draft.url}
              onChange={(event) => setDraft((current) => ({ ...current, url: event.target.value }))}
            />
          </Field>
          <CollapsibleSection
            title={
              !advancedCredentials
                ? t('settings.mcp.authentication.manual')
                : tokenFirst
                  ? t('settings.mcp.form.advancedHeaders')
                  : t('settings.mcp.form.advancedCredentials')
            }
          >
            {tokenFirst ? null : tokenField}
            <KeyValueEditor
              label={t('settings.mcp.form.headers')}
              addLabel={t('settings.mcp.form.addHeader')}
              rows={draft.headers}
              keyPlaceholder="X-Header"
              onChange={(headers) => setDraft((current) => ({ ...current, headers }))}
            />
          </CollapsibleSection>
        </>
      )}
    </Section>
  );

  return (
    <form
      {...withClassName(stylex.props(catalog.editorForm, xstyle), className)}
      noValidate
      onSubmit={submit}
    >
      <div {...withClassName(stylex.props(catalog.editorBody), 'scrollbar-pro')}>
        {machineFirst ? (
          <>
            {authentication?.(dirty, draft.transport)}
            <CollapsibleSection
              title={t('settings.mcp.form.sharedConfig')}
              open={sharedConfigOpen}
              onOpenChange={setSharedConfigOpen}
            >
              <p {...stylex.props(catalog.blockHint)}>{t('settings.mcp.sharedScope')}</p>
              {identitySection}
              {connectionSection}
            </CollapsibleSection>
          </>
        ) : (
          <>
            {identitySection}
            {access ? authentication?.(dirty, draft.transport) : null}
            {connectionSection}
            {access ? null : authentication?.(dirty, draft.transport)}
          </>
        )}

        <div {...stylex.props(surface.formBlock, catalog.blockRow)}>
          <div {...stylex.props(catalog.blockText)}>
            <UiField.Label htmlFor={`${fieldId}-default`}>
              {defaultMachineName
                ? t('settings.mcp.form.defaultEnabledForMachine', { machine: defaultMachineName })
                : t('settings.mcp.form.defaultEnabled')}
            </UiField.Label>
            <p {...stylex.props(catalog.blockHint)}>
              {defaultMachineName
                ? t('settings.mcp.form.defaultEnabledForMachineHint', {
                    machine: defaultMachineName,
                  })
                : t('settings.mcp.form.defaultEnabledHint')}
            </p>
          </div>
          <Switch
            id={`${fieldId}-default`}
            checked={draft.enabledByDefault}
            disabled={defaultDisabled}
            onCheckedChange={(enabledByDefault) =>
              setDraft((current) => ({ ...current, enabledByDefault }))
            }
          />
        </div>

        {error ? <FormMessage tone="error">{error}</FormMessage> : null}
      </div>

      <Dialog.Footer>
        <Button type="button" variant="secondary" disabled={submitting} onClick={onCancel}>
          {t('common.close')}
        </Button>
        <Button type="submit" disabled={submitting}>
          {submitting ? <Spinner size="small" aria-hidden="true" /> : null}
          {submitting
            ? t('settings.mcp.form.saving')
            : t('settings.mcp.authentication.saveConfiguration')}
        </Button>
      </Dialog.Footer>
    </form>
  );
}

/** The transport is a mode that decides which fields follow, so it is a
 *  segmented strip — one line, read as "which kind" — not a column of radios
 *  spreading one decision over two rows. */
function TransportToggle({
  value,
  onChange,
}: {
  value: McpTransport;
  onChange: (transport: McpTransport) => void;
}) {
  const { t } = useTranslation();
  return (
    <Tabs.Root value={value} onValueChange={(next) => onChange(next as McpTransport)}>
      <Tabs.List aria-label={t('settings.mcp.form.transport')}>
        {MCP_TRANSPORTS.map((transport) => (
          <Tabs.Tab key={transport} value={transport}>
            <McpTransportIcon transport={transport} />
            {MCP_TRANSPORT_SHORT_LABELS[transport]}
          </Tabs.Tab>
        ))}
      </Tabs.List>
    </Tabs.Root>
  );
}

/** Shared frame for the repeatable rows (arguments, passthrough, key/value):
 *  label, the rows themselves, then one quiet add affordance. */
function ListEditor({
  label,
  hint,
  addLabel,
  onAdd,
  children,
}: {
  label: string;
  hint?: string;
  addLabel: string;
  onAdd: () => void;
  children: ReactNode;
}) {
  return (
    <Field label={label} hint={hint}>
      <div {...stylex.props(styles.list)}>
        {children}
        <Button type="button" variant="ghost" size="small" onClick={onAdd}>
          <Plus {...stylex.props(catalog.icon)} aria-hidden="true" />
          {addLabel}
        </Button>
      </div>
    </Field>
  );
}

function RemoveRowButton({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation();
  return (
    <Button
      type="button"
      size="small"
      icon
      variant="ghost"
      tone="destructive"
      aria-label={t('common.remove')}
      onClick={onClick}
    >
      <Trash2 {...stylex.props(catalog.icon)} aria-hidden="true" />
    </Button>
  );
}

function StringListEditor({
  label,
  addLabel,
  values,
  placeholder,
  hint,
  onChange,
}: {
  label: string;
  addLabel: string;
  values: string[];
  placeholder: string;
  hint?: string;
  onChange: (values: string[]) => void;
}) {
  return (
    <ListEditor
      label={label}
      hint={hint}
      addLabel={addLabel}
      onAdd={() => onChange([...values, ''])}
    >
      {values.map((value, index) => (
        <div key={index} {...stylex.props(styles.listRow)}>
          <Input
            value={value}
            placeholder={placeholder}
            autoComplete="off"
            spellCheck={false}
            xstyle={styles.grow}
            onChange={(event) =>
              onChange(
                values.map((item, itemIndex) => (itemIndex === index ? event.target.value : item))
              )
            }
          />
          <RemoveRowButton
            onClick={() => onChange(values.filter((_, itemIndex) => itemIndex !== index))}
          />
        </div>
      ))}
    </ListEditor>
  );
}

function KeyValueEditor({
  label,
  addLabel,
  rows,
  keyPlaceholder,
  onChange,
}: {
  label: string;
  addLabel: string;
  rows: KeyValueDraft[];
  keyPlaceholder?: string;
  onChange: (rows: KeyValueDraft[]) => void;
}) {
  const { t } = useTranslation();
  return (
    <ListEditor
      label={label}
      addLabel={addLabel}
      onAdd={() => onChange([...rows, { key: '', value: '' }])}
    >
      {rows.map((row, index) => (
        <div key={index} {...stylex.props(styles.keyValueRow)}>
          <Input
            aria-label={t('settings.mcp.form.key')}
            placeholder={keyPlaceholder ?? t('settings.mcp.form.key')}
            value={row.key}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) =>
              onChange(
                rows.map((item, itemIndex) =>
                  itemIndex === index ? { ...item, key: event.target.value } : item
                )
              )
            }
          />
          <Input
            aria-label={t('settings.mcp.form.value')}
            type="password"
            placeholder={t('settings.mcp.form.value')}
            value={row.value}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) =>
              onChange(
                rows.map((item, itemIndex) =>
                  itemIndex === index ? { ...item, value: event.target.value } : item
                )
              )
            }
          />
          <RemoveRowButton
            onClick={() => onChange(rows.filter((_, itemIndex) => itemIndex !== index))}
          />
        </div>
      ))}
    </ListEditor>
  );
}
