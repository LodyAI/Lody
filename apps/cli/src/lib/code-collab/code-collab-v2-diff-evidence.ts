import {
  CODE_COLLAB_LIMITS,
  CODE_COLLAB_V2_TEXT_LIMITS,
  encodeSessionFilePath,
  type SessionFileRoot,
} from '@lody/shared';
import { resolveProjectFileTarget } from '@/session/worktree/project-member-access';
import { applyPatch, parsePatch, reversePatch } from 'diff';
import fs from 'fs';

import type {
  AcpAgentEditEvidence,
  AcpStandardDiffBlockEvidence,
  TextReplacementPair,
} from '@/lib/acp/history';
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

export type NormalizeStandardDiffEvidenceGroupInput = {
  readonly workspaceRoot: string;
  readonly fileRoots?: readonly SessionFileRoot[];
  readonly diffs: readonly AcpStandardDiffBlockEvidence[];
  readonly readCurrentText?: (absolutePath: string) => Promise<string | null>;
};

type StandardDiffReplacement = {
  readonly oldText: string;
  readonly newText: string;
};

export async function pendingEventsFromStandardDiffEvidence(
  input: NormalizeStandardDiffEvidenceGroupInput
): Promise<CodeCollabV2PendingDiffStoreEvent[]> {
  const groups = new Map<string, AcpStandardDiffBlockEvidence[]>();
  for (const diff of input.diffs) {
    const group = groups.get(diff.path) ?? [];
    group.push(diff);
    groups.set(diff.path, group);
  }

  const events: CodeCollabV2PendingDiffStoreEvent[] = [];
  for (const [, diffs] of groups) {
    const single = diffs[0];
    const event =
      diffs.length === 1 && single
        ? await pendingEventFromStandardDiffEvidence({ ...input, diff: single })
        : await pendingEventFromStandardDiffGroup({ ...input, diffs });
    if (event) events.push(event);
  }
  return events;
}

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

  const reconstructedOldText = reconstructOldTextFromVerifiedPair(currentText, {
    oldText: input.diff.oldText,
    newText: input.diff.newText,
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

type StandardDiffEvidenceGroupInput = Omit<NormalizeStandardDiffEvidenceGroupInput, 'diffs'> & {
  readonly diffs: readonly AcpStandardDiffBlockEvidence[];
};

async function pendingEventFromStandardDiffGroup(
  input: StandardDiffEvidenceGroupInput
): Promise<CodeCollabV2PendingDiffStoreEvent | null> {
  const unique: StandardDiffReplacement[] = [];
  for (const diff of input.diffs) {
    if (diff.oldText === null) return null;
    if (
      diff.oldText === diff.newText ||
      unique.some((item) => item.oldText === diff.oldText && item.newText === diff.newText)
    ) {
      continue;
    }
    unique.push({ oldText: diff.oldText, newText: diff.newText });
  }
  if (unique.length === 0) return null;

  const single = input.diffs[0];
  const resolved = resolveCodeCollabV2EvidencePath(
    input.workspaceRoot,
    single?.path ?? '',
    input.fileRoots
  );
  if (!resolved) return null;

  const readCurrentText = input.readCurrentText ?? readUtf8TextIfExists;
  const currentText = await readCurrentText(resolved.absolutePath);
  if (currentText === null) return null;

  const wholeFile = unique.find((replacement) => replacement.newText === currentText);
  if (wholeFile) {
    return {
      path: resolved.absolutePath,
      oldText: wholeFile.oldText,
      newText: currentText,
      oldTextEvidence: 'strong',
    };
  }

  let reconstructedOldText: string = currentText;
  for (const replacement of [...unique].reverse()) {
    const reconstructed = reconstructOldTextFromSingleReplacement(
      reconstructedOldText,
      replacement
    );
    if (reconstructed === null) return null;
    reconstructedOldText = reconstructed;
  }

  return {
    path: resolved.absolutePath,
    oldText: reconstructedOldText,
    newText: currentText,
    oldTextEvidence: 'strong',
  };
}

type UpdateEditEvidence = Extract<AcpAgentEditEvidence, { changeType: 'update' }>;
type DeleteEditEvidence = Extract<AcpAgentEditEvidence, { changeType: 'delete' }>;

type ResolvedBatchEditStep =
  | { readonly kind: 'add'; readonly resolved: CodeCollabV2ResolvedEvidencePath }
  | {
      readonly kind: 'update';
      readonly resolved: CodeCollabV2ResolvedEvidencePath;
      readonly edit: UpdateEditEvidence;
    }
  | {
      readonly kind: 'delete';
      readonly resolved: CodeCollabV2ResolvedEvidencePath;
      readonly edit: DeleteEditEvidence;
    }
  | {
      readonly kind: 'move';
      readonly oldResolved: CodeCollabV2ResolvedEvidencePath;
      readonly newResolved: CodeCollabV2ResolvedEvidencePath;
      readonly unifiedDiff?: string;
    };

type PathResolutionMeta = {
  readonly resolved: CodeCollabV2ResolvedEvidencePath;
  readonly reportPath: string;
  readonly finalChangeType: 'update' | 'add' | 'delete';
};

type ReverseUnifiedDiffInput =
  | { readonly mode: 'delete'; readonly unifiedDiff: string }
  | {
      readonly mode: 'update';
      readonly unifiedDiff: string;
      readonly currentText: string;
      readonly allowPureRename?: boolean;
    };

/**
 * Convert a turn's chronological edit-tool evidences into start-of-turn -> end-of-turn
 * diff-store events by walking edits in reverse against post-turn on-disk file texts.
 *
 * Invariants:
 * - `edits` must be in chronological execution order and `readCurrentText` must observe
 *   the post-turn disk state before any successor turn writes to the workspace.
 * - `getLatestText` is queried lazily only for paths whose direct evidence could not
 *   reconstruct a verified pre-image; an unresolvable path fails loudly rather than
 *   fabricating a synthetic diff.
 */
export async function pendingEventsFromAgentEditEvidenceBatch(input: {
  readonly workspaceRoot: string;
  readonly fileRoots?: readonly SessionFileRoot[];
  readonly coveredRelativePaths?: ReadonlySet<string>;
  readonly edits: readonly AcpAgentEditEvidence[];
  readonly getLatestText: (relativePath: string) => Promise<AgentEditLatestText>;
  readonly readCurrentText?: (absolutePath: string) => Promise<string | null>;
  readonly signal?: AbortSignal;
}): Promise<PendingAgentEditBatchResult> {
  const { workspaceRoot, fileRoots, coveredRelativePaths, edits, getLatestText, signal } = input;
  const readCurrentText = input.readCurrentText ?? readUtf8TextIfExists;

  const steps: ResolvedBatchEditStep[] = [];
  const pathMeta = new Map<string, PathResolutionMeta>();

  const recordPathMeta = (
    resolved: CodeCollabV2ResolvedEvidencePath,
    reportPath: string,
    finalChangeType: 'update' | 'add' | 'delete'
  ): void => {
    pathMeta.set(resolved.relativePath, { resolved, reportPath, finalChangeType });
  };

  for (const edit of edits) {
    const resolvedPath = resolveCodeCollabV2EvidencePath(workspaceRoot, edit.path, fileRoots);

    if (edit.changeType === 'move') {
      const resolvedMove = resolveCodeCollabV2EvidencePath(workspaceRoot, edit.movePath, fileRoots);
      if (resolvedPath && resolvedMove && resolvedPath.relativePath !== resolvedMove.relativePath) {
        steps.push({
          kind: 'move',
          oldResolved: resolvedPath,
          newResolved: resolvedMove,
          ...(edit.unifiedDiff !== undefined ? { unifiedDiff: edit.unifiedDiff } : {}),
        });
        recordPathMeta(resolvedPath, edit.path, 'delete');
        recordPathMeta(resolvedMove, edit.movePath, 'add');
        continue;
      }
      if (!resolvedPath && resolvedMove) {
        steps.push({ kind: 'add', resolved: resolvedMove });
        recordPathMeta(resolvedMove, edit.movePath, 'add');
        continue;
      }
      if (resolvedPath && !resolvedMove) {
        steps.push({
          kind: 'delete',
          resolved: resolvedPath,
          edit: {
            changeType: 'delete',
            path: edit.path,
            ...(edit.unifiedDiff !== undefined ? { unifiedDiff: edit.unifiedDiff } : {}),
          },
        });
        recordPathMeta(resolvedPath, edit.path, 'delete');
        continue;
      }
      if (!resolvedPath) {
        continue;
      }
      steps.push({
        kind: 'update',
        resolved: resolvedPath,
        edit: {
          changeType: 'update',
          path: edit.path,
          ...(edit.unifiedDiff !== undefined ? { unifiedDiff: edit.unifiedDiff } : {}),
        },
      });
      recordPathMeta(resolvedPath, edit.path, 'update');
      continue;
    }

    if (!resolvedPath) {
      continue;
    }

    if (edit.changeType === 'add') {
      steps.push({ kind: 'add', resolved: resolvedPath });
    } else if (edit.changeType === 'delete') {
      steps.push({ kind: 'delete', resolved: resolvedPath, edit });
    } else {
      steps.push({ kind: 'update', resolved: resolvedPath, edit });
    }
    recordPathMeta(resolvedPath, edit.path, edit.changeType);
  }

  const hasUncoveredPath = [...pathMeta.keys()].some(
    (relPath) => !coveredRelativePaths?.has(relPath)
  );
  if (!hasUncoveredPath) {
    return { ok: true, events: [] };
  }

  const finalStateByPath = new Map<
    string,
    { readonly ok: true; readonly text: string | null } | { readonly ok: false }
  >();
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
    if (meta.finalChangeType === 'delete') {
      finalStateByPath.set(relPath, { ok: true, text: null });
      continue;
    }
    signal?.throwIfAborted();
    const text = await readOnce(meta.resolved.absolutePath);
    finalStateByPath.set(relPath, text === null ? { ok: false } : { ok: true, text });
  }

  const cursor = new Map(finalStateByPath);

  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i]!;
    if (step.kind === 'move') {
      const oldRel = step.oldResolved.relativePath;
      const newRel = step.newResolved.relativePath;
      const afterNew = cursor.get(newRel);
      if (afterNew?.ok && typeof afterNew.text === 'string') {
        const beforeOld =
          step.unifiedDiff !== undefined
            ? reconstructOldTextFromUnifiedDiff({
                mode: 'update',
                unifiedDiff: step.unifiedDiff,
                currentText: afterNew.text,
                allowPureRename: true,
              })
            : afterNew.text;
        cursor.set(oldRel, beforeOld !== null ? { ok: true, text: beforeOld } : { ok: false });
      } else {
        cursor.set(oldRel, { ok: false });
      }
      cursor.set(newRel, { ok: true, text: null });
      continue;
    }

    const relPath = step.resolved.relativePath;
    if (step.kind === 'add') {
      cursor.set(relPath, { ok: true, text: null });
      continue;
    }

    if (step.kind === 'delete') {
      const before = reconstructDeletePreImage(step.edit);
      cursor.set(relPath, before !== null ? { ok: true, text: before } : { ok: false });
      continue;
    }

    const after = cursor.get(relPath);
    if (after?.ok && typeof after.text === 'string') {
      const before = reconstructUpdatePreImage(step.edit, after.text);
      cursor.set(relPath, before !== null ? { ok: true, text: before } : { ok: false });
    } else {
      cursor.set(relPath, { ok: false });
    }
  }

  const events: CodeCollabV2PendingDiffStoreEvent[] = [];
  for (const [relPath, meta] of pathMeta) {
    if (coveredRelativePaths?.has(relPath)) {
      continue;
    }
    signal?.throwIfAborted();
    const finalState = finalStateByPath.get(relPath);
    if (!finalState?.ok) {
      return {
        ok: false,
        failure: {
          path: meta.reportPath,
          changeType: meta.finalChangeType,
          latestTextStatus: 'untracked',
        },
      };
    }

    const preImage = cursor.get(relPath);
    let oldText: string | null;
    if (preImage?.ok) {
      oldText = preImage.text;
    } else {
      const latestText = await getLatestText(relPath);
      signal?.throwIfAborted();
      if (latestText.status !== 'tracked') {
        return {
          ok: false,
          failure: {
            path: meta.reportPath,
            changeType: meta.finalChangeType,
            latestTextStatus: latestText.status,
          },
        };
      }
      oldText = latestText.text;
    }

    events.push({
      path: meta.resolved.absolutePath,
      oldText,
      newText: finalState.text,
      oldTextEvidence: 'strong',
    });
  }

  return { ok: true, events };
}

function reconstructOldTextFromVerifiedPair(
  currentText: string,
  pair: TextReplacementPair
): string | null {
  if (pair.newText === currentText) {
    return pair.oldText;
  }
  return reconstructOldTextFromSingleReplacement(currentText, pair);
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

function reconstructOldTextFromUnifiedDiff(input: ReverseUnifiedDiffInput): string | null {
  let parsed;
  try {
    parsed = parsePatch(input.unifiedDiff);
  } catch {
    return null;
  }

  if (parsed.length === 1 && parsed[0]!.hunks.length > 0) {
    const baseText = input.mode === 'delete' ? '' : input.currentText;
    try {
      const reversed = reversePatch(parsed[0]!);
      const restored = applyPatch(baseText, reversed);
      return typeof restored === 'string' ? restored : null;
    } catch {
      return null;
    }
  }

  const hasNoHunks = parsed.length <= 1 && (parsed[0]?.hunks.length ?? 0) === 0;
  if (!hasNoHunks) {
    return null;
  }

  if (input.mode === 'delete' && isDeletedEmptyFilePatch(input.unifiedDiff)) {
    return '';
  }

  if (
    input.mode === 'update' &&
    input.allowPureRename === true &&
    isPureRenamePatch(input.unifiedDiff)
  ) {
    return input.currentText;
  }

  return null;
}

function reconstructUpdatePreImage(edit: UpdateEditEvidence, currentText: string): string | null {
  if (edit.contentDiff !== undefined) {
    const verified = reconstructOldTextFromVerifiedPair(currentText, edit.contentDiff);
    if (verified !== null) {
      return verified;
    }
  }
  if (edit.unifiedDiff !== undefined) {
    const fromPatch = reconstructOldTextFromUnifiedDiff({
      mode: 'update',
      unifiedDiff: edit.unifiedDiff,
      currentText,
    });
    if (fromPatch !== null) {
      return fromPatch;
    }
  }
  if (edit.replacement !== undefined) {
    return reconstructOldTextFromSingleReplacement(currentText, edit.replacement);
  }
  return null;
}

function reconstructDeletePreImage(edit: DeleteEditEvidence): string | null {
  if (edit.unifiedDiff !== undefined) {
    const fromPatch = reconstructOldTextFromUnifiedDiff({
      mode: 'delete',
      unifiedDiff: edit.unifiedDiff,
    });
    if (fromPatch !== null) {
      return fromPatch;
    }
  }
  return edit.deletedText ?? null;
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

function reconstructOldTextFromSingleReplacement(
  currentText: string,
  pair: TextReplacementPair
): string | null {
  if (pair.newText.length === 0) {
    return null;
  }

  const index = currentText.indexOf(pair.newText);
  if (index < 0) {
    return null;
  }
  if (currentText.indexOf(pair.newText, index + pair.newText.length) >= 0) {
    return null;
  }

  return (
    currentText.slice(0, index) + pair.oldText + currentText.slice(index + pair.newText.length)
  );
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
