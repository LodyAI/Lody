import type { ReactNode } from 'react';
import { E2eeDeviceRequestCard } from './e2ee/e2ee-device-request-card';
import { E2eeFirstAnswerSettled } from './e2ee/e2ee-first-answer-settled';
import { useE2eeDeviceRequests } from './pages/e2ee-device-requests';

/** Home reminder for a device request the person closed or put off. `children` is the next
 * prompt, shown only while no request waits. */
export function E2eeDeviceRequestNotice({ children }: { children?: ReactNode }) {
  const waiting = useE2eeDeviceRequests()?.waiting;
  return waiting ? (
    <>
      <E2eeFirstAnswerSettled />
      <E2eeDeviceRequestCard device={waiting} layout="home" testId="e2ee-device-request-notice" />
    </>
  ) : (
    <>{children}</>
  );
}
