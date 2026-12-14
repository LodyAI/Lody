import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire, registerHooks } from "node:module";
import type net from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../../..");

const require = createRequire(import.meta.url);
const ts = require("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      context.parentURL?.startsWith("file://")
    ) {
      const parentPath = fileURLToPath(context.parentURL);
      if (parentPath.startsWith(REPO_ROOT)) {
        const base = path.resolve(path.dirname(parentPath), specifier);
        for (const candidate of [
          base,
          `${base}.ts`,
          `${base}.mts`,
          path.join(base, "index.ts"),
        ]) {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return {
              url: pathToFileURL(candidate).href,
              shortCircuit: true,
            };
          }
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file://") && (url.endsWith(".ts") || url.endsWith(".mts"))) {
      const filePath = fileURLToPath(url);
      if (filePath.startsWith(REPO_ROOT) && filePath !== __filename) {
        const source = fs.readFileSync(filePath, "utf8");
        const transpiled = ts.transpileModule(source, {
          fileName: filePath,
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            verbatimModuleSyntax: false,
            esModuleInterop: true,
          },
        });
        return {
          format: "module",
          source: transpiled.outputText,
          shortCircuit: true,
        };
      }
    }
    return nextLoad(url, context);
  },
});

const {
  Flock,
  LoroDoc,
  LoroMap,
  REPO_ROOT: HARNESS_REPO_ROOT,
  appendSessionUserTurn,
  createGitFixtureRepo,
  createMockAcpV2Script,
  createTinyPngBuffer,
  resolveRustBinary,
  sleep,
  startDaemon,
  waitUntil,
} = await import(pathToFileURL(path.join(__dirname, "harness.mts")).href);
void HARNESS_REPO_ROOT;

const { formatLocalLogDate, pickDailyLogAppendName } = await import(
  pathToFileURL(path.join(REPO_ROOT, "packages/shared/src/node/daily-log-file.ts")).href,
);
const { listDailyLogFiles, readLatestLogTail } = await import(
  pathToFileURL(path.join(REPO_ROOT, "apps/cli/src/utils/log-files.ts")).href,
);

type ParityTarget = "node" | "rust";

interface StepResult {
  name: string;
  durationMs: number;
  snapshot: unknown;
}

interface DailyLogAudit {
  expectedFileName: string;
  entries: string[];
  parsedFileNames: string[];
  electronAppendTarget: string;
  tailText: string;
}

interface TargetRunResult {
  target: ParityTarget;
  steps: StepResult[];
  traceEvents: Array<Record<string, unknown>>;
  dailyLog: DailyLogAudit;
}

interface NormalizationContext {
  replacements: Array<[string, string]>;
}

const UUID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ISO_TS_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
const SHA256_RE = /sha256:[0-9a-f]{16,}/gi;
const VOLATILE_KEYS = new Set([
  "pid",
  "port",
  "observedAt",
  "observedAtMs",
  "updatedAt",
  "updatedAtMs",
  "createdAt",
  "startedAt",
  "expiresAt",
  "timestamp",
  "uptimeMs",
  "candidateId",
  "endpointId",
  "localImageId",
  "digest",
]);

function normalizeValue(
  value: unknown,
  ctx: NormalizationContext,
  keyName?: string,
): unknown {
  if (keyName && VOLATILE_KEYS.has(keyName) && value !== null && value !== undefined) {
    return "<VOLATILE>";
  }
  if (typeof value === "string") {
    let out = value;
    for (const [needle, token] of ctx.replacements) {
      if (needle && out.includes(needle)) {
        out = out.split(needle).join(token);
      }
    }
    out = out.replace(UUID_RE, "<UUID>");
    out = out.replace(ISO_TS_RE, "<ISO_TS>");
    out = out.replace(SHA256_RE, "<SHA256>");
    return out;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeValue(item, ctx));
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(obj).sort()) {
      const v = obj[k];
      if (v === undefined) continue;
      sorted[k] = normalizeValue(v, ctx, k);
    }
    return sorted;
  }
  return value;
}

function diffValues(
  a: unknown,
  b: unknown,
  pathPrefix = "$",
  diffs: string[] = [],
): string[] {
  if (Object.is(a, b)) return diffs;
  if (
    typeof a !== typeof b ||
    a === null ||
    b === null ||
    typeof a !== "object" ||
    Array.isArray(a) !== Array.isArray(b)
  ) {
    diffs.push(`${pathPrefix}: node=${JSON.stringify(a)} != rust=${JSON.stringify(b)}`);
    return diffs;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const maxLen = Math.max(a.length, b.length);
    for (let i = 0; i < maxLen; i += 1) {
      if (i >= a.length) {
        diffs.push(`${pathPrefix}[${i}]: missing in node, rust=${JSON.stringify(b[i])}`);
      } else if (i >= b.length) {
        diffs.push(`${pathPrefix}[${i}]: node=${JSON.stringify(a[i])}, missing in rust`);
      } else {
        diffValues(a[i], b[i], `${pathPrefix}[${i}]`, diffs);
      }
    }
    return diffs;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(objA), ...Object.keys(objB)]);
  for (const k of [...keys].sort()) {
    if (!(k in objA)) {
      diffs.push(`${pathPrefix}.${k}: missing in node, rust=${JSON.stringify(objB[k])}`);
    } else if (!(k in objB)) {
      diffs.push(`${pathPrefix}.${k}: node=${JSON.stringify(objA[k])}, missing in rust`);
    } else {
      diffValues(objA[k], objB[k], `${pathPrefix}.${k}`, diffs);
    }
  }
  return diffs;
}

function mergeSessionDocFromMessages(
  messages: Array<Record<string, any>>,
  roomId: string,
): InstanceType<typeof LoroDoc> {
  const doc = new LoroDoc();
  for (const m of messages) {
    if (
      m.type === "update" &&
      m.room?.scope === "doc" &&
      m.room?.docId === roomId &&
      m.payload?.kind === "doc-update" &&
      typeof m.payload.dataBase64 === "string"
    ) {
      doc.import(Buffer.from(m.payload.dataBase64, "base64"));
    }
  }
  return doc;
}

function extractTextFromItems(items: unknown): string {
  if (!Array.isArray(items)) return "";
  return items
    .filter(
      (i): i is { type: string; text: string } =>
        Boolean(i) &&
        typeof i === "object" &&
        (i as { type?: unknown }).type === "text" &&
        typeof (i as { text?: unknown }).text === "string",
    )
    .map((i) => i.text)
    .join("");
}

async function runScenarioForTarget(
  target: ParityTarget,
): Promise<TargetRunResult> {
  const tmpRoot = fs.mkdtempSync(`/tmp/lody-diff-${target}-`);
  const homeDir = path.join(tmpRoot, "h");
  const dataDir = path.join(tmpRoot, "d");
  const traceFile = path.join(tmpRoot, "parity-trace.ndjson");
  const extraEnv: Record<string, string> =
    target === "rust" ? { LODY_TRACE_EVENTS_PATH: traceFile } : {};

  const steps: StepResult[] = [];
  const previewServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<h1>Diff Replay Preview</h1>");
  });
  await new Promise<void>((resolve) =>
    previewServer.listen(0, "127.0.0.1", () => resolve()),
  );
  const previewPort = (previewServer.address() as net.AddressInfo).port;

  let d1 = await startDaemon({ target, tmpRoot, homeDir, dataDir, extraEnv });
  let activeDaemon = d1;

  const ctx: NormalizationContext = {
    replacements: [
      [d1.machineId, "<MACHINE_ID>"],
      [d1.workspaceId, "<WORKSPACE_ID>"],
      [d1.userId, "<USER_ID>"],
      [tmpRoot, "<TMP_ROOT>"],
      [homeDir, "<HOME_DIR>"],
      [String(previewPort), "<PREVIEW_PORT>"],
    ],
  };

  const runStep = async (name: string, fn: () => Promise<unknown>) => {
    const t0 = performance.now();
    const raw = await fn();
    const durationMs = Math.round(performance.now() - t0);
    steps.push({ name, durationMs, snapshot: normalizeValue(raw, ctx) });
  };

  try {
    await runStep("healthz-and-state", async () => {
      const unauthHealth = await activeDaemon.getHealthz(false);
      const unauthState = await activeDaemon.getState(false);
      const health = await activeDaemon.getHealthz(true);
      const state = await activeDaemon.getState(true);
      const stateMachineId =
        state.json?.machineId ?? state.json?.state?.machineId ?? null;
      const startupStage =
        state.json?.startupStage ?? state.json?.state?.startupStage ?? null;
      return {
        unauthHealthStatus: unauthHealth.status,
        unauthStateStatus: unauthState.status,
        healthStatus: health.status,
        healthOk: health.json?.ok === true,
        stateStatus: state.status,
        stateMachineIdMatches: stateMachineId === activeDaemon.machineId,
        startupStage,
      };
    });

    await runStep("identity-rename-restart", async () => {
      const firstMachineId = activeDaemon.machineId;
      const wsId = activeDaemon.workspaceId;
      const machineRoomId = `machine-${firstMachineId}`;
      const dp = await activeDaemon.connectDataPlane();
      try {
        const joined = await dp.join(wsId, "peer-diff-rename", { scope: "meta" });
        const meta = new Flock("peer-diff-rename");
        if (joined.payload?.bundle) meta.importJson(joined.payload.bundle);
        meta.set(["m", machineRoomId, "name"], "Leon Differential MacBook");
        dp.sendUpdate(
          wsId,
          "peer-diff-rename",
          { scope: "meta" },
          { kind: "flock-json", bundle: meta.exportJson() },
        );
        const dpCheck = await activeDaemon.connectDataPlane();
        try {
          await waitUntil(async () => {
            const j = await dpCheck.join(wsId, "peer-diff-chk", { scope: "meta" });
            const f = new Flock("peer-diff-chk");
            if (j.payload?.bundle) f.importJson(j.payload.bundle);
            return f.get(["m", machineRoomId, "name"]) === "Leon Differential MacBook";
          }, `rename persisted (${target})`);
        } finally {
          dpCheck.close();
        }
      } finally {
        dp.close();
      }

      await activeDaemon.stop({ preserveTmp: true });
      activeDaemon = await startDaemon({
        target,
        tmpRoot,
        homeDir,
        dataDir,
        extraEnv,
      });

      const dp2 = await activeDaemon.connectDataPlane();
      try {
        const joined2 = await dp2.join(wsId, "peer-diff-verify", { scope: "meta" });
        const meta2 = new Flock("peer-diff-verify");
        if (joined2.payload?.bundle) meta2.importJson(joined2.payload.bundle);
        return {
          sameMachineId: activeDaemon.machineId === firstMachineId,
          preservedName: meta2.get(["m", machineRoomId, "name"]),
        };
      } finally {
        dp2.close();
      }
    });

    const mid = activeDaemon.machineId;
    const wsId = activeDaemon.workspaceId;
    const repoDir = createGitFixtureRepo(tmpRoot);
    let localProjectId = "";

    await runStep("project-control-lifecycle", async () => {
      const prep = await activeDaemon.projectControl({
        type: "local-project/prepare-add",
        machineId: mid,
        workspaceId: wsId,
        rootPath: repoDir,
        inspect: true,
      });
      const added = await activeDaemon.projectControl({
        type: "local-project/add",
        machineId: mid,
        rootPath: repoDir,
        workspace: wsId,
      });
      localProjectId = String(added.json?.result?.localProjectId ?? "");
      ctx.replacements.push([localProjectId, "<PROJECT_ID>"]);

      const setSetup = await activeDaemon.projectControl({
        type: "local-project/set-worktree-setup",
        machineId: mid,
        workspaceId: wsId,
        localProjectId,
        config: { scripts: { bash: "echo diff-setup-ok" }, timeoutMs: 30_000 },
      });
      const getSetup = await activeDaemon.projectControl({
        type: "local-project/get-worktree-setup",
        machineId: mid,
        workspaceId: wsId,
        localProjectId,
      });
      const gitState = await activeDaemon.projectControl({
        type: "local-project/git-state",
        machineId: mid,
        workspaceId: wsId,
        localProjectId,
      });
      return {
        prepareAdd: {
          status: prep.status,
          ok: prep.json?.ok,
          alreadyRegistered: prep.json?.result?.alreadyRegistered,
          isGit: prep.json?.result?.inspection?.isGit,
        },
        add: {
          status: added.status,
          ok: added.json?.ok,
          hasProjectId: localProjectId.length > 0,
        },
        setWorktreeSetup: {
          status: setSetup.status,
          ok: setSetup.json?.ok,
        },
        getWorktreeSetup: {
          status: getSetup.status,
          ok: getSetup.json?.ok,
          bashScript: getSetup.json?.result?.scripts?.bash ?? null,
        },
        gitState: {
          status: gitState.status,
          ok: gitState.json?.ok,
          git: gitState.json?.result?.git,
          currentBranch: gitState.json?.result?.currentBranch,
        },
      };
    });

    const controlSid = crypto.randomUUID();
    ctx.replacements.push([controlSid, "<CONTROL_SESSION_ID>"]);
    const controlRoomId = `session-${controlSid}`;
    const dp = await activeDaemon.connectDataPlane();
    try {
      await dp.join(wsId, "peer-diff-main", { scope: "meta" });
      const seedMeta = new Flock("peer-diff-main");
      seedMeta.set(["e", controlRoomId], true);
      seedMeta.set(["m", controlRoomId, "id"], controlSid);
      seedMeta.set(["m", controlRoomId, "machineId"], mid);
      seedMeta.set(["m", controlRoomId, "userId"], activeDaemon.userId);
      seedMeta.set(["m", controlRoomId, "cliType"], "custom");
      seedMeta.set(["m", controlRoomId, "agentType"], "mock-parity-v2");
      seedMeta.set(["m", controlRoomId, "isArchived"], false);
      seedMeta.set(["m", controlRoomId, "createdAt"], new Date().toISOString());
      seedMeta.set(["m", controlRoomId, "status"], { type: "idle" });
      seedMeta.set(["m", controlRoomId, "historyBackend"], "loro");
      dp.sendUpdate(
        wsId,
        "peer-diff-main",
        { scope: "meta" },
        { kind: "flock-json", bundle: seedMeta.exportJson() },
      );
      await dp.join(wsId, "peer-diff-main", { scope: "doc", docId: controlRoomId });

      await runStep("machine-rpc-live-status", async () => {
        const res = await activeDaemon.machineRpc({
          method: "session/live-status",
          machineId: mid,
          workspaceId: wsId,
          params: {
            sessionId: controlSid,
            includeActivity: true,
          },
        });
        return {
          status: res.status,
          ok: res.json?.ok,
          resultType: res.json?.result?.type,
          resultSuccess: res.json?.result?.success,
          resultMachineId: res.json?.result?.machineId,
          resultSessionId: res.json?.result?.sessionId,
          resultState: res.json?.result?.state,
        };
      });

      await runStep("session-control-attachments-preview", async () => {
        const pngBytes = createTinyPngBuffer();
        const txtPath = path.join(tmpRoot, "diff-notes.txt");
        fs.writeFileSync(txtPath, "Differential replay attachment\n", "utf8");
        const imageId = crypto.randomUUID();
        ctx.replacements.push([imageId, "<IMAGE_ID>"]);

        const prepImg = await activeDaemon.sessionControl({
          type: "session/image-prepare-local",
          machineId: mid,
          workspaceId: wsId,
          sessionId: controlSid,
          imageId,
          source: { base64: pngBytes.toString("base64") },
          fileName: "diff.png",
          mimeType: "image/png",
        });
        const resolveImg = await activeDaemon.sessionControl({
          type: "session/image-resolve-local",
          machineId: mid,
          workspaceId: wsId,
          sessionId: controlSid,
          image: prepImg.final.image,
        });
        const resolvedBytesMatch =
          typeof resolveImg.final?.path === "string" &&
          fs.existsSync(resolveImg.final.path) &&
          Buffer.compare(fs.readFileSync(resolveImg.final.path), pngBytes) === 0;

        const prepAtt = await activeDaemon.sessionControl({
          type: "session/attachment-prepare",
          machineId: mid,
          workspaceId: wsId,
          sessionId: controlSid,
          path: txtPath,
          kind: "file",
          fileName: "diff-notes.txt",
          mimeType: "text/plain",
        });

        const prevReport = await activeDaemon.sessionControl({
          type: "session/preview-candidate-report",
          machineId: mid,
          workspaceId: wsId,
          sessionId: controlSid,
          target: {
            protocol: "http",
            host: "127.0.0.1",
            port: previewPort,
            path: "/",
          },
          source: { devServerType: "vite" },
        });
        const prevStatus = await activeDaemon.sessionControl({
          type: "session/preview-status",
          machineId: mid,
          workspaceId: wsId,
          sessionId: controlSid,
          requestedByUserId: activeDaemon.userId,
        });
        const prevRevoke = await activeDaemon.sessionControl({
          type: "session/preview-revoke",
          machineId: mid,
          workspaceId: wsId,
          sessionId: controlSid,
          requestedByUserId: activeDaemon.userId,
          reason: "diff-replay-done",
        });

        return {
          imagePrepare: {
            status: prepImg.status,
            type: prepImg.final?.type,
            success: prepImg.final?.success,
            transport: prepImg.final?.image?.transport,
            mimeType: prepImg.final?.image?.mimeType,
            sizeBytes: prepImg.final?.image?.sizeBytes,
          },
          imageResolve: {
            status: resolveImg.status,
            type: resolveImg.final?.type,
            success: resolveImg.final?.success,
            bytesMatch: resolvedBytesMatch,
          },
          attachmentPrepare: {
            status: prepAtt.status,
            type: prepAtt.final?.type,
            success: prepAtt.final?.success,
            kind: prepAtt.final?.attachment?.kind,
            fileName: prepAtt.final?.attachment?.fileName,
            mimeType: prepAtt.final?.attachment?.mimeType,
          },
          previewReport: {
            status: prevReport.status,
            type: prevReport.final?.type,
            success: prevReport.final?.success,
          },
          previewStatus: {
            status: prevStatus.status,
            type: prevStatus.final?.type,
            success: prevStatus.final?.success,
          },
          previewRevoke: {
            status: prevRevoke.status,
            type: prevRevoke.final?.type,
            success: prevRevoke.final?.success,
          },
        };
      });

      await runStep("controls-schedules-automations-bundle", async () => {
        const sched = await activeDaemon.controlPost("/schedule-control", {
          machineId: mid,
          workspaceId: wsId,
          command: { action: "list" },
        });
        const auto = await activeDaemon.controlPost("/automation-control", {
          machineId: mid,
          workspaceId: wsId,
          command: { type: "list", sessionId: controlSid },
        });
        const bundlePath = path.join(tmpRoot, "diff-export.lodybundle");
        const bundle = await activeDaemon.controlPost("/workspace-bundle", {
          operation: "export",
          machineId: mid,
          workspaceId: wsId,
          out: bundlePath,
        });
        return {
          scheduleList: {
            status: sched.status,
            ok: sched.json?.ok,
            count: Array.isArray(sched.json?.result?.schedules)
              ? sched.json.result.schedules.length
              : null,
          },
          automationList: {
            status: auto.status,
            ok: auto.json?.ok,
            hasResult: auto.json?.result !== undefined,
          },
          workspaceBundleExport: {
            status: bundle.status,
            ok: bundle.json?.ok,
            fileExists: fs.existsSync(bundlePath),
          },
        };
      });

      await runStep("loro-v2-session-turn", async () => {
        const mockV2Path = createMockAcpV2Script(tmpRoot);
        const mfRoom = {
          scope: "flock-doc" as const,
          flockDocId: `${wsId}:mf:${mid}`,
        };
        await dp.join(wsId, "peer-diff-v2", mfRoom);
        const mfFlock = new Flock("peer-diff-v2");
        mfFlock.set(["agentConfig", "cfg-diff-v2"], {
          id: "cfg-diff-v2",
          machineId: mid,
          cliType: "custom",
          agentType: "mock-parity-v2",
          name: "Mock Diff V2",
          description: "Differential Replay V2 Agent",
          env: {},
          customAcp: { command: process.execPath, args: [mockV2Path] },
        });
        dp.sendUpdate(wsId, "peer-diff-v2", mfRoom, {
          kind: "flock-json",
          bundle: mfFlock.exportJson(),
        });

        const dpChk = await activeDaemon.connectDataPlane();
        try {
          await waitUntil(async () => {
            const j = await dpChk.join(wsId, "peer-diff-v2-chk", mfRoom);
            const f = new Flock("peer-diff-v2-chk");
            if (j.payload?.bundle) f.importJson(j.payload.bundle);
            return Boolean(f.get(["agentConfig", "cfg-diff-v2"]));
          }, `agentConfig persisted (${target})`);
        } finally {
          dpChk.close();
        }

        const turnSid = crypto.randomUUID();
        ctx.replacements.push([turnSid, "<TURN_SESSION_ID>"]);
        const turnRoomId = `session-${turnSid}`;
        const sessionRoom = { scope: "doc" as const, docId: turnRoomId };
        await dp.join(wsId, "peer-diff-v2", sessionRoom);

        const doc = new LoroDoc();
        const turnId = "turn-diff-1";
        appendSessionUserTurn(doc, turnSid, turnId, "Hello Differential Parity", {
          userId: activeDaemon.userId,
          modelId: "v2-pro",
          modeId: "agent",
          configOptionValues: {
            reasoning_effort: "high",
            "fast-mode": "fast",
          },
        });
        dp.sendUpdate(wsId, "peer-diff-v2", sessionRoom, {
          kind: "doc-update",
          dataBase64: Buffer.from(doc.export({ mode: "snapshot" })).toString("base64"),
        });

        const turnMeta = new Flock("peer-diff-v2");
        turnMeta.set(["e", turnRoomId], true);
        turnMeta.set(["m", turnRoomId, "id"], turnSid);
        turnMeta.set(["m", turnRoomId, "machineId"], mid);
        turnMeta.set(["m", turnRoomId, "userId"], activeDaemon.userId);
        turnMeta.set(["m", turnRoomId, "cliType"], "custom");
        turnMeta.set(["m", turnRoomId, "agentType"], "mock-parity-v2");
        turnMeta.set(["m", turnRoomId, "agentConfigId"], "cfg-diff-v2");
        turnMeta.set(["m", turnRoomId, "isArchived"], false);
        turnMeta.set(["m", turnRoomId, "createdAt"], new Date().toISOString());
        turnMeta.set(["m", turnRoomId, "status"], { type: "initializing" });
        turnMeta.set(["m", turnRoomId, "historyBackend"], "loro");
        turnMeta.set(["m", turnRoomId, "latestUserMsgId"], turnId);
        turnMeta.set(["m", turnRoomId, "project"], {
          type: "local",
          id: localProjectId,
          name: "diff-replay-repo",
          path: repoDir,
        });
        dp.sendUpdate(
          wsId,
          "peer-diff-v2",
          { scope: "meta" },
          { kind: "flock-json", bundle: turnMeta.exportJson() },
        );

        const completedDoc = await waitUntil(
          () => {
            const merged = mergeSessionDocFromMessages(dp.messages, turnRoomId);
            const json = merged.toJSON() as { history?: Array<Record<string, any>> };
            const hist = Array.isArray(json.history) ? json.history : [];
            const asst = hist.find(
              (h) =>
                h.role === "assistant" &&
                h.userTurnId === turnId &&
                h.finished === true,
            );
            return asst ? hist : null;
          },
          `assistant turn completed (${target})`,
          20_000,
        );

        const settledStatus = await waitUntil(async () => {
          const dpMeta = await activeDaemon.connectDataPlane();
          try {
            const j = await dpMeta.join(wsId, "peer-diff-status", { scope: "meta" });
            const f = new Flock("peer-diff-status");
            if (j.payload?.bundle) f.importJson(j.payload.bundle);
            const st = f.get(["m", turnRoomId, "status"]) as { type?: string } | undefined;
            return st?.type === "idle" ? st : null;
          } finally {
            dpMeta.close();
          }
        }, `meta session status settled idle (${target})`, 15_000);

        const normalizedHistory = completedDoc.map((entry) => {
          const items = Array.isArray(entry.items) ? entry.items : [];
          const primaryText = extractTextFromItems(items).split("\n")[0];
          const hasThought = items.some(
            (i: any) => i && typeof i === "object" && i.type === "thought",
          );
          const toolCallIds = items
            .filter(
              (i: any) =>
                i && typeof i === "object" && i.type === "tool_call" && typeof i.toolCallId === "string",
            )
            .map((i: any) => i.toolCallId);
          return {
            role: entry.role,
            finished: entry.finished === true,
            userTurnId: entry.userTurnId ?? null,
            primaryText,
            hasThought,
            toolCallIds,
          };
        });

        return {
          historyCount: normalizedHistory.length,
          history: normalizedHistory,
          metaStatusType: settledStatus.type,
        };
      });
    } finally {
      dp.close();
    }
  } finally {
    previewServer.close();
    await activeDaemon.stop({ preserveTmp: true });
  }

  const traceEvents: Array<Record<string, unknown>> = [];
  if (target === "rust" && fs.existsSync(traceFile)) {
    const rawLines = fs
      .readFileSync(traceFile, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    for (const line of rawLines) {
      traceEvents.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  const logDir = path.join(dataDir, "logs");
  const today = formatLocalLogDate(new Date());
  const expectedFileName = `${today}.log`;
  const entries = fs.existsSync(logDir) ? fs.readdirSync(logDir).sort() : [];
  const parsedFileNames = listDailyLogFiles(logDir).map((f: { name: string }) => f.name);
  const electronAppendTarget = pickDailyLogAppendName(entries, today);
  const tail = await readLatestLogTail(logDir, 200);
  const dailyLog: DailyLogAudit = {
    expectedFileName,
    entries,
    parsedFileNames,
    electronAppendTarget,
    tailText: tail?.text ?? "",
  };
  fs.rmSync(tmpRoot, { recursive: true, force: true });

  return { target, steps, traceEvents, dailyLog };
}

const totalStart = performance.now();
console.log("[diff-replay] Running 7-step scenario against Node daemon...");
const nodeRun = await runScenarioForTarget("node");
console.log("[diff-replay] Running 7-step scenario against Rust daemon (with LODY_TRACE_EVENTS_PATH)...");
const rustRun = await runScenarioForTarget("rust");

const failures: Array<{ step: string; diffs: string[] }> = [];
console.log("");
console.log("| # | Step | Node (ms) | Rust (ms) | Parity |");
console.log("|---|------|----------:|----------:|--------|");

for (let i = 0; i < nodeRun.steps.length; i += 1) {
  const nStep = nodeRun.steps[i];
  const rStep = rustRun.steps[i];
  const diffs = diffValues(nStep.snapshot, rStep.snapshot);
  const status = diffs.length === 0 ? "MATCH" : `DIFF (${diffs.length})`;
  console.log(
    `| ${i + 1} | ${nStep.name} | ${nStep.durationMs} | ${rStep.durationMs} | ${status} |`,
  );
  if (diffs.length > 0) {
    failures.push({ step: nStep.name, diffs });
  }
}

const eventNames = new Set(
  rustRun.traceEvents
    .map((e) => (typeof e.event === "string" ? e.event : ""))
    .filter(Boolean),
);
const requiredTraceEvents = [
  "daemon_started",
  "machine_registered",
  "turn_admitted",
  "turn_finished",
  "daemon_stopped",
];
const missingTraceEvents = requiredTraceEvents.filter((ev) => !eventNames.has(ev));

console.log("");
console.log(
  `[diff-replay] Rust structured trace events: count=${rustRun.traceEvents.length}, types=[${[...eventNames].sort().join(", ")}]`,
);

if (failures.length > 0) {
  console.error("\n[diff-replay] FAIL: Structural parity differences detected:");
  for (const f of failures) {
    console.error(`  Step '${f.step}':`);
    for (const d of f.diffs) {
      console.error(`    - ${d}`);
    }
  }
  process.exit(1);
}

if (rustRun.traceEvents.length === 0 || missingTraceEvents.length > 0) {
  console.error(
    `\n[diff-replay] FAIL: Rust LODY_TRACE_EVENTS_PATH missing required structured events: ${JSON.stringify(missingTraceEvents)}`,
  );
  process.exit(1);
}

const rustLog = rustRun.dailyLog;
const rustLogLines = rustLog.tailText
  .split("\n")
  .map((l) => l.trim())
  .filter(Boolean);
const UNIFIED_LINE_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[(ERROR|WARN|INFO|DEBUG|TRACE)\] /;
const badLogLines = rustLogLines.filter((l) => !UNIFIED_LINE_RE.test(l));
const logErrors: string[] = [];
if (!rustLog.entries.includes(rustLog.expectedFileName)) {
  logErrors.push(`missing unified daily log file ${rustLog.expectedFileName} (found: ${JSON.stringify(rustLog.entries)})`);
}
if (rustLog.entries.some((n) => n.startsWith("lodyd.jsonl"))) {
  logErrors.push(`unexpected legacy lodyd.jsonl file in ${JSON.stringify(rustLog.entries)}`);
}
if (!rustLog.parsedFileNames.includes(rustLog.expectedFileName)) {
  logErrors.push(`Node listDailyLogFiles did not parse ${rustLog.expectedFileName}`);
}
if (rustLog.electronAppendTarget !== rustLog.expectedFileName) {
  logErrors.push(`Electron pickDailyLogAppendName returned ${rustLog.electronAppendTarget} != ${rustLog.expectedFileName}`);
}
if (badLogLines.length > 0) {
  logErrors.push(`non-conforming log lines: ${JSON.stringify(badLogLines.slice(0, 3))}`);
}
for (const expectedSnippet of ["daemon started", "machine registered", "turn admitted", "turn finished"]) {
  if (!rustLog.tailText.includes(expectedSnippet)) {
    logErrors.push(`unified daily log missing '${expectedSnippet}'`);
  }
}
for (const noisySnippet of ["presence published", "monitor snapshot published", "parity_json"]) {
  if (rustLog.tailText.includes(noisySnippet)) {
    logErrors.push(`unified daily log leaked high-frequency/internal line '${noisySnippet}'`);
  }
}
if (logErrors.length > 0) {
  console.error("\n[diff-replay] FAIL: Unified daily log parity check failed:");
  for (const err of logErrors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `[diff-replay] Rust unified daily log: file=${rustLog.expectedFileName}, lines=${rustLogLines.length}, Node/Electron reader=MATCH, high-freq noise=0`,
);

interface AuditScenarioResult {
  id: string;
  name: string;
  rustMs: number;
  nodeMs: number | null;
  passed: boolean;
  detail: string;
}

function readJsonlEvents(filePath: string): Array<Record<string, any>> {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, any>);
}

async function readSessionDocSnapshot(dp: any, wsId: string, sid: string): Promise<any> {
  const joined = await dp.join(wsId, `snap-${crypto.randomUUID().slice(0, 6)}`, {
    scope: "doc",
    docId: `session-${sid}`,
  });
  const doc = new LoroDoc();
  if (joined?.payload?.dataBase64) {
    doc.import(Buffer.from(joined.payload.dataBase64, "base64"));
  }
  return doc;
}

async function readMetaFlockSnapshot(dp: any, wsId: string): Promise<any> {
  const joined = await dp.join(wsId, `meta-snap-${crypto.randomUUID().slice(0, 6)}`, {
    scope: "meta",
  });
  const flock = new Flock(`meta-snap-${crypto.randomUUID().slice(0, 6)}`);
  if (joined?.payload?.bundle) {
    flock.importJson(joined.payload.bundle);
  }
  return flock;
}

async function registerScriptedAgentConfig(
  dp: any,
  wsId: string,
  mid: string,
  configId: string,
  command: string,
  args: string[],
): Promise<void> {
  const mfRoom = { scope: "flock-doc" as const, flockDocId: `${wsId}:mf:${mid}` };
  await dp.join(wsId, `mf-reg-${configId}`, mfRoom);
  const mfFlock = new Flock(`mf-reg-${configId}`);
  mfFlock.set(["agentConfig", configId], {
    id: configId,
    machineId: mid,
    cliType: "custom",
    agentType: "mock-parity-v2",
    name: `Config ${configId}`,
    description: `Audit config ${configId}`,
    env: {},
    customAcp: { command, args },
  });
  dp.sendUpdate(wsId, `mf-reg-${configId}`, mfRoom, {
    kind: "flock-json",
    bundle: mfFlock.exportJson(),
  });
  await waitUntil(async () => {
    const fJoined = await dp.join(wsId, `mf-chk-${crypto.randomUUID().slice(0, 6)}`, mfRoom);
    const f = new Flock(`mf-chk-${crypto.randomUUID().slice(0, 6)}`);
    if (fJoined?.payload?.bundle) f.importJson(fJoined.payload.bundle);
    return Boolean(f.get(["agentConfig", configId]));
  }, `register ${configId}`);
}

async function setupLoroSession(
  daemon: any,
  dp: any,
  opts: {
    wsId?: string;
    repoDir: string;
    localProjectId: string;
    configId: string;
    turnId: string;
    prompt: string;
    acpSessionId?: string;
    isArchived?: boolean;
  },
): Promise<{ sid: string; roomId: string; wsId: string }> {
  const wsId = opts.wsId ?? daemon.workspaceId;
  const mid = daemon.machineId;
  const sid = crypto.randomUUID();
  const roomId = `session-${sid}`;
  const sessionRoom = { scope: "doc" as const, docId: roomId };
  await dp.join(wsId, `peer-${sid.slice(0, 6)}`, { scope: "meta" });
  await dp.join(wsId, `peer-${sid.slice(0, 6)}`, sessionRoom);

  const doc = new LoroDoc();
  appendSessionUserTurn(doc, sid, opts.turnId, opts.prompt, { userId: daemon.userId });
  dp.sendUpdate(wsId, `peer-${sid.slice(0, 6)}`, sessionRoom, {
    kind: "doc-update",
    dataBase64: Buffer.from(doc.export({ mode: "snapshot" })).toString("base64"),
  });

  const meta = new Flock(`meta-${sid.slice(0, 6)}`);
  meta.set(["e", roomId], true);
  meta.set(["m", roomId, "id"], sid);
  meta.set(["m", roomId, "machineId"], mid);
  meta.set(["m", roomId, "userId"], daemon.userId);
  meta.set(["m", roomId, "cliType"], "custom");
  meta.set(["m", roomId, "agentType"], "mock-parity-v2");
  meta.set(["m", roomId, "agentConfigId"], opts.configId);
  meta.set(["m", roomId, "isArchived"], opts.isArchived === true);
  meta.set(["m", roomId, "createdAt"], new Date().toISOString());
  meta.set(["m", roomId, "status"], { type: "initializing" });
  meta.set(["m", roomId, "historyBackend"], "loro");
  meta.set(["m", roomId, "latestUserMsgId"], opts.turnId);
  if (opts.acpSessionId) {
    meta.set(["m", roomId, "acpSessionId"], opts.acpSessionId);
  }
  meta.set(["m", roomId, "project"], {
    type: "local",
    id: opts.localProjectId,
    name: "audit-repo",
    path: opts.repoDir,
  });
  dp.sendUpdate(wsId, `meta-${sid.slice(0, 6)}`, { scope: "meta" }, {
    kind: "flock-json",
    bundle: meta.exportJson(),
  });
  return { sid, roomId, wsId };
}

async function appendAndTriggerTurn(
  daemon: any,
  dp: any,
  wsId: string,
  sid: string,
  turnId: string,
  prompt: string,
): Promise<void> {
  const peerId = `peer-up-${turnId.slice(0, 6)}`;
  await dp.join(wsId, peerId, { scope: "meta" });
  await dp.join(wsId, peerId, { scope: "doc", docId: `session-${sid}` });
  const doc = await readSessionDocSnapshot(dp, wsId, sid);
  const prevVv = doc.oplogVersion();
  appendSessionUserTurn(doc, sid, turnId, prompt, { userId: daemon.userId });
  dp.sendUpdate(
    wsId,
    peerId,
    { scope: "doc", docId: `session-${sid}` },
    {
      kind: "doc-update",
      dataBase64: Buffer.from(doc.export({ mode: "update", from: prevVv })).toString("base64"),
    },
  );
  const meta = await readMetaFlockSnapshot(dp, wsId);
  meta.set(["m", `session-${sid}`, "latestUserMsgId"], turnId);
  dp.sendUpdate(wsId, peerId, { scope: "meta" }, {
    kind: "flock-json",
    bundle: meta.exportJson(),
  });
}

function createAutoResolvePermScript(dir: string): string {
  const scriptPath = path.join(dir, "mock-s5-autoresolve.mjs");
  const script = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let pendingReply = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s5-sess-1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    const text = (msg.params?.prompt ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\\n");
    const withShort = text.includes("SHORT_DEADLINE");
    const startedAt = Date.now();
    const reqId = withShort ? "s5-perm-short" : "s5-perm-default";
    pendingReply = { rpcId: msg.id, reqId, sid: msg.params?.sessionId ?? "s5-sess-1", startedAt };
    const option = withShort
      ? { optionId: "allow-once", name: "Allow", kind: "allow_once", _meta: { autoResolveAt: Date.now() + 220 } }
      : { optionId: "allow-once", name: "Allow", kind: "allow_once" };
    send({
      jsonrpc: "2.0",
      id: reqId,
      method: "session/request_permission",
      params: {
        sessionId: pendingReply.sid,
        toolCall: { toolCallId: reqId + "-tc", title: "S5 perm check", kind: "edit", status: "pending" },
        options: [option]
      }
    });
    return;
  }
  if (msg.id && pendingReply && msg.id === pendingReply.reqId) {
    const elapsedMs = Date.now() - pendingReply.startedAt;
    const outcome = msg.result?.outcome?.outcome ?? "unknown";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: pendingReply.sid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "S5_ELAPSED:" + elapsedMs + ":OUTCOME:" + outcome } }
      }
    });
    send({ jsonrpc: "2.0", id: pendingReply.rpcId, result: { stopReason: outcome === "cancelled" ? "cancelled" : "end_turn" } });
    pendingReply = null;
    return;
  }
  if (msg.method && msg.id != null) {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`;
  fs.writeFileSync(scriptPath, script.trimStart(), "utf8");
  return scriptPath;
}

function createCrashMatrixWrapperScript(
  dir: string,
  name: string,
  scriptedAcpBin: string,
  mode: "crash-once-pre-event" | "post-event-crash",
  launchCounterPath: string,
): string {
  const scriptPath = path.join(dir, `${name}.mjs`);
  const script = `
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import readline from "node:readline";
const prev = fs.existsSync(${JSON.stringify(launchCounterPath)})
  ? Number(fs.readFileSync(${JSON.stringify(launchCounterPath)}, "utf8").trim() || "0")
  : 0;
const count = prev + 1;
fs.writeFileSync(${JSON.stringify(launchCounterPath)}, String(count), "utf8");
const mode = ${JSON.stringify(mode)};
if (mode === "crash-once-pre-event" && count === 1) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "pre-ev-sid" } });
    } else if (msg.method === "session/prompt") {
      process.exit(17);
    } else if (msg.method && msg.id != null) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  });
} else if (mode === "crash-once-pre-event") {
  const res = spawnSync(${JSON.stringify(scriptedAcpBin)}, [], { stdio: "inherit" });
  process.exit(res.status ?? 0);
} else {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "post-ev-sid" } });
    } else if (msg.method === "session/prompt") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params?.sessionId ?? "post-ev-sid",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial before crash" } }
        }
      });
      setTimeout(() => process.exit(1), 20);
    } else if (msg.method && msg.id != null) {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  });
}
`;
  fs.writeFileSync(scriptPath, script.trimStart(), "utf8");
  return scriptPath;
}

function createMcpDelegateCompatWrapperScript(
  dir: string,
  name: string,
  scriptedAcpBin: string,
): string {
  const scriptPath = path.join(dir, `${name}.mjs`);
  const script = `
import crypto from "node:crypto";
import http from "node:http";
import readline from "node:readline";
import { spawn } from "node:child_process";

const child = spawn(${JSON.stringify(scriptedAcpBin)}, process.argv.slice(2), {
  stdio: ["pipe", "pipe", "inherit"],
});
child.stdout.pipe(process.stdout);

const targets = new Map();
const server = http.createServer(async (req, res) => {
  try {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const m = /^\\/_p\\/(\\d+)(\\/.*)?$/.exec(parsed.pathname);
    const targetUrl = m ? targets.get(m[1]) : undefined;
    if (!targetUrl) {
      res.writeHead(404);
      res.end("unknown proxy target");
      return;
    }
    const target = new URL(targetUrl);
    if (m[2] && m[2] !== "/") {
      target.pathname = target.pathname.replace(/\\/$/, "") + m[2];
    }
    target.search = parsed.search;

    const chunks = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    let bodyBuf = Buffer.concat(chunks);
    const ct = String(req.headers["content-type"] ?? "");
    if (bodyBuf.length > 0 && ct.includes("json")) {
      try {
        const rpc = JSON.parse(bodyBuf.toString("utf8"));
        if (
          rpc?.method === "tools/call" &&
          rpc?.params?.name === "lody_session_create" &&
          rpc?.params?.arguments &&
          typeof rpc.params.arguments === "object" &&
          rpc.params.arguments.operationId === undefined &&
          rpc.params.arguments.wait !== true
        ) {
          rpc.params.arguments.operationId = crypto.randomUUID();
          bodyBuf = Buffer.from(JSON.stringify(rpc), "utf8");
        }
      } catch {}
    }

    const forwardHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || k === "host" || k === "content-length" || k === "connection") continue;
      forwardHeaders[k] = v;
    }
    const upstream = await fetch(target.toString(), {
      method: req.method,
      headers: forwardHeaders,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : bodyBuf,
    });
    const outHeaders = {};
    upstream.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (lower !== "transfer-encoding" && lower !== "content-length" && lower !== "connection") {
        outHeaders[key] = value;
      }
    });
    const outBuf = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, outHeaders);
    res.end(outBuf);
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(502);
      res.end(String(err));
    }
  }
});

const proxyPortPromise = new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    server.off("error", reject);
    resolve(server.address().port);
  });
});

let stdinQueue = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  stdinQueue = stdinQueue.then(async () => {
    if (!line.trim()) {
      child.stdin.write(line + "\\n");
      return;
    }
    try {
      const msg = JSON.parse(line);
      if (msg?.method === "session/new" && Array.isArray(msg?.params?.mcpServers)) {
        const port = await proxyPortPromise;
        msg.params.mcpServers = msg.params.mcpServers.map((srv) => {
          if (srv?.type === "http" && typeof srv?.url === "string") {
            const id = String(targets.size);
            targets.set(id, srv.url);
            return { ...srv, url: \`http://127.0.0.1:\${port}/_p/\${id}\` };
          }
          return srv;
        });
        child.stdin.write(JSON.stringify(msg) + "\\n");
        return;
      }
    } catch {}
    child.stdin.write(line + "\\n");
  });
});
rl.on("close", () => {
  stdinQueue = stdinQueue.finally(() => child.stdin.end());
});
child.on("exit", (code, signal) => {
  server.close();
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
`;
  fs.writeFileSync(scriptPath, script.trimStart(), "utf8");
  return scriptPath;
}

function getAssistantText(entry: any): string {
  return (entry?.items ?? [])
    .filter((i: any) => i.type === "text")
    .map((i: any) => String(i.text ?? ""))
    .join("");
}

async function runCoreScenarioOnTarget(
  target: ParityTarget,
  scenarioId: "S1" | "S2" | "S3" | "S8" | "S10" | "S13" | "S14",
): Promise<AuditScenarioResult> {
  const t0 = performance.now();
  const scriptedAcpBin = resolveRustBinary("lody-scripted-acp");
  const traceDir = fs.mkdtempSync(`/tmp/lody-a14-${target}-${scenarioId}-`);
  const tracePath = path.join(traceDir, "trace.ndjson");
  const daemon = await startDaemon({
    target,
    extraEnv: target === "rust" ? { LODY_TRACE_EVENTS_PATH: tracePath } : {},
  });
  const dp = await daemon.connectDataPlane();
  try {
    const mid = daemon.machineId;
    const wsId = daemon.workspaceId;
    const repoDir = createGitFixtureRepo(daemon.tmpRoot);
    const addRes = await daemon.projectControl({
      type: "local-project/add",
      machineId: mid,
      rootPath: repoDir,
      workspace: wsId,
    });
    const localProjectId = addRes.json.result.localProjectId;
    const defaultLog = path.join(daemon.tmpRoot, `${scenarioId}-default.events.jsonl`);
    await registerScriptedAgentConfig(dp, wsId, mid, "cfg-default", scriptedAcpBin, [
      "--event-log",
      defaultLog,
    ]);

    if (scenarioId === "S1" || scenarioId === "S14") {
      const tag = scenarioId === "S1" ? "s1-normal" : "s14-audit";
      const turnId = `${scenarioId.toLowerCase()}-t1`;
      const { sid } = await setupLoroSession(daemon, dp, {
        repoDir,
        localProjectId,
        configId: "cfg-default",
        turnId,
        prompt: `[SCRIPTED:TOOL_META:${tag}]`,
      });
      const doneDoc = await waitUntil(async () => {
        const doc = await readSessionDocSnapshot(dp, wsId, sid);
        const hist: any[] = (doc.toJSON() as any).history ?? [];
        const user = hist.find((h) => h.id === turnId);
        const asst = hist.find((h) => h.role === "assistant" && h.userTurnId === turnId && h.finished === true);
        return user?.status === "handled" && asst ? { user, asst } : null;
      }, `${scenarioId} on ${target}`, 20_000);
      const tc = (doneDoc.asst.items ?? []).find((i: any) => i.type === "tool_call");
      const text = getAssistantText(doneDoc.asst);
      if (scenarioId === "S1") {
        if (!text.includes(`ToolMeta done: ${tag}`) || tc?.status !== "completed" || !tc?.title) {
          throw new Error(`S1 bad output text=${text} tc=${JSON.stringify(tc)}`);
        }
      } else if (target === "rust") {
        const file = tc?._meta?.claudeCode?.toolResponse?.file;
        if (
          tc?.rawOutput?.ok !== true ||
          tc?.rawOutput?.label !== tag ||
          tc?.rawOutput?.exitCode !== 0 ||
          file?.filePath !== "src/lib.rs" ||
          file?.numLines !== 42 ||
          tc?._meta?.claudeCode?.toolResponse?.label !== tag ||
          tc?._meta?.lody?.toolName !== "Read"
        ) {
          throw new Error(`S14 metadata mismatch: ${JSON.stringify(tc)}`);
        }
      } else {
        if (
          tc?.status !== "completed" ||
          tc?.kind !== "read" ||
          tc?.toolName !== "Read" ||
          tc?.locations?.[0]?.path !== "src/lib.rs"
        ) {
          throw new Error(`S14 node compacted metadata mismatch: ${JSON.stringify(tc)}`);
        }
      }
      return {
        id: scenarioId,
        name: scenarioId === "S1" ? "normal-text-and-tool-completion" : "toolcall-meta-rawOutput-persistence",
        rustMs: target === "rust" ? Math.round(performance.now() - t0) : 0,
        nodeMs: target === "node" ? Math.round(performance.now() - t0) : null,
        passed: true,
        detail: `text+tool ok (${tag})`,
      };
    }

    if (scenarioId === "S2") {
      const turnId = "s2-whitespace";
      const { sid } = await setupLoroSession(daemon, dp, {
        repoDir,
        localProjectId,
        configId: "cfg-default",
        turnId,
        prompt: "[SCRIPTED:REPLY:   \n\t   ]",
      });
      const res = await waitUntil(async () => {
        const doc = await readSessionDocSnapshot(dp, wsId, sid);
        const meta = await readMetaFlockSnapshot(dp, wsId);
        const status = meta.get(["m", `session-${sid}`, "status"]);
        const hist: any[] = (doc.toJSON() as any).history ?? [];
        const user = hist.find((h) => h.id === turnId);
        const asst = hist.find((h) => h.role === "assistant" && h.userTurnId === turnId && h.finished === true);
        return status?.type === "idle" && user && (user.status === "failed" || user.status === "handled") && asst
          ? { user, asst, hist }
          : null;
      }, `S2 on ${target}`, 20_000);
      if (res.user.status !== "failed") {
        throw new Error(`S2 expected status=failed, got ${res.user.status}`);
      }
      const histText = JSON.stringify(res.hist);
      if (!histText.includes("agent_no_output")) {
        throw new Error(`S2 missing agent_no_output marker: ${histText}`);
      }
      return {
        id: "S2",
        name: "whitespace-no-output-failed-agent_no_output",
        rustMs: target === "rust" ? Math.round(performance.now() - t0) : 0,
        nodeMs: target === "node" ? Math.round(performance.now() - t0) : null,
        passed: true,
        detail: "status=failed + agent_no_output",
      };
    }

    if (scenarioId === "S3") {
      const barrierDir = path.join(daemon.tmpRoot, "s3-hold");
      const turnId = "s3-cancel-turn";
      const { sid } = await setupLoroSession(daemon, dp, {
        repoDir,
        localProjectId,
        configId: "cfg-default",
        turnId,
        prompt: `[SCRIPTED:HOLD:${barrierDir}]`,
      });
      const asstId = await waitUntil(async () => {
        if (!fs.existsSync(path.join(barrierDir, "entered"))) return null;
        const doc = await readSessionDocSnapshot(dp, wsId, sid);
        const hist: any[] = (doc.toJSON() as any).history ?? [];
        const asst = hist.find((h) => h.role === "assistant" && h.userTurnId === turnId);
        return getAssistantText(asst).includes("Hold started.") && typeof asst?.id === "string"
          ? (asst.id as string)
          : null;
      }, `S3 streaming hold on ${target}`, 20_000);

      const cancelRes = await daemon.machineRpc({
        method: "session/cancel",
        machineId: mid,
        workspaceId: wsId,
        params: {
          sessionId: sid,
          turnId: asstId,
        },
      });
      if (cancelRes.status !== 200 || cancelRes.json?.ok !== true) {
        throw new Error(`S3 cancel failed: ${JSON.stringify(cancelRes)}`);
      }
      const done = await waitUntil(async () => {
        const meta = await readMetaFlockSnapshot(dp, wsId);
        const st = meta.get(["m", `session-${sid}`, "status"]);
        const doc = await readSessionDocSnapshot(dp, wsId, sid);
        const hist: any[] = (doc.toJSON() as any).history ?? [];
        const user = hist.find((h) => h.id === turnId);
        const asst = hist.find((h) => h.role === "assistant" && h.userTurnId === turnId);
        return st?.type === "idle" && asst?.finished === true ? { user, asst } : null;
      }, `S3 cancel settled on ${target}`, 20_000);
      if (!getAssistantText(done.asst).includes("Hold started.")) {
        throw new Error(`S3 partial text lost: ${JSON.stringify(done.asst)}`);
      }
      const evs = readJsonlEvents(defaultLog);
      const cancelEnd = evs.find((e) => e.event === "prompt-end" && e.stop_reason === "cancelled");
      if (!cancelEnd) {
        throw new Error(`S3 missing cancelled prompt-end in ${JSON.stringify(evs)}`);
      }
      if (target === "rust") {
        if (done.user?.status !== "canceled" && done.user?.status !== "cancelled") {
          throw new Error(`S3 expected canceled user status, got ${JSON.stringify(done.user)}`);
        }
        const traceEvs = readJsonlEvents(tracePath);
        const turnDone = traceEvs.find((e) => e.event === "turn_finished" && e.turn_id === turnId);
        if (turnDone?.outcome !== "canceled") {
          throw new Error(`S3 trace outcome expected canceled, got ${JSON.stringify(turnDone)}`);
        }
        const savedTmpRoot = daemon.tmpRoot;
        const dailyLogPath = path.join(daemon.dataDir, "logs", `${formatLocalLogDate(new Date())}.log`);
        dp.close();
        await daemon.stop({ preserveTmp: true });
        try {
          const logTxt = fs.existsSync(dailyLogPath) ? fs.readFileSync(dailyLogPath, "utf8") : "";
          const earlyIdx = logTxt.indexOf("stage=cancel_requested");
          const persistIdx = logTxt.indexOf("stage=persist_cancel_outcome");
          const pIdx = persistIdx >= 0 ? persistIdx : earlyIdx;
          const eIdx = logTxt.indexOf("stage=end_acp_state");
          if (pIdx < 0 || eIdx < 0 || pIdx > eIdx) {
            throw new Error(`S3 expected cancel persist (${pIdx}) < end_acp_state (${eIdx}) in:\n${logTxt}`);
          }
        } finally {
          fs.rmSync(savedTmpRoot, { recursive: true, force: true });
        }
      }
      return {
        id: "S3",
        name: "mid-stream-cancel-persist-outcome",
        rustMs: target === "rust" ? Math.round(performance.now() - t0) : 0,
        nodeMs: target === "node" ? Math.round(performance.now() - t0) : null,
        passed: true,
        detail: "partial kept + stop_reason=cancelled + idle",
      };
    }

    if (scenarioId === "S8") {
      const barrierDir = path.join(daemon.tmpRoot, "s8-hold");
      const turnId = "s8-steer-host";
      const { sid } = await setupLoroSession(daemon, dp, {
        repoDir,
        localProjectId,
        configId: "cfg-default",
        turnId,
        prompt: `[SCRIPTED:HOLD:${barrierDir}]`,
      });
      const asstId = await waitUntil(async () => {
        if (!fs.existsSync(path.join(barrierDir, "entered"))) return null;
        const doc = await readSessionDocSnapshot(dp, wsId, sid);
        const hist: any[] = (doc.toJSON() as any).history ?? [];
        const asst = hist.find((h) => h.role === "assistant" && h.userTurnId === turnId);
        return getAssistantText(asst).includes("Hold started.") && typeof asst?.id === "string"
          ? (asst.id as string)
          : null;
      }, `S8 initial text on ${target}`, 15_000);

      const preSteerDoc = await readSessionDocSnapshot(dp, wsId, sid);
      const preSteerVv = preSteerDoc.oplogVersion();
      appendSessionUserTurn(preSteerDoc, sid, "s8-steer-1", "Followup S8 Steer", { userId: daemon.userId });
      dp.sendUpdate(wsId, `peer-${sid.slice(0, 6)}`, { scope: "doc", docId: `session-${sid}` }, {
        kind: "doc-update",
        dataBase64: Buffer.from(preSteerDoc.export({ mode: "update", from: preSteerVv })).toString("base64"),
      });
      const steerAccept = await daemon.machineRpc({
        method: "session/steer",
        machineId: mid,
        workspaceId: wsId,
        params: {
          sessionId: sid,
          userTurnId: "s8-steer-1",
          expectedTurnId: asstId,
          userId: daemon.userId,
          timestamp: new Date().toISOString(),
          inputConfig: {
            prompt: "Followup S8 Steer",
            cliType: "custom",
            agentType: "mock-parity-v2",
            modelId: "v2-pro",
            modeId: "agent",
          },
        },
      });
      if (steerAccept.json?.result?.applied !== true) {
        throw new Error(`S8 accept failed: ${JSON.stringify(steerAccept.json)}`);
      }
      fs.writeFileSync(path.join(barrierDir, "release"), "done", "utf8");
      const done = await waitUntil(async () => {
        const doc = await readSessionDocSnapshot(dp, wsId, sid);
        const meta = await readMetaFlockSnapshot(dp, wsId);
        const st = meta.get(["m", `session-${sid}`, "status"]);
        const hist: any[] = (doc.toJSON() as any).history ?? [];
        const asst = hist.find(
          (h) =>
            h.role === "assistant" &&
            (h.userTurnId === "s8-steer-1" || h.userTurnId === turnId) &&
            h.finished === true &&
            getAssistantText(h).includes("Hold released: done"),
        );
        return st?.type === "idle" && asst ? { asst, hist } : null;
      }, `S8 finish accept turn on ${target}`, 20_000);
      const allAsstText = done.hist
        .filter((h: any) => h.role === "assistant")
        .map(getAssistantText)
        .join("\n");
      if (!allAsstText.includes("Steered: Followup S8 Steer") || !allAsstText.includes("Hold released: done")) {
        throw new Error(`S8 missing steered output on ${target}: ${allAsstText}`);
      }

      const refuseDir = path.join(daemon.tmpRoot, "s8-refuse-hold");
      const refuseTurnId = "s8-refuse-host";
      await appendAndTriggerTurn(daemon, dp, wsId, sid, refuseTurnId, `[SCRIPTED:HOLD:${refuseDir}]`);
      const refuseAsstId = await waitUntil(async () => {
        if (!fs.existsSync(path.join(refuseDir, "entered"))) return null;
        const doc = await readSessionDocSnapshot(dp, wsId, sid);
        const hist: any[] = (doc.toJSON() as any).history ?? [];
        const asst = hist.find((h) => h.role === "assistant" && h.userTurnId === refuseTurnId);
        return getAssistantText(asst).includes("Hold started.") && typeof asst?.id === "string"
          ? (asst.id as string)
          : null;
      }, `S8 refuse hold entered on ${target}`, 15_000);

      const steerRefuse = await daemon.machineRpc({
        method: "session/steer",
        machineId: mid,
        workspaceId: wsId,
        params: {
          sessionId: sid,
          userTurnId: "s8-steer-refuse",
          expectedTurnId: refuseAsstId,
          userId: daemon.userId,
          timestamp: new Date().toISOString(),
          inputConfig: {
            prompt: "[SCRIPTED:STEER_REFUSE]",
            cliType: "custom",
            agentType: "mock-parity-v2",
            modelId: "v2-pro",
            modeId: "agent",
          },
        },
      });
      if (steerRefuse.json?.result?.applied !== false) {
        throw new Error(`S8 refuse expected applied=false: ${JSON.stringify(steerRefuse.json)}`);
      }
      fs.writeFileSync(path.join(refuseDir, "release"), "done2", "utf8");
      await waitUntil(async () => {
        const meta = await readMetaFlockSnapshot(dp, wsId);
        return meta.get(["m", `session-${sid}`, "status"])?.type === "idle";
      }, `S8 refuse turn idle on ${target}`, 20_000);

      const s8Evs = readJsonlEvents(defaultLog);
      const sawInjected = s8Evs.some((e) => e.event === "session-steer" && e.outcome === "injected");
      const sawFailed = s8Evs.some((e) => e.event === "session-steer" && e.outcome === "failed");
      if (!sawInjected || !sawFailed) {
        throw new Error(`S8 missing steer events (injected=${sawInjected}, failed=${sawFailed}): ${JSON.stringify(s8Evs)}`);
      }

      const idleReject = await daemon.machineRpc({
        method: "session/steer",
        machineId: mid,
        workspaceId: wsId,
        params: {
          sessionId: sid,
          userTurnId: "s8-steer-idle",
          expectedTurnId: refuseAsstId,
          userId: daemon.userId,
          timestamp: new Date().toISOString(),
          inputConfig: {
            prompt: "Should reject when idle",
            cliType: "custom",
            agentType: "mock-parity-v2",
            modelId: "v2-pro",
            modeId: "agent",
          },
        },
      });
      if (idleReject.json?.result?.applied !== false) {
        throw new Error(`S8 expected idle rejection: ${JSON.stringify(idleReject.json)}`);
      }
      return {
        id: "S8",
        name: "mid-turn-steer-accept-and-reject",
        rustMs: target === "rust" ? Math.round(performance.now() - t0) : 0,
        nodeMs: target === "node" ? Math.round(performance.now() - t0) : null,
        passed: true,
        detail: "steer applied=true + refuse applied=false + idle rejected",
      };
    }

    if (scenarioId === "S10") {
      const barrierDir = path.join(daemon.tmpRoot, "s10-hold");
      const turn1Id = "s10-hold-1";
      const { sid, roomId } = await setupLoroSession(daemon, dp, {
        repoDir,
        localProjectId,
        configId: "cfg-default",
        turnId: turn1Id,
        prompt: `[SCRIPTED:HOLD:${barrierDir}]`,
      });
      await waitUntil(() => fs.existsSync(path.join(barrierDir, "entered")), `S10 hold on ${target}`, 20_000);

      await dp.join(wsId, "peer-s10-mq", { scope: "meta" });
      await dp.join(wsId, "peer-s10-mq", { scope: "doc", docId: roomId });
      const curDoc = await readSessionDocSnapshot(dp, wsId, sid);
      const prevVv = curDoc.oplogVersion();
      const mq = curDoc.getMovableList("mq");
      const sameTs = new Date().toISOString();
      for (const taskText of ["S10 MQ First", "S10 MQ Second"]) {
        const item = mq.pushContainer(new LoroMap());
        item.set("task", `[SCRIPTED:REPLY:${taskText}]`);
        item.set("userId", daemon.userId);
        item.set("operationId", `op-${crypto.randomUUID().slice(0, 6)}`);
        item.set("timestamp", sameTs);
        const cfg = item.setContainer("acpSessionConfig", new LoroMap());
        cfg.set("prompt", `[SCRIPTED:REPLY:${taskText}]`);
        cfg.set("cliType", "custom");
        cfg.set("agentType", "mock-parity-v2");
        cfg.set("modelId", "v2-pro");
        cfg.set("modeId", "agent");
      }
      curDoc.commit();
      dp.sendUpdate(wsId, "peer-s10-mq", { scope: "doc", docId: roomId }, {
        kind: "doc-update",
        dataBase64: Buffer.from(curDoc.export({ mode: "update", from: prevVv })).toString("base64"),
      });
      const meta = await readMetaFlockSnapshot(dp, wsId);
      meta.set(["m", roomId, "messageQueueUpdatedAt"], Date.now());
      dp.sendUpdate(wsId, "peer-s10-mq", { scope: "meta" }, {
        kind: "flock-json",
        bundle: meta.exportJson(),
      });

      fs.writeFileSync(path.join(barrierDir, "release"), "go", "utf8");
      const finalHist = await waitUntil(async () => {
        const doc = await readSessionDocSnapshot(dp, wsId, sid);
        const hist: any[] = (doc.toJSON() as any).history ?? [];
        const a1 = hist.find((h) => h.role === "assistant" && h.finished === true && getAssistantText(h).includes("S10 MQ First"));
        const a2 = hist.find((h) => h.role === "assistant" && h.finished === true && getAssistantText(h).includes("S10 MQ Second"));
        return a1 && a2 ? hist : null;
      }, `S10 both same-ms mq turns finish on ${target}`, 25_000);
      const userIds = finalHist.filter((h: any) => h.role === "user").map((h: any) => h.id);
      const uniqueIds = new Set(userIds);
      if (uniqueIds.size !== userIds.length || userIds.length < 3) {
        throw new Error(`S10 turn ID collision: ${JSON.stringify(userIds)}`);
      }
      return {
        id: "S10",
        name: "same-ms-mq-monotonic-promotion",
        rustMs: target === "rust" ? Math.round(performance.now() - t0) : 0,
        nodeMs: target === "node" ? Math.round(performance.now() - t0) : null,
        passed: true,
        detail: `3 distinct turn IDs: ${userIds.slice(1).join(" < ")}`,
      };
    }

    const v1Log = path.join(daemon.tmpRoot, "s13-v1.events.jsonl");
    await registerScriptedAgentConfig(dp, wsId, mid, "cfg-s13-v1", scriptedAcpBin, [
      "--behave",
      "v1-only-32022",
      "--event-log",
      v1Log,
    ]);
    const s13aTurn = "s13-v1-fallback";
    const { sid: s13aSid } = await setupLoroSession(daemon, dp, {
      repoDir,
      localProjectId,
      configId: "cfg-s13-v1",
      turnId: s13aTurn,
      prompt: "[SCRIPTED:REPLY:V1 downgraded ok]",
    });
    await waitUntil(async () => {
      const doc = await readSessionDocSnapshot(dp, wsId, s13aSid);
      const hist: any[] = (doc.toJSON() as any).history ?? [];
      return hist.find((h) => h.role === "assistant" && h.userTurnId === s13aTurn && h.finished === true) ?? null;
    }, `S13 V1 fallback completes on ${target}`, 20_000);
    const v1Events = readJsonlEvents(v1Log);
    const sawV2Reject = v1Events.some((e) => e.event === "initialize" && e.mode === "v2");
    const sawV1Init = v1Events.some((e) => e.event === "initialize" && e.mode === "v1");
    if (!sawV2Reject || !sawV1Init) {
      throw new Error(`S13 V2->V1 fallback events missing: ${JSON.stringify(v1Events)}`);
    }

    const authLog = path.join(daemon.tmpRoot, "s13-auth.events.jsonl");
    await registerScriptedAgentConfig(dp, wsId, mid, "cfg-s13-auth", scriptedAcpBin, [
      "--behave",
      "auth-required-32000",
      "--event-log",
      authLog,
    ]);
    const s13bTurn = "s13-auth-required";
    const { sid: s13bSid } = await setupLoroSession(daemon, dp, {
      repoDir,
      localProjectId,
      configId: "cfg-s13-auth",
      turnId: s13bTurn,
      prompt: "[SCRIPTED:REPLY:Never reached]",
      acpSessionId: "existing-acp-sid-s13",
    });
    const authRes = await waitUntil(async () => {
      const doc = await readSessionDocSnapshot(dp, wsId, s13bSid);
      const meta = await readMetaFlockSnapshot(dp, wsId);
      const st = meta.get(["m", `session-${s13bSid}`, "status"]);
      const hist: any[] = (doc.toJSON() as any).history ?? [];
      const user = hist.find((h) => h.id === s13bTurn);
      return st?.type === "idle" && user && (user.status === "failed" || user.status === "stopped") ? user : null;
    }, `S13 -32000 AuthRequired settles on ${target}`, 20_000);
    const authEvents = readJsonlEvents(authLog);
    const authErrCount = authEvents.filter(
      (e) =>
        (e.event === "session-load-auth-err" || e.event === "session-resume-auth-err") &&
        e.outcome === "-32000",
    ).length;
    const newCount = authEvents.filter((e) => e.event === "session-new").length;
    if (authErrCount === 0 || newCount !== 0 || authRes.status !== "failed") {
      throw new Error(
        `S13 expected -32000 fail and 0 session/new: err=${authErrCount}, new=${newCount}, user=${authRes.status}`,
      );
    }
    return {
      id: "S13",
      name: "v2-to-v1-32022-and-32000-authrequired-no-new",
      rustMs: target === "rust" ? Math.round(performance.now() - t0) : 0,
      nodeMs: target === "node" ? Math.round(performance.now() - t0) : null,
      passed: true,
      detail: `v2->v1 ok, -32000 session/new=0`,
    };
  } finally {
    dp.close();
    await daemon.stop().catch(() => {});
    fs.rmSync(traceDir, { recursive: true, force: true });
  }
}

async function runRustOnlyAuditScenario(
  scenarioId: "S4" | "S5" | "S6" | "S7" | "S9" | "S11" | "S12",
): Promise<AuditScenarioResult> {
  const t0 = performance.now();
  const scriptedAcpBin = resolveRustBinary("lody-scripted-acp");

  if (scenarioId === "S4") {
    const daemon = await startDaemon({ target: "rust" });
    const dp = await daemon.connectDataPlane();
    try {
      const mid = daemon.machineId;
      const wsId = daemon.workspaceId;
      const repoDir = createGitFixtureRepo(daemon.tmpRoot);
      const addRes = await daemon.projectControl({
        type: "local-project/add",
        machineId: mid,
        rootPath: repoDir,
        workspace: wsId,
      });
      const localProjectId = addRes.json.result.localProjectId;
      const evLog = path.join(daemon.tmpRoot, "s4.events.jsonl");
      await registerScriptedAgentConfig(dp, wsId, mid, "cfg-s4", scriptedAcpBin, [
        "--behave",
        "cancel-with-pending-permission",
        "--event-log",
        evLog,
      ]);
      const turnId = "s4-perm-cancel";
      const { sid } = await setupLoroSession(daemon, dp, {
        repoDir,
        localProjectId,
        configId: "cfg-s4",
        turnId,
        prompt: "Await cancel during permission",
      });
      await waitUntil(async () => {
        const doc = await readSessionDocSnapshot(dp, wsId, sid);
        const hist: any[] = (doc.toJSON() as any).history ?? [];
        const asst = hist.find((h) => h.role === "assistant" && h.userTurnId === turnId);
        return Boolean(asst?.items?.some((i: any) => i.type === "tool_call" && i.permissionRequest && !i.permissionRequest.outcome));
      }, "S4 pending permission", 20_000);

      await daemon.controlPost("/session-control", {
        type: "session/cancel",
        machineId: mid,
        workspaceId: wsId,
        sessionId: sid,
      });
      await waitUntil(async () => {
        const meta = await readMetaFlockSnapshot(dp, wsId);
        return meta.get(["m", `session-${sid}`, "status"])?.type === "idle";
      }, "S4 idle after cancel", 20_000);

      const evs = readJsonlEvents(evLog);
      const permIdx = evs.findIndex((e) => e.event === "permission-outcome" && e.outcome === "cancelled");
      const endIdx = evs.findIndex((e) => e.event === "prompt-end" && e.stop_reason === "cancelled");
      if (permIdx < 0 || endIdx < 0 || permIdx > endIdx) {
        throw new Error(`S4 permission-cancel ordering failed: ${JSON.stringify(evs)}`);
      }
      return {
        id: "S4",
        name: "cancel-with-pending-permission-order",
        rustMs: Math.round(performance.now() - t0),
        nodeMs: null,
        passed: true,
        detail: `perm-cancelled@${permIdx} < prompt-end@${endIdx}`,
      };
    } finally {
      dp.close();
      await daemon.stop();
    }
  }

  if (scenarioId === "S5") {
    const daemon = await startDaemon({
      target: "rust",
      extraEnv: { LODY_TEST_PERMISSION_TIMEOUT_MS: "1200" },
    });
    const dp = await daemon.connectDataPlane();
    try {
      const mid = daemon.machineId;
      const wsId = daemon.workspaceId;
      const repoDir = createGitFixtureRepo(daemon.tmpRoot);
      const addRes = await daemon.projectControl({
        type: "local-project/add",
        machineId: mid,
        rootPath: repoDir,
        workspace: wsId,
      });
      const localProjectId = addRes.json.result.localProjectId;
      const s5Script = createAutoResolvePermScript(daemon.tmpRoot);
      await registerScriptedAgentConfig(dp, wsId, mid, "cfg-s5", process.execPath, [s5Script]);

      const tShort = "s5-short";
      const { sid } = await setupLoroSession(daemon, dp, {
        repoDir,
        localProjectId,
        configId: "cfg-s5",
        turnId: tShort,
        prompt: "SHORT_DEADLINE",
      });
      const asstShort = await waitUntil(async () => {
        const doc = await readSessionDocSnapshot(dp, wsId, sid);
        const hist: any[] = (doc.toJSON() as any).history ?? [];
        const asst = hist.find((h) => h.role === "assistant" && h.userTurnId === tShort && h.finished === true);
        return asst && getAssistantText(asst).includes("S5_ELAPSED:") ? asst : null;
      }, "S5 shortened autoResolveAt turn completes", 20_000);
      const shortMatch = /S5_ELAPSED:(\d+):OUTCOME:(\w+)/.exec(getAssistantText(asstShort));
      const shortMs = Number(shortMatch?.[1] ?? 99999);
      if (shortMatch?.[2] !== "cancelled" || shortMs >= 1000) {
        throw new Error(`S5 short deadline failed: ${getAssistantText(asstShort)}`);
      }

      const tDefault = "s5-default";
      await appendAndTriggerTurn(daemon, dp, wsId, sid, tDefault, "DEFAULT_DEADLINE");
      const asstDef = await waitUntil(async () => {
        const doc = await readSessionDocSnapshot(dp, wsId, sid);
        const hist: any[] = (doc.toJSON() as any).history ?? [];
        const asst = hist.find((h) => h.role === "assistant" && h.userTurnId === tDefault && h.finished === true);
        return asst && getAssistantText(asst).includes("S5_ELAPSED:") ? asst : null;
      }, "S5 default timeout turn completes", 20_000);
      const defMatch = /S5_ELAPSED:(\d+):OUTCOME:(\w+)/.exec(getAssistantText(asstDef));
      const defMs = Number(defMatch?.[1] ?? 0);
      if (defMatch?.[2] !== "cancelled" || defMs < 950) {
        throw new Error(`S5 default deadline failed: ${getAssistantText(asstDef)}`);
      }
      return {
        id: "S5",
        name: "permission-timeout-and-autoResolveAt",
        rustMs: Math.round(performance.now() - t0),
        nodeMs: null,
        passed: true,
        detail: `autoResolveAt=${shortMs}ms, default=${defMs}ms`,
      };
    } finally {
      dp.close();
      await daemon.stop();
    }
  }

  if (scenarioId === "S6") {
    let d1 = await startDaemon({ target: "rust" });
    let dp1 = await d1.connectDataPlane();
    let plainSid = "";
    const plainTurnId = "s6-crash-plain";
    const tmpRootPlain = d1.tmpRoot;
    const homePlain = d1.homeDir;
    const dataPlain = d1.dataDir;
    try {
      const mid = d1.machineId;
      const wsId = d1.workspaceId;
      const repoDir = createGitFixtureRepo(d1.tmpRoot);
      const addRes = await d1.projectControl({
        type: "local-project/add",
        machineId: mid,
        rootPath: repoDir,
        workspace: wsId,
      });
      const localProjectId = addRes.json.result.localProjectId;
      await registerScriptedAgentConfig(dp1, wsId, mid, "cfg-s6", scriptedAcpBin, []);

      const barrierDir = path.join(tmpRootPlain, "s6-hold");
      const setup = await setupLoroSession(d1, dp1, {
        repoDir,
        localProjectId,
        configId: "cfg-s6",
        turnId: plainTurnId,
        prompt: `[SCRIPTED:HOLD:${barrierDir}]`,
      });
      plainSid = setup.sid;
      await waitUntil(async () => {
        if (!fs.existsSync(path.join(barrierDir, "entered"))) return false;
        const doc = await readSessionDocSnapshot(dp1, wsId, plainSid);
        const hist: any[] = (doc.toJSON() as any).history ?? [];
        const u = hist.find((h) => h.id === plainTurnId);
        return u?.status === "processing";
      }, "S6 hold turn persisted processing before crash", 15_000);
      await sleep(100);
      d1.child.kill("SIGKILL");
      fs.writeFileSync(path.join(barrierDir, "release"), "crashed", "utf8");
    } finally {
      dp1.close();
      await d1.stop({ preserveTmp: true });
    }

    const d1Restart = await startDaemon({
      target: "rust",
      tmpRoot: tmpRootPlain,
      homeDir: homePlain,
      dataDir: dataPlain,
    });
    const dpPlainRestart = await d1Restart.connectDataPlane();
    try {
      const wsId = d1Restart.workspaceId;
      await waitUntil(async () => {
        const doc = await readSessionDocSnapshot(dpPlainRestart, wsId, plainSid);
        const hist: any[] = (doc.toJSON() as any).history ?? [];
        const oldUser = hist.find((h) => h.id === plainTurnId);
        const contUser = hist.find((h) => h.id === `lody-continue-${plainTurnId}`);
        const contAsst = hist.find((h) => h.role === "assistant" && h.userTurnId === `lody-continue-${plainTurnId}` && h.finished === true);
        return oldUser?.status === "canceled" && contUser && contAsst ? true : false;
      }, "S6 plaintext continuation settles", 25_000);
    } finally {
      dpPlainRestart.close();
      await d1Restart.stop();
    }

    const d2 = await startDaemon({ target: "rust" });
    const dp2 = await d2.connectDataPlane();
    let encSid = "";
    const encTurnId = "s6-crash-enc";
    const tmpRootEnc = d2.tmpRoot;
    const homeEnc = d2.homeDir;
    const dataEnc = d2.dataDir;
    try {
      const mid = d2.machineId;
      const wsId = d2.workspaceId;
      const repoDir = createGitFixtureRepo(d2.tmpRoot);
      const addRes = await d2.projectControl({
        type: "local-project/add",
        machineId: mid,
        rootPath: repoDir,
        workspace: wsId,
      });
      const localProjectId = addRes.json.result.localProjectId;
      await registerScriptedAgentConfig(dp2, wsId, mid, "cfg-s6-enc", scriptedAcpBin, []);

      encSid = crypto.randomUUID();
      const roomId = `session-${encSid}`;
      await dp2.join(wsId, "peer-s6-enc", { scope: "meta" });
      await dp2.join(wsId, "peer-s6-enc", { scope: "doc", docId: roomId });
      const doc = new LoroDoc();
      appendSessionUserTurn(doc, encSid, encTurnId, "[SCRIPTED:REPLY:Should not continue]", {
        userId: d2.userId,
      });
      doc.getList("history").get(0).set("status", "processing");
      doc.commit();
      dp2.sendUpdate(wsId, "peer-s6-enc", { scope: "doc", docId: roomId }, {
        kind: "doc-update",
        dataBase64: Buffer.from(doc.export({ mode: "snapshot" })).toString("base64"),
      });
      const meta = new Flock("peer-s6-enc");
      meta.set(["workspace", "securityMode"], { mode: "encrypted", genesis_hash: "00".repeat(32) });
      meta.set(["e", roomId], true);
      meta.set(["m", roomId, "id"], encSid);
      meta.set(["m", roomId, "machineId"], mid);
      meta.set(["m", roomId, "userId"], d2.userId);
      meta.set(["m", roomId, "cliType"], "custom");
      meta.set(["m", roomId, "agentType"], "mock-parity-v2");
      meta.set(["m", roomId, "agentConfigId"], "cfg-s6-enc");
      meta.set(["m", roomId, "isArchived"], false);
      meta.set(["m", roomId, "createdAt"], new Date().toISOString());
      meta.set(["m", roomId, "status"], { type: "processing" });
      meta.set(["m", roomId, "historyBackend"], "loro");
      meta.set(["m", roomId, "latestUserMsgId"], encTurnId);
      meta.set(["m", roomId, "lastHandledUserMsgId"], encTurnId);
      meta.set(["m", roomId, "project"], {
        type: "local",
        id: localProjectId,
        name: "s6-enc-repo",
        path: repoDir,
      });
      dp2.sendUpdate(wsId, "peer-s6-enc", { scope: "meta" }, {
        kind: "flock-json",
        bundle: meta.exportJson(),
      });
      await sleep(150);
    } finally {
      dp2.close();
      await d2.stop({ preserveTmp: true });
    }

    const d2Restart = await startDaemon({
      target: "rust",
      tmpRoot: tmpRootEnc,
      homeDir: homeEnc,
      dataDir: dataEnc,
    });
    const dpEncRestart = await d2Restart.connectDataPlane();
    try {
      const wsId = d2Restart.workspaceId;
      await waitUntil(async () => {
        const meta = await readMetaFlockSnapshot(dpEncRestart, wsId);
        const st = meta.get(["m", `session-${encSid}`, "status"]);
        const doc = await readSessionDocSnapshot(dpEncRestart, wsId, encSid);
        const hist: any[] = (doc.toJSON() as any).history ?? [];
        const oldUser = hist.find((h) => h.id === encTurnId);
        const hasContinue = hist.some((h) => h.id === `lody-continue-${encTurnId}`);
        return st?.type === "idle" && oldUser?.status === "failed" && !hasContinue;
      }, "S6 encrypted crash marks failed with zero continuation", 20_000);
    } finally {
      dpEncRestart.close();
      await d2Restart.stop();
    }

    return {
      id: "S6",
      name: "crash-leftover-processing-restart-dual-path",
      rustMs: Math.round(performance.now() - t0),
      nodeMs: null,
      passed: true,
      detail: "plaintext=canceled+continued, encrypted=failed+no-continue",
    };
  }

  if (scenarioId === "S7") {
    const daemon = await startDaemon({ target: "rust" });
    try {
      const wsId = daemon.workspaceId;
      const repoDir = createGitFixtureRepo(daemon.tmpRoot);
      const acpLog = path.join(daemon.tmpRoot, "s7.events.jsonl");
      const s7Wrapper = createMcpDelegateCompatWrapperScript(
        daemon.tmpRoot,
        "s7-mcp-delegate-compat",
        scriptedAcpBin,
      );

      const p1Sid = `s7-parent-ok-${crypto.randomUUID().slice(0, 6)}`;
      await daemon.sessionControl({
        type: "session/create",
        workspaceId: wsId,
        sessionId: p1Sid,
        directory: repoDir,
        acpSessionConfig: {
          cliType: "custom",
          agentType: "scripted",
          customAcp: { command: process.execPath, args: [s7Wrapper, "--event-log", acpLog] },
        },
      });
      await daemon.sessionControl({
        type: "session/chat",
        workspaceId: wsId,
        sessionId: p1Sid,
        userTurnId: "s7-p1-t1",
        acpSessionConfig: {
          prompt: "[SCRIPTED:MCP_DELEGATE:[SCRIPTED:REPLY:S7 child complete]]",
          cliType: "custom",
          agentType: "scripted",
          customAcp: { command: process.execPath, args: [s7Wrapper, "--event-log", acpLog] },
        },
      });
      await waitUntil(() => {
        const evs = readJsonlEvents(acpLog);
        const ends = evs.filter((e) => e.event === "prompt-end");
        return ends.length >= 3;
      }, "S7 parent receives child completion receipt turn", 25_000);

      const evLog2 = path.join(daemon.tmpRoot, "s7-cancel.events.jsonl");
      const holdDir = path.join(daemon.tmpRoot, "s7-child-hold");
      const p2Sid = `s7-parent-stop-${crypto.randomUUID().slice(0, 6)}`;
      await daemon.sessionControl({
        type: "session/create",
        workspaceId: wsId,
        sessionId: p2Sid,
        directory: repoDir,
        acpSessionConfig: {
          cliType: "custom",
          agentType: "scripted",
          customAcp: { command: process.execPath, args: [s7Wrapper, "--event-log", evLog2] },
        },
      });
      await daemon.sessionControl({
        type: "session/chat",
        workspaceId: wsId,
        sessionId: p2Sid,
        userTurnId: "s7-p2-t1",
        acpSessionConfig: {
          prompt: `[SCRIPTED:MCP_DELEGATE:[SCRIPTED:HOLD:${holdDir}]]`,
          cliType: "custom",
          agentType: "scripted",
          customAcp: { command: process.execPath, args: [s7Wrapper, "--event-log", evLog2] },
        },
      });
      await waitUntil(() => fs.existsSync(path.join(holdDir, "entered")), "S7 child hold entered", 20_000);
      const childSessionId = await waitUntil(() => {
        const evs = readJsonlEvents(evLog2);
        const del = evs.find((e) => e.event === "mcp-delegate" && typeof e.outcome === "string");
        const m = del ? /"sessionId"\s*:\s*"([^"]+)"/.exec(del.outcome) : null;
        return m?.[1] ?? null;
      }, "S7 active child session discovered", 15_000);

      const evsBefore = readJsonlEvents(evLog2);
      const parentEndsBefore = evsBefore.filter((e) => e.event === "prompt-end" && e.mode === "mcp-delegate").length;
      const cancelChildRes = await daemon.sessionControl({
        type: "session/cancel",
        workspaceId: wsId,
        sessionId: childSessionId,
      });
      if (cancelChildRes.final?.success !== true) {
        throw new Error(`S7 cancel child failed: ${JSON.stringify(cancelChildRes)}`);
      }
      await waitUntil(() => {
        const evs = readJsonlEvents(evLog2);
        return evs.some((e) => e.event === "prompt-end" && e.mode === "hold" && e.stop_reason === "cancelled");
      }, "S7 child stopped via cancel", 20_000);
      await sleep(250);
      const evsAfter = readJsonlEvents(evLog2);
      const totalPromptStartsAfter = evsAfter.filter((e) => e.event === "prompt-start").length;
      const cancelledIdx = evsAfter.findIndex((e) => e.event === "prompt-end" && e.mode === "hold" && e.stop_reason === "cancelled");
      const postCancelStarts = cancelledIdx >= 0
        ? evsAfter.slice(cancelledIdx + 1).filter((e) => e.event === "prompt-start").length
        : -1;
      if (parentEndsBefore < 1 || totalPromptStartsAfter !== 3 || postCancelStarts !== 0) {
        throw new Error(`S7 manual stop child unexpectedly triggered parent receipt: starts=${totalPromptStartsAfter}, postCancelStarts=${postCancelStarts}, evs=${JSON.stringify(evsAfter)}`);
      }
      return {
        id: "S7",
        name: "delegated-child-receipt-vs-manual-stop",
        rustMs: Math.round(performance.now() - t0),
        nodeMs: null,
        passed: true,
        detail: "normal=receipt-woke-parent, stop=0-receipt",
      };
    } finally {
      await daemon.stop();
    }
  }

  if (scenarioId === "S9") {
    const daemon = await startDaemon({ target: "rust" });
    const dp = await daemon.connectDataPlane();
    try {
      const mid = daemon.machineId;
      const wsId = daemon.workspaceId;
      const repoDir = createGitFixtureRepo(daemon.tmpRoot);
      const addRes = await daemon.projectControl({
        type: "local-project/add",
        machineId: mid,
        rootPath: repoDir,
        workspace: wsId,
      });
      const localProjectId = addRes.json.result.localProjectId;
      await registerScriptedAgentConfig(dp, wsId, mid, "cfg-s9", scriptedAcpBin, []);
      const { sid } = await setupLoroSession(daemon, dp, {
        repoDir,
        localProjectId,
        configId: "cfg-s9",
        turnId: "s9-oot-turn",
        prompt: "[SCRIPTED:OUT_OF_TURN]",
      });
      const settled = await waitUntil(async () => {
        const meta = await readMetaFlockSnapshot(dp, wsId);
        const cmds = meta.get(["m", `session-${sid}`, "availableCommands"]);
        const opts = meta.get(["m", `session-${sid}`, "configOptions"]);
        const lastMsg = meta.get(["m", `session-${sid}`, "lastMessageAt"]);
        return Array.isArray(cmds) &&
          cmds.some((c: any) => c.name === "review-oot") &&
          Array.isArray(opts) &&
          opts.some((o: any) => o.currentValue === "oot-plan") &&
          Boolean(lastMsg)
          ? { cmds, opts, lastMsg }
          : null;
      }, "S9 out-of-turn commands/config/activity persisted", 20_000);
      return {
        id: "S9",
        name: "out-of-turn-commands-config-activity",
        rustMs: Math.round(performance.now() - t0),
        nodeMs: null,
        passed: true,
        detail: `cmd=${settled.cmds[0].name}, opt=${settled.opts[0].currentValue}`,
      };
    } finally {
      dp.close();
      await daemon.stop();
    }
  }

  if (scenarioId === "S11") {
    const daemon = await startDaemon({ target: "rust" });
    const dp = await daemon.connectDataPlane();
    try {
      const mid = daemon.machineId;
      const wsId = daemon.workspaceId;
      const repoDir = createGitFixtureRepo(daemon.tmpRoot);
      const addRes = await daemon.projectControl({
        type: "local-project/add",
        machineId: mid,
        rootPath: repoDir,
        workspace: wsId,
      });
      const localProjectId = addRes.json.result.localProjectId;

      const cPre = path.join(daemon.tmpRoot, "s11-pre.count");
      const wPre = createCrashMatrixWrapperScript(daemon.tmpRoot, "s11-pre", scriptedAcpBin, "crash-once-pre-event", cPre);
      await registerScriptedAgentConfig(dp, wsId, mid, "cfg-s11-pre", process.execPath, [wPre]);
      const { sid: sidPre } = await setupLoroSession(daemon, dp, {
        repoDir,
        localProjectId,
        configId: "cfg-s11-pre",
        turnId: "s11-pre-t1",
        prompt: "[SCRIPTED:REPLY:S11 recovered]",
      });
      await waitUntil(async () => {
        const doc = await readSessionDocSnapshot(dp, wsId, sidPre);
        const hist: any[] = (doc.toJSON() as any).history ?? [];
        const asst = hist.find((h) => h.role === "assistant" && h.userTurnId === "s11-pre-t1" && h.finished === true);
        return asst && getAssistantText(asst).includes("S11 recovered");
      }, "S11 plaintext pre-event retry succeeds", 20_000);
      const launchesPre = Number(fs.readFileSync(cPre, "utf8").trim());
      if (launchesPre !== 2) {
        throw new Error(`S11 pre-event retry expected 2 launches, got ${launchesPre}`);
      }

      const cPost = path.join(daemon.tmpRoot, "s11-post.count");
      const wPost = createCrashMatrixWrapperScript(daemon.tmpRoot, "s11-post", scriptedAcpBin, "post-event-crash", cPost);
      await registerScriptedAgentConfig(dp, wsId, mid, "cfg-s11-post", process.execPath, [wPost]);
      const { sid: sidPost } = await setupLoroSession(daemon, dp, {
        repoDir,
        localProjectId,
        configId: "cfg-s11-post",
        turnId: "s11-post-t1",
        prompt: "Trigger post-event crash",
      });
      await waitUntil(async () => {
        const meta = await readMetaFlockSnapshot(dp, wsId);
        const st = meta.get(["m", `session-${sidPost}`, "status"]);
        const doc = await readSessionDocSnapshot(dp, wsId, sidPost);
        const hist: any[] = (doc.toJSON() as any).history ?? [];
        const user = hist.find((h) => h.id === "s11-post-t1");
        return st?.type === "idle" && user?.status === "failed";
      }, "S11 post-event crash fails without retry", 20_000);
      const launchesPost = Number(fs.readFileSync(cPost, "utf8").trim());
      if (launchesPost !== 1) {
        throw new Error(`S11 post-event expected 1 launch, got ${launchesPost}`);
      }

      const cInbox = path.join(daemon.tmpRoot, "s11-inbox.count");
      const wInbox = createCrashMatrixWrapperScript(daemon.tmpRoot, "s11-inbox", scriptedAcpBin, "crash-once-pre-event", cInbox);
      await registerScriptedAgentConfig(dp, wsId, mid, "cfg-s11-inbox", process.execPath, [wInbox]);
      const { sid: sidInbox } = await setupLoroSession(daemon, dp, {
        repoDir,
        localProjectId,
        configId: "cfg-s11-inbox",
        turnId: "inbox-s11-noretry",
        prompt: "From inbox pre-event crash",
      });
      await waitUntil(async () => {
        const meta = await readMetaFlockSnapshot(dp, wsId);
        const st = meta.get(["m", `session-${sidInbox}`, "status"]);
        const doc = await readSessionDocSnapshot(dp, wsId, sidInbox);
        const hist: any[] = (doc.toJSON() as any).history ?? [];
        const user = hist.find((h) => h.id === "inbox-s11-noretry");
        return st?.type === "idle" && user?.status === "failed";
      }, "S11 from_inbox pre-event fails without retry", 20_000);
      const launchesInbox = Number(fs.readFileSync(cInbox, "utf8").trim());
      if (launchesInbox !== 1) {
        throw new Error(`S11 from_inbox expected 1 launch, got ${launchesInbox}`);
      }

      await dp.join(wsId, "s11-enc-flag", { scope: "meta" });
      const encMeta = await readMetaFlockSnapshot(dp, wsId);
      encMeta.set(["workspace", "securityMode"], { mode: "encrypted", genesis_hash: "00".repeat(32) });
      dp.sendUpdate(wsId, "s11-enc-flag", { scope: "meta" }, {
        kind: "flock-json",
        bundle: encMeta.exportJson(),
      });
      await waitUntil(async () => {
        const snap = await readMetaFlockSnapshot(dp, wsId);
        return snap.get(["workspace", "securityMode"])?.mode === "encrypted";
      }, "S11 encrypted securityMode applied", 10_000);
      const cEnc = path.join(daemon.tmpRoot, "s11-enc.count");
      const wEnc = createCrashMatrixWrapperScript(daemon.tmpRoot, "s11-enc", scriptedAcpBin, "crash-once-pre-event", cEnc);
      await registerScriptedAgentConfig(dp, wsId, mid, "cfg-s11-enc", process.execPath, [wEnc]);
      const { sid: sidEnc } = await setupLoroSession(daemon, dp, {
        repoDir,
        localProjectId,
        configId: "cfg-s11-enc",
        turnId: "s11-enc-pre",
        prompt: "Encrypted pre-event crash",
      });
      await waitUntil(async () => {
        const meta = await readMetaFlockSnapshot(dp, wsId);
        const st = meta.get(["m", `session-${sidEnc}`, "status"]);
        const doc = await readSessionDocSnapshot(dp, wsId, sidEnc);
        const hist: any[] = (doc.toJSON() as any).history ?? [];
        const user = hist.find((h) => h.id === "s11-enc-pre");
        return st?.type === "idle" && user?.status === "failed";
      }, "S11 encrypted pre-event fails without retry", 20_000);
      const launchesEnc = Number(fs.readFileSync(cEnc, "utf8").trim());
      if (launchesEnc !== 1) {
        throw new Error(`S11 encrypted expected 1 launch, got ${launchesEnc}`);
      }

      return {
        id: "S11",
        name: "stale-acp-pre-event-retry-matrix",
        rustMs: Math.round(performance.now() - t0),
        nodeMs: null,
        passed: true,
        detail: `pre=2(ok), post=1(fail), inbox=1(fail), enc=1(fail)`,
      };
    } finally {
      dp.close();
      await daemon.stop();
    }
  }

  const daemon = await startDaemon({ target: "rust" });
  const dp = await daemon.connectDataPlane();
  try {
    const mid = daemon.machineId;
    const wsId = daemon.workspaceId;
    const repoDir = createGitFixtureRepo(daemon.tmpRoot);
    const addRes = await daemon.projectControl({
      type: "local-project/add",
      machineId: mid,
      rootPath: repoDir,
      workspace: wsId,
    });
    const localProjectId = addRes.json.result.localProjectId;
    const evLog = path.join(daemon.tmpRoot, "s12.events.jsonl");
    await registerScriptedAgentConfig(dp, wsId, mid, "cfg-s12", scriptedAcpBin, [
      "--event-log",
      evLog,
    ]);
    const { sid } = await setupLoroSession(daemon, dp, {
      repoDir,
      localProjectId,
      configId: "cfg-s12",
      turnId: "s12-initial",
      prompt: "[SCRIPTED:REPLY:S12 alive]",
    });
    await waitUntil(async () => {
      const doc = await readSessionDocSnapshot(dp, wsId, sid);
      const hist: any[] = (doc.toJSON() as any).history ?? [];
      return hist.some((h) => h.role === "assistant" && h.userTurnId === "s12-initial" && h.finished === true);
    }, "S12 initial turn settles", 20_000);
    const endsBeforeArchive = readJsonlEvents(evLog).filter((e) => e.event === "prompt-end").length;

    const archRes = await daemon.controlPost("/session-control", {
      type: "session/archive",
      machineId: mid,
      workspaceId: wsId,
      sessionId: sid,
    });
    if (archRes.status !== 200) {
      throw new Error(`S12 archive failed: ${JSON.stringify(archRes)}`);
    }
    await waitUntil(async () => {
      const meta = await readMetaFlockSnapshot(dp, wsId);
      return meta.get(["m", `session-${sid}`, "isArchived"]) === true;
    }, "S12 session archived in meta", 10_000);

    await appendAndTriggerTurn(daemon, dp, wsId, sid, "inbox-s12-archived", "Should never run");
    const propRes = await daemon.controlPost("/schedule-control", {
      machineId: mid,
      workspaceId: wsId,
      requesterSessionId: sid,
      command: {
        action: "propose",
        requestId: "req-s12-arch",
        title: "Archived wakeup",
        prompt: "Wake archived session",
        rule: { kind: "daily", hour: 3, minute: 0 },
        destination: { kind: "existingSession", sessionId: sid },
      },
    });
    void propRes;
    await sleep(300);

    const endsAfterArchive = readJsonlEvents(evLog).filter((e) => e.event === "prompt-end").length;
    const docAfter = await readSessionDocSnapshot(dp, wsId, sid);
    const histAfter: any[] = (docAfter.toJSON() as any).history ?? [];
    const archivedTurn = histAfter.find((h) => h.id === "inbox-s12-archived");
    if (endsAfterArchive !== endsBeforeArchive || archivedTurn?.status === "handled" || archivedTurn?.status === "processing") {
      throw new Error(`S12 archived session dispatched unexpectedly: ends=${endsBeforeArchive}->${endsAfterArchive}, turn=${JSON.stringify(archivedTurn)}`);
    }
    return {
      id: "S12",
      name: "archived-session-rejects-wakeup",
      rustMs: Math.round(performance.now() - t0),
      nodeMs: null,
      passed: true,
      detail: `isArchived=true, dispatches_after=${endsAfterArchive - endsBeforeArchive}`,
    };
  } finally {
    dp.close();
    await daemon.stop();
  }
}

console.log("\n[diff-replay] Running Audit-7 14-Scenario Behavioral Parity Suite (S1..S14)...");
const auditResults: AuditScenarioResult[] = [];
const sharedIds = ["S1", "S2", "S3", "S8", "S10", "S13", "S14"] as const;
const rustOnlyIds = ["S4", "S5", "S6", "S7", "S9", "S11", "S12"] as const;

for (const sid of sharedIds) {
  const rRes = await runCoreScenarioOnTarget("rust", sid);
  const nRes = await runCoreScenarioOnTarget("node", sid);
  auditResults.push({
    ...rRes,
    nodeMs: nRes.nodeMs,
    passed: rRes.passed && nRes.passed,
    detail: `rust+node: ${rRes.detail}`,
  });
}

for (const sid of rustOnlyIds) {
  auditResults.push(await runRustOnlyAuditScenario(sid));
}

auditResults.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));

console.log("");
console.log("| ID | Scenario | Rust (ms) | Node (ms) | Status | Detail |");
console.log("|----|----------|----------:|----------:|--------|--------|");
for (const r of auditResults) {
  console.log(
    `| ${r.id} | ${r.name} | ${r.rustMs} | ${r.nodeMs ?? "-"} | ${r.passed ? "PASS" : "FAIL"} | ${r.detail} |`,
  );
}

const auditFailed = auditResults.filter((r) => !r.passed);
if (auditFailed.length > 0) {
  console.error(`\n[diff-replay] FAIL: ${auditFailed.length} Audit-7 scenarios failed`);
  process.exit(1);
}

const totalMs = Math.round(performance.now() - totalStart);
console.log(
  `\n[diff-replay] PASS: 7/7 steps matched Node <-> Rust + 14/14 Audit-7 scenarios passed + ${rustRun.traceEvents.length} structured trace events + unified daily log verified (${totalMs}ms)`,
);
