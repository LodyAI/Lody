import fs from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_PROJECT_SKILL_DIR } from '@lody/shared';
import { LocalProjectControlService } from '@/lib/local-project-control-service';
import { listBundledLodySkills } from '@/mcp/skills/server';
import { getLogger } from '@/utils/logger';

const BOT_PROJECT_SKILL_DIRS = [
  DEFAULT_PROJECT_SKILL_DIR,
  '.claude/skills',
  '.agent/skills',
  '.devin/skills',
] as const;

export type BotSkillSourceKind = 'bundled' | 'global' | 'project';

export interface BotSkillMetadata {
  readonly name: string;
  readonly description: string;
  readonly source: BotSkillSourceKind;
  readonly path?: string;
}

export interface BotSkillSearchMatch extends BotSkillMetadata {
  readonly score: number;
}

interface ResolvedBotSkillEntry extends BotSkillMetadata {
  readonly instructions: string;
}

const sessionActiveSkills = new Map<string, BotSkillMetadata>();
const sessionDiscoveredPaths = new Map<string, Map<string, string>>();
const MAX_TRACKED_SESSIONS = 200;

function trackSessionMapBound<V>(map: Map<string, V>): void {
  while (map.size > MAX_TRACKED_SESSIONS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function getActiveBotSkillForSession(sessionId: string): BotSkillMetadata | undefined {
  return sessionActiveSkills.get(sessionId);
}

const getLocalProjectControl = () => new LocalProjectControlService(getLogger());

function stripFrontmatter(raw: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(raw);
  return match ? raw.slice(match[0].length).trim() : raw.trim();
}

async function resolveSkillInstructions(
  body: string | undefined,
  absolutePath: string | undefined
): Promise<string> {
  if (typeof body === 'string' && body.trim().length > 0) {
    return body.trim();
  }
  if (absolutePath) {
    try {
      const content = await fs.readFile(absolutePath, 'utf8');
      return stripFrontmatter(content);
    } catch {
      return '';
    }
  }
  return '';
}

async function collectBotSkillsCatalog(options?: {
  readonly source?: 'all' | BotSkillSourceKind;
  readonly projectPath?: string;
}): Promise<Map<string, ResolvedBotSkillEntry>> {
  const sourceFilter = options?.source ?? 'all';
  const catalog = new Map<string, ResolvedBotSkillEntry>();

  // 1. Bundled Lody MCP skills (lowest precedence; overridden by global/project skills of same name).
  if (sourceFilter === 'all' || sourceFilter === 'bundled') {
    for (const bundled of listBundledLodySkills()) {
      catalog.set(bundled.name, {
        name: bundled.name,
        description: bundled.description,
        source: 'bundled',
        path: bundled.uri,
        instructions: stripFrontmatter(bundled.markdown),
      });
    }
  }

  // 2. Global user skills (`~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`, etc.).
  if (sourceFilter === 'all' || sourceFilter === 'global') {
    try {
      const globalResult = await getLocalProjectControl().listGlobalSkills();
      for (const group of globalResult.groups) {
        for (const skill of group.skills) {
          const name = skill.name.trim();
          if (!name) continue;
          const instructions = await resolveSkillInstructions(skill.content, skill.absolutePath);
          catalog.set(name, {
            name,
            description: skill.description?.trim() ?? '',
            source: 'global',
            path: skill.relativePath || skill.id,
            instructions,
          });
        }
      }
    } catch {
      // Ignore unreadable global skill dirs so bundled/project skills stay usable.
    }
  }

  // 3. Optional project-local skills (highest precedence when `path` is provided).
  const trimmedProjectPath = options?.projectPath?.trim();
  if (trimmedProjectPath && (sourceFilter === 'all' || sourceFilter === 'project')) {
    const resolvedRoot = path.resolve(trimmedProjectPath);
    const stat = await fs.stat(resolvedRoot).catch(() => null);
    if (!stat?.isDirectory()) {
      throw new Error(`Skill scan path is not an accessible directory: ${trimmedProjectPath}`);
    }
    const projectResult = await getLocalProjectControl().listProjectSkills(
      resolvedRoot,
      BOT_PROJECT_SKILL_DIRS
    );
    for (const group of projectResult.groups) {
      for (const skill of group.skills) {
        const name = skill.name.trim();
        if (!name) continue;
        const instructions = await resolveSkillInstructions(skill.content, skill.absolutePath);
        catalog.set(name, {
          name,
          description: skill.description?.trim() ?? '',
          source: 'project',
          path: skill.relativePath || skill.id,
          instructions,
        });
      }
    }
  }

  return catalog;
}

function tokenizeQuery(input: string): string[] {
  return [
    ...new Set(
      input
        .toLowerCase()
        .split(/[^a-z0-9\u4e00-\u9fff._-]+/i)
        .map((token) => token.trim())
        .filter((token) => token.length > 0)
    ),
  ];
}

function scoreSkillEntry(
  entry: BotSkillMetadata,
  tokens: readonly string[],
  mode: 'or' | 'and'
): number {
  if (tokens.length === 0) return 1;
  const nameLower = entry.name.toLowerCase();
  const descLower = entry.description.toLowerCase();
  let score = 0;
  let matchedCount = 0;
  for (const token of tokens) {
    let tokenScore = 0;
    if (nameLower === token) tokenScore += 10;
    else if (nameLower.includes(token)) tokenScore += 5;
    if (descLower.includes(token)) tokenScore += 2;
    if (tokenScore > 0) {
      matchedCount += 1;
      score += tokenScore;
    }
  }
  if (mode === 'and' && matchedCount < tokens.length) return 0;
  return score;
}

export async function listBotSkills(args: {
  readonly sessionId: string;
  readonly source?: 'all' | BotSkillSourceKind;
  readonly projectPath?: string;
}): Promise<{
  readonly skills: readonly BotSkillMetadata[];
  readonly activeSkill?: BotSkillMetadata;
}> {
  const catalog = await collectBotSkillsCatalog({
    source: args.source,
    projectPath: args.projectPath,
  });
  const skills: BotSkillMetadata[] = [];
  let pathMap = sessionDiscoveredPaths.get(args.sessionId);
  if (!pathMap && args.projectPath) {
    pathMap = new Map();
    sessionDiscoveredPaths.set(args.sessionId, pathMap);
    trackSessionMapBound(sessionDiscoveredPaths);
  }
  for (const entry of catalog.values()) {
    skills.push({
      name: entry.name,
      description: entry.description,
      source: entry.source,
      ...(entry.path ? { path: entry.path } : {}),
    });
    if (entry.source === 'project' && args.projectPath && pathMap) {
      pathMap.set(entry.name, args.projectPath);
    }
  }
  skills.sort((a, b) => a.name.localeCompare(b.name));
  const activeSkill = sessionActiveSkills.get(args.sessionId);
  return { skills, ...(activeSkill ? { activeSkill } : {}) };
}

export async function searchBotSkills(args: {
  readonly sessionId: string;
  readonly query: string;
  readonly projectPath?: string;
  readonly source?: 'all' | BotSkillSourceKind;
  readonly keywordsMode?: 'or' | 'and';
  readonly limit?: number;
}): Promise<{
  readonly matches: readonly BotSkillSearchMatch[];
  readonly activeSkill?: BotSkillMetadata;
}> {
  const tokens = tokenizeQuery(args.query);
  const mode = args.keywordsMode ?? 'or';
  const catalog = await collectBotSkillsCatalog({
    source: args.source,
    projectPath: args.projectPath,
  });
  const scored: BotSkillSearchMatch[] = [];
  let pathMap = sessionDiscoveredPaths.get(args.sessionId);
  if (!pathMap && args.projectPath) {
    pathMap = new Map();
    sessionDiscoveredPaths.set(args.sessionId, pathMap);
    trackSessionMapBound(sessionDiscoveredPaths);
  }
  for (const entry of catalog.values()) {
    const score = scoreSkillEntry(entry, tokens, mode);
    if (score <= 0) continue;
    scored.push({
      name: entry.name,
      description: entry.description,
      source: entry.source,
      ...(entry.path ? { path: entry.path } : {}),
      score,
    });
    if (entry.source === 'project' && args.projectPath && pathMap) {
      pathMap.set(entry.name, args.projectPath);
    }
  }
  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const limit = Math.max(1, Math.min(50, args.limit ?? 20));
  const activeSkill = sessionActiveSkills.get(args.sessionId);
  return {
    matches: scored.slice(0, limit),
    ...(activeSkill ? { activeSkill } : {}),
  };
}

export async function invokeBotSkill(args: {
  readonly sessionId: string;
  readonly skill: string;
  readonly projectPath?: string;
}): Promise<{
  readonly activeSkill: BotSkillMetadata;
  readonly instructions: string;
}> {
  const name = args.skill.trim();
  if (!name) {
    throw new Error('skill name is required');
  }
  const rememberedPath = args.projectPath ?? sessionDiscoveredPaths.get(args.sessionId)?.get(name);
  const catalog = await collectBotSkillsCatalog({
    source: 'all',
    projectPath: rememberedPath,
  });
  const found = catalog.get(name);
  if (!found) {
    throw new Error(
      `Skill "${name}" was not found. Call lody_bot_skills(action="search") first to discover available skills.`
    );
  }
  const metadata: BotSkillMetadata = {
    name: found.name,
    description: found.description,
    source: found.source,
    ...(found.path ? { path: found.path } : {}),
  };
  sessionActiveSkills.set(args.sessionId, metadata);
  trackSessionMapBound(sessionActiveSkills);
  return {
    activeSkill: metadata,
    instructions: found.instructions,
  };
}
