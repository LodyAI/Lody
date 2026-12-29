import type { DomainSystemPromptInput } from '@lody/shared/agent-domain';

export type EncodedWireSystemPrompt = {
  mode: 'append' | 'override';
  content: Array<{ type: 'text'; text: string }>;
};

/** Encodes a domain system prompt for ACP v1/v2 session setup when supported by the peer. */
export const encodeSystemPrompt = (
  systemPrompt: DomainSystemPromptInput | undefined,
  supportsAppend: boolean,
  supportsReplace: boolean
): EncodedWireSystemPrompt | undefined => {
  if (!systemPrompt || systemPrompt.content.trim().length === 0 || !supportsAppend) {
    return undefined;
  }
  const mode = systemPrompt.mode === 'replace' ? 'override' : 'append';
  if (mode === 'override' && !supportsReplace) {
    return undefined;
  }
  return { mode, content: [{ type: 'text', text: systemPrompt.content }] };
};
