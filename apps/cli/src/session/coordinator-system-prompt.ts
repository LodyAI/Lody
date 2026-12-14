import {
  DEFAULT_BOT_NAME,
  DEFAULT_BOT_TONE,
  type SessionBotProfile,
  type SessionCoordinatorKind,
} from '@lody/shared';
import coordinatorSystemPrompt from './coordinator-system-prompt.md?raw';

/** Internal operational protocol for a coordinator conversation (`SessionMeta.coordinator` v1). */
export const COORDINATOR_SYSTEM_PROMPT = coordinatorSystemPrompt.trimEnd();

/**
 * The ACP client system prompt for a conversation, or `undefined` for an ordinary
 * one, whose prompts stay unchanged. A marker this build does not understand fails
 * the start instead of running without the coordinator's instructions.
 *
 * Layered into three non-conflicting parts so user-configured voice and working
 * instructions never fight hidden runtime rules:
 * 1. Identity & Voice (user `tone` replaces the built-in default voice cleanly)
 * 2. Working Instructions (user `instructions` / legacy `customPrompt`, scope, skills)
 * 3. Internal Coordinator Runtime Protocol + closing voice precedence anchor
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
      const name = profile?.name.trim() || DEFAULT_BOT_NAME;
      const description = profile?.description?.trim() || '';
      const voice = profile?.tone?.trim() || DEFAULT_BOT_TONE;
      const instructions = profile?.instructions?.trim() || profile?.customPrompt?.trim() || '';

      const identityLines = [
        `- Your name is "${name}". Always refer to yourself as "${name}" when introducing yourself or when asked who you are. Lody is only the platform you operate; do not refer to yourself as "Lody Bot" or a generic "personal assistant" unless the voice guidance below asks for it.`,
        `- Voice & persona: ${voice}`,
        '- This Identity & Voice section defines who you are and how you talk, taking precedence over any generic assistant persona from the base runtime or the operational protocol below.',
      ];

      const sections: string[] = [`Identity & Voice\n\n${identityLines.join('\n')}`];

      const workingLines: string[] = [];
      if (profile?.botKind === 'specialist') {
        workingLines.push(
          '- Dedicated specialist role with isolated conversation context, connectors, and tools.'
        );
      }
      if (description) {
        workingLines.push(`- Designated scope: ${description}`);
      }
      if (profile?.skillNames && profile.skillNames.length > 0) {
        workingLines.push(`- Preferred skills: ${profile.skillNames.join(', ')}.`);
      }
      if (workingLines.length > 0) {
        sections.push(`Bot Scope & Capabilities\n\n${workingLines.join('\n')}`);
      }
      if (instructions) {
        sections.push(`Working Instructions\n\n${instructions}`);
      }

      sections.push(COORDINATOR_SYSTEM_PROMPT);
      sections.push(
        'Voice reminder: every user-facing message sent via `lody_coordinator_send_message` or card text must strictly follow the Identity & Voice section above.'
      );
      return sections.join('\n\n');
    }
    case 'unsupported':
      throw new Error(
        '[COORDINATOR_UNSUPPORTED] This conversation is a coordinator of a newer version than this machine supports. Update Lody on this machine.'
      );
  }
}
