import {
  CODE_COLLAB_LIMITS,
  CODE_COLLAB_V2_TEXT_LIMITS,
  encodeSessionFilePath,
  type SessionFileRoot,
} from '@lody/shared';
import { resolveProjectFileTarget } from '@/session/worktree/project-member-access';
import { applyPatch, parsePatch, reversePatch } from 'diff';
import fs from 'fs';

import type { AcpStandardDiffBlockEvidence } from '@/lib/acp/history';
import type { CodeCollabV2DiffStoreEvent } from './code-collab-v2-diff-store';

export type CodeCollabV2PendingDiffStoreEvent = CodeCollabV2DiffStoreEvent & {
  /**
   * `standard-null` follows ACP semantics for creation, but some adapters have reported
   * `oldText: null` before later sending a real replacement. Let later strong evidence repair it.
   */
  readonly oldTextEvidence: 'strong' | 'standard-null';
};

export type CodeCollabV2WriteTextFileEvidence = {
  readonly path: string;
  readonly oldText: string | null;
  readonly newText: string;
};

export type CodeCollabV2ResolvedEvidencePath = {
  readonly absolutePath: string;
  readonly relativePath: string;
};

export type NormalizeStandardDiffEvidenceInput = {
  readonly workspaceRoot: string;
  readonly fileRoots?: readonly SessionFileRoot[];
  readonly diff: AcpStandardDiffBlockEvidence;
  readonly readCurrentText?: (absolutePath: string) => Promise<string | null>;
};

export function pendingEventFromWriteTextFileEvidence(
  evidence: CodeCollabV2WriteTextFileEvidence
): CodeCollabV2PendingDiffStoreEvent {
  return {
    path: evidence.path,
    oldText: evidence.oldText,
    newText: evidence.newText,
    oldTextEvidence: 'strong',
  };
}

export async function pendingEventFromStandardDiffEvidence(
  input: NormalizeStandardDiffEvidenceInput
): Promise<CodeCollabV2PendingDiffStoreEvent | null> {
  const resolved = resolveCodeCollabV2EvidencePath(
    input.workspaceRoot,
    input.diff.path,
    input.fileRoots
  );
  if (!resolved) {
    return null;
  }

  const readCurrentText = input.readCurrentText ?? readUtf8TextIfExists;
  const currentText = await readCurrentText(resolved.absolutePath);

  if (input.diff.oldText === null) {
    if (currentText !== null && currentText !== input.diff.newText) {
      return null;
    }
    return {
      path: resolved.absolutePath,
      oldText: null,
      newText: currentText ?? input.diff.newText,
      oldTextEvidence: 'standard-null',
    };
  }

  if (currentText === null) {
    return null;
  }

  if (input.diff.newText === currentText) {
    return {
      path: resolved.absolutePath,
      oldText: input.diff.oldText,
      newText: currentText,
      oldTextEvidence: 'strong',
    };
  }

  const reconstructedOldText = reconstructOldTextFromSingleReplacement({
    currentText,
    oldFragment: input.diff.oldText,
    newFragment: input.diff.newText,
  });
  if (reconstructedOldText === null) {
    return null;
  }

  return {
    path: resolved.absolutePath,
    oldText: reconstructedOldText,
    newText: currentText,
    oldTextEvidence: 'strong',
  };
}

export type AgentEditEvidenceForDiffStore = {
  readonly path: string;
  readonly changeType: 'update' | 'add' | 'delete';
  readonly unifiedDiff?: string | undefined;
  readonly movePath?: string | undefined;
  readonly fullNewText?: string | undefined;
  readonly contentOldText?: string | undefined;
  readonly contentNewText?: string | undefined;
  readonly oldString?: string | undefined;
  readonly newString?: string | undefined;
};

export type AgentEditLatestText =
  | { readonly status: 'tracked'; readonly text: string | null }
  | { readonly status: 'too_large'; readonly rawBytes: number }
  | { readonly status: 'untracked' };

export type PendingAgentEditBatchFailure = {
  readonly path: string;
  readonly changeType: 'update' | 'add' | 'delete';
  readonly latestTextStatus: AgentEditLatestText['status'];
};

export type PendingAgentEditBatchResult =
  | { readonly ok: true; readonly events: readonly CodeCollabV2PendingDiffStoreEvent[] }
  | { readonly ok: false; readonly failure: PendingAgentEditBatchFailure };

/**
 * Build a diff-store event for an edit-tool change (Codex `apply_patch` et al) that bypasses
 * `fs/write_text_file` and standard ACP diff blocks. `newText` is the file's CURRENT content;
 * `oldText` is resolved in priority order — verified agent-reported pre-image, unified git patch
 * reverse-apply, single-fragment reverse, then CHAINING from the previous recorded state for this
 * path (`latestText`). Missing pre-image for a first-seen update is not recoverable at this layer;
 * returning a synthetic `old === new` event would persist a fake +0/-0 turn diff and hide capture loss.
 */
export async function pendingEventFromAgentEditEvidence(input: {
  readonly workspaceRoot: string;
  readonly fileRoots?: readonly SessionFileRoot[];
  readonly edit: AgentEditEvidenceForDiffStore;
  readonly latestText: AgentEditLatestText;
  readonly readCurrentText?: (absolutePath: string) => Promise<string | null>;
}): Promise<CodeCollabV2PendingDiffStoreEvent | null> {
  const resolved = resolveCodeCollabV2EvidencePath(
    input.workspaceRoot,
    input.edit.path,
    input.fileRoots
  );
  if (!resolved) {
    return null;
  }
  const readCurrentText = input.readCurrentText ?? readUtf8TextIfExists;
  const newText =
    input.edit.changeType === 'delete' ? null : await readCurrentText(resolved.absolutePath);
  // An update/add whose file we cannot read (deleted out from under us, binary, etc.) carries
  // no usable new side — skip rather than record a bogus event.
  if (newText === null && input.edit.changeType !== 'delete') {
    return null;
  }

  const old = resolveAgentEditOldText({
    edit: input.edit,
    currentText: newText,
    latestText: input.latestText,
  });
  if (!old) {
    return null;
  }

  return {
    path: resolved.absolutePath,
    oldText: old.text,
    newText,
    oldTextEvidence: old.evidence,
  };
}

type ResolvedBatchEditStep =
  | {
      readonly kind: 'in_place';
      readonly edit: AgentEditEvidenceForDiffStore;
      readonly resolved: CodeCollabV2ResolvedEvidencePath;
      readonly changeType: 'update' | 'add' | 'delete';
    }
  | {
      readonly kind: 'move';
      readonly edit: AgentEditEvidenceForDiffStore;
      readonly oldResolved: CodeCollabV2ResolvedEvidencePath;
      readonly newResolved: CodeCollabV2ResolvedEvidencePath;
    };

/**
 * Convert an ordered turn batch of edit-tool evidences into start-of-turn -> end-of-turn
 * diff-store events by walking edits in reverse against the final on-disk file texts.
 */
export async function pendingEventsFromAgentEditEvidenceBatch(input: {
  readonly workspaceRoot: string;
  readonly fileRoots?: readonly SessionFileRoot[];
  readonly coveredRelativePaths?: ReadonlySet<string>;
  readonly edits: readonly AgentEditEvidenceForDiffStore[];
  readonly getLatestText: (relativePath: string) => Promise<AgentEditLatestText>;
  readonly readCurrentText?: (absolutePath: string) => Promise<string | null>;
  readonly signal?: AbortSignal;
}): Promise<PendingAgentEditBatchResult> {
  const { workspaceRoot, fileRoots, coveredRelativePaths, edits, getLatestText, signal } = input;
  const readCurrentText = input.readCurrentText ?? readUtf8TextIfExists;

  const steps: ResolvedBatchEditStep[] = [];
  const pathMeta = new Map<
    string,
    {
      readonly resolved: CodeCollabV2ResolvedEvidencePath;
      readonly lastEdit: AgentEditEvidenceForDiffStore;
      readonly endsDeleted: boolean;
    }
  >();

  for (const edit of edits) {
    const resolvedPath = resolveCodeCollabV2EvidencePath(workspaceRoot, edit.path, fileRoots);
    const resolvedMove = edit.movePath
      ? resolveCodeCollabV2EvidencePath(workspaceRoot, edit.movePath, fileRoots)
      : null;

    if (edit.movePath) {
      if (resolvedPath && resolvedMove && resolvedPath.relativePath !== resolvedMove.relativePath) {
        steps.push({
          kind: 'move',
          edit,
          oldResolved: resolvedPath,
          newResolved: resolvedMove,
        });
        pathMeta.set(resolvedPath.relativePath, {
          resolved: resolvedPath,
          lastEdit: { ...edit, changeType: 'delete' },
          endsDeleted: true,
        });
        pathMeta.set(resolvedMove.relativePath, {
          resolved: resolvedMove,
          lastEdit: { ...edit, path: edit.movePath, changeType: 'add' },
          endsDeleted: false,
        });
        continue;
      }
      if (!resolvedPath && resolvedMove) {
        const addedEdit: AgentEditEvidenceForDiffStore = {
          ...edit,
          path: edit.movePath,
          movePath: undefined,
          changeType: 'add',
        };
        steps.push({
          kind: 'in_place',
          edit: addedEdit,
          resolved: resolvedMove,
          changeType: 'add',
        });
        pathMeta.set(resolvedMove.relativePath, {
          resolved: resolvedMove,
          lastEdit: addedEdit,
          endsDeleted: false,
        });
        continue;
      }
      if (resolvedPath && !resolvedMove) {
        const deletedEdit: AgentEditEvidenceForDiffStore = {
          ...edit,
          movePath: undefined,
          changeType: 'delete',
        };
        steps.push({
          kind: 'in_place',
          edit: deletedEdit,
          resolved: resolvedPath,
          changeType: 'delete',
        });
        pathMeta.set(resolvedPath.relativePath, {
          resolved: resolvedPath,
          lastEdit: deletedEdit,
          endsDeleted: true,
        });
        continue;
      }
    }

    if (!resolvedPath) {
      continue;
    }
    steps.push({
      kind: 'in_place',
      edit,
      resolved: resolvedPath,
      changeType: edit.changeType,
    });
    pathMeta.set(resolvedPath.relativePath, {
      resolved: resolvedPath,
      lastEdit: edit,
      endsDeleted: edit.changeType === 'delete',
    });
  }

  let hasUncoveredPath = false;
  for (const relPath of pathMeta.keys()) {
    if (!coveredRelativePaths?.has(relPath)) {
      hasUncoveredPath = true;
      break;
    }
  }
  if (!hasUncoveredPath) {
    return { ok: true, events: [] };
  }

  const finalTextByPath = new Map<string, string | null>();
  const unreadablePaths = new Set<string>();
  const diskReadCache = new Map<string, Promise<string | null>>();
  const readOnce = (absolutePath: string): Promise<string | null> => {
    let pending = diskReadCache.get(absolutePath);
    if (!pending) {
      pending = readCurrentText(absolutePath);
      diskReadCache.set(absolutePath, pending);
    }
    return pending;
  };

  for (const [relPath, meta] of pathMeta) {
    if (meta.endsDeleted) {
      finalTextByPath.set(relPath, null);
      continue;
    }
    signal?.throwIfAborted();
    const text = await readOnce(meta.resolved.absolutePath);
    if (text === null) {
      unreadablePaths.add(relPath);
    } else {
      finalTextByPath.set(relPath, text);
    }
  }

  const cursor = new Map<
    string,
    { readonly resolved: true; readonly text: string | null } | { readonly resolved: false }
  >();
  for (const [relPath] of pathMeta) {
    if (unreadablePaths.has(relPath)) {
      cursor.set(relPath, { resolved: false });
    } else {
      cursor.set(relPath, { resolved: true, text: finalTextByPath.get(relPath) ?? null });
    }
  }

  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i]!;
    if (step.kind === 'move') {
      const oldRel = step.oldResolved.relativePath;
      const newRel = step.newResolved.relativePath;
      const afterNew = cursor.get(newRel);
      if (afterNew?.resolved && typeof afterNew.text === 'string') {
        const beforeOld = reconstructMovePreImage(step.edit, afterNew.text);
        cursor.set(
          oldRel,
          beforeOld !== null ? { resolved: true, text: beforeOld } : { resolved: false }
        );
      } else {
        cursor.set(oldRel, { resolved: false });
      }
      cursor.set(newRel, { resolved: true, text: null });
      continue;
    }

    const relPath = step.resolved.relativePath;
    if (step.changeType === 'add') {
      cursor.set(relPath, { resolved: true, text: null });
      continue;
    }

    if (step.changeType === 'delete') {
      const before = reconstructDeletePreImage(step.edit);
      cursor.set(relPath, before !== null ? { resolved: true, text: before } : { resolved: false });
      continue;
    }

    const after = cursor.get(relPath);
    if (after?.resolved && typeof after.text === 'string') {
      const before = reconstructUpdatePreImage(step.edit, after.text);
      cursor.set(relPath, before !== null ? { resolved: true, text: before } : { resolved: false });
    } else {
      cursor.set(relPath, { resolved: false });
    }
  }

  const events: CodeCollabV2PendingDiffStoreEvent[] = [];
  for (const [relPath, meta] of pathMeta) {
    if (coveredRelativePaths?.has(relPath)) {
      continue;
    }
    signal?.throwIfAborted();
    if (!meta.endsDeleted && unreadablePaths.has(relPath)) {
      return {
        ok: false,
        failure: {
          path: meta.lastEdit.path,
          changeType: meta.lastEdit.changeType,
          latestTextStatus: 'untracked',
        },
      };
    }
    const newText = meta.endsDeleted ? null : (finalTextByPath.get(relPath) ?? null);
    const preImage = cursor.get(relPath);
    let oldText: string | null;
    if (preImage?.resolved) {
      oldText = preImage.text;
    } else {
      const latestText = await getLatestText(relPath);
      signal?.throwIfAborted();
      if (latestText.status !== 'tracked') {
        return {
          ok: false,
          failure: {
            path: meta.lastEdit.path,
            changeType: meta.lastEdit.changeType,
            latestTextStatus: latestText.status,
          },
        };
      }
      oldText = latestText.text;
    }
    events.push({
      path: meta.resolved.absolutePath,
      oldText,
      newText,
      oldTextEvidence: 'strong',
    });
  }

  return { ok: true, events };
}

function reconstructVerifiedContentOldText(
  edit: AgentEditEvidenceForDiffStore,
  currentText: string
): string | null {
  if (typeof edit.contentOldText !== 'string' || typeof edit.contentNewText !== 'string') {
    return null;
  }
  if (edit.contentNewText === currentText) {
    return edit.contentOldText;
  }
  return reconstructOldTextFromSingleReplacement({
    currentText,
    oldFragment: edit.contentOldText,
    newFragment: edit.contentNewText,
  });
}

function isDeletedEmptyFilePatch(patchText: string): boolean {
  return /^deleted file mode /m.test(patchText);
}

function isPureRenamePatch(patchText: string): boolean {
  return (
    patchText.trim().length === 0 ||
    /^similarity index 100%/m.test(patchText) ||
    (/^rename from /m.test(patchText) && /^rename to /m.test(patchText))
  );
}

function reconstructOldTextFromUnifiedDiff(options: {
  readonly changeType: 'update' | 'delete';
  readonly unifiedDiff: string;
  readonly currentText: string | null;
  readonly allowPureRename?: boolean;
}): string | null {
  const { changeType, unifiedDiff, currentText, allowPureRename } = options;
  let parsed;
  try {
    parsed = parsePatch(unifiedDiff);
  } catch {
    return null;
  }

  if (parsed.length === 1 && parsed[0]!.hunks.length > 0) {
    const baseText = changeType === 'delete' ? '' : currentText;
    if (baseText === null) {
      return null;
    }
    try {
      const reversed = reversePatch(parsed[0]!);
      const restored = applyPatch(baseText, reversed);
      return typeof restored === 'string' ? restored : null;
    } catch {
      return null;
    }
  }

  if (changeType === 'delete' && isDeletedEmptyFilePatch(unifiedDiff)) {
    return '';
  }

  if (
    changeType === 'update' &&
    allowPureRename === true &&
    currentText !== null &&
    isPureRenamePatch(unifiedDiff)
  ) {
    return currentText;
  }

  return null;
}

function reconstructUpdatePreImage(
  edit: AgentEditEvidenceForDiffStore,
  currentText: string
): string | null {
  const verifiedContent = reconstructVerifiedContentOldText(edit, currentText);
  if (verifiedContent !== null) {
    return verifiedContent;
  }
  if (edit.unifiedDiff !== undefined) {
    const fromPatch = reconstructOldTextFromUnifiedDiff({
      changeType: 'update',
      unifiedDiff: edit.unifiedDiff,
      currentText,
    });
    if (fromPatch !== null) {
      return fromPatch;
    }
  }
  if (edit.oldString !== undefined && edit.newString !== undefined) {
    return reconstructOldTextFromSingleReplacement({
      currentText,
      oldFragment: edit.oldString,
      newFragment: edit.newString,
    });
  }
  return null;
}

function reconstructMovePreImage(
  edit: AgentEditEvidenceForDiffStore,
  currentNewText: string
): string | null {
  if (edit.unifiedDiff !== undefined) {
    return reconstructOldTextFromUnifiedDiff({
      changeType: 'update',
      unifiedDiff: edit.unifiedDiff,
      currentText: currentNewText,
      allowPureRename: true,
    });
  }
  return currentNewText;
}

function reconstructDeletePreImage(edit: AgentEditEvidenceForDiffStore): string | null {
  if (edit.unifiedDiff !== undefined) {
    const fromPatch = reconstructOldTextFromUnifiedDiff({
      changeType: 'delete',
      unifiedDiff: edit.unifiedDiff,
      currentText: null,
    });
    if (fromPatch !== null) {
      return fromPatch;
    }
  }
  if (
    typeof edit.contentOldText === 'string' &&
    (edit.contentNewText === undefined || edit.contentNewText === '')
  ) {
    return edit.contentOldText;
  }
  return null;
}

function resolveAgentEditOldText(input: {
  readonly edit: AgentEditEvidenceForDiffStore;
  readonly currentText: string | null;
  readonly latestText: AgentEditLatestText;
}): { readonly text: string | null; readonly evidence: 'strong' | 'standard-null' } | null {
  const { edit, currentText, latestText } = input;
  if (edit.changeType === 'delete') {
    const deletedPreImage = reconstructDeletePreImage(edit);
    if (deletedPreImage !== null) {
      return { text: deletedPreImage, evidence: 'strong' };
    }
    if (latestText.status === 'tracked') {
      return { text: latestText.text, evidence: 'strong' };
    }
    return null;
  }

  if (edit.changeType === 'add') {
    if (latestText.status === 'tracked') {
      return { text: latestText.text, evidence: 'strong' };
    }
    return { text: null, evidence: 'strong' };
  }

  if (currentText !== null) {
    const directPreImage = reconstructUpdatePreImage(edit, currentText);
    if (directPreImage !== null) {
      return { text: directPreImage, evidence: 'strong' };
    }
  }
  // Chain from the previous recorded "new" for this path.
  if (latestText.status === 'tracked') {
    return { text: latestText.text, evidence: 'strong' };
  }
  return null;
}

export function mergePendingDiffStoreEvents(
  events: readonly CodeCollabV2PendingDiffStoreEvent[]
): CodeCollabV2DiffStoreEvent[] {
  const byPath = new Map<string, CodeCollabV2PendingDiffStoreEvent>();
  for (const event of events) {
    const existing = byPath.get(event.path);
    if (!existing) {
      byPath.set(event.path, event);
      continue;
    }

    const shouldReplaceOldText =
      existing.oldTextEvidence === 'standard-null' && event.oldTextEvidence === 'strong';
    byPath.set(event.path, {
      path: event.path,
      oldText: shouldReplaceOldText ? event.oldText : existing.oldText,
      newText: event.newText,
      oldTextEvidence: shouldReplaceOldText ? event.oldTextEvidence : existing.oldTextEvidence,
    });
  }
  return [...byPath.values()].map(({ path: eventPath, oldText, newText }) => ({
    path: eventPath,
    oldText,
    newText,
  }));
}

export function resolveCodeCollabV2EvidencePath(
  workspaceRoot: string,
  evidencePath: string,
  fileRoots?: readonly SessionFileRoot[]
): CodeCollabV2ResolvedEvidencePath | null {
  const resolved = resolveProjectFileTarget(
    fileRoots ?? [{ id: 'main', absolutePath: workspaceRoot }],
    evidencePath
  );
  return resolved && resolved.relativePath
    ? { absolutePath: resolved.absolutePath, relativePath: encodeSessionFilePath(resolved) }
    : null;
}

function reconstructOldTextFromSingleReplacement(options: {
  readonly currentText: string;
  readonly oldFragment: string;
  readonly newFragment: string;
}): string | null {
  const { currentText, oldFragment, newFragment } = options;
  if (newFragment.length === 0) {
    return null;
  }

  let index = currentText.indexOf(newFragment);
  if (index < 0) {
    return null;
  }
  if (currentText.indexOf(newFragment, index + newFragment.length) >= 0) {
    return null;
  }

  return currentText.slice(0, index) + oldFragment + currentText.slice(index + newFragment.length);
}

export async function readUtf8TextIfExists(absolutePath: string): Promise<string | null> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(absolutePath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > CODE_COLLAB_V2_TEXT_LIMITS.maxRawTextBytes) {
      return null;
    }
    const bytes = await handle.readFile();
    if (bytes.byteLength > CODE_COLLAB_V2_TEXT_LIMITS.maxRawTextBytes) {
      return null;
    }
    const sniffEnd = Math.min(bytes.byteLength, CODE_COLLAB_LIMITS.binarySniffPrefixBytes);
    if (bytes.subarray(0, sniffEnd).includes(0)) {
      return null;
    }
    return bytes.toString('utf8');
  } catch (error) {
    if (isNodeErrorCode(error, 'ENOENT') || isNodeErrorCode(error, 'EISDIR')) {
      return null;
    }
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === code
  );
}
