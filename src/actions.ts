// Actions (Pro): the tasks a handwritten page marks with a sign, listed in its note after the transcript.
//
// Spec: `docs/specs/actions-from-signs.md`. The extraction is code over the transcript, never a
// second model call; what makes it possible is the sign-keeping prompt in `llm-transcript.ts`.

import { dateField, type DateOrder, dayOf, deadlineField, dueDate, pageDeadline, writtenDate } from "./due-dates";
import { dayLabel, headingOf, headingTag, printedHeadings } from "./form-fields";
import { levenshtein } from "./levenshtein";
import type { Entitlement } from "./licence-state";
import { lineInks, MEASURED_SIGNS } from "./llm-transcript";
import type { TranscriptPage } from "./note-builder";
import { ACTIONS_BEGIN, ACTIONS_END, alike, dueOf, normal, type NoteTask, pageLink, relinked, replaceTasks, taskParts, ticked, tickOf, withChanges } from "./note-tasks";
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
	/** The tag every task gets besides its own, such as the one a task app looks for (`TaggedSyncData.actionsTag`); null for none. */
	readonly tag: string | null;
	/** Whether the signs written in books and articles give tasks too (`TaggedSyncData.actionsInBooks`); a planner's or a form's always do. */
	readonly books: boolean;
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
export const EVENT_TAG = "#event";

const BOX_ROWS: readonly SignRow[] = [
	{ sign: EMPTY_BOX, kind: "open", tag: null },
	{ sign: TICKED_BOX, kind: "done", tag: null },
];

/**
 * The sign table a vault has until the user writes their own (`TaggedSyncData.signTable`): the user's
 * bullet-journal notation, with the event circle as an open task tagged `#event`, and the two boxes, so the
 * printed checkboxes of a template count as they are.
 */
export const DEFAULT_SIGN_TABLE: readonly SignRow[] = [
	{ sign: "•", kind: "open", tag: null },
	{ sign: "X", kind: "done", tag: null },
	{ sign: "○", kind: "open", tag: EVENT_TAG },
	...BOX_ROWS,
];

/** A table from before the boxes were in the default, with the box rows it lacks. One emptied on purpose stays empty. */
export function withBoxRows(table: readonly SignRow[]): readonly SignRow[] {
	return table.length === 0 ? table : [...table, ...BOX_ROWS.filter(({ sign }) => !table.some((row) => row.sign === sign))];
}

/**
 * What a model may write for a drawn sign besides the sign itself. A drawn X comes back as x or × as
 * often as X. Kept by sign rather than stored in the row, so an X row the user removes and adds again
 * reads the same.
 */
const READINGS: Readonly<Record<string, readonly string[]>> = { X: ["x", "×"] };

/**
 * What a model may write for a ticked box when it leaves the box out. Not among the {@link READINGS}: a
 * user may have a row for a tick beside the one for the box, and that row then counts.
 */
const TICKS: readonly string[] = ["✓", "✔"];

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
	return row.tag === null ? null : tagRefusal(row.tag);
}

/** Why a tag, `#` and all, is not taken: one Obsidian would not read as a tag. Null when it is. */
export function tagRefusal(tag: string): string | null {
	return TAG.test(tag) && !DIGITS_ONLY.test(tag) ? null : "A tag is one word of letters, digits, _, - or /, and not only digits.";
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

/** A sign as a line may start with it: the row's own, or what a model writes for it (`READINGS`, `TICKS`). */
interface SignForm {
	readonly row: SignRow;
	readonly sign: string;
}

/** Every form of every sign of the table, the longest first and in table order among equals: "!!" is tried before "!". */
function signForms(table: readonly SignRow[]): SignForm[] {
	const ticks = TICKS.filter((tick) => !table.some(({ sign }) => sign === tick));
	return table
		.flatMap((row) => [row.sign, ...(READINGS[row.sign] ?? []), ...(row.sign === TICKED_BOX ? ticks : [])].map((sign) => ({ row, sign })))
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
	/** The tag of its sign, then the one of the printed heading it stands under, then the one every task gets. */
	readonly tags: readonly string[];
	/** The notebook page ordinal a human reads. */
	readonly pageLabel: number;
	/** The `#page=` anchor into the embed. */
	readonly embedPage: number;
	/** The day the line's date words name, else the page's deadline, as `YYYY-MM-DD`; absent without either. */
	readonly due?: string;
	/** The ink the line was read from (`lineInks`); null where that cannot be told. */
	readonly ink: string | null;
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

/** Whether a line starts with a sign: one of the table's, or another the writer marks lines with. */
export function startsWithSign(table: readonly SignRow[], line: string): boolean {
	return signedBy(table, line) !== null || OTHER_SIGNS.includes(FIRST_TOKEN.exec(line)?.[1] ?? "");
}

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
 * for a day is where that day is read first, wherever on the page it stands. Every item gets `every`, the
 * tag for all tasks, after its own.
 */
export function actionItems(
	pages: readonly TranscriptPage[],
	dates: ItemDates,
	table: readonly SignRow[],
	scenes: readonly { pageLabel: number; scene: RmPage | null }[],
	every: string | null,
): ActionItem[] {
	const signed = (line: string): boolean => startsWithSign(table, line);
	const items: ActionItem[] = [];
	for (const page of pages) {
		const scene = scenes.find(({ pageLabel }) => pageLabel === page.pageLabel)?.scene ?? null;
		const inks = lineInks(scene, page.text);
		const written = underHeadings(page.text, printedHeadings(scene));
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
		for (const { line, heading, at } of written) {
			const match = signedBy(table, line);
			if (match === null || match.text === "" || STRUCK.test(match.text)) continue;
			const { row, text } = match;
			const named = dueDate(text, anchor, year, dates.order);
			const due = named === undefined && row.tag !== EVENT_TAG ? deadline : (named ?? null);
			const all = [row.tag, heading === null ? null : headingTag(heading), every].filter((tag) => tag !== null);
			const tags = all.filter((tag, i) => all.findIndex((other) => other.toLowerCase() === tag.toLowerCase()) === i);
			items.push({ kind: row.kind, text, tags, pageLabel: page.pageLabel, embedPage: page.embedPage, ...(due === null ? {} : { due }), ink: inks[at] });
		}
	}
	return items;
}

/** The lines of a page, each with its place in the text and the printed heading it stands under; the printed headings themselves are none. */
function underHeadings(text: string, printed: readonly string[]): { line: string; heading: string | null; at: number }[] {
	let heading: string | null = null;
	return text.split("\n").flatMap((line, at) => {
		const own = headingOf(line, printed);
		if (own === undefined) return [{ line, heading, at }];
		heading = own;
		return [];
	});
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

/** A task the user deleted from the block: the page it linked into, where that page is now, and its words on the page. */
export interface DeletedTask {
	readonly page: number;
	readonly text: string;
}

/**
 * The tasks deleted from a block since it was written, from the lines their pages gave (`NoteTasks.missing`),
 * each page moved to where it is now. A task of a page that is gone is forgotten.
 */
export function deletedTasks(missing: readonly string[], moves: PageMoves): DeletedTask[] {
	return missing.flatMap((line) => {
		const { text, link } = taskParts(line);
		const page = link === null ? null : moves(link.page);
		return page === null ? [] : [{ page, text: normal(text) }];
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
	/** The tasks of the note's block as it stands (`noteTasks`), [] for a note without one. */
	readonly previous: readonly NoteTask[];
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

/** What {@link renderActions} gives back: the block, and what to remember for the next write. */
export interface RenderedActions {
	readonly block: string;
	/** The line its page alone gives for each task line of the block, in its order (`WrittenTasks.page`). */
	readonly pageLines: string[];
	/** The ink each task line was read from (`WrittenTasks.ink`), in the same order. */
	readonly inks: string[];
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
 * `previous` block, and what the user or a task app changed on its lines, carry over to the same page,
 * wherever `moves` says it is now. A page still in the
 * note but not read for Actions now -- read while Actions was off, with an earlier sign table, or not
 * read at all this time -- keeps its lines of the previous block as last written, open ones too: its
 * signs were not read again, so nothing says its tasks changed. The block is headed `heading`; the
 * previous one is found by its markers, so a new heading keeps the ticks. A task the user deleted stays
 * out (`deleted`).
 */
export function renderActions({ embedPath, items, previous, moves, reread, others, heading, fresh, deleted }: ActionsBlockInput): RenderedActions {
	const all: BlockLine[] = items.map((item) => {
		const tags = item.tags.map((tag) => ` ${tag}`).join("");
		const due = item.due === undefined ? "" : ` 📅 ${item.due}`;
		const line = `- [ ] ${item.text} ${pageLink(embedPath, item.embedPage, item.pageLabel)}${tags}${due}`;
		return { page: item.embedPage, text: normal(item.text), due: item.due ?? null, line, done: item.kind === "done", ink: item.ink ?? "" };
	});
	// A deleted task is remembered while its page shows it, by the words read now, and while its page is
	// not read again; once a reading of its page lacks it, it is forgotten.
	const gone = pairs(all, deleted);
	const lines = all.filter((line) => !gone.has(line));
	const taken = new Set(gone.values());
	const remembered = [...[...gone.keys()].map(({ page, text }) => ({ page, text })), ...deleted.filter((task) => !taken.has(task) && !reread(task.page))];
	const tasks = withPrevious(
		lines,
		previous.map((task) => previousLine(task, moves)),
		reread,
		fresh,
	);
	if (tasks.length === 0) return { block: "", pageLines: [], inks: [], deleted: remembered };
	// The line naming the pages the block does not cover (`otherPagesLine`) goes after the tasks, a blank
	// line between: right under a task line, Markdown would read it as part of that task.
	return {
		block: [ACTIONS_BEGIN, `## ${heading}`, ...tasks.flatMap(({ line, below }) => [line, ...below]), ...(others === "" ? [] : ["", others]), ACTIONS_END].join("\n"),
		pageLines: tasks.map(({ page }) => page),
		inks: tasks.map(({ ink }) => ink ?? ""),
		deleted: remembered,
	};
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

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// The place of a line whose page is gone: after every page of the note.
const NO_PAGE = Number.MAX_SAFE_INTEGER;

const digitRuns = (text: string): string => (text.match(/\d+/gu) ?? []).join(" ");

/** The numbers of a text: its words that start with a digit ("14:00", "3pm"). A digit inside a word ("ROOM10") may be a letter misread. */
const numbers = (text: string): string => digitRuns(text.split(" ").filter((word) => /^[^\p{L}\p{N}]*\d/u.test(word)).join(" "));

/** A line's words and due date, as two readings of it are compared. */
interface Reading {
	readonly text: string;
	readonly due: string | null;
}

const otherDay = (a: Reading, b: Reading): boolean => a.due !== null && b.due !== null && a.due !== b.due;

/**
 * Whether two readings of a page may be one line read twice: the same words, or a letter or two off --
 * at most two edits and at most a fifth of the longer text -- with the same `digits` and no two different
 * due dates. A re-reading after new ink elsewhere on the page can misread a letter; a changed number or
 * day is another task.
 */
function near(a: Reading, b: Reading, digits: (text: string) => string = digitRuns): boolean {
	if (otherDay(a, b) || digits(a.text) !== digits(b.text)) return false;
	const distance = levenshtein(a.text, b.text);
	return distance <= 2 && distance <= 0.2 * Math.max(a.text.length, b.text.length);
}

/** How much of the longer text two readings of one done line may differ by. */
const DONE_SHARE = 0.4;

/**
 * Pairs the lines the tablet marks done, of those no task took, with the ticked tasks no line took: the
 * closest one of the page with the same numbers and day, up to {@link DONE_SHARE} off. That much is safe
 * only between two done lines, as nothing open hides. The two must stand in the same place among the lines
 * already `paired`: a line the reading skipped keeps its own tick for when it is read again.
 */
function donePairs(lines: readonly BlockLine[], previous: readonly MatchableLine[], paired: ReadonlyMap<BlockLine, MatchableLine>): Map<BlockLine, MatchableLine> {
	const samePlace = (line: BlockLine, task: MatchableLine): boolean =>
		[...paired].every(([other, its]) => other.page !== line.page || lines.indexOf(other) < lines.indexOf(line) === previous.indexOf(its) < previous.indexOf(task));
	const taken = new Set<MatchableLine>(paired.values());
	const found = new Map<BlockLine, MatchableLine>();
	for (const line of lines) {
		if (!line.done || paired.has(line)) continue;
		const off = (task: MatchableLine): number => levenshtein(line.text, task.text) / Math.max(line.text.length, task.text.length);
		const [closest] = previous
			.filter((task) => task.tick !== null && !taken.has(task) && task.page === line.page && !otherDay(line, task) && numbers(line.text) === numbers(task.text))
			.filter((task) => off(task) <= DONE_SHARE && samePlace(line, task))
			.sort((a, b) => off(a) - off(b));
		if (closest === undefined) continue;
		found.set(line, closest);
		taken.add(closest);
	}
	return found;
}

/**
 * How much of the longer text two readings of the same ink may differ by. Past that they are two lines: the
 * reader ran two lines into one and cut another in two, so the count was right and the places were not.
 */
const INK_SHARE = 0.6;

/**
 * Pairs new lines with earlier ones of the same page, each at most once. First the same words, the n-th
 * new line of a text with the n-th earlier one, in order. Then the same ink, whatever it was read as. Then
 * a line read a letter or two off (`near`), only where the pair is each other's one close line among all
 * still unpaired on the page: a wrong pair hides an open task. `rivals` are earlier lines that stand in the
 * way there, and are paired themselves by their ink alone.
 */
function pairs<E extends { readonly page: number; readonly text: string; readonly due?: string | null; readonly ink?: string }>(
	lines: readonly BlockLine[],
	earlier: readonly E[],
	rivals: readonly E[] = [],
): Map<BlockLine, E> {
	const paired = new Map<BlockLine, E>();
	const taken = new Set<E>();
	for (const line of lines) {
		const pair = earlier.find((candidate) => candidate.page === line.page && candidate.text === line.text && !taken.has(candidate));
		if (pair === undefined) continue;
		paired.set(line, pair);
		taken.add(pair);
	}
	const sameInk = (line: BlockLine, entry: E): boolean =>
		entry.page === line.page && entry.ink === line.ink && levenshtein(entry.text, line.text) <= INK_SHARE * Math.max(entry.text.length, line.text.length);
	for (const line of lines) {
		if (line.ink === "" || paired.has(line)) continue;
		const pair = [...earlier, ...rivals].find((candidate) => !taken.has(candidate) && sameInk(line, candidate));
		if (pair === undefined) continue;
		paired.set(line, pair);
		taken.add(pair);
	}
	const view = (entry: { readonly text: string; readonly due?: string | null }) => ({ text: entry.text, due: entry.due ?? null });
	const open = lines.filter((line) => !paired.has(line));
	const others = [...earlier, ...rivals].filter((entry) => !taken.has(entry));
	// Judged on the lines as the passes before left them: two mutual pairs never share a line or an entry.
	for (const entry of others) {
		if (!earlier.includes(entry)) continue;
		const close = open.filter((line) => line.page === entry.page && near(view(line), view(entry)));
		if (close.length !== 1) continue;
		const [line] = close;
		const competing = others.filter((other) => other.page === line.page && near(view(line), view(other)));
		if (competing.length !== 1 || competing[0] !== entry) continue;
		paired.set(line, entry);
	}
	return paired;
}

/**
 * Pairs the lines {@link pairs} left over with the open tasks it left over, where a line was written on or
 * rewritten on the tablet: the same page, and each the other's one likely match. What a task app put on the
 * task then stays with it, where the app would else take it for deleted. Never for a ticked task: its tick
 * would hide the new words.
 */
function rewrittenPairs(lines: readonly BlockLine[], earlier: readonly MatchableLine[]): Map<BlockLine, MatchableLine> {
	const may = (line: BlockLine, task: MatchableLine): boolean => line.page === task.page && alike(line.text, task.text, 1 / 3);
	const mutual = new Map<BlockLine, MatchableLine>();
	for (const line of lines) {
		const [task, ...others] = earlier.filter((entry) => may(line, entry));
		if (task !== undefined && others.length === 0 && lines.filter((other) => may(other, task)).length === 1) mutual.set(line, task);
	}
	return mutual;
}

/**
 * A task line a page gives, without a tick: the page it links into, its words (`normal`), its due date, the
 * line itself, whether the tablet says it is done, and the ink it was read from ("" when not known).
 */
interface BlockLine {
	readonly page: number;
	readonly text: string;
	readonly due: string | null;
	readonly line: string;
	readonly done: boolean;
	readonly ink: string;
}

/**
 * A task of the previous block (`task`), its two lines linking to where its page is now (`page`), with its
 * tick: the done date it carries ("" without one), or null when it is not ticked. `text` and `due` are what
 * the page said, whatever the note has now, as the new lines are compared with that; `label` is the page
 * label it was written with. A task of a page that is gone loses its link, as the number in it is another
 * page's sooner or later, and has no text here: no new line takes its tick.
 */
interface PreviousLine {
	readonly page: number;
	readonly label: number;
	readonly text: string | null;
	readonly due: string | null;
	readonly ink: string;
	readonly task: NoteTask;
	readonly tick: string | null;
}

/** A task of the previous block that a new line can be. */
type MatchableLine = PreviousLine & { readonly text: string };

/** A task of the previous block as {@link PreviousLine} describes it. */
function previousLine(task: NoteTask, moves: PageMoves): PreviousLine {
	const tick = tickOf(task.line);
	const { text, link, rest } = taskParts(task.page);
	const ink = task.ink ?? "";
	// Without a link, an earlier write found its page gone.
	if (link === null) return { page: NO_PAGE, label: 0, text: null, due: null, ink, task, tick };
	const page = moves(link.page);
	const moved = { ...task, line: relinked(task.line, link, page), page: relinked(task.page, link, page) };
	if (page === null) return { page: NO_PAGE, label: 0, text: null, due: null, ink, task: moved, tick };
	return { page, label: link.label, text: normal(text), due: dueOf(rest), ink, task: moved, tick };
}

/**
 * The block a rewrite keeps while Actions does not run for the note, each task line linking to where its
 * page is now, or without a link when its page is gone; every other line as written. The row this rewrite
 * stores names the pages by their new places, so a link left behind would be read against another page
 * once Actions runs again. `tasks` are the block's own (`noteTasks`).
 */
export function movedActions(previous: string, tasks: readonly NoteTask[], moves: PageMoves): Pick<RenderedActions, "block" | "pageLines" | "inks"> {
	const moved = tasks.map((task) => previousLine(task, moves).task);
	const block = replaceTasks(
		previous,
		moved.map(({ line }) => line),
	);
	return { block, pageLines: moved.map(({ page }) => page), inks: moved.map(({ ink }) => ink ?? "") };
}

/**
 * The tasks of the block in page order: the new lines, each with its tick and what the user or a task app
 * changed on it in the previous block, and the previous tasks that stay.
 *
 * A new line pairs with a previous task of its page (`pairs`): the same words first, equal lines in page
 * order, so the tick of the second of two equal lines goes to the second; then the same ink; then the same
 * line read a letter or two off. A tick turns the new line done and carries its done date to the end of the
 * line; done wins, so a line the tablet marks done stays done whatever the previous line said. A ticked line
 * kept after its words left its page (not `fresh`) gives its tick to no line but one of the same ink, though
 * it still stands in the way of one read a letter off. A line rewritten on the tablet takes over the open task it was (`rewrittenPairs`), and
 * one the tablet marks done the ticked task it was, read with quite other words (`donePairs`).
 *
 * A ticked line that no new line takes stays as it was, after the new lines of its page: a tick is never
 * lost while Actions runs for the note -- until a line close to it on its page is done too, which says
 * the same. So does an open line of a page in the note that was not `reread`; an open line of a page that
 * is gone does not. Lines the user or a task app wrote beneath a task are not the plugin's to delete, so
 * they keep it. A line kept of a page that is gone stands last, without its link.
 */
function withPrevious(
	lines: readonly BlockLine[],
	previous: readonly PreviousLine[],
	reread: (page: number) => boolean,
	fresh: (pageLabel: number, text: string) => boolean,
): NoteTask[] {
	const matchable = previous.filter((line): line is MatchableLine => line.text !== null);
	const stale = matchable.filter((line) => line.tick !== null && !fresh(line.label, line.text));
	const paired = pairs(
		lines,
		matchable.filter((line) => !stale.includes(line)),
		stale,
	);
	const matched = new Set<PreviousLine>(paired.values());
	const rewritten = rewrittenPairs(
		lines.filter((line) => !paired.has(line)),
		matchable.filter((line) => line.tick === null && !matched.has(line)),
	);
	const again = donePairs(lines, matchable, new Map([...paired, ...rewritten]));
	const kept = lines.map((line) => {
		const pair = paired.get(line) ?? rewritten.get(line) ?? again.get(line);
		const own = pair === undefined ? line.line : withChanges(pair.task, line.line, rewritten.has(line));
		const tick = pair?.tick ?? (line.done ? "" : null);
		return { ...line, done: tick !== null, task: { line: tick === null ? own : ticked(own, tick), page: line.line, below: pair?.task.below ?? [], ink: line.ink || (pair?.ink ?? "") } };
	});
	const taken = new Set<PreviousLine>([...matched, ...rewritten.values(), ...again.values()]);
	const settled = (line: MatchableLine): boolean => reread(line.page) && kept.some((done) => done.done && done.page === line.page && near(done, line, numbers));
	const stays = (line: PreviousLine): boolean => {
		if (line.task.below.length > 0) return true;
		if (line.text === null) return line.tick !== null;
		return line.tick === null ? !reread(line.page) : !settled(line as MatchableLine);
	};
	const left = previous.filter((line) => !taken.has(line) && stays(line));
	return [...kept, ...left].sort((a, b) => a.page - b.page).map(({ task }) => task);
}
