import { test, expect } from '../harness/fixtures.js';

const AGENT_NAME = 'Deterministic Role E2E Agent';
const ROLE_NAME = 'Deterministic Reviewer';
const EDITED_ROLE_NAME = 'Edited Deterministic Reviewer';
const INITIAL_INSTRUCTION = 'Follow the frozen initial Agent Role instruction.';
const EDITED_INSTRUCTION = 'Follow the edited Agent Role instruction after dispatch.';
const TASK_PROMPT = 'Verify frozen Agent Role provenance in an active Session.';
const RESPONSE_TEXT = 'Synthetic role-bound review complete.';

type SessionMetaEvidence = {
  id?: string;
  machineId?: string;
  agentConfigId?: string;
  agentRoleId?: string;
  agentRoleRevision?: number;
};

type ActiveInvocationEvidence = {
  type: string;
  sessionId: string;
  active: boolean;
  sourceTurnId?: string;
  inputConfig?: Record<string, unknown>;
};

test(
  'create an Agent Role and freeze its execution target into a Session',
  {
    tag: ['@lody', '@essence', '@P1', '@runtime-simulator', '@isolated', '@LODY-ROLE-001'],
  },
  async ({ desktop, startAcp }) => {
    const acp = await startAcp({
      onPrompt: () => ({
        type: 'stream-and-hold',
        prefix: '',
        holdKey: 'role-001',
        afterReleaseText: RESPONSE_TEXT,
      }),
    });
    await desktop.seedAgent({ name: AGENT_NAME, server: acp, select: false });

    const settings = await desktop.openSettings('agent-roles');
    await settings
      .getByRole('button', { name: /^(Add role|添加角色)$/u })
      .first()
      .click();
    const editor = desktop.page.getByRole('dialog', {
      name: /^(New Agent Role|新建 Agent 角色)$/u,
    });
    await editor.getByLabel(/^(Name|名称)$/u).fill(ROLE_NAME);
    await editor.getByLabel(/^(Default instruction|默认指令)$/u).fill(INITIAL_INSTRUCTION);

    const machineRow = editor.locator('[data-machine-id] > button[aria-expanded]');
    await expect(machineRow).toHaveCount(1);
    await expect(machineRow).toHaveAttribute('aria-expanded', 'true');
    await editor.getByLabel(/^(Agent config|Agent 配置)$/u).click();
    await desktop.page.getByRole('option', { name: AGENT_NAME, exact: true }).click();
    await editor.getByRole('button', { name: /^(Create role|创建角色)$/u }).click();
    await expect(editor).toBeHidden({ timeout: 20_000 });
    await expect(settings.getByText(ROLE_NAME, { exact: true })).toBeVisible();
    await desktop.closeSettings();

    const reopened = await desktop.openSettings('agent-roles');
    await expect(reopened.getByText(ROLE_NAME, { exact: true })).toBeVisible();
    await desktop.closeSettings();

    await desktop.runConfigTrigger.click();
    const roleMenu = desktop.page.getByTestId('run-config-role-trigger');
    await roleMenu.focus();
    await roleMenu.press('ArrowRight');
    const roleOption = desktop.page
      .getByRole('menuitemradio')
      .filter({ has: desktop.page.getByText(ROLE_NAME, { exact: true }) });
    await expect(roleOption).toBeEnabled({ timeout: 10_000 });
    await roleOption.press('Enter');
    await expect(desktop.runConfigTrigger).toContainText(ROLE_NAME);

    await desktop.sendPrompt(TASK_PROMPT);
    await expect(desktop.page).toHaveURL(/#\/local\/sessions\/[^/?#]+(?:\?.*)?$/u, {
      timeout: 30_000,
    });
    const sessionId = decodeURIComponent(
      /#\/local\/sessions\/([^?]+)/u.exec(desktop.page.url())![1]!
    );

    const promptEvent = await acp.waitForEvent(
      (e) => e.event === 'prompt-start' && e.promptText?.includes(TASK_PROMPT) === true,
      20_000,
      'role-bound prompt-start'
    );
    expect(promptEvent.sessionId).toEqual(expect.any(String));
    expect(promptEvent.promptText).toContain(INITIAL_INSTRUCTION);

    const readMetaAndInvocation = async () =>
      await desktop.page.evaluate(async (id) => {
        const repo = (
          window as typeof window & {
            repo?: { getDocMeta(roomId: string): Promise<{ meta?: unknown } | undefined> };
          }
        ).repo;
        const entry = await repo!.getDocMeta(`session-${id}`);
        const meta = entry!.meta as SessionMetaEvidence;
        const platform = (await window.ipc!.invoke('localPlatform.getSnapshot')) as {
          workspace?: { workspaceId?: string };
        };
        const response = (await window.ipc!.invoke('machineRpc.send', {
          method: 'session/get-active-invocation-context',
          machineId: meta.machineId,
          workspaceId: platform.workspace!.workspaceId,
          params: { sessionId: id },
        })) as { ok?: boolean; result?: ActiveInvocationEvidence; error?: string };
        if (!response.ok || !response.result) {
          throw new Error(response.error ?? 'Active invocation RPC failed');
        }
        return { meta, invocation: response.result };
      }, sessionId);

    const accepted = await readMetaAndInvocation();
    expect(accepted.meta.agentRoleId).toEqual(expect.any(String));
    expect(accepted.meta.agentRoleRevision).toBe(1);
    expect(accepted.meta.machineId).toEqual(expect.any(String));
    expect(accepted.meta.agentConfigId).toEqual(expect.any(String));
    expect(accepted.invocation).toMatchObject({
      type: 'session/active-invocation-context',
      sessionId,
      active: true,
      sourceTurnId: expect.any(String),
      inputConfig: {
        agentRoleId: accepted.meta.agentRoleId,
        agentRoleRevision: 1,
      },
    });
    expect(String(accepted.invocation.inputConfig?.prompt)).toContain(INITIAL_INSTRUCTION);
    expect(String(accepted.invocation.inputConfig?.prompt)).toContain(TASK_PROMPT);

    const editSettings = await desktop.openSettings('agent-roles');
    await editSettings.getByRole('button', { name: /^(Edit|编辑)$/u }).click();
    const editDialog = desktop.page.getByRole('dialog', {
      name: /^(Edit Agent Role|编辑 Agent 角色)$/u,
    });
    await editDialog.getByLabel(/^(Name|名称)$/u).fill(EDITED_ROLE_NAME);
    await editDialog.getByLabel(/^(Default instruction|默认指令)$/u).fill(EDITED_INSTRUCTION);
    await editDialog.getByRole('button', { name: /^(Save|保存)$/u }).click();
    await expect(editDialog).toBeHidden({ timeout: 20_000 });
    await expect(editSettings.getByText(EDITED_ROLE_NAME, { exact: true })).toBeVisible();
    await desktop.closeSettings();

    const afterEdit = await readMetaAndInvocation();
    expect(afterEdit.meta.agentRoleId).toBe(accepted.meta.agentRoleId);
    expect(afterEdit.meta.agentRoleRevision).toBe(accepted.meta.agentRoleRevision);
    expect(afterEdit.meta.machineId).toBe(accepted.meta.machineId);
    expect(afterEdit.meta.agentConfigId).toBe(accepted.meta.agentConfigId);
    expect(afterEdit.invocation.sourceTurnId).toBe(accepted.invocation.sourceTurnId);
    expect(afterEdit.invocation.inputConfig).toEqual(accepted.invocation.inputConfig);
    expect(String(afterEdit.invocation.inputConfig?.prompt)).not.toContain(EDITED_INSTRUCTION);

    const deleteSettings = await desktop.openSettings('agent-roles');
    await deleteSettings.getByRole('button', { name: /^(Remove|移除)$/u }).click();
    const confirmation = desktop.page.getByRole('alertdialog');
    await expect(confirmation.getByText(EDITED_ROLE_NAME)).toBeVisible();
    await confirmation.getByRole('button', { name: /^(Remove|移除)$/u }).click();
    await expect(deleteSettings.getByText(EDITED_ROLE_NAME, { exact: true })).toBeHidden({
      timeout: 20_000,
    });
    await desktop.closeSettings();

    acp.releaseHold('role-001');
    await expect(desktop.page.locator('p').filter({ hasText: RESPONSE_TEXT })).toHaveText(
      RESPONSE_TEXT,
      { timeout: 30_000 }
    );
    const completed = await acp.waitForEvent(
      (e) => e.event === 'prompt-end' && e.sessionId === promptEvent.sessionId,
      20_000,
      'role prompt-end after release'
    );
    expect(completed.stopReason).toBe('end_turn');

    await desktop.archiveCurrentSession();
    await expect(desktop.page).toHaveURL(/#\/local\/chat(?:\?.*)?$/u, { timeout: 20_000 });
    await acp.waitForProcessesExited([promptEvent.pid]);
    await desktop.openArchive();
    await desktop.deleteArchivedSessionPermanently(sessionId);

    const finalSettings = await desktop.openSettings('agent-roles');
    await expect(finalSettings.getByText(ROLE_NAME, { exact: true })).toBeHidden();
    await expect(finalSettings.getByText(EDITED_ROLE_NAME, { exact: true })).toBeHidden();
    await desktop.closeSettings();
  }
);
