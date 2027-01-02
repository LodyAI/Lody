import { atomWithStorage, createJSONStorage, unstable_withStorageValidator } from 'jotai/utils';

/** The workspaces whose “not open on this device yet” reminder was hidden here, as
 * `account:workspace`. */
export const hiddenUnopenedWorkspacesAtom = atomWithStorage<readonly string[]>(
  'lody.e2ee.unopenedHidden.v1',
  [],
  unstable_withStorageValidator(
    (value): value is readonly string[] =>
      Array.isArray(value) && value.every((item) => typeof item === 'string')
  )(createJSONStorage()),
  { getOnInit: true }
);
