import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  supportsNativeCompact,
  type ACPSessionId,
  type AcpCommandSummary,
  type AcpSessionNotification,
} from '@lody/shared';

const DEFAULT_GEMINI_DIR = '.gemini';
const DEFAULT_APP_DATA_DIR = 'antigravity-cli';
const MAX_COMPACTION_SCAN_BYTES = 16 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const SAFE_SESSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const COMPACT_PROMPT_PATTERN = /^\/compact(?:\s|$)/;

export interface AntigravityCompactionLaunch {
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface AntigravityCompactionBaseline {
  readonly transcriptPath: string;
  readonly exists: boolean;
  readonly size: number;
  readonly ino: bigint;
}

function readFlagValue(args: readonly string[], names: readonly string[]): string | undefined {
  let value: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    for (const name of names) {
      if (arg === name) {
        const next = args[i + 1];
        if (next !== undefined && next.length > 0 && !next.startsWith('-')) {
          value = next;
          i += 1;
        }
        break;
      }
      if (arg.startsWith(`${name}=`)) {
        const inline = arg.slice(name.length + 1);
        if (inline.length > 0) value = inline;
        break;
      }
    }
  }
  return value;
}

function isSafeSessionId(value: string): boolean {
  return value.length > 0 && value !== '.' && value !== '..' && SAFE_SESSION_ID_PATTERN.test(value);
}

function resolveLaunchHomeDir(env?: Readonly<Record<string, string | undefined>>): string {
  const fromEnv =
    process.platform === 'win32' ? env?.USERPROFILE || env?.HOME : env?.HOME || env?.USERPROFILE;
  return fromEnv && fromEnv.length > 0 ? fromEnv : os.homedir();
}

export function resolveAntigravityBrainDir(
  launch?: AntigravityCompactionLaunch
): string | undefined {
  const args = launch?.args ?? [];
  const geminiDirArg = readFlagValue(args, ['--gemini-dir', '--gemini_dir']) ?? DEFAULT_GEMINI_DIR;
  const appDataDirArg =
    readFlagValue(args, ['--app-data-dir', '--app_data_dir']) ?? DEFAULT_APP_DATA_DIR;
  const homeDir = resolveLaunchHomeDir(launch?.env);
  const geminiDir = path.isAbsolute(geminiDirArg) ? geminiDirArg : path.join(homeDir, geminiDirArg);
  if (path.isAbsolute(appDataDirArg)) {
    return path.join(appDataDirArg, 'brain');
  }
  if (appDataDirArg.split(/[\\/]/).includes('..')) {
    return undefined;
  }
  return path.join(geminiDir, appDataDirArg, 'brain');
}

export function resolveAntigravityTranscriptPath(
  sessionId: string,
  brainDir: string | undefined
): string | undefined {
  if (!brainDir || !isSafeSessionId(sessionId)) return undefined;
  return path.join(brainDir, sessionId, '.system_generated', 'logs', 'transcript.jsonl');
}

export function isNativeCompactPrompt(
  prompt: readonly { readonly type: string; readonly text?: string }[],
  availableCommands: readonly AcpCommandSummary[] | undefined
): boolean {
  if (!supportsNativeCompact(availableCommands)) return false;
  if (prompt.length !== 1) return false;
  const block = prompt[0];
  if (!block || block.type !== 'text' || typeof block.text !== 'string') return false;
  return COMPACT_PROMPT_PATTERN.test(block.text.trim());
}

export async function captureAntigravityCompactionBaseline(
  transcriptPath: string
): Promise<AntigravityCompactionBaseline | undefined> {
  try {
    const stat = await fs.lstat(transcriptPath, { bigint: true });
    if (!stat.isFile()) return undefined;
    return {
      transcriptPath,
      exists: true,
      size: Number(stat.size),
      ino: stat.ino,
    };
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === 'ENOENT') {
      return {
        transcriptPath,
        exists: false,
        size: 0,
        ino: 0n,
      };
    }
    return undefined;
  }
}

function isCheckpointJsonLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.includes('CHECKPOINT')) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      'type' in parsed &&
      (parsed as { type?: unknown }).type === 'CHECKPOINT'
    );
  } catch {
    return false;
  }
}

export async function hasNewAntigravityCheckpoint(
  baseline: AntigravityCompactionBaseline
): Promise<boolean> {
  let handle: fs.FileHandle | undefined;
  try {
    const stat = await fs.lstat(baseline.transcriptPath, { bigint: true });
    if (!stat.isFile()) return false;
    const afterSize = Number(stat.size);
    if (!Number.isSafeInteger(afterSize) || afterSize <= baseline.size) return false;
    if (baseline.exists && stat.ino !== baseline.ino) return false;

    const bytesToRead = afterSize - baseline.size;
    if (bytesToRead > MAX_COMPACTION_SCAN_BYTES) return false;

    handle = await fs.open(baseline.transcriptPath, 'r');
    const openedStat = await handle.stat({ bigint: true });
    if (!openedStat.isFile() || openedStat.ino !== stat.ino) return false;

    const decoder = new StringDecoder('utf8');
    let offset = baseline.size;
    let remaining = bytesToRead;
    let carry = '';
    const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, bytesToRead));
    while (remaining > 0) {
      const toRead = Math.min(buf.length, remaining);
      const { bytesRead } = await handle.read(buf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
      remaining -= bytesRead;
      const chunkText = carry + decoder.write(buf.subarray(0, bytesRead));
      const lines = chunkText.split('\n');
      carry = lines.pop() ?? '';
      for (const line of lines) {
        if (isCheckpointJsonLine(line)) return true;
      }
    }
    const trailing = carry + decoder.end();
    if (trailing.length > 0 && isCheckpointJsonLine(trailing)) return true;
    return false;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export function buildAntigravityCompactionNotification(
  sessionId: ACPSessionId
): AcpSessionNotification {
  return {
    sessionId,
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: `antigravity-compaction:${randomUUID()}`,
      title: 'Context compacted',
      kind: 'think',
      status: 'completed',
      _meta: {
        lody: {
          activity: {
            version: 1,
            kind: 'context_compaction',
          },
        },
      },
    },
  };
}
