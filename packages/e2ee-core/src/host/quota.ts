import { Result } from 'effect';
import { decodeRecord, LedgerError } from '../internal/ledger';

/**
 * Starting values of the byte-based self-service quota per membership
 * (proposal §15). A host may configure other values; these are the defaults.
 *
 * @category Host rules
 */
export const SELF_SERVICE_QUOTA = Object.freeze({
  hourlyBytes: 96 * 1024,
  dailyBytes: 256 * 1024,
});

/** One earlier charge of a membership: when it was issued and how many record bytes it spent. */
export interface SelfServiceCharge {
  readonly issuedAt: number;
  readonly bytes: number;
}

/**
 * Record bytes a host charges to the signer's membership for this original, or
 * `null` when the record is not self-service. Self-service records are device
 * admissions (tag 4), device revocations (tag 5) and revocation with rotation
 * (tag 12, which counts like the tag 5 it contains). Checkpoints and every
 * other operation are exempt. The charge is the exact original size, so the
 * host must charge each exact original once and never again on a retry.
 *
 * @category Host rules
 */
export function selfServiceChargeBytes(
  record: Uint8Array
): Result.Result<number | null, LedgerError> {
  return Result.map(decodeRecord(record), (decoded) => {
    if (decoded.body.type !== 'ordinary') return null;
    const type = decoded.body.operation.type;
    return type === 'admitDevice' ||
      type === 'revokeDevice' ||
      type === 'revokeDeviceAndPublishEpoch'
      ? decoded.recordBytes.length
      : null;
  });
}

/**
 * When a new charge of `bytes` at `now` would fit both sliding windows, `null`;
 * otherwise the earliest time it would. `history` holds the membership's earlier
 * charges (any order). A single charge larger than a window never fits and
 * returns `Infinity`.
 *
 * @category Host rules
 */
export function selfServiceRetryAt(
  history: readonly SelfServiceCharge[],
  now: number,
  bytes: number,
  limits: { readonly hourlyBytes: number; readonly dailyBytes: number } = SELF_SERVICE_QUOTA
): number | null {
  const hour = 3_600_000,
    day = 86_400_000;
  if (bytes > limits.hourlyBytes || bytes > limits.dailyBytes) return Infinity;
  const sorted = [...history].sort((a, b) => a.issuedAt - b.issuedAt);
  // The earliest time at which the charges still inside `window` leave room for `bytes`.
  const readyAt = (window: number, limit: number) => {
    let spent = 0;
    const inside = sorted.filter((row) => row.issuedAt > now - window);
    for (const row of inside) spent += row.bytes;
    if (spent + bytes <= limit) return 0;
    for (const row of inside) {
      spent -= row.bytes;
      if (spent + bytes <= limit) return row.issuedAt + window;
    }
    return Infinity;
  };
  const at = Math.max(readyAt(hour, limits.hourlyBytes), readyAt(day, limits.dailyBytes));
  return at === 0 ? null : at;
}
