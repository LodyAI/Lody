# Since you came

A sheet of paper that opens over the workspace. It tells one person's time there as a
single scroll shot, and ends in a watercolor painted from their days.
It covers the time since their first session, not a calendar year, so it also has to
be warm for someone who arrived a week ago.

## How it opens

- `annualReviewOpenAtom` opens it from the sidebar, the command and the invitation.
  It never opens by itself.
- Whatever was on screen stays mounted behind it, and closing returns there. It has no
  page of its own: `/$workspaceName/annual-review` leads to the landing and opens it.
- On a phone the sheet covers the whole screen.
- Its sidebar button is the painted jellyfish, not a line icon, and takes one swimming
  stroke when pointed at. `jellyfish-small.webp` is cropped from `jellyfish-blue.webp`.

## What the numbers mean

- A day turns over at 5am. Days, the peak day and the daily routine count only the
  sessions the person opened; totals, companions and machines count every session.
- Everything is computed on the device from session metadata. Quotes are read from
  local history after the story is built, and the page starts without them after a
  short wait.
- The story is frozen for the visit. A session that moves while the page is open
  must not restart the film.
- Copy never claims more than the data supports. Each scene has wording for few
  days, no quotes, no pull requests or an hour nobody ever came.

## The painting

`paint/composition.ts` places each day by its own index and its own data. The first
60 days are one stroke each, then a stroke a week. Tomorrow adds a stroke and leaves
the others where they are, except that coral moves when a new day becomes the peak.
The random rolls are taken in a fixed order: moving one repaints everyone's past.
Without WebGL2 the same places and colors are laid with
plain canvas layers (`paint/plain-wash.ts`).

## Privacy

One switch hides quotes, session titles, project names, machine names and line counts
in the page, the copied text and the postcard. The painting and wallpapers hold no
words. The note to next year stays in this device's local storage.

## The look

- Motion belongs to things in the picture. Scrolling moves the camera; there are no
  filler panels, and reduced motion shows the finished stills.
- The jellyfish is present in every scene, in the water, the tea or the paper.
- Coral is kept for the peak day. The Lody name appears once in the opening line and
  once as a small signature at the end.
- No charts, tables, progress bars, star shapes, serif type or accent bars.
