#!/usr/bin/env node
/**
 * Generates or verifies `remote-pairing-v2-ts-vector.json` directly against
 * `@lody/shared` (`packages/shared/src/e2ee-remote-pairing.ts` @ 3878436b5).
 *
 * Usage:
 *   node generate_remote_pairing_ts_vector.mjs [--repo-root <path>] [--check]
 *
 * Read-only on `--repo-root`: bundles in memory via esbuild and runs offline.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VECTOR_PATH = path.join(__dirname, "remote-pairing-v2-ts-vector.json");

function parseArgs(argv) {
  let repoRoot = path.resolve(__dirname, "../../../../../..");
  let checkOnly = false;
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--repo-root" && argv[i + 1]) {
      repoRoot = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === "--check") {
      checkOnly = true;
    }
  }
  return { repoRoot, checkOnly };
}

async function loadTsModules(repoRoot) {
  const sharedDir = path.join(repoRoot, "packages/shared");
  const req = createRequire(path.join(sharedDir, "package.json"));
  const esbuild = req("esbuild");
  const result = await esbuild.build({
    stdin: {
      contents: `
        export * as remote from './src/e2ee-remote-pairing.ts';
        export * as sig from './src/e2ee-device-signature.ts';
        export * as effectMod from 'effect';
      `,
      resolveDir: sharedDir,
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node22",
  });
  const code = result.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return import(dataUrl);
}

const P384_N =
  0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n;
const HALF_N = (P384_N - 1n) / 2n;

async function makeSyntheticDeviceSigner(seedByte, toHex, fromHex) {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-384" },
    false,
    ["sign", "verify"],
  );
  const signingPublicKey = new Uint8Array(
    await crypto.subtle.exportKey("raw", pair.publicKey),
  );
  return {
    deviceId: new Uint8Array(32).fill(seedByte),
    keyBundle: { signingPublicKey },
    Effect: null,
    async signRaw(domain, encoding, Effect) {
      const data = new Uint8Array(domain.length + encoding.length);
      data.set(domain);
      data.set(encoding, domain.length);
      const sig = new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-384" },
          pair.privateKey,
          data,
        ),
      );
      const s = BigInt("0x" + toHex(sig.subarray(48)));
      const low = s > HALF_N ? P384_N - s : s;
      sig.set(fromHex(low.toString(16).padStart(96, "0")), 48);
      return sig;
    },
  };
}

function b64urlJson(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

async function verifyAgainstTs(vector, mods) {
  const { remote, sig, effectMod } = mods;
  const run = (eff) => effectMod.Effect.runPromise(eff);

  const cmdWithSecret = await run(
    remote.verifyRemoteMachineCommandV2(
      JSON.parse(
        Buffer.from(vector.encodedCommandWithSecret, "base64url").toString(
          "utf8",
        ),
      ),
    ),
  );
  if (!cmdWithSecret || cmdWithSecret.claimSecret !== vector.claimSecret) {
    throw new Error("TS verifyRemoteMachineCommandV2 failed for valid command+secret");
  }

  const cmdWithoutSecret = await run(
    remote.verifyRemoteMachineCommandV2(
      JSON.parse(
        Buffer.from(vector.encodedCommandWithoutSecret, "base64url").toString(
          "utf8",
        ),
      ),
    ),
  );
  if (!cmdWithoutSecret || cmdWithoutSecret.claimSecret !== undefined) {
    throw new Error("TS verifyRemoteMachineCommandV2 failed for valid command without secret");
  }

  for (const neg of vector.invalidCommandCases) {
    const parsed = JSON.parse(
      Buffer.from(neg.encodedPayload, "base64url").toString("utf8"),
    );
    const out = await run(remote.verifyRemoteMachineCommandV2(parsed));
    if (out !== null) {
      throw new Error(`TS accepted invalid command case ${neg.name}`);
    }
  }

  const summary = await remote.remoteMachineSummaryV2(vector.offer, vector.material);
  if (summary !== vector.summary) {
    throw new Error("TS summary mismatch");
  }

  const macOk = await remote.verifyRemoteMachineClaimMacV1({
    claimSecret: vector.claimSecret,
    pairingSessionId: vector.offer.pairingSessionId,
    genesisHash: vector.offer.genesisHash,
    material: vector.material,
    claimMac: vector.claimMac,
  });
  if (!macOk) {
    throw new Error("TS verifyRemoteMachineClaimMacV1 failed");
  }

  for (const sCase of vector.validStatusCases) {
    if (!remote.RemoteMachineStatusV2Schema.safeParse(sCase.status).success) {
      throw new Error(`TS rejected valid status case ${sCase.name}`);
    }
  }
  for (const sCase of vector.invalidStatusCases) {
    if (remote.RemoteMachineStatusV2Schema.safeParse(sCase.status).success) {
      throw new Error(`TS accepted invalid status case ${sCase.name}`);
    }
  }

  const bootPk = sig.fromHex(vector.machineSigningPublicKey);
  if (
    !(await run(remote.verifyMachineBootstrapV2(vector.bootstrapWithIngress, bootPk))) ||
    !(await run(remote.verifyMachineBootstrapV2(vector.bootstrapWithoutIngress, bootPk)))
  ) {
    throw new Error("TS verifyMachineBootstrapV2 failed");
  }
}

async function generateVector(repoRoot, mods) {
  const { remote, sig, effectMod } = mods;
  const run = (eff) => effectMod.Effect.runPromise(eff);

  const machineVector = JSON.parse(
    fs.readFileSync(
      path.join(repoRoot, "packages/e2ee-core/test/machine-pairing-v2-vector.json"),
      "utf8",
    ),
  );

  const approverRaw = await makeSyntheticDeviceSigner(0x7a, sig.toHex, sig.fromHex);
  const approver = {
    deviceId: approverRaw.deviceId,
    keyBundle: approverRaw.keyBundle,
    signDevice: (domain, encoding) =>
      effectMod.Effect.promise(() =>
        approverRaw.signRaw(domain, encoding, effectMod.Effect),
      ),
  };

  const machineRaw = await makeSyntheticDeviceSigner(0x99, sig.toHex, sig.fromHex);
  const machine = {
    deviceId: machineRaw.deviceId,
    keyBundle: machineRaw.keyBundle,
    signDevice: (domain, encoding) =>
      effectMod.Effect.promise(() =>
        machineRaw.signRaw(domain, encoding, effectMod.Effect),
      ),
  };

  const offer = await run(
    remote.signRemoteMachineOfferV2(
      {
        version: 2,
        accountId: "acct_01TSVECT",
        workspaceId: "ws_01TSVECT",
        genesisHash: "aa".repeat(32),
        membershipId: "bb".repeat(16),
        checkpointPosition: 258,
        checkpointHash: "dd".repeat(32),
        pairingSessionId: "ee".repeat(16),
        deploymentUrl: "https://api.lody.test",
        ingressUrl: "https://streams.lody.test",
        expiresAt: 1900000000000,
        token: "12".repeat(32),
      },
      approver,
    ),
  );

  const claimSecret = "cd".repeat(32);
  const encodedCommandWithSecret = remote.encodeRemoteMachineCommandPayload(offer, claimSecret);
  const encodedCommandWithoutSecret = remote.encodeRemoteMachineCommandPayload(offer);

  const material = {
    ok: true,
    version: 2,
    type: "prepare",
    machineId: "machine/ts-\u00e9",
    pairingSessionId: offer.pairingSessionId,
    deviceId: "99".repeat(32),
    possessionEvidenceHex: machineVector.machineSummary.possessionEvidenceHex,
    credentialHash: "77".repeat(32),
    bindingSignature: "88".repeat(96),
    protection: "os-keystore",
  };

  const claimMac = await remote.remoteMachineClaimMacV1({
    claimSecret,
    pairingSessionId: offer.pairingSessionId,
    genesisHash: offer.genesisHash,
    material,
  });

  const summary = await remote.remoteMachineSummaryV2(offer, material);

  const validStatusCases = [
    {
      name: "claimed-with-material-mac-and-location",
      status: remote.RemoteMachineStatusV2Schema.parse({
        pairingSessionId: offer.pairingSessionId,
        status: "claimed",
        expiresAt: 1900000000000,
        material,
        location: { country: "SG", city: null },
        claimMac,
      }),
    },
    {
      name: "pending-null-material-null-location-null-mac",
      status: remote.RemoteMachineStatusV2Schema.parse({
        pairingSessionId: offer.pairingSessionId,
        status: "pending",
        expiresAt: 1900000000000,
        material: null,
        location: null,
        claimMac: null,
      }),
    },
    {
      name: "conflict-no-admission-reserved-omitted-claim-mac",
      status: remote.RemoteMachineStatusV2Schema.parse({
        pairingSessionId: offer.pairingSessionId,
        status: "conflict",
        expiresAt: 1900000000000,
        material: null,
        noAdmissionReserved: true,
        location: null,
      }),
    },
  ];

  const invalidStatusCases = [
    {
      name: "missing-material-key",
      status: {
        pairingSessionId: offer.pairingSessionId,
        status: "pending",
        expiresAt: 1900000000000,
        location: null,
      },
    },
    {
      name: "missing-location-key",
      status: {
        pairingSessionId: offer.pairingSessionId,
        status: "pending",
        expiresAt: 1900000000000,
        material: null,
      },
    },
    {
      name: "location-missing-city-key",
      status: {
        pairingSessionId: offer.pairingSessionId,
        status: "claimed",
        expiresAt: 1900000000000,
        material: null,
        location: { country: "SG" },
      },
    },
    {
      name: "no-admission-reserved-null",
      status: {
        pairingSessionId: offer.pairingSessionId,
        status: "conflict",
        expiresAt: 1900000000000,
        material: null,
        noAdmissionReserved: null,
        location: null,
      },
    },
    {
      name: "unknown-extra-field",
      status: {
        pairingSessionId: offer.pairingSessionId,
        status: "pending",
        expiresAt: 1900000000000,
        material: null,
        location: null,
        extra: true,
      },
    },
  ];

  const invalidCommandCases = [
    {
      name: "claim-secret-null",
      encodedPayload: b64urlJson({ ...offer, claimSecret: null }),
    },
    {
      name: "claim-secret-bad-hex",
      encodedPayload: b64urlJson({ ...offer, claimSecret: "not-hex" }),
    },
    {
      name: "legacy-version-1",
      encodedPayload: b64urlJson({ ...offer, version: 1 }),
    },
    {
      name: "non-https-deployment-url",
      encodedPayload: b64urlJson({
        ...offer,
        deploymentUrl: "http://api.lody.test",
      }),
    },
    {
      name: "unknown-command-field",
      encodedPayload: b64urlJson({ ...offer, unexpected: 1 }),
    },
  ];

  const bootstrapWithIngress = await run(
    remote.signMachineBootstrapV2(
      {
        accountId: "acct_01TSVECT",
        workspaceId: "ws_01TSVECT",
        genesisHash: offer.genesisHash,
        machineId: "machine/ts-\u00e9",
        deploymentUrl: "https://api.lody.test",
        ingressUrl: "https://streams.lody.test",
      },
      machine,
    ),
  );
  const bootstrapWithoutIngress = await run(
    remote.signMachineBootstrapV2(
      {
        accountId: "acct_01TSVECT",
        workspaceId: "ws_01TSVECT",
        genesisHash: offer.genesisHash,
        machineId: "machine/ts-\u00e9",
        deploymentUrl: "https://api.lody.test",
      },
      machine,
    ),
  );

  const vector = {
    source:
      "Synthetic offline parity vector generated from packages/shared/src/e2ee-remote-pairing.ts @ 3878436b569d637749037c9a0eaf06d582f6c6ea",
    offer,
    claimSecret,
    encodedCommandWithSecret,
    encodedCommandWithoutSecret,
    material,
    claimMac,
    summary,
    validStatusCases,
    invalidStatusCases,
    invalidCommandCases,
    machineSigningPublicKey: sig.toHex(machine.keyBundle.signingPublicKey),
    bootstrapWithIngress,
    bootstrapWithoutIngress,
  };

  await verifyAgainstTs(vector, mods);
  return vector;
}

const { repoRoot, checkOnly } = parseArgs(process.argv);
const mods = await loadTsModules(repoRoot);
if (checkOnly) {
  const existing = JSON.parse(fs.readFileSync(VECTOR_PATH, "utf8"));
  await verifyAgainstTs(existing, mods);
  console.log("OK: remote-pairing-v2-ts-vector.json verified against TS module");
} else {
  const vector = await generateVector(repoRoot, mods);
  fs.writeFileSync(VECTOR_PATH, JSON.stringify(vector, null, 2) + "\n", "utf8");
  console.log(`WROTE ${VECTOR_PATH}`);
}
