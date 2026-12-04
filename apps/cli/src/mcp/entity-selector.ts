import {
  bindAgentRoleTarget,
  canReadAgentRole,
  getAgentRoleMentionSlug,
  getAgentRoleTargetMentionSlug,
  getAgentRoleTargets,
  isMultiTargetAgentRole,
  normalizeAgentRoleMentionSlug,
  parseAgentRoleMentionValue,
  sanitizeMessageTextSpans,
  type AgentConfigMeta,
  type AgentRole,
  type LocalProjectMeta,
  type MachineId,
  type MachineMeta,
  type SessionId,
  type SessionMeta,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';
import { resolveSessionLinkId } from '@lody/shared/session-link';
import type { SessionHistoryReader, SessionTurn } from '@lody/shared/session-data';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { LodyOperationStoreError } from '@/orchestration/operation-store';
import { createSessionBackend } from '@/session/session-backend';

const normalizeCliValue = (v: string | undefined): string | undefined => v?.trim() || undefined;
const FULL_UUID_LENGTH = 36;
const MIN_PREFIX_LENGTH = 4;
const MAX_HINTS = 5;
type HintCandidate = Record<string, string | undefined> & { id: string };
function fail(code: string, msg: string): never {
  throw new LodyOperationStoreError(code, msg, false);
}
const withShortId = <T extends HintCandidate>(c: T): T =>
  c.id.length > 12 ? { ...c, shortId: c.id.slice(0, 8) } : c;
const stripAt = (v: string): string => v.trim().replace(/^@+/u, '');
const isHexId = (v: string): boolean => /^[0-9a-f-]{8,}$/iu.test(v);
const slugOf = (v: string): string => normalizeAgentRoleMentionSlug(v).toLowerCase();
const sameLabel = (field: string | undefined, tok: string, lt: string, st: string): boolean => {
  const f = field?.trim();
  return Boolean(f && (f === tok || f.toLowerCase() === lt || (st && slugOf(f) === st)));
};

const editDist = (a: string, b: string, max: number): number | undefined => {
  if (Math.abs(a.length - b.length) > max) return undefined;
  let p = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const c = [i];
    let min = i;
    for (let j = 1; j <= b.length; j += 1) {
      const v = Math.min(
        (p[j] ?? i) + 1,
        (c[j - 1] ?? j) + 1,
        (p[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
      c[j] = v;
      if (v < min) min = v;
    }
    if (min > max) return undefined;
    p = c;
  }
  return (p[b.length] ?? max + 1) <= max ? p[b.length] : undefined;
};

const scoreCandidate = (query: string, cand: HintCandidate): number | undefined => {
  const tok = stripAt(query);
  if (!tok) return undefined;
  const lq = tok.toLowerCase();
  const sq = slugOf(tok);
  let best: number | undefined;
  const hit = (s: number) => {
    if (best === undefined || s < best) best = s;
  };
  for (const f of [
    cand.id,
    cand.id.slice(0, 8),
    cand.slug ? stripAt(cand.slug) : undefined,
    cand.alias,
    cand.name,
    cand.title,
  ]) {
    if (!f) continue;
    const lf = f.toLowerCase();
    if (sameLabel(f, tok, lq, sq)) hit(0);
    else if (lf.startsWith(lq) || (lq.length >= MIN_PREFIX_LENGTH && lq.startsWith(lf))) hit(0.5);
    else {
      if (lq.length >= 3 && lf.includes(lq)) hit(1.5);
      const d = editDist(
        lq,
        lf,
        Math.min(4, Math.max(2, Math.floor(Math.min(lq.length, lf.length) * 0.25)))
      );
      if (d !== undefined) hit(1 + d);
    }
  }
  if (isHexId(tok) && isHexId(cand.id)) {
    const cq = lq.replace(/-/gu, '');
    const ct = cand.id.replace(/-/gu, '').toLowerCase();
    const d = editDist(
      cq,
      cq.length < ct.length && cq.length >= 6 ? ct.slice(0, cq.length) : ct,
      Math.min(4, Math.max(2, Math.floor(cq.length * 0.15)))
    );
    if (d !== undefined) hit(0.5 + d);
  }
  return best;
};

export function formatDidYouMeanSuffix<T extends HintCandidate>(
  query: string,
  candidates: readonly T[],
  options?: { includeSmallCatalogFallback?: boolean }
): string {
  if (!candidates.length) return '';
  const scored = candidates
    .map((c) => ({ c: withShortId(c), s: scoreCandidate(query, c) }))
    .filter((e): e is { c: T; s: number } => e.s !== undefined)
    .sort((a, b) => a.s - b.s || a.c.id.localeCompare(b.c.id));
  const picked = scored.length
    ? scored.slice(0, MAX_HINTS).map((e) => e.c)
    : options?.includeSmallCatalogFallback !== false && candidates.length <= MAX_HINTS
      ? candidates.map(withShortId)
      : [];
  return picked.length ? ` Did you mean: ${JSON.stringify(picked)}` : '';
}

export type TurnMentionLookup = {
  resolveSessionMention(selector: string): Promise<string | undefined>;
  resolveAgentRoleMention(
    selector: string
  ): Promise<{ roleId: string; machineId?: MachineId } | undefined>;
  mentionedSessionIds(): Promise<ReadonlySet<string>>;
};

export function createSessionTurnMentionLookup(
  manager: LoroDocumentManager,
  sessionId: SessionId,
  drivingTurnId?: string
): TurnMentionLookup {
  type Row = [
    turnId: string,
    driving: boolean,
    kind: 'session' | 'agent_role',
    label: string,
    title: string | undefined,
    target: string,
  ];
  let cached: Promise<Row[]> | undefined;
  const load = (): Promise<Row[]> =>
    (cached ??= (async () => {
      let history: SessionHistoryReader | undefined;
      try {
        history = (await createSessionBackend(await manager.getOrCreateSessionDoc(sessionId)))
          .history;
      } catch {
        return [];
      }
      const turns: SessionTurn[] = [];
      const seen = new Set<string>();
      const pushTurn = async (id: string) => {
        try {
          const r = await history!.readTurn(id);
          if (r?.state === 'ready' && !seen.has(r.turn.id)) {
            turns.push(r.turn);
            seen.add(r.turn.id);
          }
        } catch {}
      };
      if (drivingTurnId && !drivingTurnId.startsWith('inbox:')) await pushTurn(drivingTurnId);
      try {
        const dir = history.readLatestDirectoryPage
          ? (await history.readLatestDirectoryPage(80)).rows
          : await (async () => {
              const total = await history.count();
              return total > 0 ? history.readDirectory(Math.max(0, total - 80), total) : [];
            })();
        const ids = dir
          .map((d) => d?.scalars)
          .filter((s): s is NonNullable<typeof s> => s?.role === 'user' && !seen.has(s.id))
          .slice(-25);
        for (const s of ids) await pushTurn(s.id);
      } catch {}
      const driving: Row[] = [];
      const recent: Row[] = [];
      for (let t = turns.length - 1; t >= 0; t -= 1) {
        const turn = turns[t];
        if (!turn || turn.role !== 'user' || !Array.isArray(turn.items)) continue;
        const isDrv = drivingTurnId !== undefined && turn.id === drivingTurnId;
        for (const item of turn.items) {
          const text =
            typeof item === 'object' && item && 'type' in item && item.type === 'text'
              ? (item as { text?: unknown }).text
              : undefined;
          if (typeof text !== 'string') continue;
          for (const sp of sanitizeMessageTextSpans(text, (item as { spans?: unknown }).spans) ??
            []) {
            if ((sp.kind !== 'session' && sp.kind !== 'agent_role') || !sp.target) continue;
            const sl = text.slice(sp.start, sp.end).trim();
            const title =
              sp.kind === 'session'
                ? /^\[((?:\\.|[^[\]])+)\]\([^()]+\)$/u
                    .exec(sl)?.[1]
                    ?.replace(/\\([[\]\\])/gu, '$1')
                    .replace(/^@+/u, '')
                    .trim()
                : /^\[Agent Role:\s*(.+?)\s*\(agentRoleId:/u.exec(sl)?.[1]?.trim();
            (isDrv ? driving : recent).push([
              turn.id,
              isDrv,
              sp.kind,
              stripAt(sp.label),
              title,
              sp.target,
            ]);
          }
        }
      }
      return [...driving, ...recent];
    })());

  const resolveKind = async (kind: 'session' | 'agent_role', selector: string, code: string) => {
    const tok = stripAt(selector);
    if (!tok) return undefined;
    const lt = tok.toLowerCase();
    const st = slugOf(tok);
    const all = (await load()).filter(
      (r) => r[2] === kind && (sameLabel(r[3], tok, lt, st) || sameLabel(r[4], tok, lt, st))
    );
    if (!all.length) return undefined;
    const drv = all.filter((r) => r[1]);
    const scope = drv.length ? drv : all;
    if (!drv.length) {
      const newest = [...new Set(scope.filter((r) => r[0] === scope[0]![0]).map((r) => r[5]))];
      if (newest.length === 1) return newest[0];
    }
    const uniq = [...new Set(scope.map((r) => r[5]))];
    if (uniq.length === 1) return uniq[0];
    const cands = uniq.slice(0, MAX_HINTS).map((t) => {
      const s = scope.find((r) => r[5] === t);
      return withShortId({ id: t, name: s?.[4], slug: s?.[3] ? `@${s[3]}` : undefined });
    });
    return fail(
      code,
      `Mention selector ${selector} matches multiple targets: ${JSON.stringify(cands)}`
    );
  };

  return {
    resolveSessionMention: (s) => resolveKind('session', s, 'SESSION_ID_AMBIGUOUS'),
    resolveAgentRoleMention: async (s) => {
      const t = await resolveKind('agent_role', s, 'AGENT_ROLE_AMBIGUOUS');
      if (!t) return undefined;
      const p = parseAgentRoleMentionValue(t);
      return { roleId: p.roleId, ...(p.machineId ? { machineId: p.machineId } : {}) };
    },
    mentionedSessionIds: async () =>
      new Set((await load()).filter((r) => r[2] === 'session').map((r) => r[5])),
  };
}

export function normalizeMcpSessionReference(
  raw: string | undefined,
  workspaceId: string,
  currentSessionId: SessionId
): string {
  const norm = normalizeCliValue(raw);
  if (!norm || norm === 'current') return currentSessionId;
  const cand = /^\[(?:\\.|[^[\]])*\]\(([^()\s]+)\)$/u.exec(norm)?.[1] ?? norm;
  return !cand.includes('://') && /^@[^\s/\\?#\p{Cc}]{1,120}$/u.test(cand)
    ? cand
    : resolveSessionLinkId(cand, workspaceId);
}

const ciMatches = <T>(
  items: readonly T[],
  valueOf: (i: T) => string | undefined,
  sel: string
): T[] => {
  const exact = items.filter((i) => normalizeCliValue(valueOf(i)) === sel);
  return exact.length
    ? exact
    : items.filter((i) => normalizeCliValue(valueOf(i))?.toLowerCase() === sel.toLowerCase());
};

const prefixMatches = <T>(items: readonly T[], idOf: (i: T) => string, sel: string): T[] => {
  if (
    sel.length < MIN_PREFIX_LENGTH ||
    sel.length >= FULL_UUID_LENGTH ||
    !/^[A-Za-z0-9_-]+$/u.test(sel)
  )
    return [];
  const exact = items.filter((i) => idOf(i).startsWith(sel));
  return exact.length
    ? exact
    : isHexId(sel)
      ? items.filter((i) => idOf(i).toLowerCase().startsWith(sel.toLowerCase()))
      : [];
};

export function createMcpSessionResolver(args: {
  workspaceId: string;
  currentSessionId: SessionId;
  readSessionMeta: (sessionId: SessionId) => Promise<SessionMeta | undefined>;
  listAliveSessions: () => Promise<SessionMeta[]>;
  turnMentions?: TurnMentionLookup;
  canSuggestSession?: (session: SessionMeta, mentionedIds: ReadonlySet<string>) => boolean;
}) {
  let alive: Promise<SessionMeta[]> | undefined;
  const getAlive = () => (alive ??= args.listAliveSessions());
  const visible = async (list: readonly SessionMeta[]) => {
    if (!args.canSuggestSession || !list.length) return [...list];
    const mentioned = args.turnMentions
      ? await args.turnMentions.mentionedSessionIds()
      : new Set<string>();
    return list.filter((s) => args.canSuggestSession!(s, mentioned));
  };
  const sessionCand = (s: SessionMeta) => withShortId({ id: s.id, title: s.title });

  return {
    resolve: async (rawSessionId: string | undefined): Promise<SessionId> => {
      const norm = normalizeMcpSessionReference(
        rawSessionId,
        args.workspaceId,
        args.currentSessionId
      );
      if (norm === args.currentSessionId) return args.currentSessionId;
      const isAt = norm.startsWith('@');
      if (!isAt) {
        if (await args.readSessionMeta(norm as SessionId)) return norm as SessionId;
        if (norm.length < FULL_UUID_LENGTH) {
          const m = await visible(prefixMatches(await getAlive(), (s) => s.id, norm));
          if (m.length === 1) return m[0]!.id;
          if (m.length > 1)
            fail(
              'SESSION_ID_AMBIGUOUS',
              `Session id prefix ${norm} matches ${m.length} Sessions: ${JSON.stringify(m.slice(0, 8).map(sessionCand))}`
            );
        }
      }
      const hit = args.turnMentions
        ? await args.turnMentions.resolveSessionMention(norm)
        : undefined;
      if (hit) return hit as SessionId;
      if (isAt) {
        const sq = slugOf(stripAt(norm));
        if (sq) {
          const m = await visible(
            (await getAlive()).filter(
              (s) =>
                s.id !== args.currentSessionId &&
                s.isArchived !== true &&
                s.title &&
                slugOf(s.title) === sq
            )
          );
          if (m.length === 1) return m[0]!.id;
          if (m.length > 1)
            fail(
              'SESSION_ID_AMBIGUOUS',
              `Session mention ${norm} matches ${m.length} Sessions: ${JSON.stringify(m.slice(0, MAX_HINTS).map(sessionCand))}`
            );
        }
      }
      return norm as SessionId;
    },
    buildNotFoundError: async (rawInput: string, prefix = 'Session not found') => {
      const allowed = await visible(
        (await getAlive()).filter((s) => s.id !== args.currentSessionId)
      );
      const suffix = formatDidYouMeanSuffix(
        rawInput,
        allowed.map((s) => ({ id: s.id, title: s.title, name: s.title })),
        { includeSmallCatalogFallback: false }
      );
      return new LodyOperationStoreError(
        'SESSION_NOT_FOUND',
        `${prefix}: ${rawInput}${suffix}`,
        false
      );
    },
  };
}

export async function resolveMcpAgentRoleSelection(args: {
  agentRoleSelector: string;
  agentRoleMachineSelector?: string;
  roleCatalog: ReadonlyMap<string, AgentRole>;
  requesterUserId: string;
  machines?: readonly MachineMeta[];
  canAccessMachine?: (machineId: MachineId) => Promise<boolean> | boolean;
  turnMentions?: TurnMentionLookup;
}): Promise<{ role: AgentRole; explicitOrImpliedMachineId?: MachineId }> {
  const rawNames = new Map((args.machines ?? []).map((m) => [m.id, m.name]));
  const accessCache = new Map<string, Promise<boolean>>();
  const canUse = (mId: MachineId): Promise<boolean> => {
    let p = accessCache.get(mId);
    if (!p) {
      p = args.canAccessMachine
        ? Promise.resolve()
            .then(() => args.canAccessMachine!(mId))
            .then(Boolean, () => false)
        : Promise.resolve(args.machines ? rawNames.has(mId) : true);
      accessCache.set(mId, p);
    }
    return p;
  };

  const trimmed = args.agentRoleSelector.trim();
  const bm =
    /^\[Agent Role:\s*.+?\(\s*agentRoleId:\s*([^,)\s]+)(?:\s*,\s*agentRoleMachineId:\s*([^)\s]+))?\s*\)\s*\]$/u.exec(
      trimmed
    );
  const at = !bm ? trimmed.indexOf('@') : -1;
  const normRole = normalizeCliValue(
    bm?.[1] ?? (at > 0 && trimmed.slice(at + 1).trim() ? trimmed.slice(0, at) : trimmed)
  );
  const inlineMach = normalizeCliValue(bm?.[2] ?? (at > 0 ? trimmed.slice(at + 1) : undefined));
  if (!normRole) fail('AGENT_ROLE_NOT_FOUND', 'Missing Agent Role selector.');

  const readable = [...args.roleCatalog.values()].filter((r) =>
    canReadAgentRole(r, args.requesterUserId)
  );
  const roleHint = (r: AgentRole): HintCandidate =>
    withShortId({ id: r.id, name: r.name, slug: `@${getAgentRoleMentionSlug(r)}` });
  let matched = args.roleCatalog.get(normRole);
  let impliedMach: MachineId | undefined;

  if (!matched && args.turnMentions) {
    const span = await args.turnMentions.resolveAgentRoleMention(normRole);
    const sr = span ? args.roleCatalog.get(span.roleId) : undefined;
    if (span && sr && canReadAgentRole(sr, args.requesterUserId)) {
      matched = sr;
      impliedMach = span.machineId;
    }
  }

  if (!matched) {
    const tok = stripAt(normRole);
    const lt = tok.toLowerCase();
    const st = slugOf(tok);
    const rawTargetHits = readable.flatMap((role) => {
      const targets = getAgentRoleTargets(role);
      return targets
        .filter((t) => {
          const ts = getAgentRoleTargetMentionSlug({
            roleName: role.name,
            alias: t.alias,
            machineName: rawNames.get(t.machineId) ?? t.machineId,
            multiTarget: targets.length > 1,
          });
          return (
            sameLabel(t.alias, tok, lt, st) || (targets.length > 1 && sameLabel(ts, tok, lt, st))
          );
        })
        .map((t) => ({ role, machineId: t.machineId }));
    });
    const flags = await Promise.all(rawTargetHits.map((h) => canUse(h.machineId)));
    const targetHits = rawTargetHits.filter((_, i) => flags[i]);
    const nameHits = readable.filter(
      (r) => sameLabel(r.name, tok, lt, st) || sameLabel(getAgentRoleMentionSlug(r), tok, lt, st)
    );
    const ids = new Set([...nameHits.map((r) => r.id), ...targetHits.map((h) => h.role.id)]);
    if (ids.size > 1 || nameHits.length > 1 || targetHits.length > 1) {
      const ambig = [
        ...new Map([...nameHits, ...targetHits.map((h) => h.role)].map((r) => [r.id, r])).values(),
      ];
      fail(
        'AGENT_ROLE_AMBIGUOUS',
        `Agent Role selector ${args.agentRoleSelector} matches multiple Roles: ${JSON.stringify(ambig.slice(0, MAX_HINTS).map(roleHint))}`
      );
    }
    if (
      targetHits.length === 1 &&
      (!nameHits.length || nameHits[0]!.id === targetHits[0]!.role.id)
    ) {
      matched = targetHits[0]!.role;
      impliedMach = targetHits[0]!.machineId;
    } else if (nameHits.length === 1) matched = nameHits[0];
    else {
      const pre = prefixMatches(readable, (r) => r.id, normRole);
      if (pre.length === 1) matched = pre[0];
      else if (pre.length > 1)
        fail(
          'AGENT_ROLE_AMBIGUOUS',
          `Agent Role id prefix ${normRole} matches ${pre.length} Roles: ${JSON.stringify(pre.slice(0, MAX_HINTS).map(roleHint))}`
        );
    }
  }

  if (!matched)
    fail(
      'AGENT_ROLE_NOT_FOUND',
      `Agent Role ${args.agentRoleSelector} does not exist in the workspace catalog.${formatDidYouMeanSuffix(normRole, readable.map(roleHint))}`
    );

  const canDisclose = canReadAgentRole(matched, args.requesterUserId);
  const allTargets = getAgentRoleTargets(matched);
  let allowedP: Promise<typeof allTargets> | undefined;
  const getAllowed = () =>
    (allowedP ??= canDisclose
      ? Promise.all(allTargets.map((t) => canUse(t.machineId))).then((f) =>
          allTargets.filter((_, i) => f[i])
        )
      : Promise.resolve([]));
  const resolveTarget = async (raw: string | undefined): Promise<MachineId | undefined> => {
    const sel = normalizeCliValue(raw);
    if (!sel) return undefined;
    const exact = allTargets.find((t) => t.machineId === sel);
    if (exact) return exact.machineId;
    const allowed = await getAllowed();
    const tok = stripAt(sel);
    const byLabel = allowed.filter((t) =>
      [t.alias, rawNames.get(t.machineId)].some((f) => sameLabel(f, tok, tok.toLowerCase(), ''))
    );
    if (byLabel.length === 1) return byLabel[0]!.machineId;
    return !byLabel.length && prefixMatches(allowed, (t) => t.machineId, sel).length === 1
      ? prefixMatches(allowed, (t) => t.machineId, sel)[0]!.machineId
      : undefined;
  };
  const failTarget = async (code: string, sel?: string): Promise<never> => {
    const vis = (await getAllowed()).map((t) =>
      withShortId({ id: t.machineId, name: rawNames.get(t.machineId), alias: t.alias })
    );
    const ids = vis.map((x) => x.id).join(', ');
    return fail(
      code,
      code === 'AGENT_ROLE_MACHINE_REQUIRED'
        ? `Agent Role ${matched!.id} runs on several machines; pass agentRoleMachineId${vis.length ? ` (one of: ${ids}). Candidates: ${JSON.stringify(vis)}` : ''}.`
        : `Agent Role ${matched!.id} does not run on machine ${sel}${ids ? ` (machines: ${ids}). Did you mean: ${JSON.stringify(vis)}` : '.'}`
    );
  };

  let resolvedMachineId: MachineId | undefined;
  const explicitSel = normalizeCliValue(args.agentRoleMachineSelector);
  for (const sel of [explicitSel, inlineMach]) {
    if (!sel) continue;
    const hit = await resolveTarget(sel);
    if (!hit || (resolvedMachineId && resolvedMachineId !== hit))
      await failTarget('AGENT_ROLE_MACHINE_NOT_FOUND', explicitSel ?? sel);
    resolvedMachineId = hit;
  }
  if (impliedMach) {
    if (resolvedMachineId && resolvedMachineId !== impliedMach)
      await failTarget('AGENT_ROLE_MACHINE_NOT_FOUND', explicitSel);
    resolvedMachineId = impliedMach;
  }
  if (!resolvedMachineId && isMultiTargetAgentRole(matched))
    await failTarget('AGENT_ROLE_MACHINE_REQUIRED');
  if (resolvedMachineId && !bindAgentRoleTarget(matched, resolvedMachineId))
    await failTarget('AGENT_ROLE_MACHINE_NOT_FOUND', resolvedMachineId);

  return {
    role: matched,
    ...(resolvedMachineId ? { explicitOrImpliedMachineId: resolvedMachineId } : {}),
  };
}

export function matchCandidateMachines(
  rawSelector: string,
  machines: readonly MachineMeta[]
): MachineMeta[] {
  const sel = normalizeCliValue(rawSelector);
  if (!sel) return [];
  const exact = machines.filter((m) => m.id === sel);
  if (exact.length) return exact;
  const byName = ciMatches(machines, (m) => m.name, sel);
  return byName.length ? byName : prefixMatches(machines, (m) => m.id, sel);
}

const resolveNamedOrPrefixed = <T extends { id: string; name: string }>(
  raw: string,
  items: readonly T[],
  code: string,
  label: string,
  toCand: (i: T) => HintCandidate = (i) => withShortId({ id: i.id, name: i.name }),
  pre?: readonly T[]
): T | undefined => {
  const sel = normalizeCliValue(raw);
  if (!sel) return undefined;
  const exact = items.find((i) => i.id === sel);
  if (exact) return exact;
  for (const group of [
    pre,
    ciMatches(items, (i) => i.name, sel),
    prefixMatches(items, (i) => i.id, sel),
  ]) {
    if (!group?.length) continue;
    if (group.length === 1) return group[0];
    fail(
      code,
      `${label} selector ${sel} matches multiple items: ${JSON.stringify(group.slice(0, MAX_HINTS).map(toCand))}`
    );
  }
  return undefined;
};

export const resolveMcpMachineSelection = (raw: string, machines: readonly MachineMeta[]) =>
  resolveNamedOrPrefixed(raw, machines, 'MACHINE_AMBIGUOUS', 'Machine');
export const resolveMcpAgentConfigSelection = (raw: string, configs: readonly AgentConfigMeta[]) =>
  resolveNamedOrPrefixed(raw, configs, 'AGENT_CONFIG_AMBIGUOUS', 'Agent config');
export const resolveMcpLocalProjectSelection = (
  raw: string,
  p: readonly LocalProjectMeta[],
  pre?: readonly LocalProjectMeta[]
) =>
  resolveNamedOrPrefixed(
    raw,
    p,
    'PROJECT_AMBIGUOUS',
    'Local project',
    (x) => withShortId({ id: x.id, name: x.name, rootPath: x.rootPath }),
    pre
  );
export const resolveMcpServerIdsSelection = (
  rawIds: readonly string[],
  servers: readonly WorkspaceMcpServerMeta[]
): string[] => [
  ...new Set(
    rawIds.map((raw) => {
      const sel = normalizeCliValue(raw);
      if (!sel) fail('MCP_SERVER_NOT_FOUND', 'Empty MCP server selector.');
      const hit = resolveNamedOrPrefixed(sel, servers, 'MCP_SERVER_AMBIGUOUS', 'MCP server');
      return hit
        ? hit.id
        : fail(
            'MCP_SERVER_NOT_FOUND',
            `Workspace MCP server not found: ${sel}.${formatDidYouMeanSuffix(
              sel,
              servers.map((s) => ({ id: s.id, name: s.name }))
            )}`
          );
    })
  ),
];
