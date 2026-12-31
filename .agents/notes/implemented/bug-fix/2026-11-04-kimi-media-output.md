# Kimi media output in ACP history

Status: implemented
Translation: current
PR: [LodyAI/Lody#2307](https://github.com/LodyAI/Lody/pull/2307)

[中文](2026-11-04-kimi-media-output.zh.md)

## Abstract

Kimi can produce a media tool result as one JSON text block containing a base64 image,
which Lody would display as a long string. The Kimi adapter sends recognized image
data as ACP image blocks, keeping accompanying text in order. Lody filters tool images
from persisted history, so this removes the encoded text without adding an image
preview. The pinned managed runtime is built from the adapter source that contains the
conversion. A real authenticated Kimi request has not been verified.

## Boundary and trade-off

[Kimi PR #20](https://github.com/LodyAI/acp-extension-kimi/pull/20) fixes the source
conversion (`packages/acp-extension-kimi/packages/acp-server/src/convert.ts`). It keeps
the original output for non-media or unrecognized arrays and still sends `rawOutput`. Lody's existing [tool-image history policy](2026-10-11-drop-tool-images-from-history.md)
originally removed structured images; it now shows each one as a saved session image
or a "not saved" marker, never as encoded text. A generic
base64 heuristic in Lody could discard legitimate text and is not required for this
known provider format. Existing stored results are not rewritten.

## Delivery and evidence

The adapter tests exercise mixed text and image results, multiple images, errors,
and unchanged fallback results. A synthetic notification produced by the adapter
was applied to Lody history, preserving text and omitting image data. The Lody test
also checks the writer boundary with the adapter's content and raw output shape.
No authenticated Kimi request has been verified.

The source gitlink alone does not update the managed runtime. Installed clients get the
runtime pinned in `apps/cli/src/agent/kimi-runtime-manifest.json`, whose `sourceCommit`
must be built, published and checksum-verified before the manifest changes. The current
pin contains this conversion.
