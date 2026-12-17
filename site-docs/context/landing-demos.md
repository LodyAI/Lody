# Homepage screenshots, illustrations and scrolling

The static HTML shows the top of the App in the first viewport. The localized
download link and the Web App link in the footer work before hydration. The hero
screenshots stay level while scrolling or moving the pointer and never request
a motion sensor. The remote install command lives at `#connect`.
Show the featured agents in settings order and the ACP runtime guide together in
the subscription section below the workspace screenshot.

## Refreshing homepage link previews

After changing the headline, artwork, or screenshots, capture the eight Open Graph
and X cards from a fresh static build. Use a machine with the CJK fonts installed.

```sh
pnpm --filter @lody/site-docs build
BROWSER_CHANNEL=chrome pnpm --filter @lody/site-docs exec node scripts/capture-landing-cards.mjs
```

Review and commit the 1200 × 630 JPEGs under `public/landing/og-*.jpg`.
Rebuild before testing the links locally. Visitors do not download these cards.

## Refreshing the product screenshots

[Site / Workspace](../../packages/components/src/stories/SiteWorkspace.stories.tsx)
uses the product sidebar and session components with fictional data. Conversation
shows a lost draft, an autosave fix and a review. Keep the right panel closed.
Mix local and GitHub projects and show several pull request states. Leave out
loading indicators in still images. The [Today story](../../packages/components/src/stories/TodayConversations.stories.tsx)
links the same conversation from a daily note.

Both themes use the same [sample avatars](../../packages/components/src/stories/site-workspace/).
Use the dog for the writer and the cat for the reviewer in Storybook and
the native iPhone session. Sunday Studio uses the sunrise logo.
For release-specific captures, apply the stories to that release.
Use the [native iOS session](../../apps/mobile/ios) for both phone layouts.
The site never imports a product runtime.

Use an existing local Storybook or start one with
`pnpm --filter @lody/components storybook`. Run these from the workspace root
with Chromium for Playwright and `cwebp` installed.

```sh
pnpm --filter @lody/site-docs exec node scripts/capture-landing.mjs http://127.0.0.1:6006
pnpm --filter @lody/site-docs exec node scripts/capture-landing.mjs http://127.0.0.1:6006 --notes
```

The first command refreshes the dark Storybook images. Repeat with `--light`
to capture light mode. Use the second command to refresh only the note.
Both capture scripts accept `BROWSER_CHANNEL=chrome` for local Chrome. The script fixes the clock and blocks
off-origin requests. A narrow touch profile captures the two web review
details. The native iPhone images come from a separate step.

For each locale, capture a full iPhone 17 Pro simulator screen at 1206 × 2622
pixels with an offline LodyKit session. Set the member names and avatar URLs
before loading the entries. Give each user message the corresponding member ID.
Use the same two people, Office Mac and `feat/caustics` branch as on desktop.

- `handset-<locale>.png` shows the writer asking about the light and the reviewer
  asking about battery life. Include the agent replies and the native composer.
- `phone-<locale>.png` uses a shorter reply inviting the user to adjust the
  speed. Leave x=16–386 and y=297–513 clear in screen points so the live
  controls fit between the reply and its action icons.

Wait for both avatars and the branch to load. Repeat in light mode with `-light` before `.png`.
Use `en`, `zh` and `zh-hant` for all twelve PNGs. Other site languages use
the English images. Run the native capture step on macOS with `sips`,
`avifenc` (libavif 1.x) and `cwebp`. Browsers pick the 688 or 804 pixel AVIF
according to screen width and pixel density, with the 804 pixel WebP as fallback.

```sh
pnpm --filter @lody/site-docs exec node scripts/capture-landing.mjs --ios /path/to/native-pngs
pnpm --filter @lody/site-docs exec node scripts/capture-landing.mjs --ios /path/to/native-pngs --light
```

| Files in `public/landing/` | Source                               | Reference dimensions          |
| -------------------------- | ------------------------------------ | ----------------------------- |
| `workspace-*`              | Desktop conversation                 | 1260 × 844 at 1× and 2×       |
| `og-*.jpg`                 | Localized homepage link preview      | 1200 × 630                    |
| `phone-*`                  | Native iOS conversation              | 688 or 804 pixels wide        |
| `handset-*`                | Native iOS conversation and composer | 402 × 874 at 1×               |
| `review-*` and `reply-*`   | File list and teammate reply         | 370 × 164 and 352 × 116 at 2× |
| `today-*`                  | Today / With conversations / Landing | 466 × 250 at 2×               |

Check all languages and crops before publishing. At 620 CSS pixels and
narrower only the phone appears. The foreground handset starts at 1024px.
The macOS window controls and outer frames are CSS decoration. Preserve the
aspect ratios and the desktop image's `sizes` when refreshing captures.

Compare the frosted navigation over the dark hero and the machine menu in both themes.

## More ways to work

Run `pnpm --filter @lody/site-docs exec node scripts/capture-workflow.mjs http://127.0.0.1:6006`
against the product Storybook. Append one or more feature keys such as
`mobile schedule` to refresh just those scenes. The script captures individual
product panels with fictional data in English, Simplified Chinese and Traditional
Chinese. Other site locales use the English images.
The workflow script captures both themes by default. Append `--light` to
refresh only light mode. The [feature stories](../../packages/components/src/stories/SiteFeaturePreviews.stories.tsx)
show Automation, the simulator and GenUI within full desktop conversations.
Keep the question, response and composer visible in each capture.
Use the Repositories story for the four sibling repos in Acme. The Mixed
story includes an indented submodule and a local folder.
The simulator viewer displays the matching native `handset-*.webp` fixture
in place of its test clock. The capture script adds the iPhone frame.
Refresh the mobile scene whenever the native screenshots change. The Today
card uses the separate `capture-landing.mjs --notes` capture above.

The iPad split view and live notifications are synthetic illustrations. Refresh them
with `BROWSER_CHANNEL=chrome pnpm --filter @lody/site-docs exec node --experimental-strip-types scripts/capture-mobile-features.mjs`
on macOS with cwebp. Check the iPad on its own in both themes. Keep the 320 pt chat list,
selected row, bottom toolbar and conversation visible together.
Keep iOS and Android activity statuses visible in the same preview.

The native iOS captures in `continuation-*.webp` show the follow-up to the
Windows launch regression. Keep the same example timings as the parent session
report. Capture the phone at 402 × 874 points, then resize to 680 pixels wide.

Review the list at `#workflow` and open each preview at full size. On phones
check that nearby rows load only the current theme's stills ahead of a tap,
videos load on expansion and tapping an open row closes it. Record the
GenUI and StatsSettings LongRange stories with the same crops as the stills
in each capture language and theme. In GenUI, double daily requests from 20k
to 40k, then enable caching. The monthly estimate should change from $600 to
$1,200 and back to $600. For usage, start on All, switch to 30 days, then
return to All. Keep total tokens and estimated USD cost visible together.
Capture pointer movement at 60 fps at the same 2× resolution as the posters.
Repeat frames only during intentional pauses. Export silent, fast-start H.264
MP4s beside the WebP posters. Check that each preview uses the zoom-in cursor
and opens from anywhere on its surface. Verify that the selected
demo plays inline only while visible and stops when the dialog opens.
With reduced motion or data saving on, keep the poster until the visitor
opens the player. Check panel crops and example text, especially translated catalog
rows and scheduled tasks. Test arrow keys and Escape in the dialog and
feature selection with JavaScript disabled.

## Machine selection, agent dispatch and light

Use the capture command above with `machines` to render
`packages/components/src/stories/SiteWorkflows.stories.tsx` in both themes.
The machine picker comes from `DesktopMachineMenu`. CPU and memory show usage,
while disk shows free space. The capture script removes the menu background
and shadow so the product controls can sit directly on the glass. Check that
the selected theme loads only its own lazy WebP capture.

The cross-platform example at `#dispatch` follows the hierarchy in the
`SessionRelationsChip` Storybook stories. The parent starts one sub-conversation
per machine. They finish separately and fold back into a report in the parent
chat. The app launch times are fictional. Only the Windows run slows down,
from 1.2 to 4.8 seconds. Keep the summary in each locale consistent with it.

`landing.tsx` renders the complete report in HTML. `landing-dispatch.ts`
positions that text and the WebGL surfaces in `landing-dispatch-glass.ts`
with the same camera. Check the opening, the expanded layers, the report
and the skip and replay controls on both themes, including at 320px. The animation loads on
entering the viewport and pauses out of view. Verify the HTML report with
JavaScript disabled, reduced motion, data saving and WebGL context loss.

The three workflow diagrams in `landing.tsx` use inline HTML, SVG and CSS.
The branch names, role handles and CI commands are synthetic identifiers.
Keep their meaning in the localized heading and description below each diagram.

The desktop hero uses `current.avif` with a WebP fallback. Both
are the 1920 × 880 frame of `components/landing-light.ts` at time zero, before
applying the CSS grain. Match the underwater blue and teal light across the
shader, CSS fallback and window rim. Render a new frame when changing the shader. The
hero light starts after load and idle. The poster stays behind it
and survives a failed module load or lost rendering context. On narrow screens,
the hero shares `ripples.webp` with the in-chat preview. The closing section
uses only soft light from below the page edge.

## Reviewing a production build

1. Run `pnpm --filter @lody/site-docs build` followed by
   `pnpm --filter @lody/site-docs test:static`. The navigation checks cover
   desktop and phone screenshots in English and Chinese without JavaScript.
2. Check `/`, `/zh/` and `/zh-hant/` at 1440 × 900, 1280 × 720 and 390 × 844 on
   `pnpm --filter @lody/site-docs preview:static`. Test dark and light themes.
   Confirm the phone never requests desktop artwork or the foreground handset.
3. Check that the saved theme loads only its own hero and machine picker.
   Toggle the theme and compare the gallery thumbnails, direct links and dialog.
   Move a mouse across both glass panels. The nearest edge lifts, then returns
   to rest on exit. Check touch scrolling, reduced motion and the static view
   without JavaScript. None should tilt or prompt for sensor access.
4. Confirm the hero offers one download action and the Web App, X and Discord
   links are in the footer. Copy the command from `#connect` and compare it
   with the CLI installer. Check the agent collaboration and encryption links. Open the Today card in the feature list.
