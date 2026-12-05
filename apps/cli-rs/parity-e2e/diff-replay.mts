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
  appendSessionUserTurn,
  createGitFixtureRepo,
  createMockAcpV2Script,
  createTinyPngBuffer,
  startDaemon,
  waitUntil,
} = await import(pathToFileURL(path.join(__dirname, "harness.mts")).href);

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
    // Step 1: /healthz & /state (unauthenticated + authenticated)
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

    // Step 2: Identity rename in meta Flock + daemon restart preservation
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

    // Step 3: /project-control lifecycle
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

    // Shared session seeded into meta Flock for Steps 4, 5, 6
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

      // Step 4: /machine-rpc session/live-status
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

      // Step 5: session/image-prepare-local, image-resolve-local, attachment-prepare, preview-*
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

      // Step 6: /schedule-control, /automation-control, /workspace-bundle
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

      // Step 7: Loro V2 meta-activated scripted ACP session turn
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

// Compare step by step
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

// Assert structured Rust parity trace events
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

const totalMs = Math.round(performance.now() - totalStart);
console.log(
  `[diff-replay] PASS: 7/7 steps matched Node <-> Rust with zero diff + ${rustRun.traceEvents.length} structured trace events + unified daily log verified (${totalMs}ms)`,
);
