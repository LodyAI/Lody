import { createLodyAuthClient, type LodyAuthClient } from '@lody/components/lib/auth';

/**
 * Local-only auth client placeholder. In `VITE_LODY_PLATFORM=local` composition,
 * `LocalPlatformAuthProvider` supplies the local CLI identity and never invokes
 * Better Auth network endpoints.
 */
export const localAuthClient: LodyAuthClient = createLodyAuthClient({
  baseURL: 'http://localhost.invalid',
});
