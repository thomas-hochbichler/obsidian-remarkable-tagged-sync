# Actions from signs

Status: agreed with the user on 2026-12-26 (grilling session). Not built. Build waits on the
measurement gate below.

## Problem

People write tasks, appointments and follow-ups by hand during meetings, then manage their work
somewhere else. Tagged Sync brings the page into the vault as a transcript, but a task on page 4
stays text: Obsidian cannot query it, remind about it or show it in a calendar.

The trigger was a Reddit thread (r/RemarkableTablet, 2026-12) asking for exactly this, in which
the maintainer said the feature is in the works. The competitor research of the same day (research
note "Task, event and follow-up extraction from handwritten pages") found no tool that reads bullet-journal signs from
reMarkable pages and writes the items into an Obsidian vault in a format Obsidian plugins can query.

Two facts shape the solution:

- Today the signs do not survive transcription. The transcription prompt knows checkboxes only,
  and Apple Vision (the macOS default) returns flat text without any sign.
- A synced note that the user edits stops updating. Ticking a task in Obsidian would freeze the
  note.

## Solution

### Notation table (Free)

A table of signs in the plugin settings, under transcription. Each row pairs a sign the user draws
with a meaning from a fixed list: open task, done, moved, event, follow-up, note. Own meanings such
as "idea" or "decision" are out of scope for now.

The plugin ships a default that the user can change:

| Sign | Meaning |
|---|---|
| • | open task |
| X | done |
| > | moved |
| < | moved (scheduled elsewhere) |
| ○ | event |
| — | note |
| @Name | follow-up (a task with a person) |

The table feeds the transcription prompt, so the signs stay in the transcript in a fixed form (the
sign in place of the list marker). This helps every user, Free included, and shows Free users what
the Pro part can do.

### Actions section (Pro)

With one global Pro switch "Actions", every handwritten page note gets a section "Actions" below
its transcript. It lists the page's open tasks, done tasks, follow-ups and events, read from the
signs in the transcript.

- Lines are written in the Tasks plugin's emoji format with a resolved due date (year, month and
  day), so Tasks, Reminder and Obsidian to iCal read them without extra setup.
- A follow-up carries the tag `#followup` and the person as written (`@Anna`), not a link.
- An event carries the tag `#event` and its date, so an ICS feed plugin can show it in a calendar.
  A written time stays in the text.
- Moved tasks (`>` and `<`) are left out. Tasks counts an unknown checkbox status such as `[>]` as
  open, and the moved task appears again where it was carried to.
- A line without a sign gives no item. The plugin never guesses tasks from sentences.
- An overview across all notebooks is a Tasks query that the README shows, ready to copy. The
  plugin writes no central note and nothing into daily notes.

### Ticking

A task can be ticked on the tablet (the done sign) and in Obsidian. A tick made in Obsidian inside
the Actions section does not count as an edit of the note, and the next rewrite of the note keeps
it. A tick is never lost.

### Readers

The Actions section needs a reader that keeps the signs: the managed 8B model, the user's own
server, or a cloud provider (Pro, own key). With Apple Vision or a smaller managed model the
section is not offered for that page, and the settings say plainly which reader is needed. The
README states the same limit.

### Switching on

When the user turns "Actions" on, the plugin asks once whether to re-read the handwritten pages
already synced, with their count and an estimated time. On yes it starts that re-transcription
itself; on no, only new and changed pages get the section.

## Implementation decisions

- Built on a new branch from `main`. Taken from the Intelligence Engine branch: the sign table
  (its ticket 43 design, already confirmed by the user on 2026-10-14) and the date resolution.
  Not taken: Profiles, own templates, the item merge with a hidden base, proposals and the review
  dialog.
- Extraction is code over the transcript, not a second model call. A sign maps to a meaning by the
  table; the rest of the line is the item text.
- Relative dates ("bis Fr", "by Friday") count from the date written at the top of the page, else
  from the day the page was first synced. An item without date words gets no due date. German and
  English date words are covered, as in the Intelligence Engine's date tables.
- Ticks from Obsidian are matched to items by their normalised text, tolerant of small reading
  differences after a re-transcription. A ticked item that no longer matches anything stays in the
  section as done, so the tick is kept.
- The edit check of a synced note leaves out the checkbox state inside the Actions section, and
  nothing else.
- The prompt change gets a transcript version bump only together with the switch-on question
  above, so unchanged pages are not re-read behind the user's back.
- Free sees the table and keeps signs in its transcripts; the Actions section is a Pro capability
  and goes through the existing Pro capability census.

## Test decisions

- One test seam: a page goes through the sync with a fake reader that returns a transcript with
  signs, and the test reads the finished note. It checks the Actions section, the Free/Pro split,
  the reader limit, the tick that survives a rewrite and the edit check that ignores it.
- Date resolution is table-driven and tested through the same seam with pages that carry a written
  date and pages that do not.
- The transcription prompt with the sign table is measured, not unit-tested: see the gate.

## Measurement gate (before any feature code)

The user's real pages and their transcripts never go to a cloud provider, and the agent may not see
them. So the measurement runs in two steps.

1. **Test pages.** The user writes 3 to 5 pages on the tablet in their real layouts, with invented
   content (no real names, no ticket ids). Together they contain every sign in the default table,
   at least one relative date ("bis Fr"), one absolute date, one follow-up with a person, one event
   with a time, one line that looks like a task but has no sign, and at least one page with a date
   written at the top. The agent writes down the expected Actions per page, then measures the
   transcription with the sign table on the managed 8B model and on Apple Vision. These pages
   become test fixtures and demo material.
2. **Real notebooks, local only.** If step 1 passes, the user names two or three real notebooks;
   the run happens locally and the user judges the output against a short checklist from the agent.

Stop rule: if step 1 shows that the 8B model loses or confuses signs on more than an occasional
line (as it did in October, when it read X, < and ! all as •), the build does not start; the
finding goes back to the user first.

## Out of scope

- Guessing tasks from lines without a sign.
- Calendars or task apps outside the vault (Apple Calendar, Reminders, Outlook, Todoist) and email.
- Own meanings in the notation table beyond the fixed list.
- A per-tag switch; a central actions note; writing into daily notes or person notes.
- Weekly or daily summaries.
- Apple Vision as a reader for Actions, unless the gate measures it as good enough.
- Profiles, own templates and the rest of the Intelligence Engine.

## Decisions log

Decided by the user on 2026-12-26: a narrow new branch instead of reviving the Intelligence Engine;
a follow-up is a task with a person, marked by a sign the user sets; events are dated lines in the
vault, no calendar; measure on the user's pages before building; the feature sells Pro to Obsidian
users who write meeting notes by hand; the user defines their own notation and the plugin ships a
default; Actions as a section in the page note; ticking on the tablet and in Obsidian; the table in
Free, the section in Pro; the two-step measurement; no items from unsigned lines; Actions only with
a reader that keeps signs; one global switch; the plugin offers to re-read synced pages when
switched on.

Decided by the agent: Tasks emoji format; `#followup` with the person as written; `#event` with the
date, time kept in the text; moved tasks left out (changed during writing from a `[>]` status,
because Tasks counts unknown statuses as open); the date chain; tick matching by normalised text;
extraction as code without a second model call.
