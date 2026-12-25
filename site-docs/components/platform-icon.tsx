import { Globe2, Laptop, Smartphone } from 'lucide-react';
import type { PlatformKey } from './landing-platform-download';

export function PlatformIcon({ platform }: { platform: PlatformKey | 'mac' }) {
  if (
    platform === 'mac' ||
    platform === 'mac-arm' ||
    platform === 'mac-intel' ||
    platform === 'ios'
  ) {
    return (
      <svg aria-hidden="true" fill="currentColor" viewBox="0 0 24 24" width="20" height="20">
        <path
          d="M17.1 1c.1 1.27-.44 2.65-1.25 3.59-.85.98-2.24 1.73-3.57 1.62-.17-1.27.49-2.73 1.26-3.58A5.7 5.7 0 0 1 17.1 1ZM20.79 8.64c-.21.13-2.9 1.66-2.87 4.8.03 3.76 3.27 5 3.31 5.02-.03.09-.5 1.76-1.68 3.36-.99 1.36-1.93 2.17-3.35 2.14-1.34-.03-1.84-.85-3.55-.85-1.7 0-2.25.85-3.52.88-1.38.05-2.46-1.03-3.46-2.38-2.05-2.8-3.65-7.96-1.58-11.6A5.63 5.63 0 0 1 8.85 7.1c1.3-.02 2.61.91 3.47.91.84 0 2.48-1.12 4.17-1.01.71.03 2.73.28 4.3 1.64Z"
          transform="translate(0 -1)"
        />
      </svg>
    );
  }
  if (platform === 'win') {
    return (
      <svg aria-hidden="true" fill="currentColor" viewBox="0 0 20 20" width="18" height="18">
        <path d="M0 0h9.42v9.42H0zM10.58 0H20v9.42h-9.42zM0 10.58h9.42V20H0zM10.58 10.58H20V20h-9.42z" />
      </svg>
    );
  }
  if (platform === 'linux') return <Laptop aria-hidden="true" />;
  if (platform === 'android') return <Smartphone aria-hidden="true" />;
  return <Globe2 aria-hidden="true" />;
}
