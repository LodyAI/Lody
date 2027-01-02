# Settings navigation grouped by purpose, with sub-pages

Status: implemented
Translation: current

[中文版](2026-12-03-settings-navigation.zh.md)

## Abstract

The Settings nav had grown to 19 entries in three groups: Personal, Workspace (14
entries mixing administration, machines, agent configuration, reports and
inventories) and Other. The owner asked for fewer entries, progressive exposure of
complexity in the manner of Linear, and search in the manner of VS Code. The nav is
now Personal (account entry row, Preferences), Workspace (General, Members,
Machines, Projects), Agent (AI Providers, Lody Agent behind its beta, MCP, Roles,
Prompts, Memory), Usage & billing (AI Usage, Billing) and an untitled About.
Keyboard shortcuts, GitHub connection, Shared links and Import & export are
sub-pages reached from a row on their parent page; Appearance is part of
Preferences, whose rarely changed rows wait behind a collapsed Advanced. Search
and a "no Provider configured" dot are separate follow-up changes.

## Decisions and the alternatives that lost

- **Group by purpose and frequency, not by owner.** The first proposal split
  Personal from Workspace by who owns a setting. The owner rejected two-entry
  groups ("Runtime environment" holding only Machines and Projects) and moved the
  whole Workspace group above Agent, because inviting members and renaming the
  workspace are frequent. A blanket "shared with the workspace" label on the Agent
  group was also rejected: Machines, Roles and Prompts can each be private, so the
  sharing state is shown per record instead.
- **The personal group has a heading, and the account entry is a nav row.** Account
  and Preferences are sibling pages: with the top group untitled, the avatar+name
  account entry read as a profile header and Preferences, directly below it, as
  its child. Desktop heads the group "Personal" and ends the account row with a
  chevron (the mobile account card already had one); the mobile list keeps no
  heading because its account card stands above the sections. Reordering alone
  would not fix the reading: the account row would sit between Preferences and
  the Workspace heading, appearing to belong to Workspace.
- **No "Other" group.** The owner proposed putting About, AI Usage and Billing
  under "Other". The research below found no product with a catch-all settings
  group; leftovers get named groups. Billing and usage stay together as "Usage &
  billing" (Sentry's grouping), and About sits alone at the bottom.
- **Members is its own page**, as in Linear, Vercel, Sentry, PostHog, Supabase and
  Stripe, with the invite action on it.
- **Preferences stays a nav entry**, not part of the account card: local-only builds
  have no account card, and Preferences is the most frequently changed page.
  Settings opens on Preferences instead.
- **Lody Agent keeps its own entry** after AI Providers. Folding it into a
  sub-page was proposed and reversed: it is a whole setup flow, and it is hidden
  unless developer mode and its beta are on.
- **"Provider" means one thing.** Agents was renamed AI Providers; the model
  accounts inside Lody Agent are also Providers, so its page keeps the word. zh_CN
  copy says Provider instead of 提供商.
- **Sub-pages keep their routes and deep-link names.** `/settings/github` is the
  GitHub authorization return address and must keep working; `lody://settings/<tab>`
  names are a public vocabulary.

## Research (2026-12-03, official docs and source)

- Billing always sits on the workspace or admin side, late in that group, and is
  usually limited to admins (Linear, Notion, Plane, Cal.com, GitHub, Vercel); some
  move it to a web dashboard (Slack, Figma, Cursor, Zed).
- Usage sits beside billing (Slack, Cursor, monday, Sentry's "Usage & Billing"),
  or as a top-level page any member can read (Vercel, Sentry Stats).
- About/version is usually in the app or Help menu (VS Code, Slack, Figma, Cursor,
  Claude); inside settings it sits at the bottom (Discord, Outline, Raycast).
- Search is standard in large desktop settings (VS Code, Zed, Raycast, Discord).

## Limits

Lody does not hide entries by role: an ordinary member still opens Billing and sees
who manages it. The Advanced contents in Preferences were the implementer's choice,
reviewed with the owner in the design. Storybook layout specs were updated but not
run in the authoring environment. Rows within each page follow the
[settings row grammar](2026-09-26-settings-row-grammar.md).
