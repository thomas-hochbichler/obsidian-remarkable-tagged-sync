# Actions from signs

Status: agreed with the user on 2026-12-26 and 2026-12-27, reviewed by two models on 2026-12-27,
cut to tasks with tags the same day. Not built. The test-page measurement passed; the questions
from the review were answered the same day.

## Problem

People write tasks, appointments and follow-ups by hand during meetings, then manage their work
somewhere else. Tagged Sync brings the page into the vault as a transcript, but a task on page 4
stays text: Obsidian cannot query it, remind about it or show it in a calendar.

The trigger was a Reddit thread (r/RemarkableTablet, 2026-12) asking for exactly this, in which
the maintainer said the feature is in the works. The competitor research of the same day (research
note "Task, event and follow-up extraction from handwritten pages") found no tool that reads
bullet-journal signs from reMarkable pages and writes the items into an Obsidian vault in a format
Obsidian plugins can query.

Two facts shape the solution:

- Today the signs do not survive transcription. The transcription prompt knows checkboxes only,
  and Apple Vision (the macOS default) returns flat text without any sign.
- A synced note that the user edits stops updating. Ticking a task in Obsidian would freeze the
  note.

## Solution

### Sign table

A table of signs in the plugin settings, under the Actions switch. Each row has three parts: a
sign the user draws (at most three characters), a kind (open task or done) and an optional tag.
Every item is a task in the Tasks format; a tag is how a user adds a meaning of their own, for
example "! → open task → #wichtig" or "@ → open task → #followup".

The plugin ships a default that the user can change:

| Sign | Kind | Tag |
|---|---|---|
| • | open task | — |
| X | done | — |
| ○ | open task | `#event` |
| ☐ | open task | — |
| ☑ | done | — |

A sign that is not in the table gives no item. Moved tasks (`>`, `<`), notes (`—`), struck-through
lines and unsigned lines therefore need no meaning of their own. Follow-ups are no built-in meaning,
because a follow-up and a task are not clearly apart for every user: "• @Ben …" is an open task,
and `@Ben` stays in its text.

The two boxes joined the default on 2026-12-29, for drawn and printed checkboxes alike. A table
saved before that gets them once, the user's own too (decided by the user on 2027-01-02, after tasks
beside boxes were missing in a vault whose table had been changed; before, such a table was left
alone). A box row the user has keeps its meaning, and an emptied table stays empty. With a box in the
table, the transcript shows such lines as `☐ text` and `☑ text` rather than Markdown checkboxes, so
Tasks lists each task once, from the Actions section, where ticking is safe. Without a box in the
table, drawn boxes stay Markdown checkboxes, exactly as today.

While Actions is on, the transcription prompt for handwritten pages names the measured list of
common signs plus the table's own, so the signs stay in the transcript in a fixed form (the sign in
place of the list marker). The prompt names the common signs even when they mean nothing: cut to the
table's signs, it lost signs in the measurement. While it is off,
pages are read with today's prompt word for word, so nobody's transcripts change unless they ask
for the feature. The digest of a PDF never gets the extended prompt: the tasks on its pages are read
in a pass of their own ("PDFs, books and articles" below). Free users see the table locked, with a sentence on what it does in Pro.

### What the page's template prints

A page's ink is only half of a filled-in form: the checkbox beside a task is part of the template. So
a page read for Actions is shown to the reader with its template drawn behind the ink, whatever the
template is. No keyword and no rule stands for a single template.

- A template installed in the account (from Methods, or the user's own) is fetched from there and
  drawn by the plugin: lines, shapes and text. The tablet's built-in templates are in its firmware
  only, so the plugin has drawings of its own for the common ones, measured in the PDFs reMarkable's
  app exports. The reader is shown the checklist and the planners. A page on another built-in template
  is read with its ink alone, as is a page whose template cannot be read. If the cloud does not answer,
  the page waits for the next sync.
- Dot grids are left out: they cost dates in the measurement. Lines and grids did no harm and no good,
  so the built-in lines, margins, grids, dots and Cornell are drawn in the PDF only.
- Only such a page gets three more sentences in the prompt, on printed forms. They are no part of the
  prompt recorded for a page, so no page already synced counts as read with an earlier table.
- An empty box with nothing beside it is left out of the note.
- An item below a printed heading gets that heading as a tag, after the tag of its sign. The heading is
  found by geometry: the template says where it is printed, the scene where the ink is. No rule names a
  template. A model asked to copy the headings left them out by chance.
- So such a page is read one field at a time, and the plugin writes the heading over each answer. A field
  is a printed heading with ink under or beside it. A page with more than twelve fields, or with typed
  text on it, is read whole; a heading the reader copies there counts the same.
- A stray dot alone is no field. The dot of a letter goes with the writing it is closest to.
- A heading that asks for a day or a time, an hour, a single letter and one of more than five words give
  no tag. Nor does a heading the writer wrote: it is no part of the form.
- The field printed for the page's date or deadline is where that day is read first, and only its numbers
  count there, whatever mark was read between them.
- Apple Vision, notebook pages read without Actions, margin notes and pages added to a PDF get no template.
  The synced PDF shows it only with *Notebook background* (Pro) on, a switch of its own that is off at
  first and works without Actions too.

### PDFs, books and articles

A page to write on gets a transcript, as a notebook's page does, and a page to read keeps its digest. Actions
adds a block below them, also when *Your notes on PDFs* is off.

- **The transcript of a page to write on is not a part of Actions**: it comes with *Your notes on PDFs*, with
  Actions off and in the free version too. A digest anchors a note to the text it was written beside, and
  such a page prints none, so it tore the page into single notes. The page is read once, for the transcript
  and the tasks. The highlighter's marks and underlined words on it stay in the digest.
- What tells the pages apart is the rule below, and no language model: a model is shown the ink alone and
  not the print, it costs a request, and it could change its mind from one sync to the next.
- **Zotero and Readwise get one note for each page to write on**, with the transcript's words, as for a page
  added on the tablet. The single notes they had are replaced by it. An unread page is handed on as
  unread, so nothing is taken away for it.
- A page to write on that cannot be read keeps the text the note has. A note whose handwriting still stands in the
  digest stays as it is until its pages can be read.
- **A margin note of a page to read that is a task stands under Actions alone.** The digest holds what the reader marked
  and thought; a task there would be the same line twice, in two readings, one of which no tick reaches. A
  notebook's transcript keeps its lines, as it is the whole page. So does a page added on the tablet.
- The digest and Actions are read separately, so a note is matched to the tasks of its page by its words:
  at most a third of the letters apart, no number the task lacks, and no words where the task has none.
  One note may be several tasks, and up to three notes below each other the rows of one. Each task goes
  to the closest. In every doubt the note stays: a line shown twice is a flaw, a thought gone is a loss.
- What the block holds decides, by the words the page gave: ticked and reworded tasks keep their note away,
  a deleted one lets it back at the next write. Zotero and Readwise get every note, as they have no Actions.

- **A page to write on** -- a planner, a form, a lined page -- is read like a page of a notebook. All its
  handwriting counts, its printed boxes give lines their box back, and its printed headings become tags.
- **A page to read** -- of a book or an article -- is read only with the option *Actions in books and
  articles*, off at first. Then a sign in the margin makes a task, and a note without a sign stays a
  note. The highlighter and the pen's marks on printed words are left out before the page is read. A
  row without a sign goes on from the task above it, as a margin is too narrow for a line; a blank line or
  a heading ends the task.
- A page is one to read when it prints four lines of at least five words, each closely below the one
  before. In Chinese and Japanese, written without spaces, two letters count as a word. When at least half of twenty pages, taken from the whole PDF, do so, its other pages belong to a
  book too. An EPUB is a book, and so are a scan and a page whose print cannot be read: neither shows where
  its boxes are.
- A page added on the tablet is a page of a notebook, in a book too.
- The reader is shown the ink alone. What the PDF prints is known to the plugin only, by geometry: shown
  behind the ink, the print made the reader lose signs. So nothing the PDF prints goes to a cloud
  provider in this pass.
- A month, a date, and a title that fits anything ("Notes", "To do", "Tasks", "When", "Done") give no tag,
  in a notebook's template too.
- The row records each page with the hash of its ink. A page whose ink did not change is not read again,
  so a new line in a planner of 300 pages costs one page.
- Nothing in this pass can cost the note. A page that cannot be read keeps its tasks, is reported, and is
  tried again. A page the reader refused is tried again by itself only where the digest read nothing: a
  retry reads the digest again too, and would bill a cloud provider for every note of the PDF each time.
- PDFs already synced are not read when Actions or the option is switched on. They give their tasks at
  their next change, or with "Re-transcribe this note".

### Actions section (Pro)

With one global Pro switch "Actions", off by default, every handwritten page note with at least
one marked item gets one section "Actions", after the transcript: the note reads the embedded PDF,
the transcript, then the Actions; each item links to its page,
and the heading is the user's to set. The section is a self-contained block with its own markers,
so a later note template can place it anywhere. It
lists the open and done tasks, with their tags, read from the signs in the transcript.

- Lines are written in the Tasks plugin's emoji format with a resolved due date (year, month and
  day). What other plugins (Reminder, a calendar feed plugin) do with them is stated only as far as
  checked at build.
- A check-back needs no sign of its own: an open task with a date ("• Prüfe SEO Ergebnisse am
  31.12.") gets a due date, so Tasks shows it as due and Reminder alerts that day.
- An event is an open task with the tag `#event` and its date, so an ICS feed plugin can show it in
  a calendar. A written time stays in the text. The README's overview query leaves events out, so
  past events do not pile up as overdue.
- The item keeps the words as written, date words included, so a wrongly resolved date stays
  visible next to the words it came from.
- Moved tasks (`>` and `<`) give no item. Tasks counts an unknown checkbox status such as `[>]` as
  open, and the moved task appears again where it was carried to.
- A line without a sign gives no item. The plugin never guesses tasks from sentences. The reading
  itself can still miss or misread a sign; the settings and the README say so, with the measured
  rate, and tell the user to check the items against the page.
- An overview across all notebooks is a Tasks query that the README shows, ready to copy. The
  plugin writes no central note and nothing into daily notes.

### Ticking

A task can be ticked on the tablet (the done sign) and in Obsidian. A tick made in Obsidian inside
the Actions section, including the done date the Tasks plugin adds, does not count as an edit of
the note, and the next rewrite of the note keeps it. Done wins, from either side. A tick in
Obsidian does not reach the tablet. The note's "generated, do not edit" notice gains one line, which
says what is safe under Actions and that any other edit stops updates.

Deleting a task line under Actions is no edit either (decided 2026-12-28): it says "this task is
done for me", open or ticked, because a tick made and deleted between two syncs cannot be told from
an open line deleted. The task stays out of every later write while its page shows its words, or
words a letter or two off; once a reading of its page lacks them, or the page is gone, it is
forgotten. Adding a task line is still an edit. Deleting the whole note deletes no single task: when the
note is written again, its tasks are listed again.

### Changes made in Obsidian or a task app

Asked for by the user on 2026-12-29 (#316): the tasks have to work with a task app such as Todoist, both
ways. The plugin's own connection to Todoist is a spec of its own ([Todoist connection](todoist-connection.md)).
For every other app it lets another plugin work on the lines, and
keeps what that plugin, Tasks or the user puts there. Until then an id on a line stopped the note.

- **Everything added to a line stays on it**: an id in any form, a tag, a link, a priority, a block id,
  words behind the page link. So do the lines indented beneath a task, such as Todoist's comments. The
  id matters most: a task app takes a task whose id is gone for deleted. A comment that holds a due date
  is no id, as every task due that day has the same one.
- **Words changed in the note win until the line changes on the page** (decided by the user), so a
  misreading can be corrected for good. A line read a letter or two off has not changed.
- **A due date moved, added or taken off in the note wins until the page names another day** (decided by
  the user). A date a plugin wrote in another form or place is written as `📅` behind the tags, where
  Tasks reads it.
- **The plugin's own tags follow the page**, except one the user took off.
- **The page link comes back** when a new title from the task app leaves it out.
- **A line written on or partly rewritten on the tablet stays the same task**: the same page, each the
  other's one likely match, and one going on where the other ends or at most a third of it different.
  The page's words replace the old ones. Never for a ticked task, as its tick would hide the new words.
- **An open task erased on the tablet goes**, and the task app then deletes it. One with lines beneath it
  stays, as those are the user's.
- **A line that is none of the written ones is an edit.** A changed line is recognised by its id, its
  words, its nearest words, or its place between its neighbours. Where none of that tells which task it
  is, the note is left alone.
- **A tag for every task** can be set, for the app that looks for one. It comes after the tag of the sign
  and of the heading. Default: none.
- **A new note with tasks is written twice**, as a task app's plugin may only look at notes that change.
- **The README names no plugin for Todoist** (decided by the user, 2026-12-30). Two were tested: Another
  Simple Todoist Sync 0.8.8 created and deleted the same tasks in a loop while the note was open in Reading
  view, and Sync Todoist 1.2.0 fills the lines with technical text.

### Readers

The settings show one of three answers for the current reader: measured (the managed 8B model),
not measured (the user's own server or a cloud provider with their key: it depends on the model;
offered, but marked so), or not available (Apple Vision, the smaller managed models). The README states the limit, and the
hardware the managed 8B needs, next to the feature and before the price.

### Switching on

When the user turns "Actions" on, the plugin asks once whether to re-read the handwritten pages
already synced: their count, an estimated time, that notes edited by hand are skipped, and how to
start the re-read later. On yes it starts that re-transcription itself; on no, only new and changed
pages get the section, and the section names the pages that were read while Actions was off.

A question not yet settled -- the reader could not do Actions at the switch, or a yes could not start
the re-read -- comes again at the next switch-on, or at the end of the next sync started by hand. Such
a sync that leaves no page to read again settles it. A note edited while the re-read reads its pages is
skipped too.

### When Actions stops for a note

With a reader that cannot do Actions, when Pro ends, or when the user switches Actions off, the
section stays as last written with a line saying since when it no longer updates, and ticking in
it stays safe. One rule for all three. A reader that cannot run for a while (the downloaded model
not ready yet, a server without an address) is no such reader: the section stays exactly as it is,
without the line. In both cases the links to pages that moved in the notebook move along, so a tick
stays with its page. When Actions runs again, the line goes. Only pages read with
the current prompt are listed anew; every other page keeps its lines as last written, open ones
too, until it is read for Actions again.

## Implementation decisions

- Built on a new branch from `main`. Taken from the Intelligence Engine branch: the sign table
  (its ticket 43 design, already confirmed by the user on 2026-10-14) and the date resolution.
  Not taken: Profiles, own templates, the item merge with a hidden base, proposals and the review
  dialog.
- Extraction is code over the transcript, not a second model call. A sign maps to a kind and a tag
  by the table; the rest of the line is the item text. A sign counts only with a space after it,
  except a sign without letters glued to a word (`@Ben`), which stays in the text; so "Xylophon"
  is no done task. A drawn X read as `x` or `×` counts as done.
- No global transcript version change: that would make users re-read whole notebooks behind their
  back. Each stored page records the prompt it was read with, and Actions come only from pages
  read with the current one. A change to a row's kind or tag needs no re-read. Each stored page
  also records the day the plugin first saw it.
- The transcript shows a sign as drawn (decided 2026-12-28): Markdown reads `# text` as a heading,
  `> text` as a quote and `* text` as a list, so on a page read for Actions the note writes a
  backslash before such a sign when it is in the table, and before `>` always, as the prompt keeps
  it. The backslash is the note's: a page read back from the note and the tasks come without it.
- One function writes the Actions block, on every path that writes a note: the sync, re-transcribing
  one note, and the switch-on re-read. Reusing an unchanged page gives an identical note.
- Dates count from a date written at the top of the page, else from the day the plugin first saw
  the page. A page synced before this version has neither, and its relative dates give no due date.
  An item without date words gets no due date; an invalid date gives none. A slash date such as
  "5/1" is read in the day order of the system's region (day first in Austria, month first in the
  US); the settings show the order found and let the user change it. German and English date words
  are covered, as in the Intelligence Engine's date tables. Where a date word may be another word, no
  date wins, as a missing one is seen and a wrong one is trusted: "Fr." before a capital word, a small
  "so" after "am" or "on", a small "may" before a word or a number, and a two-digit year far off.
- A page can give its tasks a deadline (asked for by the user on 2026-12-29, after a test on the
  tablet's own checklist, which prints "Deadline" at its top). It is a line before the first signed
  line that holds a word such as "Deadline", "Due" or "Frist" and a date, and nothing else. Every item
  of that page without date words is due that day. An item whose date words name no day stays without
  one, and so does an event, as its day is not the deadline. The deadline is never the day the page was
  written on.
- Ticks from Obsidian carry over to an item with the same normalised text on the same page first;
  equal lines pair up in page order. Then, decided by the user on 2026-12-28 (replacing "no fuzzy
  matching"), to an item read a letter or two off: at most two edits and a fifth of the longer text,
  the same digits, not two different due dates, and only where the pair is each other's one close
  line among everything still unpaired on the page, open previous lines included. A re-reading after
  new ink misreads unchanged lines; a wrong pair would hide an open task, so any doubt keeps today's
  result. The carried line shows the new words and keeps its done date, without a notice.
- A ticked line whose words were no longer on its page when the note was last written gives its
  tick to no item: the same words written there later are a new, open task. A page the note showed
  no text for counts as showing them.
- A ticked item that matches nothing stays in the section as done, until an item close to it on its
  page is done too (from the tablet or ticked in Obsidian); then it goes. Nothing open hides. When its
  page is deleted, it loses its link and stands last: the number in the link becomes another page's.
- Two done lines need less proof than a tick on its way to an open line (agreed with the user on
  2027-01-02, after one task had left four done lines): a wrong pair hides nothing open. A new item the
  tablet marks done, which matched nothing, takes the closest ticked item of its page that matched
  nothing, when at most two fifths of the longer text differ, the numbers and the due date are the same,
  and both stand in the same place among the matched lines. The place protects a line the reading
  skipped. A digit inside a word ("ROOM10") counts as a letter, as readers swap the two; a word that
  starts with a digit ("14:00") is a number. The close item that settles a ticked one left behind is
  judged by numbers in that way too, and may still be only a letter or two off.
- A line beside a printed checkbox is known by its ink (agreed with the user on 2027-01-02, for the task
  ticked in Todoist that came back open). The row keeps a hash of the pen strokes of each such item,
  without the mark in the box. An item with the same hash on the same page is the same item, after equal
  words and before close ones: it keeps its tick and what was added to it, and shows the new words. It
  counts only where the field has as many lines as were written in it, and where at most three fifths of
  the longer text differ, which catches lines counted right and placed wrong. A line written on, moved or
  written anew has another hash, and the rules by words apply. So do they on a page without printed
  boxes, as no reader says which strokes a line is. A likeness of pictures (a perceptual hash) was looked
  at and left: it cannot tell "14:00" from "15:00".
- The edit check hashes the managed block without the task lines inside the Actions markers and what is
  indented beneath them, and matches those lines one by one with the ones written (stored on the row),
  each without its checkbox state and the done date Tasks adds: one too many is an edit, a line
  missing is a deleted task. Where a written line differs from what its page alone gives, the row
  keeps the page's line too: the difference is what the user or a task app changed. This follows the markers, not the switch, so a section left in a
  note after Pro ends stays safe to tick.
- The table and the Actions section are one Pro capability and go through the existing Pro
  capability census. The extended prompt runs only while that capability is on and allowed.
- The Actions block is found by its own markers, never by its position or heading: reading the
  previous ticks, the edit check, removing it. The code that reads page text back for reuse never
  takes block lines as page text. A later note template then only decides where the block goes,
  and nothing built now has to be undone.
- The README's sentence that nothing the user types reaches a reader is corrected: the sign table
  does.

## Test decisions

- Main seam: a page goes through the sync with a scripted reader that returns a transcript with
  signs, and the test reads the finished note. It covers the Actions section and its dates, the
  Free/Pro split, the reader limit, pages read with an older table, the tick (with the Tasks done
  date) that survives a rewrite and does not count as an edit, a tick in a section left after Pro
  ended, re-transcribing a note and the switch-on re-read writing the section, and an unchanged page
  synced twice giving the identical note.
- Second seam: the settings tab on the fake Obsidian renderer, for the sign table, the locked Pro
  switch, the reader notice and the switch-on question.
- A small prompt test: the extended prompt only with Actions on and allowed, only for handwritten
  pages; otherwise today's prompt word for word.
- Whether a real model keeps the signs is measured, not unit-tested: see the gate. Before release
  the OCR reference pages are rerun with Actions on.

## Measurement gate

The user's real pages and their transcripts never go to a cloud provider, and the agent may not see
them. So the measurement runs in two steps.

1. **Test pages (passed 2026-12-27).** Invented pages written by the user, plus one page in their
   own style, read on the managed 8B model and on Apple Vision. With the sign table and two extra
   prompt sentences (keep @ before a name; never add a Markdown list marker of the model's own, but
   still write a drawn checkbox as one), the 8B got the kind of item right on 58 of 61 lines; Apple
   Vision on 36. Counted with the kinds of the cut scope (open task, done, no item), the 8B got 61
   of 61 and Apple Vision 48. Without the list-marker sentence, the page in the user's own style
   came out as a plain Markdown list. Three invented pages with drawn checkboxes kept every box with
   that wording; a first, blunter wording had wiped them.
   A second run tried two changes on the same pages. A cropped line of handwriting given to the
   model as an example (the user's idea for showing a notation instead of naming it) lost three
   kinds and wiped the drawn checkboxes. A prompt naming only • and X lost five. So the prompt keeps
   the full sign list, and the cropped example was dropped.
   A third run (2026-12-28) followed a real page that gave no tasks at all: short lines mixing —, •
   and X came back as a plain Markdown list. On pages composed from the invented handwriting in that
   style, the prompt above found 25 of 51 tasks. Showing six example lines, saying that a cross
   without a box is the sign X, and running the managed model with a presence penalty of 1.5 found
   49 of 51, on pages no wording was chosen on. The 61 of 61 stayed, and so did the character error
   rate on the OCR reference pages (3.06 % median, 1.79 % without Actions; the difference is mostly
   line breaks kept from the page). Drawn checkboxes on such pages stay the weak spot: 43 of 52 read
   as drawn, 40 before. The real page, longer by then, gave its six open tasks, but its one cross
   between two dashes still came back as a dash, with every wording tried. The cause was the dot the
   cross was drawn over. So the image of a page read for Actions leaves out a dot that lies under a
   cross, found from the pen strokes; the transcript itself is never changed. That gave the page all
   seven tasks. On 20 more composed pages it read 24 of 24 crosses instead of 23, and on 45 local
   scenes it took out the eight dots under a cross and nothing else. The penalty applies only to pages read for Actions, because the published
   accuracy of the managed model was measured without it. Own servers and cloud models get the new
   prompt without the penalty, and were not measured with it.
   A fourth run (2026-12-28) followed a page the user released for the agent to look at: the model
   read "action" as "@action" twice, with and without the Actions prompt. It takes a small a drawn
   with a second loop for an @, and often drops the letter after it ("agenda" became "@gnula"). On 74
   invented and composed pages it did so on six, and every @ before a small letter was such an a.
   Making the @ less likely lost a real "@Anna" before it lost the false ones. So the managed model
   reads such a page a second time without being able to write an @, and only the
   doubtful words are replaced, each by the word at its place that now starts with an a. That gave
   the right word in seven of eight places, the user's two among them, and left every other line as
   it was; the eighth keeps its @. An @ before a capital letter is never doubted. The start of a line
   was left out at first, as an @ there may be a sign of the table. On 2026-12-29 a real checklist page
   gave "@accounting till Friday" for "accounting till Friday", without its box and as a task with the
   tag of @. So an @ before a small letter is doubted there too, and the corrected line starts with the
   box or sign the second reading has. That gave the page all six tasks. The cost: a name written small
   ("@anna") loses its @ when the second reading gives "anna". Other readers were not measured and read
   once.
   A fifth run (2026-12-29) followed a real page on an installed meeting template, which gave no task:
   the printed checkboxes were not in the image. With the template drawn it gave all three. Then eight
   invented forms, each filled in twice with single lines of the invented handwriting, read with the
   ink alone and with the template:

   | form | ink alone | with the template |
   |---|---|---|
   | to-do list, meeting minutes, week, day, list with round boxes (10 pages) | 12 of 54 | 54 of 54 |
   | table with the boxes in a column on the right (2 pages) | 2 of 12 | 0 of 12 |
   | notes page with signs drawn by hand (2 pages) | 8 of 8 | 8 of 8 |
   | form without boxes (2 pages) | no task | no task |

   With the template no line without a box became a task, and every line was read (108 of 108). One of the 54 had come back as
   `[✓]`, which the plugin now takes for a ticked box. A real checklist page later gave "✓ text" without
   the box, so a tick at the start of a line counts as one too, unless it has a row of its own. Two added sentences on boxes to the right of
   their line changed nothing, so they were left out and the README names the limit. All forms carry
   one person's handwriting.
   A sixth run (2026-12-29) took the tablet's own checklist: 32 invented pages of three to eight lines,
   one box crossed or ticked on most, on both screen sizes. The model read all 177 lines and gave 111
   as tasks; it left out the boxes of a whole page, or of its open lines only. Shown as one image it
   lost others, and boxes drawn darker lost fewer, but still some. So code gives a line its box back:
   the template says where the boxes are and the strokes say which line stands beside which box and
   whether the box holds ink. A line the reader marked itself stays as read, and an answer with more or
   fewer lines than were written is not touched, nor is a page with lines side by side. That gave all
   177 tasks, each open or done as drawn. The eight forms of the fifth run, filled in again, came out
   the same with and without it, and a line without a printed box became no task. The measured pages
   have one line of ink for each task; a line the reader joins with the next one is not covered.
   A seventh run (2026-12-30) took PDFs, with the finished code. Real pages of ten planners, each filled in
   with invented handwriting, are read one field at a time. A field cut close to its ink was read worse than
   the page as a whole, so three ways of showing it were compared on 50 pages:

   | the field is shown | letters wrong | boxes | signs |
   |---|---|---|---|
   | cut close | 10.2 % | 131 of 135 | 227 of 240 |
   | with 100 px of quiet space | 7.1 % | 131 of 135 | 230 of 240 |
   | the same, 1.5 times as large | 5.5 % | 135 of 135 | 232 of 240 |

   With the last one, 80 pages gave 215 of 216 boxes and 369 of 384 signs, no task from 72 plain lines, and
   157 of 172 tasks with the tag of their heading; the 15 others are one planner, where a word of its table
   stands between heading and line. 30 of the 80 pages were also those the geometry was chosen on.
   The notes in the margins of a page are read in one picture; read note by note, notes without words
   brought back the prompt's own examples. That picture is made in the same way, after a real page with one
   short note was read with a wrong word:

   | 60 pages with one note each | letters wrong | tasks | plain notes taken for one |
   |---|---|---|---|
   | cut close | 20.2 % | 13 of 24 | 0 of 36 |
   | with 100 px of quiet space | 11.6 % | 20 of 24 | 0 of 36 |
   | the same, 1.5 times as large | 7.3 % | 21 of 24 | 0 of 36 |

   In smaller writing the last one gave 22 of 24 instead of 14. On 24 pages with notes in both margins the ink
   fills the page, so it is hardly shown larger, and little changes: 65 of 78 tasks instead of 64, and 1 of 66
   plain notes taken for one instead of none; in smaller writing 55 of 64 both ways, and 1 of 80 instead of 2.

   On the same pages, in both sizes of writing, the digest was built too. Of the tasks found, 33 of 43 on
   pages with one note stood under Actions alone, and 78 of 120 on pages with six; the others stood in the
   digest too, as the two readings differed too much or the digest had joined them to another note. No
   thought was lost: of 254 entries that were none, two were left out, and both stood in a task's text.
2. **Real notebooks, local only, after the build.** The user names two or three real notebooks,
   re-reads them with the built feature in their own vault, and judges the Actions against a short
   checklist from the agent. It passes with at most one wrong kind in 20 marked lines per
   notebook. Release waits on this check.

## Out of scope

- Guessing tasks from lines without a sign.
- Calendars or task apps outside the vault (Apple Calendar, Reminders, Outlook) and email. Todoist has a
  [spec of its own](todoist-connection.md).
- Kinds beyond open task and done: items that are not tasks (ideas, decisions), a cancelled status,
  a priority drawn before the sign. Own meanings are tags on tasks.
- Follow-ups as a built-in meaning (a user adds them as a tag).
- Showing a notation by a cropped example line instead of naming the sign.
- A per-tag switch; a central actions note; writing into daily notes or person notes.
- Weekly or daily summaries.
- Apple Vision as a reader for Actions.
- Profiles, own templates and the rest of the Intelligence Engine.

## Decisions log

Decided by the user on 2026-12-26: a narrow new branch instead of reviving the Intelligence Engine;
a follow-up is a task with a person, marked by a sign the user sets; events are dated lines in the
vault, no calendar; measure on the user's pages before building; the feature sells Pro to Obsidian
users who write meeting notes by hand; the user defines their own notation and the plugin ships a
default; Actions as a section in the page note; ticking on the tablet and in Obsidian; the
two-step measurement; no items from unsigned lines; Actions only with a reader that keeps signs;
one global switch; the plugin offers to re-read synced pages when switched on.

Decided by the user on 2026-12-27: `@Name` stays the default follow-up sign, and the user's own
follow-ups are dated tasks written with • and a date; the extended prompt runs only while Actions
is on (this replaces "the table works in Free"); the Actions go into a fixed section, not inline in
the transcript and not through a note template for now, on the condition that the section does not
stand in the way of a later template; the real-notebook check runs after the build, before release.
After the review: one section per note, before the transcript; the user sets which notation stands
for which meaning, a box for tasks included; switching off keeps the sections; readers that are not
measured are offered, marked so; the real-notebook check passes at one wrong kind in 20 lines;
slash dates follow the system's region.
Later the same day the user cut the scope: tasks only, because a follow-up and a task are not
clearly apart for every user; due dates stay; events come back as a generic row, so a row is a
sign, a kind (open task or done) and an optional tag, and own meanings are tags; the cropped
example line was measured and dropped; the switch-on re-read skips notes edited by hand (today
"Re-transcribe all synced notes" overwrites them).
On 2026-12-28, after using the build, the user moved the section: first the embedded PDF, then the
transcript, then the Actions (it had stood under the callout, before the embed). A note written
with the block on top gets it moved down at its next write.
On 2026-12-29, after a meeting template gave no task, the user decided: the reader gets the page with
its background, for any template and without keywords in the settings; both boxes are in the default
table; Actions always reads the background, while showing it in the PDF becomes a Pro switch that is
off at first.
Later that day, after a page of four priority fields came back without its headings, the user decided:
Actions must take the context of the template into account, and a task carries the printed heading of its
field as a tag, not as a heading inside the Actions section.
On 2026-12-30, after a to-do list in PDF form gave no task, the user decided: Actions works on PDFs too.
A switch for each tag was rejected as too cumbersome. One option for books and articles takes its place,
and planners and forms need none.
Later that day, after the first task from an article stood in the digest too, the user decided: a margin
note that is a task stands under Actions alone.

Decided by the agent: Tasks emoji format; `#event` with the date, time kept in the text; moved
tasks give no item (changed during writing from a `[>]` status, because Tasks counts unknown
statuses as open); the date chain; `x` and `×` as done; a sign counts only with a space after it,
except a sign without letters glued to a word; struck-through lines give no item; the prompt names
the measured sign list plus the table's own signs; box lines shown as `☐`/`☑` when a box is in the
table; exact tick matching; extraction as code without a second model call; Free sees the table
locked.

Review of 2026-12-27: two models (Fable and Codex) read the spec, the code it touches and the
website, then answered each other. Both found that Actions fits the product: local-first and
one-way hold, nothing new leaves the machine, and the Pro switch fits the one-time price. Their
agreed findings are worked in above: the Tasks done date in the edit check, no global version
change, one path writing the section, no invented dates for old pages, exact tick matching, the
rule for when Actions stops, three reader answers with a visible accuracy note, the prompt limited
to handwritten pages. Kept against one reviewer: Free sees the sign table locked, as for other Pro
features.
