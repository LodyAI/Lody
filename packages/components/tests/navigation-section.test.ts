import { describe, expect, it } from 'vitest';
import { resolveNavigationSection } from '../src/atoms/navigation-section';

const section = (pathname: string, selectedSessionId: string | null = null) =>
  resolveNavigationSection({
    pathname,
    workspaceSlug: 'acme',
    selectedSessionId,
    botHostedSessions: new Map([['child', 'atlas']]),
  });

describe('resolveNavigationSection', () => {
  it('follows the Bot when its conversation fills the page', () => {
    expect(section('/acme/bots/atlas')).toBe('bot');
    expect(section('/acme/sessions/child', 'child')).toBe('bot');
    expect(section('/acme/sessions/mine', 'mine')).toBe('session');
    expect(section('/acme/chat')).toBe('session');
  });

  it('leaves the list alone on pages that belong to neither', () => {
    for (const page of ['today', 'prs', 'schedules', 'archive']) {
      expect(section(`/acme/${page}`)).toBeNull();
    }
  });
});
