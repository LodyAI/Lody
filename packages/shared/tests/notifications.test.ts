import { describe, expect, it } from 'vitest';
import type { SessionId, WorkspaceId } from '../src/ids';
import {
  formatNotification,
  notificationMessages,
  resolveNotificationPresentation,
  notificationPresentationSchema,
  projectTurnAttention,
  turnOutcomeKey,
  type TurnOutcomeFact,
} from '../src/notifications';

const fact: TurnOutcomeFact = {
  scope: { workspaceId: 'workspace' as WorkspaceId, recipientId: 'user' },
  sessionId: 'session' as SessionId,
  turnId: 'turn',
  audience: { kind: 'user' },
  outcome: { kind: 'succeeded' },
};

describe('notification source policy', () => {
  it.each(['succeeded', 'failed', 'unknown'] as const)(
    'preserves %s as an actionable user result',
    (kind) => {
      const item = projectTurnAttention({ ...fact, outcome: { kind, code: 'synthetic' } });
      expect(item).toEqual({
        id: JSON.stringify(['turn', 'workspace', 'user', 'session', 'turn']),
        scope: fact.scope,
        source: { kind: 'session', sessionId: fact.sessionId, turnId: fact.turnId },
        outcome: kind,
      });
    }
  );
  it('skips cancelled, delegated and unknown-provenance results', () => {
    expect(projectTurnAttention({ ...fact, outcome: { kind: 'cancelled' } })).toBeNull();
    expect(
      projectTurnAttention({
        ...fact,
        audience: { kind: 'agent', sessionId: 'parent' as SessionId, turnId: 'parent-turn' },
      })
    ).toBeNull();
    expect(projectTurnAttention({ ...fact, audience: { kind: 'unknown' } })).toBeNull();
  });
  it('keeps the existing provider identity across outcome changes and separates recipient/source turns', () => {
    expect(projectTurnAttention({ ...fact, outcome: { kind: 'failed', code: 'error' } })?.id).toBe(
      turnOutcomeKey(fact)
    );
    expect(turnOutcomeKey({ ...fact, turnId: 'next' })).not.toBe(turnOutcomeKey(fact));
    expect(turnOutcomeKey({ ...fact, scope: { ...fact.scope, recipientId: 'other' } })).not.toBe(
      turnOutcomeKey(fact)
    );
  });
});

describe('notification presentation', () => {
  it('extracts only the last nonempty assistant text and bounds Unicode previews', () => {
    const items = [
      { type: 'text', text: 'Earlier progress' },
      { type: 'thought', text: 'Private reasoning' },
      { type: 'text', text: ' Done\nwith\u202e checks. ' },
      { type: 'tool_call', text: 'Tool output' },
      { type: 'text', text: '  ' },
    ];
    const previewOf = (items: unknown[], role: 'assistant' | 'user' = 'assistant') =>
      resolveNotificationPresentation({}, [], { reply: { role, items } }).replyPreview;
    expect(previewOf(items)).toBe('Done with checks.');
    expect(previewOf(items, 'user')).toBeUndefined();
    expect(previewOf([{ type: 'thought', text: 'Reasoning only' }])).toBeUndefined();
    const preview = previewOf([{ type: 'text', text: '🚀'.repeat(250) }]);
    expect(preview).toBe('🚀'.repeat(199) + '…');
    expect(
      notificationPresentationSchema.parse({ kind: 'conversation', replyPreview: preview })
        .replyPreview
    ).toBe(preview);
    expect(
      notificationPresentationSchema.safeParse({
        kind: 'conversation',
        replyPreview: 'a'.repeat(401),
      }).success
    ).toBe(false);
  });

  it('selects only visible Bot message bodies even when a private status follows the reply', () => {
    const botPreview = (...items: unknown[]) =>
      resolveNotificationPresentation({ bot: { version: 1 } }, [], {
        reply: { role: 'assistant', items },
      }).replyPreview;
    const card = { type: 'bot_message', id: 'choice', body: '', card: { title: 'Decision' } };
    const status = { type: 'text', text: 'Internal status' };
    expect(botPreview(card, status)).toBeUndefined();
    expect(
      botPreview(
        { type: 'bot_message', id: 'first', body: 'Earlier progress' },
        { type: 'bot_message', id: 'result', body: ' Ready\nfor review. ' },
        { type: 'bot_message', id: '  ', body: 'Invalid bubble' },
        { type: 'bot_message', body: 'No message ID' },
        card,
        status
      )
    ).toBe('Ready for review.');
  });

  it('appends reply excerpts after context in both languages and omits them from requests', () => {
    const presentation = {
      kind: 'conversation' as const,
      conversationTitle: 'Fix sign-in',
      projectName: 'lody',
      pullRequestNumber: 15,
      replyPreview: 'Fixed and verified.',
    };
    for (const language of ['en', 'zh', 'zh_Hant', 'ja', 'ko', 'es', 'fr', 'ru'] as const) {
      const translate = (key: keyof typeof notificationMessages.en) =>
        notificationMessages[language][key];
      for (const event of ['succeeded', 'failed', 'unknown'] as const) {
        const formatted = formatNotification(event, presentation, translate);
        expect(formatted.title).toBe('Fix sign-in');
        expect(formatted.body).toBe(
          `${event === 'succeeded' ? '' : translate(`notifications.copy.conversation.${event}`) + ' '}lody PR #15\nFixed and verified.`
        );
      }
      expect(formatNotification('permission', presentation, translate).body).not.toContain(
        'Fixed and verified.'
      );
      expect(
        formatNotification('succeeded', { kind: 'conversation', replyPreview: 'Done.' }, translate)
          .body
      ).toBe('Done.');
      expect(
        formatNotification('succeeded', { kind: 'conversation', replyPreview: '  ' }, translate)
          .body
      ).toBe(translate('notifications.copy.openConversation'));
    }
  });
  const meta = {
    title: 'Fix sign-in',
    project: { kind: 'github' as const, repoFullName: 'team/lody', branch: 'main' },
  };
  const scheduled = {
    id: 'scheduled-input',
    scheduleRun: {
      scheduleId: 'daily',
      turnId: 'scheduled-input',
      title: 'Daily dependency check',
    },
  };
  const translate = (key: keyof typeof notificationMessages.zh) => notificationMessages.zh[key];

  it('separates scheduled work from manual input and copied input in the same conversation', () => {
    const presentation = resolveNotificationPresentation(meta, [scheduled]);
    expect(formatNotification('failed', presentation, translate)).toEqual({
      title: 'Fix sign-in',
      body: '定时任务失败 lody Daily dependency check',
    });
    for (const inputs of [
      [{ id: 'manual' }],
      [{ ...scheduled, id: 'edit-and-resend' }],
      [scheduled, { id: 'manual' }],
    ]) {
      expect(
        formatNotification('succeeded', resolveNotificationPresentation(meta, inputs), translate)
      ).toEqual({
        title: 'Fix sign-in',
        body: 'lody',
      });
    }
  });

  it('uses the originating task across summaries, but never chooses one task from mixed origins', () => {
    expect(
      resolveNotificationPresentation(meta, [
        scheduled,
        { ...scheduled, id: 'next', scheduleRun: { ...scheduled.scheduleRun, turnId: 'next' } },
      ]).kind
    ).toBe('schedule');
    expect(
      resolveNotificationPresentation(meta, [
        scheduled,
        { ...scheduled, scheduleRun: { ...scheduled.scheduleRun, scheduleId: 'another' } },
      ]).kind
    ).toBe('conversation');
    expect(
      formatNotification('question', resolveNotificationPresentation(meta, [scheduled]), translate)
        .body
    ).toBe('定时任务需要回答 lody Daily dependency check');
  });

  it('preserves the latest active PR in conversation and scheduled notifications', () => {
    const pullRequests = [
      { url: 'https://github.com/team/lody/pull/12', status: 'open' as const },
      { url: 'https://github.com/team/lody/pull/15', status: 'draft' as const },
      { url: 'https://github.com/team/lody/pull/18', status: 'merged' as const },
    ];
    for (const inputs of [[], [scheduled]]) {
      const presentation = resolveNotificationPresentation({ ...meta, pullRequests }, inputs);
      expect(notificationPresentationSchema.parse(presentation).pullRequestNumber).toBe(15);
      for (const event of ['succeeded', 'failed', 'unknown', 'permission', 'question'] as const) {
        expect(formatNotification(event, presentation, translate)).toEqual({
          title: 'Fix sign-in',
          body: `${event === 'succeeded' ? '' : `${translate(`notifications.copy.${presentation.kind}.${event}`)} `}lody PR #15${inputs.length ? ' Daily dependency check' : ''}`,
        });
      }
    }
    const finished = resolveNotificationPresentation(
      { pullRequests: [{ url: 'https://github.com/team/lody/pull/18', status: 'merged' }] },
      []
    );
    expect(formatNotification('succeeded', finished, translate).body).toBe('PR #18');
  });

  it('retains legacy PR recency and number while preferring the canonical URL', () => {
    const pullRequests = [
      {
        url: 'https://github.com/team/lody/pull/21',
        number: 99,
        status: 'open' as const,
        reportedAt: '2026-10-18',
      },
      {
        url: 'https://github.com/team/lody/pull/22',
        status: 'open' as const,
        reportedAt: '2026-10-17',
      },
    ];
    expect(resolveNotificationPresentation({ pullRequests }, []).pullRequestNumber).toBe(21);
    expect(
      resolveNotificationPresentation(
        { pullRequests: [{ url: '', number: 23, status: 'open' }] },
        []
      ).pullRequestNumber
    ).toBe(23);
    expect(
      resolveNotificationPresentation({ pullRequests: [{ url: 'invalid', status: 'open' }] }, [])
        .pullRequestNumber
    ).toBeUndefined();
    for (const number of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        notificationPresentationSchema.safeParse({
          kind: 'conversation',
          pullRequestNumber: number,
        }).success
      ).toBe(false);
    }
  });

  it('keeps the conversation title even for schedules and omits a repeated task name', () => {
    const presentation = resolveNotificationPresentation({ title: scheduled.scheduleRun.title }, [
      scheduled,
    ]);
    expect(formatNotification('succeeded', presentation, translate)).toEqual({
      title: 'Daily dependency check',
      body: '打开对话查看详情。',
    });
    expect(
      formatNotification('failed', resolveNotificationPresentation({}, [scheduled]), translate)
    ).toEqual({
      title: '未命名对话',
      body: '定时任务失败 Daily dependency check',
    });
  });

  it('bounds and cleans display names without including local paths', () => {
    const presentation = resolveNotificationPresentation(
      { title: '🚀'.repeat(200), project: { kind: 'local', localProjectId: 'local' as never } },
      [],
      { localProjectName: ' My\nProject\u202e ' }
    );
    expect(presentation.projectName).toBe('My Project');
    expect(Array.from(presentation.conversationTitle ?? '')).toHaveLength(160);
    expect(presentation.conversationTitle?.endsWith('…')).toBe(true);
    expect(notificationPresentationSchema.safeParse(presentation).success).toBe(true);
    expect(formatNotification('unknown', undefined, translate)).toEqual({
      title: '未命名对话',
      body: '执行中断',
    });
  });
});
