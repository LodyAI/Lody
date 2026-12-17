import {
  DEFAULT_BOT_NAME,
  DEFAULT_BOT_TONE,
  type BotProfile,
  type SessionBotContextKind,
  type SessionBotKind,
} from '@lody/shared';
import botSystemPrompt from './bot-system-prompt.md?raw';
import botTriggerSystemPrompt from './bot-trigger-system-prompt.md?raw';
import botCollabRequestSystemPrompt from './bot-collab-request-system-prompt.md?raw';
import botChannelSystemPrompt from './bot-channel-system-prompt.md?raw';

/** Internal operational protocol for a Bot conversation (`SessionMeta.bot` v1). */
export const BOT_SYSTEM_PROMPT = botSystemPrompt.trimEnd();

/** Lean headless protocol for background trigger contexts (`contextKind: 'trigger'`). */
const BOT_TRIGGER_SYSTEM_PROMPT = botTriggerSystemPrompt.trimEnd();

/** Isolated one-shot protocol for owner-approved cross-member collaboration requests (`contextKind: 'collab_request'`). */
const BOT_COLLAB_REQUEST_SYSTEM_PROMPT = botCollabRequestSystemPrompt.trimEnd();

/** Persistent bidirectional protocol for external IM channel conversations (`contextKind: 'channel'`). */
const BOT_CHANNEL_SYSTEM_PROMPT = botChannelSystemPrompt.trimEnd();

/**
 * Builds the ACP client system prompt for a Bot conversation, or returns
 * `undefined` for an ordinary session whose prompts stay unchanged.
 *
 * Layered into three non-conflicting parts so user-configured voice and working
 * instructions never fight hidden runtime rules:
 * 1. Identity & Voice (user `tone` replaces `DEFAULT_BOT_TONE` cleanly)
 * 2. Scope, Skills & Working Instructions (user `instructions`)
 * 3. Internal Bot Runtime Protocol (interactive chat vs. lean trigger context)
 */
export function resolveBotSystemPrompt(
  botKind: SessionBotKind | undefined,
  profile?: BotProfile | null,
  options?: {
    contextKind?: SessionBotContextKind;
    connectedChannels?: readonly string[];
  }
): string | undefined {
  switch (botKind) {
    case undefined:
    case 'none':
      return undefined;
    case 'v1': {
      const isTriggerContext = options?.contextKind === 'trigger';
      const isCollabRequestContext = options?.contextKind === 'collab_request';
      const isChannelContext = options?.contextKind === 'channel';
      const isBackgroundContext = isTriggerContext || isCollabRequestContext;
      const connectedChannels = (options?.connectedChannels ?? [])
        .map((c) => c.trim())
        .filter(Boolean);
      const name = profile?.name.trim() || DEFAULT_BOT_NAME;
      const description = profile?.description?.trim() || '';
      const voice = profile?.tone?.trim() || DEFAULT_BOT_TONE;
      const instructions = profile?.instructions?.trim() || '';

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
      if (connectedChannels.length > 0 && !isCollabRequestContext && !isChannelContext) {
        workingLines.push(
          `- Connected external IM channels: ${connectedChannels.join(', ')}. External channel chats do not display Lody's internal status bar or child-session badges; Lody adds a processing emoji reaction on receipt and delivers every \`lody_bot_send_message\` call straight back to the external chat.`
        );
      }
      if (workingLines.length > 0) {
        sections.push(`Bot Scope & Capabilities\n\n${workingLines.join('\n')}`);
      }
      if (instructions) {
        sections.push(`Working Instructions\n\n${instructions}`);
      }

      sections.push(
        isTriggerContext
          ? BOT_TRIGGER_SYSTEM_PROMPT
          : isCollabRequestContext
            ? BOT_COLLAB_REQUEST_SYSTEM_PROMPT
            : isChannelContext
              ? BOT_CHANNEL_SYSTEM_PROMPT
              : BOT_SYSTEM_PROMPT
      );
      if (!isBackgroundContext) {
        sections.push(
          'Voice reminder: every user-facing message sent via `lody_bot_send_message` or card text must strictly follow the Identity & Voice section above.'
        );
      }
      return sections.join('\n\n');
    }
    case 'unsupported':
      throw new Error(
        '[BOT_SESSION_UNSUPPORTED] This conversation is a Bot of a newer version than this machine supports. Update Lody on this machine.'
      );
  }
}
