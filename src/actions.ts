// Actions (Pro): the tasks a handwritten page marks with a sign, listed in its note after the transcript.
//
// Spec: `docs/specs/actions-from-signs.md`. The extraction is code over the transcript, never a
// second model call; what makes it possible is the sign-keeping prompt in `llm-transcript.ts`.

import { dateField, type DateOrder, dayOf, deadlineField, dueDate, pageDeadline, writtenDate } from "./due-dates";
import { dayLabel, headingOf, headingTag, printedHeadings } from "./form-fields";
import { levenshtein } from "./levenshtein";
import type { Entitlement } from "./licence-state";
import { MEASURED_SIGNS } from "./llm-transcript";
import type { TranscriptPage } from "./note-builder";
import type { RmPage } from "./rm-parser";

/**
 * The Actions gate: whether this vault may have Actions at all. The one place that reads the tier
 * for it -- the sync, the prompt and the settings tab ask here (`TIER_READERS`).
 */
export function actionsAllowed(entitlement: Entitlement): boolean {
	return entitlement.tier !== "free";
}

/**
 * Whether a run reads pages for Actions: the switch is on and the gate lets it through. Asked once per
 * run, like the frontmatter gate, so the prompt and the block agree for the whole run.
 */
export function actionsOn(switchOn: boolean, entitlement: Entitlement): boolean {
	return switchOn && actionsAllowed(entitlement);
}

/**
 * The Actions settings one run reads with, read by the caller once per run: the prompt and the block
 * agree for the whole run, and an edit in the settings reaches the next run without a reload.
 */
export interface ActionsSettings {
	/** Whether the run reads for Actions: the switch on and the gate letting it through (`actionsOn`). */
	readonly on: boolean;
	/** How a slash date whose two numbers could both be the month is read, "Automatic" already turned into the system's order (`dateOrderFor`). */
	readonly dateOrder: DateOrder;
	/** The user's sign table (`TaggedSyncData.signTable`): its own signs reach the prompt, its rows the extraction. */
	readonly signTable: readonly SignRow[];
	/** The heading of the Actions block (`TaggedSyncData.actionsHeading`). */
	readonly heading: string;
}

/** What a sign makes of a line: a task still to do, or one already done. */
export type ActionKind = "open" | "done";

/**
 * One row of the sign table: a sign, the kind of item it makes, and the tag the item carries, if any --
 * `#` and all, as the task line writes it.
 */
export interface SignRow {
	readonly sign: string;
	readonly kind: ActionKind;
	readonly tag: string | null;
}

/**
 * The two box signs of the palette: an empty box and a ticked one, drawn by hand or printed by the page's
 * template. The model writes a box as a Markdown checkbox, so a box row adds nothing to the prompt; the
 * transcript shows its lines with these instead.
 */
export const EMPTY_BOX = "☐";
export const TICKED_BOX = "☑";
const BOXES: readonly string[] = [EMPTY_BOX, TICKED_BOX];

/** The tag of an event. A page's deadline is not the day an event happens on. */
const EVENT_TAG = "#event";

/** The default sign table of 1.13.0: bullet-journal notation, with the event circle as an open task tagged `#event`. */
const JOURNAL_SIGNS: readonly SignRow[] = [
	{ sign: "•", kind: "open", tag: null },
	{ sign: "X", kind: "done", tag: null },
	{ sign: "○", kind: "open", tag: EVENT_TAG },
];

/**
 * The sign table a vault has until the user writes their own (`TaggedSyncData.signTable`): the user's
 * bullet-journal notation, and the two boxes, so the printed checkboxes of a template count as they are.
 */
export const DEFAULT_SIGN_TABLE: readonly SignRow[] = [
	...JOURNAL_SIGNS,
	{ sign: EMPTY_BOX, kind: "open", tag: null },
	{ sign: TICKED_BOX, kind: "done", tag: null },
];

/** Whether a table is the default from before the boxes were in it, so its user never wrote their own. */
export function isDefaultWithoutBoxes(table: readonly SignRow[]): boolean {
	return table.length === JOURNAL_SIGNS.length && JOURNAL_SIGNS.every(({ sign, kind, tag }, at) => table[at].sign === sign && table[at].kind === kind && table[at].tag === tag);
}

/**
 * What a model may write for a drawn sign besides the sign itself. A drawn X comes back as x or × as
 * often as X. Kept by sign rather than stored in the row, so an X row the user removes and adds again
 * reads the same.
 */
const READINGS: Readonly<Record<string, readonly string[]>> = { X: ["x", "×"] };

/** Whether one of two signs is what a model may write for the other, so two rows could not be told apart. */
const readAlike = (a: string, b: string): boolean => READINGS[a]?.includes(b) === true || READINGS[b]?.includes(a) === true;

/** A sign has at most this many characters (spec: "at most three characters"). */
const MAX_SIGN_LENGTH = 3;
// A tag Obsidian reads as one: letters, digits, `_`, `-` and `/`, the `#` before it.
const TAG = /^#[\p{L}\p{N}_/-]+$/u;
const DIGITS_ONLY = /^#\d+$/u;

/**
 * Why the sign table cannot take `row` in place `index`, or null when it can: one sign in two rows, x or
 * × beside X, an empty sign, a sign over three characters, a tag Obsidian would not read as one. Two rows with the
 * same kind and tag are fine.
 */
export function signRowRefusal(table: readonly SignRow[], index: number, row: SignRow): string | null {
	if (row.sign === "") return "A sign cannot be empty.";
	if ([...row.sign].length > MAX_SIGN_LENGTH) return "A sign has three characters at most.";
	if (table.some((other, at) => at !== index && other.sign === row.sign)) return `${row.sign} is already the sign of another row.`;
	const same = table.find((other, at) => at !== index && readAlike(other.sign, row.sign));
	if (same !== undefined) return `${row.sign} is read the same as ${same.sign}, the sign of another row.`;
	if (row.tag !== null && (!TAG.test(row.tag) || DIGITS_ONLY.test(row.tag))) return "A tag is one word of letters, digits, _, - or /, and not only digits.";
	return null;
}

/** Whether a stored value is a sign table the settings would have taken, row by row. */
export function isSignTable(value: unknown): value is SignRow[] {
	if (!Array.isArray(value)) return false;
	const rows = value as unknown[];
	return rows.every((row, index) => {
		if (typeof row !== "object" || row === null) return false;
		const { sign, kind, tag } = row as Record<string, unknown>;
		const shaped = typeof sign === "string" && (kind === "open" || kind === "done") && (tag === null || typeof tag === "string");
		return shaped && signRowRefusal(rows as SignRow[], index, { sign, kind, tag }) === null;
	});
}

/** The Actions block's heading until the user sets their own. */
export const DEFAULT_ACTIONS_HEADING = "Actions";
// The headings the note's own sections use: the read-back patterns find a section by its heading, and a
// block above it headed the same would be read as that section.
const SECTION_HEADINGS: readonly string[] = ["transcript", "digest", "highlights"];

/**
 * Why a typed heading is not taken, saying what the section is headed instead, or null when it is: a
 * blank one, one over two lines, or a heading a section of the note has already.
 */
export function actionsHeadingRefusal(typed: string): string | null {
	const heading = typed.trim();
	if (heading === "") return `A blank heading is the default, ${DEFAULT_ACTIONS_HEADING}.`;
	if (heading.includes("\n")) return `A heading has one line, so the section is headed ${DEFAULT_ACTIONS_HEADING}.`;
	if (SECTION_HEADINGS.includes(heading.toLowerCase())) return `The note already has a section headed ${heading}, so this one is headed ${DEFAULT_ACTIONS_HEADING}.`;
	return null;
}

/** The heading a typed or stored one stands for: itself trimmed, or the default for one {@link actionsHeadingRefusal} refuses. */
export function actionsHeading(value: unknown): string {
	const heading = typeof value === "string" ? value.trim() : "";
	return actionsHeadingRefusal(heading) === null ? heading : DEFAULT_ACTIONS_HEADING;
}

// Each box with the Markdown checkbox line the prompt has the model write for it: empty, or ticked or
// crossed. Read back, a box becomes the checkbox on the right.
const BOX_FORMS: readonly { box: string; checkbox: RegExp; back: RegExp; written: string }[] = [
	{ box: EMPTY_BOX, checkbox: /^([ \t]*)- \[ \] /gmu, back: /^([ \t]*)☐ /gmu, written: "- [ ] " },
	{ box: TICKED_BOX, checkbox: /^([ \t]*)- \[[xX]\] /gmu, back: /^([ \t]*)☑ /gmu, written: "- [x] " },
];

/**
 * A page's text as the note shows it under a sign table: each drawn box whose box is a sign of the table
 * written as that box (`☐ text`, `☑ text`) rather than as a Markdown checkbox, so the Tasks plugin lists
 * the task once, from the Actions block, where ticking is safe. A box the table does not hold stays a
 * checkbox, as it always was.
 *
 * Whatever the table holds, a tick the model wrote as `[✓]` counts as `[x]`, and an empty box with nothing
 * beside it is left out: a printed form has many, and the model lists them although the prompt says not to.
 */
export function withBoxes(text: string, table: readonly SignRow[]): string {
	const filled = text
		.replace(/^([ \t]*- \[)[✓✔](?=\])/gmu, "$1x")
		.split("\n")
		.filter((line) => !/^\s*- \[ ?\]\s*$/u.test(line))
		.join("\n");
	return BOX_FORMS.filter(({ box }) => table.some((row) => row.sign === box)).reduce((boxed, { box, checkbox }) => boxed.replace(checkbox, `$1${box} `), filled);
}

/**
 * {@link withBoxes} undone: the text as the model wrote it, a crossed box as `[x]`. What a page kept from
 * the note is read back as, so the page is the same whatever the table held when the note was written,
 * and a box row taken out of the table turns its lines back into checkboxes.
 */
export function withoutBoxes(text: string): string {
	return BOX_FORMS.reduce((plain, { back, written }) => plain.replace(back, `$1${written}`), text);
}

// A sign Markdown reads as the start of a heading or a list when a space follows it.
const MARKDOWN_SIGN = /^(?:#{1,3}|[*+-])$/;

/**
 * A page's text as the note shows it under a sign table: a backslash before each sign that Markdown would
 * read as a heading or a list, so Obsidian shows it as drawn. Before `>` always, as the prompt keeps that
 * sign whatever the table holds. A drawn checkbox stays one.
 */
export function withPlainSigns(text: string, table: readonly SignRow[]): string {
	const signs = table.map((row) => row.sign).filter((sign) => MARKDOWN_SIGN.test(sign));
	const spaced = signs.map((sign) => `${escapeRegExp(sign)} (?!\\[[ xX]\\] )`);
	return text.replace(new RegExp(`^([ \\t]*)(?=${[">", ...spaced].join("|")})`, "gmu"), "$1\\");
}

/** {@link withPlainSigns} undone: the text as the model wrote it, so the page is the same whatever the table held. */
export function withoutPlainSigns(text: string): string {
	return text.replace(/^([ \t]*)\\(?=>|(?:#{1,3}|[*+-]) )/gmu, "$1");
}

/**
 * Whether ticket 01's measurement covered a sign: one the measured prompt names, or a box, which the
 * prompt has the model write as a checkbox. Whether a model keeps any other sign is not known.
 */
export function measuredSign(sign: string): boolean {
	return MEASURED_SIGNS.includes(sign) || BOXES.includes(sign);
}

/**
 * The signs of a sign table the Actions prompt names after the measured list, in table order: every
 * sign the measurement did not cover. None for the default table.
 */
export function addedSigns(table: readonly SignRow[]): string[] {
	return table.map((row) => row.sign).filter((sign) => !measuredSign(sign));
}

/** The tag a typed one stands for: `#` before it, none for a blank field. Whether it is valid is `signRowRefusal`'s question. */
export function signTag(typed: string): string | null {
	const tag = typed.trim();
	if (tag === "") {
		return null;
	}
	return tag.startsWith("#") ? tag : `#${tag}`;
}

/** A sign as a line may start with it: the row's own, or what a model writes for it (`READINGS`). */
interface SignForm {
	readonly row: SignRow;
	readonly sign: string;
}

/** Every form of every sign of the table, the longest first and in table order among equals: "!!" is tried before "!". */
function signForms(table: readonly SignRow[]): SignForm[] {
	return table
		.flatMap((row) => [row.sign, ...(READINGS[row.sign] ?? [])].map((sign) => ({ row, sign })))
		.sort((a, b) => [...b.sign].length - [...a.sign].length);
}

// A sign with a letter or digit in it never counts glued to a word: "Xylophon" is no done task.
const WORDLIKE = /[\p{L}\p{N}]/u;
// What a sign glued to a word is followed by: the word, or a quote, a bracket, @ or # opening it. Any other
// character makes it part of something else: "!!" and "!?" are other signs, "**Agenda**" is bold.
const WORD_START = /^["'„“”»«([@#]*[\p{L}\p{N}]/u;

/**
 * The row of the table a line starts with, and the item text after it; null for a line no row counts.
 *
 * A line counts for a row when it starts with the row's sign and a space; the text is the rest after
 * those spaces. Failing that, a sign without letters or digits counts glued to the next word ("@Ben"),
 * and then stays in the text, so the name stays searchable.
 */
function signedBy(table: readonly SignRow[], line: string): { row: SignRow; text: string } | null {
	const start = line.trimStart();
	const forms = signForms(table);
	const spaced = forms.find(({ sign }) => start.startsWith(`${sign} `));
	if (spaced !== undefined) return { row: spaced.row, text: start.slice(spaced.sign.length).trim() };
	const glued = forms.find(({ row, sign }) => !WORDLIKE.test(row.sign) && start.startsWith(sign) && WORD_START.test(start.slice(sign.length)));
	return glued === undefined ? null : { row: glued.row, text: start.trim() };
}

/** One item of a page: what the line said after its sign, and where it was written. */
export interface ActionItem {
	readonly kind: ActionKind;
	/** The rest of the line, as written. */
	readonly text: string;
	/** The tag of its sign, then the one of the printed heading it stands under. */
	readonly tags: readonly string[];
	/** The notebook page ordinal a human reads. */
	readonly pageLabel: number;
	/** The `#page=` anchor into the embed. */
	readonly embedPage: number;
	/** The day the line's date words name, else the page's deadline, as `YYYY-MM-DD`; absent without either. */
	readonly due?: string;
}

/** What the due dates of a run's items count from. */
export interface ItemDates {
	/**
	 * The day, `YYYY-MM-DD`, a page without a first-seen day takes the year of a date without a year
	 * from (`SyncIndexRow.yearAnchor`): the same on every rewrite, so such a date never moves a year.
	 */
	readonly yearAnchor: string;
	readonly order: DateOrder;
	/** The day the plugin first saw each page, by `pageLabel`; null for a page synced before it recorded one. */
	readonly firstSeen: ReadonlyMap<number, string | null>;
}

// The first token of a line, when a space follows it.
const FIRST_TOKEN = /^\s*(\S+) /;
// A struck-through task is one the writer gave up, whatever sign it starts with: its whole text one
// struck span. "~~a~~ und ~~b~~" is two spans with plain text between them, a task still to do.
const STRUCK = /^~~(?:(?!~~).)+~~$/;
// The bullet-journal signs the prompt keeps that make no item. A line starting with one still ends
// the top of the page, where its date may stand.
const OTHER_SIGNS: readonly string[] = [">", "<", "—"];

/**
 * The items of the pages read for Actions, in page order, by the user's sign table.
 *
 * Code over the transcript, never a second model call. A line that starts with a sign of the table
 * (`signedBy`) becomes an item of that row's kind and tag; every other line gives none -- `>`, `<`,
 * `—`, a struck line, a line without a sign. `pages` are the pages read with the current Actions prompt
 * (`SyncIndexRow.pagePrompts`), so each was read successfully: a failed or blank page, or a unit with no
 * per-page answer, has no record and gives no item.
 *
 * Each item's due date counts from the date written at the top of its page, else from the day the
 * plugin first saw the page. A page with neither gets due dates from absolute dates alone, their year
 * from the year anchor. An item without date words is due on the page's deadline (`pageDeadline`), unless
 * it is an event: that one happens on a day of its own, which the page does not say.
 *
 * `scenes` are the pages as drawn, which hold what their templates print. An item below a printed heading
 * gets it as a tag too (`headingTag`); a heading the writer wrote gives none. The field a template prints
 * for a day is where that day is read first, wherever on the page it stands.
 */
export function actionItems(pages: readonly TranscriptPage[], dates: ItemDates, table: readonly SignRow[], scenes: readonly { pageLabel: number; scene: RmPage | null }[]): ActionItem[] {
	// Whether a line starts with a sign: one of the table's, or another the writer marks lines with.
	const signed = (line: string): boolean => signedBy(table, line) !== null || OTHER_SIGNS.includes(FIRST_TOKEN.exec(line)?.[1] ?? "");
	const items: ActionItem[] = [];
	for (const page of pages) {
		const written = underHeadings(page.text, scenes.filter(({ pageLabel }) => pageLabel === page.pageLabel).flatMap(({ scene }) => printedHeadings(scene)));
		// What stands in the field printed for a day is that day, and no line of the page beside it.
		const inField = (label: "date" | "deadline") => written.find(({ line, heading }) => heading !== null && dayLabel(heading) === label && line.trim() !== "" && !signed(line));
		const [dateLine, deadlineLine] = [inField("date"), inField("deadline")];
		const lines = written.filter((entry) => entry !== dateLine && entry !== deadlineLine).map(({ line }) => line);
		const day = dates.firstSeen.get(page.pageLabel);
		const seen = day ? dayOf(day) : null;
		// Where a date without a year on the page takes its year from, when no date stands at its top.
		const year = seen ?? dayOf(dates.yearAnchor);
		const anchor = (dateLine && dateField(dateLine.line, year, dates.order)) ?? writtenDate(lines, signed, year, dates.order) ?? seen;
		const deadline = (deadlineLine && deadlineField(deadlineLine.line, anchor, year, dates.order)) ?? pageDeadline(lines, signed, anchor, year, dates.order);
		for (const { line, heading } of written) {
			const match = signedBy(table, line);
			if (match === null || match.text === "" || STRUCK.test(match.text)) continue;
			const { row, text } = match;
			const named = dueDate(text, anchor, year, dates.order);
			const due = named === undefined && row.tag !== EVENT_TAG ? deadline : (named ?? null);
			const field = heading === null ? null : headingTag(heading);
			const tags = [row.tag, field?.toLowerCase() === row.tag?.toLowerCase() ? null : field].filter((tag) => tag !== null);
			items.push({ kind: row.kind, text, tags, pageLabel: page.pageLabel, embedPage: page.embedPage, ...(due === null ? {} : { due }) });
		}
	}
	return items;
}

/** The lines of a page, each with the printed heading it stands under; the printed headings themselves are none. */
function underHeadings(text: string, printed: readonly string[]): { line: string; heading: string | null }[] {
	let heading: string | null = null;
	return text.split("\n").flatMap((line) => {
		const own = headingOf(line, printed);
		if (own === undefined) return [{ line, heading }];
		heading = own;
		return [];
	});
}

/**
 * Where the Actions block starts and ends in a note. HTML comments, like the managed block's own fence
 * end, so they render as nothing in Reading View. Everything that touches the block finds it by these,
 * never by its position or its heading.
 */
export const ACTIONS_BEGIN = "<!-- tagged-sync:actions -->";
export const ACTIONS_END = "<!-- tagged-sync:actions-end -->";

const ACTIONS_BLOCK_RE = new RegExp(`${ACTIONS_BEGIN}[\\s\\S]*?${ACTIONS_END}`);

/**
 * The Actions block a note holds, markers included and byte for byte, or "" when it has none. For a
 * rebuild that keeps the note's transcript and reads no page, so it has nothing to list items from.
 */
export function readActions(content: string): string {
	return ACTIONS_BLOCK_RE.exec(content)?.[0] ?? "";
}

// The line a block left in a note carries once Actions no longer runs for it. Not a task line, so the edit
// check hashes it as written and a rebuilt block, which reads only task lines, leaves it behind.
const STOPPED_LINE = /^Actions stopped updating on \d{4}-\d{2}-\d{2}\.$/mu;

/**
 * The Actions block of a note rewritten while Actions does not run for it -- the reader keeps no signs,
 * Pro ended, or the switch is off; one rule for all three: the block as last written, ticks included,
 * with a line under its heading saying since when it no longer updates. The first such rewrite writes
 * the line with its day (`today`, `YYYY-MM-DD`); a later one finds it and keeps it, so the date stays the
 * day Actions stopped. A note without a block gets none.
 */
export function stoppedActions(previous: string, today: string): string {
	if (previous === "" || STOPPED_LINE.test(previous)) return previous;
	const lines = previous.split("\n");
	// Every block the plugin writes opens with its marker and its heading (`renderActions`).
	lines.splice(2, 0, `Actions stopped updating on ${today}.`);
	return lines.join("\n");
}

// A task line of the block, up to its text: the status character is the one thing between the brackets.
const TASK_LINE = /^- \[.\] /u;
// What the Tasks plugin appends at the very end of a line when it ticks it (` ✅ <today>`, Tasks 8.8.0,
// checked in ticket 05), or when its status menu cancels it (` ❌ <today>`). Unticking takes it off again.
// Set to its Dataview format, it appends two spaces and a field instead.
const TICK_DATES = /(?: [✅❌] \d{4}-\d{2}-\d{2}| {2}\[(?:completion|cancelled):: \d{4}-\d{2}-\d{2}\])$/u;

/**
 * A managed block as the hand-edit check hashes it: without the task lines inside the Actions markers.
 * Those the check compares one by one (`taskLines`, `tasksEdited`), so a tick or a deleted line is no
 * edit while a changed word or an added line is. Found by the markers, not by the switch or the licence,
 * so a block left in a note after Pro ended stays safe to tick; a block without markers comes back
 * exactly as it was, and hashes as it always did.
 */
export function withoutTasks(block: string): string {
	return block.replace(ACTIONS_BLOCK_RE, (actions) =>
		actions
			.split("\n")
			.filter((line) => !TASK_LINE.test(line))
			.join("\n"),
	);
}

/**
 * The task lines of a note's Actions block, each without its status character and without a done or
 * cancelled date at its very end: what a tick in Obsidian leaves alone. [] for a note without a block.
 */
export function taskLines(content: string): string[] {
	return readActions(content)
		.split("\n")
		.filter((line) => TASK_LINE.test(line))
		.map((line) => line.replace(TASK_LINE, "- [ ] ").replace(TICK_DATES, ""));
}

/**
 * Whether the task lines of a block were edited by hand: a line that is none of those written
 * (`written`, from `taskLines`), or one more of a line than were written. A line missing is no edit --
 * the user deleted a task they are done with (`deletedTasks`).
 */
export function tasksEdited(content: string, written: readonly string[]): boolean {
	const left = [...written];
	return taskLines(content).some((line) => {
		const at = left.indexOf(line);
		if (at === -1) return true;
		left.splice(at, 1);
		return false;
	});
}

/** A task the user deleted from the block: the page it linked into, where that page is now, and its words. */
export interface DeletedTask {
	readonly page: number;
	readonly text: string;
}

/**
 * The tasks deleted from a block since it was written: each line of `written` that `current` lacks, its
 * page moved to where it is now. A line of a page that is gone is forgotten.
 */
export function deletedTasks(written: readonly string[], current: string, moves: PageMoves): DeletedTask[] {
	const left = taskLines(current);
	return written.flatMap((line) => {
		const at = left.indexOf(line);
		if (at !== -1) {
			left.splice(at, 1);
			return [];
		}
		const read = previousLine(line, moves);
		return read === null || read.text === null ? [] : [{ page: read.page, text: read.text }];
	});
}

/** Deleted tasks remembered from earlier writes, each page moved to where it is now; a gone page's are forgotten. */
export function movedDeleted(deleted: readonly DeletedTask[], moves: PageMoves): DeletedTask[] {
	return deleted.flatMap((task) => {
		const page = moves(task.page);
		return page === null ? [] : [{ page, text: task.text }];
	});
}

/**
 * Where a page the previous block links to is now: the `#page=` number it has in this render, or null
 * when it is gone. The same number back when nothing tells (`pageMoves` in the sync engine).
 */
export type PageMoves = (page: number) => number | null;

/** What {@link renderActions} builds a block from. */
export interface ActionsBlockInput {
	/** The note's embed, which each task line links into. */
	readonly embedPath: string;
	/** The items of the pages read for Actions now (`actionItems`). */
	readonly items: readonly ActionItem[];
	/** The note's block as it stands (`readActions`), "" for a note without one. */
	readonly previous: string;
	/** Where each page the previous block links to is now. */
	readonly moves: PageMoves;
	/** Whether the page at a `#page=` number was read for Actions now. */
	readonly reread: (page: number) => boolean;
	/** The line naming the pages the block does not cover (`otherPagesLine`), "" for none. */
	readonly others: string;
	/** The user's heading (`TaggedSyncData.actionsHeading`). */
	readonly heading: string;
	/**
	 * Whether a task's words stood on its page, by the page's label, when the note was last written. A
	 * ticked line kept after its words left the page gives its tick to no new line.
	 */
	readonly fresh: (pageLabel: number, text: string) => boolean;
	/** The tasks the user deleted from the block (`deletedTasks`, `movedDeleted`): none of them comes back. */
	readonly deleted: readonly DeletedTask[];
}

/** What {@link renderActions} gives back: the block, and the deleted tasks to remember for the next write. */
export interface RenderedActions {
	readonly block: string;
	readonly deleted: DeletedTask[];
}

/**
 * The Actions block of a note, or "" when its pages hold no item: no empty heading ever ships.
 *
 * One line per item in page order, in the form the Tasks plugin reads: the checkbox, the text, the
 * link to the page in the form the digest uses, then the tag. The link comes before the tag because
 * Tasks reads its own fields only at the end of a line: the due date goes last, in its `📅` form.
 *
 * `items` come from the pages read for Actions now (`reread`, by `#page=` number). The ticks of the
 * `previous` block carry over to the same page, wherever `moves` says it is now. A page still in the
 * note but not read for Actions now -- read while Actions was off, with an earlier sign table, or not
 * read at all this time -- keeps its lines of the previous block as last written, open ones too: its
 * signs were not read again, so nothing says its tasks changed. The block is headed `heading`; the
 * previous one is found by its markers, so a new heading keeps the ticks. A task the user deleted stays
 * out (`deleted`).
 */
export function renderActions({ embedPath, items, previous, moves, reread, others, heading, fresh, deleted }: ActionsBlockInput): RenderedActions {
	const all: BlockLine[] = items.map((item) => {
		const box = item.kind === "done" ? "[x]" : "[ ]";
		const tags = item.tags.map((tag) => ` ${tag}`).join("");
		const due = item.due === undefined ? "" : ` 📅 ${item.due}`;
		const line = `- ${box} ${item.text} ${pageLink(embedPath, item.embedPage, item.pageLabel)}${tags}${due}`;
		return { page: item.embedPage, text: normal(item.text), due: item.due ?? null, line, done: item.kind === "done" };
	});
	// A deleted task is remembered while its page shows it, by the words read now, and while its page is
	// not read again; once a reading of its page lacks it, it is forgotten.
	const gone = pairs(all, deleted);
	const lines = all.filter((line) => !gone.has(line));
	const taken = new Set(gone.values());
	const remembered = [...[...gone.keys()].map(({ page, text }) => ({ page, text })), ...deleted.filter((task) => !taken.has(task) && !reread(task.page))];
	const block = withPreviousTicks(lines, previousLines(previous, moves), reread, fresh);
	if (block.length === 0) return { block: "", deleted: remembered };
	// The line naming the pages the block does not cover (`otherPagesLine`) goes after the tasks, a blank
	// line between: right under a task line, Markdown would read it as part of that task.
	return { block: [ACTIONS_BEGIN, `## ${heading}`, ...block, ...(others === "" ? [] : ["", others]), ACTIONS_END].join("\n"), deleted: remembered };
}

/**
 * The line of the block that names the note's other pages, or "" when there are none: the pages read with
 * today's prompt while Actions was off -- before it was first on, or during a pause -- and the pages read
 * with an earlier sign table. The block takes no new item from either, as the signs on them may not have
 * been kept. Both can stand in the one line, which ends with what brings them in.
 */
export function otherPagesLine(whileOff: readonly number[], earlierTable: readonly number[]): string {
	const parts = [
		...(whileOff.length === 0 ? [] : [`${pagesNamed(whileOff)} read while Actions was off.`]),
		...(earlierTable.length === 0 ? [] : [`${pagesNamed(earlierTable)} read with an earlier sign table.`]),
	];
	return parts.length === 0 ? "" : [...parts, "Run Re-transcribe this note."].join(" ");
}

/** "Page 3 was", "Pages 1–2, 5 were": pages in page order, a run of them as a range. */
function pagesNamed(labels: readonly number[]): string {
	const runs: [number, number][] = [];
	for (const label of labels) {
		const last = runs[runs.length - 1];
		if (last !== undefined && label === last[1] + 1) {
			last[1] = label;
		} else {
			runs.push([label, label]);
		}
	}
	const list = runs.map(([from, to]) => (from === to ? `${from}` : `${from}–${to}`)).join(", ");
	return labels.length === 1 ? `Page ${list} was` : `Pages ${list} were`;
}

// The fixed text of a task line's link to its page, around the embed path, the page and its label. One
// definition for the link written and for the pattern that reads it back (`PREVIOUS_LINE`): a change to
// the link cannot leave the pattern behind and silently drop every tick.
const PAGE_LINK = ["[[", "#page=", "|Page ", "]]"] as const;

/** The link of a task line to its page, in the form the digest uses. */
function pageLink(embedPath: string, embedPage: number, pageLabel: number): string {
	const [open, page, label, close] = PAGE_LINK;
	return `${open}${embedPath}${page}${embedPage}${label}${pageLabel}${close}`;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const [LINK_OPEN, LINK_PAGE, LINK_LABEL, LINK_CLOSE] = PAGE_LINK.map(escapeRegExp);
// A task line of a previous block, cut where a tick is read: its status character, its text, the embed
// and page its link points into, and what follows the link. The text runs to the last page link, so a
// link written in the text stays text; what follows the link -- tag, Tasks fields, done date -- is the
// plugin's and Tasks' own.
const PREVIOUS_LINE = new RegExp(`^- \\[(.)\\] (.*) ${LINK_OPEN}([^\\]\\n]*)${LINK_PAGE}(\\d+)${LINK_LABEL}(\\d+)${LINK_CLOSE}(.*)$`, "u");
// The due date the plugin wrote on a line.
const DUE = / 📅 (\d{4}-\d{2}-\d{2})/u;
// A tick is Tasks' done status, the one its toggle and a checkbox click set. Any other status character
// means nothing here: the line takes what the tablet says.
const TICKED = /^[xX]$/u;
// The done date Tasks put at the very end of the line when it was ticked, in either of its formats.
const DONE_DATE = /(?: ✅ \d{4}-\d{2}-\d{2}| {2}\[completion:: \d{4}-\d{2}-\d{2}\])$/u;
// The place of a line whose page is gone: after every page of the note.
const NO_PAGE = Number.MAX_SAFE_INTEGER;

/** A task's words as lines are compared: whitespace runs collapsed, the ends trimmed. Case and punctuation count. */
export const normal = (text: string): string => text.replace(/\s+/gu, " ").trim();

const digitRuns = (text: string): string => (text.match(/\d+/gu) ?? []).join(" ");

/**
 * Whether two readings of a page may be one line read twice: the same words, or a letter or two off --
 * at most two edits and at most a fifth of the longer text -- with the same digits and no two different
 * due dates. A re-reading after new ink elsewhere on the page can misread a letter; a changed number or
 * day is another task.
 */
function near(a: { text: string; due: string | null }, b: { text: string; due: string | null }): boolean {
	if (a.due !== null && b.due !== null && a.due !== b.due) return false;
	if (digitRuns(a.text) !== digitRuns(b.text)) return false;
	const distance = levenshtein(a.text, b.text);
	return distance <= 2 && distance <= 0.2 * Math.max(a.text.length, b.text.length);
}

/**
 * Pairs new lines with earlier ones of the same page, each at most once. First the same words, the n-th
 * new line of a text with the n-th earlier one, in order. Then a line read a letter or two off (`near`),
 * only where the pair is each other's one close line among all still unpaired on the page (`rivals`,
 * the earlier lines that compete without being paired themselves): a wrong pair hides an open task.
 */
function pairs<E extends { readonly page: number; readonly text: string; readonly due?: string | null }>(
	lines: readonly BlockLine[],
	earlier: readonly E[],
	rivals: readonly { readonly page: number; readonly text: string; readonly due?: string | null }[] = [],
): Map<BlockLine, E> {
	const paired = new Map<BlockLine, E>();
	const taken = new Set<E>();
	for (const line of lines) {
		const pair = earlier.find((candidate) => candidate.page === line.page && candidate.text === line.text && !taken.has(candidate));
		if (pair === undefined) continue;
		paired.set(line, pair);
		taken.add(pair);
	}
	const view = (entry: { readonly text: string; readonly due?: string | null }) => ({ text: entry.text, due: entry.due ?? null });
	const open = lines.filter((line) => !paired.has(line));
	const others = [...earlier.filter((entry) => !taken.has(entry)), ...rivals];
	// Judged on the lines as the first pass left them: two mutual pairs never share a line or an entry.
	for (const entry of others) {
		if (!earlier.includes(entry as E)) continue;
		const close = open.filter((line) => line.page === entry.page && near(view(line), view(entry)));
		if (close.length !== 1) continue;
		const [line] = close;
		const competing = others.filter((other) => other.page === line.page && near(view(line), view(other)));
		if (competing.length !== 1 || competing[0] !== entry) continue;
		paired.set(line, entry as E);
	}
	return paired;
}

/** A task line of the block: the page it links into, its words (`normal`), its due date, the line itself, and whether it is done. */
interface BlockLine {
	readonly page: number;
	readonly text: string;
	readonly due: string | null;
	readonly line: string;
	readonly done: boolean;
}

/**
 * A task line of the previous block, with its tick: the done date it ends with ("" without one), or null
 * when it is not ticked. Its page is where that page is now, and its line links there; `label` is the
 * page label it was written with. A line of a page that is gone loses its link, as the number in it is
 * another page's sooner or later, and has no text here: no new line takes its tick.
 */
interface PreviousLine {
	readonly page: number;
	readonly label: number;
	readonly text: string | null;
	readonly due: string | null;
	readonly line: string;
	readonly tick: string | null;
}

/** The task lines of the previous block, in block order, each with the page it links into moved to where that page is now. */
function previousLines(previous: string, moves: PageMoves): PreviousLine[] {
	return previous.split("\n").flatMap((line) => previousLine(line, moves) ?? []);
}

/** One line of the previous block as {@link previousLines} gives it, or null for a line that is no task. */
function previousLine(line: string, moves: PageMoves): PreviousLine | null {
	if (!TASK_LINE.test(line)) return null;
	const tick = TICKED.test(line.charAt(3)) ? (DONE_DATE.exec(line)?.[0] ?? "") : null;
	const gone = (without: string): PreviousLine => ({ page: NO_PAGE, label: 0, text: null, due: null, line: without, tick });
	const match = PREVIOUS_LINE.exec(line);
	// Without its link: an earlier write found its page gone.
	if (match === null) return gone(line);
	const [, status, text, embedPath, written, label, rest] = match;
	const was = Number(written);
	const page = moves(was);
	const due = DUE.exec(rest)?.[1] ?? null;
	if (page === null) return gone(`- [${status}] ${text}${rest}`);
	// Moved pages are a notebook's, whose link names the page by its place: both numbers follow it.
	const moved = page === was ? line : `- [${status}] ${text} ${pageLink(embedPath, page, page)}${rest}`;
	return { page, label: Number(label), text: normal(text), due, line: moved, tick };
}

/**
 * The block a rewrite keeps while Actions does not run for the note, each task line linking to where its
 * page is now, or without a link when its page is gone; every other line as written. The row this rewrite
 * stores names the pages by their new places, so a link left behind would be read against another page
 * once Actions runs again.
 */
export function movedActions(previous: string, moves: PageMoves): string {
	return previous
		.split("\n")
		.map((line) => previousLine(line, moves)?.line ?? line)
		.join("\n");
}

/**
 * The new lines with the ticks of the previous block, in page order.
 *
 * A new line pairs with a previous line of its page (`pairs`): the same words first, equal lines in page
 * order, so the tick of the second of two equal lines goes to the second; then the same line read a letter
 * or two off. A tick turns the new line done and carries its done date to the end of the line; done wins,
 * so a line the tablet marks done stays done whatever the previous line said. A ticked line kept after its
 * words left its page (not `fresh`) gives its tick to no line, though it still stands in the way of one
 * read a letter off.
 *
 * A ticked line that no new line takes stays as it was, after the new lines of its page: a tick is never
 * lost while Actions runs for the note -- until a line close to it on its page is done too, which says
 * the same. So does an open line of a page in the note that was not `reread`; an open line of a page that
 * is gone does not. A ticked line of a page that is gone stands last, without its link.
 */
function withPreviousTicks(
	lines: readonly BlockLine[],
	previous: readonly PreviousLine[],
	reread: (page: number) => boolean,
	fresh: (pageLabel: number, text: string) => boolean,
): string[] {
	type Matchable = PreviousLine & { readonly text: string };
	const matchable = previous.filter((line): line is Matchable => line.text !== null);
	const stale = matchable.filter((line) => line.tick !== null && !fresh(line.label, line.text));
	const paired = pairs(
		lines,
		matchable.filter((line) => !stale.includes(line)),
		stale,
	);
	const taken = new Set<PreviousLine>(paired.values());
	const kept = lines.map((line) => {
		const pair = paired.get(line);
		return pair === undefined || pair.tick === null ? line : { ...line, done: true, line: `${line.line.replace(TASK_LINE, "- [x] ")}${pair.tick}` };
	});
	const settled = (line: Matchable): boolean => reread(line.page) && kept.some((done) => done.done && done.page === line.page && near(done, line));
	const left = previous.filter((line) => !taken.has(line) && (line.text === null ? line.tick !== null : line.tick !== null ? !settled(line as Matchable) : !reread(line.page)));
	return [...kept, ...left].sort((a, b) => a.page - b.page).map(({ line }) => line);
}
