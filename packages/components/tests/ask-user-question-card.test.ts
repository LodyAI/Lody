// @vitest-environment jsdom
import { createElement, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import type { AskUserQuestionPermissionMeta, AskUserQuestionAnswers } from '@lody/shared';
import {
  buildAskUserQuestionElicitationResponse,
  createAskUserQuestionPermissionOutcome,
  parseAskUserQuestionElicitationRequest,
} from '@lody/shared';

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

describe('AskUserQuestionCard plan review', () => {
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
      isPendingSubmit: false,
      isPendingCancel: false,
      disabled: false,
      onSubmit: (answers: AskUserQuestionAnswers) => {
        submitted = answers;
      },
      onCancel: () => {},
    };
    flushSync(() => root.render(createElement(AskUserQuestionCard, { meta: parsed.meta, mode })));
    expect(container.textContent).toContain('Plan review');
    expect(container.querySelector('h2')?.textContent).toBe('Implementation');
    expect(container.querySelector('li strong')?.textContent).toBe('parser');
    expect(container.querySelector('table')?.textContent).toContain('Pass');
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('diagram');
    flushSync(() => getButton(container, 'Approve').click());
    flushSync(() => getButton(container, 'Submit').click());
    expect(submitted).toEqual({ question_0: 'Approve' });
    flushSync(() =>
      root.render(
        createElement(AskUserQuestionCard, {
          meta: parsed.meta,
          mode: { kind: 'readonly', answers: submitted! },
        })
      )
    );
    expect(container.textContent).toContain('Plan review');
    expect(container.querySelector('h2')?.textContent).toBe('Implementation');
    expect(container.textContent).toContain('Approve');
  });
});

describe('AskUserQuestionCard touch navigation', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
  });

  afterEach(() => {
    if (root) {
      flushSync(() => {
        root?.unmount();
      });
    }
    root = undefined;
    container?.remove();
    container = undefined;
  });

  function renderCard() {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    flushSync(() => {
      root?.render(
        createElement(AskUserQuestionCard, {
          meta,
          mode: {
            kind: 'interactive',
            isReady: true,
            isPendingSubmit: false,
            isPendingCancel: false,
            disabled: false,
            onSubmit: vi.fn(),
            onCancel: vi.fn(),
          },
        })
      );
    });

    const card = container.firstElementChild;
    if (!(card instanceof HTMLElement)) {
      throw new Error('Expected the question card to render');
    }
    return card;
  }

  it('advances to the next question on a left touch swipe after the current answer is complete', () => {
    const card = renderCard();
    expect(container?.textContent).toContain('Breakfast');
    expect(container?.textContent).toContain('Pick ingredients');

    flushSync(() => {
      getButton(container!, 'Eggs').click();
    });

    flushSync(() => {
      dispatchTouchPointer(card, 'pointerdown', { x: 220, y: 80 });
      dispatchTouchPointer(card, 'pointermove', { x: 150, y: 82 });
      dispatchTouchPointer(card, 'pointerup', { x: 120, y: 82 });
    });

    expect(container?.textContent).toContain('Pick a drink');
    expect(container?.textContent).toContain('Drink');
    expect(container?.textContent).not.toContain('Breakfast');
  });

  it('does not advance on a left touch swipe when the current answer is incomplete', () => {
    const card = renderCard();

    flushSync(() => {
      dispatchTouchPointer(card, 'pointerdown', { x: 220, y: 80 });
      dispatchTouchPointer(card, 'pointermove', { x: 150, y: 82 });
      dispatchTouchPointer(card, 'pointerup', { x: 120, y: 82 });
    });

    expect(container?.textContent).toContain('Pick ingredients');
    expect(container?.textContent).not.toContain('Pick a drink');
  });
});

describe('AskUserQuestionCard submit behavior', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
  });

  afterEach(() => {
    if (root) {
      flushSync(() => {
        root?.unmount();
      });
    }
    root = undefined;
    container?.remove();
    container = undefined;
  });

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
              isPendingSubmit: false,
              isPendingCancel: false,
              disabled: false,
              onSubmit: (next) => {
                acceptedAnswers = next;
                setAnswers(next);
              },
              onCancel: () => {},
            },
      });
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() => root?.render(createElement(InteractiveCard)));
    return () => acceptedAnswers;
  }

  it('submits only when the user clicks the Submit button after answering all questions', async () => {
    const acceptedAnswers = renderInteractiveCard();

    flushSync(() => {
      getButton(container!, 'Eggs').click();
    });
    flushSync(() => {
      getButton(container!, 'Next').click();
    });
    flushSync(() => {
      getButton(container!, 'Coffee').click();
    });

    await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
    expect(acceptedAnswers()).toBeUndefined();
    expect(container?.textContent).not.toContain('Answered');
    expect((getButton(container!, 'Submit') as HTMLButtonElement).disabled).toBe(false);

    flushSync(() => {
      getButton(container!, 'Submit').click();
    });

    expect(container?.textContent).toContain('Answered');
    expect(Object.values(acceptedAnswers()!)).toEqual([['Eggs'], 'Coffee']);
    expect(getButton(container!, 'Coffee').getAttribute('aria-disabled')).toBe('true');
  });
});

describe('AskUserQuestionCard info button keyboard a11y', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(async () => {
    await initI18n('en');
  });

  afterEach(() => {
    if (root) {
      flushSync(() => {
        root?.unmount();
      });
    }
    root = undefined;
    container?.remove();
    container = undefined;
  });

  function renderWithInfo(onSubmit = vi.fn()) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    flushSync(() => {
      root?.render(
        createElement(
          Tooltip.Provider,
          { delayDuration: 0 },
          createElement(AskUserQuestionCard, {
            meta: metaWithInfo,
            mode: {
              kind: 'interactive',
              isReady: true,
              isPendingSubmit: false,
              isPendingCancel: false,
              disabled: false,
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
    expect(container!.textContent).toContain('Pick a strategy');
    expect(container!.textContent).not.toContain('Input requested');

    const infoButton = container!.querySelector<HTMLButtonElement>(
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
    const optionRow = container!.querySelector<HTMLElement>('[role="button"][aria-pressed]');
    expect(optionRow?.getAttribute('aria-pressed')).toBe('false');
  });
});

describe('AskUserQuestionCard answer notes', () => {
  let root: Root;
  let container: HTMLDivElement;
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
  function render(customMeta = noteMeta) {
    let submitted: AskUserQuestionAnswers | undefined;
    let cancelled = false;
    flushSync(() =>
      root.render(
        createElement(AskUserQuestionCard, {
          meta: customMeta,
          mode: {
            kind: 'interactive',
            isReady: true,
            isPendingSubmit: false,
            isPendingCancel: false,
            disabled: false,
            onSubmit: (answers) => {
              submitted = answers;
            },
            onCancel: () => {
              cancelled = true;
            },
          },
        })
      )
    );
    return { answers: () => submitted, cancelled: () => cancelled };
  }
  function typeNote(value: string) {
    const input = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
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
      expect((getButton(container, 'Submit') as HTMLButtonElement).disabled).toBe(true);
      flushSync(() => getButton(container, choice).click());
      expect(container.querySelector('textarea')!.value).toBe('Preserve the API');
      typeNote('Keep compatibility\nKeep the API');
      expect(getButton(container, choice).getAttribute('aria-pressed')).toBe('true');
      flushSync(() => getButton(container, 'Submit').click());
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
    flushSync(() => getButton(container, 'Small change').click());
    expect(container.textContent).toContain('Which approach?');
    flushSync(() => getButton(container, 'Next').click());
    typeNote('Second');
    flushSync(() => getButton(container, 'None of the above').click());
    flushSync(() => getButton(container, 'Submit').click());
    expect(result.answers()).toEqual({
      approach: 'Small change',
      first_note: 'First',
      approach_note: 'None of the above',
      second_note: 'Second',
    });
  });
  it('cancels without submitting a draft note', () => {
    const result = render();
    typeNote('Draft');
    flushSync(() => container.querySelector<HTMLButtonElement>('[aria-label="Cancel"]')!.click());
    expect(result.cancelled()).toBe(true);
    expect(result.answers()).toBeUndefined();
  });
  it('keeps the legacy custom answer as a replacement, without clearing its note', () => {
    const result = render({
      ...noteMeta,
      questions: [{ ...noteMeta.questions[0]!, allowCustomAnswer: true }],
    });
    flushSync(() => getButton(container, 'Small change').click());
    typeNote('Another approach');
    expect(getButton(container, 'Small change').getAttribute('aria-pressed')).toBe('false');
    const noteInput = container.querySelector('textarea')!;
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        noteInput,
        'Reason'
      );
      noteInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    flushSync(() => getButton(container, 'Submit').click());
    expect(result.answers()).toEqual({ approach: 'Another approach', approach_note: 'Reason' });
  });
  it.each([{ isComposing: true }, { keyCode: 229 }, { which: 229 }])(
    'keeps candidate confirmation out of answer submission (%j)',
    (imeSignal) => {
      const result = render({
        ...noteMeta,
        questions: [{ ...noteMeta.questions[0]!, allowCustomAnswer: true }],
      });
      typeNote('保留现有接口');
      const input = container.querySelector('input')!;
      const candidate = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
        ...imeSignal,
      });
      flushSync(() => input.dispatchEvent(candidate));
      expect(candidate.defaultPrevented).toBe(false);
      expect(result.answers()).toBeUndefined();
      expect(input.value).toBe('保留现有接口');
      flushSync(() =>
        input.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            bubbles: true,
            cancelable: true,
          })
        )
      );
      expect(result.answers()).toEqual({ approach: '保留现有接口' });
    }
  );
  it('replays the choice and masks only the secret note', () => {
    flushSync(() =>
      root.render(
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
    expect(getButton(container, 'Small change').getAttribute('aria-pressed')).toBe('true');
    const input = container.querySelector('input')!;
    expect(input.type).toBe('password');
    expect(input.value).toBe('••••••••');
    expect(container.innerHTML).not.toContain('Hidden note');
  });
});

describe('Provider question cards', () => {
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
  it('shows the native agy prompt and choices and submits its option ID', () => {
    const elicitation = parseAskUserQuestionElicitationRequest(
      {
        mode: 'form',
        message: 'The agent has a question.',
        requestedSchema: {
          type: 'object',
          properties: {
            q1: {
              type: 'string',
              title: 'Which format?',
              oneOf: [
                { const: '1', title: 'JSON' },
                { const: '2', title: 'CSV' },
              ],
            },
            q1_other: { type: 'string', title: 'Other' },
          },
        },
      },
      'antigravity'
    )!;
    let answers: AskUserQuestionAnswers | undefined;
    flushSync(() =>
      root.render(
        createElement(AskUserQuestionCard, {
          meta: elicitation.meta,
          mode: {
            kind: 'interactive',
            isReady: true,
            isPendingSubmit: false,
            isPendingCancel: false,
            disabled: false,
            onSubmit: (value) => {
              answers = value;
            },
            onCancel: () => {},
          },
        })
      )
    );
    expect(container.textContent).toContain('Which format?');
    expect(container.textContent).not.toContain('The agent has a question.');
    expect(getButton(container, 'JSON')).toBeDefined();
    flushSync(() => getButton(container, 'CSV').click());
    flushSync(() => getButton(container, 'Submit').click());
    expect(answers).toEqual({ q1: 'CSV' });
    const outcome = createAskUserQuestionPermissionOutcome('answer', answers!, elicitation.meta);
    expect(buildAskUserQuestionElicitationResponse(elicitation, { outcome })).toEqual({
      action: 'accept',
      content: { q1: '2' },
    });
  });

  it('shows the question and readable choices and returns the chosen Droid value', () => {
    const elicitation = parseAskUserQuestionElicitationRequest({
      mode: 'form',
      sessionId: 'synthetic',
      message: 'Droid needs your answers to continue.',
      requestedSchema: {
        type: 'object',
        properties: {
          question_1: {
            type: 'string',
            title: 'Database',
            description: 'Which database?',
            oneOf: [
              { const: 'option_0', title: 'PostgreSQL' },
              { const: 'option_1', title: 'SQLite' },
              { const: 'other', title: 'Other answer' },
            ],
          },
          question_1_other: { type: 'string', title: 'Database: Other answer' },
        },
        required: ['question_1'],
      },
    })!;
    let answers: AskUserQuestionAnswers | undefined;
    flushSync(() =>
      root.render(
        createElement(AskUserQuestionCard, {
          meta: elicitation.meta,
          mode: {
            kind: 'interactive',
            isReady: true,
            isPendingSubmit: false,
            isPendingCancel: false,
            disabled: false,
            onSubmit: (value) => {
              answers = value;
            },
            onCancel: () => {},
          },
        })
      )
    );
    expect(container.textContent).toContain('Database');
    expect(container.textContent).toContain('Which database?');
    expect(container.textContent).not.toContain('option_0');
    flushSync(() => getButton(container, 'PostgreSQL').click());
    flushSync(() => getButton(container, 'Submit').click());
    expect(answers).toEqual({ question_1: 'PostgreSQL' });
    const outcome = createAskUserQuestionPermissionOutcome('answer', answers!, elicitation.meta);
    expect(buildAskUserQuestionElicitationResponse(elicitation, { outcome })).toEqual({
      action: 'accept',
      content: { question_1: 'option_0' },
    });
  });

  it.each(['', '   ', '  Which database?  '])(
    'does not repeat an empty or identical header (%j) on an answered card',
    (header) => {
      const questionMeta: AskUserQuestionPermissionMeta = {
        source: 'lody',
        version: 1,
        allowCustomAnswer: false,
        questions: [
          {
            id: 'database',
            header,
            question: 'Which database?',
            options: [{ label: 'PostgreSQL' }],
            multiSelect: false,
          },
        ],
      };
      flushSync(() =>
        root.render(
          createElement(AskUserQuestionCard, {
            meta: questionMeta,
            mode: { kind: 'readonly', answers: { database: 'PostgreSQL' } },
          })
        )
      );
      expect(container.textContent?.match(/Which database\?/g)).toHaveLength(1);
      expect(container.textContent).toContain('PostgreSQL');
    }
  );

  it('keeps the short header visible after the question is answered', () => {
    const questionMeta: AskUserQuestionPermissionMeta = {
      source: 'lody',
      version: 1,
      allowCustomAnswer: false,
      questions: [
        {
          id: 'database',
          header: 'Database',
          question: 'Which database?',
          options: [{ label: 'PostgreSQL' }],
          multiSelect: false,
        },
      ],
    };
    flushSync(() =>
      root.render(
        createElement(AskUserQuestionCard, {
          meta: questionMeta,
          mode: { kind: 'readonly', answers: { database: 'PostgreSQL' } },
        })
      )
    );
    expect(container.textContent).toContain('Database');
    expect(container.textContent).toContain('Which database?');
    expect(container.textContent).toContain('PostgreSQL');
  });
});

describe('AskUserQuestionCard pending read-only', () => {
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
      root.render(
        createElement(AskUserQuestionCard, {
          meta: multiMeta,
          mode: { kind: 'readonly_pending' },
        })
      )
    );

    expect(container.textContent).toContain('Waiting for the author');
    expect(container.textContent).not.toContain('Answered');
    expect(container.textContent).toContain('Which database should we use?');
    expect(container.textContent).toContain('PostgreSQL');
    expect(container.textContent).toContain('SQLite');
    expect(container.querySelector('input, textarea')).toBeNull();
    expect(container.textContent).not.toContain('Submit');

    const pgOption = getButton(container, 'PostgreSQL');
    expect(pgOption.getAttribute('aria-disabled')).toBe('true');
    expect(pgOption.getAttribute('aria-pressed')).toBe('false');
    flushSync(() => {
      pgOption.click();
      pgOption.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(pgOption.getAttribute('aria-pressed')).toBe('false');

    const infoButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show details"]'
    );
    expect(infoButton).not.toBeNull();
    flushSync(() => infoButton!.click());
    expect(document.body.textContent).toContain('Primary relational store');

    flushSync(() => getButton(container, 'Next').click());
    expect(container.textContent).toContain('Enable Redis caching?');
    expect(getButton(container, 'Yes').getAttribute('aria-disabled')).toBe('true');

    flushSync(() =>
      root.render(
        createElement(AskUserQuestionCard, {
          meta: multiMeta,
          mode: { kind: 'readonly', answers: { database: 'PostgreSQL', cache: 'Yes' } },
        })
      )
    );
    expect(container.textContent).toContain('Answered');
    expect(container.textContent).not.toContain('Waiting for the author');
    expect(getButton(container, 'Yes').getAttribute('aria-pressed')).toBe('true');
  });
});

describe('AskUserQuestionCard auto-resolve hold and draft restoration', () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  const timedMeta = (autoResolveAt: number): AskUserQuestionPermissionMeta => ({
    source: 'lody',
    version: 1,
    allowCustomAnswer: true,
    autoResolveAt,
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
  });

  it('expires and disables when untouched past autoResolveAt', () => {
    const autoResolveAt = Date.now() + 5_000;
    flushSync(() =>
      root.render(
        createElement(AskUserQuestionCard, {
          meta: timedMeta(autoResolveAt),
          mode: {
            kind: 'interactive',
            isReady: true,
            disabled: false,
            onSubmit: vi.fn(),
            onCancel: vi.fn(),
          },
        })
      )
    );
    const alpha = getButton(container, 'Alpha');
    expect(alpha.getAttribute('aria-disabled')).toBeNull();

    flushSync(() => {
      vi.advanceTimersByTime(6_000);
    });
    expect(getButton(container, 'Alpha').getAttribute('aria-disabled')).toBe('true');
  });

  it('pauses countdown on user typing and keeps card submittable past autoResolveAt', () => {
    const autoResolveAt = Date.now() + 5_000;
    const onUserActivity = vi.fn();
    const onDraftsChange = vi.fn();
    const onSubmit = vi.fn();
    flushSync(() =>
      root.render(
        createElement(AskUserQuestionCard, {
          meta: timedMeta(autoResolveAt),
          mode: {
            kind: 'interactive',
            isReady: true,
            disabled: false,
            onUserActivity,
            onDraftsChange,
            onSubmit,
            onCancel: vi.fn(),
          },
        })
      )
    );
    const input = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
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

    flushSync(() => {
      vi.advanceTimersByTime(10_000);
    });
    const customInput = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      'input[placeholder="Type a custom answer..."], textarea[placeholder="Type a custom answer..."]'
    )!;
    expect(customInput.disabled).toBe(false);
    expect(customInput.value).toBe('My custom thought');
  });

  it('restores initialDrafts, initialPageIndex, and autoResolvePaused across remount', () => {
    const autoResolveAt = Date.now() + 2_000;
    const onSubmit = vi.fn();
    flushSync(() =>
      root.render(
        createElement(AskUserQuestionCard, {
          meta: timedMeta(autoResolveAt),
          mode: {
            kind: 'interactive',
            isReady: true,
            disabled: false,
            autoResolvePaused: true,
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
    expect(container.textContent).toContain('Ship today?');
    expect(getButton(container, 'Yes').getAttribute('aria-pressed')).toBe('true');

    flushSync(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(getButton(container, 'Yes').getAttribute('aria-disabled')).toBeNull();
    flushSync(() => {
      getButton(container, 'Submit').click();
    });
    expect(onSubmit).toHaveBeenCalledWith({
      plan: 'Alpha',
      plan_note: 'Keep note',
      deploy: 'Yes',
    });
  });
});
