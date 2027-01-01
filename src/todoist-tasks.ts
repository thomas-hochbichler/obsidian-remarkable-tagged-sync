/**
 * What the Todoist connection knows of the tasks of one note, and what an exchange makes of it: pure, over
 * the note as it stands and the tasks as Todoist last gave them (`docs/specs/todoist-connection.md`).
 *
 * Each side is compared with what it said itself when the two last agreed, never with the other side. So a
 * title Todoist writes a little differently, or a change it refused, does not go back and forth.
 */

import { EVENT_TAG } from "./actions";
import { counterparts, sayingInstead, taskGroups, taskParts, taskSays, type TaskSays, unticked, withTaskLines } from "./note-tasks";
import type { TodoistChange, TodoistTask } from "./todoist-client";

type AddChange = Extract<TodoistChange, { kind: "add" }>;

interface Known {
	/** The task's line as it stood after the last exchange. */
	readonly line: string;
	/** Its line is no longer in the note. */
	readonly gone?: true;
	/** What Todoist refused, set aside until the task says something else. */
	readonly refused?: string;
}

/** A task that is not in Todoist: not one to send so far (`idle`), one the user chose to leave out, or one deleted in Todoist, which never goes again. */
interface Unsent extends Known {
	readonly kind: "idle" | "skipped" | "cut";
}

/** A new task on its way. Sent word for word until Todoist has answered, or a lost answer would make a second one. */
interface Adding extends Known {
	readonly kind: "adding";
	readonly add: AddChange;
}

/** A task in Todoist. */
interface Sent extends Known {
	readonly kind: "sent";
	readonly task: string;
	/** What the note said, and what Todoist said, when they last agreed. */
	readonly note: TaskSays;
	readonly todoist: TaskSays;
	/** The labels that come from the line's tags. Others are the user's. */
	readonly labels: readonly string[];
	/** The task as Todoist last gave it. */
	readonly now: TodoistTask;
	/** How often it was done from here: part of the id of the next such change. */
	readonly closes: number;
}

export type TaskRecord = Unsent | Adding | Sent;

/** The tasks of one note, in no order. `synced` is the sync that had written the note at the last exchange. */
export interface NoteRecord {
	readonly v: 1;
	readonly synced: string;
	readonly tasks: readonly TaskRecord[];
}

/** A stored note, null for one this build cannot read: a newer one wrote it, and it stays as it is. */
export function noteRecord(stored: unknown): NoteRecord | null {
	return typeof stored === "object" && stored !== null && (stored as { v?: unknown }).v === 1 ? (stored as NoteRecord) : null;
}

export const NO_TASKS: NoteRecord = { v: 1, synced: "", tasks: [] };

export interface NoteOptions {
	/** The note's own key, which the id of a new task starts from. */
	readonly key: string;
	readonly synced: string;
	/** Of a new task: what opens the note from Todoist. */
	readonly description: string;
	/** Of a new task; null for the Inbox. */
	readonly project: string | null;
	/** The filter: only a task with this tag goes. Null for every task. */
	readonly tag: string | null;
}

/** A change to send, the record it is about, and what both sides agree on once it is taken. */
export interface Outgoing {
	readonly at: number;
	readonly change: TodoistChange;
	readonly agreed: { readonly says: Partial<TaskSays>; readonly labels?: readonly string[] };
}

export interface NotePlan {
	readonly content: string;
	readonly record: NoteRecord;
	readonly changes: readonly Outgoing[];
}

const pageOf = (line: string): number | null => taskParts(line).link?.page ?? null;
const titleOf = (record: TaskRecord): string => taskSays(record.line).title;
const labelsOf = (tags: readonly string[]): string[] => [...new Set(tags.map((tag) => tag.slice(1)))];
const sameLabels = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((label) => b.includes(label));

/** Whether a task's tags hold `tag`, or one nested in it: `#work` stands for `#work/home` too. */
function tagged(tags: readonly string[], tag: string): boolean {
	const looked = tag.toLowerCase();
	return tags.some((own) => own.toLowerCase() === looked || own.toLowerCase().startsWith(`${looked}/`));
}

/**
 * For each line the place of the record it is, or undefined for a new task: as the Actions block finds its
 * lines, then by the same words anywhere in the note, as a page can move, and last by the words of a task
 * that was gone. One deleted in Todoist is only itself on its own page: the same words on another are a new
 * task.
 */
function knownPlaces(lines: readonly string[], tasks: readonly TaskRecord[], byPlace: boolean): (number | undefined)[] {
	const there = [...tasks.keys()].filter((at) => !tasks[at].gone);
	const found = counterparts(
		lines,
		there.map((at) => tasks[at].line),
		byPlace,
	).map((index) => (index === undefined ? undefined : there[index]));
	for (const gone of [false, true]) {
		lines.forEach((line, at) => {
			if (found[at] !== undefined) return;
			const { title } = taskSays(line);
			const may = (record: TaskRecord): boolean => (record.gone ?? false) === gone && titleOf(record) === title && (record.kind !== "cut" || pageOf(record.line) === pageOf(line));
			const same = [...tasks.keys()].find((index) => !found.includes(index) && may(tasks[index]));
			if (same !== undefined) found[at] = same;
		});
	}
	return found;
}

/**
 * One exchange with one note: what comes from Todoist is written into `content`, and what the note changed
 * is given as changes to send. The record counts a field as agreed only once its change is taken (`landed`),
 * so a change that did not arrive goes again.
 */
export function planNote(content: string, known: NoteRecord, options: NoteOptions): NotePlan {
	const groups = taskGroups(content);
	const lines = groups.map(({ line }) => line);
	const open = lines.map(unticked);
	const places = knownPlaces(open, known.tasks, known.synced === options.synced);
	const changes: Outgoing[] = [];
	const tasks: TaskRecord[] = [];
	const put = (planned: { record: TaskRecord; changes: Omit<Outgoing, "at">[] }): void => {
		changes.push(...planned.changes.map((change) => ({ ...change, at: tasks.length })));
		tasks.push(planned.record);
	};
	const written = lines.map((line, at): string | null => {
		const record: TaskRecord = places[at] === undefined ? { kind: "idle", line: open[at] } : { ...known.tasks[places[at]], gone: undefined, line: open[at] };
		if (record.kind === "skipped" || record.kind === "cut") {
			put({ record, changes: [] });
			return line;
		}
		if (record.kind !== "sent") {
			put(planNew(record, line, known.tasks, options));
			return line;
		}
		if (record.now.deleted) {
			// Lines beneath it are the user's, so the task stays with them, and out of Todoist.
			const stays = groups[at].below.length > 0;
			put({ record: { kind: "cut", line: record.line, ...(stays ? {} : { gone: true }) }, changes: [] });
			return stays ? line : null;
		}
		const planned = planSent(record, line);
		put(planned);
		return planned.line;
	});
	known.tasks.forEach((record, index) => {
		if (!places.includes(index)) planGone(record).forEach(put);
	});
	return { content: withTaskLines(content, written), record: { v: 1, synced: options.synced, tasks }, changes };
}

/** A task that is not in Todoist yet: sent when it is open and the filter lets it through. */
function planNew(record: Unsent | Adding, line: string, tasks: readonly TaskRecord[], options: NoteOptions): { record: TaskRecord; changes: Omit<Outgoing, "at">[] } {
	const says = taskSays(line);
	if (record.refused === refusedNew(says)) return { record, changes: [] };
	if (record.kind === "adding" && record.refused === undefined) return { record, changes: [adding(record.add)] };
	if (says.done || says.title === "" || tagged(says.tags, EVENT_TAG) || (options.tag !== null && !tagged(says.tags, options.tag))) {
		return { record: { kind: "idle", line: record.line }, changes: [] };
	}
	// The same on every computer that shares the vault. Counted, as a task can be written a second time.
	const earlier = tasks.filter((other) => other.kind !== "idle" && titleOf(other) === says.title).length;
	const id = JSON.stringify(["add", options.key, pageOf(line), says.title, earlier]);
	const add: AddChange = { kind: "add", id, title: says.title, due: says.due, labels: labelsOf(says.tags), description: options.description, project: options.project };
	return { record: { kind: "adding", line: record.line, add }, changes: [adding(add)] };
}

/** A task both sides have, field by field: the one side that changed counts, for words and day the note when both did, and done before open. */
function planSent(record: Sent, line: string): { line: string; record: Sent; changes: Omit<Outgoing, "at">[] } {
	const { note, todoist, now } = record;
	const { tags, ...says } = taskSays(line);
	const theirs: TaskSays = { title: now.title.replace(/\s+/gu, " ").trim(), due: now.due, done: now.done !== null };
	const own = { title: says.title !== note.title && says.title !== "", due: says.due !== note.due, done: says.done !== note.done };
	const other = { title: now.title !== todoist.title, due: theirs.due !== todoist.due, done: theirs.done !== todoist.done };

	const title = says.title === "" || (other.title && !own.title && theirs.title !== "") ? theirs.title : says.title;
	const due = other.due && !own.due ? theirs.due : says.due;
	const done = own.done && other.done ? says.done || theirs.done : other.done ? theirs.done : says.done;
	const wanted: TaskSays = { title, due, done };

	const labels = labelsOf(tags);
	const send = {
		title: own.title && title !== theirs.title,
		due: own.due && due !== theirs.due,
		labels: !sameLabels(labels, record.labels),
		done: (own.done || other.done) && done !== theirs.done,
	};
	const update: TodoistChange = {
		kind: "update",
		id: crypto.randomUUID(),
		task: record.task,
		...(send.title ? { title } : {}),
		...(send.due ? { due, rule: now.rule } : {}),
		...(send.labels ? { labels: [...now.labels.filter((label) => !record.labels.includes(label) && !labels.includes(label)), ...labels] } : {}),
	};
	const all: Omit<Outgoing, "at">[] = [
		...(send.title || send.due || send.labels
			? [{ change: update, agreed: { says: { ...(send.title ? { title } : {}), ...(send.due ? { due } : {}) }, ...(send.labels ? { labels } : {}) } }]
			: []),
		...(send.done ? [{ change: done ? closing(record) : reopening(record), agreed: { says: { done } } }] : []),
	];
	const aside = refusal(all);
	const changes = record.refused !== undefined && record.refused === aside ? [] : all;
	const agreed = <K extends keyof TaskSays>(field: K, side: TaskSays, value: TaskSays[K]): TaskSays[K] => (send[field] ? side[field] : value);
	const settled: Sent = {
		...record,
		note: { title: agreed("title", note, title), due: agreed("due", note, due), done: agreed("done", note, done) },
		todoist: { title: agreed("title", todoist, now.title), due: agreed("due", todoist, theirs.due), done: agreed("done", todoist, theirs.done) },
	};
	// Obsidian takes off the tick alone when the user opens a task again: the done date goes with it.
	const reopened = own.done && !done;
	const becomes = title === says.title && due === says.due && done === says.done && !reopened ? line : sayingInstead(line, wanted, now.done ?? "");
	return { line: becomes, record: { ...settled, line: unticked(becomes) }, changes };
}

/** A task whose line is not in the note: completed in Todoist, never deleted, and kept in case the line comes back. */
function planGone(record: TaskRecord): { record: TaskRecord; changes: Omit<Outgoing, "at">[] }[] {
	switch (record.kind) {
		case "idle":
		case "skipped":
			return [];
		case "cut":
			return [{ record: { ...record, gone: true }, changes: [] }];
		case "adding":
			// Todoist may have it already: only its answer gives the id to complete it by.
			return record.refused === undefined ? [{ record: { ...record, gone: true }, changes: [adding(record.add)] }] : [];
		case "sent": {
			if (record.now.deleted) return [{ record: { kind: "cut", line: record.line, gone: true }, changes: [] }];
			const gone: Sent = { ...record, gone: true };
			if (record.gone && record.todoist.done && record.note.done) return [{ record, changes: [] }];
			if (record.now.done !== null) return [{ record: { ...gone, note: { ...record.note, done: true }, todoist: { ...record.todoist, done: true } }, changes: [] }];
			const close = { change: closing(record), agreed: { says: { done: true } } };
			return [{ record: gone, changes: record.refused === refusal([close]) ? [] : [close] }];
		}
	}
}

/** A new task. What both sides agree on then is what it was sent with (`landed`). */
const adding = (add: AddChange): Omit<Outgoing, "at"> => ({ change: add, agreed: { says: {} } });

/** Done, with an id that is the same until it is taken: a recurring task would else move on twice. */
const closing = ({ task, closes }: Sent): TodoistChange => ({ kind: "close", id: JSON.stringify(["close", task, closes]), task });
const reopening = ({ task }: Sent): TodoistChange => ({ kind: "reopen", id: crypto.randomUUID(), task });

/** What a new task says, as it is set aside when Todoist refuses it. */
const refusedNew = ({ title, due }: { readonly title: string; readonly due: string | null }): string => JSON.stringify([title, due]);

/** A record with the changes Todoist refused set aside until the task says something else. */
export function setAside(record: TaskRecord, changes: readonly { readonly change: TodoistChange }[]): TaskRecord {
	return { ...record, refused: record.kind === "adding" ?refusedNew(record.add) : refusal(changes) };
}

/** What a task's changes say, without their ids. */
function refusal(changes: readonly { readonly change: TodoistChange }[]): string {
	return JSON.stringify(changes.map(({ change }) => ({ ...change, id: "" })));
}

/** A record once Todoist has taken a change: `task` is the id it named, `now` the task as its answer gives it, if it does. */
export function landed(record: TaskRecord, { change, agreed }: Outgoing, task: string, now: TodoistTask | undefined): TaskRecord {
	if (change.kind === "add") {
		const says: TaskSays = { title: change.title, due: change.due, done: false };
		const made: TodoistTask = now ?? { id: task, title: change.title, due: change.due, rule: null, labels: change.labels, done: null, deleted: false };
		return {
			kind: "sent",
			line: record.line,
			...(record.gone ? { gone: true } : {}),
			task,
			note: says,
			todoist: { ...says, title: made.title },
			labels: change.labels,
			now: made,
			closes: 0,
		};
	}
	// Every other change is about a task in Todoist.
	const { refused: _taken, ...sent } = record as Sent;
	const { says, labels } = agreed;
	// Left out of the answer, the task is taken to be as it was sent: the state from before would read as a change made there.
	const { title = sent.now.title, due = sent.now.due } = says;
	const state = says.done === undefined ? sent.now.done : says.done ? "" : null;
	const after: TodoistTask = now ?? { ...sent.now, title, due, done: state };
	return {
		...sent,
		note: { ...sent.note, ...says },
		// The title as Todoist holds it; the day and the state as sent, so that a recurring task which moved on reads as changed there.
		todoist: { ...sent.todoist, ...says, ...(says.title === undefined ? {} : { title: after.title }) },
		...(labels === undefined ? {} : { labels }),
		now: after,
		closes: sent.closes +(change.kind === "close" ? 1 : 0),
	};
}
