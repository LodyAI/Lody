import { expect, it } from 'vitest';
import { watchTonboResume } from './tonbo-resume';

it('treats a marker present at daemon start as historical and consumes each later wake once', () => {
  let generation: number | undefined = 9;
  let notify = () => {};
  let resumes = 0;
  const close = watchTonboResume('/unused', () => resumes++, {
    readWakeGeneration: () => generation,
    watchNotification: (_dir, handler) => {
      notify = handler;
      return () => {};
    },
  });
  notify();
  expect(resumes).toBe(0);
  generation = undefined;
  notify();
  generation = 10;
  notify();
  notify();
  generation = 9;
  notify();
  expect(resumes).toBe(1);
  generation = 11;
  notify();
  close();
  generation = 12;
  notify();
  expect(resumes).toBe(2);
});

it('delivers a restore that races with arming the watcher', () => {
  let generation = 9;
  let resumes = 0;
  const close = watchTonboResume('/unused', () => resumes++, {
    readWakeGeneration: () => generation,
    watchNotification: () => {
      generation = 10;
      return () => {};
    },
  });
  expect(resumes).toBe(1);
  close();
});
