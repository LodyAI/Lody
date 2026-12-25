# Conversation context copy and fork as text

Status: draft
Translation: current

[中文](conversation-context-copy-and-text-attachments.zh.md)

## Scenario

A user wants to continue a conversation with a different Agent, model, machine,
or workspace, including when the source ACP provider cannot fork. Copying a
readable history prefix provides a manual handoff without transferring provider
session state or project files.

## Copy boundary

Every user and assistant message exposes a fork menu with Copy context as Markdown.
Native fork destinations retain their capability and completion restrictions;
copying is independent of those restrictions. Copy includes the selected message
and all preceding history, never subsequent messages. The session menu copies all
history. A missing selected message fails visibly rather than expanding the range.
A generating response is copied as a point-in-time partial response and marked so.

User and assistant prose, code-comment bodies and replies, and visual-annotation
bodies remain complete. References retain their code location or visual target;
standalone user images carry an explicit notice that image bytes are not copied. Existing Markdown export budgets may
reduce tool details, with an explicit notice. Attachment names and image counts
are included with a notice that their bytes are not copied. No file migration,
provider state transfer, or automatic target-session creation is implied.

## Fork as text

The same menu offers Fork conversation as text above Copy context as Markdown, on
every message that can be copied, whether or not the Agent can fork natively. It
opens the new-conversation page with that history attached to the draft and the
source project selected. The attachment names the source conversation, shows its
estimated tokens, and says it forks that conversation; it can be opened and read.
Project, machine, Agent, model, message and other attachments stay the user's to
change. A draft holds one fork: another replaces it, and removing it leaves the
fork state while keeping everything else. A fork can be sent without a message.

The history is a snapshot taken at the click, so later messages in the source, or
its deletion, change nothing. Message text is never cut to fit; when it alone
exceeds the export budget, the attachment warns before sending. Forking a
conversation that was itself forked as text includes the earlier history, or says
that it could not be read. The fork attaches only to a new conversation, never to
an existing one, and carries no provider state and no file changes.

The new conversation names its source above the first message and links to it. The
source's messages are not replayed as rows, so nobody mistakes them for work of the
new Agent; the attached history remains readable. The Agent receives the history as
text ahead of the user's message, with a statement of what it is and no added
instructions. A history too large for a prompt is given as a file link. When a
machine later rebuilds context without a resumable provider session, the bounded
replay names the file holding that history.

The attached history is conversation content: anyone who may read the new
conversation may read it, and it follows the workspace's attachment storage,
encryption and retention. What the transcript says about the source is display
data; execution and authorization never depend on it.

## Interaction

Desktop user-message fork buttons follow the neighboring copy/pin controls: reveal
on message hover or keyboard focus, and stay visible while their menu is open.
Touch layouts retain visible actions. A streaming assistant reply exposes context
copy as a direct Copy action; it must not show a Fork affordance or Fork loading
state until the reply is finished. Finished assistant fork buttons leave space
before the timestamp. Sender names inherit the timestamp color.

Pasting and submission retain their existing behavior for ordinary and folded
text. A paste at or above 50,000 characters after line-ending normalization and trimming is automatically captured as a non-editable
`text/plain` attachment named `pasted-text.txt`, using the existing attachment
draft and send path. Editable text attachments and send-time upload feedback are
excluded.

## Acceptance

- Copy includes the selected message and excludes later history.
- Unsupported native-fork providers and streaming replies can still copy context.
- Streaming copies carry an incomplete-response marker.
- Native fork destinations retain their existing capability/completion gates.
- Assistant Fork affordances and their loading state appear only on finished replies.
- Fork as text stands above copy, includes the selected message and excludes later history.
- Replacing or removing the fork keeps the typed message and other attachments.
- Any Agent on the new conversation receives the forked history as text before the message.
- A machine that predates the feature still gives the Agent a readable Markdown file.

Design rationale: [fork as text attachment](../.agents/notes/implemented/feature/2026-12-22-fork-as-text-attachment.md).
