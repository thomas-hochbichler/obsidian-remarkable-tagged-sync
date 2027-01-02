# Todoist connection

Status: agreed with the user on 2026-12-29 and 2026-12-30, built, and part of 1.14.0 (decided by the user on
2027-01-01). Todoist answered on 2026-12-31 that a paid plugin may do this, without an approval or a fee. It
asks for the sentence under "What the texts have to say", in the plugin and on the website, and for a word on
its data in the plugin's own privacy policy.

## Problem

People write tasks by hand and manage them in Todoist. With Actions the tasks are in the vault, but not in
the app that reminds them. Two plugins that sync task lines with Todoist were tested on 2026-12-29. One
created and deleted the same tasks in a loop while the note was open in Reading view. The other works, but
writes long technical text on the lines, cuts tags with letters outside a to z, and rewrites every line
every few minutes. The task app most people asked for needs a connection of the plugin's own.

## Solution

One Pro switch connects the tasks under Actions with the user's Todoist account, in both directions.

### What goes to Todoist

- **Open tasks only.** An event (`#event`) and a task that is already done stay in Obsidian. A task that was
  sent and is done later is completed in Todoist.
- **Only tasks under Actions.** A task the user types into another note never goes (decided by the user on
  2026-12-30).
- **A filter field, "Only tasks with this tag"**, narrows that further. Empty, every open task under Actions
  goes. With `#urgent`, only the ones under that printed heading go; with a tag of the sign table, only the
  ones drawn with its sign. `#work` counts for `#work/home` too. A task that gets the tag later goes then, and
  one that was sent stays connected when it loses the tag.
- **A page that gives two notes**, as it carries two tags, sends its tasks from one of them.
- **The words are the title**, without the link and the tags. The due date goes as a day.
- **The tags become labels**, the one from *Tag for every task* too. So a user who sets that field finds all
  handwritten tasks in Todoist under one label.
- **The description holds a link** that opens the note in Obsidian. It tells Todoist the names of the vault
  and the note, and works where the vault is. The page itself is never sent.
- **One project for all**, chosen in the settings; the Inbox at first. A task the user moves elsewhere stays
  there and stays connected.

### What comes back

- **A tick, a new title, another due date, a reopened task.** A tick brings the day it was made, in the form
  Tasks writes.
- **A task deleted in Todoist leaves the Actions section** and does not come back, as when the user deletes
  the line. The transcript stays.
- **A recurring task** moves to its next day in the note when it is ticked in Todoist, and stays open.
- **Nothing else.** Comments, sub-tasks, priorities, sections, a time of day, and labels the user adds stay in
  Todoist. The plugin never overwrites them.

### Who wins

Each side is compared with what both held after the last exchange, field by field.

- Only one side changed: that side counts.
- Both changed the words or the day: the note wins. A change there comes from the tablet or from the user's
  own hand, and the rules for the two of them stay those of the Actions spec.
- Done wins over open, from either side, when both changed.
- A day that stays the same in the note never touches the due date in Todoist, so a time or a recurrence set
  there survives.
- A task reopened in Todoist opens in the note, as when the user unticks it there. If it is crossed on the
  tablet, the next reading of its page completes it again, on both sides.

### The plugin deletes nothing in Todoist

A task that disappears from the page or the note is completed in Todoist. The reader can miss a line, and
Todoist cannot restore a deleted task. When the line comes back, the task is reopened. A note that is
missing or cannot be read says nothing about its tasks: they stay as they are.

### When

The exchange needs neither the tablet nor a sync. It runs every few minutes, shortly after a task under
Actions changes in the note, and after every sync. It never runs beside a sync, as both write notes. Nothing
is said while all is well.

### Switching on, and off

- **Sign-in is an API token** the user copies from Todoist's settings, as with Readwise (decided by the user on
  2026-12-30, instead of a sign-in in the browser). It is kept in this computer's Keychain, never in the
  plugin's data, and each computer needs it once.
- **Switching on asks** whether the open tasks already in the vault go too, and names their number, also on
  the button that sends them. The highlighted button is the other one, as a hurried click put a whole vault
  into the Inbox twice (decided by the user on 2027-01-02). Without a filter it also says how to send only
  some. On no, only new ones go. Switched off and on again, it asks again about those left out, which is the
  way to change one's mind. A filter changed so that tasks already there would go asks the same question.
- **When another plugin's Todoist id stands on the lines**, the question says so first, as the tasks would be
  in Todoist twice.
- **Switched off, without a token, or after Pro ended**: all tasks stay as they are on both sides. Connecting
  again goes on with the tasks it knows, without doubles.
- **Another account** is noticed before anything is sent. None of its tasks is known there, so the exchange
  stops and says so, rather than read every task as deleted.

### When it fails

- A refused token stops the exchange, and the settings say what to do. Nothing in the vault changes.
- No answer: the changes wait and go with the next exchange. A change sent twice counts once.
- A task Todoist refuses is set aside until it changes, and the others go.
- A project that is gone: new tasks go to the Inbox, and the settings say so.

### What the texts have to say

- The connection is "not created by, affiliated with, or supported by Todoist".
- The words of the tasks and the names of the vault, its folders and the notes go to Todoist's servers in the
  U.S.
- Todoist can change or end the access. No text promises that it lasts.

## Implementation decisions

- **Todoist's ids live in the plugin's data, never on the lines.** For each task: Todoist's id, the line as it
  stood after the last exchange, the title, day, labels and state both sides held, and what still has to be
  sent. A record this build cannot read is carried along untouched.
- **A task is found again as the Actions block finds it**: the same line, an id on it, the same words, the
  closest words. Its place counts only while no sync has written the note since the last exchange, as then
  every change is the user's rewording. After a sync, a line that is like none of the known ones is a new
  task, and a known one that is gone is completed. A mistake there costs the connection to a comment, never a
  task.
- **One request type does it all**: Todoist's incremental sync, which takes the changes to send and answers
  with what changed since the last time. The token for the next time is stored with the records in one save. It
  is read in full once when it is new or no longer known; a full answer lists open tasks only, so a missing
  task is looked up by its id before it counts as done or deleted.
- **A change that must not happen twice has the same id each time it is sent**: a new task, and a task done,
  which would move a recurring one on by two days. After a lost answer it goes again, and Todoist takes it
  once. The id of a new task follows from the note, the page and the words, so
  two computers that share the vault do not make it twice. (Checked live on 2026-12-30 with two clients and
  one token.) Todoist also says "ok" when the task it made for that id is done or deleted by now, and does not
  list it. (Seen live on 2027-01-01.) So a new task missing from the answer is looked up, and a deleted one is
  sent again under another id. That happens when the plugin's data was lost, as after a new install.
- **Changes in a note go through the vault's own read-and-write step**, on the lines as they stand at that
  moment, never from a text read earlier or from an open editor. That was the fault of the plugin that deleted
  tasks. A line that is no longer there is not written.
- **A line written by the exchange counts as the user's change**, so the next sync keeps it by the rules of the
  Actions spec, and the note does not count as edited.
- **Limits**: at most 100 changes in one request and one exchange per minute, far below what Todoist allows.
- **The connection is one Pro capability** and asks the same gate as Actions. With Actions off, the exchange goes
  on with the tasks that stand in the notes, as the block stays there.
- **A note whose Actions block the user took off as a whole says nothing about its tasks**, as in the Actions
  spec: the next sync writes the block again.
- **The filter is taken when its field is left**, not while it is typed: emptied to type another tag, it would
  send every task meanwhile.

## Test decisions

- The merge of one task is a pure function over three states: what both held, the note now, Todoist now.
  Every rule of "Who wins" is a row of its test.
- The exchange is tested at one seam: a vault in memory and a Todoist in memory that answers as the real
  one did on 2026-12-29, with completed, deleted, recurring and unknown tasks and a lost answer.
- **The loop that ruled out the other plugin is a test of its own**: ten exchanges without a change send
  nothing and write nothing.
- Live, before the user tests: every direction once with invented notes, in Reading view and while editing,
  with the user's account, and all test tasks deleted afterwards.

## Out of scope

- Other task apps. Nothing here is built for a second one in advance.
- Tasks outside the Actions section, and tasks made in Todoist.
- Comments, sub-tasks, priorities, sections and a time of day.
- Ticking on the tablet from Todoist: a sync never writes to the tablet.
- A sign-in in the browser. Todoist's answer allows it and says nothing about the token; its developer docs name
  it for the accounts of other users. The user keeps the token, as other Obsidian plugins use it too
  (2027-01-01).
