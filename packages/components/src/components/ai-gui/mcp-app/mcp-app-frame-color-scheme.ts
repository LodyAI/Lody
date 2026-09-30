import { getIpcServices } from '@/lib/electron-ipc-client';

/** How long a frame waits for Electron main to start emulation before it loads anyway. */
const ACTIVATION_WAIT_MS = 1_000;

/**
 * Held by a mounted MCP App frame. `ready` settles once main has dispatched the
 * emulation commands or the wait ends; it does not confirm Chromium applied them
 * (see `start` in `apps/electron/src/main/services/mcp-app-frame-theme.ts`).
 */
export type McpAppFrameColorSchemeLease = {
  ready: Promise<void>;
  release: () => void;
};

let mountedFrames = 0;
let activation: Promise<void> = Promise.resolve();

const setFramesActive = (active: boolean): Promise<void> => {
  const app = getIpcServices()?.app;
  if (!app) return Promise.resolve();
  return app.setMcpAppFramesActive(active).then(
    () => undefined,
    () => undefined
  );
};

/**
 * Electron main gives the out-of-process sandbox frame the window's
 * `prefers-color-scheme` only while this renderer has mounted MCP App frames
 * (`apps/electron/src/main/services/mcp-app-frame-theme.ts`). Main sees only
 * the first acquisition and the last release; a reload resets both sides.
 * A frame that loads after activation is attached at its first navigation,
 * so the value is applied when the proxy document commits.
 */
export const acquireMcpAppFrameColorScheme = (): McpAppFrameColorSchemeLease => {
  mountedFrames += 1;
  if (mountedFrames === 1) activation = setFramesActive(true);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ready = Promise.race([
    activation,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ACTIVATION_WAIT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
  let released = false;
  return {
    ready,
    release: () => {
      if (released) return;
      released = true;
      mountedFrames -= 1;
      if (mountedFrames === 0) void setFramesActive(false);
    },
  };
};
