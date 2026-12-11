import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../../..");
const SHARED_SRC_ROOT = path.join(REPO_ROOT, "packages/shared/src");

const require = createRequire(import.meta.url);
const ts = require("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      context.parentURL?.startsWith("file://")
    ) {
      const parentPath = fileURLToPath(context.parentURL);
      if (parentPath.startsWith(SHARED_SRC_ROOT)) {
        const base = path.resolve(path.dirname(parentPath), specifier);
        for (const candidate of [
          `${base}.ts`,
          `${base}.mts`,
          path.join(base, "index.ts"),
        ]) {
          if (fs.existsSync(candidate)) {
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
    if (url.startsWith("file://") && url.endsWith(".ts")) {
      const filePath = fileURLToPath(url);
      if (filePath.startsWith(SHARED_SRC_ROOT)) {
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

const startedAt = performance.now();

const [
  machineMonitorMod,
  presenceMod,
  localMachineRpcMod,
  scheduleControlMod,
  workspaceBundleMod,
] = await Promise.all([
  import(pathToFileURL(path.join(SHARED_SRC_ROOT, "machine-monitor.ts")).href),
  import(pathToFileURL(path.join(SHARED_SRC_ROOT, "presence.ts")).href),
  import(pathToFileURL(path.join(SHARED_SRC_ROOT, "local-machine-rpc.ts")).href),
  import(pathToFileURL(path.join(SHARED_SRC_ROOT, "schedule-control.ts")).href),
  import(
    pathToFileURL(path.join(SHARED_SRC_ROOT, "workspace-bundle-control.ts")).href
  ),
]);

const sessionControlCjs = require(
  path.join(SHARED_SRC_ROOT, "node/local-session-control.cjs"),
) as {
  isLocalSessionControlRequest: (value: unknown) => boolean;
  isLocalSessionControlResponse: (value: unknown) => boolean;
};

const { MachineMonitorSnapshotSchema, MachineMonitorObserverStateSchema } =
  machineMonitorMod;
const { LodyPresenceStateSchema } = presenceMod;
const {
  LocalMachineRpcRequestSchema,
  LocalMachineRpcResponseSchema,
  SessionLiveStatusResponseSchema,
} = localMachineRpcMod;
const { ScheduleControlRequestSchema, ScheduleControlResponseSchema } =
  scheduleControlMod;
const {
  WorkspaceBundleControlRequestSchema,
  WorkspaceBundleControlResponseSchema,
} = workspaceBundleMod;
const { isLocalSessionControlRequest, isLocalSessionControlResponse } =
  sessionControlCjs;

function resolveWireContractBin(): string {
  const candidates = [
    path.join(REPO_ROOT, "apps/cli-rs/target/release/wire-contract"),
    path.join(REPO_ROOT, "apps/cli-rs/target/debug/wire-contract"),
  ];
  for (const bin of candidates) {
    if (fs.existsSync(bin)) {
      return bin;
    }
  }
  throw new Error(
    `wire-contract binary not found. Run: cargo build --manifest-path apps/cli-rs/Cargo.toml --release -p lody-wire --bin wire-contract`,
  );
}

const wireBin = resolveWireContractBin();

type FixtureBundle = {
  machineMonitorSnapshot: unknown;
  machineMonitorObserver: unknown;
  presenceMachine: unknown;
  presenceSession: unknown;
  machineRpcRequestLiveStatus: unknown;
  machineRpcRequestPing: unknown;
  machineRpcRequestStatus: unknown;
  machineRpcRequestAcpBinaryStatus: unknown;
  sessionLiveStatusOk: unknown;
  sessionLiveStatusErr: unknown;
  machineRpcResponseOk: unknown;
  scheduleControlRequest: unknown;
  scheduleControlResponseOk: unknown;
  scheduleControlResponseErr: unknown;
  workspaceBundleExportRequest: unknown;
  workspaceBundleImportRequest: unknown;
  workspaceBundleResponseOk: unknown;
  sessionControlRequests: Record<string, unknown>;
  sessionControlResponses: Record<string, unknown>;
};

function validateBundleWithTsSchemas(
  label: string,
  bundle: FixtureBundle,
): number {
  const errors: string[] = [];
  let count = 0;

  const checkZod = (
    name: string,
    schema: { safeParse: (v: unknown) => { success: boolean; error?: { issues?: unknown[] } } },
    value: unknown,
  ) => {
    const res = schema.safeParse(value);
    if (!res.success) {
      errors.push(
        `[${label}] ${name} failed Zod validation: ${JSON.stringify(res.error?.issues ?? res.error)}`,
      );
      return;
    }
    count += 1;
  };

  checkZod(
    "machineMonitorSnapshot",
    MachineMonitorSnapshotSchema,
    bundle.machineMonitorSnapshot,
  );
  checkZod(
    "machineMonitorObserver",
    MachineMonitorObserverStateSchema,
    bundle.machineMonitorObserver,
  );
  checkZod("presenceMachine", LodyPresenceStateSchema, bundle.presenceMachine);
  checkZod("presenceSession", LodyPresenceStateSchema, bundle.presenceSession);
  checkZod(
    "machineRpcRequestLiveStatus",
    LocalMachineRpcRequestSchema,
    bundle.machineRpcRequestLiveStatus,
  );
  checkZod(
    "machineRpcRequestPing",
    LocalMachineRpcRequestSchema,
    bundle.machineRpcRequestPing,
  );
  checkZod(
    "machineRpcRequestStatus",
    LocalMachineRpcRequestSchema,
    bundle.machineRpcRequestStatus,
  );
  checkZod(
    "machineRpcRequestAcpBinaryStatus",
    LocalMachineRpcRequestSchema,
    bundle.machineRpcRequestAcpBinaryStatus,
  );
  checkZod(
    "sessionLiveStatusOk",
    SessionLiveStatusResponseSchema,
    bundle.sessionLiveStatusOk,
  );
  checkZod(
    "sessionLiveStatusErr",
    SessionLiveStatusResponseSchema,
    bundle.sessionLiveStatusErr,
  );
  checkZod(
    "machineRpcResponseOk",
    LocalMachineRpcResponseSchema,
    bundle.machineRpcResponseOk,
  );
  checkZod(
    "scheduleControlRequest",
    ScheduleControlRequestSchema,
    bundle.scheduleControlRequest,
  );
  checkZod(
    "scheduleControlResponseOk",
    ScheduleControlResponseSchema,
    bundle.scheduleControlResponseOk,
  );
  checkZod(
    "scheduleControlResponseErr",
    ScheduleControlResponseSchema,
    bundle.scheduleControlResponseErr,
  );
  checkZod(
    "workspaceBundleExportRequest",
    WorkspaceBundleControlRequestSchema,
    bundle.workspaceBundleExportRequest,
  );
  checkZod(
    "workspaceBundleImportRequest",
    WorkspaceBundleControlRequestSchema,
    bundle.workspaceBundleImportRequest,
  );
  checkZod(
    "workspaceBundleResponseOk",
    WorkspaceBundleControlResponseSchema,
    bundle.workspaceBundleResponseOk,
  );

  for (const [key, val] of Object.entries(bundle.sessionControlRequests ?? {})) {
    if (!isLocalSessionControlRequest(val)) {
      errors.push(
        `[${label}] sessionControlRequests.${key} rejected by isLocalSessionControlRequest: ${JSON.stringify(val)}`,
      );
    } else {
      count += 1;
    }
  }

  for (const [key, val] of Object.entries(
    bundle.sessionControlResponses ?? {},
  )) {
    if (!isLocalSessionControlResponse(val)) {
      errors.push(
        `[${label}] sessionControlResponses.${key} rejected by isLocalSessionControlResponse: ${JSON.stringify(val)}`,
      );
    } else {
      count += 1;
    }
  }

  if (errors.length > 0) {
    throw new Error(errors.join("\n"));
  }
  return count;
}

function buildCanonicalTsFixtures(): FixtureBundle {
  const usage = {
    memoryBytes: 67_108_864,
    cpuCores: 0.25,
    cpuPercentOfMachine: 3.12,
    processCount: 2,
    memoryKind: "rss",
    quality: "exact-process",
  };
  const preparedImg = {
    imageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    transport: "local",
    machineId: "m-ts-contract",
    localImageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    mimeType: "image/png",
    sizeBytes: 256,
    fileName: "preview.png",
    width: 32,
    height: 32,
  };
  const previewTarget = {
    protocol: "http",
    host: "127.0.0.1",
    port: 3000,
    path: "/",
  };
  const liveStatusOk = {
    type: "session/live-status_response",
    machineId: "m-ts-contract",
    sessionId: "sess-ts-contract",
    success: true,
    state: "idle",
    observedAtMs: 1_760_000_001_000,
    activity: {
      turnStartedAt: 1_760_000_000_100,
      lastOutputAt: 1_760_000_000_900,
      currentAction: "idle",
      queuedInputs: 0,
    },
  };

  return {
    machineMonitorSnapshot: {
      kind: "snapshot",
      protocolVersion: 1,
      machineId: "55555555-5555-4555-8555-555555555555",
      instanceId: "inst-ts-1",
      updatedAtMs: 1_760_000_001_000,
      sampleWindowMs: 1000,
      platform: "darwin",
      cpuLogicalCores: 8,
      deviceCpuCores: 8,
      effectiveMemoryBytes: 17_179_869_184,
      availableMemoryBytes: 9_000_000_000,
      sessionAccounting: "process-tree",
      cliControlPlane: usage,
      sessionsAggregate: usage,
      sessions: [
        {
          sessionId: "66666666-6666-4666-8666-666666666666",
          parentSessionId: null,
          agentCliType: "builtin",
          agentType: "claude",
          status: "idle",
          lastActivityAtMs: 1_760_000_001_000,
          startedAtMs: 1_760_000_000_000,
          resource: usage,
        },
      ],
      sessionsTruncated: false,
      warnings: [],
    },
    machineMonitorObserver: {
      kind: "observer",
      protocolVersion: 1,
      machineId: "55555555-5555-4555-8555-555555555555",
      observerId: "obs-ts-1",
      updatedAtMs: 1_760_000_001_000,
      expiresAtMs: 1_760_000_031_000,
      forceSampleAtMs: 1_760_000_001_500,
    },
    presenceMachine: {
      kind: "machine",
      machineId: "55555555-5555-4555-8555-555555555555",
      instanceId: "inst-ts-1",
      updatedAt: 1_760_000_001_000,
      r: {
        cp: 15,
        cc: 8,
        mu: 5120,
        mt: 16384,
        df: 120,
        dt: 512,
      },
    },
    presenceSession: {
      kind: "session",
      sessionId: "66666666-6666-4666-8666-666666666666",
      machineId: "55555555-5555-4555-8555-555555555555",
      instanceId: "inst-ts-1",
      status: {
        type: "running",
        startedAt: 1_760_000_000_500,
      },
      updatedAt: 1_760_000_001_000,
    },
    machineRpcRequestLiveStatus: {
      method: "session/live-status",
      machineId: "m-ts-contract",
      workspaceId: "ws-ts-contract",
      timeoutMs: 3000,
      params: {
        sessionId: "sess-ts-contract",
        includeActivity: true,
      },
    },
    machineRpcRequestPing: {
      method: "machine/ping",
      machineId: "m-ts-contract",
      workspaceId: "ws-ts-contract",
      params: {
        requestId: "ping-ts-1",
      },
    },
    machineRpcRequestStatus: {
      method: "machine/status",
      machineId: "m-ts-contract",
      workspaceId: "ws-ts-contract",
      params: {
        includeDisk: true,
      },
    },
    machineRpcRequestAcpBinaryStatus: {
      method: "machine/acp-binary-status",
      machineId: "m-ts-contract",
      workspaceId: "ws-ts-contract",
      params: {
        agentType: "claude",
      },
    },
    sessionLiveStatusOk: liveStatusOk,
    sessionLiveStatusErr: {
      type: "session/live-status_response",
      machineId: "m-ts-contract",
      sessionId: "sess-ts-contract",
      success: false,
      state: "unknown",
      error: "not found",
    },
    machineRpcResponseOk: {
      ok: true,
      result: liveStatusOk,
    },
    scheduleControlRequest: {
      machineId: "m-ts-contract",
      workspaceId: "ws-ts-contract",
      requesterSessionId: "sess-ts-contract",
      command: {
        action: "list",
        query: "daily",
        limit: 10,
        offset: 0,
      },
    },
    scheduleControlResponseOk: {
      ok: true,
      result: { schedules: [] },
    },
    scheduleControlResponseErr: {
      ok: false,
      error: "schedule missing",
    },
    workspaceBundleExportRequest: {
      operation: "export",
      machineId: "m-ts-contract",
      workspaceId: "ws-ts-contract",
      out: "/tmp/ts-bundle.zip",
    },
    workspaceBundleImportRequest: {
      operation: "import",
      machineId: "m-ts-contract",
      workspaceId: "ws-ts-contract",
      file: "/tmp/ts-bundle.zip",
      dryRun: true,
    },
    workspaceBundleResponseOk: {
      ok: true,
      result: {
        file: "/tmp/ts-bundle.zip",
        rooms: 1,
        blobs: 0,
        gaps: [],
        digest: "sha256:1111",
      },
    },
    sessionControlRequests: {
      machinePing: {
        type: "machine/ping",
        machineId: "m-ts-contract",
        requestId: "ping-ts-1",
        workspaceId: "ws-ts-contract",
      },
      machineStatus: {
        type: "machine/status",
        machineId: "m-ts-contract",
        workspaceId: "ws-ts-contract",
      },
      machineDshProviders: {
        type: "machine/dsh-providers",
        machineId: "m-ts-contract",
      },
      machineAcpBinaryStatus: {
        type: "machine/acp-binary-status",
        machineId: "m-ts-contract",
        workspaceId: "ws-ts-contract",
        agentType: "claude",
      },
      machineAcpCapabilitiesRefresh: {
        type: "machine/acp-capabilities-refresh",
        machineId: "m-ts-contract",
        workspaceId: "ws-ts-contract",
        configId: "cfg-ts-1",
        force: true,
        readModelOptions: true,
      },
      machineAcpAuthenticate: {
        type: "machine/acp-authenticate",
        machineId: "m-ts-contract",
        workspaceId: "ws-ts-contract",
        requestId: "auth-ts-1",
        action: "start",
        configId: "cfg-ts-1",
        methodId: "oauth",
      },
      imagePrepareLocal: {
        type: "session/image-prepare-local",
        machineId: "m-ts-contract",
        workspaceId: "ws-ts-contract",
        sessionId: "sess-ts-contract",
        imageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        fileName: "preview.png",
        mimeType: "image/png",
        source: { base64: "iVBORw0KGgo=" },
      },
      imageResolveLocal: {
        type: "session/image-resolve-local",
        machineId: "m-ts-contract",
        workspaceId: "ws-ts-contract",
        sessionId: "sess-ts-contract",
        image: preparedImg,
      },
      attachmentPrepare: {
        type: "session/attachment-prepare",
        machineId: "m-ts-contract",
        workspaceId: "ws-ts-contract",
        sessionId: "sess-ts-contract",
        path: "/tmp/readme.md",
        kind: "file",
        fileName: "readme.md",
        mimeType: "text/markdown",
      },
      fileSendLocal: {
        type: "session/file-send-local",
        machineId: "m-ts-contract",
        sessionId: "sess-ts-contract",
        workspaceId: "ws-ts-contract",
        paths: ["/tmp/readme.md"],
      },
      previewCandidateReport: {
        type: "session/preview-candidate-report",
        machineId: "m-ts-contract",
        workspaceId: "ws-ts-contract",
        sessionId: "sess-ts-contract",
        target: previewTarget,
        source: {
          toolName: "vite",
          devServerType: "vite",
          command: "vite",
          cwd: "/tmp/app",
          pid: 1234,
        },
      },
      previewStatus: {
        type: "session/preview-status",
        machineId: "m-ts-contract",
        workspaceId: "ws-ts-contract",
        sessionId: "sess-ts-contract",
        requestedByUserId: "u-ts-1",
      },
      previewRevoke: {
        type: "session/preview-revoke",
        machineId: "m-ts-contract",
        workspaceId: "ws-ts-contract",
        sessionId: "sess-ts-contract",
        requestedByUserId: "u-ts-1",
        reason: "user_revoked",
        stopProcess: false,
      },
      historyRead: {
        type: "session/history-read",
        machineId: "m-ts-contract",
        workspaceId: "ws-ts-contract",
        sessionId: "sess-ts-contract",
        query: { kind: "count" },
      },
      historyWrite: {
        type: "session/history-write",
        machineId: "m-ts-contract",
        workspaceId: "ws-ts-contract",
        sessionId: "sess-ts-contract",
        operation: "append",
        payload: { entry: { id: "u-ts", role: "user" } },
      },
    },
    sessionControlResponses: {
      machinePing: {
        type: "machine/ping_response",
        machineId: "m-ts-contract",
        requestId: "ping-ts-1",
        success: true,
        message: "pong",
      },
      machineStatus: {
        type: "machine/status_response",
        machineId: "m-ts-contract",
        success: true,
        resources: {
          totalMemoryGB: 16,
          usedMemoryGB: 7.5,
          freeMemoryGB: 8.5,
          totalCpus: 8,
          cpuUsagePercent: 11.5,
        },
        lifecycle: {
          launchMode: "daemon",
          canRemoteRestart: true,
          canRemoteUpgrade: false,
        },
      },
      machineDshProviders: {
        type: "machine/dsh-providers_response",
        providers: [{ id: "builtin", name: "Built-in" }],
      },
      machineAcpBinaryStatus: {
        type: "machine/acp-binary-status_response",
        machineId: "m-ts-contract",
        agentType: "claude",
        success: true,
        status: "installed",
        command: "/usr/local/bin/claude-acp",
        platformArch: "darwin-arm64",
        installPath: "/usr/local/bin/claude-acp",
        version: "1.0.0",
      },
      machineAcpBinaryInstall: {
        type: "machine/acp-binary-install_response",
        machineId: "m-ts-contract",
        agentType: "claude",
        success: true,
        command: "/usr/local/bin/claude-acp",
        installPath: "/usr/local/bin/claude-acp",
        version: "1.0.0",
      },
      machineAcpBinaryProgress: {
        type: "machine/acp-binary-progress",
        machineId: "m-ts-contract",
        agentType: "claude",
        status: "downloading",
        downloadedBytes: 256,
        totalBytes: 1024,
        percent: 25,
      },
      machineAcpCapabilitiesRefresh: {
        type: "machine/acp-capabilities-refresh_response",
        machineId: "m-ts-contract",
        configId: "cfg-ts-1",
        cliType: "builtin",
        agentType: "claude",
        success: true,
        modes: [{ id: "default", name: "Default" }],
        defaultModeId: "default",
        models: [{ modelId: "claude-sonnet", name: "Claude Sonnet" }],
        defaultModelId: "claude-sonnet",
        authRequired: false,
        authMethods: [{ id: "oauth", name: "OAuth", type: "agent" }],
      },
      machineAcpAuthenticate: {
        type: "machine/acp-authenticate_response",
        machineId: "m-ts-contract",
        requestId: "auth-ts-1",
        agentType: "claude",
        success: true,
        disposition: "authenticated",
        capabilitiesRefreshed: true,
        authRequired: false,
      },
      machineAcpAuthProgress: {
        type: "machine/acp-authentication-progress",
        machineId: "m-ts-contract",
        requestId: "auth-ts-1",
        agentType: "claude",
        status: "authorization",
        authorizationUrl: "https://auth.example.com/ts",
        userCode: "WXYZ-9876",
        acceptsAuthorizationCode: true,
        expiresInSeconds: 300,
      },
      sessionCancel: {
        type: "session/cancel_response",
        sessionId: "sess-ts-contract",
        success: true,
      },
      imagePrepareLocal: {
        type: "session/image-prepare-local_response",
        sessionId: "sess-ts-contract",
        success: true,
        image: preparedImg,
      },
      imageResolveLocal: {
        type: "session/image-resolve-local_response",
        sessionId: "sess-ts-contract",
        success: true,
        path: "/tmp/preview.png",
      },
      attachmentPrepare: {
        type: "session/attachment-prepare_response",
        sessionId: "sess-ts-contract",
        success: true,
        attachment: {
          type: "local_attachment",
          machineId: "m-ts-contract",
          path: "/tmp/readme.md",
          kind: "file",
          fileName: "readme.md",
          mimeType: "text/markdown",
          sizeBytes: 64,
        },
      },
      fileSendLocal: {
        type: "session/file-send-local_response",
        sessionId: "sess-ts-contract",
        workspaceId: "ws-ts-contract",
        success: true,
        files: [
          {
            type: "file",
            fileId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            fileName: "readme.md",
            mimeType: "text/markdown",
            sizeBytes: 64,
            sha256: "b".repeat(64),
            textPreview: true,
            transport: "local",
            machineId: "m-ts-contract",
            uploadedAt: 1_760_000_001_000,
          },
        ],
      },
      previewCandidateReport: {
        type: "session/preview-candidate-report_response",
        sessionId: "sess-ts-contract",
        success: true,
        candidate: {
          status: "ready",
          candidateId: "cand-ts-1",
          target: previewTarget,
        },
      },
      previewStatus: {
        type: "session/preview-status_response",
        sessionId: "sess-ts-contract",
        success: true,
        expiresAt: 1_760_000_061_000,
        connection: {
          status: "active",
          endpointId: "ep-ts-1",
          publicUrl: "http://127.0.0.1:3000",
          target: previewTarget,
          approvedByUserId: "u-ts-1",
        },
      },
      previewRevoke: {
        type: "session/preview-revoke_response",
        sessionId: "sess-ts-contract",
        success: true,
        connection: {
          status: "closed",
          endpointId: "ep-ts-1",
          closedReason: "revoked",
        },
      },
      historyRead: {
        type: "session/history-read_response",
        sessionId: "sess-ts-contract",
        success: true,
        result: 2,
        historyRevision: 2,
        historyCount: 2,
        historyChange: null,
        pageTurns: [],
      },
      historyWrite: {
        type: "session/history-write_response",
        sessionId: "sess-ts-contract",
        operation: "append",
        success: true,
        result: { ok: true },
        historyRevision: 3,
        historyCount: 3,
        historyChange: { kind: "structure", from: 2, to: 3 },
      },
      historySubscription: {
        type: "session/history-subscription_response",
        sessionId: "sess-ts-contract",
        subscriptionId: "sub-ts-1",
        event: "closed",
      },
    },
  };
}

function runWireContractValidate(payload: unknown): {
  status: number;
  parsed: { ok?: boolean; validated?: number; errors?: string[] };
} {
  try {
    const stdout = execFileSync(wireBin, ["validate-stdin"], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { status: 0, parsed: JSON.parse(stdout) };
  } catch (err: unknown) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    const text = (e.stdout || e.stderr || "{}").toString().trim();
    let parsed: { ok?: boolean; validated?: number; errors?: string[] } = {};
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { ok: false, errors: [text] };
    }
    return { status: e.status ?? 1, parsed };
  }
}

const exportedRaw = execFileSync(wireBin, ["export-fixtures"], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
});
const rustFixtures = JSON.parse(exportedRaw) as FixtureBundle;
const rustToTsCount = validateBundleWithTsSchemas(
  "Rust->TS",
  rustFixtures,
);

const tsFixtures = buildCanonicalTsFixtures();
const tsSelfValidatedCount = validateBundleWithTsSchemas("TS-self", tsFixtures);
const tsToRust = runWireContractValidate(tsFixtures);
if (tsToRust.status !== 0 || !tsToRust.parsed.ok) {
  throw new Error(
    `[TS->Rust] wire-contract validate-stdin failed (exit ${tsToRust.status}): ${JSON.stringify(tsToRust.parsed)}`,
  );
}
if (tsToRust.parsed.validated !== tsSelfValidatedCount) {
  throw new Error(
    `[TS->Rust] fixture count mismatch: rust validated ${tsToRust.parsed.validated} != ts validated ${tsSelfValidatedCount}`,
  );
}

let negativeChecksPassed = 0;

const tsNegativeCases: Array<{ name: string; check: () => boolean }> = [
  {
    name: "MachineMonitorSnapshot missing machineId",
    check: () => {
      const broken = structuredClone(
        rustFixtures.machineMonitorSnapshot as Record<string, unknown>,
      );
      delete broken.machineId;
      return !MachineMonitorSnapshotSchema.safeParse(broken).success;
    },
  },
  {
    name: "SessionLiveStatusOk with unexpected extra field (strict)",
    check: () => {
      const broken = {
        ...(rustFixtures.sessionLiveStatusOk as Record<string, unknown>),
        unexpectedField: true,
      };
      return !SessionLiveStatusResponseSchema.safeParse(broken).success;
    },
  },
  {
    name: "LodyPresenceState with unknown discriminator kind",
    check: () => {
      const broken = {
        ...(rustFixtures.presenceMachine as Record<string, unknown>),
        kind: "ghost",
      };
      return !LodyPresenceStateSchema.safeParse(broken).success;
    },
  },
  {
    name: "ScheduleControlRequest missing command",
    check: () => {
      const broken = structuredClone(
        rustFixtures.scheduleControlRequest as Record<string, unknown>,
      );
      delete broken.command;
      return !ScheduleControlRequestSchema.safeParse(broken).success;
    },
  },
  {
    name: "session/image-prepare-local with both path and base64 source",
    check: () => {
      const broken = structuredClone(
        rustFixtures.sessionControlRequests.imagePrepareLocal as Record<
          string,
          unknown
        >,
      );
      broken.source = { path: "/tmp/a.png", base64: "iVBORw0KGgo=" };
      return !isLocalSessionControlRequest(broken);
    },
  },
];

for (const tc of tsNegativeCases) {
  if (!tc.check()) {
    throw new Error(`[Negative TS] expected rejection for: ${tc.name}`);
  }
  negativeChecksPassed += 1;
}

const rustNegativeCases: Array<{
  name: string;
  mutate: (b: FixtureBundle) => void;
}> = [
  {
    name: "missing required machineId in machineMonitorSnapshot",
    mutate: (b) => {
      delete (b.machineMonitorSnapshot as Record<string, unknown>).machineId;
    },
  },
  {
    name: "invalid discriminator method in machineRpcRequestPing",
    mutate: (b) => {
      (b.machineRpcRequestPing as Record<string, unknown>).method =
        "machine/nonexistent";
    },
  },
];

for (const rc of rustNegativeCases) {
  const mutated = structuredClone(tsFixtures);
  rc.mutate(mutated);
  const res = runWireContractValidate(mutated);
  if (res.status === 0 || res.parsed.ok !== false) {
    throw new Error(
      `[Negative Rust] expected wire-contract rejection for: ${rc.name}`,
    );
  }
  negativeChecksPassed += 1;
}

const rustForwardCompatCases: Array<{
  name: string;
  mutate: (b: FixtureBundle) => void;
}> = [
  {
    name: "unknown extra field tolerated in sessionLiveStatusOk",
    mutate: (b) => {
      (b.sessionLiveStatusOk as Record<string, unknown>).bogusExtraField = 123;
    },
  },
  {
    name: "unknown extra field tolerated in sessionControlRequests.previewStatus",
    mutate: (b) => {
      (
        b.sessionControlRequests.previewStatus as Record<string, unknown>
      ).extraNoise = "bad";
    },
  },
];

let forwardCompatChecksPassed = 0;
for (const fc of rustForwardCompatCases) {
  const mutated = structuredClone(tsFixtures);
  fc.mutate(mutated);
  const res = runWireContractValidate(mutated);
  if (res.status !== 0 || res.parsed.ok !== true) {
    throw new Error(
      `[ForwardCompat Rust] expected wire-contract acceptance for: ${fc.name}`,
    );
  }
  forwardCompatChecksPassed += 1;
}

const elapsedMs = Math.round(performance.now() - startedAt);
console.log(
  `[contract-gate] PASS: Rust->TS=${rustToTsCount} fixtures, TS->Rust=${tsToRust.parsed.validated} fixtures, negative_mutations=${negativeChecksPassed}, forward_compat=${forwardCompatChecksPassed} (${elapsedMs}ms)`,
);
