// @vitest-environment jsdom
import { createElement, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import type { AskUserQuestionPermissionMeta, AskUserQuestionAnswers } from '@lody/shared';
import { parseAskUserQuestionElicitationRequest } from '@lody/shared';

import { AskUserQuestionCard } from '../src/components/sessions/ask-user-question-card';
import { Tooltip } from '@lody/ui/tooltip';
import { initI18n } from '../src/i18n';

const meta: AskUserQuestionPermissionMeta = {
  source: 'codex',
  version: 1,
  allowCustomAnswer: false,
  questions: [
    {
      header: 'Breakfast',
      question: 'Pick ingredients',
      multiSelect: true,
      options: [{ label: 'Eggs' }, { label: 'Toast' }],
    },
    {
      header: 'Drink',
      question: 'Pick a drink',
      multiSelect: false,
      options: [{ label: 'Coffee' }, { label: 'Tea' }],
    },
  ],
};

// Core/Codex puts the question in the property description even for one field.
const metaWithInfo = parseAskUserQuestionElicitationRequest({
  mode: 'form',
  message: 'Input requested',
  _meta: { lody: { elicitation: { version: 1 } } },
  requestedSchema: {
    type: 'object',
    properties: {
      strategy: {
        type: 'string',
        title: 'Strategy',
        description: 'Pick a strategy',
        oneOf: [
          {
            const: 'Use a Map',
            title: 'Use a Map',
            description: 'Best when keys are dynamic',
            _meta: { lody: { elicitation: { version: 1, preview: 'const cache = new Map();' } } },
          },
          { const: 'Use a plain object', title: 'Use a plain object' },
        ],
      },
    },
  },
})!.meta;

function dispatchTouchPointer(
  target: EventTarget,
  type: string,
  init: { x: number; y: number; pointerId?: number }
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.x,
    clientY: init.y,
  });
  Object.defineProperties(event, {
    pointerId: { value: init.pointerId ?? 1 },
    pointerType: { value: 'touch' },
    isPrimary: { value: true },
  });
  target.dispatchEvent(event);
}

function getButton(container: HTMLElement, label: string): HTMLElement {
  // Option containers are <div role="button"> so the inline info icon can
  // nest next to the label; navigation/submit buttons stay native <button>.
  const button = [...container.querySelectorAll<HTMLElement>('button, [role="button"]')].find(
    (candidate) => candidate.textContent?.includes(label)
  );
  if (!button) {
    throw new Error(`Expected button "${label}" to be rendered`);
  }
  return button;
}

function useDomMount() {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
  });

  return {
    get root() {
      return root;
    },
    get container() {
      return container;
    },
  };
}

describe('AskUserQuestionCard plan review', () => {
  const dom = useDomMount();

  it('renders the plan in a real elicitation and preserves the selected answer', () => {
    const parsed = parseAskUserQuestionElicitationRequest({
      mode: 'form',
      sessionId: 'synthetic',
      message: 'Approve this plan?',
      _meta: { lody: { elicitation: { version: 1 } } },
      requestedSchema: {
        type: 'object',
        properties: {
          question_0: {
            type: 'string',
            title: 'Plan review',
            description:
              'Approve this plan?\n\n## Implementation\n\n- Update the **parser**\n\n| Step | Result |\n| --- | --- |\n| Test | Pass |\n\n![diagram](https://images.example.test/plan.png)',
            oneOf: [
              { const: 'Approve', title: 'Approve' },
              { const: 'Reject', title: 'Reject' },
            ],
          },
        },
      },
    });
    if (!parsed) throw new Error('Expected a plan-review question');
    let submitted: AskUserQuestionAnswers | undefined;
    const mode = {
      kind: 'interactive' as const,
      isReady: true,
      onSubmit: (answers: AskUserQuestionAnswers) => {
        submitted = answers;
      },
      onCancel: () => {},
    };
    flushSync(() =>
      dom.root.render(createElement(AskUserQuestionCard, { meta: parsed.meta, mode }))
    );
    expect(dom.container.textContent).toContain('Plan review');
    expect(dom.container.querySelector('h2')?.textContent).toBe('Implementation');
    expect(dom.container.querySelector('li strong')?.textContent).toBe('parser');
    expect(dom.container.querySelector('table')?.textContent).toContain('Pass');
    expect(dom.container.querySelector('img')).toBeNull();
    expect(dom.container.textContent).toContain('diagram');
    flushSync(() => getButton(dom.container, 'Approve').click());
    flushSync(() => getButton(dom.container, 'Submit').click());
    expect(submitted).toEqual({ question_0: 'Approve' });
    flushSync(() =>
      dom.root.render(
        createElement(AskUserQuestionCard, {
          meta: parsed.meta,
          mode: { kind: 'readonly', answers: submitted! },
        })
      )
    );
    expect(dom.container.textContent).toContain('Plan review');
    expect(dom.container.querySelector('h2')?.textContent).toBe('Implementation');
    expect(dom.container.textContent).toContain('Approve');
  });
});

describe('AskUserQuestionCard touch navigation', () => {
  const dom = useDomMount();

  function renderCard() {
    flushSync(() => {
      dom.root.render(
        createElement(AskUserQuestionCard, {
          meta,
          mode: {
            kind: 'interactive',
            isReady: true,
            onSubmit: vi.fn(),
            onCancel: vi.fn(),
          },
        })
      );
    });

    const card = dom.container.firstElementChild;
    if (!(card instanceof HTMLElement)) {
      throw new Error('Expected the question card to render');
    }
    return card;
  }

  it('advances to the next question on a left touch swipe after the current answer is complete', () => {
    const card = renderCard();
    expect(dom.container.textContent).toContain('Breakfast');
    expect(dom.container.textContent).toContain('Pick ingredients');

    flushSync(() => {
      getButton(dom.container, 'Eggs').click();
    });

    flushSync(() => {
      dispatchTouchPointer(card, 'pointerdown', { x: 220, y: 80 });
      dispatchTouchPointer(card, 'pointermove', { x: 150, y: 82 });
      dispatchTouchPointer(card, 'pointerup', { x: 120, y: 82 });
    });

    expect(dom.container.textContent).toContain('Pick a drink');
    expect(dom.container.textContent).toContain('Drink');
    expect(dom.container.textContent).not.toContain('Breakfast');
  });

  it('does not advance on a left touch swipe when the current answer is incomplete', () => {
    const card = renderCard();

    flushSync(() => {
      dispatchTouchPointer(card, 'pointerdown', { x: 220, y: 80 });
      dispatchTouchPointer(card, 'pointermove', { x: 150, y: 82 });
      dispatchTouchPointer(card, 'pointerup', { x: 120, y: 82 });
    });

    expect(dom.container.textContent).toContain('Pick ingredients');
    expect(dom.container.textContent).not.toContain('Pick a drink');
  });
});

describe('AskUserQuestionCard submit behavior', () => {
  const dom = useDomMount();

  function renderInteractiveCard() {
    let acceptedAnswers: AskUserQuestionAnswers | undefined;
    function InteractiveCard() {
      const [answers, setAnswers] = useState<AskUserQuestionAnswers>();
      return createElement(AskUserQuestionCard, {
        meta,
        mode: answers
          ? { kind: 'readonly', answers }
          : {
              kind: 'interactive',
              isReady: true,
              onSubmit: (next) => {
                acceptedAnswers = next;
                setAnswers(next);
              },
              onCancel: () => {},
            },
      });
    }
    flushSync(() => dom.root.render(createElement(InteractiveCard)));
    return () => acceptedAnswers;
  }

  it('submits only when the user clicks the Submit button after answering all questions', () => {
    const acceptedAnswers = renderInteractiveCard();

    flushSync(() => {
      getButton(dom.container, 'Eggs').click();
    });
    flushSync(() => {
      getButton(dom.container, 'Next').click();
    });
    flushSync(() => {
      getButton(dom.container, 'Coffee').click();
    });

    expect(acceptedAnswers()).toBeUndefined();
    expect(dom.container.textContent).not.toContain('Answered');
    expect((getButton(dom.container, 'Submit') as HTMLButtonElement).disabled).toBe(false);

    flushSync(() => {
      getButton(dom.container, 'Submit').click();
    });

    expect(dom.container.textContent).toContain('Answered');
    expect(Object.values(acceptedAnswers()!)).toEqual([['Eggs'], 'Coffee']);
    expect(getButton(dom.container, 'Coffee').getAttribute('aria-disabled')).toBe('true');
  });
});

describe('AskUserQuestionCard info button keyboard a11y', () => {
  const dom = useDomMount();

  function renderWithInfo(onSubmit = vi.fn()) {
    flushSync(() => {
      dom.root.render(
        createElement(
          Tooltip.Provider,
          { delayDuration: 0 },
          createElement(AskUserQuestionCard, {
            meta: metaWithInfo,
            mode: {
              kind: 'interactive',
              isReady: true,
              onSubmit,
              onCancel: vi.fn(),
            },
          })
        )
      );
    });
  }

  it('opens the info dialog (not the parent option) when Enter is pressed on the (i) button', () => {
    renderWithInfo();
    expect(dom.container.textContent).toContain('Pick a strategy');
    expect(dom.container.textContent).not.toContain('Input requested');

    const infoButton = dom.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show details"]'
    );
    if (!infoButton) throw new Error('Expected an info button to be rendered');

    flushSync(() => {
      infoButton.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      );
      // jsdom does not synthesize the native Enter→click; emit it explicitly
      // to model what a real browser does AFTER the option's outer handler
      // (correctly) opts out of preventing the default.
      infoButton.click();
    });

    expect(document.body.textContent).toContain('Best when keys are dynamic');
    // The parent option must not have been toggled by the bubbled keydown.
    const optionRow = dom.container.querySelector<HTMLElement>('[role="button"][aria-pressed]');
    expect(optionRow?.getAttribute('aria-pressed')).toBe('false');
  });
});

describe('AskUserQuestionCard answer notes', () => {
  const dom = useDomMount();
  const noteMeta: AskUserQuestionPermissionMeta = {
    source: 'lody',
    version: 1,
    allowCustomAnswer: false,
    questions: [
      {
        id: 'approach',
        header: 'Approach',
        question: 'Which approach?',
        options: [{ label: 'Small change' }, { label: 'None of the above' }],
        multiSelect: false,
        note: { fieldId: 'approach_note', title: 'Context' },
      },
    ],
  };

  function render(customMeta = noteMeta) {
    let submitted: AskUserQuestionAnswers | undefined;
    flushSync(() =>
      dom.root.render(
        createElement(AskUserQuestionCard, {
          meta: customMeta,
          mode: {
            kind: 'interactive',
            isReady: true,
            onSubmit: (answers) => {
              submitted = answers;
            },
            onCancel: () => {},
          },
        })
      )
    );
    return { answers: () => submitted };
  }

  function typeNote(value: string) {
    const input = dom.container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      'input, textarea'
    )!;
    flushSync(() => {
      Object.getOwnPropertyDescriptor(
        input instanceof HTMLInputElement
          ? HTMLInputElement.prototype
          : HTMLTextAreaElement.prototype,
        'value'
      )!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  it.each(['Small change', 'None of the above'])(
    'submits %s alongside an independently edited note',
    (choice) => {
      const result = render();
      typeNote('Preserve the API');
      expect((getButton(dom.container, 'Submit') as HTMLButtonElement).disabled).toBe(true);
      flushSync(() => getButton(dom.container, choice).click());
      expect(dom.container.querySelector('textarea')!.value).toBe('Preserve the API');
      typeNote('Keep compatibility\nKeep the API');
      expect(getButton(dom.container, choice).getAttribute('aria-pressed')).toBe('true');
      flushSync(() => getButton(dom.container, 'Submit').click());
      expect(result.answers()).toEqual({
        approach: choice,
        approach_note: 'Keep compatibility\nKeep the API',
      });
    }
  );

  it('keeps multi-question notes on their own fields and stays on the current question after selection', () => {
    const result = render({
      ...noteMeta,
      questions: [
        { ...noteMeta.questions[0]!, note: { fieldId: 'first_note' } },
        {
          ...noteMeta.questions[0]!,
          id: 'approach_note',
          question: 'Second question',
          note: { fieldId: 'second_note', title: 'Second context' },
        },
      ],
    });
    typeNote('First');
    flushSync(() => getButton(dom.container, 'Small change').click());
    expect(dom.container.textContent).toContain('Which approach?');
    flushSync(() => getButton(dom.container, 'Next').click());
    typeNote('Second');
    flushSync(() => getButton(dom.container, 'None of the above').click());
    flushSync(() => getButton(dom.container, 'Submit').click());
    expect(result.answers()).toEqual({
      approach: 'Small change',
      first_note: 'First',
      approach_note: 'None of the above',
      second_note: 'Second',
    });
  });

  it('keeps the legacy custom answer as a replacement, without clearing its note', () => {
    const result = render({
      ...noteMeta,
      questions: [{ ...noteMeta.questions[0]!, allowCustomAnswer: true }],
    });
    flushSync(() => getButton(dom.container, 'Small change').click());
    typeNote('Another approach');
    expect(getButton(dom.container, 'Small change').getAttribute('aria-pressed')).toBe('false');
    const noteInput = dom.container.querySelector('textarea')!;
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        noteInput,
        'Reason'
      );
      noteInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    flushSync(() => getButton(dom.container, 'Submit').click());
    expect(result.answers()).toEqual({ approach: 'Another approach', approach_note: 'Reason' });
  });

  it('replays the choice and masks only the secret note', () => {
    flushSync(() =>
      dom.root.render(
        createElement(AskUserQuestionCard, {
          meta: {
            ...noteMeta,
            questions: [
              { ...noteMeta.questions[0]!, note: { fieldId: 'approach_note', isSecret: true } },
            ],
          },
          mode: {
            kind: 'readonly',
            answers: { approach: 'Small change', approach_note: 'Hidden note' },
          },
        })
      )
    );
    expect(getButton(dom.container, 'Small change').getAttribute('aria-pressed')).toBe('true');
    const input = dom.container.querySelector('input')!;
    expect(input.type).toBe('password');
    expect(input.value).toBe('••••••••');
    expect(dom.container.innerHTML).not.toContain('Hidden note');
  });
});

describe('AskUserQuestionCard pending read-only', () => {
  const dom = useDomMount();

  it('keeps choices readable and pageable while blocking selection, then transitions to answered', () => {
    const multiMeta: AskUserQuestionPermissionMeta = {
      source: 'lody',
      version: 1,
      allowCustomAnswer: true,
      questions: [
        {
          id: 'database',
          header: 'Database',
          question: 'Which database should we use?',
          options: [
            { label: 'PostgreSQL', description: 'Primary relational store' },
            { label: 'SQLite', description: 'Embedded local store' },
          ],
          multiSelect: false,
          note: { fieldId: 'database_note', title: 'Context' },
        },
        {
          id: 'cache',
          header: 'Cache',
          question: 'Enable Redis caching?',
          options: [{ label: 'Yes' }, { label: 'No' }],
          multiSelect: false,
        },
      ],
    };

    flushSync(() =>
      dom.root.render(
        createElement(AskUserQuestionCard, {
          meta: multiMeta,
          mode: { kind: 'readonly_pending' },
        })
      )
    );

    expect(dom.container.textContent).toContain('Waiting for the author');
    expect(dom.container.textContent).not.toContain('Answered');
    expect(dom.container.textContent).toContain('Which database should we use?');
    expect(dom.container.textContent).toContain('PostgreSQL');
    expect(dom.container.textContent).toContain('SQLite');
    expect(dom.container.querySelector('input, textarea')).toBeNull();
    expect(dom.container.textContent).not.toContain('Submit');

    const pgOption = getButton(dom.container, 'PostgreSQL');
    expect(pgOption.getAttribute('aria-disabled')).toBe('true');
    expect(pgOption.getAttribute('aria-pressed')).toBe('false');
    flushSync(() => {
      pgOption.click();
      pgOption.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(pgOption.getAttribute('aria-pressed')).toBe('false');

    const infoButton = dom.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show details"]'
    );
    expect(infoButton).not.toBeNull();
    flushSync(() => infoButton!.click());
    expect(document.body.textContent).toContain('Primary relational store');

    flushSync(() => getButton(dom.container, 'Next').click());
    expect(dom.container.textContent).toContain('Enable Redis caching?');
    expect(getButton(dom.container, 'Yes').getAttribute('aria-disabled')).toBe('true');

    flushSync(() =>
      dom.root.render(
        createElement(AskUserQuestionCard, {
          meta: multiMeta,
          mode: { kind: 'readonly', answers: { database: 'PostgreSQL', cache: 'Yes' } },
        })
      )
    );
    expect(dom.container.textContent).toContain('Answered');
    expect(dom.container.textContent).not.toContain('Waiting for the author');
    expect(getButton(dom.container, 'Yes').getAttribute('aria-pressed')).toBe('true');
  });
});

describe('AskUserQuestionCard draft restoration and activity', () => {
  const dom = useDomMount();

  const draftMeta: AskUserQuestionPermissionMeta = {
    source: 'lody',
    version: 1,
    allowCustomAnswer: true,
    questions: [
      {
        id: 'plan',
        header: 'Plan',
        question: 'Which approach?',
        options: [{ label: 'Alpha' }, { label: 'Beta' }],
        multiSelect: false,
        allowCustomAnswer: true,
        note: { fieldId: 'plan_note', title: 'Notes' },
      },
      {
        id: 'deploy',
        header: 'Deploy',
        question: 'Ship today?',
        options: [{ label: 'Yes' }, { label: 'No' }],
        multiSelect: false,
      },
    ],
  };

  it('notifies onUserActivity and onDraftsChange when typing a custom answer', () => {
    const onUserActivity = vi.fn();
    const onDraftsChange = vi.fn();
    flushSync(() =>
      dom.root.render(
        createElement(AskUserQuestionCard, {
          meta: draftMeta,
          mode: {
            kind: 'interactive',
            isReady: true,
            onUserActivity,
            onDraftsChange,
            onSubmit: vi.fn(),
            onCancel: vi.fn(),
          },
        })
      )
    );
    const input = dom.container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      'textarea[placeholder="Type a custom answer..."], input[placeholder="Type a custom answer..."]'
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      input instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype,
      'value'
    )!.set!;
    flushSync(() => {
      setter.call(input, 'My custom thought');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(onUserActivity).toHaveBeenCalled();
    expect(onDraftsChange).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ customAnswer: 'My custom thought' }),
      ]),
      0
    );
    expect(input.disabled).toBe(false);
    expect(input.value).toBe('My custom thought');
  });

  it('restores initialDrafts and initialPageIndex across remount', () => {
    const onSubmit = vi.fn();
    flushSync(() =>
      dom.root.render(
        createElement(AskUserQuestionCard, {
          meta: draftMeta,
          mode: {
            kind: 'interactive',
            isReady: true,
            initialPageIndex: 1,
            initialDrafts: [
              { selectedLabels: ['Alpha'], customAnswer: '', note: 'Keep note' },
              { selectedLabels: ['Yes'], customAnswer: '', note: '' },
            ],
            onSubmit,
            onCancel: vi.fn(),
          },
        })
      )
    );
    expect(dom.container.textContent).toContain('Ship today?');
    expect(getButton(dom.container, 'Yes').getAttribute('aria-pressed')).toBe('true');

    flushSync(() => {
      getButton(dom.container, 'Submit').click();
    });
    expect(onSubmit).toHaveBeenCalledWith({
      plan: 'Alpha',
      plan_note: 'Keep note',
      deploy: 'Yes',
    });
  });
});
