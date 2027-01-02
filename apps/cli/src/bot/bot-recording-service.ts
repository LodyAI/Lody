import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SessionId } from '@lody/shared';

const LOCAL_X11_DISPLAY_RE = /^:[0-9]{1,4}(\.[0-9]{1,2})?$/;
const MAX_ACTIVE_RECORDINGS = 32;
const FFMPEG_STOP_TIMEOUT_MS = 5_000;

export type BotRecordingChapterKind = 'setup' | 'test_start' | 'assertion';
export type BotRecordingAssertionResult = 'passed' | 'failed' | 'untested';

export interface BotRecordingChapter {
  readonly index: number;
  readonly kind: BotRecordingChapterKind;
  readonly timestampMs: number;
  readonly description?: string;
  readonly test?: string;
  readonly assertion?: string;
  readonly testResult?: BotRecordingAssertionResult;
}

export interface BotRecordingManifest {
  readonly v: 1;
  readonly recordingId: string;
  readonly title: string;
  readonly summary: string;
  readonly durationMs: number;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly counts: {
    readonly passed: number;
    readonly failed: number;
    readonly untested: number;
  };
  readonly chapters: readonly BotRecordingChapter[];
}

interface ActiveRecording {
  readonly id: string;
  readonly sessionId: SessionId;
  readonly title: string;
  readonly startedAtMs: number;
  readonly outputDir: string;
  readonly captureVideoPath?: string;
  readonly captureProcess?: ChildProcess;
  readonly mode: 'ffmpeg' | 'external_video';
  activeTest?: string;
  readonly chapters: BotRecordingChapter[];
}

export interface StartBotRecordingResult {
  readonly recordingId: string;
  readonly title: string;
  readonly mode: 'ffmpeg' | 'external_video';
  readonly startedAt: string;
  readonly captureVideoPath?: string;
}

export interface AnnotateBotRecordingInput {
  readonly sessionId: SessionId;
  readonly recordingId: string;
  readonly kind: BotRecordingChapterKind;
  readonly description?: string;
  readonly test?: string;
  readonly assertion?: string;
  readonly testResult?: BotRecordingAssertionResult;
  readonly timestampMs?: number;
}

export interface StopBotRecordingResult {
  readonly recordingId: string;
  readonly title: string;
  readonly summary: string;
  readonly durationMs: number;
  readonly videoPath?: string;
  readonly manifestPath: string;
  readonly manifest: BotRecordingManifest;
}

function buildFfmpegArgs(options: {
  readonly display?: string;
  readonly captureScreen?: boolean;
  readonly fps: number;
  readonly outputPath: string;
}): string[] | null {
  if (options.display) {
    return [
      '-y',
      '-f',
      'x11grab',
      '-framerate',
      String(options.fps),
      '-i',
      options.display,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      options.outputPath,
    ];
  }
  if (options.captureScreen && process.platform === 'darwin') {
    return [
      '-y',
      '-f',
      'avfoundation',
      '-framerate',
      String(options.fps),
      '-capture_cursor',
      '1',
      '-i',
      '1:none',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      options.outputPath,
    ];
  }
  return null;
}

async function stopChildProcessCleanly(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.killed) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    child.once('exit', finish);
    child.once('error', finish);
    try {
      child.kill('SIGINT');
    } catch {
      finish();
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already exited.
      }
      finish();
    }, FFMPEG_STOP_TIMEOUT_MS);
  });
}

/**
 * Manages chaptered verification recordings (DevinBot `start_recording` /
 * `annotate_recording` / `stop_recording` contract) per session.
 *
 * Supports both live local capture via `ffmpeg` (Linux X11 `display` or macOS
 * `captureScreen`) and external video finalization (`videoPath` on `stop`, e.g.
 * from Playwright `recordVideo` or iOS Simulator `xcrun simctl io recordVideo`).
 */
export class BotRecordingService {
  private readonly activeBySession = new Map<SessionId, ActiveRecording>();
  private readonly now: () => number;
  private readonly baseTempDir: string;

  constructor(options?: { readonly now?: () => number; readonly baseTempDir?: string }) {
    this.now = options?.now ?? Date.now;
    this.baseTempDir = options?.baseTempDir ?? path.join(os.tmpdir(), 'lody-bot-recordings');
  }

  async start(args: {
    readonly sessionId: SessionId;
    readonly title: string;
    readonly display?: string;
    readonly captureScreen?: boolean;
    readonly fps?: number;
  }): Promise<StartBotRecordingResult> {
    const title = args.title.trim();
    if (!title || title.length > 200) {
      throw new Error('title must contain 1 to 200 characters');
    }
    const display = args.display?.trim() || undefined;
    if (display && !LOCAL_X11_DISPLAY_RE.test(display)) {
      throw new Error('display must be a local X11 display, for example :99');
    }
    const existing = this.activeBySession.get(args.sessionId);
    if (existing) {
      throw new Error(`stop the existing recording first (recordingId: ${existing.id})`);
    }
    if (this.activeBySession.size >= MAX_ACTIVE_RECORDINGS) {
      throw new Error(
        'too many active recordings on this daemon; stop one before starting another'
      );
    }

    const id = `rec_${randomUUID().slice(0, 12)}`;
    const outputDir = path.join(this.baseTempDir, id);
    fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });

    const fps = Math.min(30, Math.max(1, Math.floor(args.fps ?? 10)));
    const captureVideoPath = path.join(outputDir, `${id}.mp4`);
    const ffmpegArgs = buildFfmpegArgs({
      display,
      captureScreen: args.captureScreen,
      fps,
      outputPath: captureVideoPath,
    });

    let captureProcess: ChildProcess | undefined;
    let mode: 'ffmpeg' | 'external_video' = 'external_video';
    if (ffmpegArgs) {
      captureProcess = await new Promise<ChildProcess>((resolve, reject) => {
        const proc = spawn('ffmpeg', ffmpegArgs, {
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let settled = false;
        proc.once('error', (err) => {
          if (settled) return;
          settled = true;
          reject(
            new Error(
              `Failed to start ffmpeg screen capture (${err.message}). Install ffmpeg or record with Playwright/simulator and pass videoPath to stop.`
            )
          );
        });
        proc.once('spawn', () => {
          if (settled) return;
          settled = true;
          resolve(proc);
        });
      });
      mode = 'ffmpeg';
    }

    const startedAtMs = this.now();
    this.activeBySession.set(args.sessionId, {
      id,
      sessionId: args.sessionId,
      title,
      startedAtMs,
      outputDir,
      ...(mode === 'ffmpeg' ? { captureVideoPath, captureProcess } : {}),
      mode,
      chapters: [],
    });

    return {
      recordingId: id,
      title,
      mode,
      startedAt: new Date(startedAtMs).toISOString(),
      ...(mode === 'ffmpeg' ? { captureVideoPath } : {}),
    };
  }

  annotate(input: AnnotateBotRecordingInput): {
    readonly recordingId: string;
    readonly timestampMs: number;
    readonly chapterCount: number;
  } {
    const active = this.activeBySession.get(input.sessionId);
    if (!active || active.id !== input.recordingId) {
      throw new Error(`active recording not found: ${input.recordingId}`);
    }
    const timestampMs =
      input.timestampMs !== undefined &&
      Number.isFinite(input.timestampMs) &&
      input.timestampMs >= 0
        ? Math.floor(input.timestampMs)
        : Math.max(0, this.now() - active.startedAtMs);

    const description = input.description?.trim() || undefined;
    const explicitTest = input.test?.trim() || undefined;
    const assertion = input.assertion?.trim() || undefined;

    if (input.kind === 'setup') {
      if (!description) throw new Error('description is required for kind="setup"');
      active.chapters.push({
        index: active.chapters.length,
        kind: 'setup',
        timestampMs,
        description: description.slice(0, 400),
      });
    } else if (input.kind === 'test_start') {
      if (!explicitTest) throw new Error('test is required for kind="test_start"');
      active.activeTest = explicitTest.slice(0, 200);
      active.chapters.push({
        index: active.chapters.length,
        kind: 'test_start',
        timestampMs,
        test: active.activeTest,
        ...(description ? { description: description.slice(0, 400) } : {}),
      });
    } else {
      const testName = explicitTest ?? active.activeTest;
      if (!testName) {
        throw new Error(
          'start a test with kind="test_start" (or pass test) before annotating assertions'
        );
      }
      if (!assertion) throw new Error('assertion is required for kind="assertion"');
      if (
        input.testResult !== 'passed' &&
        input.testResult !== 'failed' &&
        input.testResult !== 'untested'
      ) {
        throw new Error(
          'testResult must be "passed", "failed", or "untested" for kind="assertion"'
        );
      }
      active.chapters.push({
        index: active.chapters.length,
        kind: 'assertion',
        timestampMs,
        test: testName.slice(0, 200),
        assertion: assertion.slice(0, 400),
        testResult: input.testResult,
      });
    }

    return {
      recordingId: active.id,
      timestampMs,
      chapterCount: active.chapters.length,
    };
  }

  async stop(args: {
    readonly sessionId: SessionId;
    readonly recordingId: string;
    readonly summary: string;
    readonly videoPath?: string;
  }): Promise<StopBotRecordingResult> {
    const active = this.activeBySession.get(args.sessionId);
    if (!active || active.id !== args.recordingId) {
      throw new Error(`active recording not found: ${args.recordingId}`);
    }
    const summary = args.summary.trim();
    if (!summary) {
      throw new Error('summary is required when stopping a recording');
    }

    this.activeBySession.delete(args.sessionId);

    if (active.captureProcess) {
      await stopChildProcessCleanly(active.captureProcess);
    }

    const endedAtMs = this.now();
    const durationMs = Math.max(0, endedAtMs - active.startedAtMs);
    let passed = 0;
    let failed = 0;
    let untested = 0;
    for (const chapter of active.chapters) {
      if (chapter.kind !== 'assertion') continue;
      if (chapter.testResult === 'passed') passed += 1;
      else if (chapter.testResult === 'failed') failed += 1;
      else untested += 1;
    }

    const manifest: BotRecordingManifest = {
      v: 1,
      recordingId: active.id,
      title: active.title,
      summary: summary.slice(0, 1000),
      durationMs,
      startedAt: new Date(active.startedAtMs).toISOString(),
      endedAt: new Date(endedAtMs).toISOString(),
      counts: { passed, failed, untested },
      chapters: [...active.chapters],
    };

    const manifestPath = path.join(active.outputDir, `${active.id}.chapters.json`);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });

    const candidateVideoPath = args.videoPath?.trim() || active.captureVideoPath;
    const videoPath =
      candidateVideoPath &&
      fs.existsSync(candidateVideoPath) &&
      fs.statSync(candidateVideoPath).size > 0
        ? candidateVideoPath
        : undefined;

    return {
      recordingId: active.id,
      title: active.title,
      summary: manifest.summary,
      durationMs,
      ...(videoPath ? { videoPath } : {}),
      manifestPath,
      manifest,
    };
  }

  async disposeAll(): Promise<void> {
    const actives = [...this.activeBySession.values()];
    this.activeBySession.clear();
    await Promise.all(
      actives.map((item) =>
        item.captureProcess ? stopChildProcessCleanly(item.captureProcess) : Promise.resolve()
      )
    );
  }
}

export const sharedBotRecordingService = new BotRecordingService();
