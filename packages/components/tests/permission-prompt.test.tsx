// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildAskUserQuestionElicitationResponse,
  parseAskUserQuestionElicitationRequest,
  type MachineId,
  type MessageContent,
  type SessionDoc,
  type SessionId,
} from '@lody/shared';

import type { WorkspaceRuntime } from '../src/atoms/runtime';
import {
  PermissionPrompt,
  FloatingPermissionRequest,
  hasPendingAskUserQuestion,
} from '../src/components/sessions/floating-permission-request';
import {
  usePendingInteractions,
  type InteractionQueue,
} from '../src/components/sessions/use-pending-interactions';
import { clearAllAskUserQuestionDraftsForTest } from '../src/lib/ask-user-question-drafts';
import { sessionDraftsCache } from '../src/lib/session-composer-drafts';

const responseBoundary = vi.hoisted(() => ({ respond: vi.fn() }));
vi.mock('../src/hooks/use-permission-response', () => ({
  usePermissionResponse: () => ({ isReady: true, respondToPermission: responseBoundary.respond }),
}));

import { initI18n } from '../src/i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type ToolCall = Extract<MessageContent, { type: 'tool_call' }>;
type Permission = NonNullable<ToolCall['permissionRequest']>;

const makeRequest = (
  options: Permission['options'],
  extra: { meta?: Record<string, unknown>; toolCall?: Partial<ToolCall> } = {}
) => {
  const permission: Permission = { requestId: 'req-1', options, _meta: extra.meta };
  const toolCall = {
    type: 'tool_call',
    toolCallId: 'tc-1',
    status: 'pending',
    kind: 'execute',
    title: 'pnpm test',
    content: [{ type: 'terminal_command', command: 'pnpm', args: ['test'], cwd: '/repo' }],
    permissionRequest: permission,
    ...extra.toolCall,
  } as ToolCall;
  return { toolCall, permission };
};

const ALLOW_ONCE = { optionId: 'allow', name: 'Yes', kind: 'allow_once' as const };
const ALLOW_ALWAYS = {
  optionId: 'always',
  name: "Yes, and don't ask again for `pnpm` commands",
  kind: 'allow_always' as const,
};
const REJECT_ONCE = { optionId: 'reject', name: 'No', kind: 'reject_once' as const };
const REJECT_ALWAYS = {
  optionId: 'block',
  name: 'No, and block this host in the future',
  kind: 'reject_always' as const,
};

describe('PermissionPrompt', () => {
  let container: HTMLDivElement;
  let root: Root;
  let selected: string[];

  beforeEach(async () => {
    await initI18n('en');
    selected = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const render = async (
    request: ReturnType<typeof makeRequest>,
    props: Partial<Parameters<typeof PermissionPrompt>[0]> = {}
  ) => {
    await act(async () => {
      root.render(
        <PermissionPrompt
          {...request}
          onSelect={(optionId) => selected.push(optionId)}
          {...props}
        />
      );
    });
  };

  const prompt = () => container.querySelector<HTMLElement>('[role="group"]')!;
  const press = async (key: string, target: Element = document.activeElement ?? prompt()) => {
    await act(async () => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    });
  };
  // An option's text is its name, plus the `esc` key cap on the refusal.
  const optionButton = (name: string) =>
    Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.replace(/esc$/, '') === name
    )!;

  it.each(['answer', 'cancel'] as const)(
    'renders a DSH Core form and returns its %s through the existing response boundary',
    async (action) => {
      // DSH emits standard elicitation with Core-only metadata, no Claude/Codex alias.
      const elicitation = parseAskUserQuestionElicitationRequest({
        mode: 'form',
        sessionId: 'acp-test',
        message: 'Which storage should we use?',
        _meta: { lody: { elicitation: { version: 1, autoResolveAfterSeconds: null } } },
        requestedSchema: {
          type: 'object',
          properties: {
            question_0: {
              type: 'string',
              title: 'Storage',
              description: 'Which storage should we use?',
              oneOf: [
                { const: 'SQLite', title: 'SQLite' },
                { const: 'Files', title: 'Files' },
              ],
            },
            custom_0: {
              type: 'string',
              title: 'Other',
              _meta: { lody: { elicitation: { version: 1, customAnswerFor: 'question_0' } } },
            },
          },
        },
      })!;
      const { toolCall, permission } = makeRequest(
        [
          { optionId: 'answer', name: 'Submit answers', kind: 'allow_once' },
          { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
        ],
        {
          meta: { lody: { elicitation: { version: 1, questions: elicitation.meta.questions } } },
          toolCall: { kind: 'think', title: 'Which storage should we use?', content: [] },
        }
      );
      const history = [
        { id: 'turn-1', role: 'assistant', items: [toolCall] },
      ] as unknown as SessionDoc['history'];
      let response: ReturnType<typeof buildAskUserQuestionElicitationResponse> | undefined;
      let capturedOptions: { turnId?: string; prompt?: unknown } | undefined;
      responseBoundary.respond.mockImplementation(
        async (_sessionId, _requestId, outcome, options) => {
          capturedOptions = options as { turnId?: string; prompt?: unknown } | undefined;
          permission.outcome = outcome;
          response = buildAskUserQuestionElicitationResponse(elicitation, { outcome });
        }
      );
      const show = () =>
        root.render(
          <FloatingPermissionRequest
            sessionId={'session-test' as SessionId}
            sessionStatus={{ type: 'requestPermission' }}
            sessionHistory={[...history] as SessionDoc['history']}
          />
        );
      await act(async () => show());
      expect(hasPendingAskUserQuestion({ type: 'requestPermission' }, history)).toBe(true);
      expect(hasPendingAskUserQuestion(undefined, history)).toBe(false);
      expect(container.textContent).toContain('Which storage should we use?');
      expect(container.textContent).toContain('SQLite');
      expect(container.textContent).toContain('Files');
      expect(container.textContent).not.toContain('Submit answers');
      expect(response).toBeUndefined();
      const click = async (text: string) => {
        const button = [...container.querySelectorAll<HTMLElement>('button, [role="button"]')].find(
          (element) =>
            element.textContent?.includes(text) || element.getAttribute('aria-label') === text
        );
        expect(button).toBeDefined();
        await act(async () => button!.click());
      };
      if (action === 'answer') {
        await click('SQLite');
        await click('Submit');
      } else {
        await click('Cancel');
      }
      expect(response).toEqual(
        action === 'answer'
          ? { action: 'accept', content: { question_0: 'SQLite' } }
          : { action: 'cancel' }
      );
      expect(capturedOptions).toMatchObject({
        turnId: 'turn-1',
        prompt: {
          toolCallId: toolCall.toolCallId,
          title: 'Which storage should we use?',
          kind: 'think',
        },
      });
      await act(async () => show());
      expect(hasPendingAskUserQuestion({ type: 'requestPermission' }, history)).toBe(false);
      expect(container.textContent).not.toContain('Which storage should we use?');
    }
  );

  it('asks in the provider’s words and shows exactly what would run', async () => {
    await render(
      makeRequest([ALLOW_ONCE, REJECT_ONCE], {
        meta: { permission: { title: 'Run command?', description: 'Reason: verify the fix' } },
      })
    );

    expect(container.textContent).toContain('Run command?');
    expect(container.textContent).toContain('Reason: verify the fix');
    expect(container.textContent).toContain('pnpm test');
    expect(container.textContent).toContain('in /repo');
  });

  it('warns that a command cut short in history is not fully shown', async () => {
    await render(
      makeRequest([ALLOW_ONCE, REJECT_ONCE], {
        toolCall: {
          content: [{ type: 'terminal_command', command: 'echo AAAA…', truncated: true }],
        },
      })
    );
    expect(container.textContent).toContain('echo AAAA…');
    expect(container.textContent).toContain('only its beginning is shown');

    await render(makeRequest([ALLOW_ONCE, REJECT_ONCE]));
    expect(container.textContent).not.toContain('only its beginning is shown');
  });

  it('refuses once on Escape, never with an "always" refusal', async () => {
    await render(makeRequest([ALLOW_ONCE, REJECT_ALWAYS, REJECT_ONCE]), { autoFocus: true });
    expect(document.activeElement).toBe(prompt());

    await press('Escape');
    expect(selected).toEqual(['reject']);
  });

  it('answers nothing on Escape when the only refusal is permanent', async () => {
    await render(makeRequest([ALLOW_ONCE, REJECT_ALWAYS]), { autoFocus: true });
    await press('Escape');
    expect(selected).toEqual([]);
  });

  it('never answers from an Enter meant for the message the prompt replaced', async () => {
    await render(makeRequest([ALLOW_ONCE, ALLOW_ALWAYS, REJECT_ONCE]), { autoFocus: true });
    await press('Enter');
    expect(selected).toEqual([]);
  });

  it('lands the first arrow on the suggested answer, then walks the shown answers', async () => {
    await render(makeRequest([ALLOW_ALWAYS, ALLOW_ONCE, REJECT_ONCE]), { autoFocus: true });

    // The suggestion is the one-time allow, not the first option: widening
    // what the agent may do is never the default.
    await press('ArrowUp');
    expect(document.activeElement).toBe(optionButton('Yes'));

    // The standing answer is behind the allow family's chevron, not a button
    // of its own, so the arrows walk the two shown answers.
    expect(optionButton(ALLOW_ALWAYS.name)).toBeUndefined();
    await press('ArrowDown');
    expect(document.activeElement).toBe(optionButton('No'));
    await press('ArrowDown');
    expect(document.activeElement).toBe(optionButton('Yes'));

    await act(async () => (document.activeElement as HTMLButtonElement).click());
    expect(selected).toEqual(['allow']);
  });

  it('suggests a standard ACP decline-first request without vendor metadata', async () => {
    await render(makeRequest([REJECT_ONCE, ALLOW_ONCE, ALLOW_ALWAYS]), { autoFocus: true });
    await press('ArrowDown');
    expect(document.activeElement).toBe(optionButton('No'));
    await act(async () => (document.activeElement as HTMLButtonElement).click());
    expect(selected).toEqual(['reject']);
  });

  it('suggests the refusal when the provider marks the request defaultToNo', async () => {
    await render(
      makeRequest([ALLOW_ONCE, REJECT_ONCE], { meta: { permission: { defaultToNo: true } } }),
      { autoFocus: true }
    );
    await press('ArrowDown');
    expect(document.activeElement).toBe(optionButton('No'));
  });

  it('does not take focus from something a person is using', async () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();

    await render(makeRequest([ALLOW_ONCE, REJECT_ONCE]), { autoFocus: true });
    expect(document.activeElement).toBe(input);
    input.remove();
  });

  it('lets the user review the owner’s plan before history arrives and removes the extra copy when it does', async () => {
    const plan = 'Migrate the database in two phases';
    const request = makeRequest([ALLOW_ONCE, REJECT_ONCE], {
      toolCall: { kind: 'switch_mode', title: 'Approve plan', content: [], rawInput: { plan } },
    });
    const show = (history: SessionDoc['history'] | undefined) =>
      act(async () => {
        root.render(
          <FloatingPermissionRequest
            sessionId={'session-test' as SessionId}
            sessionStatus={{ type: 'requestPermission' }}
            sessionHistory={history}
            interactions={{
              pending: [
                {
                  ...request,
                  interactionId: 'pending-plan',
                  turnId: 'turn-1',
                  askQuestionMeta: null,
                },
              ],
              waiting: true,
              loading: false,
              failed: false,
              retry: vi.fn(),
              respond: vi.fn(),
            }}
          />
        );
      });
    await show(undefined);
    expect(container.textContent).toContain(plan);
    expect(optionButton('Yes')).toBeDefined();
    await show([
      { id: 'turn-1', role: 'assistant', items: [request.toolCall] },
    ] as unknown as SessionDoc['history']);
    expect(container.textContent).not.toContain(plan);
    expect(optionButton('Yes')).toBeDefined();
  });

  it('invokes onRespond when the user clicks an approval option', async () => {
    const onRespond = vi.fn();
    responseBoundary.respond.mockResolvedValue(undefined);
    const { toolCall } = makeRequest([ALLOW_ONCE, REJECT_ONCE]);
    const history = [
      {
        id: 'turn-1',
        role: 'assistant',
        items: [toolCall],
      },
    ] as unknown as SessionDoc['history'];
    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          onRespond={onRespond}
          sessionId={'session-test' as SessionId}
          sessionStatus={{ type: 'requestPermission' }}
          sessionHistory={history}
        />
      )
    );
    await act(async () => optionButton('Yes')!.click());
    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(responseBoundary.respond).toHaveBeenCalledTimes(1);
  });

  it('strips outer and prefix+backtick wrappers from command subjects in the approval card', async () => {
    const outerRequest = makeRequest([ALLOW_ONCE, REJECT_ONCE], {
      toolCall: {
        kind: 'execute',
        title: '`git push origin main`',
        content: [],
      },
    });
    await render(outerRequest);
    const subject = () => container.querySelector('[aria-label="What the agent wants to do"]');
    expect(subject()?.textContent).toBe('git push origin main');

    const prefixedRequest = makeRequest([ALLOW_ONCE, REJECT_ONCE], {
      toolCall: {
        kind: 'execute',
        title: 'Run `pnpm --filter @relay/web test -- --watch=false`',
        content: [],
      },
    });
    await render(prefixedRequest);
    expect(subject()?.textContent).toBe('pnpm --filter @relay/web test -- --watch=false');

    const structuredPrefixed = makeRequest([ALLOW_ONCE, REJECT_ONCE], {
      toolCall: {
        kind: 'execute',
        title: 'Run command',
        content: [
          {
            type: 'terminal_command',
            command: '/bin/bash',
            args: ['-lc', 'Run `pnpm --filter @relay/web test -- --run`'],
          },
        ],
      },
    });
    await render(structuredPrefixed);
    expect(subject()?.textContent).toBe('pnpm --filter @relay/web test -- --run');
  });

  it('marks the card as a native Tab scope and avoids deadlocking when zero options are sent', async () => {
    const onStop = vi.fn();
    await render(makeRequest([]), { onStop, autoFocus: true });

    expect(prompt().hasAttribute('data-native-tab-scope')).toBe(true);
    expect(container.textContent).toContain('No approval options were provided for this request.');
    await press('Escape');
    expect(onStop).toHaveBeenCalledTimes(1);

    const footerStop = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Stop the agent')
    );
    expect(footerStop).toBeDefined();
    await act(async () => footerStop!.click());
    expect(onStop).toHaveBeenCalledTimes(2);
  });

  it('shows an explicit empty-command indicator and localized fallback labels when strings are empty', async () => {
    await render(
      makeRequest(
        [
          { optionId: 'a', name: '   ', kind: 'allow_once' },
          { optionId: 'r', name: '', kind: 'reject_once' },
        ],
        {
          toolCall: {
            kind: 'execute',
            title: '',
            content: [{ type: 'terminal_command', command: '', args: [] }],
          },
        }
      )
    );

    expect(container.textContent).toContain('(empty command)');
    expect(optionButton('Allow once')).toBeDefined();
    expect(optionButton('Decline')).toBeDefined();
  });

  it('announces file count overflow, lets keyboard users scroll the subject box, and preserves More answers arrow menu opening', async () => {
    const locations = Array.from({ length: 40 }, (_, i) => ({ path: `src/module-${i + 1}.ts` }));
    await render(
      makeRequest([ALLOW_ONCE, ALLOW_ALWAYS, REJECT_ONCE], {
        toolCall: {
          kind: 'edit',
          title: 'Edit 40 files',
          content: [],
          locations,
        },
      }),
      { error: 'Delivery failed' }
    );

    expect(container.textContent).toContain('40 files — scroll to review all');
    // Error alert pairs color with an icon
    expect(container.querySelector('[role="alert"] svg[aria-hidden="true"]')).not.toBeNull();

    const subjectRegion = container.querySelector<HTMLElement>('[role="region"]')!;
    expect(subjectRegion.tabIndex).toBe(0);
    subjectRegion.focus();
    expect(document.activeElement).toBe(subjectRegion);
    await press('ArrowDown', subjectRegion);
    // ArrowDown inside the scrollable subject region must not hijack focus to answer buttons
    expect(document.activeElement).toBe(subjectRegion);

    const moreTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="More answers"]'
    )!;
    moreTrigger.focus();
    await press('ArrowDown', moreTrigger);
    // ArrowDown opens the split-button menu and moves focus to the standing allowAlways menuitem
    expect(moreTrigger.getAttribute('aria-expanded')).toBe('true');
    expect((document.activeElement as HTMLElement)?.getAttribute('data-testid')).toBe(
      'permission-option-always'
    );
  });

  it('isolates mixed RTL/LTR headings, paths, and option labels with dir="auto" and <bdi>', async () => {
    await render(
      makeRequest([{ optionId: 'allow', name: 'السماح لـ origin/main', kind: 'allow_once' }], {
        meta: {
          permission: {
            title: 'تشغيل الأمر git push --force-with-lease على الفرع البعيد؟',
            description: 'مطلوب لتحديث فرع الإنتاج',
          },
        },
      })
    );

    const title = container.querySelector('p[dir="auto"]');
    expect(title?.textContent).toContain('git push --force-with-lease');
    const bdiLabels = [...container.querySelectorAll('bdi[dir="auto"]')].map(
      (el) => el.textContent
    );
    expect(bdiLabels).toContain('السماح لـ origin/main');
    expect(bdiLabels).toContain('pnpm test');
  });

  it('exposes Stop on AskUserQuestion prompts and respects autoFocus={false} on PermissionPrompt', async () => {
    const onStop = vi.fn();
    const { toolCall } = makeRequest(
      [
        { optionId: 'answer', name: 'Submit answers', kind: 'allow_once' },
        { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
      ],
      {
        meta: {
          lody: {
            elicitation: {
              version: 1,
              questions: [
                {
                  question: 'Proceed with deploy?',
                  header: 'Deploy',
                  options: [{ label: 'Yes', description: '' }],
                  multiSelect: false,
                },
              ],
            },
          },
        },
        toolCall: { kind: 'think', title: 'Proceed with deploy?', content: [] },
      }
    );
    const history = [
      { id: 'turn-q', role: 'assistant', items: [toolCall] },
    ] as unknown as SessionDoc['history'];

    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={'session-q' as SessionId}
          sessionStatus={{ type: 'requestPermission' }}
          sessionHistory={history}
          onStop={onStop}
        />
      )
    );
    const stopButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop the agent"]'
    );
    expect(stopButton).not.toBeNull();
    await act(async () => stopButton!.click());
    expect(onStop).toHaveBeenCalledTimes(1);

    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={'session-q' as SessionId}
          sessionStatus={{ type: 'requestPermission' }}
          sessionHistory={history}
          onStop={onStop}
          isStopping
        />
      )
    );
    const stoppingButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Stopping…"]'
    );
    expect(stoppingButton?.disabled).toBe(true);
    expect(stoppingButton?.getAttribute('aria-busy')).toBe('true');

    // When autoFocus={false}, an incoming permission prompt does not hijack focus from body.
    const perm = makeRequest([ALLOW_ONCE, REJECT_ONCE]);
    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={'session-p' as SessionId}
          sessionStatus={{ type: 'requestPermission' }}
          sessionHistory={
            [
              { id: 'turn-p', role: 'assistant', items: [perm.toolCall] },
            ] as unknown as SessionDoc['history']
          }
          autoFocus={false}
        />
      )
    );
    expect(document.activeElement).not.toBe(prompt());
  });
});

describe('FloatingPermissionRequest draft hold, recovery, and async questions', () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));
    clearAllAskUserQuestionDraftsForTest();
    sessionDraftsCache.clear();
    responseBoundary.respond.mockReset();
    await initI18n('en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    clearAllAskUserQuestionDraftsForTest();
    sessionDraftsCache.clear();
    vi.useRealTimers();
  });

  const makeQuestionEntry = (opts?: {
    requestId?: string;
    interactionId?: string;
    turnId?: string;
    autoResolveAt?: number;
    asyncDelivery?: boolean;
    isSecret?: boolean;
    noteIsSecret?: boolean;
  }) => {
    const requestId = opts?.requestId ?? 'q-req-1';
    const meta: Record<string, unknown> = {
      lody: {
        elicitation: {
          version: 1,
          ...(opts?.autoResolveAt !== undefined
            ? { autoResolveAtEpochSeconds: Math.floor(opts.autoResolveAt / 1000) }
            : {}),
          questions: [
            {
              id: 'reason',
              header: 'Reason',
              question: 'Why this option?',
              options: [{ label: 'Keep', description: '' }],
              multiSelect: false,
              allowCustomAnswer: true,
              ...(opts?.isSecret ? { isSecret: true } : {}),
              note: {
                fieldId: 'reason_note',
                title: 'Extra note',
                ...(opts?.noteIsSecret ? { isSecret: true } : {}),
              },
            },
          ],
        },
      },
      ...(opts?.asyncDelivery ? { codex: { delivery: 'async' } } : {}),
    };
    const { toolCall, permission } = makeRequest(
      [
        { optionId: 'answer', name: 'Submit answers', kind: 'allow_once' },
        { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
      ],
      {
        requestId,
        meta,
        toolCall: { kind: 'think', title: 'Why this option?', content: [] },
      }
    );
    return {
      toolCall,
      entry: {
        interactionId: opts?.interactionId ?? 'int-1',
        turnId: opts?.turnId ?? 'turn-1',
        toolCall,
        permission,
        askQuestionMeta: {
          source: 'lody' as const,
          version: 1 as const,
          allowCustomAnswer: true,
          ...(opts?.autoResolveAt !== undefined ? { autoResolveAt: opts.autoResolveAt } : {}),
          ...(opts?.asyncDelivery ? { delivery: 'async' as const } : {}),
          questions: [
            {
              id: 'reason',
              header: 'Reason',
              question: 'Why this option?',
              options: [{ label: 'Keep', description: '' }],
              multiSelect: false,
              allowCustomAnswer: true,
              ...(opts?.isSecret ? { isSecret: true } : {}),
              note: {
                fieldId: 'reason_note',
                title: 'Extra note',
                ...(opts?.noteIsSecret ? { isSecret: true } : {}),
              },
            },
          ],
        },
      },
    };
  };

  const typeInto = (selector: string, value: string) => {
    const input = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
    const setter = Object.getOwnPropertyDescriptor(
      input instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype,
      'value'
    )!.set!;
    act(() => {
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  const makeQueue = (
    overrides: Partial<InteractionQueue> & { pending: InteractionQueue['pending'] }
  ): InteractionQueue => ({
    waiting: overrides.pending.length > 0,
    loading: false,
    failed: false,
    retry: vi.fn(),
    respond: vi.fn(async () => {}),
    hold: vi.fn(),
    isHeld: () => false,
    ...overrides,
  });

  it('calls interactions.hold on typing and pauses countdown past autoResolveAt', async () => {
    const autoResolveAt = Date.now() + 5_000;
    const { entry } = makeQuestionEntry({ autoResolveAt });
    const hold = vi.fn();
    const queue = makeQueue({ pending: [entry], hold, isHeld: () => hold.mock.calls.length > 0 });
    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={'session-hold' as SessionId}
          sessionStatus={{ type: 'requestPermission' }}
          sessionHistory={[] as unknown as SessionDoc['history']}
          interactions={queue}
        />
      )
    );
    typeInto(
      'textarea[placeholder="Type a custom answer..."], input[placeholder="Type a custom answer..."]',
      'Need to keep this draft'
    );
    expect(hold).toHaveBeenCalledWith(entry);
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    const customInput = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      'textarea[placeholder="Type a custom answer..."], input[placeholder="Type a custom answer..."]'
    )!;
    expect(customInput.disabled).toBe(false);
    expect(customInput.value).toBe('Need to keep this draft');
  });

  it('keeps draft across transient loading/failed states and recovers non-secret text on unexpected close', async () => {
    const sessionId = 'session-recover' as SessionId;
    const { entry } = makeQuestionEntry();
    const onRecoveredDraft = vi.fn();

    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={sessionId}
          sessionStatus={{ type: 'requestPermission' }}
          sessionHistory={[] as unknown as SessionDoc['history']}
          interactions={makeQueue({ pending: [entry] })}
          onRecoveredDraft={onRecoveredDraft}
        />
      )
    );
    typeInto(
      'textarea[placeholder="Type a custom answer..."], input[placeholder="Type a custom answer..."]',
      'Draft answer'
    );
    const noteEl = [
      ...container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea'),
    ].find((el) => el.getAttribute('placeholder') !== 'Type a custom answer...')!;
    const noteSetter = Object.getOwnPropertyDescriptor(
      noteEl instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype,
      'value'
    )!.set!;
    act(() => {
      noteSetter.call(noteEl, 'Draft note');
      noteEl.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Transient loading/failed must not trigger recovery or drop the draft.
    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={sessionId}
          sessionStatus={{ type: 'requestPermission' }}
          sessionHistory={[] as unknown as SessionDoc['history']}
          interactions={makeQueue({ pending: [], loading: true })}
          onRecoveredDraft={onRecoveredDraft}
        />
      )
    );
    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={sessionId}
          sessionStatus={{ type: 'requestPermission' }}
          sessionHistory={[] as unknown as SessionDoc['history']}
          interactions={makeQueue({ pending: [], failed: true })}
          onRecoveredDraft={onRecoveredDraft}
        />
      )
    );
    expect(onRecoveredDraft).not.toHaveBeenCalled();

    // Returning to the same question restores typed text.
    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={sessionId}
          sessionStatus={{ type: 'requestPermission' }}
          sessionHistory={[] as unknown as SessionDoc['history']}
          interactions={makeQueue({ pending: [entry] })}
          onRecoveredDraft={onRecoveredDraft}
        />
      )
    );
    const restoredInput = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      'textarea[placeholder="Type a custom answer..."], input[placeholder="Type a custom answer..."]'
    )!;
    expect(restoredInput.value).toBe('Draft answer');

    // Unexpected close recovers both non-secret custom answer and note.
    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={sessionId}
          sessionStatus={{ type: 'idle' }}
          sessionHistory={[] as unknown as SessionDoc['history']}
          interactions={makeQueue({ pending: [] })}
          onRecoveredDraft={onRecoveredDraft}
        />
      )
    );
    expect(onRecoveredDraft).toHaveBeenCalledTimes(1);
    expect(onRecoveredDraft).toHaveBeenCalledWith('Draft answer\n\nDraft note');
  });

  it('recovers non-secret text into sessionDraftsCache when onRecoveredDraft is omitted and preserves draft on legacy status flicker', async () => {
    const sessionId = 'session-cache-recover' as SessionId;
    const { toolCall } = makeQuestionEntry({ requestId: 'legacy-q' });
    const history = [
      { id: 'turn-1', role: 'assistant', items: [toolCall] },
    ] as unknown as SessionDoc['history'];

    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={sessionId}
          sessionStatus={{ type: 'requestPermission' }}
          sessionHistory={history}
        />
      )
    );
    typeInto(
      'textarea[placeholder="Type a custom answer..."], input[placeholder="Type a custom answer..."]',
      'Fallback draft'
    );

    // Legacy flicker to idle while outcome is still undefined must keep draft intact.
    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={sessionId}
          sessionStatus={{ type: 'idle' }}
          sessionHistory={history}
        />
      )
    );
    expect(sessionDraftsCache.get(sessionId)).toBeUndefined();

    // Closing in history without user submit/cancel recovers into sessionDraftsCache.
    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={sessionId}
          sessionStatus={{ type: 'idle' }}
          sessionHistory={[] as unknown as SessionDoc['history']}
        />
      )
    );
    expect(sessionDraftsCache.get(sessionId)).toBe('Fallback draft');
  });

  it('never recovers secret question answers or secret notes', async () => {
    const sessionId = 'session-secret' as SessionId;
    const { entry } = makeQuestionEntry({ isSecret: true, noteIsSecret: true });
    const onRecoveredDraft = vi.fn();

    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={sessionId}
          sessionStatus={{ type: 'requestPermission' }}
          sessionHistory={[] as unknown as SessionDoc['history']}
          interactions={makeQueue({ pending: [entry] })}
          onRecoveredDraft={onRecoveredDraft}
        />
      )
    );
    typeInto(
      'textarea[placeholder="Type a custom answer..."], input[placeholder="Type a custom answer..."]',
      'super-secret-token'
    );
    const noteEl = [
      ...container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea'),
    ].find((el) => el.getAttribute('placeholder') !== 'Type a custom answer...')!;
    const noteSetter = Object.getOwnPropertyDescriptor(
      noteEl instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype,
      'value'
    )!.set!;
    act(() => {
      noteSetter.call(noteEl, 'secret-note-value');
      noteEl.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={sessionId}
          sessionStatus={{ type: 'idle' }}
          sessionHistory={[] as unknown as SessionDoc['history']}
          interactions={makeQueue({ pending: [] })}
          onRecoveredDraft={onRecoveredDraft}
        />
      )
    );
    expect(onRecoveredDraft).not.toHaveBeenCalled();
    expect(sessionDraftsCache.get(sessionId)).toBeUndefined();
  });

  it('does not recover draft when the user explicitly submits or cancels', async () => {
    const sessionId = 'session-explicit' as SessionId;
    const { entry } = makeQuestionEntry({ requestId: 'req-submit' });
    const onRecoveredDraft = vi.fn();
    const respond = vi.fn(async () => {});

    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={sessionId}
          sessionStatus={{ type: 'requestPermission' }}
          sessionHistory={[] as unknown as SessionDoc['history']}
          interactions={makeQueue({ pending: [entry], respond })}
          onRecoveredDraft={onRecoveredDraft}
        />
      )
    );
    typeInto(
      'textarea[placeholder="Type a custom answer..."], input[placeholder="Type a custom answer..."]',
      'Submitted thought'
    );
    const submitBtn = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Submit'
    )!;
    await act(async () => {
      submitBtn.click();
    });
    expect(respond).toHaveBeenCalledTimes(1);
    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={sessionId}
          sessionStatus={{ type: 'idle' }}
          sessionHistory={[] as unknown as SessionDoc['history']}
          interactions={makeQueue({ pending: [] })}
          onRecoveredDraft={onRecoveredDraft}
        />
      )
    );
    expect(onRecoveredDraft).not.toHaveBeenCalled();

    // Cancel path also skips recovery.
    const cancelEntry = makeQuestionEntry({
      requestId: 'req-cancel',
      interactionId: 'int-cancel',
    }).entry;
    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={sessionId}
          sessionStatus={{ type: 'requestPermission' }}
          sessionHistory={[] as unknown as SessionDoc['history']}
          interactions={makeQueue({ pending: [cancelEntry], respond })}
          onRecoveredDraft={onRecoveredDraft}
        />
      )
    );
    typeInto(
      'textarea[placeholder="Type a custom answer..."], input[placeholder="Type a custom answer..."]',
      'Discarded thought'
    );
    const cancelBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Cancel"]')!;
    await act(async () => {
      cancelBtn.click();
    });
    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={sessionId}
          sessionStatus={{ type: 'idle' }}
          sessionHistory={[] as unknown as SessionDoc['history']}
          interactions={makeQueue({ pending: [] })}
          onRecoveredDraft={onRecoveredDraft}
        />
      )
    );
    expect(onRecoveredDraft).not.toHaveBeenCalled();
  });

  it('keeps async questions visible when sessionStatus is idle', async () => {
    const { toolCall } = makeQuestionEntry({ requestId: 'async-q', asyncDelivery: true });
    const history = [
      { id: 'turn-async', role: 'assistant', items: [toolCall] },
    ] as unknown as SessionDoc['history'];
    expect(hasPendingAskUserQuestion({ type: 'idle' }, history)).toBe(true);

    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={'session-async' as SessionId}
          sessionStatus={{ type: 'idle' }}
          sessionHistory={history}
        />
      )
    );
    expect(container.textContent).toContain('Why this option?');
  });

  it('keeps usePendingInteractions snapshot stable across runtime and userId ref churn', async () => {
    const { entry } = makeQuestionEntry({ requestId: 'stable-q' });
    const requestSessionInteractions = vi.fn(async () => ({
      type: 'session/list-interactions_response' as const,
      sessionId: 'session-stable',
      pending: [
        {
          interactionId: 'int-stable',
          turnId: 'turn-1',
          createdAt: 1,
          toolCall: entry.toolCall as Record<string, unknown>,
        },
      ],
    }));
    const observed: number[] = [];
    function Harness({ runtime, userId }: { runtime: WorkspaceRuntime; userId: string }) {
      const q = usePendingInteractions({
        runtime,
        machineId: 'm-1' as MachineId,
        sessionId: 'session-stable' as SessionId,
        userId,
        supported: true,
        holdSupported: true,
        visible: true,
        connection: 'connected',
        status: 'requestPermission',
      });
      observed.push(q?.pending.length ?? -1);
      return <div data-count={String(q?.pending.length ?? 0)} />;
    }

    await act(async () => {
      root.render(
        <Harness
          runtime={{ requestSessionInteractions } as unknown as WorkspaceRuntime}
          userId="u-1"
        />
      );
    });
    expect(container.querySelector('[data-count]')?.getAttribute('data-count')).toBe('1');
    const callsAfterMount = requestSessionInteractions.mock.calls.length;

    observed.length = 0;
    await act(async () => {
      root.render(
        <Harness
          runtime={
            {
              requestSessionInteractions: (...args: unknown[]) =>
                requestSessionInteractions(
                  ...(args as Parameters<typeof requestSessionInteractions>)
                ),
            } as unknown as WorkspaceRuntime
          }
          userId="u-2"
        />
      );
    });
    expect(container.querySelector('[data-count]')?.getAttribute('data-count')).toBe('1');
    expect(observed.every((count) => count === 1)).toBe(true);
    expect(requestSessionInteractions.mock.calls.length).toBe(callsAfterMount);
  });

  it('keeps canonical async question visible and answerable after idle and preserves/recovers drafts across bindingToken rotation', async () => {
    const sessionId = 'session-canonical-5664' as SessionId;
    const base = makeQuestionEntry({
      requestId: 'req-canon-async',
      asyncDelivery: true,
      interactionId: 'bt_canon_v1',
    });
    const entryV1: PendingPermission = {
      ...base.entry,
      interactionId: 'bt_canon_v1',
      bindingToken: 'bt_canon_v1',
    };
    const entryV2: PendingPermission = {
      ...base.entry,
      interactionId: 'bt_canon_v2',
      bindingToken: 'bt_canon_v2',
    };
    const hold = vi.fn();
    const respond = vi.fn(async () => {});
    const onRecoveredDraft = vi.fn();

    // 1. Even when sessionStatus is idle (turn finished), canonical async question renders.
    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={sessionId}
          sessionStatus={{ type: 'idle' }}
          sessionHistory={[] as unknown as SessionDoc['history']}
          interactions={makeQueue({ pending: [entryV1], hold, respond })}
          onRecoveredDraft={onRecoveredDraft}
        />
      )
    );
    expect(container.textContent).toContain('Why this option?');

    // 2. Typing triggers hold and stores draft.
    const inputBefore = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      'textarea[placeholder="Type a custom answer..."], input[placeholder="Type a custom answer..."]'
    )!;
    typeInto(
      'textarea[placeholder="Type a custom answer..."], input[placeholder="Type a custom answer..."]',
      'Canonical async draft'
    );
    expect(hold).toHaveBeenCalledWith(entryV1);

    // 3. Watch reconnect rotates bindingToken for the same requestId: input DOM node must stay mounted!
    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={sessionId}
          sessionStatus={{ type: 'idle' }}
          sessionHistory={[] as unknown as SessionDoc['history']}
          interactions={makeQueue({ pending: [entryV2], hold, respond })}
          onRecoveredDraft={onRecoveredDraft}
        />
      )
    );
    const inputAfter = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      'textarea[placeholder="Type a custom answer..."], input[placeholder="Type a custom answer..."]'
    )!;
    expect(inputAfter).toBe(inputBefore);
    expect(inputAfter.value).toBe('Canonical async draft');

    // 4. Unexpected disappearance recovers the non-secret draft to composer.
    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={sessionId}
          sessionStatus={{ type: 'idle' }}
          sessionHistory={[] as unknown as SessionDoc['history']}
          interactions={makeQueue({ pending: [], hold, respond })}
          onRecoveredDraft={onRecoveredDraft}
        />
      )
    );
    expect(onRecoveredDraft).toHaveBeenCalledTimes(1);
    expect(onRecoveredDraft).toHaveBeenCalledWith('Canonical async draft');

    // 5. Reappearing canonical async question while idle is answerable via interactions.respond.
    await act(async () =>
      root.render(
        <FloatingPermissionRequest
          sessionId={sessionId}
          sessionStatus={{ type: 'idle' }}
          sessionHistory={[] as unknown as SessionDoc['history']}
          interactions={makeQueue({ pending: [entryV2], hold, respond })}
          onRecoveredDraft={onRecoveredDraft}
        />
      )
    );
    typeInto(
      'textarea[placeholder="Type a custom answer..."], input[placeholder="Type a custom answer..."]',
      'Final async answer'
    );
    const submitBtn = [...container.querySelectorAll('button')].find(
      (btn) => btn.textContent?.trim() === 'Submit'
    )!;
    await act(async () => {
      submitBtn.click();
    });
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond.mock.calls[0]?.[0]).toEqual(entryV2);
  });
});
