// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { MachineRef, MachineSummary } from '@lody/plugin-sdk/client';
import { DEFAULT_TRIAGE_SETTINGS, type TriageCard } from '@lody/shared/plugins/feedback-triage';
import { builtinDigest } from '../src/plugins/builtins/manifest-text';
import {
  pluginMachineInstallations,
  selectPluginMachineRow,
} from '../src/plugins/builtins/plugin-machines';
import { pullRequestOfCard } from '../src/plugins/builtins/feedback-triage/pull-request';
import { triageCardDate } from '../src/plugins/builtins/feedback-triage/triage-date';
import { ownsArrowKeys } from '../src/plugins/builtins/feedback-triage/triage-deck';
import { buildTriageSessionRequest } from '../src/plugins/builtins/feedback-triage/triage-deck-screen';
import { makePresetId } from '../src/plugins/builtins/feedback-triage/triage-settings';

const card = (over: Partial<TriageCard>): TriageCard => ({
  sourceKey: 'github:pr:acme/studio#12',
  sourceKind: 'github_pr',
  sourceId: '#12',
  repo: 'acme/studio',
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

describe('feedback triage client invariants', () => {
  it('names a pull request to close only when the card agrees with itself', () => {
    const pull = 'https://github.com/acme/studio/pull/12';
    const target = { repoFullName: 'acme/studio', number: 12 };
    expect(pullRequestOfCard(card({ url: pull }))).toEqual(target);
    expect(pullRequestOfCard(card({}))).toEqual(target);
    expect(pullRequestOfCard(card({ url: 'https://github.com/acme/studio/pull/13' }))).toBeNull();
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

  it('excludes compiled builtin workspace entries and picks the best machine row', () => {
    const mOnline = { workspaceId: 'ws', machineId: 'm-online' } as MachineRef;
    const mInstalled = { workspaceId: 'ws', machineId: 'm-installed' } as MachineRef;
    const mOffline = { workspaceId: 'ws', machineId: 'm-offline' } as MachineRef;

    const installations = pluginMachineInstallations('feedback-triage', [
      {
        pluginId: 'feedback-triage',
        enabled: true,
        clientDigest: builtinDigest('feedback-triage'),
        machine: mOffline,
      },
      { pluginId: 'feedback-triage', enabled: false, machine: mInstalled },
      { pluginId: 'feedback-triage', enabled: true, machine: mOnline },
      { pluginId: 'instabox', enabled: true, machine: mOffline },
    ]);

    expect([...installations.installed].sort()).toEqual(['m-installed', 'm-online']);
    expect([...installations.enabled.keys()]).toEqual(['m-online']);

    const rows: MachineSummary[] = [
      { machine: mOffline, name: 'Offline', presence: 'offline', agentConfigs: [] },
      { machine: mInstalled, name: 'Installed', presence: 'online', agentConfigs: [] },
      { machine: mOnline, name: 'Enabled', presence: 'online', agentConfigs: [] },
    ];
    expect(selectPluginMachineRow(rows, installations)?.machine.machineId).toBe('m-online');
    expect(selectPluginMachineRow(rows, installations, 'm-offline')?.machine.machineId).toBe(
      'm-offline'
    );
  });

  it('guards arrow-key shortcuts inside inputs, tabs, menus, dialogs, and expanded popups', () => {
    const host = document.createElement('div');
    host.innerHTML = `
      <div role="tablist"><button role="tab">Deck</button></div>
      <div role="menu"><button role="menuitem">Item</button></div>
      <div role="alertdialog"><button>Confirm</button></div>
      <button aria-expanded="true" aria-haspopup="listbox"><span>Sort</span></button>
      <div contenteditable="true"><span>Draft</span></div>
      <input type="text" />
      <article><p>Card body</p></article>
    `;

    expect(ownsArrowKeys(host.querySelector('[role="tab"]'))).toBe(true);
    expect(ownsArrowKeys(host.querySelector('[role="menuitem"]'))).toBe(true);
    expect(ownsArrowKeys(host.querySelector('[role="alertdialog"] button'))).toBe(true);
    expect(ownsArrowKeys(host.querySelector('[aria-expanded="true"] span'))).toBe(true);
    expect(ownsArrowKeys(host.querySelector('[contenteditable="true"] span'))).toBe(true);
    expect(ownsArrowKeys(host.querySelector('input'))).toBe(true);
    expect(ownsArrowKeys(host.querySelector('article p'))).toBe(false);
  });

  it('builds session dispatch requests with project targeting, role precedence, and PR linking', () => {
    const machine = { workspaceId: 'ws', machineId: 'm-1' } as MachineRef;
    const settings = {
      ...DEFAULT_TRIAGE_SETTINGS,
      defaultRoleId: 'role-default',
      targetProjectId: 'proj-studio',
    };
    const prCard = card({ url: 'https://github.com/acme/studio/pull/12' });

    const prDispatch = buildTriageSessionRequest(machine, settings, prCard, {
      promptTemplate: 'Review {{title}}',
      roleId: 'role-override',
      requestId: 'req-1',
    });
    expect(prDispatch.target).toEqual({
      workspaceId: 'ws',
      machineId: 'm-1',
      projectId: 'proj-studio',
    });
    expect(prDispatch.request.roleId).toBe('role-override');
    expect(prDispatch.request.pullRequestUrl).toBe(prCard.url);

    const issueDispatch = buildTriageSessionRequest(
      machine,
      { ...settings, targetProjectId: undefined },
      card({ sourceKind: 'github_issue' }),
      { promptTemplate: 'Investigate', requestId: 'req-2' }
    );
    expect(issueDispatch.target).toBe(machine);
    expect(issueDispatch.request.roleId).toBe('role-default');
    expect(issueDispatch.request.pullRequestUrl).toBeUndefined();
  });

  it('slugifies and deduplicates custom right-action preset IDs', () => {
    const existing = [
      { id: 'custom-action', label: 'Custom action', promptTemplate: '{{card}}' },
      { id: 'custom-action-2', label: 'Custom action', promptTemplate: '{{card}}' },
    ];
    expect(makePresetId('Custom action', existing)).toBe('custom-action-3');
    expect(makePresetId('自定义动作', [])).toBe('action');
  });
});
