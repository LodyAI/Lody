import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Duration, Effect } from 'effect';
import { processLayer, runCommand } from '@lody/shared/node/process';
import {
  BOT_TRIGGER_PREFLIGHT_MAX_ITEMS,
  BOT_TRIGGER_PREFLIGHT_MAX_STATE_BYTES,
  stripUnsafeDisplayCharacters,
  type BotTriggerPreflight,
  type NormalizedTriggerEvent,
} from '@lody/shared';

export interface PreflightSeenItem {
  readonly id: string;
  readonly version: string;
}

export interface PreflightEmittedItem {
  readonly id: string;
  readonly version?: string;
  readonly title: string;
  readonly body?: string;
  readonly url?: string;
  readonly subjectKey?: string;
}

export interface BotTriggerPreflightResult {
  readonly shouldRun: boolean;
  /** Emitted events when the script returned `items[]`; omitted when passing original events through. */
  readonly events?: readonly NormalizedTriggerEvent[];
  readonly nextStateJson: string;
  readonly nextSeenItems: readonly PreflightSeenItem[];
  readonly error?: string;
}

const MAX_SEEN_ITEMS = 200;

function normalizeSeenItems(raw: unknown): PreflightSeenItem[] {
  if (!Array.isArray(raw)) return [];
  const out: PreflightSeenItem[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const id =
      typeof (entry as { id?: unknown }).id === 'string' ? (entry as { id: string }).id.trim() : '';
    const version =
      typeof (entry as { version?: unknown }).version === 'string'
        ? (entry as { version: string }).version.trim()
        : '1';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id: id.slice(0, 128), version: version.slice(0, 128) || '1' });
    if (out.length >= MAX_SEEN_ITEMS) break;
  }
  return out;
}

export function parsePreflightSeenItemsJson(raw: string | null | undefined): PreflightSeenItem[] {
  if (!raw?.trim()) return [];
  try {
    return normalizeSeenItems(JSON.parse(raw));
  } catch {
    return [];
  }
}

function normalizeEmittedItems(raw: unknown): PreflightEmittedItem[] {
  if (!Array.isArray(raw)) return [];
  const out: PreflightEmittedItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim().slice(0, 128) : '';
    const title =
      typeof rec.title === 'string'
        ? stripUnsafeDisplayCharacters(rec.title).trim().slice(0, 320)
        : '';
    if (!id || !title) continue;
    const version =
      typeof rec.version === 'string' && rec.version.trim()
        ? rec.version.trim().slice(0, 128)
        : undefined;
    const body =
      typeof rec.body === 'string'
        ? stripUnsafeDisplayCharacters(rec.body).trim().slice(0, 4000)
        : undefined;
    const url =
      typeof rec.url === 'string' && /^https?:\/\//i.test(rec.url.trim())
        ? rec.url.trim().slice(0, 1024)
        : undefined;
    const subjectKey =
      typeof rec.subjectKey === 'string' && rec.subjectKey.trim()
        ? rec.subjectKey.trim().slice(0, 160)
        : undefined;
    out.push({
      id,
      ...(version ? { version } : {}),
      title,
      ...(body ? { body } : {}),
      ...(url ? { url } : {}),
      ...(subjectKey ? { subjectKey } : {}),
    });
    if (out.length >= BOT_TRIGGER_PREFLIGHT_MAX_ITEMS) break;
  }
  return out;
}

function buildRuntimeInvocation(
  runtime: BotTriggerPreflight['runtime'],
  scriptPath: string
): { readonly command: string; readonly args: readonly string[] } {
  switch (runtime) {
    case 'node':
      return { command: process.execPath, args: [scriptPath] };
    case 'python3':
      return { command: 'python3', args: [scriptPath] };
    case 'bash':
      return { command: 'bash', args: [scriptPath] };
  }
}

function scriptFilename(runtime: BotTriggerPreflight['runtime']): string {
  switch (runtime) {
    case 'node':
      return 'preflight.mjs';
    case 'python3':
      return 'preflight.py';
    case 'bash':
      return 'preflight.sh';
  }
}

async function execPreflightScript(args: {
  readonly command: string;
  readonly commandArgs: readonly string[];
  readonly cwd?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
}): Promise<{ readonly stdout: string; readonly stderr: string }> {
  try {
    const result = await Effect.runPromise(
      Effect.provide(
        runCommand({
          command: args.command,
          args: [...args.commandArgs],
          ...(args.cwd ? { cwd: args.cwd } : {}),
          env: args.env,
          timeout: Duration.millis(args.timeoutMs),
          maxOutputBytes: 256 * 1024,
        }),
        processLayer({})
      )
    );
    const stdout = result.stdout.toString('utf8');
    const stderr = result.stderr.toString('utf8');
    if (result.code !== 0) {
      const detail = stderr.trim() || `exit code ${result.code ?? result.signal ?? 'unknown'}`;
      throw new Error(`Preflight script failed: ${detail.slice(0, 300)}`);
    }
    return { stdout, stderr };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Preflight script failed')) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Preflight script failed: ${detail.slice(0, 300)}`);
  }
}

/**
 * Executes a trigger's zero-token local preflight script before spawning any
 * LLM background session.
 *
 * Contract:
 * - Reads `$LODY_EVENT_FILE` (`$EVENT_FILE`), `$LODY_STATE_FILE` (`$STATE_FILE`),
 *   and `$LODY_LAST_RUN_FILE` (`$LAST_RUN_FILE`).
 * - May update `$LODY_STATE_FILE` (persisted up to 64 KB across runs).
 * - Writes JSON to `$LODY_OUTPUT_FILE` (`$OUTPUT_FILE`):
 *   - `{"run": false}` -> skip LLM wake (0 tokens).
 *   - `{"run": true}` -> wake with original trigger events.
 *   - `{"items": [...]}` -> deduplicate by `(id, version)` against prior run;
 *     if zero novel items remain, skip LLM wake (0 tokens).
 */
export async function runBotTriggerPreflight(args: {
  readonly triggerId: string;
  readonly preflight: BotTriggerPreflight;
  readonly events: readonly NormalizedTriggerEvent[];
  readonly prevStateJson: string;
  readonly prevSeenItems: readonly PreflightSeenItem[];
  readonly now: number;
}): Promise<BotTriggerPreflightResult> {
  const safePrevState =
    args.prevStateJson?.trim() &&
    Buffer.byteLength(args.prevStateJson, 'utf8') <= BOT_TRIGGER_PREFLIGHT_MAX_STATE_BYTES
      ? args.prevStateJson
      : '{}';
  const prevSeen = normalizeSeenItems(args.prevSeenItems);
  const workDir = await mkdtemp(path.join(tmpdir(), 'lody-preflight-'));

  try {
    const eventFile = path.join(workDir, 'event.json');
    const stateFile = path.join(workDir, 'state.json');
    const lastRunFile = path.join(workDir, 'last-run.json');
    const outputFile = path.join(workDir, 'output.json');
    const scriptPath = path.join(workDir, scriptFilename(args.preflight.runtime));

    await Promise.all([
      writeFile(
        eventFile,
        JSON.stringify({ triggerId: args.triggerId, now: args.now, events: args.events }, null, 2),
        'utf8'
      ),
      writeFile(stateFile, safePrevState, 'utf8'),
      writeFile(lastRunFile, JSON.stringify({ items: prevSeen }, null, 2), 'utf8'),
      writeFile(outputFile, '', 'utf8'),
      writeFile(scriptPath, args.preflight.script, { encoding: 'utf8', mode: 0o700 }),
    ]);

    const invocation = buildRuntimeInvocation(args.preflight.runtime, scriptPath);
    await execPreflightScript({
      command: invocation.command,
      commandArgs: invocation.args,
      cwd: args.preflight.cwd,
      timeoutMs: args.preflight.timeoutMs,
      env: {
        ...process.env,
        LODY_EVENT_FILE: eventFile,
        EVENT_FILE: eventFile,
        LODY_STATE_FILE: stateFile,
        STATE_FILE: stateFile,
        LODY_LAST_RUN_FILE: lastRunFile,
        LAST_RUN_FILE: lastRunFile,
        LODY_OUTPUT_FILE: outputFile,
        OUTPUT_FILE: outputFile,
      },
    });

    let nextStateJson = safePrevState;
    try {
      const updatedState = await readFile(stateFile, 'utf8');
      if (Buffer.byteLength(updatedState, 'utf8') <= BOT_TRIGGER_PREFLIGHT_MAX_STATE_BYTES) {
        JSON.parse(updatedState);
        nextStateJson = updatedState;
      }
    } catch {
      // Keep prior valid state if script wrote non-JSON or exceeded 64 KB.
    }

    const rawOutput = (await readFile(outputFile, 'utf8')).trim();
    if (!rawOutput) {
      return {
        shouldRun: true,
        nextStateJson,
        nextSeenItems: prevSeen,
      };
    }

    const parsed = JSON.parse(rawOutput) as Record<string, unknown>;
    if (parsed.run === false) {
      return {
        shouldRun: false,
        nextStateJson,
        nextSeenItems: prevSeen,
      };
    }

    if (Array.isArray(parsed.items)) {
      const emitted = normalizeEmittedItems(parsed.items);
      const seenVersionById = new Map(prevSeen.map((item) => [item.id, item.version]));
      const freshItems: PreflightEmittedItem[] = [];
      for (const item of emitted) {
        const version = item.version ?? '1';
        if (seenVersionById.get(item.id) === version) continue;
        freshItems.push(item);
        seenVersionById.set(item.id, version);
      }
      const nextSeenItems = [...seenVersionById.entries()]
        .slice(-MAX_SEEN_ITEMS)
        .map(([id, version]) => ({ id, version }));
      if (freshItems.length === 0) {
        return {
          shouldRun: false,
          nextStateJson,
          nextSeenItems,
        };
      }
      const nextEvents: NormalizedTriggerEvent[] = freshItems.map((item) => {
        const version = item.version ?? '1';
        return {
          dedupKey: `preflight:${args.triggerId}:${item.id}:${version}`,
          eventKind: 'preflight.item',
          occurredAt: args.now,
          title: item.title,
          ...(item.body ? { cleanBody: item.body } : {}),
          ...(item.url ? { url: item.url } : {}),
          subjectKey: item.subjectKey ?? `item:${item.id}`,
        };
      });
      return {
        shouldRun: true,
        events: nextEvents,
        nextStateJson,
        nextSeenItems,
      };
    }

    return {
      shouldRun: parsed.run !== false,
      nextStateJson,
      nextSeenItems: prevSeen,
    };
  } catch (error) {
    return {
      shouldRun: false,
      nextStateJson: safePrevState,
      nextSeenItems: prevSeen,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
