/**
 * Todoist's API v1, as much of it as the Todoist connection needs
 * (`docs/specs/todoist-connection.md`): one incremental sync that takes the changes to send and answers
 * with what changed since the last time, and the list of projects for the settings.
 *
 * There is no way to delete a task in here, on purpose: the connection never does.
 */

import { withTimeout } from "./licence-client";
import { type Fetch, obsidianFetch } from "./obsidian-fetch";
import { realSleep, retryOnceAfter, type Sleep } from "./retry-after";

const TODOIST_API = "https://api.todoist.com/api/v1";

/** How long one call may take before the exchange stops waiting. */
export const TODOIST_TIMEOUT_MS = 30_000;

/** The most changes Todoist takes in one request. */
export const MAX_CHANGES = 100;

/** The sync token that asks for everything: every open task, and none that is done. */
export const FROM_THE_START = "*";

/**
 * - `rejected`: 401 or 403, the token was not accepted.
 * - `unreachable`: no answer, a timeout, 429/503 after the one allowed wait, 5xx, or an answer that is not what the API sends.
 * - `bad-request`: any other refusal of the whole request.
 */
export type TodoistErrorKind = "rejected" | "unreachable" | "bad-request";

export class TodoistError extends Error {
	constructor(
		readonly kind: TodoistErrorKind,
		message: string,
	) {
		super(message);
		this.name = "TodoistError";
	}
}

/** The rule of a recurring task, in the user's words ("every day") and their language. */
export interface TodoistRule {
	readonly words: string;
	readonly lang: string;
}

/** A task as Todoist holds it. */
export interface TodoistTask {
	readonly id: string;
	/** Empty for a deleted one. */
	readonly title: string;
	/** Its due day here, `YYYY-MM-DD`, without the time it may have; null for none. */
	readonly due: string | null;
	/** Its rule when it is recurring, else null. */
	readonly rule: TodoistRule | null;
	readonly labels: readonly string[];
	/** The day it was completed here, null while it is open. */
	readonly done: string | null;
	readonly deleted: boolean;
}

/**
 * One change to send. `id` is the change's own, a UUID stored before it is sent: sent again after a lost
 * answer, Todoist takes it once.
 */
export type TodoistChange =
	| {
			readonly kind: "add";
			readonly id: string;
			readonly title: string;
			readonly due: string | null;
			readonly labels: readonly string[];
			readonly description: string;
			/** Null for the Inbox. */
			readonly project: string | null;
	  }
	/**
	 * A field left out stays as it is in Todoist, so an unchanged day keeps its time. A new day needs the
	 * task's `rule` beside it, or a recurring task would be one no more.
	 */
	| {
			readonly kind: "update";
			readonly id: string;
			readonly task: string;
			readonly title?: string;
			readonly due?: string | null;
			readonly rule?: TodoistRule | null;
			readonly labels?: readonly string[];
	  }
	/** Done. A recurring task moves to its next day instead, as in Todoist's own apps. */
	| { readonly kind: "close"; readonly id: string; readonly task: string }
	| { readonly kind: "reopen"; readonly id: string; readonly task: string };

export interface TodoistAnswer {
	/** What to ask with the next time. */
	readonly token: string;
	/** Whether this is everything rather than what changed. Then a task that is done or deleted is missing from `tasks`. */
	readonly full: boolean;
	readonly tasks: readonly TodoistTask[];
	/** The changes Todoist took, by their id: the task each one is about. */
	readonly taken: ReadonlyMap<string, string>;
	/** The changes it refused, by their id, with its reason. One in neither map was not answered, and is sent again. */
	readonly refused: ReadonlyMap<string, string>;
}

export interface TodoistProject {
	readonly id: string;
	readonly name: string;
	readonly inbox: boolean;
}

export interface TodoistClient {
	/** Sends at most {@link MAX_CHANGES} changes and asks what changed since `token`. */
	exchange(token: string, changes: readonly TodoistChange[]): Promise<TodoistAnswer>;
	/** One task as it is now, for one a full answer does not list; null for one that was deleted. */
	task(id: string): Promise<TodoistTask | null>;
	/** The id of the account the token belongs to. */
	account(): Promise<string>;
	/** The user's projects, archived ones left out. Also what the settings ask to see whether the token works. */
	projects(): Promise<TodoistProject[]>;
}

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);

/** The day here of what Todoist writes for a day, a time without a zone, or a moment in UTC; null for anything else. */
function dayHere(value: unknown): string | null {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}/u.test(value)) return null;
	if (!value.endsWith("Z")) return value.slice(0, 10);
	const moment = new Date(value);
	const two = (part: number): string => String(part).padStart(2, "0");
	return Number.isNaN(moment.getTime()) ? null : `${moment.getFullYear()}-${two(moment.getMonth() + 1)}-${two(moment.getDate())}`;
}

function readTask(value: unknown): TodoistTask {
	if (!isRecord(value) || typeof value.id !== "string" || typeof value.content !== "string") throw notAnAnswer();
	const checked = value.checked === true;
	const due = isRecord(value.due) ? value.due : {};
	return {
		id: value.id,
		title: value.content,
		due: dayHere(due.date),
		rule: due.is_recurring === true && typeof due.string === "string" ? { words: due.string, lang: typeof due.lang === "string" ? due.lang : "en" } : null,
		labels: strings(value.labels),
		// Done without a day would read as open: any day will do then, and the last change is the closest.
		done: checked ? (dayHere(value.completed_at) ?? dayHere(value.updated_at) ?? dayHere(new Date().toISOString())) : null,
		deleted: value.is_deleted === true,
	};
}

/** A change as the API takes it. */
function command(change: TodoistChange): Json {
	const due = (day: string | null, rule?: TodoistRule | null): Json | null =>
		day === null ? null : { date: day, ...(rule ? { string: rule.words, lang: rule.lang, is_recurring: true } : {}) };
	switch (change.kind) {
		case "add":
			return {
				type: "item_add",
				uuid: change.id,
				temp_id: change.id,
				args: {
					content: change.title,
					description: change.description,
					labels: change.labels,
					...(change.due === null ? {} : { due: due(change.due) }),
					...(change.project === null ? {} : { project_id: change.project }),
				},
			};
		case "update":
			return {
				type: "item_update",
				uuid: change.id,
				args: {
					id: change.task,
					...(change.title === undefined ? {} : { content: change.title }),
					...(change.due === undefined ? {} : { due: due(change.due, change.rule) }),
					...(change.labels === undefined ? {} : { labels: change.labels }),
				},
			};
		case "close":
			return { type: "item_close", uuid: change.id, args: { id: change.task } };
		case "reopen":
			return { type: "item_uncomplete", uuid: change.id, args: { id: change.task } };
	}
}

const notAnAnswer = (): TodoistError => new TodoistError("unreachable", "Todoist sent an answer that is not one.");

function failure(status: number): TodoistError {
	if (status === 401 || status === 403) return new TodoistError("rejected", "Todoist did not accept the API token.");
	return new TodoistError(status >= 400 && status < 500 && status !== 429 ? "bad-request" : "unreachable", `Todoist answered ${status}.`);
}

export function createTodoistClient(token: string, fetchImpl: Fetch = obsidianFetch, sleep: Sleep = realSleep, timeoutMs: number = TODOIST_TIMEOUT_MS): TodoistClient {
	const request = async (path: string, init: { method: string; body?: string }): Promise<Response> => {
		const headers = { Authorization: `Bearer ${token}`, ...(init.body === undefined ? {} : { "Content-Type": "application/x-www-form-urlencoded" }) };
		const send = async (): Promise<Response> => {
			try {
				return await withTimeout(fetchImpl(`${TODOIST_API}/${path}`, { ...init, headers }), timeoutMs);
			} catch {
				throw new TodoistError("unreachable", "Could not reach Todoist.");
			}
		};
		return await retryOnceAfter(send, sleep);
	};
	const sync = async (fields: Record<string, string>): Promise<Json> => {
		const response = await request("sync", { method: "POST", body: new URLSearchParams(fields).toString() });
		if (!response.ok) throw failure(response.status);
		const body: unknown = await response.json().catch(() => null);
		if (!isRecord(body)) throw notAnAnswer();
		return body;
	};

	return {
		async exchange(syncToken, changes) {
			if (changes.length > MAX_CHANGES) throw new RangeError(`at most ${MAX_CHANGES} changes per request, not ${changes.length}`);
			const body = await sync({
				sync_token: syncToken,
				resource_types: '["items"]',
				...(changes.length === 0 ? {} : { commands: JSON.stringify(changes.map(command)) }),
			});
			// A list read as empty would say that nothing changed, or in a full answer that every task is gone.
			if (typeof body.sync_token !== "string" || !Array.isArray(body.items)) throw notAnAnswer();
			const status = isRecord(body.sync_status) ? body.sync_status : {};
			const made = isRecord(body.temp_id_mapping) ? body.temp_id_mapping : {};
			const taken = new Map<string, string>();
			const refused = new Map<string, string>();
			for (const change of changes) {
				const answer = status[change.id];
				const task = change.kind === "add" ? made[change.id] : change.task;
				if (answer === "ok" && typeof task === "string") taken.set(change.id, task);
				else if (isRecord(answer)) refused.set(change.id, typeof answer.error_tag === "string" ? answer.error_tag : "UNKNOWN");
			}
			return { token: body.sync_token, full: body.full_sync === true, tasks: body.items.map(readTask), taken, refused };
		},

		async task(id) {
			const response = await request(`tasks/${encodeURIComponent(id)}`, { method: "GET" });
			if (response.status === 404) return null;
			if (!response.ok) throw failure(response.status);
			return readTask(await response.json().catch(() => null));
		},

		async account() {
			const { user } = await sync({ sync_token: FROM_THE_START, resource_types: '["user"]' });
			if (!isRecord(user) || typeof user.id !== "string") throw notAnAnswer();
			return user.id;
		},

		async projects() {
			const body = await sync({ sync_token: FROM_THE_START, resource_types: '["projects"]' });
			if (!Array.isArray(body.projects)) throw notAnAnswer();
			return body.projects.flatMap((value: unknown): TodoistProject[] => {
				if (!isRecord(value) || typeof value.id !== "string" || typeof value.name !== "string") throw notAnAnswer();
				if (value.is_archived === true || value.is_deleted === true) return [];
				return [{ id: value.id, name: value.name, inbox: value.inbox_project === true }];
			});
		},
	};
}
