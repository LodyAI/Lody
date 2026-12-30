import type {
  BotInboxHumanActionRequest,
  LocalSessionControlRequest,
  MachineId,
  SessionBotInboxResponse,
  SessionId,
  WorkspaceId,
} from '@lody/shared';
import { sendLocalSessionControl } from '@/lib/electron-ipc-client';

export async function sendBotInboxAction(args: {
  machineId: MachineId;
  workspaceId: WorkspaceId;
  sessionId: SessionId;
  action: BotInboxHumanActionRequest;
}): Promise<{ ok: true; response: SessionBotInboxResponse } | { ok: false; error?: string }> {
  try {
    const request: LocalSessionControlRequest = {
      type: 'session/bot-inbox',
      machineId: args.machineId,
      workspaceId: args.workspaceId,
      sessionId: args.sessionId,
      action: args.action,
    };
    const res = await sendLocalSessionControl(request);
    if (!res.ok) return { ok: false, error: res.error };
    const response = Array.isArray(res.responses)
      ? res.responses.find(
          (item): item is SessionBotInboxResponse => item.type === 'session/bot-inbox_response'
        )
      : undefined;
    if (!response) return { ok: false };
    if (!response.ok) return { ok: false, error: response.error };
    return { ok: true, response };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
