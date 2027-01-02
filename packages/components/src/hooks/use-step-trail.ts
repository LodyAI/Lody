import { useState } from 'react';

/** The steps a page has walked through, so that Back always leads to the one before. */
export function useStepTrail<Step extends string>(first: Step, resume?: Step) {
  const [trail, setTrail] = useState<readonly Step[]>(resume ? [first, resume] : [first]);
  return {
    step: trail.at(-1) ?? first,
    /** Whether the walk has been at this step and not left it again. */
    has: (step: Step) => trail.includes(step),
    /** Going to a step that is already behind returns to it. Nobody comes back to one that
     * is `over`. */
    go: (next: Step, over?: Step) =>
      setTrail((walked) => {
        const steps = walked.filter((step) => step !== over);
        return steps.includes(next) ? steps.slice(0, steps.indexOf(next) + 1) : [...steps, next];
      }),
    /** Null at the first step. */
    back: trail.length > 1 ? () => setTrail((steps) => steps.slice(0, -1)) : null,
    reset: () => setTrail([first]),
  };
}
