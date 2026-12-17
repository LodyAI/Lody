import { useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { usePlatform } from '@lody/platform/react';
import {
  getE2eeDeviceNotesFlockDocId,
  readE2eeDeviceNotes,
  type E2eeDeviceNotes,
} from '@lody/shared/e2ee-device-notes';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { startE2eeDeviceNotes } from '@/lib/e2ee-device-notes';
import { currentE2eeDeviceLabel } from '@/lib/e2ee-device-profile';

const EMPTY: E2eeDeviceNotes = new Map();

/** Notes of the open encrypted workspace; empty when it is not open on this device. The
 * room is joined only while a surface shows devices. */
export function useE2eeDeviceNotes(workspaceId: string | null | undefined): E2eeDeviceNotes {
  const active = useAtomValue(activeWorkspaceRuntimeAtom);
  const runtime =
    active?.contentMode === 'e2ee' && active.workspaceId === workspaceId ? active : null;
  const [snapshot, setSnapshot] = useState<{ runtime: unknown; notes: E2eeDeviceNotes }>();
  useEffect(() => {
    if (!runtime) return undefined;
    let active = true;
    const teardown: (() => void)[] = [];
    void (async () => {
      const handle = await runtime.repo.openFlockDoc(
        getE2eeDeviceNotesFlockDocId(runtime.workspaceId)
      );
      if (!active) return;
      const publish = () => {
        if (active) setSnapshot({ runtime, notes: readE2eeDeviceNotes(handle.flock) });
      };
      publish();
      teardown.push(handle.flock.subscribe(publish));
      const room = await handle.joinRoom();
      if (!active) return room.unsubscribe();
      teardown.push(() => room.unsubscribe());
      await room.firstSyncedWithRemote;
      publish();
    })().catch(() => {
      // Withheld or unreachable notes leave device IDs and types visible.
    });
    return () => {
      active = false;
      for (const stop of teardown) stop();
    };
  }, [runtime]);
  return runtime && snapshot?.runtime === runtime ? snapshot.notes : EMPTY;
}

/** Background writer for the open workspace: approved devices, and this device once. */
export function useE2eeDeviceNotesWriter(): void {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const native = usePlatform().e2eeWorkspaces?.runtime;
  useEffect(() => {
    if (runtime?.contentMode !== 'e2ee' || !native?.managementState) return undefined;
    return startE2eeDeviceNotes({
      workspaceId: runtime.workspaceId,
      repo: runtime.repo,
      engineOwned: runtime.nativeEngine === true,
      managementState: () => native.managementState!(runtime.workspaceId),
      selfLabel: currentE2eeDeviceLabel,
      mayWrite: () => runtime.shortcutRole?.get() === 'write',
    });
  }, [runtime, native]);
}
