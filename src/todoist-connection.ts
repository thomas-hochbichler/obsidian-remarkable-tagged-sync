/**
 * The Todoist connection as the plugin runs it (`docs/specs/todoist-connection.md`): its switch and gate,
 * when an exchange runs, the question before open tasks go, and what the settings say. What an exchange
 * does is in `todoist-exchange.ts`.
 */

import { actionsAllowed, tagRefusal } from "./actions";
import type { Entitlement } from "./licence-state";
import { tokenFingerprint } from "./readwise-push";
import type { Scheduler } from "./scheduler";
import type { SyncIndex } from "./sync-engine";
import { type TodoistClient, TodoistError, type TodoistProject } from "./todoist-client";
import { type ExchangeResult, type ExchangeVault, exchangeWithTodoist, type NewTasks, newTasks, todoistCounts, type TodoistState } from "./todoist-exchange";

/** The settings of the connection. */
export interface TodoistSettings {
	readonly on: boolean;
	/** The Keychain entry's name, never the token itself. */
	readonly tokenSecret: string | null;
	/** Where new tasks go; null for the Inbox. Its name is kept, so the settings show it without asking Todoist. */
	readonly project: Pick<TodoistProject, "id" | "name"> | null;
	/** The filter, `#` and all: only tasks with this tag go. Null for all. */
	readonly tag: string | null;
}

export const DEFAULT_TODOIST_SETTINGS: TodoistSettings = { on: false, tokenSecret: null, project: null, tag: null };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/** The stored settings, field by field: one this build cannot read is the default. */
export function migrateTodoist(stored: unknown): TodoistSettings {
	const { on, tokenSecret, project, tag } = isRecord(stored) ? stored : {};
	const [id, name] = isRecord(project) ? [text(project.id), text(project.name)] : [null, null];
	const filter = text(tag);
	return { on: on === true, tokenSecret: text(tokenSecret), project: id === null || name === null ? null : { id, name }, tag: filter === null || tagRefusal(filter) !== null ? null : filter };
}

/**
 * The stored tasks in a new object, as an exchange changes it in place. A note is carried along unread. A
 * file whose notes are no map starts empty: a task sent again then gives the same one, as its id says.
 */
export function migrateTodoistTasks(stored: unknown): TodoistState {
	const { account, fingerprint, since, notes } = isRecord(stored) ? stored : {};
	const kept = { account: text(account), fingerprint: text(fingerprint), since: text(since) };
	return { ...Object.fromEntries(Object.entries(kept).filter(([, value]) => value !== null)), notes: isRecord(notes) ? { ...notes } : {} };
}

/** Whether this vault may have the connection: it is part of Actions, and asks the same gate. */
export function todoistAllowed(entitlement: Entitlement): boolean {
	return actionsAllowed(entitlement);
}

/** Whether tasks are exchanged: the switch is on and the gate lets it through. */
export function todoistOn(settings: Pick<TodoistSettings, "on">, entitlement: Entitlement): boolean {
	return settings.on && todoistAllowed(entitlement);
}

/** How often an exchange runs by itself. */
const EVERY_MS = 5 * 60_000;
/** How long after a change in a note one runs: long enough to finish a word. */
const SOON_MS = 10_000;
/** The shortest time between two exchanges that a change in a note starts. */
const APART_MS = 60_000;

/** How the last exchange ended; `failed` is a fault of the plugin's own. Null before the first since Obsidian started. */
export type TodoistCheck = "ok" | "failed" | NonNullable<ExchangeResult["failure"]>;

/** The part of the plugin's data the connection reads and writes. */
export interface TodoistData {
	todoist: TodoistSettings;
	todoistTasks: TodoistState;
	readonly syncIndex: SyncIndex;
}

/** What the connection needs from the plugin. */
export interface TodoistHost {
	readonly data: TodoistData;
	readonly scheduler: Scheduler;
	readonly vault: ExchangeVault;
	entitlement(): Entitlement;
	/** This computer's API token, null for none. */
	token(): string | null;
	client(token: string): TodoistClient;
	save(): Promise<void>;
	/** Whether a sync or another run is writing notes. */
	busy(): boolean;
	/** Whether the plugin was turned off: nothing may be started or written any more. */
	unloaded(): boolean;
	ask(title: string, body: string, confirm: string, cancel: string): Promise<boolean>;
}

type TodoistChoice = Partial<Pick<TodoistSettings, "on" | "tag">>;

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** The button that says no to the question, and the highlighted one: a whole vault must not go with a hurried click. */
const LATER_ONES = "Only new tasks from now on";

/** The question before tasks that are in the notes already go to Todoist. */
export function newTasksQuestion({ count, elsewhere }: NewTasks, tag: string | null): string {
	const listed = `${plural(count, "open task", "open tasks")}${tag === null ? "" : ` with ${tag}`} ${count === 1 ? "is" : "are"} listed under Actions in your notes and not in Todoist yet.`;
	const twice = elsewhere ? " Another Todoist plugin has left its id on some of them, so these would be in Todoist twice." : "";
	const fewer = tag === null && count > 1 ? ` To send only some of them, choose “${LATER_ONES}” and then name their tag under “Only tasks with this tag”.` : "";
	return `${listed}${twice} Send ${count === 1 ? "it" : "them"} to Todoist? If not, only tasks that are added later go.${fewer}`;
}

export class TodoistConnection {
	lastCheck: TodoistCheck | null = null;
	/** The project new tasks went to until Todoist no longer had it. The settings say so until another is chosen. */
	lostProject: string | null = null;
	/** Told after every exchange, for the settings while they are open. */
	onExchanged: (() => void) | null = null;
	private running: Promise<void> | null = null;
	private asking = false;
	private changes: Promise<void> = Promise.resolve();
	private lastRun = Number.NEGATIVE_INFINITY;
	private soonTimer: number | null = null;
	private interval: number | null = null;

	constructor(private readonly host: TodoistHost) {}

	/** Arms the timer for the switch as it stands, and has an exchange run shortly when it is on. */
	start(): void {
		this.stop();
		if (!this.host.data.todoist.on || this.host.unloaded()) return;
		this.interval = this.host.scheduler.setInterval(() => void this.exchange(), EVERY_MS);
		this.soon();
	}

	stop(): void {
		if (this.interval !== null) this.host.scheduler.clearInterval(this.interval);
		if (this.soonTimer !== null) this.host.scheduler.clearTimeout(this.soonTimer);
		this.interval = this.soonTimer = null;
	}

	/** A file of the vault changed. Not one that a run changed: a sync ends with an exchange of its own. */
	noteChanged(path: string): void {
		const { data } = this.host;
		if (!data.todoist.on || this.running !== null || this.host.busy()) return;
		if (Object.values(data.syncIndex.rows).some(({ notePath }) => notePath === path)) this.soon();
	}

	private soon(): void {
		const { scheduler } = this.host;
		if (this.soonTimer !== null) scheduler.clearTimeout(this.soonTimer);
		this.soonTimer = scheduler.setTimeout(
			() => {
				this.soonTimer = null;
				void this.exchange();
			},
			Math.max(SOON_MS, this.lastRun + APART_MS - scheduler.now()),
		);
	}

	/** An exchange now, unless a run is writing notes: it ends with one itself. */
	async exchange(): Promise<void> {
		if (!this.host.busy()) await this.exchangeInRun();
	}

	/** An exchange for a run that holds the lock on the notes. Its failure is its own, never the run's. */
	async exchangeInRun(): Promise<void> {
		if (this.running === null) {
			const { data } = this.host;
			if (this.asking || this.host.unloaded() || !todoistOn(data.todoist, this.host.entitlement())) return;
			const token = this.host.token();
			if (token === null) return;
			this.running = this.run(token);
		}
		await this.running;
	}

	/** Once no exchange is writing notes. A run waits for it before it reads or writes any. */
	async settled(): Promise<void> {
		await this.running;
	}

	private async run(token: string): Promise<void> {
		const { data, vault, scheduler } = this.host;
		try {
			const client = this.host.client(token);
			const { tag, project } = data.todoist;
			const result = await exchangeWithTodoist({
				client,
				fingerprint: await tokenFingerprint(token),
				state: data.todoistTasks,
				save: () => this.host.save(),
				rows: Object.values(data.syncIndex.rows),
				vault,
				project: project?.id ?? null,
				tag,
			});
			if (result.projectGone && project !== null) await this.forgetProject(client, project);
			this.lastCheck = result.failure ?? "ok";
		} catch (error) {
			this.lastCheck = error instanceof TodoistError ? error.kind : "failed";
			if (this.lastCheck === "failed") console.warn("Tagged Sync: the exchange with Todoist failed", error);
		} finally {
			this.lastRun = scheduler.now();
			this.running = null;
		}
		this.onExchanged?.();
	}

	/** Goes back to the Inbox when the project is really gone: Todoist can refuse a task for another reason. */
	private async forgetProject(client: TodoistClient, project: NonNullable<TodoistSettings["project"]>): Promise<void> {
		if ((await client.projects()).some(({ id }) => id === project.id) || this.host.data.todoist.project?.id !== project.id) return;
		this.lostProject = project.name;
		this.host.data.todoist = { ...this.host.data.todoist, project: null };
		await this.host.save();
	}

	/**
	 * Takes the switch or the filter as the user set it, and starts an exchange. When that would send tasks
	 * that are in the notes already, it asks first, and stores nothing before the answer: until then an
	 * exchange must not know the new setting. One change after the other: a click on the switch also leaves the
	 * filter's field, and neither may be lost.
	 */
	change(next: TodoistChoice): Promise<void> {
		const turn = this.changes.then(() => this.take(next));
		this.changes = turn.catch(() => undefined);
		return turn;
	}

	private async take(next: TodoistChoice): Promise<void> {
		const { data, vault } = this.host;
		const { on, tag } = { ...data.todoist, ...next };
		// Such as a second click while the first one's question was open.
		if (on === data.todoist.on && tag === data.todoist.tag) return;
		this.asking = true;
		try {
			await this.settled();
			if (on && todoistAllowed(this.host.entitlement())) {
				const input = { state: data.todoistTasks, rows: Object.values(data.syncIndex.rows), vault, tag };
				const found = await newTasks(input);
				if (found.count > 0) {
					const sendAll = found.count === 1 ? "Send 1 task" : `Send all ${found.count} tasks`;
					const send = await this.host.ask("Send your open tasks to Todoist?", newTasksQuestion(found, tag), sendAll, LATER_ONES);
					await newTasks({ ...input, rows: Object.values(data.syncIndex.rows) }, send ? "send" : "leave-out");
				}
			}
			data.todoist = { ...data.todoist, on, tag };
			await this.host.save();
		} finally {
			this.asking = false;
		}
		await this.exchange();
		this.start();
	}

	/** The projects new tasks can go to besides the Inbox; none without Pro, a token or an answer. */
	async projects(): Promise<TodoistProject[]> {
		const token = todoistAllowed(this.host.entitlement()) ? this.host.token() : null;
		if (token === null) return [];
		try {
			return (await this.host.client(token).projects()).filter(({ inbox }) => !inbox);
		} catch {
			// The Connection line says what is wrong with the token or the way to Todoist.
			return [];
		}
	}

	/** Forgets every task in Todoist and connects again, for another account. The tasks stay where they are. */
	async startOver(): Promise<void> {
		await this.settled();
		this.host.data.todoistTasks = { notes: {} };
		this.host.data.todoist = { ...this.host.data.todoist, on: false, project: null };
		this.lastCheck = null;
		await this.change({ on: true });
	}

	/** What the settings' root and the diagnostics say of the connection. A warning only where the user has to act. */
	entry(): { readonly value: string; readonly status: "warning" | null } {
		if (!todoistAllowed(this.host.entitlement())) return { value: "Pro", status: null };
		if (!this.host.data.todoist.on) return { value: "Off", status: null };
		if (this.host.token() === null) return { value: "No API token", status: "warning" };
		if (this.lastCheck === "rejected") return { value: "Token not accepted", status: "warning" };
		if (this.lastCheck === "other-account") return { value: "Another account", status: "warning" };
		return { value: "On", status: null };
	}

	/** The line at the top of the settings page. */
	line(): { readonly text: string; readonly tone: "muted" | "success" | "error" | null } {
		if (!todoistAllowed(this.host.entitlement())) return { text: "The Todoist connection is part of Tagged Sync Pro.", tone: "muted" };
		if (!this.host.data.todoist.on) return { text: "Off.", tone: "muted" };
		if (this.host.token() === null) return { text: "No Todoist token on this computer — add it to connect from here too.", tone: "error" };
		switch (this.lastCheck) {
			case null:
				return { text: "Checking…", tone: null };
			case "rejected":
				return { text: "The API token was not accepted — copy it again from Todoist, under Settings → Integrations → Developer.", tone: "error" };
			case "other-account":
				return { text: "This token belongs to another Todoist account than your tasks are in — use the first account's token, or start over below.", tone: "error" };
			case "unreachable":
				return { text: "Todoist didn't answer. Your changes wait for the next exchange.", tone: "error" };
			case "bad-request":
			case "failed":
				return { text: "The last exchange with Todoist failed. The next one tries again.", tone: "error" };
			case "ok": {
				const { connected, refused } = todoistCounts(this.host.data.todoistTasks);
				const lost = this.lostProject === null ? "" : ` The project “${this.lostProject}” is no longer in Todoist, so new tasks go to the Inbox.`;
				const aside = refused === 0 ? "" : ` Todoist refused ${plural(refused, "task — it is", "tasks — they are")} sent again when ${refused === 1 ? "it changes" : "they change"}.`;
				return { text: `Connected — ${plural(connected, "task", "tasks")} in Todoist.${lost}${aside}`, tone: "success" };
			}
		}
	}

	/** The Todoist line in *Copy diagnostics*. Goes into public issues, so it holds no token, task or project name. */
	diagnostics(): string {
		const { connected, refused } = todoistCounts(this.host.data.todoistTasks);
		const { tag, project } = this.host.data.todoist;
		return [
			this.entry().value,
			`${connected} tasks`,
			`${refused} refused`,
			`filter: ${tag === null ? "none" : "set"}`,
			`project: ${project === null ? "Inbox" : "chosen"}`,
			`last answer: ${this.lastCheck ?? "none since Obsidian started"}`,
		].join(", ");
	}
}
