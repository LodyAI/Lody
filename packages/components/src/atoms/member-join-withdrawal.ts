import { atom } from 'jotai';

/** `sent` from the moment the person cancels, `failed` while the request may still stand,
 * `late` once they were let in all the same. */
export type MemberJoinWithdrawal = 'sent' | 'failed' | 'late';

/** The join requests that this window's own person took back, by request ID. The answer can
 * outlast the page it was given on, and what follows is never put down to the inviter. */
export const memberJoinWithdrawalAtom = atom<ReadonlyMap<string, MemberJoinWithdrawal>>(new Map());
