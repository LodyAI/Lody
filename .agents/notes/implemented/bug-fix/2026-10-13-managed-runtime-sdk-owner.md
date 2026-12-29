# Validate managed runtime pins against their adapter SDK

Status: implemented
Translation: current

[中文](2026-10-13-managed-runtime-sdk-owner.zh.md)

## Abstract

The CLI validates the managed Claude runtime pin against the SDK metadata of the Claude adapter that launches it. It previously checked its own development SDK, so a refreshed, correct pin could fail the version guard after adapter dependency changes. Strict version and artifact integrity checks remain. A Windows desktop download has not been verified.

## Decision and evidence

The Claude adapter owns the SDK used by built-in launch. Its package and manifest JSON therefore own the expected SDK and Claude Code versions. The CLI development SDK can resolve a different version and must not determine the adapter runtime pin. Removing the guard would hide a real incompatible archive, so the guard stays and reads the adapter's metadata (`apps/cli/src/agent/managed-agent-runtime.ts`).

Runtime manifests change only after artifact hash and size verification. The lockfile follows the checked-in adapter manifests, under the normal dependency release-age policy.

This is distinct from [login download cancellation](2026-09-21-acp-auth-runtime-download.md): it covers pin ownership, not login progress or cancellation.

## Verification

The managed runtime tests in `apps/cli/src/agent` import the same adapter metadata and check it against the pins. Native execution on each platform and Windows desktop onboarding remain unverified.
