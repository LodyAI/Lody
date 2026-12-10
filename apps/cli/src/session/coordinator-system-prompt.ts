import {
  DEFAULT_BOT_NAME,
  type SessionBotProfile,
  type SessionCoordinatorKind,
} from '@lody/shared';
import coordinatorSystemPrompt from './coordinator-system-prompt.md?raw';

/** System prompt of a coordinator conversation (`SessionMeta.coordinator` v1). */
export const COORDINATOR_SYSTEM_PROMPT = coordinatorSystemPrompt.trimEnd();

/**
 * The ACP client system prompt for a conversation, or `undefined` for an ordinary
 * one, whose prompts stay unchanged. A marker this build does not understand fails
 * the start instead of running without the coordinator's instructions.
 */
export function resolveSessionSystemPrompt(
  coordinator: SessionCoordinatorKind | undefined,
  profile?: SessionBotProfile | null
): string | undefined {
  switch (coordinator) {
    case undefined:
    case 'none':
      return undefined;
    case 'v1': {
      if (!profile) return COORDINATOR_SYSTEM_PROMPT;
      const name = profile.name.trim() || DEFAULT_BOT_NAME;
      const description = profile.description?.trim() || '';
      const customPrompt = profile.customPrompt?.trim() || '';
      const identityLines = [
        `- Your name is "${name}". Always refer to yourself as "${name}" when introducing yourself or when asked who you are.`,
      ];
      if (profile.botKind === 'specialist') {
        identityLines.push(
          '- You are a dedicated Specialist Bot owned by the user, with your own isolated conversation context, connectors, and tools.'
        );
        if (description) {
          identityLines.push(`- Your designated responsibility: ${description}`);
        }
      }
      const sections = [COORDINATOR_SYSTEM_PROMPT, `Bot identity\n\n${identityLines.join('\n')}`];
      if (profile.skillNames && profile.skillNames.length > 0) {
        sections.push(
          `Bound skills\n\n- Preferred skills configured for this Bot: ${profile.skillNames.join(', ')}.`
        );
      }
      if (profile.defaultWorkerRoleIds && profile.defaultWorkerRoleIds.length > 0) {
        sections.push(
          `Preferred worker Agent Roles\n\n- When dispatching child worker conversations via lody_session_create, prefer these Agent Role IDs when suitable: ${profile.defaultWorkerRoleIds.join(', ')}.`
        );
      }
      if (customPrompt) {
        sections.push(`User custom instructions\n\n${customPrompt}`);
      }
      return sections.join('\n\n');
    }
    case 'unsupported':
      throw new Error(
        '[COORDINATOR_UNSUPPORTED] This conversation is a coordinator of a newer version than this machine supports. Update Lody on this machine.'
      );
  }
}
