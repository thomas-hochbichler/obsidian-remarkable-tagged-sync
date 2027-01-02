# Changelog

All notable changes to this plugin are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

New entries go under `## [Unreleased]`, **in the same commit as the change** -- not at release
time. At release time that heading is renamed to `## [<version>] - <date>`, and the release
workflow publishes the section as the GitHub release body. See
[docs/RELEASING.md](docs/RELEASING.md).

## [Unreleased]

## [1.14.0] - 2027-01-02

### Added

- **Actions reads the printed checkboxes of your templates (Pro).** Write beside a checkbox that a
  template prints, and the line becomes a task; tick or cross the box, and the task is done. This works
  for templates from Methods, for your own, and for the tablet's own checklist and its day and week
  planners. The box has to stand in front of the line: a column of boxes on the right gives no tasks yet.
  When the model reads a line and leaves out its box, the plugin puts it back from the place of your ink.
  With a cloud backend, what the template prints goes to your provider together with the page. A page already in your vault changes when it is read again: open its
  note and run *Re-transcribe this note*. See
  [Templates with checkboxes](https://github.com/thomas-hochbichler/obsidian-remarkable-tagged-sync/blob/main/README.md#templates-with-checkboxes).
- **A task takes the printed heading it stands under as its tag (Pro).** On a priority matrix, a task under
  "Urgent" gets `#urgent`, one under "Tasks for others" `#tasks-for-others`. This works for any template
  that prints headings, and the transcript shows them over your lines. A date written in a printed "Date" or
  "Deadline" field counts too. The page is read field by field, so it takes longer, and a cloud backend gets
  one request for each field you wrote in. See
  [Template headings as tags](https://github.com/thomas-hochbichler/obsidian-remarkable-tagged-sync/blob/main/README.md#template-headings-as-tags).
- **Actions on PDFs (Pro).** A PDF made to write on, such as a planner or a form, gives its tasks too: from
  your signs, and from the checkboxes it prints. The printed heading above a task becomes its tag. For books
  and articles there is a new option, *Actions in books and articles*, off by default: with it, a sign in the
  margin makes a task, and a margin note without a sign stays a note. A margin note that is only a task
  stands under Actions and no longer in the digest too; Zotero and Readwise get every note as before. It works with *Your notes on PDFs* off too, and only pages you changed are read. With
  a cloud backend, the handwriting on those pages goes to your provider, without what the PDF prints. A PDF
  already in your vault gives its tasks the next time it changes, or when you run *Re-transcribe this note*
  in its note. See
  [Actions on PDFs](https://github.com/thomas-hochbichler/obsidian-remarkable-tagged-sync/blob/main/README.md#actions-on-pdfs).
- **Your handwritten tasks in Todoist (Pro).** Connect your Todoist account under *Todoist* in the settings,
  with your own API token, and the open tasks under Actions go there with their due date, their tags as
  labels and a link to the note. Tick, reword or reschedule a task on either side, and the other follows. A
  task that leaves the note is completed in Todoist, never deleted. The plugin asks before it sends tasks
  you already have, and a tag can narrow which ones go. The words of the tasks and the names of your vault, folders
  and notes go to Todoist's servers in the U.S. Off by default. Not created by, affiliated with, or
  supported by Todoist. See
  [Todoist](https://github.com/thomas-hochbichler/obsidian-remarkable-tagged-sync/blob/main/README.md#todoist).
- **A tag for every task (Pro).** Write one in the new field *Tag for every task*, such as `#task` if that is
  your global filter in Tasks, and every task under Actions gets it. A note takes it the next time its
  notebook changes.
- **You can reword and reschedule a task under Actions (Pro).** The note used to stop updating. Now your
  words stay until you change the line on the tablet, and your due date until the page names another day.
  A tag, a link, a block id or a note beneath the task stays too. A task line of your own is still an
  edit.
- **A deadline for the whole page (Pro).** Write "Deadline 30/12" above the tasks, or fill in that field on
  the tablet's checklist, and every task on the page without a date of its own is due that day. Events
  are left out. See
  [Due dates](https://github.com/thomas-hochbichler/obsidian-remarkable-tagged-sync/blob/main/README.md#due-dates).
- **Notebook background (Pro): your template in the synced PDF.** Switch it on under *Vault output*, and
  the PDF of a notebook shows the lines, boxes and headings of the page's template under your
  handwriting. This works for templates from Methods, for your own, and for the tablet's own lines,
  margins, grids, dots, Cornell, checklist and planners in portrait. The settings name the templates your
  notebooks use that are not drawn yet. Turning it on or off starts a sync that draws your notebooks' PDFs
  again and keeps the transcripts. Off by default. See
  [Notebook background](https://github.com/thomas-hochbichler/obsidian-remarkable-tagged-sync/blob/main/README.md#notebook-background-pro).

### Changed

- **A planner or a form in PDF form gets a transcript instead of a digest.** With *Your notes on PDFs* on, your
  lines on such a page stand in the note as you wrote them, below the headings the page prints, as in a notebook. Before,
  each line was a note of its own. Highlights and underlined words still go into the digest, and books
  and articles stay as they are. Zotero and Readwise get one note for each such page, in place of the single ones. Slides
  and short handouts often count as pages to write on too. A planner already in your vault changes at its
  next change on the tablet; a link to one of its single handwritten notes then points at nothing. See
  [Planners and forms](https://github.com/thomas-hochbichler/obsidian-remarkable-tagged-sync/blob/main/README.md#planners-and-forms).
- **The sign table starts with an empty and a ticked box too**, as an open and a done task. The two
  rows are added once to the table you have, also if you changed it; your own rows stay as they are. A
  checkbox you drew becomes a task the next time its page is read. If you do not want that, remove the
  two rows, and they stay out.

### Fixed

- **A page keeps the text below a small heading of its own.** When you changed one page of a notebook, the
  other pages kept their text only up to the first third-level heading (`###`) on them, and the rest left
  the note. If text is missing in a note, open it and run *Re-transcribe this note*.
- **"Deadline 30.12." at the top of a page was taken for the day the page was written**, so "tomorrow" in
  a task counted from the deadline. It now counts from the page's own date, or from the day the plugin
  first saw the page.
- **The managed Qwen3-VL-8B model could still read a small a at the start of a line as an @.** "accounting"
  became "@accounting", and with a row for @ in your sign table a task with that row's tag. Such a line is
  now read a second time too. Write a name after @ with a capital letter: "@anna" can lose its @.
- **A line that starts with a tick (✓) is a done task now**, as one with a ticked box, while the ticked box is
  in your sign table. The model sometimes leaves out the box around a tick, and the task was missing.
- **One done task no longer stands under Actions several times (Pro).** When a page is read again, the model
  can read a line with other words, or take the I in a name for a 1, and each reading left one more done
  line. The new line now replaces the old one. Another time or another number is still another task.
- **A task you ticked in Obsidian or a task app no longer comes back open beside a printed checkbox (Pro)**
  when the page is read again and the model reads the line differently. The plugin knows the line by your
  pen strokes. This starts with the first sync that writes the note after the update.

## [1.13.2] - 2026-12-30

### Fixed

- **A page with a drawing and no words no longer gives you tasks you never wrote (Pro).** With Actions on,
  the managed model could answer such a page with the examples from the plugin's own instructions: "buy
  milk", "call Anna", "water plants" and "pack bags". If you find them in a note, open it and run
  *Re-transcribe this note*.

## [1.13.1] - 2026-12-29

### Fixed

- **Scanning for tags no longer fails on an empty line in a list from reMarkable's cloud.** One such line
  stopped the scan and the sync for the whole account, with "This plugin did not expect the answer it got
  from reMarkable's cloud". The line is now skipped.

## [1.13.0] - 2026-12-29

### Added

- **Actions (Pro): the tasks you mark on a handwritten page, listed in its note after the transcript.** Mark
  a line with a sign, as in a bullet journal, and the note gets an Actions section in the format of
  the Tasks plugin, each task linked to its page. A sign table in settings says which sign makes an
  open task, which a done one, and which tag a task gets; by default • is an open task, X a done
  one, and ○ an open task tagged `#event`. A date written on the line becomes the task's due date.
  Ticking or deleting a task under Actions does not count as an edit, so the note keeps updating; a
  tick follows its line when a later reading gets a letter or two wrong. Actions is
  measured on the managed Qwen3-VL-8B model, offered but not measured on a server of your own or a
  cloud model, and not available with Apple Vision or the other managed models. Check the tasks
  against the page: a sign read wrongly gives a wrong or missing task. Off by default. When you
  turn it on, the plugin asks once whether to read the pages already in your vault again. See
  [Actions](https://github.com/thomas-hochbichler/obsidian-remarkable-tagged-sync/blob/main/README.md#actions-tasks-from-your-signs-pro).
- **A What's new tab after a feature update.** It opens once per vault on each computer, in a tab
  of its own, and shows the new feature. An update with fixes alone opens nothing. Untick *Show this after feature
  updates* on the tab, or switch it off under *Help* in the settings, and it no longer opens by itself.
  The command *Show what's new* opens it any time. A new install gets a welcome tab with the first
  three steps instead. Both tabs come with the plugin and load nothing from the network.

### Fixed

- **A sync no longer waits for ever when reMarkable's cloud does not answer.** It could sit at
  "scanning…" until you turned the plugin off and on again. Tagged Sync now stops waiting for a request
  after a minute, or ten minutes for a PDF, an EPUB or a picture, and asks again. If the cloud stays
  silent, the sync ends and says so.
- **Turning the plugin off, or updating it, now ends a running sync.** The old sync went on in the
  background and could save over newer settings. Notes synced since were then written a second time, with
  the tag in the name, such as "Meeting — Page 1 (sync)". The note being written at that moment is
  still finished.
- **A dropped connection no longer loses a document or a picture.** When reMarkable's cloud stopped
  answering in the middle of a sync, the documents not read yet stayed out of your vault until something
  changed on the tablet, and a notebook page could be drawn without its picture. The next sync now
  reads them again.
- **The managed Qwen3-VL-8B model rarely reads a small a as an @ now.** Handwriting with a second loop
  in its a came out as "@action" for "action" or "@gnula" for "agenda". A page with such a word is now
  read a second time without the @, and only that word is replaced. An @ before a capital letter, as
  in "@Anna", stays. A page already in your vault changes when it is read again.
- **A local transcription engine that macOS blocks is repaired, as intended.** macOS stops a program
  it has put in quarantine as soon as it starts. Tagged Sync should then lift the quarantine once and
  try again, but did not notice that case and called the engine broken.

## [1.12.2] - 2026-12-17

### Fixed

- **The file dialog opens in the window you are working in.** When a paper sent to your reMarkable
  has no copy Zotero can hand over, Tagged Sync asks you to pick the PDF. Started from a pop-out
  window, that dialog now belongs to the pop-out rather than to Obsidian's main window.
- **The Pro licence check keeps working when Polar changes its API.** Polar makes a new API
  version the default on January 11, 2027. Tagged Sync now asks for the version its licence check
  was built against (2026-10), so checking a licence, activating it and freeing a vault's slot
  behave as before.
- **A licence server answer that is not about your key no longer ends Pro.** Polar answers
  "not found" both for a key it does not know and for an API version it has retired. Tagged Sync
  now only treats the first as a verdict on your key. Anything else counts as no answer, which
  keeps Pro working, as an outage does.

## [1.12.1] - 2026-11-17

### Fixed

- **Sending a note no longer hangs when you close a pop-out window.** Started from a pop-out and
  the window closed while the note was printed, *Send this file to reMarkable* waited for ever,
  with no notice. Its waits now run on Obsidian's main window, so the send finishes or gives up
  after its usual time limits.

## [1.12.0] - 2026-11-16

### Added

- **Send from the vault.** *Send this file to reMarkable* — in the command palette and in a file's
  menu — puts the open note or PDF on your tablet. A PDF goes up as it is. A note is printed the
  way Obsidian shows it, on a page the size of your tablet's screen, with a margin that clears the
  toolbar. Tag the document or any page of it, and the next sync brings your marks back as **one
  note**, "… — marked up", that links to the note it came from. Free; over SSH it is part of Pro.
  See [Send from the vault](README.md#send-from-the-vault).
- **Settings for sent notes:** the tablet folder, *Tablet*, *Text size* and *Toolbar on the right*.

### Changed

- **Send may clear its own earlier copy.** Send a vault file a second time and the copy you never
  touched moves to the tablet's trash; one you wrote on, tagged or moved stays unless you say
  otherwise. Nothing
  you put on the tablet yourself is ever touched, and a Zotero send still only adds.
- **A page tag on a document you sent from the vault brings back the whole document** as one note.
  Everything else keeps the rule "a tagged page is its own note".

### Fixed

- **A digest quote carries its whole sentence.** A sentence longer than the lines next to your mark
  came out cut off, as in `... for the document, regulatory, and`. A quote now reads on to the
  sentence's start and end, up to eight lines each way. A long list or table with no sentence ends
  stays as short as before, but a shorter one can now be quoted whole. A note picks this up the next
  time it is rewritten.
- **The README's setup steps name the refresh icon.** They told you to click *Scan*, but under *Tag
  routing* the scan is now a refresh icon with the tooltip *Scan for tags*.
- **The README's setup mentions three things a new user gets stuck on.** Turning on community
  plugins, creating the vault folder before choosing it, and the second switch automatic sync needs
  with a local model, a local server or a cloud backend.

## [1.11.0] - 2026-11-04

Needs Obsidian 1.13.4 or newer. On an older Obsidian the community store keeps you on 1.10.x; update
Obsidian to get this release.

### Added

- **Push your highlights to Readwise** (Pro). Switch on *Push highlights to Readwise*, add your
  Readwise access token, and every sync puts the highlights of your annotated PDFs, EPUBs and typed
  pages into your Readwise library: one entry per document (an EPUB under Books, anything else under
  Articles), the sentence each mark sits in with your marked words in bold, your margin notes as
  highlight notes, and a link from each highlight to its page in the PDF in your vault, which works
  from the Readwise app on your phone too. The link carries your vault's name. They come up in your
  Daily Review. Erase a mark on the tablet and it goes from Readwise too; an edit you make in Readwise
  stays until that highlight, or the reading of its margin note, changes. A name or category you
  give a book in Readwise is kept, and a book you delete there stays deleted. Only text is sent;
  your handwriting and page images stay on your machine. Needs a Readwise plan with API access.
- ***Open in Readwise*** opens the Readwise book of the note you are in.
- ***Push to Readwise again*** brings back a book you deleted in Readwise: it syncs and pushes the
  note you are in as a new book.

### Fixed

- **A lost connection now reads as one, and switches to your tablet.** With no internet behind your Wi-Fi,
  or a proxy that does not answer, the plugin said reMarkable might have changed their service, or while
  connecting that your code was wrong, and *If that is not reachable* did not take over. Both now know
  these failures, and when the tablet does not answer either, the notice says so about both. On a Mac, a
  tablet gone from the Wi-Fi now counts as not answering too, so the USB cable and the cloud are tried.
- **A note that failed to render is tried again.** It used to stay as it was until the document changed
  on the tablet again, although the sync had reported the failure.
- ***Re-transcribe this note* now reads a PDF's margin notes again.** It used to refuse, and *Re-transcribe
  all synced notes* did not reach them either, so a margin note misread by one backend stayed misread
  after switching to a better one. Both now read them again through a sync; on a paid backend *Re-transcribe
  this note* asks first. *Re-transcribe all synced notes* also no longer sends those PDFs' pages to the
  backend for a transcript it could not write.
- **Reading margin notes again can no longer cost you a good reading.** If the backend is off or refuses
  and nothing changed on the tablet, the note stays as it was instead of saying "could not be
  transcribed", and a later sync tries again.
- **A hand-edited note no longer makes its PDF's other notes read again on every sync.** A note that is
  up to date is now left alone when its document opens for another note's sake.
- After a failed download of a newer local model, *Resume* and *Delete and start over* act on that model.
  They used to act on the one in use, and deleting it took the working model and its engine with it.
- With two local models on disk, the card no longer offers to download the one you have, and *Delete the
  model* removes only the one shown, keeping the engine and the backend for the other.
- The local model's speed figure belongs to the model it was measured on: it is measured anew after a
  change of model, and says "1 second", not "1 seconds".
- An active licence is no longer offered *Start free trial*.

### Changed

- *Copy diagnostics* also says how Zotero and Readwise are set up and how much they hold, in counts: no
  key, token or title.
- The *Tagged Sync Pro* row names everything Pro brings, Readwise and Zotero write-back included.

- **The settings are reorganised:** the reMarkable connection first, then tag routing, vault output,
  transcription and automatic sync; Zotero and Readwise each have their own page under
  *Integrations*, which shows whether they are set up. Unmapped tags show as compact tags you click
  to choose a folder, and most settings can now be found from Obsidian's settings search.
- While the local model downloads, its card says which model it is and which folder it goes to, and,
  when a working model stays in use meanwhile, that this one keeps transcribing.
- **A switch knocked off and straight back on no longer reads margin notes again.** *Your notes on PDFs*,
  *Write text to Zotero* and *Add the render to Zotero* now take effect at the next sync, and only if they
  then differ from the last one.
- The first sync after switching Readwise on re-renders every note once, and reads your margin notes
  and added pages again with your transcription backend; handwritten notebook transcripts are kept.

## [1.10.1] - 2026-11-04

### Fixed

- **Blue, orange and grey highlights on a reMarkable Paper Pro no longer black out the text.** A
  line marked in one of these three colours came through in the PDF as a solid black bar, and in the
  note and in Zotero as grey. They now keep their colour everywhere. A highlight in a colour the
  plugin does not know yet is drawn yellow instead of black. Documents already synced pick up the fix
  the next time you change them on the tablet.

## [1.10.0] - 2026-10-30

### Added

- **Pages you added to a PDF become notes in Zotero** (Pro). Each page you inserted on the tablet
  arrives under the paper as a note titled *Added page after p. 12*, with what you wrote and typed on
  it. Edit it in Zotero and your version wins; delete the page on the tablet and the note goes to
  Zotero's trash. Your zotero.org key needs notes access
  ([#246](https://github.com/thomas-hochbichler/obsidian-remarkable-tagged-sync/issues/246)).
- **The render in Zotero** (Pro, off until you switch it on). *Add the render to Zotero* uploads the
  PDF as it looks on your tablet, ink and all and searchable, as a second attachment *Annotated PDF*
  under the paper, and keeps it current. It goes to your Zotero Storage at zotero.org; only documents
  tagged as a whole, only your personal library. Rename it, and your name stays; annotate it in
  Zotero, and it is never replaced again; trash it, and it is not recreated. Beside cloud
  transcription, this is the one setting that sends your handwriting off your machine
  ([#180](https://github.com/thomas-hochbichler/obsidian-remarkable-tagged-sync/issues/180)).
- ***Write text to Zotero*** switches off everything Tagged Sync writes into Zotero as text. What is
  already there stays.

### Fixed

- **Text you typed on a page you added to a PDF reaches your note.** Until now only the handwriting
  on such a page was transcribed, and a page with typed text alone stayed out of the note and came
  out blank in the render. The typed lines now sit among the handwriting in the order they appear on
  the page, and a page of typed text alone needs no transcription at all. The first sync after the
  update renders your PDFs again, so pages you added earlier show their text too; with *Your notes
  on PDFs* switched on, that reads their handwriting again once
  ([#247](https://github.com/thomas-hochbichler/obsidian-remarkable-tagged-sync/issues/247)).

### Changed

- **The *Handwritten notes* switch is now called *Your notes on PDFs*.** It covers what you typed on
  a page you added as well as what you wrote, so switched off, neither reaches the note. The callout
  for a page you added is titled *Your page* instead of *Handwritten page*; its type stays
  `[!handwritten]`, so your CSS keeps working. Your setting is kept.
- **Renders are smaller and the same on every device.** A PDF with many pages no longer carries its
  fonts once per page, and the same tablet state gives the same file byte for byte.

## [1.9.2] - 2026-10-25

### Added

- **A security policy.** `SECURITY.md` in the repository says how to report a vulnerability
  privately (GitHub's private reporting form or e-mail), what response to expect, and that only
  the latest store release receives fixes. Behind it, dependency updates now arrive automatically
  and every release is refused while any dependency, build tooling included, carries a known
  vulnerability of moderate severity or higher.

### Changed

- **The reMarkable cloud library is current again, closing a reported vulnerability.** The plugin
  talks to the reMarkable cloud through rmapi-js, which is now at 14.4.0. That brings zod 4.6.7
  for checking what the cloud sends back; the zod the plugin shipped before could be made to run
  out of memory by an oversized reply (CVE-2023-54404). Syncing, sending to the tablet and the
  SSH device connection behave as before. `main.js` is about 0.8 MB larger, because the new
  library carries the compatibility code that older Obsidian versions still need.

- **All 18 open dependency alerts on GitHub are resolved.** The other 17 were in the build and
  test tooling, which never ships to you.

## [1.9.1] - 2026-10-24

### Changed

- **The licence split moved from `LICENSE` to `LICENSING.md`.** `LICENSE` is now the bare Apache-2.0
  text, so GitHub and the plugin store recognise it as Apache-2.0 instead of "other". The terms are
  unchanged: everything outside `pro/` is Apache-2.0, `pro/` stays under the PolyForm Strict License
  1.0.0, and the permission to redistribute the unmodified official build, now in `LICENSING.md`,
  is unchanged. `package.json` says `SEE LICENSE IN LICENSING.md`.

### Fixed

- **A local model server that isn't running is now named as such.** With LM Studio, Ollama or
  another server of your own closed, a sync failed the page with only "Could not read this page"
  and no reason. It now says "Could not reach the server at http://localhost:1234/v1 … Is it
  running?", as it was meant to. Margin notes and pages added to a PDF are tried again by a later
  sync; a notebook page keeps its render until you re-transcribe it. Inside Obsidian a closed port
  is reported in Chromium's words (`net::ERR_CONNECTION_REFUSED`), which the check did not know.

- **Re-transcribe says why a page could not be read.** Its notice used to end with "Copy
  diagnostics shows why" even when the reason was known, such as a local server that isn't
  running. For one note the notice now ends with that reason; "Re-transcribe all synced notes"
  raises the backend's warnings as their own notices, as a sync already does.

## [1.9.0] - 2026-10-23

### Added

- **Your handwriting is searchable inside the PDF itself.** On a Mac, the render -- the PDF of your
  pages at the top of a notebook's note -- now carries your transcript as invisible text, each word
  laid over the word you wrote. `Cmd+F` in Obsidian's PDF viewer and in Preview highlights the
  handwritten word on the page, and Spotlight finds the PDF. The page looks exactly as before. It works
  with every transcription backend: Apple Vision reads each page locally to find where the words sit,
  and the words themselves come from your backend's transcript, so the PDF and the note say the same
  thing. A word Vision cannot locate is left out of the PDF and stays in the transcript. There is no
  setting, and it is free. On Windows and Linux the PDF has no text layer yet; the transcript under the
  note is still searchable.

- **`Cmd+F` searches the PDF embedded in a note.** Click into the PDF at the top of a note and press
  `Cmd+F` (`Ctrl+F` on Windows and Linux): the PDF's own search bar opens and finds the word on the
  page. Obsidian sends `Cmd+F` to the note's search otherwise. Anywhere else in the note, `Cmd+F`
  searches the note as before. If a future Obsidian version changes how embedded PDFs work inside,
  `Cmd+F` opens the PDF in a new tab instead, where it can be searched.

- **"Copy diagnostics" says how the text layer went.** One more line: how many pages of the last sync
  got a text layer, and how many words were placed and left out.

### Changed

- **The first sync after the update re-renders every note once.** On a Mac, that gives notes synced
  before the text layer too; on Windows and Linux the render comes out as before. Transcripts are kept,
  so your backend reads almost nothing again. A note you edited by hand is skipped, as always, and keeps
  its render without the layer; *Re-transcribe this note* gives it one, but replaces your corrections in
  the transcript, so it asks first.

- ***Re-transcribe* now rewrites the render as well**, with the same name and the same pages, so its
  text layer follows the new transcript. It used to leave the render untouched.

### Fixed

- **The older built-in model, Qwen2.5-VL-7B, no longer turns every page into `@@@@` on newer Macs.**
  On an M5 Max with macOS 27 its image reader miscalculated on the graphics chip, and every
  transcript came back as a run of `@` characters without an error. That part of the model now runs
  on the processor, on every Mac; the language part stays on the graphics chip. It reads the
  reference pages at 4.2 % error again, at a few seconds more per page. The Qwen3-VL models were not
  affected. (#218)

- **"Copy diagnostics" keeps the "Reused page transcriptions" figure after a sync with nothing to
  do.** A background sync that found no changes used to replace it with "0 of 0", so the block pasted
  into a bug report rarely showed what the sync before it had done.

## [1.8.6] - 2026-10-18

### Fixed

- **A book no longer stalls while Obsidian is minimised or hidden.** Reading and writing a PDF
  paused many times along the way, and while Obsidian's window is hidden each pause can last a
  second or, after a few minutes, a whole minute. A large book from the tablet therefore never
  finished syncing in the background. The PDF is now read and written without pausing, so
  Obsidian may be busy for a moment while a book syncs, but the sync ends. Thanks to @adyt24 for
  the report and for tracking it down to the exact line (#211).

## [1.8.5] - 2026-10-17

### Fixed

- **A page the model declines is reported instead of arriving blank.** Gemini declines to transcribe
  text it recognises as published, such as a poem or a book passage copied by hand. The plugin wrote
  such a page as an empty one, with no warning, so you only noticed when the words were missing. It
  now leaves the page out and says why at the end of the sync: switch to another model, such as
  Claude, and re-transcribe.

- **A model that thinks before it answers no longer writes its thinking into your notes.** With some
  reasoning models in LM Studio -- Qwen3.6-35B-A3B, for one -- every transcribed page began with the
  model's deliberation, often a few hundred lines of it, before the text of the page. LM Studio's own
  chat hides that part, so the same model looked fine there. The plugin now keeps only what follows
  it. A note already transcribed this way is put right by *Re-transcribe*.

- **A page on your own server -- Ollama, LM Studio or a custom one -- stops after 16 384 tokens.** A
  model that reasons without end used to hold a page until the ten-minute request limit, and longer
  still for the pages queued behind it. Now it stops after two to five minutes, the page is left out
  with a warning, and the next sync tries it again. A page that came back fine needed at most 6 161
  on the reference pages. Cloud providers keep their own limits.

- **When reMarkable's cloud is down for a moment, a sync rides it out, and when it is down for longer,
  it says so.** A read the cloud answers with 502, 503 or 504 is now asked again after two seconds and
  after eight. If the cloud is still unavailable, the message says that this is on reMarkable's side
  and to try again in a few minutes. It used to say the plugin did not expect the answer and to check
  for an update, which sent you looking for one that did not exist.

## [1.8.4] - 2026-10-13

### Fixed

- **Margin notes that an earlier version could not read are read again, once, without you doing
  anything.** 1.8.3 retries lost margin notes, but only for PDFs it synced itself: a PDF synced with
  1.8.2 or earlier kept its *"Handwriting that could not be transcribed"* entries until it changed
  on the tablet, or until you switched *Handwritten notes* off and on. The first sync after this
  update now finds those notes in your vault and reads their PDFs again with your transcription
  backend. With a paid cloud backend and automatic transcription off, that happens on the next
  *Sync now*. Not under *Off*, which writes that sentence for every margin note because it never
  looked, and not for a note you edited.

- **A page left out because the model's answer ran too long no longer gets the wrong advice.** The
  warning always blamed a model that reasons before answering and said to switch to one that
  doesn't, even for qwen2.5vl:3b, which does not reason. The answer can also be cut off because the
  page and its transcript do not fit into the model's context: Ollama gives a model as little as
  4096 tokens by default, and a tall page's image alone can take nearly all of them. The warning now
  blames reasoning only when the answer shows it, and otherwise points to "Copy diagnostics".
  "Copy diagnostics" also names the notebook a lost page belongs to, as it already did for margin
  notes.

- **Re-transcribing no longer replaces a good transcript with "Could not read this page".** When a
  page could not be read again -- its answer was cut off, or the server refused it -- *Re-transcribe
  this note* and *Re-transcribe all synced notes* wrote that sentence over the text the page already
  had, and no sync brought the text back. Such a page now keeps what it had before, a note in which
  nothing could be read is left exactly as it was, and the notice says how many pages that was.

### Added

- **"Copy diagnostics" shows what cut an answer off**: the tokens the page and the answer took, the
  context the model had (Ollama and LM Studio report it), whether the model reasoned, and how many
  lines of the answer repeat. Numbers only, never the text.

- **"Copy diagnostics" says how many documents are waiting to be read again**, for example after a
  transcription server was not running. Before, notes still waiting for another try could not be
  told apart from notes nobody had tried to read.

## [1.8.3] - 2026-10-11

### Fixed

- **Handwritten margin notes on PDFs are read properly with Ollama, LM Studio, the downloaded model
  and the cloud models.** Each margin note went to the model as a narrow strip, with the letters
  touching the edges, and with instructions written for a whole page. Notes came back misread, or
  as *"Handwriting that could not be transcribed"*. A note now goes with some white space around
  it, and with instructions that say it is a short note. On our handwriting test set, Qwen2.5-VL-7B
  in Ollama now gets 6.7 % of the characters wrong instead of 18.0 %. Apple Vision reads notes as
  before, because it already did this and the change measured worse for it. A note that is already
  in your vault is read again when the PDF changes on the tablet. To read every note again now,
  turn *Handwritten notes* off and on in the settings. That rewrites every note, and every margin
  note goes through your transcription backend again.

- **When the transcription backend fails on a margin note, the plugin says why.** If the backend
  refused or could not be reached, each entry only said *"could not be transcribed"*, and the reason
  went nowhere. The end-of-sync report and "Copy diagnostics" now carry the backend's own message,
  once per cause, for example *"The server at http://localhost:11434/v1 answered 500: … unknown
  model architecture: 'mllama'"*. A sync shows at most three of these messages; "Copy diagnostics"
  has all of them, each with the document it came from.

- **Margin notes that could not be read are read again by a later sync.** Before, a PDF whose margin
  notes failed counted as done, and nothing read them again until the PDF changed on the tablet. The
  message even told you to run *Re-transcribe all notes*, which leaves margin notes on a PDF alone.
  Now a sync tries again once you have chosen a different backend or model, or, if the server could
  not be reached, failed with an error of its own such as 500 or "overloaded", or the downloaded
  model stopped, an hour later at the earliest. The same holds when the server refused every margin
  note of a PDF, for example because the model was missing or there was no credit left. PDFs synced
  while the downloaded model was not ready yet are included too: the first sync after its download
  reads them. *Sync now* tries again right away, without waiting for the hour. A note that failed
  for another reason, for example because the model's answer was cut off, is not sent again with
  the same model, so a paid backend does not charge you for it on every sync. A retry reads all
  margin notes of that PDF again, not only the ones that failed. On a paid backend it costs as much
  as the first reading did, but only once per outage or change of model, not on every sync.
  Messages about pages name the command as it is really called, *Re-transcribe all synced notes*.
  With the downloaded model, a failed page is no longer given a wrong page number.

- **"Copy diagnostics" counts Apple Vision's unreadable ink regions for the last sync only.** The
  count added up over the whole Obsidian session, so after a few syncs it was too high. The Vision
  revision now belongs to the same run as the other figures under *Last transcription*.

### Changed

- **"Copy diagnostics" says what the last transcription did.** It now names the backend and the
  model that actually ran, and counts how many pages and margin notes came back read, empty or
  failed, plus the backend's warnings. It also marks the line *Unreadable ink regions* as counted
  by Apple Vision only.

## [1.8.2] - 2026-09-27

### Fixed

- **"Start free trial" no longer blames your network for a fault at `taggedsync.com`.** Every
  failure read the same: *"Starting the trial needs a connection to taggedsync.com … try again when
  you are online."* When the server answered but could not issue a ticket — a 500, or an answer with
  nothing in it — that sentence sent people looking at their own connection. A server that answers
  wrong now says so, and points at a retry in a few minutes or at support. Nothing is stored either
  way, and a real lack of connection still reads as before.

- **Send downloads the PDF from zotero.org when the desktop app cannot hand it over.** With the
  Zotero desktop app connected, Send never asked zotero.org for the PDF. If the file was not on this
  computer — for example with Zotero set to download files only when needed — Send opened the file
  dialog and said *"Zotero has no copy of this PDF online"*, even when zotero.org had it. Sending by
  tag skipped those papers. Send now tries zotero.org before it asks you.

- **Send finds the Zotero PDF on Windows again.** With the Zotero desktop app connected, Obsidian
  on Windows could never open the file Zotero named, so Send asked you to pick the PDF by hand
  every time, and sending by tag skipped every paper with *"Zotero has no copy of the PDF"*. The
  path now reads as a proper Windows path, and a PDF on a network share works too. Thanks to
  @id-b3 for the report and the fix (#179).

- **A linked Zotero PDF on Windows is recognised by its filename again.** Zotero keeps the path of a
  linked file with backslashes on Windows, and the plugin read the whole path as the filename. A
  document that reached the tablet another way was then never offered as a match for that PDF, and
  the link dialog showed the full path. Only the filename counts now.

## [1.8.1] - 2026-09-18

### Changed

- **The trial's start date now comes from `taggedsync.com`, signed.** "Start free trial" is still
  one click, no key, no email — but the click now sends a 12-character hash of this vault's
  Obsidian id to `taggedsync.com/trial`, and what comes back is the start date with a signature
  the plugin checks, on receipt and on every load. Until now the date was a line in `data.json`,
  and deleting that line — or reinstalling the plugin — started the trial again; Pro's Zotero
  write-back and frontmatter cost nothing to run, so that was a free Pro for anyone who read the
  file. The server remembers the vault: a deleted or edited date only gets the original one back.
  What is sent is the hash and nothing else — no vault name, no path, no note, no email; what the
  server keeps is the hash, the date it first saw it and how often it was asked. Starting the
  trial now needs a connection, once; with none, nothing starts and the plugin says so. **A trial
  started before this version is not carried over:** its date was never signed, so the button
  comes back and the next click issues a fresh 14 days. This is the one call the plugin makes for
  somebody who has not bought, and it is only ever made by that click — never on load, never on
  sync. README and PRIVACY.md say the same in full.

## [1.8.0] - 2026-09-18

### Added

- **Zotero.** Send a PDF from your Zotero library to the tablet (untagged — you give it your sync
  tag on the tablet, the plugin never tags a document for you); after the sync the note knows
  which paper it is and links back to the item in Zotero and in your
  web library. Both work with zotero.org switched on under Settings → Zotero, an API key, and no
  licence; each connection has its own switch, so whether anything goes over the internet is one
  thing to look at. With Tagged Sync Pro, what you
  marked on the tablet is also written into Zotero as native highlights, underlines and comments
  (your edits in Zotero win; a highlight you erase on the tablet goes to Zotero's trash, unless
  you edited it there; an annotation you delete in Zotero stays deleted — unless you also delete
  the note in the vault, which starts that paper over), and the plugin can talk to the Zotero 10 desktop app as
  well as to zotero.org. Nothing on the tablet is ever changed or removed by this — Send only adds.
  Highlight colours arrive as the colour you chose, in Zotero's eight — matched by hue, so the
  Paper Pro's pastel highlighters keep their names and the reMarkable 2's three arrive as three.
- **A tag in Zotero sends the paper.** Tag a paper `to-remarkable` in Zotero (the tag is a setting
  under Settings → Zotero) and run *Send tagged Zotero papers to reMarkable*: every paper carrying
  the tag goes to your tablet, in the same folder as *Send* but without a sync tag — you tag it on
  the tablet when you want it back. Nothing is written into Zotero and the tag there stays; a paper
  already on the tablet is skipped — judged by this vault's own record *and* by name in the tablet's
  folder, so a paper sent from another vault is not sent twice — and one with two PDFs is named and
  left for *Send*. It is a command
  on purpose, not part of the sync: **Sync never writes to your tablet**, and the scheduler never
  sends — only you do, by running it.

- **Group libraries** (Tagged Sync Pro). Under Settings → Zotero → *Zotero libraries*, switch on
  any group your Zotero account is in, by name. A group switched on is searched by *Send*, sent
  from by the tag command, matched against at sync time and -- with write-back -- written into like
  your own library; a note whose paper is in a group links into the group, and its frontmatter
  carries `zotero-library` beside `zotero-key`. Highlights written into a group library are
  visible to everyone in that group, which the setting says. A group you may only read is named
  in the note (*no write access to …*) rather than retried into your own library. Works over both
  connections.
- **Marker colours in the digest.** A highlight you made in green is green in the note — the
  same eight colours Zotero uses, painted by the plugin's own stylesheet, so nothing to install and
  a theme can restyle them. A pen mark stays Obsidian's ordinary highlight. An existing digest
  picks the colours up the next time its document changes.

### Changed

- **A refused write over zotero.org names the key.** An API key made without *Allow write access*
  reads the library fine and is refused on the first write. The note and the run now say `the API
  key has no write access to your library (allow it under zotero.org → Settings → Security)`
  instead of `no write access to your library`, which pointed at a membership you do not lack. The
  desktop app's answer for a group you may only read is unchanged.
- **Section headings in the digest link to their page.** `### 2. Related Works` now links to the
  page the section starts on, like the `### Page 1` heading a section-less entry gets; each entry
  keeps its own page link, since a section runs across pages.
- **The accuracy figure the settings card quotes for each downloadable model is now a committed
  measurement, checked on every build.** `docs/ocr-local/` holds one file per model generation --
  error rate per reference page, peak memory, and the prompt, raster, runtime and model-file pins it
  was measured with -- and a test refuses a build whose pins have moved past it. The figures
  themselves are unchanged (Qwen3-VL-8B 1.79 %, Qwen3-VL-2B 6.55 %, Qwen2.5-VL-7B 4.32 %); the card's
  "measured on" date moves to 16 September 2026 for the two re-measured through the new tool,
  `npm run measure:local`. The published series (`docs/ocr-series.csv`) carries these rows too, under
  `local/<generation>`.

### Fixed

- **Zotero.** A vault that talks to zotero.org only (no desktop connection) now gets an *in
  Zotero* link per quote that opens in the browser, in zotero.org's own reader — a `zotero://`
  link on such a machine opened nothing but Windows' "Get an app to open this 'zotero' link"
  dialog. The web reader opens on the first page with the annotations in its sidebar; it cannot be
  sent to a page or an annotation. With the desktop connection on, the link still opens the
  annotation itself in the Zotero app.
- **A trial that ends on a backend the licence never gated is now announced.** The one-time
  "trial has ended" sentence rode on the licence re-check, which ran only for a cloud backend, so
  a vault transcribing on Apple Vision or locally lost the second tag mapping and Zotero write-back in
  silence. The sentence is now said on the first sync after the end, whatever the backend, and
  names the price and the way to the Buy button. No call is made for it.
- **A highlight that started at a paragraph's first word printed without its colour.** A quote
  three-quarters marked was printed plain, for contrast. With coloured marks that dropped the one
  thing the colour said, so the rule is gone: what you marked is marked, whole quote or not.
- **Two-column papers: the abstract's highlight printed after the introduction's.** Digest entries
  were ordered by height on the page, and on a two-column page the right column's first lines sit
  higher than the left column's last. Entries now follow the page's reading order, the same order
  the section lookup already used.
- **A rotated margin stamp landed mid-sentence in a quote.** Text running up the page — arXiv's
  `arXiv:2510.00615v3 [cs.AI]` in the left margin — was read as a horizontal line and sorted into
  the body text at whatever baseline it started. Rotated text is left out of the text layer.
- **A page you cleared on the tablet cleared its note too.** Deleting every mark on a page (the
  whole layer, say) left the render blank but the note still quoting the old highlights, because
  the plugin refuses to replace a note's content with nothing -- a guard against losing marks to a
  parse error. A page that is empty on the tablet now writes an empty note; the guard still holds
  where the page plainly carries ink.
- **Section headings from a font that speaks in glyph ids.** Some PDFs embed a heading font that
  pdf.js can only read as glyph numbers, so the digest filed quotes under `,QWURGXFWLRQ` instead
  of `Introduction`. Such text is now read back as the characters it draws; quotes set in such a
  font gain the same.
- **Empty code blocks in a transcript.** A local model was seen answering a one-word margin note
  with hundreds of empty ```` ```text ```` blocks before the word, which reached the note's callout
  and, with Zotero write-back, the annotation's comment. Empty blocks are dropped; a block with
  content is left alone.
## [1.7.2] - 2026-09-13

### Fixed

- **A large reMarkable account no longer fails its first sync with "This plugin did not expect the
  answer it got from reMarkable's cloud".** Listing the account asked for every document's files at
  the same moment, and past a few hundred documents Electron refused to open one more connection
  (`net::ERR_INSUFFICIENT_RESOURCES`). The plugin now keeps at most eight requests open at once, which
  also covers rendering a notebook with hundreds of pages and *Discover tags* in the settings. (#160)

## [1.7.1] - 2026-09-13

### Changed

- **A Windows PC with an Intel or AMD processor is now told what does work.** The Backend list
  answered *needs Apple Silicon or Windows on ARM*, which reads as "buy another machine" — and it is
  not true of those PCs. They run the model perfectly well; what the plugin cannot do there is install
  the engine without a virus scanner quarantining it. The same models are reachable through a server
  you run yourself, which this plugin already supports, so the entry now reads *not yet on Windows
  x64; use a localhost backend (Ollama, LM Studio)*. An Intel Mac keeps the old sentence, because
  there it really is the machine.

### Fixed

- **A document with a slim `.content` file no longer stops the whole cloud sync.** The reMarkable
  cloud can hold a document whose `.content` carries only six fields -- `coverPageNumber`,
  `cPages`, `fileType`, `formatVersion`, `orientation`, `pageCount` -- and rmapi-js rejects it for
  lacking six more it never reads. Because the whole library is listed in one go, that single
  document surfaced as *"This plugin did not expect the answer it got from the reMarkable cloud"*
  and took tag discovery and sync down for the entire account. Such a document is now read for
  the fields this plugin actually uses. (#156)

## [1.7.0] - 2026-09-11

### Added

- **A better model to read your handwriting on your own machine, and nothing taken away if you
  already have one.** A new install now downloads Qwen3-VL-8B, which reads the fifteen public
  reference pages at 1.8 % character error against the previous model's 4.3 % -- and does it in 8 GB of
  memory rather than 15, so it is offered on Macs with 16 GB, which the old model's memory requirement
  shut out entirely. If you already downloaded the old model, **it keeps working and nothing replaces
  it behind your back**: the settings screen shows you the newer one with both error rates beside each
  other and the download size, and fetches it only if you press the button. The old model stays on disk
  afterwards as the way back, and there is a button to remove it when you no longer want the 5.5 GB.
  Notes you have already transcribed are not re-read; *Re-transcribe all synced notes* is there if you
  want them redone with the better model. (#143)

- **A Mac with 8 GB of memory can now read handwriting locally.** Until now those machines had Apple's
  built-in recognition and nothing else. A third model, Qwen3-VL-2B, reads the fifteen public reference
  pages at **6.6 % character error against Apple's 15.7 %** — less than half the mistakes — in 2.9 GB
  while it works and a 1.6 GB download. It is what a fresh install on such a Mac now gets, and it is
  offered nowhere it would not fit. Windows on ARM keeps a 16 GB requirement for it: the only Windows
  memory figure anyone has measured is the largest model's, and the number derived from it lands too
  close to the line to gate on. (#146)

- **You can pick which local model runs, and the plugin picks well if you do not.** Where more than one
  model fits your machine, the settings screen lists them by how well each read the fifteen public
  reference pages, with the memory each uses while a page is read, and any model your Mac is too small
  for is named with the reason. The most accurate one your machine can run is marked *default* and is
  what you get unless you pick another; on a fresh install the pick decides which model is downloaded,
  and on an install that already has a model the card offers to fetch the one you picked beside it.
  Your choice is remembered, and it is a preference rather than a fact — if the model it names is
  deleted or you move to a smaller machine, the plugin decides again instead of stopping. (#145)

- **One bad transcript no longer costs a whole-vault run.** A new command, *Re-transcribe this note*,
  re-reads just the note you have open. Because it works on one note, it can be more careful than the
  whole-vault command: it names the notebook's page count before spending anything on a metered
  backend, it asks first if you have corrected that note by hand, and it refuses a PDF whose margin
  notes are kept as a digest before any page is read rather than after. The old *Re-transcribe all
  synced notes* is unchanged and still there for a backend switch. (#135)

- **A synced note now says how many pages it covers, and what that costs.** With *Frontmatter
  properties* on, each note carries `remarkable-pages`: the pages of *that note* -- all of them for a
  note made from a notebook tag, one for a note made from a page tag. It is also the cost signal, since
  a transcription backend is asked once per page, so sorting a Dataview or Bases view by it shows which
  notebooks are the expensive ones before you start a large sync. A page note additionally says which
  page it is, as `remarkable-page`; a notebook note covers pages 1 to n and carries no such key, which
  makes the key itself the filter for "page notes only". (#107)

- **`remarkable-note-id`: an identity you can key automation on.** `remarkable-uuid` is the *document*
  on your tablet, and two notes made from one document share it -- so it was never a per-note identity,
  and a script using it as one could touch notes it should not. Every synced note now also carries its
  own id. Neither field is ever changed or regenerated once a note has it: not when the document syncs
  again, not when you rename the mapped tag, not when you move the note. The README says exactly what
  the two promise, and what the one case they do not cover is. (#109)

  Existing notes pick both up by themselves: the first sync after updating brings them to the new
  property set, with nothing to toggle.

- **Settings now says when a model reasons before answering.** Some vision models -- Ollama's default
  `qwen3-vl` tag among them -- think through an answer before writing it. They transcribe far more
  slowly, and a long enough answer runs past what the model may return, which drops that page. The
  live check under the model field now says so on a second line, wherever the provider will answer
  the question: Ollama and LM Studio (0.4.0 or newer) locally, OpenRouter and Anthropic in the paid
  build. It is a hint, never a block -- the model is your choice. Where a provider reports nothing,
  settings stays quiet rather than guessing. (#116)

- **A page dropped for running too long is now reported at the end of the sync.** It was dropped
  before too -- half a page read as a whole one is a permanent loss -- but only a console message
  said so, and a notebook that lost three pages out of five looked like a clean sync. The end-of-sync
  notice now names how many pages were left out, why, and that they will not come back on their own:
  switch to a model that does not reason and run "Re-transcribe all notes". The same goes for a
  server that did not answer within ten minutes, and for one that refused. (#116)

  The Anthropic backend reported *nothing* until now -- not this, not a dead connection, not a
  rejected key. It has the same three-part report as every other backend, and its page ceiling has
  been raised from 4096 to 16384 tokens so a reasoning pass stops eating the room a transcript needs.

### Changed

- **The downloaded model is in the Backend list before it is downloaded.** It used to appear only once
  the download had finished, and the card that explained what to do sat under whatever backend you
  had selected — so a fresh install looked as if the entry was missing. Pick it, and its card says
  *not downloaded* with the button; until the download is done, a sync writes the notes without a
  transcript and says so at the end. The entry is called *Downloaded model (managed by this plugin)*
  now, beside *Ollama (your own server)* and *Apple Vision (built into macOS)* — all three used to say
  *local*, and the word did not separate them.

- **The model list says what its number is.** Beside a download button naming 1.6 GB, a bare 2.9 GB
  read as a second size for the same download; it is the memory the model holds while a page is read,
  and the entry says *memory* now, in the same unit the card's own Memory line uses — the two used to
  divide by different powers and show 2.9 and 3.1 for one figure.

- **What the transcripts will look like is said in the Backend setting itself**, as its second
  sentence, rather than on a loose line under it that belonged to nothing. And it is said for the
  backend you chose: with LM Studio selected it used to read *"Apple Vision: flat text only … choose
  an LLM backend"*.

- **A page you scrolled is now read in pieces, and comes back far better.** A scrolled page is one very
  tall image -- one in the reference set is 852 by 7469 pixels -- and every transcription backend
  shrinks an image before reading it, so the writing arrived at a fraction of the size it needs to be
  legible and the model guessed. The page is now cut where there is no ink, at the blank bands between
  blocks of writing, and each piece is read on its own. Measured on that page: GPT-4o went from 50.2 %
  character error to 4.3 %, Claude from 11.3 % to 8.3 %, Gemini from 3.7 % to 1.3 %, and the local
  model from 4.3 % to 1.0 %. Every backend improved and none got worse. **Ordinary pages are untouched**
  -- the cut only applies to a page whose writing runs more than three times its own width, which the
  widest ordinary page in the reference set does not approach. No stroke is ever divided, so nothing is
  cut through the middle of a letter, and a page that would need more than six pieces is read whole as
  before. On a metered backend a cut page costs one request per piece. (#144)

- **Whether a scrolled page is cut before reading is now decided per downloaded model.** Cutting a
  very tall page at its blank bands helps most backends enormously — GPT-4o goes from 39.5 %
  character error to 4.0 % — but it is not universal: a model that handles a tall image natively reads
  it *better* whole, and one was measured going the other way, from 1.0 % to 10.6 %. The two larger
  models the plugin ships still cut, which is what their measurements say; the 2B for 8 GB Macs reads
  a tall page whole, which is what its measurement says. Every other backend — the cloud providers and
  a server of your own — cuts. (#145)

- **Only the pages you changed are transcribed again.** Adding one page to a long notebook used to
  read the whole notebook back, every time -- so the cost of capturing one new meeting grew with how
  long you had been keeping the notebook. One measured case: a single page added to a 100-page
  notebook was around six and a half minutes of a laptop GPU, for one page of new handwriting. Now a
  page whose ink has not moved keeps the text it already has, and only the pages you actually wrote
  on go to the transcription backend.

  **Changing the backend or the model discards what was kept**, so a note is never a mix of two
  models reading it — taking the offer of a newer downloaded model counts as a model change. So does
  a plugin release that changes how pages are read. To read everything again on purpose, use **Re-transcribe all notes** -- it still reads every
  page, and now leaves the saved text behind it, so the sync after it is quick.

  **The first sync of each notebook after this update still reads it whole, once.** Nothing was
  saved before now, so there is nothing to keep yet -- and that run is the one that used to read the
  whole notebook anyway. Every sync of that notebook after it is the cheap one. (#117)

  One thing this repairs on the way: a notebook synced while the transcription backend was
  unreachable used to come back with its transcript *removed*. The pages that were already read stay
  in the note now, and the page that could not be reached says so.

- **Transcripts from a local server are now reproducible.** Requests to Ollama, LM Studio and a
  custom OpenAI-compatible server carry `temperature: 0`, which is the sampling the plugin's own
  measured 7.6 % character error was taken at, and what the built-in local model has always used. The
  same page now reads the same way twice. Cloud providers are deliberately left alone: several
  current models reject a non-default temperature outright. (#116)

### Fixed

- **Fetching a newer model beside the one you have no longer deletes its own download.** The settings
  card tidies away half-downloaded models of versions this plugin can no longer finish, and it judged
  them by the name of the model in use — so the newer model's own download, in its own directory, was
  read as one of those and removed on its first progress tick, then started again from zero on the
  next. Every model this plugin can fetch is left alone now.

- **A model that was verified no longer shows as *Download paused* over a *Discard 6.5 GB* button.** A
  leftover partial file from an attempt the finished download had overtaken made the card read the
  model as incomplete — and the Discard button would have deleted the verified model along with the
  leftover. A verified, full-size model is ready whatever sits beside it, and the leftover is removed.

- **A page dropped or a server that did not answer is now said at the end of the sync.** The sentence
  existed, but it went into *Copy diagnostics* and nowhere else, so a notebook that lost three pages
  of five still reported *Synced 1 note*. It is raised as a notice now, in the backend's own words.

- **A server that was down for one sync no longer throws away the pages already read.** Any warning
  from the backend emptied the per-page store, so the next edit to that notebook re-read all of it.
  The pages the backend marked as failed were never stored anyway; the ones it read are kept.

- **A failure while bringing old notes up to the current properties no longer swallows the sync's own
  report** — the notice about pages left out, the *last synced* time and the reuse figures — for
  notes that had already been written. It is its own line in diagnostics now.

- **Picking the downloaded model before its download no longer ends the first sync with "Text
  transcription needs macOS 13 or later".** That sentence was for a Mac that cannot run Apple Vision,
  and it was shown once and then never again. A sync with the model not yet on disk now says how
  many notes went without a transcript and what to do: download it in settings, then run
  *Re-transcribe all synced notes* for the notes synced meanwhile.

- **Picking a model that is not on disk now offers to download it.** The pick used to sit in the
  list over a card running a different model, doing nothing, because a working model is never
  displaced until the picked one is installed. The card now offers the picked model the way it
  offers a better one, with both error rates and the download size.

- **The card no longer takes the whole settings page with it while a model downloads.** Each tick of
  the progress bar redrew the card into an emptied page, so after the first tick nothing but the card
  was left — and the redrawn card did not move again. It redraws only itself now.

- **A scrolled page's lower blocks are no longer folded onto its last row and lost.** The renderer
  drew a page scrolled far past one screen at the height of one screen; the writing below it landed on
  top of the last row. The page is drawn at its full height. (#136)

- **The background-transcription switch is now called *Allow automatic sync with this backend*, and
  says what it does.** It used to be *Transcribe during background sync*, which promised it was about
  transcription — so beside *Enable automatic sync* it looked like a second switch for the same thing
  under a different name. It is not about transcription: while it is off, automatic sync does nothing
  at all for that backend and a sync you start yourself brings everything. The description says that
  first and the cost second, and it no longer mentions fans — most Macs this runs on either have none
  or never spin them audibly, so the thing you actually notice is the battery. The downloaded model,
  a local server and a paid provider all say it under the same name — the paid one used to be
  *Automatically transcribe during background sync*, which promised a sync without transcripts and
  delivered no sync at all — and only one of them is asked on any screen.

- **The model check now sits with the model field.** The green or red line saying whether your model
  can read images was drawn *underneath* the field's box rather than inside it, so it floated in the
  gap between two settings and looked like it belonged to neither. It now sits in the field's own
  description, directly under it.

- **The Backend setting now describes the backend you chose.** It explained all three families at
  once — Apple Vision, a model on your own machine, and the cloud providers — so whichever one you
  had picked, most of what you were reading was about the other two. It now makes one promise: the
  one belonging to the backend in the box beside it.

- **Settings no longer jumps to the top when you change something.** Nearly every control on the
  settings page redraws the page in place, and the redraw was throwing you back to the top — so
  choosing a transcription backend, which sits well down a long page, took you away from the very
  setting you had just touched. The page now keeps your place.

- **Starting a download no longer says another vault is transcribing.** A download fetches the 12 MB
  transcription engine first and the model second, and for that first minute the plugin read its own
  download as somebody else's work: pressing Resume was refused with *"another vault is transcribing
  right now"*, and a sync started in that window skipped transcription for a reason that was not
  true. Both halves of a download are recognised now.

- **A download no longer outlives the plugin that started it.** Reloading the plugin while one ran —
  an update, or switching it off and on again — left the transfer going with nothing able to stop it,
  and the freshly loaded plugin could only read the growing file as *"Being downloaded in another
  vault"*, on machines with one vault open. A download now stops when the plugin unloads, keeps every
  byte it had already fetched, and comes back as *Download paused* with the amount named and a Resume
  button. The card also stops claiming a vault it cannot see: the lock the plugin writes carries a
  timestamp and nothing else, deliberately, so where a download really is running somewhere else it
  now says only that a download is running, with the progress it can see, and names both of the ways
  that happens.

- **Typed text now sits where you typed it, not at the end of the page.** On a page with handwriting
  above *and* below a block of typed text, the block was appended after everything the transcription
  backend read, so the line you wrote under it came back in the middle. The page's ink is now split
  where the typed lines sit and read in parts, and the transcript follows the page: handwriting,
  typed block, handwriting. A page with no typed text on it still costs one request, unless it is a
  scrolled page cut into pieces (see above). Apple Vision was never affected -- it knows where each line sits and has always placed them.

## [1.6.3] - 2026-09-05

### Fixed

- **A page of typed text no longer silences the rest of the notebook.** One page carrying typed
  text -- an article the "Read on reMarkable" extension sent over, a page written with the Type
  Folio -- made the whole notebook count as a document to annotate. Its handwritten pages were then
  neither summarised (there is nothing to annotate on a page nobody else wrote) nor transcribed, so
  the note arrived with the page images and no text at all. Each page is now judged on its own: the
  typed ones go to the digest, the handwritten ones are transcribed, and a note can carry a
  `## Digest` and a `## Transcript` side by side. A typed page that the digest has nothing to show
  for is named in the transcript -- `*Page 4 is typed text — see the embedded page.*` -- rather than
  read back by a model, since the words are already legible in the embedded page above. Highlights
  made on a page the digest does not cover are folded into the transcript under that page instead of
  being dropped. (#115)

  **Notes already written this way are not repaired automatically.** Nothing changed on the tablet,
  so a sync has no reason to look at them again. Run **Re-transcribe all notes** from the command
  palette to bring their text back. Note that the command re-transcribes *every* synced note in the
  vault, not only the damaged ones -- on a metered backend that costs a full pass.

- **A note is never replaced by an empty one.** If a sync would write a note with neither a summary
  nor a transcript over one that has them, it now leaves the old note alone, says so in the run's
  report, and reopens the document on the next sync instead of recording it as done.

## [1.6.2] - 2026-09-03

### Fixed

- **Re-targeting a tag's folder no longer pulls back notes you had moved.** Since 1.6.1 a synced
  note you moved out of its mapped folder stays where you put it -- except when you then changed
  the tag's folder in settings, which moved every note under that tag into the new folder, the
  moved ones included. Now only notes still in the old folder follow the mapping; a note you
  sorted yourself stays there and is updated in place. (#101)

## [1.6.1] - 2026-09-03

### Fixed

- **Tagging one more document no longer re-imports the rest.** A synced note you had moved out of
  its mapped folder was mistaken for a mapping you had re-targeted in settings, so the next change
  on the device re-fetched, re-transcribed and moved back every such note -- 352 transcription
  requests for one tag change, on a metered backend. A note you moved now stays where you put it
  and is updated there; only re-targeting the tag's folder in settings moves it. The same change
  stops a second cause of the same re-import: a document that had lost a tag at some point was
  reopened on every full scan, and for a PDF or EPUB that meant a fresh transcription of its
  margin notes each time. (#101)

## [1.6.0] - 2026-08-26

### Added

- **Frontmatter properties (Pro).** Turn on one switch under *Vault output* and every synced note
  carries its reMarkable tags and metadata as Obsidian properties: the document's tags — the sync
  tag included — namespaced under `remarkable/`, plus when it was last modified on the device, when
  its note was last written, its device folder, whether it is a notebook, PDF or EPUB, whether it
  is pinned, and its id. Built for queries: every synced note answers `FROM #remarkable` in
  Dataview, and the README shows a "latest five synced notes" table to start from. The plugin
  manages only its own lines — frontmatter you write yourself is preserved byte-for-byte.
  Enabling writes the properties into every already-synced note, so views are complete from day
  one; disabling removes exactly what the plugin added. Off by default. (#95, #96)

## [1.5.1] - 2026-08-25

### Fixed

- **Deleting a document on your reMarkable now stops it from syncing.** Moving a tagged document
  to the device's trash only re-parents it; its tags stay in place until the next cloud sync wipes
  it for good. The plugin kept reading those tags, so the document's notes came back on every sync
  — even after you had deleted them from the vault by hand. A document in the trash now counts as
  deleted: its notes are left alone in your vault and their index rows are retired, exactly as if
  the document had vanished. A document inside a trashed folder counts too. (#91)

- **One highlight is now one digest entry.** A marker stroke drawn across several lines of a book
  or PDF arrives from the device as one run per line, and the digest used to print it as one entry
  per sentence it crossed — a four-line highlight became three entries. The runs of one gesture are
  now rejoined by their shape on the page, so the digest shows the one passage you highlighted,
  with one page reference. (#92)

- **A quote no longer prints its ending twice behind a stray quotation mark.** Closing punctuation
  now stays with the sentence it ends, on both sides of a sentence boundary. Before, a highlight
  ending in a parenthetical could appear twice — once as context, once as its own entry opening
  with a stranded `”`. (#92)

- **The handwriting clip now shows the paragraph, not just the line.** Opening the picture behind
  a margin note used to show only the strip of prose level with the ink. The clip now spans the
  paragraph the note sits beside — including in books, which separate paragraphs by first-line
  indent rather than by spacing — so the context the note is about is in the picture. (#92)

## [1.5.0] - 2026-08-25

### Added

- **Pro: sync straight from your reMarkable, without the reMarkable cloud.** The plugin can now read
  your tablet directly over USB or Wi-Fi, so a sync no longer depends on a cloud API that reMarkable
  neither documents nor promises to keep. Settings gained two rows for it: *Sync from*, and what to
  try when that source is not reachable.

  **Switching between the two costs nothing.** The direct connection computes the same content
  hashes the cloud does, so a vault that already synced through the cloud keeps its whole index:
  nothing is re-rendered, nothing is transcribed a second time, and a failover in either direction is
  invisible in your notes.

  Pairing asks for the root password from your tablet's *Settings → Help → About →
  Copyrights and licenses* screen. It is used once, to install a key for this vault, and is never
  stored. The tablet's host key is shown to you and pinned; if it ever changes, the plugin refuses
  to connect and tells you why rather than reconnecting to something else.

  **On a Paper Pro or Paper Pure this costs a factory reset.** Those devices only allow SSH in
  Developer Mode, and turning it on erases the tablet — your notes come back from the reMarkable
  cloud afterwards, but the tablet shows a warning screen at every start from then on. If a tablet
  does not answer, the plugin spells this out rather than leaving you to find it. reMarkable 1 and 2
  need none of it; SSH is on by default there.

  Background syncs check whether the tablet is awake before starting, so a sleeping device is a
  quiet skip rather than a failed sync every night. Desktop only, like the rest of the plugin.

- **A book you read as an EPUB now syncs as the book.** Tagging one used to give you your
  handwriting on blank pages, with none of the text you wrote it on underneath — the plugin took
  anything that was not a PDF for a notebook.

  A reMarkable has no EPUB reader. It converts the book to a PDF on the tablet and reads that, and
  keeps that render beside the book. Tagged Sync now reads the same one, so a passage you swiped
  the marker across comes through as the quote it is, a sentence you underlined or circled with the
  pen does too, and each sits under the chapter it belongs to — named the way the book's own table
  of contents names it. The wording is taken from the EPUB itself rather than from the device's
  rendering of it, so a quote is the book's text and not an approximation of it.

  **One thing to know before you start, and it is the device's doing rather than the plugin's.**
  Changing a book's font, its size or its margins makes the reMarkable lay the whole book out again
  and rebuild that PDF. Measured on a real tablet: every mark survived — and every mark kept its
  exact position while the text moved out from under it, so a highlight that had covered one
  sentence covered a different one afterwards. Tagged Sync mirrors what the device holds and cannot
  put those marks back. What it does is say so: a book whose page count has moved since its notes
  were written is reported after the sync, and so is a note that comes back with fewer highlights
  than it had. Nothing else would flag it, because a quote you never marked reads exactly like one
  you did. So settle the font before you start annotating.

  Books already synced the old way are re-rendered on the next sync; nothing changes on your tablet.

### Changed

- **You now enter the transcription model yourself; the plugin no longer suggests one.** Every
  provider — Anthropic, OpenAI, Google Gemini, OpenRouter, Ollama — used to arrive with a model id
  already filled in. Those suggestions go stale: Google shut down `gemini-2.0-flash` on 1 June 2026,
  and until now the plugin kept sending it, so anyone who took the suggested value got a provider
  error that read like a problem with their API key.

  The plugin cannot know which models a provider still serves, so it no longer pretends to. The
  Model field starts empty and is yours to fill in from your provider's own list of current models.

  **If you never touched that field, you have to fill it in once** — transcription will otherwise
  stop with *"No model is set for this OCR backend — open the plugin settings and enter one."* and
  say so per sync rather than failing quietly. If you had already typed a model, nothing changes for
  you.

- **The status bar now shows how much of the sync is left, not where it is in a list.** It used to
  read something like `17/74`, which was the position in a walk through every document on your
  reMarkable — and most of those are skipped without any work at all, so the number raced through
  sixty in seconds and then sat still for minutes on the one page that was actually being
  transcribed. Neither number said anything about how long anything would take.

  A sync now counts the pages it is really going to work on before it starts, and fills a bar
  against that count, next to the name of the notebook it is on. The count is honest: a notebook
  filed under three tags is written three times, and the bar says so. While the work is being
  measured the item reads `checking 3 of 12 · Reading List`, naming each notebook as it is reached,
  so the wait before the bar appears is neither silent nor mistakable for a hang. Hover the item for
  the full name, the tag, the page within the notebook, and what is happening to it right now.

### Fixed

- **Your notes now land in the folder your vault really holds, and the plugin remembers them there.**
  On Windows and macOS, `media` and `Media` are one folder on disk but two different names to
  Obsidian's file list, so a tag or attachments folder typed in another capitalisation than the
  existing one used to fail the sync with *"Folder already exists."* (issue #73). Release 1.4.4
  stopped that error, and the sync then wrote into the folder on disk while recording the spelling
  you had typed — a path the plugin could not resolve again on the next run. The configured name is
  now resolved to the vault's own spelling before any note or attachment path is built from it, so
  what is written and what is remembered are the same path. On Linux, where the two names really are
  two folders, nothing is merged.

- **"Re-transcribe all synced notes" no longer offers to run where it would erase your transcripts.**
  On Windows and Linux the command was in the command palette even with *Apple Vision* selected —
  and Apple Vision only runs on macOS. Running it there re-fetched every notebook from reMarkable,
  got nothing back for each page, and **removed the Transcript section from every synced note**,
  then reported success.

  You could reach this without ever choosing Apple Vision on that machine: the plugin's settings
  travel with your vault through Obsidian Sync, so a Mac in the same vault selects the backend for
  all of them.

  The command now asks whether the transcription backend can actually run on this machine before
  offering itself, the same question the settings dropdown asks before greying an option out. If
  this already happened to you, running the command once on a Mac writes the transcripts back.

- **A note is no longer overwritten when a document you had removed comes back.** When a notebook
  loses its tag or leaves your reMarkable, the plugin stops tracking its note but leaves the note
  itself in your vault. From that moment it is an ordinary file: you can correct it, rename another
  note over it, or delete it. If the document later came back, the plugin wrote over whatever was at
  that path — without the usual check that the note is still the one it wrote.

  That check now runs for these notes too. A note you changed by hand is left alone and counted in
  the *"N notes were not updated because they were edited"* notice, exactly as it is during a normal
  sync. A note that is untouched is still refreshed, and one you deleted is still written again.

- **A licence server that stops answering no longer freezes the sync.** The plugin checks your
  licence before a sync that uses a paid transcription backend, and it waited for that answer
  without a time limit. A server that accepts the connection and then goes quiet — a bad connection,
  a proxy holding the request — left the sync running with nothing to show for it, the status bar
  spinning, and no way out but restarting Obsidian.

  The check now gives up after ten seconds and treats the silence the way it already treats an
  unreachable server: Pro keeps working on its last confirmed answer, and the sync carries on.

- **Two syncs can no longer start at once and write over each other's bookkeeping.** Pressing *Sync
  now* twice in quick succession — or confirming a *Re-transcribe synced notes* dialog that had been
  left open while a sync started in the meantime — could start a second run on top of the first.
  Both runs then wrote the same record of what is synced, and whichever finished second decided.
  Notes written by the other run could be left in your vault with nothing recording them, so the
  next sync wrote them a second time.

  The plugin already refused a second run, but it checked and then took a moment to make the check
  true, and a second press landed in that moment. It now claims the run in the same breath as
  checking, and re-checks after the re-transcribe dialog is answered rather than trusting what was
  true before it opened.

- **A notebook whose name matches a note you already have, except for capitalisation, now syncs.**
  Before this, if your vault held `Work/my notebook.md` and a synced notebook was called *My
  Notebook*, the sync stopped with *"File already exists."* — and it stopped again on every run
  after that, because nothing about the situation changed by itself.

  The plugin was asking the wrong thing. It asked Obsidian's file list whether the name was free,
  and that list treats `My Notebook` and `my notebook` as two different names. Your disk does not:
  on macOS and Windows they are one and the same file. So the plugin picked a name it had just
  proved was free, and the write failed on it.

  It now asks the same question Obsidian itself asks before writing, so a name that is really taken
  is treated as taken and the note gets a distinguishing suffix — `My Notebook (sync).md` — exactly
  as it already did for any other kind of clash. **Your own note is never touched.** On Linux, where
  two names differing in capitalisation really are two files, nothing changes at all.

  The same now holds when a *folder* happens to sit exactly where a note was going to go.

- **A notebook whose title contains an invisible character no longer breaks its own sync, forever.**
  Some titles carry a character that looks exactly like an ordinary space but is not one — a
  non-breaking space, say, which the title metadata of EPUB books carries very often. Obsidian
  quietly replaces such a character when it writes the file, but not when it looks the file up
  again. The result was a note the plugin wrote once and could then never find: the next sync
  concluded you had deleted it, wrote it a second time, and failed with "File already exists." on a
  path that looks identical to the one it had just asked for. Every following sync of that notebook
  failed the same way. The same held for a title in a different Unicode spelling of the same letters
  — "Bücher" written as "u" plus a separate accent.

  Titles are now put into the exact form Obsidian writes them in, and every path the plugin looks up
  is put into that form too — so a note that already exists under a rewritten name is simply found
  again. Nothing has to be repaired by hand, and no note is moved.

  Two smaller ones of the same family, both invisible outside Windows until now: a notebook whose
  title ends in a dot ("To do...") and a notebook called `CON`, `NUL`, `COM3` or one of their
  siblings. Windows refuses both outright. They are renamed on every platform, not only on Windows,
  so a vault shared between a Mac and a PC does not grow one note per machine.

- **Pointing a tag at a different folder now moves its notes there.** Changing a mapping in the
  settings — say `sync` from `Inbox` to `Reading` — left every note that tag had already written
  sitting in the old folder, and the next sync kept writing them back into it. Even deleting a note
  first did not help: it reappeared where it used to be. A sync now moves such a note into the
  folder the tag currently points at, keeping the note itself and the links to it intact, and a note
  you deleted is recreated in the new folder rather than the old one.

## [1.4.4] - 2026-08-23

### Fixed

- **An attachments or tag folder that already exists no longer fails the sync.** When the folder
  name in the settings differed from the one on disk only in a way the filesystem ignores —
  letter case, on Windows and macOS — the plugin's lookup missed it, the create ran into it, and
  every sync stopped with *"Folder already exists."*. An existing folder is now simply used. (#73)
- **A local vault name conflict is no longer blamed on the reMarkable cloud.** The error above
  surfaced as *"reMarkable's cloud answered in a way this plugin did not expect"*, sending users
  hunting an API problem that was a folder conflict in their own vault. Obsidian's own refusals
  now get a message that says the problem is local and points at the folder settings. (#73)

## [1.4.3] - 2026-08-23

### Fixed

- **A library item without a `parent` field no longer stops tag discovery.** The reMarkable cloud
  can send an item whose metadata omits `parent` (or stores `null` there) — rmapi-js's own types
  document the omission as meaning "root directory". The plugin rejected such an item with
  *"reMarkable metadata field "parent" was not a string"*, and because the whole library is listed
  in one go, that single item took down tag discovery and sync for the entire account. A missing
  `parent` is now read as the root folder, which is what it means. (#69)

## [1.4.2] - 2026-08-15

### Changed

- **The author's name in the plugin browser now opens the plugin's own site**,
  [taggedsync.com](https://taggedsync.com), instead of a GitHub profile. The README links it too.

## [1.4.1] - 2026-08-15

### Fixed

- **The Buy button led nowhere.** The checkout address shipped in 1.3.0 and 1.4.0 was a Polar
  checkout *session*, not a checkout *link*. Sessions expire, and this one had: both the button in
  the settings and the link in the README answered "Page not found", so nobody could buy Pro even
  if they wanted to. Replaced with a checkout link, which mints a fresh session per visitor and
  does not go stale.

## [1.4.0] - 2026-08-15

### Added

- **A tag on a folder now syncs everything inside it.** reMarkable keeps a folder's tag on the
  folder alone and copies it to nothing below, so a notebook sitting in a tagged folder used to be
  skipped. It is now routed exactly as if you had tagged it yourself — every notebook and PDF in the
  folder, and in the folders nested below it. Taking the tag off the folder, or moving it to another
  mapped tag, is picked up as well. Contributed by
  [@raghavpillai](https://github.com/raghavpillai).

## [1.3.0] - 2026-08-14

### Added

- **Tagged Sync Pro — €24, once.** Two things are now paid: transcription by a cloud model
  (Anthropic, OpenAI, Google, OpenRouter, with your own API key), and mapping more than one tag to a
  folder. Everything else stays free and stays free permanently: Apple Vision, a local server you
  run yourself, the downloadable local model, annotated PDFs, margin notes, and the one tag mapping
  that has always been there. **Nothing that worked yesterday is behind the new gate.**

  There is no subscription and no expiry — the licence is bought once and does not run out. It
  covers one person on up to 50 devices, at home and at work, and every future Pro feature is
  included at no further cost.

  **Try it for 14 days** from the plugin settings: one click, no key, no email, and nothing sent
  anywhere to start it.

- **The four cloud backends now ship to everyone**, locked rather than absent. Choosing one without
  a licence falls back to the best free backend and says so, instead of failing silently or hiding
  the option — you can see what Pro is before deciding whether you want it.

- **A licensed user can free a device slot themselves**, from a button in settings that opens their
  own page at Polar. A licence covers 50 devices and each vault counts as one, so a laptop you no
  longer have would otherwise hold its slot forever.

### Changed

- **The plugin now contacts one more host, and only if you own or are trialling Pro:** `polar.sh`,
  to check the licence. It is called only when a paid feature is used, at most once every 7 days,
  and it carries the licence key, this vault's activation id and a public organization id — no email
  address, no vault name, no note content. **A free user never causes this call.** If it cannot be
  reached, nothing locks: the last answer carries, and after 30 days the settings tab says so while
  Pro keeps working.

- **The README no longer claims that transcription always happens on your own machine.** That was
  true while the cloud backends were not in the download; it is not true now, and the
  [Network use](README.md#network-use) section says exactly which backend sends what, and where.

- **The premium source is published.** `pro/` is in this repository under the PolyForm Strict
  licence — readable and auditable by anyone, with commercial use granted by
  [LICENSE-COMMERCIAL.md](LICENSE-COMMERCIAL.md). The plugin is one build and one `main.js` again,
  so store updates reach paying users like everyone else.

### Fixed

- **Three free backends would have disappeared for everyone.** The premium entry point had stopped
  registering the local-server backends (Ollama, LM Studio, custom) — the only transcription a free
  Windows or Linux user has. It never reached anyone because no premium build was ever released;
  the merged entry point registers all four.

## [1.2.0] - 2026-08-13

### Added

- **The notes you write in the margin of a PDF now arrive in the digest**, switched on under
  Settings → Handwritten notes. They are off until you say otherwise: transcribing handwriting is
  work your machine does per note, and it is your own hand, so nobody's vault fills up with it
  unasked.

  Each note is transcribed where a transcription backend can run, and printed where it was written —
  under the section heading it sits in, or beside the sentence it points at, with a link to its
  page.

  **And you can look at the handwriting itself.** In the corner of every entry sits a small eye that
  draws the strip of page the note sits on, out of the PDF the note already embeds. It appears when you press
  it and not before, so a note with thirty margin notes costs nothing to open — and **no image is
  ever written to your vault**. What you see is the page: the printed text the note was written
  beside, with your own ink on it.

  A note whose handwriting could not be transcribed says so in words rather than standing empty, and
  keeps its anchor and its page link. If the PDF has moved out of the vault, or the page is gone, the
  entry says that too — where you are reading, not only in the console.

- **An article you send to the device now arrives as a digest, not as a transcript of itself.** Send
  a web page over with the "Read on reMarkable" Chrome extension in notebook mode, or write on a page
  with the Type Folio, and the device stores that text inside the notebook. The plugin used to treat
  the whole page as handwriting: it took a picture of the printed article, sent it to be read back
  letter by letter, and wrote the result into your vault. Your own four words of ink sat somewhere in
  21 000 characters of guessed-at text.

  Such a page is now read as what it is — a document with your marks on it. You get the passages you
  highlighted, quoted with the sentence around them, under the article's own section headings, and
  your handwritten notes beside the lines they were written next to. On the page this was measured on:
  10 KB of digest in place of 21 KB of transcript, and nothing of the article's text transcribed at
  all, because it was already text.

  A notebook you wrote by hand is untouched and still gets its transcript. So does a page carrying
  only a typed line or two — the digest is for a page whose text is a document, and the difference is
  measured from the text itself, not from what kind of file the device calls it.

### Fixed

- **Text you highlight in a notebook is in your vault now.** A page whose text was typed rather than
  carried by a PDF — an article sent over by the "Read on reMarkable" Chrome extension, or anything
  written with the Type Folio — lost every one of its highlights: they were read from the file in a
  form the plugin refused, and each one was quietly dropped. On the page that brought this to light,
  53 of them. They are drawn again, and every affected note is re-synced once.

- **A passage you swipe the marker across is quoted too.** The device stores two different things
  under one gesture: tap a word and drag the selection, and it records *which words* you marked;
  take the marker and drag it across the line freehand, and it records a stroke that knows nothing
  but its own shape. The first has always been in the digest. The second was drawn on the page and
  named nowhere — you marked a sentence and the note had no entry for it.

  It is read now, as an underline already was: the words under the swipe, quoted with the sentence
  around them. A dab of marker too short to be aimed at anything is left alone, and a swipe that
  lands beside the text rather than on it stays what it always was — ink on the page.

- **A mark that stops in the space after a word no longer takes the next word with it.** Widening a
  mark out to whole words counted the space it ran into as a word begun, so `context engineering.`
  came through as `context engineering. Building`.

- **The pictures on a page are in your vault now.** An article you send over keeps its
  illustrations, and the device shows them; the plugin left a blank gap where each one should be, on
  every page it has ever rendered. It reads them now — and so does any notebook page you put an
  image on yourself.

  The pictures are files of their own on the device, so a page that has one takes them along: an
  article with large diagrams makes a heavier attachment than it used to. A picture that cannot be
  fetched leaves the gap it always left, and costs the note nothing else.

- **The highlights on an article you sent over sit on the words you marked.** The Chrome extension
  opens such an article with one invisible character the device draws nothing for. The plugin was
  charging it the width of a letter, which pushed the last word of the paragraph's first line onto
  the second line — and from there every word of the paragraph stood one word to the right of the
  yellow drawn over it: you marked "context engineering" and the page showed the mark over
  "minence: context engine". The character now costs what the device charges for it, nothing, and
  the paragraph breaks line for line as it does on the device. What the digest quoted was right all
  along; it is the page beside it that was out of step.

- **A note written down the margin arrives as one note.** Several lines standing in the margin as a
  block used to become one entry per line — each transcribed separately, each anchored somewhere of
  its own, a single sentence torn into four. They are now read as the one note they are: one entry,
  one transcription, one strip of page to look at. Only in the margin: over the printed text a note
  spanning two lines still becomes two entries, because there two notes written across each other
  look exactly like one paragraph, and joining those would silently glue two thoughts together.

- **Handwriting written beside a page is no longer cut off at the paper's edge.** The reMarkable does
  not stop the pen where the paper stops: zoom a PDF out and you can write in the space next to it,
  and that ink was landing outside the page the plugin built, so it was drawn nowhere. Such a page is
  now drawn a few percent smaller, so that everything you wrote fits on it and the margin note is in
  your vault whole; every page you kept inside the paper is untouched, at its own size. Every
  PDF-backed document is re-synced once for this — measured on a real annotated paper, one page in
  twelve was losing ink this way, one of them a whole sentence.

## [1.1.0] - 2026-08-10

### Added

- **Windows and Linux can transcribe handwriting now**, for the first time since the plugin
  shipped. Point the plugin at a local AI server you run yourself — **Ollama**, **LM Studio**, or
  any other server speaking the same API — and it sends each page there and gets the text back.
  Nothing leaves your machine, there is no account and no key, and it works on **every** system,
  including Windows on x64 where nothing else does.

  Until now the backend list on those systems had nothing selectable in it: Apple Vision is macOS
  only, and the downloadable local model needs Apple Silicon or Windows on ARM. Notes synced with
  the handwriting picture and no text, and that was the end of it.

  **You choose the model.** The plugin fills in the address for Ollama and LM Studio and asks you
  which model you loaded; it checks that the model can actually read images and says so if it
  cannot. As a starting point we measured **Qwen2.5-VL-7B at 7.6 % character error**, about three
  times more accurate than Apple Vision — though we measured it running the model directly rather
  than through one of these servers, so your result may differ.

  Two honest limits: you have to install and start that server yourself, and it uses your machine's
  memory and battery while a sync runs — so background syncing with it asks first. If the server
  is not running, settings tells you, and a sync says so at the end instead of quietly producing
  nothing. The same goes for a server that answers and refuses: whatever it said — LM Studio's "no
  models loaded", a model name it does not know — is repeated back to you at the end of the sync.
  And until you name a model, settings says so plainly and a sync stops rather than letting the
  server transcribe with whichever model it happens to have loaded.

- **You can stop a sync that is running.** Click the turning icon in the status bar and confirm, or
  run **Stop sync** from the command palette. It works on every kind of run — a manual sync, an
  automatic one you never started, and **Re-transcribe all synced notes** — and there was no way to
  do it before: once a sync began, it ran to the end.

  It stops **safely rather than instantly**: the note being transcribed right now is finished first,
  so on a large notebook with the local model this can take a moment. The status bar says
  `stopping…` while it winds down. Everything already written is kept, and the next sync carries on
  from where it left off — no duplicates, and nothing is left half-written.

- **A local AI model you can switch transcription to**, on Apple Silicon Macs with 18 GB of memory
  or more and on Windows-on-ARM PCs with 24 GB or more. It reads handwriting about three times more
  accurately than Apple Vision and keeps your headings and lists, and it runs entirely on your
  machine — no account, no key, nothing sent anywhere. **It is never a default**: a fresh install
  downloads nothing, and Apple Vision stays the default on macOS.

  It is a real cost, stated before you agree to it: **5.5 GB of model files plus a 12 MB program**,
  checked against a published SHA-256 before anything runs, roughly 15 seconds a page against
  Vision's 0.4, and about 14 GB of memory while it runs. **The first pages after the download are
  far slower than that** while your system indexes 5.5 GB of new files, which settings now says
  rather than leaving you to discover it; it settles by itself. **The download picks itself up when the
  connection drops** — it keeps what it already has and carries on, and only gives up if several
  attempts in a row get nowhere. Settings has a button to delete the whole thing again — which you will need, because it lives
  outside your vault and uninstalling the plugin does not remove it.

  It also misreads *differently*. Vision's mistakes usually look broken on the page; this model
  writes its mistakes as fluent text. Check anything that matters against the handwriting.

  Windows on x64 and Linux do not get the option, and settings says so on the machine itself.
- **Text you typed on the device now appears in the transcript**, in the right place between the
  handwriting around it. It is taken from the file exactly as you typed it — never read off an
  image — so it cannot come out misspelled. It was missing entirely before: transcription reads a
  picture of your ink, and typed text is not ink.
- **Underlining or circling a sentence in a PDF now quotes the words it points at**, exactly like a
  marker highlight does. A passage you marked with the pen instead of the highlighter used to reach
  your vault as nothing at all. It goes through no transcription, so Windows and Linux get it too —
  and a mark on a page whose text the plugin cannot read is still left out, as before.

### Changed

- **The transcript now tells you which page each part came from.** A long notebook used to arrive as
  one unbroken wall of text — a 29-page notebook gave you 29 pages of handwriting with nothing
  marking where one ended and the next began. Every page that produced text now gets its own heading
  that links straight into that page of the embedded PDF, so you can read a line and jump to the
  handwriting behind it.

  Pages with nothing on them stay out of the way: instead of a heading each, they are named once at
  the end — *No text on pages 2–6, 9–29.* A page that could not be read says so on its own page,
  because that is something you can act on.

  **Notes you have already synced keep the transcript they have.** The new format applies as each
  note is next synced. To convert everything at once, run **Re-transcribe synced notes** from the
  command palette — it tells you the cost before it starts.

  A trade-off worth knowing: a notebook with text on every page now puts one entry per page in
  Obsidian's outline pane. That was the price of being able to navigate to a page at all, and it
  seemed the better half of the deal.

- **Cloud transcription sends one page per request instead of the whole notebook at once.** This is
  what makes the page split trustworthy rather than a request the model could ignore, and it fixes
  two older problems on the way: a long notebook could exceed the response limit and come back
  truncated while still reporting success, and a local Ollama server could not fit a whole notebook's
  images in its default context at all. A page that hits a provider's rate limit is now retried
  before it is given up on. Expect a few percent more input tokens — the page images themselves cost
  the same either way.

- **The status bar icon turns while a sync is running.** A long page could sit on the same
  "3/8 · Meeting" for minutes with nothing to say whether the sync was working or stuck. The icon
  now spins for as long as there is work — during a sync and during **Re-transcribe all synced
  notes** — and stops on the check or the cross. If your system asks for reduced motion, it stays
  still.
- **Handwriting is transcribed noticeably more accurately.** Ink was drawn far too thin in the
  image handed to Apple Vision — two to nine times thinner than you wrote it — and a hairline is
  what its layout pass declines to call text. Writing that still comes back with nothing over it is
  now read a second time on its own. Over a ten-page corpus with hand-corrected ground truth,
  character errors fall from 31.6% to 26.1% and the share of lines found rises from 72% to 80%, in
  about the same time per page.
- **Existing notes keep the transcripts they have.** Run **Re-transcribe all synced notes** to redo
  them with the better transcription — the command now says so. It is the only thing that can spend
  an API quota, so it stays your choice.
- The diagnostics block reports which Apple Vision revision your Mac ran, and how much writing it
  refused to read at all. Nothing is sent anywhere; you copy it and paste it into a bug report.
- The **Highlights** section is no longer a stack of quote boxes. Each page is a heading that links
  into the PDF, with your highlights as a plain list under it — the same boxless look the digest has.
  Nothing about the highlights themselves changes.
- A synced note now says at the top that it belongs to the plugin: a collapsed callout,
  "Generated by Tagged Sync — do not edit". The sync markers around the note are HTML
  comments, so nothing in Reading View used to show where your own writing was safe. The
  opening marker is gone with it — the callout says what it said, and one line of comment
  clutter in Live Preview goes away.
- Text typed **above** the callout is no longer overwritten. It used to fall outside the
  managed block, so a sync replaced it without a word; now it counts as an edit, and the
  note is left alone and reported like any other.
- **Your own writing now belongs in a note of your own**, linked to the synced one, instead
  of below the sync block. New notes no longer offer that area. Anything you already wrote
  there stays exactly where it is and is still preserved on every sync — nothing to move.
- **Every synced note is rewritten once** when you update, to add the callout. Notes are
  unchanged otherwise, but the whole vault touching at once is visible if you run git or a
  cloud sync over it.
- The notice for skipped notes no longer points below the sync block; it explains that
  Tagged Sync only rewrites notes it wrote itself.
- A digest section heading now carries the section number the page shows, so `Introduction`
  reads `1 Introduction`. Many papers leave the number out of their PDF bookmarks, which is
  where the digest takes its headings from.

### Fixed

- **A mark could be quoted from the middle of a word.** Where a line break splits a word across two
  lines — which is every second line of a two-column paper — a mark under the second half quoted
  from where the break fell: `accumu==lates both environment observations.==` instead of
  `==accumulates both environment observations.==`. Marks now widen to whole words after the line
  break has been closed up, not only within each line. Text your tablet recorded itself is left as
  it is; the change is to the marks the plugin works out from the shape of your ink.
- **A pen mark the digest could not place now says so.** An underline drawn a little too low, one
  struck through the line rather than under it, or a mark over a patch the PDF has no text for is not
  recognised as a mark — and with margin notes off, it reached your vault nowhere at all and nothing
  said why. The sync now reports it with the page number, so you can look. The mark was never lost
  from the embedded render, and still is not.

- **Highlights on a page full of figures could start quoting from the middle of a sentence.** The
  digest measures a page's line spacing to work out where a line of text begins and ends, and a page
  of charts made it read the axis labels as text lines — a third of the real spacing.
- **A sync interrupted partway through a notebook could duplicate its notes.** The plugin recorded
  what it had done once per notebook, but a notebook with several mapped tags — or many tagged pages
  — is several notes, and quitting Obsidian in the middle of one left the notes already written
  unrecorded. The next sync would not overwrite a file it no longer recognised, so it wrote a second
  copy beside each of them, and they never healed. It now records each note the moment it is written.
- **A re-transcribe that did not finish could silently freeze the notes it had already rewritten.**
  Refreshing a transcript changes the note, so the plugin's record of it has to change too — and that
  record was only saved once the whole run finished. If it did not, every note already refreshed
  looked hand-edited on the next sync, and the plugin will not touch a note you have edited. They
  would have stopped updating for good, with nothing to say why. The record is now saved per note.
- **The OCR settings claimed your pages go over the network when they did not.** On a Mac where the
  local model can run, the backend description said that transcription providers send each page to
  that provider using your own API key — true of neither backend that build could run.

## [1.0.9] - 2026-08-09

### Fixed

- **A single old notebook could stop the whole plugin working.** **Discover tags** and **Sync now**
  both failed with "reMarkable's cloud answered in a way this plugin did not expect", and no tag was
  ever found. reMarkable stores four leftover fields from an older version of its sync on every
  document, and on some older documents it sends them as `null` rather than leaving them out — which
  the library this plugin reads the cloud with rejected. The document list is fetched in one go, so
  one such document failed the listing for the entire account. The plugin never reads those four
  fields, and now treats them as absent.

## [1.0.8] - 2026-08-03

### Fixed

- Annotated pages in large documents could fail to render and were skipped during sync
  (console error `ValidationNotEqualError: not equal, expected [84], but got [0]`). The
  parser misread a scene-tree block whose ids grow with document size; it no longer decodes
  that block at all, since the sync never uses it.

## [1.0.7] - 2026-08-03

**Renamed:** The plugin's display name is now **Tagged Sync for reMarkable** (previously
"reMarkable Tagged Sync"). This is trademark hygiene only — "reMarkable" is a trademark of
reMarkable AS, and the new name makes clear this is an unofficial, community-built plugin.
Same plugin, same features, nothing to do on your side; updates arrive as usual.

Also ships the store-scorecard cleanup: 341 automated-scan findings down to the 8 deliberately
deferred settings-API notices (analysis in `.scratch/store-scorecard-fixes/`).

### Changed

- Display name renamed to "Tagged Sync for reMarkable"; the store description now carries an
  "Unofficial; not affiliated with reMarkable AS." note, and the README leads with a trademark
  disclaimer. The plugin id is unchanged, so existing installs update in place.
- The generated rmv6 parser is now post-processed by `generate:kaitai`: emitted as ESM
  (no UMD `require`/`define`), deduplicated `_io__raw_body` declarations, unused loop
  counters removed, and a scoped `eslint-disable` pair for the type-aware `no-unsafe-*`
  rules with the rationale inline.
- `src/shims/setimmediate.ts` uses `window` instead of `globalThis`/bare `setTimeout` for
  popout-window compatibility.
- Local ESLint now mirrors the store scanner's `no-unsafe-*`-on-`.js` overlay, so the lint
  ratchet counts what the store counts (baseline lowered 22 → 8).

### Added

- `CONTRIBUTING.md` (store scorecard hygiene finding), including the clean-room rule for
  the rmv6 parser.

## [1.0.6] - 2026-07-29

Fixes from the Obsidian community-store review.

### Changed

- The reMarkable connect field describes the one-time code instead of showing a lowercase
  example.
- The background-transcription description no longer refers to the "Sync now" button by name.

### Fixed

- The plugin bundle no longer creates `<script>` elements or calls `new Function`. These came
  from a compression library bundled inside the reMarkable cloud client, not from this plugin's
  own code, and were the reason the store review rejected 1.0.5. The library is now built from
  source with those two polyfills replaced, and the resulting sync output is byte-for-byte
  identical.
- Requests are resolved correctly when given a `Request` object rather than a URL string. This
  never happened in practice, but it would have failed as a malformed URL rather than as anything
  readable.
- Apple Vision transcription now fails with a clear message instead of hanging forever if the
  helper process cannot be given input.

### Added

- The README now states that the clipboard is written but never read, and that the folder list is
  read only to fill the tag-routing dropdown.

## [1.0.5] - 2026-07-28

### Fixed

- Fixes the OCR backend hint on Windows and Linux: the settings screen no longer prints "Apple
  Vision: flat text only, no headings or tables." on systems where Apple Vision is not selectable.

## [1.0.4] - 2026-07-28

Fixes from pre-submission review of the community-store release.

### Added

- The status bar shows theme-consistent icons instead of raw text glyphs. This release adds a
  `styles.css` asset.

### Changed

- Synced notes are written with `vault.process()` so background writes merge safely with open
  editors; settings text field saves are debounced.
- Notices drop the "Tagged Sync: " prefix.
- `minAppVersion` is now 1.5.7 (for `getFileByPath`/`getFolderByPath`).

### Fixed

- The plugin no longer replaces the app-wide `fetch`. The CORS workaround for the reMarkable
  cloud API is now compiled into the plugin bundle at build time, so it cannot affect Obsidian
  core or other plugins. Request bodies of all types the plugin sends are forwarded faithfully,
  and 204/304 responses no longer error.
- The attachments folder setting is normalized with `normalizePath()` and falls back to the
  default if a `.`/`..` segment could point outside the vault.
- On-launch auto-sync waits for `onLayoutReady` before its startup delay.

## [1.0.3] - 2026-07-28

### Added

- **Sync to the vault root.** Tag mappings can now target "Vault root", so a brand-new empty
  vault no longer shows "No folders exist in your vault yet" for every discovered tag.
- **Configurable attachments folder.** The vault folder for rendered PDFs can be changed in
  settings. The default (`tagged-sync/attachments`) is unchanged, and already-synced files stay
  where they are.

## [1.0.2] - 2026-07-28

### Fixed

- Notes synced without transcription (backend Off, or on Windows/Linux where Apple Vision is
  unavailable) no longer contain an empty "## Transcript" section. The "Re-transcribe all synced
  notes" command is hidden when the active backend produces no text. Enabling a backend later
  grows the section into existing notes via re-transcribe.

## [1.0.1] - 2026-07-28

### Fixed

- Adding or changing a tag mapping now triggers a sync even when nothing changed on the
  reMarkable side. Previously the plugin reported "up to date" until the device contents changed.

## [1.0.0] - 2026-07-28

### Added

- Initial release. Sync tagged reMarkable notebooks into Obsidian as searchable Markdown notes,
  routed to folders by tag.
