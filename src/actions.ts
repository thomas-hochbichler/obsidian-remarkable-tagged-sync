// Actions (Pro): the tasks a handwritten page marks with a sign, listed at the top of its note.
//
// Spec: `docs/specs/actions-from-signs.md`. The extraction is code over the transcript, never a
// second model call; what makes it possible is the sign-keeping prompt in `llm-transcript.ts`.

import { type DateOrder, dayOf, dueDate, writtenDate } from "./due-dates";
import type { Entitlement } from "./licence-state";
import type { TranscriptPage } from "./note-builder";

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

/** What a sign makes of a line: a task still to do, or one already done. */
export type ActionKind = "open" | "done";

/** One row of the sign table: a sign, the kind of item it makes, and the tag the item carries, if any. */
export interface SignRow {
	readonly sign: string;
	/** What a model may write for the drawn sign besides the sign itself; none when it writes the sign alone. */
	readonly readings?: readonly string[];
	readonly kind: ActionKind;
	readonly tag: string | null;
}

/**
 * The sign table every vault has until ticket 08 lets the user write their own: the user's
 * bullet-journal notation, with the event circle as an open task tagged `#event`. A drawn X comes
 * back as x or × as often as X.
 */
export const DEFAULT_SIGN_TABLE: readonly SignRow[] = [
	{ sign: "•", kind: "open", tag: null },
	{ sign: "X", readings: ["x", "×"], kind: "done", tag: null },
	{ sign: "○", kind: "open", tag: "#event" },
];

/**
 * The sign table the sync reads with, for what reports on it ("Copy diagnostics"). The default table
 * until ticket 08 lets the user write their own; then this is the one place to read the setting from.
 */
export function signTable(): readonly SignRow[] {
	return DEFAULT_SIGN_TABLE;
}

/** Whether a line's first token is this row's sign, as drawn or as a model reads it. */
function readsAs(row: SignRow, token: string): boolean {
	return row.sign === token || (row.readings ?? []).includes(token);
}

/** One item of a page: what the line said after its sign, and where it was written. */
export interface ActionItem {
	readonly kind: ActionKind;
	/** The rest of the line, as written. */
	readonly text: string;
	readonly tag: string | null;
	/** The notebook page ordinal a human reads. */
	readonly pageLabel: number;
	/** The `#page=` anchor into the embed. */
	readonly embedPage: number;
	/** The day the line's date words name, as `YYYY-MM-DD`; absent when they name none. */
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

// The first token of a line and the rest after one space. A sign counts only with a space after it,
// so "Xylophon kaufen" is no done task.
const SIGNED_LINE = /^\s*(\S+) (.*)$/;
// A struck-through task is one the writer gave up, whatever sign it starts with: its whole text one
// struck span. "~~a~~ und ~~b~~" is two spans with plain text between them, a task still to do.
const STRUCK = /^~~(?:(?!~~).)+~~$/;
// The bullet-journal signs the prompt keeps that make no item. A line starting with one still ends
// the top of the page, where its date may stand.
const OTHER_SIGNS: readonly string[] = [">", "<", "—"];

/** Whether a line starts with a sign: one of the table's, or another the writer marks lines with. */
function signed(line: string): boolean {
	const token = SIGNED_LINE.exec(line)?.[1];
	return token !== undefined && (OTHER_SIGNS.includes(token) || DEFAULT_SIGN_TABLE.some((row) => readsAs(row, token)));
}

/**
 * The items of a unit's transcribed pages, in page order, by the default sign table.
 *
 * Code over the transcript, never a second model call. A line whose first token is a sign of the table
 * becomes an item of that row's kind and tag; every other line gives none -- `>`, `<`, `—`, a struck
 * line, a line without a sign. Only pages read successfully say anything: a failed or blank page has
 * no text, and a unit with no per-page answer (`null`) has no page to link an item to.
 *
 * Each item's due date counts from the date written at the top of its page, else from the day the
 * plugin first saw the page. A page with neither gets due dates from absolute dates alone, their year
 * from the year anchor.
 */
export function actionItems(pages: readonly TranscriptPage[] | null, dates: ItemDates): ActionItem[] {
	const items: ActionItem[] = [];
	for (const page of pages ?? []) {
		if (page.status !== "ok") continue;
		const lines = page.text.split("\n");
		const day = dates.firstSeen.get(page.pageLabel);
		const seen = day ? dayOf(day) : null;
		// Where a date without a year on the page takes its year from, when no date stands at its top.
		const year = seen ?? dayOf(dates.yearAnchor);
		const anchor = writtenDate(lines, signed, year, dates.order) ?? seen;
		for (const line of lines) {
			const match = SIGNED_LINE.exec(line);
			if (match === null) continue;
			const row = DEFAULT_SIGN_TABLE.find((candidate) => readsAs(candidate, match[1]));
			const text = match[2].trim();
			if (row === undefined || text === "" || STRUCK.test(text)) continue;
			const due = dueDate(text, anchor, year, dates.order);
			items.push({ kind: row.kind, text, tag: row.tag, pageLabel: page.pageLabel, embedPage: page.embedPage, ...(due === null ? {} : { due }) });
		}
	}
	return items;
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
const TICK_DATES = / [✅❌] \d{4}-\d{2}-\d{2}$/u;

/**
 * A managed block as the hand-edit check sees it: inside the Actions markers, each task line without its
 * status character and without a done or cancelled date at its very end, so a tick in Obsidian is no
 * edit. Nothing else is left out -- a changed word or a moved due date still is one. Found by the
 * markers, not by the switch or the licence, so a block left in a note after Pro ended stays safe to
 * tick; a block without markers comes back exactly as it was, and hashes as it always did.
 */
export function withoutTicks(block: string): string {
	return block.replace(ACTIONS_BLOCK_RE, (actions) =>
		actions
			.split("\n")
			.map((line) => (TASK_LINE.test(line) ? line.replace(TASK_LINE, "- [ ] ").replace(TICK_DATES, "") : line))
			.join("\n"),
	);
}

/**
 * Where a page the previous block links to is now: the `#page=` number it has in this render, or null
 * when it is gone. The same number back when nothing tells (`pageMoves` in the sync engine).
 */
export type PageMoves = (page: number) => number | null;

/**
 * The Actions block of a note, or "" when its pages hold no item: no empty heading ever ships.
 *
 * One line per item in page order, in the form the Tasks plugin reads: the checkbox, the text, the
 * link to the page in the form the digest uses, then the tag. The link comes before the tag because
 * Tasks reads its own fields only at the end of a line: the due date goes last, in its `📅` form.
 *
 * The ticks of the `previous` block carry over to the same page, wherever `moves` says it is now.
 */
export function renderActions(embedPath: string, items: readonly ActionItem[], previous: string, moves: PageMoves): string {
	const lines = items.map((item) => {
		const box = item.kind === "done" ? "[x]" : "[ ]";
		const tag = item.tag === null ? "" : ` ${item.tag}`;
		const due = item.due === undefined ? "" : ` 📅 ${item.due}`;
		return `- ${box} ${item.text} ${pageLink(embedPath, item.embedPage, item.pageLabel)}${tag}${due}`;
	});
	const block = withPreviousTicks(
		items.map((item, index) => ({ page: item.embedPage, key: tickKey(item.embedPage, item.text), line: lines[index] })),
		previousLines(previous, moves),
	);
	if (block.length === 0) return "";
	return [ACTIONS_BEGIN, "## Actions", ...block, ACTIONS_END].join("\n");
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
const PREVIOUS_LINE = new RegExp(`^- \\[(.)\\] (.*) ${LINK_OPEN}([^\\]\\n]*)${LINK_PAGE}(\\d+)${LINK_LABEL}\\d+${LINK_CLOSE}(.*)$`, "u");
// A tick is Tasks' done status, the one its toggle and a checkbox click set. Any other status character
// means nothing here: the line takes what the tablet says.
const TICKED = /^[xX]$/u;
// The done date Tasks put at the very end of the line when it was ticked.
const DONE_DATE = / ✅ \d{4}-\d{2}-\d{2}$/u;

/**
 * Where a tick may go: the same page, and the same text once whitespace runs are collapsed and the ends
 * trimmed. Case and punctuation count. No fuzzy matching: a wrong match would hide an open task, which
 * is worse than an old ticked line beside a new open one when a re-reading changes a word.
 */
function tickKey(embedPage: number, text: string): string {
	return `${embedPage}\n${text.replace(/\s+/gu, " ").trim()}`;
}

/** A task line of the block: the page it links into, where a tick may go (`tickKey`), and the line itself. */
interface BlockLine {
	readonly page: number;
	readonly key: string;
	readonly line: string;
}

/**
 * A task line of the previous block, with its tick: the done date it ends with ("" without one), or null
 * when it is not ticked. Its page is where that page is now, and its line links there; a line of a page
 * that is gone keeps its page and its line, and has no key: no new line takes its tick.
 */
interface PreviousLine extends Omit<BlockLine, "key"> {
	readonly key: string | null;
	readonly tick: string | null;
}

/** The task lines of the previous block, in block order, each with the page it links into moved to where that page is now. */
function previousLines(previous: string, moves: PageMoves): PreviousLine[] {
	const lines: PreviousLine[] = [];
	for (const line of previous.split("\n")) {
		const match = PREVIOUS_LINE.exec(line);
		if (match === null) continue;
		const [, status, text, embedPath, written, rest] = match;
		const was = Number(written);
		const page = moves(was);
		const tick = TICKED.test(status) ? (DONE_DATE.exec(line)?.[0] ?? "") : null;
		if (page === null) {
			lines.push({ page: was, key: null, line, tick });
			continue;
		}
		// Moved pages are a notebook's, whose link names the page by its place: both numbers follow it.
		const moved = page === was ? line : `- [${status}] ${text} ${pageLink(embedPath, page, page)}${rest}`;
		lines.push({ page, key: tickKey(page, text), line: moved, tick });
	}
	return lines;
}

/**
 * The new lines with the ticks of the previous block, in page order.
 *
 * Equal lines pair up in page order: the n-th new line of a key takes the n-th previous line of that key,
 * ticked or not, so the tick of the second of two equal lines goes to the second. A tick turns the new
 * line done and carries its done date to the end of the line; done wins, so a line the tablet marks done
 * stays done whatever the previous line said. A ticked line that no new line takes stays as it was,
 * after the new lines of its page: a tick is never lost while Actions runs for the note.
 */
function withPreviousTicks(lines: readonly BlockLine[], previous: readonly PreviousLine[]): string[] {
	const taken = new Set<PreviousLine>();
	const kept = lines.map((line) => {
		const pair = previous.find((candidate) => candidate.key === line.key && !taken.has(candidate));
		if (pair === undefined) return line;
		taken.add(pair);
		return pair.tick === null ? line : { ...line, line: `${line.line.replace(TASK_LINE, "- [x] ")}${pair.tick}` };
	});
	const left = previous.filter((line) => line.tick !== null && !taken.has(line));
	return [...kept, ...left].sort((a, b) => a.page - b.page).map(({ line }) => line);
}
