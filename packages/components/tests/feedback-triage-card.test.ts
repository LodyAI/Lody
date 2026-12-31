import { describe, expect, it } from 'vitest';
import type { TriageCard } from '@lody/shared/plugins/feedback-triage';
import { pullRequestOfCard } from '../src/plugins/builtins/feedback-triage/pull-request';
import { triageCardDate } from '../src/plugins/builtins/feedback-triage/triage-date';

const card = (over: Partial<TriageCard>): TriageCard => ({
  sourceKey: 'github:pr:lodyai/lody#12',
  sourceKind: 'github_pr',
  sourceId: '#12',
  repo: 'LodyAI/Lody',
  labels: [],
  title: 'Synthetic',
  summary: 'Synthetic',
  background: '',
  nextSteps: '',
  status: 'pending',
  history: [],
  createdAt: new Date(2026, 11, 20, 9).getTime(),
  updatedAt: 0,
  ...over,
});

describe('feedback triage card', () => {
  it('names a pull request to close only when the card agrees with itself', () => {
    const pull = 'https://github.com/LodyAI/Lody/pull/12';
    const target = { repoFullName: 'LodyAI/Lody', number: 12 };
    expect(pullRequestOfCard(card({ url: pull }))).toEqual(target);
    expect(pullRequestOfCard(card({}))).toEqual(target);
    expect(pullRequestOfCard(card({ url: 'https://github.com/LodyAI/Lody/pull/13' }))).toBeNull();
    expect(pullRequestOfCard(card({ url: 'https://github.com/other/repo/pull/12' }))).toBeNull();
    expect(pullRequestOfCard(card({ url: pull, sourceKind: 'github_issue' }))).toBeNull();
    expect(pullRequestOfCard(card({ repo: undefined }))).toBeNull();
  });

  it('says how long ago by calendar day, and falls back to when the card was added', () => {
    const now = new Date(2026, 11, 31, 10);
    const said = (sourceCreatedAt: string | undefined, locale = 'en') => {
      const { kind, relative } = triageCardDate(card({ sourceCreatedAt }), now, locale);
      return `${kind} ${relative}`;
    };
    expect(said(new Date(2026, 11, 31, 7).toISOString())).toBe('opened 3 hours ago');
    // 25 hours back is yesterday; 47 hours back is the day before.
    expect(said(new Date(2026, 11, 30, 9).toISOString(), 'zh-CN')).toBe('opened 昨天');
    expect(said(new Date(2026, 11, 29, 11).toISOString())).toBe('opened 2 days ago');
    expect(said('2026-12-31')).toBe('opened today');
    expect(said(undefined)).toBe('added 1 week ago');
    expect(said('not a date')).toBe('added 1 week ago');
  });
});
