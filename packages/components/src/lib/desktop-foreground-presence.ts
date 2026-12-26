import { onIpcEvent } from '@/lib/electron-ipc-client';
import type { ElectronPowerState } from '@lody/shared/electron-ipc';

export type DesktopForegroundEnvironment = {
  /** Subscribe to OS sleep/lock transitions; returns the unsubscribe. */
  subscribe(listeners: { onPowerState: (state: ElectronPowerState) => void }): () => void;
};

/**
 * Keeps this desktop app's presence entry (wire kind `desktop-foreground`, a
 * historical name) in step with whether the app is open and the computer is
 * awake and unlocked. Window focus and input do not matter: while the desktop
 * app is open it shows notifications itself, so the phone stays quiet.
 * `publish(userId)` sets the entry and `publish(null)` deletes it; it is only
 * called on a state change. Returns the stop function, which clears a
 * published entry.
 */
export function startDesktopForegroundPublisher(args: {
  userId: string;
  publish: (userId: string | null) => void;
  env: DesktopForegroundEnvironment;
}): () => void {
  const { userId, publish, env } = args;
  let published = false;
  // Tracked separately: macOS can resume from sleep while the screen stays locked.
  let suspended = false;
  let locked = false;

  const apply = () => {
    const want = !suspended && !locked;
    if (want === published) return;
    published = want;
    publish(want ? userId : null);
  };

  const unsubscribe = env.subscribe({
    onPowerState: (state) => {
      if (state === 'suspend') suspended = true;
      else if (state === 'resume') suspended = false;
      else if (state === 'lock-screen') locked = true;
      else locked = false;
      // Applied at once: the renderer may freeze right after sleep/lock.
      apply();
    },
  });
  apply();

  return () => {
    unsubscribe();
    if (published) publish(null);
    published = false;
  };
}

export function createBrowserDesktopForegroundEnvironment(): DesktopForegroundEnvironment {
  return {
    subscribe: ({ onPowerState }) => onIpcEvent('app.powerState', onPowerState),
  };
}
