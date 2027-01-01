/**
 * One exchange of the Todoist connection (`docs/specs/todoist-connection.md`): asks what changed in
 * Todoist, writes it into the notes, and sends what changed there. What is decided for a task is in
 * `todoist-tasks.ts`; here is the order of things, and what is saved when.
 */

import { extractManagedBlock } from "./note-builder";
import { readActions } from "./note-tasks";
import type { SyncIndexRow } from "./sync-engine";
import { FROM_THE_START, MAX_CHANGES, type TodoistAnswer, type TodoistClient, TodoistError, type TodoistErrorKind, type TodoistTask } from "./todoist-client";
import { landed, NO_TASKS, type NoteOptions, type NotePlan, noteRecord, type NoteRecord, type Outgoing, planNote, setAside, type TaskRecord } from "./todoist-tasks";

/** What the connection keeps in the plugin's data. Changed in place; `save` writes it. */
export interface TodoistState {
	/** The id of the Todoist account the tasks are in. */
	account?: string;
	/** Which token last proved to be that account's: a fingerprint, never the token. */
	fingerprint?: string;
	/** Todoist's own mark of what it has told us. */
	since?: string;
	/** The tasks of each note, by the note's sync key. Read one at a time by `noteRecord`. */
	notes: Record<string, unknown>;
}

export interface ExchangeVault {
	readonly name: string;
	read(path: string): Promise<string | null>;
	/** Changes a note in one step, on the text it has at that moment. Asks nothing of a note that is not there. */
	change(path: string, change: (content: string) => string): Promise<void>;
}

export type ExchangeRow = Pick<SyncIndexRow, "syncKey" | "docId" | "pageId" | "notePath" | "status" | "syncedAt" | "actionsLines">;

export interface ExchangeInput {
	readonly client: TodoistClient;
	/** The fingerprint of the token the client works with. */
	readonly fingerprint: string;
	readonly state: TodoistState;
	save(): Promise<void>;
	readonly rows: readonly ExchangeRow[];
	readonly vault: ExchangeVault;
	/** The project for new tasks, null for the Inbox. */
	readonly project: string | null;
	/** Only tasks with this tag go; null for all. */
	readonly tag: string | null;
}

export interface ExchangeResult {
	/** Why it stopped: an answer of Todoist, or a token of another account. Null when it ran to its end. */
	readonly failure: TodoistErrorKind | "other-account" | null;
	/** The project for new tasks was refused, and they went to the Inbox. */
	readonly projectGone: boolean;
}

/** How often one exchange goes over the notes: once, once more for what its own changes brought about, and an end. */
const ROUNDS = 3;

/** What opens a note from Todoist. The parentheses would end the link. */
function noteLink(vault: string, path: string): string {
	const part = (text: string): string => encodeURIComponent(text).replace(/[()]/gu, (sign) => (sign === "(" ? "%28" : "%29"));
	return `[Open in Obsidian](obsidian://open?vault=${part(vault)}&file=${part(path)})`;
}

const optionsFor = (row: ExchangeRow, { vault, project, tag }: Pick<ExchangeInput, "vault" | "project" | "tag">): NoteOptions => ({
	key: row.syncKey,
	synced: row.syncedAt,
	description: noteLink(vault.name, row.notePath),
	project,
	tag,
});

interface ReadNote {
	readonly row: ExchangeRow;
	readonly content: string;
	readonly known: NoteRecord;
}

/**
 * Whether a note says nothing about its tasks: it has lost the mark at the end of the plugin's part, as a
 * file does while another computer's sync writes it, or the Actions block the last sync wrote. The next sync
 * writes a block the user took off again (`actionsWrite`), so its tasks are not done.
 */
const saysNothing = (content: string, row: ExchangeRow): boolean => extractManagedBlock(content) === null || (row.actionsLines !== undefined && readActions(content) === "");

/**
 * The notes the exchange speaks for, as they stand. Not one that is gone or says nothing about its tasks,
 * and not one whose tasks a newer version of the plugin recorded.
 *
 * A notebook under two tags gives two notes with the same tasks, and a tagged page of it a third: the tasks
 * go from one of them, the whole document before a page, and the one already known before another.
 */
async function readNotes({ rows, state, vault }: Pick<ExchangeInput, "rows" | "state" | "vault">): Promise<ReadNote[]> {
	const rank = (row: ExchangeRow): number => (row.pageId === null ? 0 : 4) + (row.syncKey in state.notes ? 0 : 2) + (row.status === "active" ? 0 : 1);
	const ordered = [...rows].sort((a, b) => rank(a) - rank(b) || (a.syncKey < b.syncKey ? -1 : 1));
	const spoken = new Set<string>();
	const notes: ReadNote[] = [];
	for (const row of ordered) {
		const page = `${row.docId}/${row.pageId ?? ""}`;
		if (spoken.has(`${row.docId}/`) || spoken.has(page)) continue;
		const content = await vault.read(row.notePath);
		if (content === null || saysNothing(content, row)) continue;
		spoken.add(page);
		const known = row.syncKey in state.notes ? noteRecord(state.notes[row.syncKey]) : NO_TASKS;
		if (known !== null) notes.push({ row, content, known });
	}
	return notes;
}

/** A change's id as Todoist takes one: a UUID that the same id always gives, on every computer. */
async function uuidOf(id: string): Promise<string> {
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id))).slice(0, 16);
	hash[6] = (hash[6] & 0x0f) | 0x80;
	hash[8] = (hash[8] & 0x3f) | 0x80;
	const hex = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
	return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

/** Puts what Todoist said about tasks into the records. True when one of ours was among them. */
function learn(state: TodoistState, tasks: readonly TodoistTask[]): boolean {
	const byId = new Map(tasks.map((task) => [task.id, task]));
	let changed = false;
	for (const [key, stored] of Object.entries(state.notes)) {
		const note = noteRecord(stored);
		if (note === null || !note.tasks.some((record) => record.kind === "sent" && byId.has(record.task))) continue;
		changed = true;
		state.notes[key] = { ...note, tasks: note.tasks.map((record) => (record.kind === "sent" ? { ...record, now: byId.get(record.task) ?? record.now } : record)) };
	}
	return changed;
}

/** Every task of ours that was open when Todoist last gave it. */
const openTasks = (state: TodoistState): string[] =>
	Object.values(state.notes).flatMap((stored) => (noteRecord(stored)?.tasks ?? []).flatMap((record) => (record.kind === "sent" && record.now.done === null && !record.now.deleted ? [record.task] : [])));

/** One task as it is now, a deleted one as such. */
async function lookUp(client: TodoistClient, id: string): Promise<TodoistTask> {
	return (await client.task(id)) ?? { id, title: "", due: null, rule: null, labels: [], done: null, deleted: true };
}

/** Takes in an answer: the tasks it lists, and in a full one also ours that it does not, which are done or deleted. */
async function takeIn({ client, state }: Pick<ExchangeInput, "client" | "state">, answer: TodoistAnswer): Promise<boolean> {
	const listed = new Set(answer.tasks.map(({ id }) => id));
	const missing = answer.full ? openTasks(state).filter((id) => !listed.has(id)) : [];
	const lookedUp: TodoistTask[] = [];
	for (const id of missing) lookedUp.push(await lookUp(client, id));
	const changed = learn(state, [...answer.tasks, ...lookedUp]);
	// Last, so that a failure on the way asks for the same again.
	state.since = answer.token;
	return changed;
}

interface Queued extends Outgoing {
	readonly key: string;
}

/** Goes over every note: writes what came from Todoist into it, and gives what is to be sent. True when a record changed. */
async function goOver(input: ExchangeInput): Promise<{ queued: Queued[]; changed: boolean }> {
	const { state, vault } = input;
	const queued: Queued[] = [];
	let changed = false;
	for (const { row, content, known } of await readNotes(input)) {
		const options = optionsFor(row, input);
		let plan: NotePlan | null = planNote(content, known, options);
		if (plan.content !== content) {
			// Worked out again on the text as it is when it is written: the user may have typed since. A note
			// that was renamed meanwhile is not written at all.
			plan = null;
			await vault.change(row.notePath, (current) => {
				plan = saysNothing(current, row) ? null : planNote(current, known, options);
				return plan?.content ?? current;
			});
		}
		// Not written: what came from Todoist waits, and is found again the next time.
		if (plan === null) continue;
		// A note without tasks gets no record: most have none.
		if (JSON.stringify(plan.record) !== JSON.stringify(known) && (plan.record.tasks.length > 0 || known !== NO_TASKS)) {
			state.notes[row.syncKey] = plan.record;
			changed = true;
		}
		queued.push(...plan.changes.map((change) => ({ ...change, key: row.syncKey })));
	}
	return { queued, changed };
}

/**
 * A new task whose id Todoist gave to one that was deleted since: sent once more under an id of its own, the
 * same on every computer. Null for any other, and for one whose line is gone, which nobody misses.
 */
function addedAgain(record: TaskRecord, now: TodoistTask | undefined): TaskRecord | null {
	if (record.kind !== "adding" || record.gone || now?.deleted !== true) return null;
	return { ...record, add: { ...record.add, id: `${record.add.id} ${now.id}` } };
}

/** Sends changes and notes in the records what became of each. True when the project for new tasks was refused. */
async function sendAll(input: ExchangeInput, queued: readonly Queued[]): Promise<boolean> {
	const { client, state } = input;
	const outgoing: { queued: Queued; id: string }[] = [];
	for (const change of queued) outgoing.push({ queued: change, id: await uuidOf(change.change.id) });
	let projectGone = false;
	for (let start = 0; start < outgoing.length; start += MAX_CHANGES) {
		const batch = outgoing.slice(start, start + MAX_CHANGES);
		const answer = await client.exchange(
			state.since!, // the exchange has asked before it sends
			batch.map(({ queued: { change }, id }) => ({ ...change, id })),
		);
		const byId = new Map(answer.tasks.map((task) => [task.id, task]));
		const update = ({ key, at }: Queued, change: (record: TaskRecord) => TaskRecord): void => {
			const note = noteRecord(state.notes[key])!;
			state.notes[key] = { ...note, tasks: note.tasks.map((record, index) => (index === at ? change(record) : record)) };
		};
		for (const { queued: item, id } of batch) {
			const task = answer.taken.get(id);
			if (task !== undefined) {
				// A new task the answer does not list is one Todoist knew already: it may be done or deleted by now.
				const now = byId.get(task) ?? (item.change.kind === "add" ? await lookUp(client, task) : undefined);
				update(item, (record) => addedAgain(record, now) ?? landed(record, item, now));
			} else if (answer.refused.has(id)) projectGone = (await turnedDown(input, item, queued, update)) || projectGone;
		}
		await takeIn(input, answer);
		await input.save();
	}
	return projectGone;
}

/**
 * A change Todoist refused. A new task goes to the Inbox when it was meant for a project; a task that was
 * deleted there meanwhile is seen as such; anything else is set aside. True for the project.
 */
async function turnedDown(
	{ client }: ExchangeInput,
	item: Queued,
	queued: readonly Queued[],
	update: (item: Queued, change: (record: TaskRecord) => TaskRecord) => void,
): Promise<boolean> {
	const { change } = item;
	if (change.kind === "add") {
		update(item, (record) => (record.kind === "adding" && change.project !== null ? { ...record, add: { ...record.add, project: null } } : setAside(record, [item])));
		return change.project !== null;
	}
	const now = await lookUp(client, change.task);
	const all = queued.filter(({ key, at }) => key === item.key && at === item.at);
	update(item, (record) => (record.kind === "sent" && now.deleted ? { ...record, now } : setAside(record, all)));
	return false;
}

/**
 * One exchange. The caller holds the lock that keeps a sync from writing the same notes meanwhile. What
 * landed before a failure is saved, and the rest goes the next time.
 */
export async function exchangeWithTodoist(input: ExchangeInput): Promise<ExchangeResult> {
	const { client, state, fingerprint } = input;
	let projectGone = false;
	try {
		if (fingerprint !== state.fingerprint) {
			const account = await client.account();
			if (state.account !== undefined && state.account !== account) return { failure: "other-account", projectGone };
			state.account = account;
			state.fingerprint = fingerprint;
			await input.save();
		}
		let changed = await takeIn(input, await client.exchange(state.since ?? FROM_THE_START, []));
		for (let round = 0; round < ROUNDS; round++) {
			const notes = await goOver(input);
			// Before sending: a new task that lands without an answer has to be known as on its way.
			if (changed || notes.changed) await input.save();
			changed = false;
			if (notes.queued.length === 0) break;
			projectGone = (await sendAll(input, notes.queued)) || projectGone;
		}
		return { failure: null, projectGone };
	} catch (error) {
		if (error instanceof TodoistError) return { failure: error.kind, projectGone };
		throw error;
	}
}

/** What another Todoist plugin leaves on a task line: its own id of the task, or a link to it. */
const OTHER_PLUGIN = /todoist[-_ ]?id|\btid::|todoist\.com\/app\/task\//iu;

export interface NewTasks {
	readonly count: number;
	/** Another plugin's Todoist id stands on one of them, so it would be in Todoist twice. */
	readonly elsewhere: boolean;
}

/**
 * The tasks an exchange would send as new ones now, for the question when the connection is switched on or
 * its filter changes. A task left out before is asked about again: it is the one way to change one's mind.
 * With an answer the records say so: `send` lets the next exchange send them, `leave-out` sends only later ones.
 */
export async function newTasks(input: Pick<ExchangeInput, "state" | "rows" | "vault" | "tag">, answer?: "send" | "leave-out"): Promise<NewTasks> {
	let count = 0;
	let elsewhere = false;
	for (const { row, content, known } of await readNotes(input)) {
		const asked: NoteRecord = { ...known, tasks: known.tasks.map((task) => (task.kind === "skipped" ? { ...task, kind: "idle" } : task)) };
		const { record } = planNote(content, asked, optionsFor(row, { ...input, project: null }));
		const lines = record.tasks.flatMap(({ kind, line }) => (kind === "adding" && !known.tasks.some((before) => before.kind === "adding" && before.line === line) ? [line] : []));
		count += lines.length;
		elsewhere ||= lines.some((line) => OTHER_PLUGIN.test(line));
		if (answer === undefined || lines.length === 0) continue;
		const left = answer === "send" ? [] : lines.map((line): TaskRecord => ({ kind: "skipped", line }));
		input.state.notes[row.syncKey] = {
			...asked,
			// Of a note never exchanged. A known one keeps its own, as its other tasks were not looked at here.
			synced: known === NO_TASKS ? row.syncedAt : known.synced,
			tasks: [...(answer === "send" ? asked : known).tasks.filter(({ line }) => !left.some((task) => task.line === line)), ...left],
		} satisfies NoteRecord;
	}
	return { count, elsewhere };
}

/** How many tasks of the notes are in Todoist, and how many it refused, for the settings. */
export function todoistCounts(state: TodoistState): { readonly connected: number; readonly refused: number } {
	const tasks = Object.values(state.notes).flatMap((stored) => noteRecord(stored)?.tasks ?? []);
	return { connected: tasks.filter(({ kind, gone }) => kind === "sent" && !gone).length, refused: tasks.filter(({ refused }) => refused !== undefined).length };
}
