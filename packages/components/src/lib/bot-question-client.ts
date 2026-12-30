import type {
  BotQuestionHumanAction,
  MachineId,
  SessionBotQuestionResponse,
  SessionId,
  WorkspaceId,
} from '@lody/shared';
import { sendLocalSessionControl } from '@/lib/electron-ipc-client';

export async function sendBotQuestionAction(args: {
  machineId: MachineId;
  workspaceId: WorkspaceId;
  sessionId: SessionId;
  action: BotQuestionHumanAction;
}): Promise<{ ok: true; response: SessionBotQuestionResponse } | { ok: false; error?: string }> {
  try {
    const res = await sendLocalSessionControl({
      type: 'session/bot-question',
      machineId: args.machineId,
      workspaceId: args.workspaceId,
      sessionId: args.sessionId,
      action: args.action,
    });
    if (!res.ok) return { ok: false, error: res.error };
    const response = Array.isArray(res.responses)
      ? res.responses.find(
          (item): item is SessionBotQuestionResponse =>
            item.type === 'session/bot-question_response'
        )
      : undefined;
    if (!response) return { ok: false };
    if (!response.ok) return { ok: false, error: response.error };
    return { ok: true, response };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
