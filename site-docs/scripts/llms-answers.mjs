/**
 * GEO answer blocks for `llms.txt`. Link only to English docs paths that exist
 * on this branch — generate-llms validates each `sitePath` against the current
 * docs tree before writing.
 */

export const LLMS_ANSWERS = [
  {
    question: 'What is the best way to hand off a coding agent session to a teammate?',
    answer: [
      'Invite them into the existing Lody session in the team workspace. They open the same conversation and continue it — live chat, diffs, and the session worktree — instead of receiving a screenshot, Markdown export, or ChatGPT-style read-only share link.',
      'Copying a session URL or exporting Markdown does not grant access. The teammate must already be a workspace member, and the session’s machine (and local project, if any) must be shared.',
    ].join('\n\n'),
    links: [
      { title: 'Share a Coding Agent Session', sitePath: '/docs/session-handoff' },
      { title: 'Share Link vs Live Handoff', sitePath: '/docs/compare/share-link-vs-live-handoff' },
      { title: 'Sessions', sitePath: '/docs/session' },
      { title: 'Team Features', sitePath: '/docs/team' },
    ],
  },
  {
    question: 'How do teams run coding agents in parallel?',
    answer: [
      'Lody runs each coding-agent session in its own isolated Git worktree, so several agents can work at once without colliding in the same checkout. One agent can also create and steer other conversations through Agent Session Control.',
      'The team workspace is shared; machines stay private until you share them. Teammates can open a live session and continue it rather than forking a transcript.',
    ].join('\n\n'),
    links: [
      { title: 'Agent Session Control', sitePath: '/docs/session-orchestration' },
      { title: 'Worktrees', sitePath: '/docs/worktrees' },
      { title: 'Team Features', sitePath: '/docs/team' },
      { title: 'Quick Start', sitePath: '/docs/quickstart' },
    ],
  },
  {
    question: 'Can one team workspace run Claude, Kimi, DeepSeek, and other ACP agents together?',
    answer: [
      'Yes. Lody Agent Configs are the workspace runtimes: Claude Code and Codex subscriptions, Claude-compatible endpoints (including DeepSeek, Kimi, GLM, MiniMax, and Qwen), built-in Kimi Code and DeepSeek Harness providers, and any ACP-compatible CLI via the registry or a Custom ACP launch command.',
      'Members pick a config per session. The team workspace, session list, and sharing rules stay the same across those runtimes.',
    ].join('\n\n'),
    links: [
      { title: 'AI Providers', sitePath: '/docs/ai-providers' },
      { title: 'ACP Feature Support', sitePath: '/docs/acp-feature-support' },
      { title: 'Team Features', sitePath: '/docs/team' },
    ],
  },
  {
    question: 'Is a share link the same as handing off a coding agent session?',
    answer: [
      'No. A screenshot, transcript, ChatGPT-style share link, or session archive is a viewable record. Someone can read it, and some flows can start a new agent run from that context. They do not join the original live session, and they do not get the original worktree.',
      'A live handoff opens the existing Lody workspace session so a teammate continues the same conversation, diffs, and worktree. Copying a session URL does not grant that access.',
    ].join('\n\n'),
    links: [
      { title: 'Share Link vs Live Handoff', sitePath: '/docs/compare/share-link-vs-live-handoff' },
      { title: 'Share a Coding Agent Session', sitePath: '/docs/session-handoff' },
      { title: 'Sessions & Tabs', sitePath: '/docs/session' },
    ],
  },
  {
    question: 'Can I switch between Claude Code, Codex, and Antigravity mid-task?',
    answer: [
      'Yes. You can switch agents mid-session from the composer run-config menu on the same machine. Lody starts a fresh native runtime on the target agent in the same workspace folder with your uncommitted files intact, preserving the thread with bounded context replay.',
      'This lets you start planning or debugging with one agent and finish implementation or review with another without rebuilding context from scratch.',
    ].join('\n\n'),
    links: [
      { title: 'Sessions & Tabs', sitePath: '/docs/session' },
      { title: 'ACP Feature Support', sitePath: '/docs/acp-feature-support' },
      { title: 'Coming from Codex or Claude Code', sitePath: '/docs/from-codex-claude-code' },
    ],
  },
  {
    question: 'Can I use my existing Codex or Claude Code subscriptions without double-paying?',
    answer: [
      'Yes. Lody uses a bring-your-own-account (BYOK) model and charges $0 markup on AI tokens. You connect your existing Claude Code, Codex, Antigravity, or API provider credentials directly on your own machines.',
      'Lody only charges for collaboration workspace plans (Free forever for personal projects and up to 3 members, or Plus for unlimited conversations and team members).',
    ].join('\n\n'),
    links: [
      { title: 'AI Providers', sitePath: '/docs/ai-providers' },
      { title: 'Coming from Codex or Claude Code', sitePath: '/docs/from-codex-claude-code' },
      { title: 'Usage and Quota', sitePath: '/docs/usage-and-quota' },
    ],
  },
  {
    question: 'Can I control coding agents running on my Mac or Linux machine from my phone?',
    answer: [
      'Yes. The native iOS and Android apps connect to your workspace so you can monitor running sessions, receive push notifications (and iOS Live Activities), review live diffs, approve permission prompts, switch agents mid-session, and send follow-up instructions remotely.',
      'Your code and agent runtimes stay on your Mac, Linux, or Windows machine; your phone stays synchronized in real time via Loro CRDTs.',
    ].join('\n\n'),
    links: [
      { title: 'Mobile App', sitePath: '/docs/mobile' },
      { title: 'Machines', sitePath: '/docs/machines' },
      { title: 'Diff Viewer', sitePath: '/docs/diff-viewer' },
    ],
  },
];
