import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { swarmPost, type SwarmBoard } from '@lody/shared/local-machine-rpc';

const id = z.string().regex(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i);
const roster = z.object({
  title: z.string().optional(),
  members: z.record(
    z.string().min(1).max(128),
    z.object({
      conversation_id: id,
      role: z.string().optional(),
      model: z.string().optional(),
      applied_model: z.string().optional(),
      wake_mode: z.string().optional(),
      last_read_seq: z.number().int().nonnegative().optional(),
      killed: z.boolean().optional(),
    })
  ),
});
const post = swarmPost.extend({ text: z.string() });
const step = z.object({
  step_index: z.number().int().nonnegative(),
  type: z.string(),
  status: z.string(),
  source: z.string().optional(),
  content: z.unknown().optional(),
  tool_calls: z.array(z.object({ name: z.string() })).optional(),
});

// File names never come from RPC. Resolve beneath the canonical brain directory;
// reject links, non-regular files and unbounded reads even for a corrupt roster.
async function read(root: string, path: string, limit: number, tail = false) {
  try {
    const target = join(root, path);
    if ((await realpath(target)) !== target) throw new Error('Invalid swarm path');
    const file = await open(
      target,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (!tail && stat.size > limit)) throw new Error('Invalid swarm file');
      const start = Math.max(0, stat.size - limit);
      const buf = Buffer.alloc(Math.min(stat.size, limit));
      const { bytesRead } = await file.read(buf, 0, buf.length, start);
      const text = buf.toString('utf8', 0, bytesRead);
      return {
        text: start
          ? text.slice(text.indexOf('\n') === -1 ? text.length : text.indexOf('\n') + 1)
          : text,
        clipped: start > 0,
      };
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function rows<T>(text: string, schema: z.ZodType<T>) {
  const result: T[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = schema.safeParse(JSON.parse(line));
      if (parsed.success) result.push(parsed.data);
    } catch {
      /* An append can end between JSON tokens. Read again on the next tick. */
    }
  }
  return result;
}

type Member = SwarmBoard['members'][number];
function progress(member: z.infer<typeof roster>['members'][string], text: string) {
  const steps = rows(text, step).filter(
    (s) => !(s.type === 'SYSTEM_MESSAGE' && s.source === 'SYSTEM_SDK' && !s.content)
  );
  const latest = steps.at(-1);
  let state: Member['state'] = 'unknown';
  let tool = '';
  if (member.killed) state = 'killed';
  else if (!latest) {
    if (member.wake_mode === 'mentions' || member.wake_mode === 'anything') state = 'waiting';
  } else {
    // A parked worker can wake again with no change to phase or wake_mode.
    // Match results by ordinal within the last parallel batch.
    state = 'working';
    let i = steps.length - 1;
    while (steps[i]?.type === 'GENERIC') i--;
    const plan = steps[i];
    if (plan?.type === 'PLANNER_RESPONSE') {
      const calls = plan.tool_calls ?? [];
      const wait = calls.findIndex((c) => c.name === 'swarm_wait');
      if (
        (!calls.length && plan === latest) ||
        (wait >= 0 && steps.length > i + calls.length && steps[i + 1 + wait]?.status === 'DONE')
      )
        state = 'waiting';
      else tool = (calls[steps.length - i - 1]?.name ?? calls.at(-1)?.name ?? '').slice(0, 128);
    }
  }
  return {
    state,
    tool,
    steps: latest ? latest.step_index + 1 : 0,
    failed: latest?.status === 'ERROR' || latest?.status === 'FAILED',
  };
}

export async function readAntigravitySwarm(
  thread: string,
  brain = join(homedir(), '.gemini', 'antigravity-cli', 'brain')
): Promise<SwarmBoard | null> {
  if (!id.safeParse(thread).success) return null;
  const root = await realpath(brain).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!root) return null;
  const dir = join(thread, '.system_generated', 'swarm');
  const file = await read(root, join(dir, 'members.json'), 256 * 1024);
  if (!file) return null;
  const data = roster.parse(JSON.parse(file.text));
  const entries = Object.entries(data.members);
  if (
    entries.length > 128 ||
    !entries.some(([, m]) => m.role === 'coordinator' && m.conversation_id === thread)
  )
    return null;
  const board = await read(root, join(dir, 'board.jsonl'), 256 * 1024, true);
  const records = rows(board?.text ?? '', post);
  let truncated = !!board?.clipped || records.length > 250;
  const posts = records.slice(-250).map((p) => {
    if (p.text.length <= 16384) return p;
    truncated = true;
    return { ...p, text: p.text.slice(0, 16383) + '…' };
  });
  const members: Member[] = [];
  for (let i = 0; i < entries.length; i += 8) {
    members.push(
      ...(await Promise.all(
        entries.slice(i, i + 8).map(async ([name, m]) => {
          const transcript = await read(
            root,
            join(m.conversation_id, '.system_generated', 'logs', 'transcript.jsonl'),
            64 * 1024,
            true
          );
          return {
            name,
            role: (m.role ?? 'worker').slice(0, 64),
            model: (m.applied_model ?? m.model ?? '').slice(0, 128),
            lastRead: m.last_read_seq ?? 0,
            ...progress(m, transcript?.text ?? ''),
          };
        })
      ))
    );
  }
  members.sort(
    (a, b) =>
      Number(b.role === 'coordinator') - Number(a.role === 'coordinator') ||
      a.name.localeCompare(b.name)
  );
  return { title: (data.title ?? '').slice(0, 256), members, posts, truncated };
}
