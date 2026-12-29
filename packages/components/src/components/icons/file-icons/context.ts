import { createContext } from 'react';

// Keep standalone file viewers independent of the workspace plugin host.
export const FileIconContext = createContext<((path: string) => string | undefined) | undefined>(
  undefined
);
