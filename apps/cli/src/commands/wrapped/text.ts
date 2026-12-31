/** Harness text that arrives in a user slot but was never typed by a person. */
const wrapped =
  /<(system-reminder|environment_context|environment_details|user_info|git_status|pasted_content|local-command-[a-z]+|task-notification|command-message|command-args|user_instructions|INSTRUCTIONS|permissions instructions|skill|agent-message|cross-session-message|message-quote)\b[^>]*>[\s\S]*?(?:<\/\1\s*[^>]*>|$)/g;
const automated =
  /^(?:#\s*AGENTS\.md|Caveat:|This session is being continued|\[Request interrupted|Another (?:Claude|Codex) session sent|Base directory for this skill|\[Image|<)/;
/** Sent in the user's place by another agent, by delegated work coming back, or by a button. */
const relayed =
  /^(?:\[Lody\] This message was sent by another agent|Results returned by delegated work\b|The results returned by delegated work\b|[(（](?:Sent by \*\*|This message was sent by|此消息由)[^\n]*\bLody\b|Create a PR for the current branch\.\s*$|Your workspace has uncommitted changes\. Please commit\b|Review the changes on this branch\s+The following are system instructions)/;

export function humanText(raw: string): string {
  const query = /<(?:user_query|USER_REQUEST)>([\s\S]*?)<\/(?:user_query|USER_REQUEST)>/.exec(raw);
  let text = query ? query[1]! : raw;
  const command = /<command-name>\s*(\/?[^<\s]+)\s*<\/command-name>/.exec(text);
  if (command) return command[1]!;
  text = text
    .replace(wrapped, '')
    .replace(/^\s*\[Lody\] This message is from [^\n]*\n?/, '')
    .trim();
  return automated.test(text) || relayed.test(text) ? '' : text;
}

const toolNames: readonly (readonly [string, RegExp])[] = [
  [
    '终端',
    /^(?:bash|shell|exec|exec_command|local_shell|run_terminal_(?:command|cmd)|terminal|write_stdin|shell_command|monitor)$/i,
  ],
  ['读文件', /^(?:read|read_file|view|view_image|notebookread|cat)$/i],
  [
    '改文件',
    /^(?:edit|multiedit|write|apply_patch|search_replace|str_replace.*|notebookedit|edit_file|write_file|create_file)$/i,
  ],
  ['搜代码', /^(?:grep|glob|ls|list_dir|find|search|codebase_search|file_search)$/i],
  ['上网', /^(?:web.?search|web.?fetch|x search|fetch|browser.*)/i],
  [
    '派分身',
    /^(?:agent|task|spawn_agent|subagent.*|sendmessage|send_input|wait_agent|get_command_or_subagent_output)$/i,
  ],
  [
    '列计划',
    /^(?:todowrite|update_plan|todo_write|task(?:create|update|list)|enterplanmode|exitplanmode)$/i,
  ],
];
export function toolLabel(name: string): string {
  const trimmed = name.trim().replace(/:$/, '');
  const known = toolNames.find(([, pattern]) => pattern.test(trimmed));
  return known ? known[0] : /^mcp__/.test(trimmed) ? 'MCP' : '其他';
}

const languages: Record<string, string> = {
  ts: 'TypeScript',
  tsx: 'TypeScript',
  mts: 'TypeScript',
  js: 'JavaScript',
  jsx: 'JavaScript',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  rs: 'Rust',
  go: 'Go',
  py: 'Python',
  swift: 'Swift',
  kt: 'Kotlin',
  java: 'Java',
  rb: 'Ruby',
  php: 'PHP',
  c: 'C',
  h: 'C',
  cc: 'C++',
  cpp: 'C++',
  cs: 'C#',
  vue: 'Vue',
  svelte: 'Svelte',
  css: 'CSS',
  scss: 'CSS',
  html: 'HTML',
  md: 'Markdown',
  mdx: 'Markdown',
  sql: 'SQL',
  sh: 'Shell',
  zig: 'Zig',
  lua: 'Lua',
  dart: 'Dart',
};
export function languagesIn(args: unknown): string[] {
  if (typeof args === 'string')
    return [...args.matchAll(/^\*\*\* (?:Add|Update) File: (.+)$/gm)].flatMap((match) =>
      languageOf(match[1]!)
    );
  if (typeof args !== 'object' || args === null) return [];
  const value = args as Record<string, unknown>;
  if (typeof value.input === 'string') return languagesIn(value.input);
  const path = value.file_path ?? value.target_file ?? value.path ?? value.filePath;
  return typeof path === 'string' ? languageOf(path) : [];
}
function languageOf(path: string): string[] {
  const language = languages[/\.([a-z]+)$/i.exec(path.trim())?.[1]?.toLowerCase() ?? ''];
  return language ? [language] : [];
}
