/**
 * Regenerates `state/` with the current code. The inputs are fixed seeds and the stores
 * write no clock values, so no fake clock is needed. Run only when a device-local format change is deliberate and approved (see packages/e2ee-core/AGENTS.md):
 * `pnpm --dir packages/e2ee-core exec tsx test/previous-format/generate.ts`
 */
import { Effect } from 'effect';
import { mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { writeState } from './state';

const directory = fileURLToPath(new URL('./state', import.meta.url));
rmSync(directory, { recursive: true, force: true });
mkdirSync(directory, { recursive: true });
await Effect.runPromise(writeState(directory));
