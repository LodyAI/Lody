# Shared mobile video file preview

Status: implemented
Translation: current
PR: https://github.com/LodyAI/Lody/pull/1363

[中文](2026-10-09-mobile-video-preview.zh.md)

## Abstract

Lody recognized WebM as a video in file cards but its mobile file viewer displayed
the unsupported-binary notice. Session viewers and the mobile project file browser
now use a shared native video element for browser-decodable video containers.
The player accepts existing authorized bytes or resource URLs, stops when hidden,
and preserves file actions after decoding failures. The session provider supports
[paid download ranges](../bug-fix/2026-10-26-paid-file-download.md) for larger videos.

## Decision and responsibilities

- `SessionFileBinaryPreview` routes WebM, MP4/M4V, MOV and OGV to the static
  `SessionFileMediaPreview`. The mobile project browser uses that same player.
- `video-file-preview.ts` maps extensions to MIME types for generated blobs.
  A candidate extension is not a codec guarantee; actual media errors show the
  localized notice and the caller's existing file actions.
- Provider snapshots retain authorization and transfer ownership. The player never
  resolves a machine path, starts an agent, or fetches a new cloud endpoint.
- The shared video player supplies seeking and playback controls. Audio uses
  native controls. Both mount only for an active preview and never autoplay.
  `useMediaSource` pauses playback in the background and releases the decoder
  when the player unmounts. Only the preview revokes blob URLs it created.

The [local-file contract](../../../../specs/local-file-link-actions.md) and
[native sharing decision](2026-09-14-native-file-sharing.md) govern file actions.
The viewer does not transcode media.

## Verification

`session-file-binary-preview.test.tsx` covers source replacement, cleanup and
file actions on failure. `session-video-preview-acceptance.spec.ts` exercises
browser playback and seeking with synthetic WebM and WAV files. Its fixtures
supply authorized bytes directly. These tests do not exercise a deployed gateway
or native iOS and Android players.
