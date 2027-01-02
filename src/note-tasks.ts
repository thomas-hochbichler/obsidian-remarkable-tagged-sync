// The task lines of a note's Actions block, as the plugin wrote them and as they stand there now.
//
// Between two syncs the lines are not the plugin's alone: the user ticks, rewords and reschedules them,
// Tasks adds its fields, and a task app puts its id on them, without which it takes the task for deleted.
// So the row keeps each line twice where the two differ: as the note has it, and as the page alone gives
// it (`WrittenTasks`). What differs is the user's, and goes back on the line at the next write.
//
// Spec: `docs/specs/actions-from-signs.md`, "Changes made in Obsidian or a task app".

import { levenshtein } from "./levenshtein";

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

// A task line of the block, up to its text: the status character is the one thing between the brackets.
const TASK_LINE = /^- \[(.)\] /u;
// What the Tasks plugin puts on a line when it ticks it (` ✅ <today>`, Tasks 8.8.0, checked in ticket 05),
// or when its status menu cancels it (` ❌ <today>`). Unticking takes it off again. Set to its Dataview
// format, it writes two spaces and a field instead.
const TICK_DATE = /(?: [✅❌] \d{4}-\d{2}-\d{2}| {2}\[(?:completion|cancelled):: \d{4}-\d{2}-\d{2}\])/u;
// The done date alone: a cancelled task takes what the tablet says.
const DONE_DATE = /(?: ✅ \d{4}-\d{2}-\d{2}| {2}\[completion:: \d{4}-\d{2}-\d{2}\])/u;
// A tick is Tasks' done status, the one its toggle and a checkbox click set. Any other status character
// means nothing here: the line takes what the tablet says.
const TICKED = /^- \[[xX]\] /u;
// A block id ends its line, or Obsidian does not read it as one.
const BLOCK_ID = /( \^[\w-]+)?$/u;

/** A task line as it is without a tick: an open box, and no done or cancelled date. */
export const unticked = (line: string): string => line.replace(TASK_LINE, "- [ ] ").replace(TICK_DATE, "").trimEnd();

/** The done date a ticked line carries, "" for one without; null for a line that is not ticked. */
export const tickOf = (line: string): string | null => (TICKED.test(line) ? (DONE_DATE.exec(line)?.[0] ?? "") : null);

/** Puts a field at the end of a line, before its block id. */
const withField = (line: string, field: string): string => line.replace(BLOCK_ID, (id) => `${field}${id}`);

/** An open task line ticked, with its done date ("" for none). */
export const ticked = (line: string, date: string): string => withField(line.replace(TASK_LINE, "- [x] "), date);

/** A task line of a note, and the lines indented beneath it. */
interface TaskGroup {
	readonly line: string;
	readonly below: string[];
}

/** The task lines of a block, and every line that is none and stands beneath none. */
function split(block: string): { groups: TaskGroup[]; others: string[] } {
	const groups: TaskGroup[] = [];
	const others: string[] = [];
	let under: TaskGroup | null = null;
	for (const line of block.split("\n")) {
		if (TASK_LINE.test(line)) {
			under = { line, below: [] };
			groups.push(under);
		} else if (under !== null && /^[ \t]+\S/u.test(line)) {
			under.below.push(line);
		} else {
			under = null;
			others.push(line);
		}
	}
	return { groups, others };
}

/**
 * A managed block as the hand-edit check hashes it: without the tasks inside the Actions markers, and
 * without what stands beneath them. Those lines the check looks at one by one (`tasksAdded`). Found by the
 * markers, not by the switch or the licence, so a block left in a note after Pro ended stays safe to tick;
 * a block without markers comes back exactly as it was, and hashes as it always did.
 */
export function withoutTasks(block: string): string {
	return block.replace(ACTIONS_BLOCK_RE, (actions) => split(actions).others.join("\n"));
}

/** The tasks of a note's Actions block as they stand there. [] for a note without a block. */
export function taskGroups(content: string): readonly TaskGroup[] {
	return split(readActions(content)).groups;
}

/** A note with each task line of its Actions block replaced by the one in its place in `lines`, or taken out for null. */
export function withTaskLines(content: string, lines: readonly (string | null)[]): string {
	return content.replace(ACTIONS_BLOCK_RE, (block) => {
		let at = 0;
		const kept = block.split("\n").map((line) => (TASK_LINE.test(line) ? lines[at++] : line));
		return kept.filter((line) => line !== null).join("\n");
	});
}

/** What a task line says: its words, its due day, whether it is ticked, and its tags. */
export interface TaskSays {
	readonly title: string;
	readonly due: string | null;
	readonly done: boolean;
}

export function taskSays(line: string): TaskSays & { readonly tags: readonly string[] } {
	const { text, rest } = taskParts(unticked(line));
	return { title: normal(text), due: dueOf(rest), done: TICKED.test(line), tags: tagsOf(rest).map((tag) => tag.trim()) };
}

/** A task line made to say something else. Its link, its tags and all that was added stay; `day` is the done date of a new tick. */
export function sayingInstead(line: string, says: TaskSays, day: string): string {
	const open = unticked(line);
	const { text, link, rest } = taskParts(open);
	const title = normal(text) === says.title ? text : says.title;
	const plain = joined({ text: title, link, rest: dueOf(rest) === says.due ? rest : withDue(rest, says.due) });
	return says.done ? ticked(plain, tickOf(line) ?? ` ✅ ${day}`) : plain;
}

/** The task lines of a note's Actions block, each without its tick. [] for a note without a block. */
export function taskLines(content: string): string[] {
	return split(readActions(content)).groups.map(({ line }) => unticked(line));
}

/** The fixed text of a task line's link to its page, around the embed path, the page and its label. */
const PAGE_LINK = ["[[", "#page=", "|Page ", "]]"] as const;

/** The link of a task line to its page, in the form the digest uses. */
export function pageLink(embedPath: string, embedPage: number, pageLabel: number): string {
	const [open, page, label, close] = PAGE_LINK;
	return `${open}${embedPath}${page}${embedPage}${label}${pageLabel}${close}`;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const [LINK_OPEN, LINK_PAGE, LINK_LABEL, LINK_CLOSE] = PAGE_LINK.map(escapeRegExp);
// A task line with its link: the text runs to the last page link, so a link written in the text stays text.
// What follows the link -- tags, Tasks fields, a task app's id -- is the rest.
const LINKED = new RegExp(`^- \\[.\\] (.*)${LINK_OPEN}([^\\]\\n]*)${LINK_PAGE}(\\d+)${LINK_LABEL}(\\d+)${LINK_CLOSE}(.*)$`, "u");
// Without the link, the rest starts at the first thing on the line that is no word: a tag, a comment, an
// inline field, a sign of Tasks.
const REST = / +(?:#\p{L}|%%|<!--|\[\w+::|📅|📆|🗓|⏳|🛫|➕|🔁|🔺|⏫|🔼|🔽|⏬|🆔|⛔|\^[\w-]+$)/u;

/** A task line cut into its words, its link to the page, and what follows them. */
export interface TaskParts {
	readonly text: string;
	readonly link: { readonly path: string; readonly page: number; readonly label: number } | null;
	readonly rest: string;
}

export function taskParts(line: string): TaskParts {
	const linked = LINKED.exec(line);
	if (linked !== null) {
		const [, text, path, page, label, rest] = linked;
		return { text: text.trimEnd(), link: { path, page: Number(page), label: Number(label) }, rest };
	}
	const words = line.replace(TASK_LINE, "");
	const at = REST.exec(words)?.index ?? words.length;
	return { text: words.slice(0, at), link: null, rest: words.slice(at) };
}

const joined = ({ text, link, rest }: TaskParts): string => `- [ ] ${text}${link === null ? "" : ` ${pageLink(link.path, link.page, link.label)}`}${rest}`;

/** A task's words as lines are compared: whitespace runs collapsed, the ends trimmed. Case and punctuation count. */
export const normal = (text: string): string => text.replace(/\s+/gu, " ").trim();

/**
 * Whether one text may be the other rewritten: one goes on where the other ends, which may have been read a
 * few letters off (a fifth at most), or at most `share` of the longer one differs.
 */
export function alike(a: string, b: string, share: number): boolean {
	const [short, long] = a.length <= b.length ? [a, b] : [b, a];
	const start = long.split(" ").slice(0, short.split(" ").length).join(" ");
	return levenshtein(short, start) <= 0.2 * short.length || levenshtein(a, b) <= share * long.length;
}

/**
 * The task lines a write left in a note, each without its tick: `note` as they stand there, and `page` as
 * the page alone gives them, in the same order. The two differ where the user or a task app changed a line.
 * `ink` is the ink each was read from (`lineInks`), "" where that is not known; absent when it is for none.
 */
export interface WrittenTasks {
	readonly note: readonly string[];
	readonly page: readonly string[];
	readonly ink?: readonly string[];
}

/**
 * A task line of the note as it stands now, the lines beneath it, the line its page gave at the last write,
 * and the ink that one was read from, where that is known.
 */
export interface NoteTask extends TaskGroup {
	readonly page: string;
	readonly ink?: string;
}

/** The tasks of a note's block against those last written into it. */
export interface NoteTasks {
	readonly tasks: readonly NoteTask[];
	/** The lines the page gave for the tasks that are no longer there: the user deleted them. */
	readonly missing: readonly string[];
	/** Whether a task line stands there that is none of those written, however changed: the user added it. */
	readonly added: boolean;
}

/** Reads the tasks of a note's Actions block, each with the line its page gave when it was `written`. */
export function noteTasks(content: string, written: WrittenTasks): NoteTasks {
	const { groups } = split(readActions(content));
	const lines = groups.map(({ line }) => unticked(line));
	const found = counterparts(lines, written.note);
	return {
		// A line that was not written, or not by a version that recorded it, stands for itself.
		tasks: groups.map((group, at) => {
			const index = found[at] ?? -1;
			return { ...group, page: written.page[index] ?? lines[at], ink: written.ink?.[index] };
		}),
		missing: written.page.filter((_, index) => !found.includes(index)),
		added: found.includes(undefined),
	};
}

// What another plugin may know a task by: a comment, Tasks' id, a block id. Not the comment Sync Todoist
// (1.2.0) keeps a due date in: every task due that day has the same one.
const IDS = /%%.*?%%|<!--(?!\s*todoist-due:).*?-->|🆔 ?\S+|\^[\w-]+$/gu;
const idsOf = (line: string): string[] => line.match(IDS) ?? [];

/**
 * For each line of the note, the place of the written line it is, or undefined for one that is none.
 *
 * The same line first, then the same id, then the same words. A line left over was reworded: it is the
 * written line it is closest to, else the one missing between its neighbours. As many left over on both
 * sides are the same tasks in the same order. Anything else cannot be told, and counts as added: the note
 * is then left alone, where a guess could write over the user's words. Without `byPlace`, only what a line
 * says counts: a sync that wrote the note may have put another task where one was.
 */
export function counterparts(lines: readonly string[], written: readonly string[], byPlace = true): (number | undefined)[] {
	const found = lines.map((): number | undefined => undefined);
	const free = new Set(written.keys());
	const textOf = (line: string): string => normal(taskParts(line).text);
	const pageOf = (line: string): number | undefined => taskParts(line).link?.page;
	const onePage = (at: number, index: number): boolean => pageOf(lines[at]) === undefined || pageOf(lines[at]) === pageOf(written[index]);
	const left = (): number[] => [...found.keys()].filter((at) => found[at] === undefined);
	const pair = (choose: (at: number) => number | undefined): void => {
		for (const at of left()) {
			const index = choose(at);
			if (index === undefined || !free.has(index) || !onePage(at, index)) continue;
			found[at] = index;
			free.delete(index);
		}
	};
	pair((at) => [...free].find((index) => written[index] === lines[at]));
	pair((at) => [...free].find((index) => idsOf(written[index]).some((id) => idsOf(lines[at]).includes(id))));
	pair((at) => [...free].find((index) => textOf(written[index]) === textOf(lines[at]) && onePage(at, index)));
	pair((at) => {
		const distance = (index: number): number => levenshtein(textOf(lines[at]), textOf(written[index]));
		return [...free].filter((index) => alike(textOf(lines[at]), textOf(written[index]), 0.5)).sort((a, b) => distance(a) - distance(b))[0];
	});
	if (!byPlace) return found;
	pair((at) => {
		const before = at === 0 ? -1 : found[at - 1];
		const after = at === lines.length - 1 ? written.length : found[at + 1];
		return before !== undefined && after === before + 2 ? before + 1 : undefined;
	});
	const rest = [...free];
	const last = left();
	if (last.length === rest.length) pair((at) => rest[last.indexOf(at)]);
	return found;
}

// A due date as Tasks reads one, in any of its three signs. The Todoist plugin writes the third, and
// without a space.
const DUE = /\s*(?:📅|📆|🗓)\uFE0F?\s*(\d{4}-\d{2}-\d{2})/u;
// The plugin's own form.
const OWN_DUE = / 📅 \d{4}-\d{2}-\d{2}/u;
const TAGS = / #[\p{L}\p{N}_/-]+/gu;

/** The due date that stands behind a task's words, or null. */
export const dueOf = (rest: string): string | null => DUE.exec(rest)?.[1] ?? null;

const tagsOf = (rest: string): string[] => rest.match(TAGS) ?? [];

/** What follows a task's link, with the due date `due`: changed where it stands, else put where Tasks finds it. */
function withDue(rest: string, due: string | null): string {
	if (due !== null && OWN_DUE.test(rest)) return rest.replace(OWN_DUE, ` 📅 ${due}`);
	const without = rest.replace(DUE, "");
	return due === null ? without : withField(without, ` 📅 ${due}`);
}

/**
 * A task as its page gives it `now`, with what the user or a task app changed on its line of the note
 * since the page gave `task.page`; without a tick.
 *
 * Everything added to the line stays. The words and the due date in the note stay while the page says what
 * it said: words changed on the page (`rewritten`) and another due date there win. A tag the plugin puts
 * on the line follows the page, unless the user took it off.
 */
export function withChanges(task: NoteTask, now: string, rewritten: boolean): string {
	const line = unticked(task.line);
	if (line === task.page) return now;
	const [mine, before, after] = [line, task.page, now].map(taskParts);
	const same = mine.text === "" || normal(mine.text) === normal(before.text);
	let rest = mine.rest;
	for (const tag of tagsOf(before.rest)) {
		if (!tagsOf(after.rest).includes(tag)) rest = rest.replace(new RegExp(`${escapeRegExp(tag)}(?=\\s|$)`, "u"), "");
	}
	for (const tag of tagsOf(after.rest)) {
		if (!tagsOf(before.rest).includes(tag) && !tagsOf(rest).includes(tag)) rest = rest.replace(/^(?: #[\p{L}\p{N}_/-]+)*/u, (tags) => `${tags}${tag}`);
	}
	const [was, is] = [dueOf(before.rest), dueOf(after.rest)];
	return joined({ text: same || rewritten ? after.text : mine.text, link: after.link, rest: withDue(rest, was === is ? dueOf(rest) : is) });
}

/**
 * A task line with its link pointing at `page`, where its page is now, or without a link for a page that is
 * gone (null). `path` and the label it had come from `link`, for a line the user or a task app took the
 * link off. Everything else, its tick included, stays as it is.
 */
export function relinked(line: string, link: NonNullable<TaskParts["link"]>, page: number | null): string {
	const own = taskParts(line);
	if (own.link !== null && page === link.page) return line;
	// Moved pages are a notebook's, whose link names the page by its place: both numbers follow it.
	const label = page === link.page ? link.label : page;
	const moved = joined({ ...own, link: page === null || label === null ? null : { path: link.path, page, label } });
	return moved.replace(TASK_LINE, TASK_LINE.exec(line)![0]);
}

/** A block with each of its task lines replaced by the one in its place in `lines`. */
export function replaceTasks(block: string, lines: readonly string[]): string {
	let at = 0;
	return block
		.split("\n")
		.map((line) => (TASK_LINE.test(line) ? lines[at++] : line))
		.join("\n");
}
