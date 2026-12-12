import {
  CODE_COLLAB_LIMITS,
  CODE_COLLAB_V2_TEXT_LIMITS,
  encodeSessionFilePath,
  type SessionFileRoot,
} from '@lody/shared';
import { resolveProjectFileTarget } from '@/session/worktree/project-member-access';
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
  for (const [path, diffs] of groups) {
    const single = diffs[0];
    const event =
      diffs.length === 1 && single
        ? await pendingEventFromStandardDiffEvidence({ ...input, diff: single })
        : await pendingEventFromStandardDiffGroup({ ...input, path, diffs });
    if (event) events.push(event);
  }
  return events;
}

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

type StandardDiffEvidenceGroupInput = Omit<NormalizeStandardDiffEvidenceGroupInput, 'diffs'> & {
  readonly path: string;
  readonly diffs: readonly AcpStandardDiffBlockEvidence[];
};

async function pendingEventFromStandardDiffGroup(
  input: StandardDiffEvidenceGroupInput
): Promise<CodeCollabV2PendingDiffStoreEvent | null> {
  const resolved = resolveCodeCollabV2EvidencePath(
    input.workspaceRoot,
    input.path,
    input.fileRoots
  );
  if (!resolved) return null;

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
    const reconstructed = reconstructOldTextFromSingleReplacement({
      currentText: reconstructedOldText,
      oldFragment: replacement.oldText,
      newFragment: replacement.newText,
    });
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

export type AgentEditEvidenceForDiffStore = {
  readonly path: string;
  readonly changeType: 'update' | 'add' | 'delete';
  readonly contentOldText?: string | undefined;
  readonly oldString?: string | undefined;
  readonly newString?: string | undefined;
};

export type AgentEditLatestText =
  | { readonly status: 'tracked'; readonly text: string | null }
  | { readonly status: 'too_large'; readonly rawBytes: number }
  | { readonly status: 'untracked' };

/**
 * Build a diff-store event for an edit-tool change (Codex `apply_patch` et al) that bypasses
 * `fs/write_text_file` and standard ACP diff blocks. `newText` is the file's CURRENT content;
 * `oldText` is resolved in priority order — exact agent-reported pre-image, single-fragment
 * reverse, then CHAINING from the previous recorded state for this path (`latestText`).
 * Missing pre-image for a first-seen update is not recoverable at this layer; returning a
 * synthetic `old === new` event would persist a fake +0/-0 turn diff and hide the broken capture.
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

function resolveAgentEditOldText(input: {
  readonly edit: AgentEditEvidenceForDiffStore;
  readonly currentText: string | null;
  readonly latestText: AgentEditLatestText;
}): { readonly text: string | null; readonly evidence: 'strong' | 'standard-null' } | null {
  const { edit, currentText, latestText } = input;
  // 1. Agent reported the full pre-image (most accurate for this turn).
  if (typeof edit.contentOldText === 'string') {
    return { text: edit.contentOldText, evidence: 'strong' };
  }
  // 2. Single fragment replacement we can reverse against the current file.
  if (edit.oldString !== undefined && edit.newString !== undefined && currentText !== null) {
    const reconstructed = reconstructOldTextFromSingleReplacement({
      currentText,
      oldFragment: edit.oldString,
      newFragment: edit.newString,
    });
    if (reconstructed !== null) {
      return { text: reconstructed, evidence: 'strong' };
    }
  }
  // 3. Chain from the previous recorded "new" for this path.
  if (latestText.status === 'tracked') {
    return { text: latestText.text, evidence: 'strong' };
  }
  // 4. First-ever capture of a created file: the old side is "absent".
  if (edit.changeType === 'add') {
    return { text: null, evidence: 'strong' };
  }
  // 5. Untracked delete with no pre-image: nothing to show.
  if (edit.changeType === 'delete') {
    return null;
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
