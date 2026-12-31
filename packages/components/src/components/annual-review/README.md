# Since you came

A sheet of paper that opens over the workspace. It tells one person's time there as a
single scroll shot, and ends in a watercolor painted from their days.
It covers the time since their first session, not a calendar year, so it also has to
be warm for someone who arrived today.

## How it opens

- `annualReviewOpenAtom` opens it from the invitation, the command and the sidebar's help
  menu. The sidebar has no button of its own for it.
- It is there in December and January only (`isAnnualReviewSeason`): every way in, its
  address included, is gone for the rest of the year. Dismissing the invitation leaves the
  others.
  The arrival invitation waits only for one session to look back on. It never opens by itself.
- Whatever was on screen stays mounted behind it, and closing returns there. It has no
  page of its own: `/$workspaceName/annual-review` leads to the landing and opens it there in season.
- On a phone the sheet covers the whole screen.
- It opens as a dive (`opening/`). Water darkens the workspace from the place that was
  pressed, the jellyfish swims down to where the film has it, and light spreads around it
  until the first scene is there. Closing draws the light back to the same place. Openers
  pass the pressed element to `openAnnualReviewAtom`; without one it starts in the middle.
- The water is only drawn over the page. Focus, Escape and the workspace never wait for
  it. With reduced motion or without WebGL2 the sheet opens like any large dialog.
- The sheet, the dark behind it and the water move by the same drawn frames, never by timers
  of their own. A device that stalls sees the next step late; it must never see the white
  workspace through a gap. One that is slow throughout is hurried along, and a lost context
  fades out. Neither is cut.
- Opening again while it closes turns it round from where it is.
- A procedural ambient pad (`use-annual-review-audio.ts`, ported from the Wrapped 2026 prototype)
  fades in automatically when the sheet opens, waits for the first gesture when autoplay is
  suspended, can be muted beside the close button, and fades out when it closes.
- Little may happen at the press. The water is prepared when the pointer or focus reaches the
  invitation (`opening/water.ts`). The story is put together once the page is under water, and
  what the first scene does not show waits until the dive is over or the reader scrolls
  (`prepareRest`). The ending is laid out when it comes near.
- The first scene says to scroll down, and stops saying it after the first scroll. Pressing
  it goes to the calendar.

## The first scene

The water the reader dived through is the first day's stroke, so close that it runs off
the page (`flood` in `film/film.ts`). Scrolling pulls back until all of it is one dab, the
first on the calendar. The extra washes and drops around it are the same paint and leave
as the camera does; only the first stroke itself lands on the calendar. The words keep
the left of the page, and the water begins where they end.

## Whose days they are

Someone who is shown a picture has to see whose it is without being told.

- The workspace is named at both ends: in the first scene's last line and over the title of the
  ending. In between nothing repeats it; a name kept in a corner over every scene was taken out.
- The card has the workspace's icon and name where a pass has them, under them the person's name
  and day, and the year across from it under Lody. An account that was never named gets none.
  There are no dates: two of them beside a name do not fit on that line. Words on the card that
  are too long are set smaller, never squeezed.
- `workspace-tile.ts` draws the icon for pictures as the sidebar has it. It only takes a logo
  from the avatar cache, because a canvas that holds another site's image cannot be saved, and
  falls back to the letter rather than keep the card waiting.
- What leaves the device is signed `lody.ai` (`sign-picture.ts`): under the card, under the
  whole picture, at the end of the film and in the white of the postcard. Wallpapers are not.
- The page ends by saying that all of it was made on the device and none of it uploaded. That
  sentence has to stay true: nothing here may send what it shows anywhere. When the token
  page is there it also says where those figures were read.

## What the numbers mean

- A day turns over at 5am. Days, the peak day and the daily routine count only the
  sessions the person opened; totals, companions and machines count every session.
- Everything is computed on the device from session metadata. Quotes are read from
  local history after the story is built, and the page starts without them after a
  short wait.
- The story is frozen for the visit. A session that moves while the page is open
  must not restart the film.
- The window goes through one day, from dawn to the small hours, and each of its seven
  lights says one thing about all the days together: what was opened, the project they came
  for most, a change between projects, a run or a pair, who helps with what, what the
  evenings are for, and the usual hours. A light with nothing to say is skipped, and the
  scene is only as long as its lights (`film/day-frames.ts`).
- A change between projects needs at least three days on each side; see
  `src/lib/annual-review/projects.ts`.
- Copy never claims more than the data supports. Each scene has wording for few
  days, no quotes, no projects or no pull requests.

## Which jellyfish

`src/lib/annual-review/jellyfish.ts` picks one of eight by the habit that stands out most.

- A habit is counted by the days it came back, at least three, not by sessions: one full night
  is not a night owl. Schedules are the exception. They are a share of sessions and are capped,
  because one that runs daily would fill every day.
- Every habit is ranked on one scale, 1 where it begins to count and 2 where it is strong.
- The lighthouse keeper is for whoever has no such habit. Staying long must not win it, or
  everyone who has been here for months gets the same one.
- Hours are the person's own. What agents and schedules opened at night does not count.
- The words may only claim what made the pick. A night owl's usual hour can be three in the
  afternoon, so nights and dawns are told by how many there were, on the card too.
- The thresholds of nights, dawns, branches and ribbons were set by a replay of real use. Those
  of the other three are estimates.

## The painting

`paint/composition.ts` places each day by its own index and its own data. The first
60 days are one stroke each, then a stroke a week. Tomorrow adds a stroke and leaves
the others where they are, except that coral moves when a new day becomes the peak.
The random rolls are taken in a fixed order: moving one repaints everyone's past.
Without WebGL2 the same places and colors are laid with
plain canvas layers (`paint/plain-wash.ts`).

## The tokens

Between the painting and the postcard one page says what the days cost: a drop of ink for
every day, the total, the estimated cost and the heaviest day (`tokens-section.tsx`).

- It is an ordinary section, not a scene of the film. It is drawn once and never moves, so it
  costs nothing to scroll past.
- The numbers are the person's own, never the workspace's. They come from the same record as
  AI Usage in settings (`src/lib/annual-review/tokens.ts`), whose days are UTC days and do
  not turn over at 5am like the rest of the story.
- That record is read once a visit. Where it cannot be read, is empty or is late, the page and
  its place in the ending are simply not there, and nothing waits for them.
- Depth of ink is set against a heavy day, not the heaviest, so one huge day does not leave
  the others blank. A stay longer than a year shows its last 53 weeks and counts all of it.
- Cost stays on this page and in the copied text. The ending and the pictures are made to be
  sent on, so they say tokens at most.

## Keeping it smooth

What makes the film stutter is how many pixels the graphics card is given, hardly ever the script.

- A live painting develops and copies only the part that changed. Developing the whole sheet for
  one dab costs a hundred times as much.
- What nobody can see is laid with `ready`, a few washes a frame, and developed once. `show` is for
  paint the reader watches. The whole painting is made ready while the page is under water.
- Creating, resizing and releasing a WebGL canvas wait for everything drawn before. Do it before
  painting starts, not during a scroll.
- Browsers copy all of a WebGL canvas however little of it is drawn, so the window and the jellyfish
  have one each, and none is larger than what it draws.
- The window follows the display up to about 60 frames a second. It gives up sharpness first, and
  only then frames.

## The ending

The last scene is one screen that sums the days up (`ending/`): the card, and around it
the things met along the way, each with the number it stands for. The cups are who helped,
the boats are pull requests, the window shows the usual hour, the coral is the deepest day.
A number with no thing of its own stays with the title, except the tokens, which stand among
the things and are left out where those would be pushed together. Nothing to say means no thing,
never an empty place. On a phone they lie in two columns under the card.

It is always night here, whatever the app's theme. `dusk.ts` turns the paper dark once the
ending has reached the middle of the screen, and back when it is scrolled away; everything
before it follows the theme. Only this sheet changes, never the app's own theme.

`ending-layout.ts` places everything, in units of its own frame, and breaks the lines. The
page and the saved picture both draw that layout, so what is moved there moves in both; how
a thing looks (its shadow, the edge of a print) is still written in each.

The card (`keepsake/`) is cast from clear sheets, to wipe, tilt and save.

- One shader traces a ray per pixel through every sheet, so parallax, the edges and the
  reflected window follow from the same tilt. Moving a sheet means changing its depth.
- Fog scatters light. Whatever is reflected on or behind a fogged spot loses its shape there and
  is sharp again where it was wiped, so new light on the card goes through `room(d, clouded)`.
- The painting runs to the edge and dyes the sides of the block. There is no white rim.
- The back sheet is always the night painting: light and breath do not show on pale paper.
- `fog.ts` holds the breath and the beads and knows nothing about drawing. The card is
  clear first, then clouds over in stepped exhales with an evaporating outer halo, so the
  reader has seen what is under the fog. Once about half is wiped the rest lifts and it
  stays clear, so a screenshot shows the card.
- A mouse wipes without pressing. On a phone the card takes the touch and the paper
  around it scrolls.
- Saved pictures keep breath only along the edges, whatever state the card is in.
- Saved pictures are taken almost straight on, through a longer lens, with the window moved so
  its reflection stays off the words. The card on screen can be tilted out of the glare; a
  picture cannot.
- One button takes the window and the lamp off the card, on screen and in every picture and
  film of it. What is saved always matches what is shown.
- Behind a saved card, and through its film, lies the person's own painting at night
  (`behind-card.ts`), out of focus while the camera is close.
- The film (`keepsake-clip.ts`) is one move: near the jellyfish, then up and away while the
  lens grows longer and the focus passes to the name. The card stays one block. It ends in
  the pose of the saved picture, so changing `PORTRAIT` changes both.
- The film is drawn frame by frame, not recorded, so a slow device takes longer and may get a
  smaller film, never a stuttering one. Without WebGL2 or a video encoder its button is not
  offered.
- It is lit only while on screen and gives up sharpness before smoothness. Without
  WebGL2 the same sheets are pressed flat, and nothing speaks of fog.

## Privacy

One switch hides the workspace, the person's name, quotes, session titles, project names,
machine names, line counts, token amounts and cost in the page, the copied text, the postcard,
the ending and the card. What is printed on the card changes in place, so it keeps its breath and its lean. The
painting and wallpapers hold no words, and the card never names a project. The note to next year
stays in this device's local storage. It arrives when the next season opens, on December 1, and
writing a new one never replaces one that has arrived.

## The look

- Motion belongs to things in the picture. Scrolling moves the camera; there are no
  filler panels, and reduced motion shows the finished stills.
- The jellyfish is present in every scene, in the water, the tea or the paper.
- Coral is kept for the peak day. The Lody name appears once in the opening line and
  once as a small signature at the end.
- No charts except the token page's drops, and no tables, progress bars, star shapes, serif type
  or accent bars.
- Things on one line are set apart by room, never by a middle dot, in every language.
