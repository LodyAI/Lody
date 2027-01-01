import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { AlertCircle, KeyRound, Plus, Server, Trash2 } from 'lucide-react';
import { Button } from '@lody/ui/button';
import { Dialog } from '@lody/ui/dialog';
import { Input } from '@lody/ui/input';
import { Radio, RadioGroup } from '@lody/ui/radio';
import { Spinner } from '@lody/ui/spinner';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { useConfirmedForm } from '@/hooks/use-confirmed-form';
import { AlertDialog } from '@/ui/dialog';
import { CompactSection } from './compact-layout';
import { Field, FormMessage } from './form-primitives';
import { settingsCatalog as catalog } from './surface';
import { SorbetProviderIcon } from './sorbet-provider-icon';
import { MachineSettingsLink } from './machine-settings-link';
import type { MachineId } from '@lody/shared';

export interface LodyAgentCredential {
  providerId: string;
  type: string;
}

export type LodyAgentProviderProtocol =
  | 'anthropic-messages'
  | 'openai-responses'
  | 'openai-completions';

/** One custom Provider as Sorbet stores it; Lody only names the endpoint and its models. */
export interface LodyAgentCustomProvider {
  id: string;
  name: string;
  protocol: LodyAgentProviderProtocol;
  baseUrl: string;
  models: readonly { id: string; name?: string }[];
}

export interface LodyAgentCustomProviderDraft {
  name: string;
  protocol: LodyAgentProviderProtocol;
  baseUrl: string;
}

/**
 * What removing a connection asks of the agent: an account is a saved credential to
 * log out, an endpoint is a Provider definition that takes its own key with it.
 */
export type LodyAgentConnectionRef = { kind: 'account' | 'endpoint'; id: string };

export interface LodyAgentConnectionsProps {
  status: 'loading' | 'error' | 'unsupported' | 'ready';
  machineId?: MachineId;
  credentials: readonly LodyAgentCredential[];
  providers: readonly LodyAgentCustomProvider[];
  /** Human-readable display labels keyed by `providerId` (for derived official provider accounts). */
  accountNames?: Readonly<Record<string, string>>;
  /** Connections whose removal was sent but never confirmed; they stay until a re-read. */
  uncertainRemovalIds: readonly string[];
  removingId?: string | null;
  onRetry: () => void;
  onRemove: (connection: LodyAgentConnectionRef) => void;
  /** Rejects when the agent did not store the endpoint; the form keeps the draft. */
  onCreate?: (draft: LodyAgentCustomProviderDraft) => Promise<void>;
  /** The agent's sign-in methods, drawn as the last lines of the same card. */
  signIn?: ReactNode;
  endpointSignIn?: (provider: LodyAgentCustomProvider) => ReactNode;
}

type Connection = LodyAgentConnectionRef & {
  name: string;
  meta: string;
  baseUrl?: string;
  attention: boolean;
};

export function isValidHttpEndpointUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
}

/** Vendor and request shape are what a person recognises; the wire names are not. */
const PROTOCOLS: readonly { value: LodyAgentProviderProtocol; labelKey: string }[] = [
  { value: 'openai-completions', labelKey: 'lodyAgentConnections.protocol.openaiCompletions' },
  { value: 'openai-responses', labelKey: 'lodyAgentConnections.protocol.openaiResponses' },
  { value: 'anthropic-messages', labelKey: 'lodyAgentConnections.protocol.anthropicMessages' },
];

const styles = stylex.create({
  row: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: '10px',
    rowGap: space[1.5],
    minWidth: 0,
    paddingInlineStart: space[4],
    paddingBlock: space[2],
  },
  rowLead: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '11rem',
    minWidth: 'min(11rem, 100%)',
  },
  rowBody: {
    fontVariantNumeric: 'tabular-nums',
  },
  metaStatus: {
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    maxWidth: '100%',
  },
  metaUrl: {
    minWidth: 0,
    maxWidth: '100%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.secondaryLabel,
  },
  rowActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'flex-end',
    marginInlineStart: 'auto',
    gap: space[1],
    paddingInlineEnd: space[3],
  },
  headerActions: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
  },
  loadingRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
  },
  errorAlert: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    color: colors.destructive,
    minWidth: 0,
  },
  fieldError: {
    margin: 0,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.destructive,
  },
  attention: { color: colors.warning },
  inlineAction: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space[2],
    rowGap: space[1],
  },
  note: {
    margin: 0,
    paddingInline: space[4],
    paddingBlock: space[3],
    color: colors.secondaryLabel,
  },
  protocol: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    fontSize: text.bodySize,
    lineHeight: text.bodyLeading,
    color: colors.label,
    cursor: 'pointer',
  },
  noteWithAction: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingInlineEnd: space[3],
  },
});

/**
 * Where Lody Agent gets its models on one machine: saved account sign-ins and the
 * custom endpoints Lody named for it, read as one list. An endpoint's API key is
 * stored under the endpoint's own id, so it is part of that endpoint, not an account.
 */
export function LodyAgentConnections({
  status,
  machineId,
  credentials,
  providers,
  accountNames,
  uncertainRemovalIds,
  removingId,
  onRetry,
  onRemove,
  onCreate,
  signIn,
  endpointSignIn,
}: LodyAgentConnectionsProps) {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState<Connection | null>(null);
  const [adding, setAdding] = useState(false);
  const addingRef = useRef(adding);
  addingRef.current = adding;
  const [failedDraft, setFailedDraft] = useState<LodyAgentCustomProviderDraft | null>(null);
  const saveForm = useConfirmedForm();
  const changeAdding = (open: boolean) => {
    if (open) setFailedDraft(null);
    setAdding(open);
  };
  const endpointIds = new Set(providers.map((provider) => provider.id));
  const keyed = new Set(credentials.map((credential) => credential.providerId));
  const connections: Connection[] = [
    ...credentials
      .filter((credential) => !endpointIds.has(credential.providerId))
      .map((credential) => {
        const mappedName = accountNames?.[credential.providerId]?.trim();
        const trimmedName = mappedName || credential.providerId.trim();
        return {
          kind: 'account' as const,
          id: credential.providerId,
          name: trimmedName || t('lodyAgentConnections.unnamedProvider', 'Unnamed provider'),
          meta:
            credential.type === 'oauth'
              ? t('lodyAgentConnections.signedIn')
              : credential.type === 'api_key' || credential.type === 'api-key'
                ? t('lodyAgentConnections.apiKey')
                : t('lodyAgentConnections.savedCredential'),
          attention: false,
        };
      }),
    ...providers.map((provider) => {
      const trimmedName = provider.name.trim();
      const trimmedUrl = provider.baseUrl.trim();
      return {
        kind: 'endpoint' as const,
        id: provider.id,
        name: trimmedName || t('lodyAgentConnections.unnamedEndpoint', 'Unnamed endpoint'),
        baseUrl: trimmedUrl || undefined,
        meta: keyed.has(provider.id)
          ? t('lodyAgentConnections.endpoint')
          : t('lodyAgentConnections.needsKey'),
        attention: !keyed.has(provider.id),
      };
    }),
  ];
  const busy = removingId != null;
  const uncertain = new Set(uncertainRemovalIds);
  const errorRow = (
    <div key="error" {...stylex.props(styles.note, styles.noteWithAction)}>
      <span role="alert" {...stylex.props(styles.errorAlert)}>
        <AlertCircle {...stylex.props(catalog.icon)} aria-hidden="true" />
        <span>{t('lodyAgentConnections.error')}</span>
      </span>
      <Button size="small" variant="secondary" onClick={onRetry}>
        {t('lodyAgentConnections.retry')}
      </Button>
    </div>
  );
  const connectionRows = connections.map((connection) => {
    const rowTitle = connection.baseUrl
      ? `${connection.name} — ${connection.baseUrl}`
      : connection.name;
    return (
      <div
        key={`${connection.kind}:${connection.id}`}
        data-connection-id={connection.id}
        {...stylex.props(styles.row)}
      >
        <div {...stylex.props(styles.rowLead)}>
          <span {...stylex.props(catalog.glyph)} aria-hidden="true">
            {connection.kind === 'endpoint' ? (
              <Server {...stylex.props(catalog.icon)} />
            ) : (
              <SorbetProviderIcon
                providerId={connection.id}
                className={stylex.props(catalog.icon).className}
                fallback={<KeyRound {...stylex.props(catalog.icon)} />}
              />
            )}
          </span>
          <div {...stylex.props(catalog.body, styles.rowBody)}>
            <span {...stylex.props(catalog.name)} title={rowTitle}>
              <bdi dir="auto">{connection.name}</bdi>
            </span>
            <span
              {...stylex.props(
                catalog.meta,
                (connection.attention || uncertain.has(connection.id)) && styles.attention
              )}
            >
              <span {...stylex.props(styles.metaStatus)}>
                {uncertain.has(connection.id)
                  ? t('lodyAgentConnections.uncertain')
                  : connection.meta}
              </span>
              {connection.baseUrl && !uncertain.has(connection.id) ? (
                <span {...stylex.props(catalog.mono, styles.metaUrl)} title={connection.baseUrl}>
                  <bdi dir="auto">{connection.baseUrl}</bdi>
                </span>
              ) : null}
            </span>
          </div>
        </div>
        <div {...stylex.props(styles.rowActions)}>
          {connection.kind === 'endpoint' && !uncertain.has(connection.id)
            ? endpointSignIn?.(providers.find((provider) => provider.id === connection.id)!)
            : null}
          {uncertain.has(connection.id) ? (
            <Button size="small" variant="secondary" disabled={busy} onClick={onRetry}>
              {t('lodyAgentConnections.checkAgain')}
            </Button>
          ) : (
            <Button
              size="small"
              variant="ghost"
              icon
              disabled={busy || status !== 'ready'}
              aria-label={t('lodyAgentConnections.removeLabel', { name: connection.name })}
              onClick={() => setConfirming(connection)}
            >
              <Trash2 {...stylex.props(catalog.icon)} />
            </Button>
          )}
        </div>
      </div>
    );
  });

  const lines =
    status === 'unsupported'
      ? [
          <div key="unsupported" {...stylex.props(styles.note, styles.inlineAction)}>
            <span>{t('lodyAgentConnections.unsupported')}</span>
            {machineId ? <MachineSettingsLink machineId={machineId} size="small" /> : null}
          </div>,
        ]
      : connections.length > 0
        ? status === 'error'
          ? [errorRow, ...connectionRows]
          : connectionRows
        : status === 'loading'
          ? [
              <div
                key="loading"
                role="status"
                aria-busy="true"
                {...stylex.props(styles.note, styles.loadingRow)}
              >
                <Spinner size="small" label={null} />
                <span>{t('lodyAgentConnections.loading', 'Reading connections…')}</span>
              </div>,
            ]
          : status === 'error'
            ? [errorRow]
            : status === 'ready' && !signIn
              ? [
                  <p key="empty" {...stylex.props(styles.note)}>
                    {t('lodyAgentConnections.empty')}
                  </p>,
                ]
              : [];

  return (
    <>
      {lines.length > 0 || signIn ? (
        <CompactSection
          boxed
          ariaBusy={status === 'loading'}
          title={t('lodyAgentConnections.title')}
          headerRightUnclipped
          headerRight={
            status === 'loading' && connections.length > 0 ? (
              <span {...stylex.props(styles.headerActions)}>
                <Spinner
                  size="small"
                  label={t('lodyAgentConnections.loading', 'Reading connections…')}
                />
                {onCreate ? (
                  <Button size="small" variant="secondary" onClick={() => setAdding(true)}>
                    <Plus {...stylex.props(catalog.icon)} />
                    {t('lodyAgentConnections.add')}
                  </Button>
                ) : null}
              </span>
            ) : onCreate ? (
              <Button
                size="small"
                variant="secondary"
                disabled={status === 'unsupported'}
                onClick={() => changeAdding(true)}
              >
                <Plus {...stylex.props(catalog.icon)} />
                {t('lodyAgentConnections.add')}
              </Button>
            ) : null
          }
        >
          {lines}
          {signIn ?? null}
        </CompactSection>
      ) : null}

      {onCreate ? (
        <Dialog.Root open={adding} onOpenChange={changeAdding}>
          <Dialog.Content>
            <Dialog.Header>
              <Dialog.Title>{t('lodyAgentConnections.addTitle')}</Dialog.Title>
            </Dialog.Header>
            {adding ? (
              <EndpointForm
                initial={failedDraft}
                onCancel={() => changeAdding(false)}
                onSubmit={(draft) => {
                  changeAdding(false);
                  void saveForm(() => onCreate(draft), {
                    pendingTitle: t('common.saving'),
                    failureTitle: t('common.saveNamedFailed', { name: draft.name }),
                    reopen: () => {
                      if (addingRef.current) return false;
                      setFailedDraft(draft);
                      setAdding(true);
                      return true;
                    },
                  });
                }}
              />
            ) : null}
          </Dialog.Content>
        </Dialog.Root>
      ) : null}

      <AlertDialog.Root
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
      >
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>{t('lodyAgentConnections.confirmTitle')}</AlertDialog.Title>
            <AlertDialog.Description>
              {confirming?.kind === 'endpoint'
                ? t('lodyAgentConnections.confirmEndpoint', { name: confirming.name })
                : t('lodyAgentConnections.confirmAccount', { name: confirming?.name })}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel>{t('common.cancel')}</AlertDialog.Cancel>
            <Button
              variant="destructive"
              disabled={busy || !confirming}
              onClick={() => {
                if (!confirming) return;
                onRemove({ kind: confirming.kind, id: confirming.id });
                setConfirming(null);
              }}
            >
              {t('lodyAgentConnections.remove')}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </>
  );
}

function EndpointForm({
  initial,
  onSubmit,
  onCancel,
}: {
  /** What was typed before a save that failed. */
  initial: LodyAgentCustomProviderDraft | null;
  onSubmit: (draft: LodyAgentCustomProviderDraft) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [name, setName] = useState(initial?.name ?? '');
  const [protocol, setProtocol] = useState<LodyAgentProviderProtocol>(
    initial?.protocol ?? 'openai-completions'
  );
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? '');
  const trimmedUrl = baseUrl.trim();
  const urlValid = isValidHttpEndpointUrl(trimmedUrl);
  const urlInvalid = trimmedUrl.length > 0 && !urlValid;
  const complete = name.trim().length > 0 && urlValid;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!complete) return;
    onSubmit({ name: name.trim(), protocol, baseUrl: baseUrl.trim() });
  };

  return (
    <form {...stylex.props(catalog.editorForm)} onSubmit={submit}>
      <div {...stylex.props(catalog.editorBody)}>
        <Field htmlFor={`${id}-name`} label={t('lodyAgentConnections.nameLabel')}>
          <Input
            id={`${id}-name`}
            required
            autoComplete="off"
            placeholder={t('lodyAgentConnections.namePlaceholder')}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field labelId={`${id}-protocol`} label={t('lodyAgentConnections.protocolLabel')}>
          <RadioGroup
            aria-labelledby={`${id}-protocol`}
            value={protocol}
            onValueChange={(next) => {
              if (typeof next === 'string') setProtocol(next as LodyAgentProviderProtocol);
            }}
          >
            {PROTOCOLS.map((option) => (
              <label key={option.value} {...stylex.props(styles.protocol)}>
                <Radio value={option.value} />
                {t(option.labelKey)}
              </label>
            ))}
          </RadioGroup>
        </Field>
        <Field htmlFor={`${id}-url`} label={t('lodyAgentConnections.baseUrlLabel')}>
          <Input
            id={`${id}-url`}
            required
            type="url"
            autoComplete="off"
            aria-invalid={urlInvalid || undefined}
            aria-describedby={urlInvalid ? `${id}-url-error` : undefined}
            placeholder={t('lodyAgentConnections.baseUrlPlaceholder')}
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
          />
          {urlInvalid ? (
            <p id={`${id}-url-error`} role="alert" {...stylex.props(styles.fieldError)}>
              {t('lodyAgentConnections.invalidUrl', 'Enter a valid http:// or https:// URL.')}
            </p>
          ) : null}
        </Field>
        {initial ? (
          <FormMessage tone="error">{t('lodyAgentConnections.createFailed')}</FormMessage>
        ) : null}
      </div>
      <Dialog.Footer>
        <Button type="button" variant="secondary" onClick={onCancel}>
          {t('common.cancel')}
        </Button>
        <Button type="submit" disabled={!complete}>
          {t('lodyAgentConnections.add')}
        </Button>
      </Dialog.Footer>
    </form>
  );
}
