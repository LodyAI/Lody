# Mobile HTML files and chat attachment previews

Status: implemented
Translation: current
PR: [#1525](https://github.com/LodyAI/Lody/pull/1525)

[中文](2026-10-13-mobile-html-preview.zh.md)

## Abstract

Mobile HTML files previously opened as source, and WebKit could not offer the
existing script-enabled preview because it lacks credentialless iframes. Mobile
session viewers and the project file browser now open complete HTML in preview
with an eye button to switch to the original source. On WebKit the initial
preview renders inline HTML/CSS and embedded media in an empty sandbox.
Desktop chat attachments run embedded scripts automatically in an isolated
frame, so script-built interfaces render when the attachment has no live path.

## Decision and responsibilities

The session file viewer keeps its managed preview when credentialless frames
are supported. Both mobile and desktop session file tabs now default to preview
(desktop originally defaulted to source when this note landed). `ReadOnlyHtmlPreview` owns the compatibility iframe, and
`buildReadOnlyHtmlPreviewDocument` owns its document policy. The standalone
mobile project browser starts read-only. On supported engines the user can
choose **Run scripts** for the current document without session annotation.

The readonly document removes scripts, nested documents, templates, refresh tags,
navigation attributes and SVG mutations. CSP blocks scripts and network resources;
the empty iframe sandbox independently denies scripts, forms, same-origin access,
and popup/top navigation. Merely dropping the credentialless check from the
executable path was rejected: an opaque origin alone does not isolate credentials
on arbitrary self-navigation. The existing executable path and its limits remain
as documented in [Browser behavior](../../../docs/sessions-browser.md).

Local project reads previously discarded the transport's text truncation flag.
The provider and viewer conversion now preserve it, so truncated HTML remains
source-only. No transfer limits, file authorization, transport, or native shell
capabilities change. These are plain React/document transformations; no Effect
lifecycle migration is needed.

## Attachment-dialog correction (2026-10-14)

PR #1525 did not cover `SessionFilePreviewDialog`, the fallback used when a chat
attachment cannot open a live file or an existing/reported Browser target. That
panel only rendered Markdown, so even after merging, mobile HTML attachments could
still show source with no eye button. The original two browser scenarios did not
exercise this third entry point.

Web and mobile attachment panels default complete HTML to the same readonly
preview and place the eye toggle beside Copy. Copy returns the original text.
Truncated HTML stays source-only. Fetching, authorization and richer attachment
routing are unchanged.

## Mobile attachment sheet (2026-10-14)

Following the attachment-dialog correction, the requested mobile presentation is
now a near-full-height bottom Sheet for all files sharing this preview entry
(HTML, Markdown and plain text). It uses the existing `@lody/ui` Drawer, selected
by `useIsMobile`. Desktop Sessions use a side-panel tab, with a centered Dialog
for hosts without a side panel. The mobile panel occupies
approximately 94dvh while respecting safe areas. Its header stays above a
scrolling body, and HTML fills the remaining height. Drawer-specific Title and
Close primitives preserve labeling and dismissal in the correct modal context.
The existing image gallery and live session/project viewers are separate surfaces.
Browser acceptance covers mobile HTML/source switching, Markdown/text sheet
geometry and dismissal, plus the unchanged desktop dialog.

The [attachment scenarios](../../../../packages/components/tests/e2e/session-file-preview-acceptance.spec.ts)
exercise the real panel, raw clipboard content, sheet bounds, dismissal and
truncation. The [viewer scenarios](../../../../packages/components/tests/e2e/code-collab-stories-smoke.spec.ts)
cover mobile script opt-in. Browser tests do not cover native-device behavior.

## Desktop single-file previews

An inline script that builds a page cannot run in the read-only fallback.
Simply switching to the existing executable `srcdoc` also left that page blank
in Electron because it inherited the renderer's script policy. The fixed
`lody-html-preview://static/index.html` shell gives the preview its own policy
without relaxing the app's CSP or granting access to a local file tree.
The frame supplies a one-use port so the parent can deliver the document to
that frame without sending the HTML to a wildcard window origin.

Chromium suppresses even local submit events in a sandbox without `allow-forms`.
The desktop frame permits those events and lets the page cancel them before
handling navigation. CSP still forbids form destinations. The
[attachment test](../../../../packages/components/tests/session-file-card.test.tsx)
covers script-built content, local submission and frame disposal. The
[protocol test](../../../../apps/electron/src/main/services/local-html-preview.test.mjs)
covers response policy and separation from local files.
