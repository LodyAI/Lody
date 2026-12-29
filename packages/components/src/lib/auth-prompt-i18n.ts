type Translate = (key: string, defaultValue: string) => string;

/**
 * Provider auth prompts are free-form English text from pi-ai. Translate the
 * deterministic messages Lody knows; leave every other provider string as-is.
 */
const AUTH_PROMPT_TRANSLATION_KEYS: Readonly<Record<string, string>> = {
  'GitHub Enterprise URL/domain (blank for github.com)':
    'agents.authentication.prompt.githubEnterpriseUrl',
};

export function localizeAuthPromptText(text: string | undefined, t: Translate): string | undefined {
  if (text === undefined) return undefined;
  const key = AUTH_PROMPT_TRANSLATION_KEYS[text];
  return key === undefined ? text : t(key, text);
}
