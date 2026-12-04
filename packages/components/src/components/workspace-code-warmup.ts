import { useEffect } from 'react';
import { useRouter } from '@tanstack/react-router';
import { useIsMobile } from '@/hooks/use-mobile';
import { isAuxiliaryWindow } from '@/lib/desktop-window';
import { isElectronRenderer } from '@/lib/electron';
import { workspaceRouteCode } from '@/lib/workspace-route-code';
import { workspaceSurfaceCode } from './workspace-surface-code';
import { scheduleIdleTask } from '@/lib/idle-task';

/** Yield between imports: a slow or failed chunk must not block foreground navigation. */
function warmWorkspaceCode(loaders: Iterable<() => Promise<unknown>>) {
  const queue = loaders[Symbol.iterator]();
  let stopped = false;
  let cancelIdle: (() => void) | undefined;
  const next = () => {
    if (stopped) return;
    const item = queue.next();
    if (item.done) return;
    cancelIdle = scheduleIdleTask(async () => {
      try {
        await item.value();
      } catch {
        // Optional warm-up. Opening the feature still uses its normal loading/error path.
      }
      next();
    });
  };
  next();
  return () => {
    stopped = true;
    cancelIdle?.();
  };
}

export function WorkspaceCodeWarmup() {
  const router = useRouter();
  const mobile = useIsMobile();
  useEffect(() => {
    if (isAuxiliaryWindow()) return;
    return warmWorkspaceCode([
      ...workspaceRouteCode(router),
      ...workspaceSurfaceCode({ mobile, electron: isElectronRenderer() }),
    ]);
  }, [mobile, router]);
  return null;
}
