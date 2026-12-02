import assert from 'node:assert/strict';
import test from 'node:test';
import { planRunnerRetry } from './release-runner-retry.mjs';

const run = (overrides = {}) => ({ conclusion: 'failure', run_attempt: 1, ...overrides });
const passed = {
  name: 'validate (lint)',
  conclusion: 'success',
  runner_name: 'GitHub Actions 1',
  steps: [{}],
};
// Shape GitHub reports for a job no hosted runner picked up before it gave up.
const unacquired = {
  name: 'e2e-gate / Mobile iOS Simulator startup smoke',
  conclusion: 'cancelled',
  runner_name: '',
  steps: [],
};
const skippedDownstream = { name: 'prepare', conclusion: 'skipped', runner_name: null, steps: [] };

test('reruns a failed run whose only bad jobs never reached a runner', () => {
  assert.deepEqual(planRunnerRetry({ run: run(), jobs: [passed, unacquired, skippedDownstream] }), {
    rerun: true,
    reason: 'runner never acquired',
    jobs: [unacquired.name],
  });
});

test('leaves real failures, timeouts and cancelled running jobs to a person', () => {
  for (const job of [
    {
      name: 'build (windows-2022, win)',
      conclusion: 'failure',
      runner_name: 'GitHub Actions 2',
      steps: [{}],
    },
    // A job that hung and hit its timeout had a runner and executed steps.
    {
      name: 'e2e-gate / Mobile Android Emulator startup smoke',
      conclusion: 'cancelled',
      runner_name: 'GitHub Actions 3',
      steps: [{}],
    },
  ]) {
    const plan = planRunnerRetry({ run: run(), jobs: [unacquired, job] });
    assert.equal(plan.rerun, false);
    assert.match(plan.reason, new RegExp(job.name.replace(/[()]/gu, '\\$&')));
  }
});

test('publishers that only failed waiting for the unacquired gate do not block the rerun', () => {
  const waiter = (failedStep) => ({
    name: 'publish-daemon / publish',
    conclusion: 'failure',
    runner_name: 'GitHub Actions 4',
    steps: [
      {
        name: 'Ensure AWS CLI is available without publication credentials',
        conclusion: 'success',
      },
      { name: failedStep, conclusion: 'failure' },
    ],
  });
  const gateWait = waiter('Wait for same-run release gate before SEA publication');
  assert.equal(planRunnerRetry({ run: run(), jobs: [unacquired, gateWait] }).rerun, true);
  // Without an unacquired job the gate failed for a real reason.
  assert.equal(planRunnerRetry({ run: run(), jobs: [gateWait] }).rerun, false);
  assert.equal(
    planRunnerRetry({ run: run(), jobs: [unacquired, waiter('Publish SEA binaries')] }).rerun,
    false
  );
});

test('stops at the attempt limit and ignores runs that were not failures', () => {
  assert.equal(planRunnerRetry({ run: run({ run_attempt: 3 }), jobs: [unacquired] }).rerun, false);
  // A manual cancel of the whole run is the operator's decision.
  assert.equal(
    planRunnerRetry({ run: run({ conclusion: 'cancelled' }), jobs: [unacquired] }).rerun,
    false
  );
  assert.equal(planRunnerRetry({ run: run(), jobs: [passed] }).rerun, false);
});
