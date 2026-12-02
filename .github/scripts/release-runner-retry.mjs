// Decides whether a finished release run failed only because hosted runners never
// picked up some jobs. Those jobs ran no step, so rerunning them repeats no
// verification and cannot hide a test or build failure.

export const MAX_RUN_ATTEMPTS = 3;

const BAD_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out']);

export function isUnacquiredJob(job) {
  return (
    job.conclusion === 'cancelled' &&
    !job.runner_name &&
    (!Array.isArray(job.steps) || job.steps.length === 0)
  );
}

// Stable publishers wait in parallel for the same-run gate and fail when it does not
// succeed. Their failure is a consequence of the unacquired job, not a new verdict.
const GATE_WAIT_STEP = /^Wait for same-run /u;

export function failedOnlyWaitingForGate(job) {
  if (job.conclusion !== 'failure' || !Array.isArray(job.steps)) return false;
  const failed = job.steps.filter((step) => step.conclusion === 'failure');
  return failed.length === 1 && GATE_WAIT_STEP.test(failed[0].name ?? '');
}

export function planRunnerRetry({ run, jobs, maxAttempts = MAX_RUN_ATTEMPTS }) {
  if (run.conclusion !== 'failure') return { rerun: false, reason: `run ${run.conclusion}` };
  if (run.run_attempt >= maxAttempts) {
    return { rerun: false, reason: `attempt ${run.run_attempt} reached the limit` };
  }
  const bad = jobs.filter((job) => BAD_CONCLUSIONS.has(job.conclusion));
  const unacquired = bad.filter(isUnacquiredJob);
  if (unacquired.length === 0) return { rerun: false, reason: 'no unacquired job' };
  const other = bad.filter((job) => !isUnacquiredJob(job) && !failedOnlyWaitingForGate(job));
  if (other.length > 0) {
    return {
      rerun: false,
      reason: `other failures need review: ${other.map((job) => job.name).join(', ')}`,
    };
  }
  return { rerun: true, reason: 'runner never acquired', jobs: unacquired.map((job) => job.name) };
}
