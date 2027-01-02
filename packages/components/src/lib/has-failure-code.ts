import { requestFailureCode } from './e2ee-actionable-failure';

/** Whether a host or the relay failed with this code, however the failure carries it. */
export function hasFailureCode(cause: unknown, code: string): boolean {
  const found = requestFailureCode(cause);
  if (found === code || found === `e2ee_${code}`) return true;
  if (cause && typeof cause === 'object' && 'code' in cause && cause.code === code) return true;
  return cause instanceof Error && cause.message.includes(code);
}
