import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { isElectronRenderer } from '@/lib/electron';
import { isNativeAppShell } from '@/lib/native-platform';
import { holdPrivateTelemetrySurface } from '@/lib/posthog-privacy';

/** True when running in a standard web browser rather than Electron Desktop or a native shell. */
export const isWebE2eeShell = () => !isElectronRenderer() && !isNativeAppShell();

/** Pauses session recording while a pairing secret or approval is on screen. */
export function usePairingPrivacy() {
  useLayoutEffect(() => {
    const release = holdPrivateTelemetrySurface();
    // Layout cleanup precedes host removal. Restart recording only after the
    // commit has removed the private DOM, including a portal's exit transition.
    return () => {
      queueMicrotask(release);
    };
  }, []);
}
export function PrivatePairingSurface({ children }: { children: ReactNode }) {
  usePairingPrivacy();
  return <>{children}</>;
}

/** Seconds left until `expiresAt`, ticking once a second; null without a deadline. */
export function useSecondsLeft(expiresAt: number | undefined) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (expiresAt === undefined) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);
  return expiresAt === undefined ? null : Math.max(0, Math.ceil((expiresAt - now) / 1000));
}
export const clock = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
