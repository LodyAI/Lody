import type { AgentSelection } from '@/components/shared';
import {
  applyAcpSessionUserConfigEdit,
  EMPTY_ACP_SESSION_USER_CONFIG_EDITS,
  fenceAcpSessionUserEdits,
  type AcpSessionConfigEdit,
  type AcpSessionConfigEditModelContext,
  type AcpSessionConfigPreferences,
  type AcpSessionUserConfigEdits,
} from '@/lib/acp-session-config-selection';
import { atom } from 'jotai';
import { atomFamily } from 'jotai/utils';
import {
  SESSION_FILE_MAX_COUNT,
  type AgentRoleId,
  type ForkedConversationContext,
  type SessionFilePayload,
  type SessionId,
  type SessionImagePayload,
} from '@lody/shared';
import type { SessionFileTransferPhase } from '@/lib/session-file-upload';

/**
 * In-memory chat-landing draft state that must outlive the landing route's
 * unmount. The prompt text already survives through
 * `chatLandingSessionStateAtomFamily`; attachments and the reserved draft
 * session id used to live in component state, so navigating to another tab and
 * back silently dropped them (#242).
 *
 * Deliberately NOT `atomWithStorage`: a preview `blob:` URL and an in-flight
 * upload's `AbortController` cannot be serialized. Surviving a route unmount is
 * the whole requirement — losing a draft attachment when the app restarts is
 * expected.
 */

// Privacy follows the draft across navigation. A failed private start must
// never silently turn a retry into a team conversation.
export const privateDraftAtomFamily = atomFamily((_key: string) => atom<string | null>(null));
export const firstChatIntentAtom = atom<(AgentSelection & { workspaceId: string }) | null>(null);
// 'setup' targets only the one draft setup opened; workspace defaults stay untouched.
export const draftAgentChoiceAtomFamily = atomFamily((_draftKey: string) =>
  atom<{ kind: 'setup'; target: AgentSelection } | { kind: 'manual' } | null>(null)
);

export type PendingAttachmentSource = 'paste' | 'drop' | 'picker' | 'restored';

export type PendingImage = {
  localId: string;
  previewUrl: string;
  /** False when `previewUrl` is borrowed from `session-image-cache` and must not be revoked. */
  ownsPreviewUrl?: boolean;
  file: File;
  source?: PendingAttachmentSource;
  status: 'draft' | 'uploading' | 'uploaded' | 'failed';
  progress: number;
  error?: string;
  uploaded?: SessionImagePayload;
  localAttachment?: Extract<import('@lody/shared').SessionInputBlock, { type: 'local_attachment' }>;
  abort?: AbortController;
};

export type PendingFile = {
  localId: string;
  file: File;
  source?: PendingAttachmentSource;
  status: 'draft' | SessionFileTransferPhase | 'uploaded' | 'failed';
  progress: number;
  error?: string;
  uploaded?: SessionFilePayload;
  /** Set on the one file holding a conversation the next Session forks as text. */
  forkContext?: ForkedConversationContext;
  localAttachment?: Extract<import('@lody/shared').SessionInputBlock, { type: 'local_attachment' }>;
  abort?: AbortController;
};

/**
 * The one home for a landing draft's complete scope. Attachments are
 * uploaded into a specific workspace — an `imageId`/`fileId` from one workspace
 * cannot be attached to a session in another — and prompt text must not appear
 * in another workspace either, so every part uses this workspace-scoped key.
 *
 * Keyed on the workspace SLUG rather than the resolved id: the slug is a route
 * param that is stable for the whole mount, while `useResolvedWorkspaceScope()`
 * reports `null` until the workspace resolves. A key that flips mid-mount would
 * strand whatever was added before it settled.
 *
 * `stateKey` identifies the user and landing surface. An alternate landing
 * surface may suffix it so it does not clobber the main draft. Pass that, not a
 * raw user id, or a suffixed surface would share this scope with the main landing.
 */
export const buildChatLandingDraftKey = (stateKey: string | null, workspaceSlug: string): string =>
  `${stateKey ?? 'anonymous'}:${workspaceSlug}`;

/** A landing embedded outside the new-chat page (Today's "Convert to task" dialog). */
export type ChatLandingSurface = 'today-convert';

/**
 * The draft key of an alternate landing surface. The owner is resolved the
 * same way as the page's (`userAtom.id`, else the encrypted account id), and
 * the surface rides on it after a `#`, which never appears in the page's
 * `<owner>:<slug>` shape — including the anonymous case, where passing
 * `null` straight to `buildChatLandingDraftKey` would collide with the page.
 */
export const buildChatLandingSurfaceDraftKey = (
  owner: string | null | undefined,
  surface: ChatLandingSurface,
  workspaceSlug: string
): string => buildChatLandingDraftKey(`${owner ?? 'anonymous'}#${surface}`, workspaceSlug);

export const chatLandingPendingImagesAtomFamily = atomFamily((_draftKey: string) =>
  atom<PendingImage[]>([])
);

export const chatLandingPendingFilesAtomFamily = atomFamily((_draftKey: string) =>
  atom<PendingFile[]>([])
);

/** Draft key of a landing that must show its composer; mobile keeps it in a sheet. */
export const chatLandingOpenRequestAtom = atom<string | null>(null);

/**
 * Attach a forked conversation to a landing draft. A new Session forks from one
 * conversation, so this replaces an earlier fork and keeps everything else the
 * user has drafted. Returns false when the draft has no room for another file.
 */
export const attachForkedConversationAtom = atom(
  null,
  (
    get,
    set,
    fork: { draftKey: string; localId: string; file: File; context: ForkedConversationContext }
  ): boolean => {
    const filesAtom = chatLandingPendingFilesAtomFamily(fork.draftKey);
    const others = get(filesAtom).filter((entry) => !entry.forkContext);
    if (others.length >= SESSION_FILE_MAX_COUNT) return false;
    set(filesAtom, [
      {
        localId: fork.localId,
        file: fork.file,
        status: 'draft',
        progress: 0,
        forkContext: fork.context,
      },
      ...others,
    ]);
    set(chatLandingOpenRequestAtom, fork.draftKey);
    return true;
  }
);

export const chatLandingDraftSessionIdAtomFamily = atomFamily((_draftKey: string) =>
  atom<SessionId | null>(null)
);

export type ChatLandingAgentRoleDraft =
  | { readonly kind: 'cleared' }
  | { readonly kind: 'selected'; readonly roleId: AgentRoleId; readonly token: number };

export type ChatLandingRunConfigTargetDraft = {
  readonly preferenceRevision: string | null;
  readonly edits: AcpSessionUserConfigEdits;
};

export type ChatLandingRunConfigDraft = {
  /** Unsent per-target run-config edits keyed by `${machineId}:${agentId}`. */
  readonly byTarget: Readonly<Record<string, ChatLandingRunConfigTargetDraft>>;
  /** Absent until initialized (restores workspace default); `'cleared'` or `'selected'` once explicit. */
  readonly role?: ChatLandingAgentRoleDraft;
};

const EMPTY_CHAT_LANDING_RUN_CONFIG_DRAFT: ChatLandingRunConfigDraft = {
  byTarget: {},
};

let chatLandingRoleTokenSeq = 0;

/**
 * Pure read-phase fencing for a landing target's unsent edits.
 *
 * INVARIANT: Never mutate `chatLandingRunConfigDraftsAtom` on a revision
 * mismatch during render — transient remount frames (`targetKey === null` or
 * Role catalog still hydrating) must not wipe stored edits.
 */
export const readChatLandingRunConfigEdits = (
  draft: ChatLandingRunConfigDraft | undefined,
  targetKey: string | null,
  options: {
    preferenceRevision: string;
    preserveUnsentUserEdits: boolean;
    preferences: AcpSessionConfigPreferences;
  }
): AcpSessionUserConfigEdits => {
  const entry = targetKey ? draft?.byTarget[targetKey] : undefined;
  if (!entry) return EMPTY_ACP_SESSION_USER_CONFIG_EDITS;
  if (entry.preferenceRevision === options.preferenceRevision) return entry.edits;
  return fenceAcpSessionUserEdits(entry.edits, {
    targetChanged: false,
    preserveUnsentUserEdits: options.preserveUnsentUserEdits,
    preferences: options.preferences,
  });
};

/**
 * In-memory run-config drafts for unsent Chat Landing sessions, keyed by
 * `chatLandingDraftKey` (`<owner>:<workspaceSlug>` or `<owner>#<surface>:<workspaceSlug>`).
 * Kept separate from `sessionRunConfigDraftsAtom` (whose entries are probed as
 * persisted session docs) and mutated solely through `updateChatLandingRunConfigDraftAtom`.
 */
export const chatLandingRunConfigDraftsAtom = atom<ReadonlyMap<string, ChatLandingRunConfigDraft>>(
  new Map()
);

export type ChatLandingRunConfigDraftAction =
  | {
      type: 'edit';
      draftKey: string;
      targetKey: string;
      preferenceRevision: string;
      preserveUnsentUserEdits: boolean;
      preferences: AcpSessionConfigPreferences;
      edit: AcpSessionConfigEdit;
      modelContext: AcpSessionConfigEditModelContext;
    }
  | {
      type: 'select-role';
      draftKey: string;
      roleId: AgentRoleId;
      targetKey: string;
    }
  | {
      type: 'clear-role';
      draftKey: string;
      clearTargetKey?: string;
    }
  | {
      type: 'clear-draft';
      draftKey: string;
      preserveRole?: boolean;
    }
  | {
      type: 'clear-all';
    };

export const updateChatLandingRunConfigDraftAtom = atom(
  null,
  (get, set, action: ChatLandingRunConfigDraftAction) => {
    const current = get(chatLandingRunConfigDraftsAtom);
    if (action.type === 'clear-all') {
      if (current.size > 0) set(chatLandingRunConfigDraftsAtom, new Map());
      return;
    }
    const existing = current.get(action.draftKey);
    const next = new Map(current);
    switch (action.type) {
      case 'edit': {
        const base = existing ?? EMPTY_CHAT_LANDING_RUN_CONFIG_DRAFT;
        const prevEdits = readChatLandingRunConfigEdits(base, action.targetKey, action);
        const nextEdits = applyAcpSessionUserConfigEdit(
          prevEdits,
          action.edit,
          action.modelContext
        );
        next.set(action.draftKey, {
          ...base,
          byTarget: {
            ...base.byTarget,
            [action.targetKey]: {
              preferenceRevision: action.preferenceRevision,
              edits: nextEdits,
            },
          },
        });
        break;
      }
      case 'select-role': {
        const base = existing ?? EMPTY_CHAT_LANDING_RUN_CONFIG_DRAFT;
        const { [action.targetKey]: _clearedTarget, ...restTargets } = base.byTarget;
        chatLandingRoleTokenSeq += 1;
        next.set(action.draftKey, {
          byTarget: restTargets,
          role: { kind: 'selected', roleId: action.roleId, token: chatLandingRoleTokenSeq },
        });
        break;
      }
      case 'clear-role': {
        const base = existing ?? EMPTY_CHAT_LANDING_RUN_CONFIG_DRAFT;
        const nextTargets = action.clearTargetKey
          ? Object.fromEntries(
              Object.entries(base.byTarget).filter(([key]) => key !== action.clearTargetKey)
            )
          : base.byTarget;
        next.set(action.draftKey, {
          byTarget: nextTargets,
          role: { kind: 'cleared' },
        });
        break;
      }
      case 'clear-draft': {
        if (!existing) return;
        if (action.preserveRole && existing.role !== undefined) {
          if (Object.keys(existing.byTarget).length === 0) return;
          next.set(action.draftKey, { byTarget: {}, role: existing.role });
        } else {
          next.delete(action.draftKey);
        }
        break;
      }
    }
    set(chatLandingRunConfigDraftsAtom, next);
  }
);
