import { type SessionStatus } from '@lody/shared';

/**
 * Decisions for async, post-hoc session status writes that run outside the
 * visible active scope (permission resolution restore). Those callbacks can
 * fire after the turn ended and its active presence was cleared; without
 * active presence a working-status write is a lie — the presence entry cannot
 * be kept alive while meta status stays stuck non-idle.
 *
 * Rule: never write a working status without active presence. Stuck statuses
 * left behind by crashes are the dispatch watcher's stale-status recovery job,
 * not these callbacks'.
 *
 * Codex image-generation activity is presence-only. Begin/end must not write
 * durable SessionMeta.status: that path awaits getDocMeta/upsert and can land
 * after prompt-end has already published `finalizing` and idle. One phase
 * switch is a lifecycle change; do not call it per ACP chunk.
 */

/**
 * Presence phase the Codex image-generation activity sync may apply.
 * Only thinking ↔ image_generation. Finalizing, permission, initializing, and
 * missing presence stay owned by the turn scope.
 */
export const resolveImageGenerationPresencePhase = (input: {
  hasActiveImageGeneration: boolean;
  current: SessionStatus | null | undefined;
}): 'image_generation' | 'thinking' | null => {
  if (input.current?.type !== 'running' || input.current.phase === 'finalizing') {
    return null;
  }
  if (input.hasActiveImageGeneration) {
    return 'image_generation';
  }
  if (input.current.activity === 'image_generation') {
    return 'thinking';
  }
  return null;
};

/**
 * Next durable session status to write after the last pending permission
 * request resolves, or `null` when no write is needed.
 *
 * - With active presence: restores `running` if the doc is in
 *   `requestPermission` / `running` (or `'unknown'` for test doubles without
 *   `getStatus`), without resurrecting `idle`.
 * - Without active presence: clears durable `requestPermission` back to `idle`
 *   (e.g. out-of-turn background continuations) and never writes `running`.
 */
export const resolveStatusAfterPermission = (input: {
  hasActivePresence: boolean;
  status: SessionStatus | undefined | 'unknown';
}): 'running' | 'idle' | null => {
  if (input.hasActivePresence) {
    if (
      input.status === 'unknown' ||
      input.status?.type === 'requestPermission' ||
      input.status?.type === 'running'
    ) {
      return 'running';
    }
    return null;
  }
  return input.status !== 'unknown' && input.status?.type === 'requestPermission' ? 'idle' : null;
};
