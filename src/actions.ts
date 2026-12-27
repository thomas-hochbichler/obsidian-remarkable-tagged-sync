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
	/** The run's local day, `YYYY-MM-DD`: the year of an absolute date on a page with no anchor. */
	readonly today: string;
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
 * plugin first saw the page. A page with neither gets due dates from absolute dates alone.
 */
export function actionItems(pages: readonly TranscriptPage[] | null, dates: ItemDates): ActionItem[] {
	const items: ActionItem[] = [];
	const today = dayOf(dates.today);
	for (const page of pages ?? []) {
		if (page.status !== "ok") continue;
		const lines = page.text.split("\n");
		const day = dates.firstSeen.get(page.pageLabel);
		const seen = day ? dayOf(day) : null;
		const anchor = writtenDate(lines, signed, seen ?? today, dates.order) ?? seen;
		for (const line of lines) {
			const match = SIGNED_LINE.exec(line);
			if (match === null) continue;
			const row = DEFAULT_SIGN_TABLE.find((candidate) => readsAs(candidate, match[1]));
			const text = match[2].trim();
			if (row === undefined || text === "" || STRUCK.test(text)) continue;
			const due = dueDate(text, anchor, today, dates.order);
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

/**
 * The Actions block of a note, or "" when its pages hold no item: no empty heading ever ships.
 *
 * One line per item in page order, in the form the Tasks plugin reads: the checkbox, the text, the
 * link to the page in the form the digest uses, then the tag. The link comes before the tag because
 * Tasks reads its own fields only at the end of a line: the due date goes last, in its `📅` form.
 */
export function renderActions(embedPath: string, items: readonly ActionItem[]): string {
	if (items.length === 0) return "";
	const lines = items.map((item) => {
		const box = item.kind === "done" ? "[x]" : "[ ]";
		const tag = item.tag === null ? "" : ` ${item.tag}`;
		const due = item.due === undefined ? "" : ` 📅 ${item.due}`;
		return `- ${box} ${item.text} [[${embedPath}#page=${item.embedPage}|Page ${item.pageLabel}]]${tag}${due}`;
	});
	return [ACTIONS_BEGIN, "## Actions", ...lines, ACTIONS_END].join("\n");
}
