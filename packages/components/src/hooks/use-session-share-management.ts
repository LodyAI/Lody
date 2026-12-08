import { useWorkspaceFeature } from './use-workspace-feature';
import { useEffect, useRef, useState } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { usePostHog } from '@/lib/posthog-context';
import { useTranslation } from 'react-i18next';
import { useCloudMutation, useCloudQuery } from '@lody/platform/react';
import type { SessionShareView, SessionShareManagement } from '@lody/cloud-api';
import type { SessionMeta, WorkspaceId } from '@lody/shared';
import {
  createSessionShareSecret,
  createSessionShareUrl,
  hashSessionShareSecret,
  encryptShareDeliveryForRequest,
  type ShareDeliveryEnvelope,
  uploadPreparedShare,
  type PreparedSharePackage,
} from '@lody/shared/session-sharing';
import { xwingSealedBoxPort } from '@lody/loro-streams-rpc';
import { userAtom } from '@/atoms';
import { activeWorkspaceRuntimeAtom, authTokenAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { sessionMetaCacheAtom } from '@/atoms/doc-meta';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { capturePostHogEvent } from '@/lib/posthog-analytics';
import { sessionShareErrorMessage, type ShareActionStage } from '@/lib/session-share-errors';
import { captureSessionShare } from '@/lib/session-share-publisher';
import {
  readSessionShareSecret,
  removeSessionShareSecret,
  saveSessionShareSecret,
  sessionShareSecretKey,
} from '@/lib/session-share-secrets';
import type { SessionPublicShareStatus } from '@/lib/session-sharing';
import { useResolvedWorkspaceScope } from './use-resolved-workspace-scope';
import { copyTextToClipboard } from '@/lib/clipboard';

const operations = cloudOperations.sessionSharing;
class ShareCredentialStorageError extends Error {}

/** Shared by the conversation dialog and Settings. Authority is checked server-side. */
export function useSessionShareLinkActions(workspaceId: WorkspaceId) {
  const { t } = useTranslation();
  const userId = useAtomValue(userAtom)?.id ?? null;
  const store = useStore();
  const sharingAllowed = useWorkspaceFeature('sharing');
  const scope = useResolvedWorkspaceScope({ workspaceId, enabled: sharingAllowed });
  const postHog = usePostHog();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const mounted = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [ephemeral, setEphemeral] = useState<{
    shareId: string;
    credentialVersion: number;
    secret: string;
  } | null>(null);
  const [, refresh] = useState(0);
  const reset = useCloudMutation(operations.resetCredential);
  const revoke = useCloudMutation(operations.revoke);
  useEffect(() => {
    mounted.current = true;
    const changed = () => refresh((value) => value + 1);
    window.addEventListener('storage', changed);
    return () => {
      mounted.current = false;
      window.removeEventListener('storage', changed);
    };
  }, []);
  const current = () =>
    mounted.current && scope.enabled && userId !== null && store.get(userAtom)?.id === userId;
  const remember = (entry: SessionShareView, secret: string) => {
    if (!current() || !userId) return;
    setEphemeral({ shareId: entry.shareId, credentialVersion: entry.credentialVersion, secret });
    try {
      saveSessionShareSecret(
        localStorage,
        sessionShareSecretKey(userId, workspaceId, entry.shareId),
        { secret, credentialVersion: entry.credentialVersion }
      );
    } catch {
      /* Keep the successful result in memory if storage is unavailable. */
    }
  };
  function secretFor(entry: SessionShareView): string | null {
    if (!userId || entry.publisherUserId !== userId || entry.status !== 'active') return null;
    try {
      const secret = readSessionShareSecret(
        localStorage,
        sessionShareSecretKey(userId, workspaceId, entry.shareId),
        entry.credentialVersion
      );
      if (secret) return secret;
    } catch {
      /* Storage may be unavailable. */
    }
    return ephemeral?.shareId === entry.shareId &&
      ephemeral.credentialVersion === entry.credentialVersion
      ? ephemeral.secret
      : null;
  }
  /** The bearer link, or null when this device cannot reconstruct it. */
  function linkFor(entry: SessionShareView): string | null {
    const secret = secretFor(entry);
    if (!secret) return null;
    try {
      return createSessionShareUrl(
        entry.shareId,
        secret,
        import.meta.env.VITE_SESSION_SHARE_ORIGIN
      );
    } catch {
      return null;
    }
  }
  async function run(
    action: (setStage: (stage: ShareActionStage) => void) => Promise<void>,
    stage: ShareActionStage = 'capture'
  ) {
    if (!current() || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action((next) => {
        stage = next;
      });
    } catch (failure) {
      if (current())
        setError(
          failure instanceof ShareCredentialStorageError
            ? t(
                'sharing.manager.credentialStorageFailed',
                'Could not save the share link on this device. Allow browser storage and retry. This attempt did not publish.'
              )
            : sessionShareErrorMessage(failure, stage, t)
        );
    } finally {
      busyRef.current = false;
      if (current()) setBusy(false);
    }
  }
  /**
   * Revoke without the outer `run` wrapper, for callers already inside `run`.
   * A stale draft has no resumable upload credentials, and the server requires
   * it to be revoked before the next deployment can begin.
   */
  async function revokeDeployment(entry: SessionShareView) {
    await revoke({ shareId: entry.shareId, expectedRevision: entry.revision });
    if (current() && userId) {
      try {
        removeSessionShareSecret(
          localStorage,
          sessionShareSecretKey(userId, workspaceId, entry.shareId),
          entry.credentialVersion
        );
      } catch {
        /* Revocation remains effective. */
      }
      setEphemeral(null);
    }
  }
  return {
    busy,
    error,
    notice,
    run,
    remember,
    persistBeforePublish(entry: SessionShareView, secret: string) {
      if (!current() || !userId) throw new Error('Share confirmation changed');
      try {
        const key = sessionShareSecretKey(userId, workspaceId, entry.shareId);
        if (
          saveSessionShareSecret(localStorage, key, {
            secret,
            credentialVersion: entry.credentialVersion,
          }) !== 'stored' ||
          readSessionShareSecret(localStorage, key, entry.credentialVersion) !== secret
        )
          throw new ShareCredentialStorageError();
      } catch {
        throw new ShareCredentialStorageError();
      }
    },
    secretFor,
    linkFor,
    copy(entry: SessionShareView) {
      return run(async () => {
        const link = linkFor(entry);
        if (!link) throw new Error('Share credential unavailable');
        await copyTextToClipboard(link);
        capturePostHogEvent(postHog, 'share/link_copied');
        if (current()) setNotice(t('settings.shares.copied', 'Share link copied'));
      }, 'copy');
    },
    reset(entry: SessionShareView) {
      return run(async () => {
        const secret = createSessionShareSecret();
        const updated = await reset({
          shareId: entry.shareId,
          expectedRevision: entry.revision,
          credentialHash: await hashSessionShareSecret(secret),
        });
        remember(updated, secret);
      }, 'reset');
    },
    revokeDeployment,
    revoke(entry: SessionShareView) {
      return run(async () => {
        await revokeDeployment(entry);
        capturePostHogEvent(postHog, 'share/revoked');
      }, 'revoke');
    },
  };
}

/**
 * Read-only companion to `useSessionShareManagement`: it reads the same
 * management row the editor writes, with no candidates and no mutations, so a
 * header can say "Shared" without opening the editor or touching a source
 * document.
 */
export function useSessionShareStatus(
  workspaceId: WorkspaceId | null | undefined,
  sessionId: string | null | undefined
): SessionPublicShareStatus {
  const sharingAllowed = useWorkspaceFeature('sharing');
  const scope = useResolvedWorkspaceScope({
    workspaceId: workspaceId ?? null,
    enabled: sharingAllowed,
  });
  const userId = useAtomValue(userAtom)?.id;
  const entry = useCloudQuery(
    operations.getManagement,
    scope.enabled && workspaceId && sessionId && userId
      ? { workspaceId, rootSessionId: sessionId }
      : 'skip'
  );
  if (!workspaceId || !sessionId) return 'none';
  if (entry === undefined) return 'unknown';
  return entry !== null && entry.status === 'active' ? 'shared' : 'none';
}

type PendingPublication = {
  source: { runtime: WorkspaceRuntime; accountId: string | null; scopeKey: string };
  delivery?: ShareDeliveryEnvelope;
  deployment?: SessionShareView & { deploymentId: string };
  sealed?: boolean;
  prepared: PreparedSharePackage;
  requestId: string;
  uploadSecret: string;
  readerSecret: string | null;
  expected: SessionShareView | null;
};

/** Only record fields returned by both management queries and our own deployment admission. */
function shareRecordVersion(entry: SessionShareView | null | undefined): string {
  return JSON.stringify(
    entry
      ? [
          entry.shareId,
          entry.rootSessionId,
          entry.publisherUserId,
          entry.status,
          entry.revision,
          entry.credentialVersion,
          entry.currentDeploymentId,
          entry.createdAt,
          entry.updatedAt,
          entry.title,
        ]
      : entry === null
        ? null
        : 'loading'
  );
}
const selectedSetKey = (ids: readonly string[]) => JSON.stringify([...ids].sort());
const sourceMapKey = (ids: readonly { sourceId: string; conversationId: string }[]) =>
  JSON.stringify(ids.map(({ sourceId, conversationId }) => [sourceId, conversationId]).sort());

type PlaintextShareConsent = {
  runtime: WorkspaceRuntime;
  scopeKey: string;
  selectedIds: string[];
  entry: SessionShareManagement | undefined;
  recordVersion: string;
  confirmation?: {
    requestId: string;
    sessionIds: string[];
    deliveryPublicKey: string;
    deliveryXWingPublicKey?: string;
  };
};
class ShareConsentChangedError extends Error {
  constructor() {
    super('Share confirmation changed');
  }
}

/**
 * Which irreversible step is running right now.
 *
 * Only `uploading` has a byte total, so it is the only phase whose bar may show
 * a percentage; capture and the publish commit report an indeterminate bar
 * rather than an invented number.
 */
export type SharePublishPhase = 'idle' | 'capturing' | 'uploading' | 'publishing';

/** What the just-finished publication produced, so success can be shown truthfully. */
export type SharePublishResult = {
  /** Null when this device holds no credential (an update published by its owner still has one). */
  url: string | null;
  /** Only true once the clipboard write actually resolved. */
  copied: boolean;
};

/** Key the owner by account/workspace/root so an async publication cannot cross scopes. */
export function useSessionShareManagement(
  workspaceId: WorkspaceId,
  sessionId: string,
  candidateIds: string[],
  shareId?: string,
  confirmation?: {
    requestId: string;
    sessionIds: string[];
    deliveryPublicKey: string;
    deliveryXWingPublicKey?: string;
  }
) {
  const sharingAllowed = useWorkspaceFeature('sharing');
  const scope = useResolvedWorkspaceScope({ workspaceId, enabled: sharingAllowed });
  const userId = useAtomValue(userAtom)?.id;
  const store = useStore();
  useAtomValue(sessionMetaCacheAtom);
  const postHog = usePostHog();
  const actions = useSessionShareLinkActions(workspaceId);
  const queriedEntry = useCloudQuery(
    operations.getManagement,
    scope.enabled && userId && (!confirmation || shareId)
      ? { workspaceId, rootSessionId: sessionId, shareId }
      : 'skip'
  );
  // Every MCP approval owns an independent publication, never an implicit update
  // to a link already held by other readers or a credential on another device.
  const entry = confirmation && !shareId ? null : queriedEntry;
  const begin = useCloudMutation(operations.beginDeployment);
  const publish = useCloudMutation(operations.publishDeployment);
  const [selectedDraft, setSelected] = useState<string[] | null>(null);
  const [pending, setPendingState] = useState<PendingPublication | null>(null);
  const [progress, setProgress] = useState(0);
  const [phase, setPhase] = useState<SharePublishPhase>('idle');
  const [result, setResult] = useState<SharePublishResult | null>(null);
  const [plaintextConfirmation, setPlaintextConfirmation] = useState(false);
  // A human approves this exact publication scope, never a live server-selected set.
  const plaintextConsent = useRef<PlaintextShareConsent | null>(null);
  const cancelPlaintextConfirmation = () => {
    plaintextConsent.current = null;
    setPlaintextConfirmation(false);
  };
  // Publication is one uninterrupted async unit, so it must read the retry
  // credentials it just created rather than a state value from a stale render.
  const pendingRef = useRef<PendingPublication | null>(null);
  const setPending = (
    value:
      | PendingPublication
      | null
      | ((prev: PendingPublication | null) => PendingPublication | null)
  ) =>
    setPendingState((prev) => {
      const next = typeof value === 'function' ? value(prev) : value;
      pendingRef.current = next;
      return next;
    });
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => {
      controller.abort();
      plaintextConsent.current = null;
    };
  }, []);
  const selected =
    confirmation?.sessionIds ??
    selectedDraft ??
    (entry?.status === 'active' ? entry.selectedSourceIds : [sessionId]);
  const selectionAvailable = (ids: readonly string[], candidates: readonly string[]) => {
    const currentMeta = Object.values(store.get(sessionMetaCacheAtom));
    return (
      ids.includes(sessionId) &&
      ids.length > 0 &&
      new Set(ids).size === ids.length &&
      ids.every((id) => candidates.includes(id) && currentMeta.some((session) => session.id === id))
    );
  };
  const canCapture = entry !== undefined && selectionAvailable(selected, candidateIds);
  // Consent scope is what the human approved, which excludes shareId: on a
  // request card it is `request.shareId`, a publication output that flips to the
  // share our own beginDeployment created while the upload is still running.
  // Manual editors key their mount by shareId, so it cannot drift there either.
  const publicationScopeKey = JSON.stringify([
    workspaceId,
    sessionId,
    userId,
    selectedSetKey(selected),
    confirmation?.requestId,
    confirmation?.deliveryPublicKey,
    confirmation?.deliveryXWingPublicKey,
  ]);
  const currentPublication = useRef({ scopeKey: '', entry, candidateIds, selected });
  currentPublication.current = {
    scopeKey: publicationScopeKey,
    entry,
    candidateIds: [...candidateIds],
    selected: [...selected],
  };
  const assertConsent = (consent?: PlaintextShareConsent, value?: PendingPublication) => {
    if (!consent) return;
    const current = currentPublication.current;
    const unchangedSources =
      selectedSetKey(current.entry?.selectedSourceIds ?? []) ===
        selectedSetKey(consent.entry?.selectedSourceIds ?? []) &&
      sourceMapKey(current.entry?.sourceIds ?? []) === sourceMapKey(consent.entry?.sourceIds ?? []);
    // Admission can itself create/update the management row. A fresh share has
    // no published source mapping, even when it replaces a revoked share. Derived
    // permissions are not scope identity; the server authorizes each mutation.
    const previousPublication = value?.expected ? consent.entry : null;
    const ownAdmission =
      value?.deployment &&
      current.entry != null &&
      shareRecordVersion(current.entry) === shareRecordVersion(value.deployment) &&
      [
        selectedSetKey(previousPublication?.selectedSourceIds ?? []),
        selectedSetKey(consent.selectedIds),
      ].includes(selectedSetKey(current.entry.selectedSourceIds)) &&
      [
        sourceMapKey(previousPublication?.sourceIds ?? []),
        sourceMapKey(value.prepared.sourceIds),
      ].includes(sourceMapKey(current.entry.sourceIds));
    // The shareId our own deployment assigned also activates this hook's
    // management query on a request card; while that row is still loading there
    // is nothing external to compare, and the next checkpoint rechecks the
    // resolved record. Any other unobserved or foreign record still throws.
    const ownQueryWarmup =
      current.entry === undefined &&
      value?.deployment != null &&
      value.deployment.shareId === shareId;
    if (
      consent.runtime !== store.get(activeWorkspaceRuntimeAtom) ||
      consent.scopeKey !== publicationScopeKey ||
      consent.scopeKey !== current.scopeKey ||
      !scope.enabled ||
      store.get(userAtom)?.id !== userId ||
      (current.entry === undefined && !ownQueryWarmup) ||
      !selectionAvailable(current.selected, current.candidateIds) ||
      (!(shareRecordVersion(current.entry) === consent.recordVersion && unchangedSources) &&
        !ownAdmission &&
        !ownQueryWarmup)
    )
      throw new ShareConsentChangedError();
  };
  const conflict =
    !!pending &&
    !(pending.deployment && entry?.currentDeploymentId === pending.deployment.deploymentId) &&
    (pending.expected?.shareId !== (entry?.status === 'active' ? entry.shareId : undefined) ||
      pending.expected?.revision !== (entry?.status === 'active' ? entry.revision : undefined));
  /** Freeze once before upload; retain the package and keys for retries. */
  const capture = async (consent?: PlaintextShareConsent): Promise<PendingPublication> => {
    assertConsent(consent);
    const runtime = consent?.runtime ?? store.get(activeWorkspaceRuntimeAtom),
      token = store.get(authTokenAtom);
    if (!runtime || runtime.workspaceId !== workspaceId || !token || !lifetime.current)
      throw new Error('Share source unavailable');
    const captureIds = consent?.selectedIds ?? selected;
    const captureEntry = consent ? consent.entry : entry;
    const byId = new Map(
      Object.values(store.get(sessionMetaCacheAtom)).map((session) => [
        session.id as string,
        session,
      ])
    );
    const sessions = captureIds.map((id) => byId.get(id)).filter((s): s is SessionMeta => !!s);
    if (sessions.length !== captureIds.length || !captureIds.includes(sessionId))
      throw new Error('Share source unavailable');
    const signal = AbortSignal.any([lifetime.current.signal, AbortSignal.timeout(120_000)]);
    setPhase('capturing');
    const prepared = await captureSessionShare({
      runtime,
      token,
      sessions,
      rootSessionId: sessionId,
      previousSourceIds: confirmation ? undefined : captureEntry?.sourceIds,
      signal,
    }).catch((error: unknown) => {
      signal.throwIfAborted();
      throw error;
    });
    signal.throwIfAborted();
    assertConsent(consent);
    const expected = !confirmation && captureEntry?.status === 'active' ? captureEntry : null;
    const value: PendingPublication = {
      source: { runtime, accountId: userId ?? null, scopeKey: publicationScopeKey },
      prepared,
      expected,
      requestId: crypto.randomUUID(),
      uploadSecret: createSessionShareSecret(),
      readerSecret: expected ? null : createSessionShareSecret(),
    };
    setPending(value);
    return value;
  };
  /** Upload the frozen bytes and commit the deployment. Safe to call again after a failure. */
  const publishPrepared = async (
    value: PendingPublication,
    setStage: (stage: ShareActionStage) => void,
    consent?: PlaintextShareConsent
  ) => {
    setStage('prepare');
    if (!lifetime.current) throw new Error('Share confirmation changed');
    const { expected, prepared, uploadSecret, readerSecret, requestId } = value;
    const requestConfirmation = consent ? consent.confirmation : confirmation;
    const assertSource = () => {
      if (
        value.source.runtime !== store.get(activeWorkspaceRuntimeAtom) ||
        value.source.accountId !== (store.get(userAtom)?.id ?? null) ||
        value.source.scopeKey !== currentPublication.current.scopeKey
      )
        throw new ShareConsentChangedError();
      lifetime.current!.signal.throwIfAborted();
    };
    const admitSource = async () => {
      await value.source.runtime.waitForContentAdmission?.(lifetime.current!.signal);
      await value.source.runtime.admitSend?.();
      assertSource();
    };
    await admitSource();
    assertConsent(consent, value);
    if (requestConfirmation && !value.delivery) {
      const secret = readerSecret ?? (expected && actions.secretFor(expected));
      if (!secret) throw new Error('Share credential unavailable');
      const origin = new URL(
        createSessionShareUrl('validation', secret, import.meta.env.VITE_SESSION_SHARE_ORIGIN)
      ).origin;
      // Version 2 (X-Wing) when the CLI offered its key and this client has WebAssembly.
      value.delivery = await encryptShareDeliveryForRequest(
        requestConfirmation,
        requestConfirmation.requestId,
        origin,
        secret,
        xwingSealedBoxPort
      );
    }
    setPhase('uploading');
    setProgress(0);
    let deployment = value.deployment;
    if (!deployment) {
      const credentialHash = readerSecret ? await hashSessionShareSecret(readerSecret) : undefined;
      const uploadCredentialHash = await hashSessionShareSecret(uploadSecret);
      // These hashes and capture can yield; validate immediately before the first plaintext egress.
      await admitSource();
      assertConsent(consent, value);
      deployment = await begin({
        workspaceId,
        rootSessionId: sessionId,
        shareId: expected?.shareId,
        expectedRevision: expected?.revision,
        credentialHash,
        uploadCredentialHash,
        requestId,
        confirmationRequestId: requestConfirmation?.requestId,
        delivery: value.delivery,
        manifest: prepared.manifest,
        sourceIds: prepared.sourceIds,
      });
    }
    value.deployment = deployment;
    setPending((current) =>
      current?.requestId === requestId ? { ...current, deployment } : current
    );
    lifetime.current.signal.throwIfAborted();
    if (readerSecret) actions.persistBeforePublish(deployment, readerSecret);
    assertConsent(consent, value);
    if (!value.sealed) {
      await admitSource();
      assertConsent(consent, value);
      setStage('upload');
      await uploadPreparedShare({
        origin: import.meta.env.VITE_SERVER_URL,
        deploymentId: deployment.deploymentId,
        secret: uploadSecret,
        prepared,
        signal: lifetime.current.signal,
        onProgress: (uploaded, total) =>
          setProgress(total ? Math.round((uploaded / total) * 100) : 100),
      });
      value.sealed = true;
      setPending((current) =>
        current?.requestId === requestId ? { ...current, sealed: true } : current
      );
    }
    lifetime.current.signal.throwIfAborted();
    if (readerSecret) actions.persistBeforePublish(deployment, readerSecret);
    assertConsent(consent, value);
    setStage('publish');
    setPhase('publishing');
    await admitSource();
    assertConsent(consent, value);
    const updated = await publish({ deploymentId: deployment.deploymentId });
    // A new link (not an update of an existing one) is a created share.
    if (readerSecret)
      capturePostHogEvent(postHog, 'share/created', {
        child_session_count: Math.max(0, prepared.sourceIds.length - 1),
        source: confirmation ? 'mcp' : 'ui',
      });
    if (lifetime.current.signal.aborted) return;
    // Auto-copy is a convenience, never a claim: only a resolved write counts.
    const url = actions.linkFor(updated);
    let copied = false;
    if (url) {
      try {
        await copyTextToClipboard(url);
        copied = true;
      } catch {
        copied = false;
      }
    }
    if (lifetime.current.signal.aborted) return;
    setResult({ url, copied });
    setPending(null);
    setSelected(null);
    setProgress(0);
  };
  /** One human action: freeze if needed, then upload and commit. */
  const publishNow = (consent?: PlaintextShareConsent) =>
    actions.run(async (setStage) => {
      try {
        if (!canCapture) throw new Error('Share source unavailable');
        assertConsent(consent, pendingRef.current ?? undefined);
        const existing = pendingRef.current;
        if (
          consent &&
          existing &&
          selectedSetKey(existing.prepared.sourceIds.map(({ sourceId }) => sourceId)) !==
            selectedSetKey(consent.selectedIds)
        )
          throw new ShareConsentChangedError();
        if (existing && conflict) throw new Error('Share confirmation changed');
        if (!existing && entry?.status === 'draft' && entry.canManage) {
          // The draft's upload credentials are gone, so it can only be discarded.
          // The server refuses a second deployment until it is revoked.
          setStage('revoke');
          await actions.revokeDeployment(entry);
        }
        setStage('capture');
        await publishPrepared(existing ?? (await capture(consent)), setStage, consent);
      } catch (failure) {
        if (failure instanceof ShareConsentChangedError) setPending(null);
        throw failure;
      } finally {
        setPhase('idle');
      }
    });
  const shareLink = entry ? actions.linkFor(entry) : null;
  return {
    entry,
    selected,
    plaintextConfirmation,
    hasPending: pending !== null,
    conflict,
    progress,
    phase,
    result,
    /** The current bearer link when this device can rebuild it, else null. */
    shareLink: result?.url ?? shareLink,
    canCapture,
    busy: actions.busy,
    error: actions.error,
    notice: actions.notice,
    hasSecret: !!entry && !!actions.secretFor(entry),
    onSelect(ids: string[]) {
      if (!actions.busy && !confirmation) {
        cancelPlaintextConfirmation();
        setSelected(ids);
        setPending(null);
      }
    },
    onPublish: () => {
      const runtime = store.get(activeWorkspaceRuntimeAtom);
      if (runtime?.workspaceId === workspaceId && runtime.contentMode === 'e2ee') {
        if (
          !actions.busy &&
          canCapture &&
          currentPublication.current.scopeKey === publicationScopeKey
        ) {
          plaintextConsent.current = {
            runtime,
            scopeKey: currentPublication.current.scopeKey,
            selectedIds: [...selected],
            entry: structuredClone(entry),
            recordVersion: shareRecordVersion(entry),
            confirmation: confirmation ? structuredClone(confirmation) : undefined,
          };
          setPlaintextConfirmation(true);
        }
        return Promise.resolve();
      }
      return publishNow();
    },
    onConfirmPlaintextPublish: () => {
      const consent = plaintextConsent.current;
      cancelPlaintextConfirmation();
      if (!consent) return Promise.resolve();
      return publishNow(consent);
    },
    onCancelPlaintextPublish: cancelPlaintextConfirmation,
    onDiscard: () => {
      cancelPlaintextConfirmation();
      setPending(null);
    },
    onCopy: () =>
      result
        ? actions.run(async () => {
            if (!result.url) throw new Error('Share credential unavailable');
            await copyTextToClipboard(result.url);
            capturePostHogEvent(postHog, 'share/link_copied');
            setResult((value) => (value ? { ...value, copied: true } : value));
          }, 'copy')
        : entry && actions.copy(entry),
    onReset: () => entry && actions.reset(entry),
    onRevoke: () =>
      entry &&
      actions.revoke(entry).then(() => {
        setResult(null);
      }),
  };
}
