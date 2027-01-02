import { useSyncExternalStore } from 'react';
import { cameraSupported } from '@/lib/camera-supported';

let present = false;

const subscribe = (changed: () => void) => {
  // Some webviews open a camera but cannot list one.
  if (!cameraSupported() || !navigator.mediaDevices.enumerateDevices) return () => {};
  const media = navigator.mediaDevices;
  const look = () =>
    media.enumerateDevices().then(
      (devices) => {
        present = devices.some(({ kind }) => kind === 'videoinput');
        changed();
      },
      () => {}
    );
  void look();
  media.addEventListener?.('devicechange', look);
  return () => media.removeEventListener?.('devicechange', look);
};

/** Whether a camera is connected. Listing devices asks for no permission. */
export const useHasCamera = () =>
  useSyncExternalStore(
    subscribe,
    () => present,
    () => false
  );
