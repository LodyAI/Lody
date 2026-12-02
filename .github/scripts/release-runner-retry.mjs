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

export function planRunnerRetry({ run, jobs, maxAttempts = MAX_RUN_ATTEMPTS }) {
  if (run.conclusion !== 'failure') return { rerun: false, reason: `run ${run.conclusion}` };
  if (run.run_attempt >= maxAttempts) {
    return { rerun: false, reason: `attempt ${run.run_attempt} reached the limit` };
  }
  const bad = jobs.filter((job) => BAD_CONCLUSIONS.has(job.conclusion));
  const unacquired = bad.filter(isUnacquiredJob);
  if (unacquired.length === 0) return { rerun: false, reason: 'no unacquired job' };
  const other = bad.filter((job) => !isUnacquiredJob(job));
  if (other.length > 0) {
    return {
      rerun: false,
      reason: `other failures need review: ${other.map((job) => job.name).join(', ')}`,
    };
  }
  return { rerun: true, reason: 'runner never acquired', jobs: unacquired.map((job) => job.name) };
}
