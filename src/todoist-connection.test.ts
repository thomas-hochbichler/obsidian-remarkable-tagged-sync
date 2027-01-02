import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeClock } from "../tests/stubs/fake-clock";
import { type Command, FakeApp, takeNotices } from "../tests/stubs/fake-obsidian";
import { NO_LICENCE } from "./licence-state";
import { EMPTY_SYNC_INDEX } from "./sync-engine";
import { type TodoistAnswer, type TodoistChange, type TodoistClient, TodoistError, type TodoistProject } from "./todoist-client";
import { newTasksQuestion, type TodoistConnection } from "./todoist-connection";

// When the plugin exchanges tasks with Todoist, beside what, and what it asks and says. What one exchange
// does has its own tests (`todoist-exchange.test.ts`), so Todoist here only takes what it is sent.

const engine = vi.hoisted(() => ({ during: null as (() => Promise<void>) | null, down: false }));

vi.mock("rmapi-js", () => ({
	session: () => ({ raw: {} }),
	auth: async () => {
		if (engine.down) throw new Error("the reMarkable cloud did not answer");
		return "session-token";
	},
	register: async () => "device-token",
}));

vi.mock("./sync-engine", async (importOriginal) => ({
	...(await importOriginal<typeof import("./sync-engine")>()),
	runSync: async (_deps: unknown, index: unknown) => {
		await engine.during?.();
		return { index, documentIds: null, stopped: false, notesWritten: 0, unavailableOcrUnits: 0, failedOcrUnits: 0, editedNotesSkipped: 0, documentsSkipped: 0, shrunkNotes: 0, relaidDocuments: 0, skipErrors: [] };
	},
}));

const todoist = vi.hoisted(() => ({
	tokens: [] as string[],
	/** One entry per request: how many changes it brought. */
	requests: [] as number[],
	added: [] as string[],
	failure: null as Error | null,
	refuseProject: false,
	projects: [] as TodoistProject[],
	projectsFailure: null as Error | null,
	/** Held open, a request answers only once this resolves. */
	gate: null as Promise<void> | null,
}));

vi.mock("./todoist-client", async (importOriginal) => ({
	...(await importOriginal<typeof import("./todoist-client")>()),
	createTodoistClient: (token: string): TodoistClient => {
		todoist.tokens.push(token);
		return {
			exchange: async (_since: string, changes: readonly TodoistChange[]): Promise<TodoistAnswer> => {
				todoist.requests.push(changes.length);
				await todoist.gate;
				if (todoist.failure) throw todoist.failure;
				const refused = changes.filter((change) => todoist.refuseProject && change.kind === "add" && change.project !== null);
				const taken = changes.filter((change) => !refused.includes(change));
				todoist.added.push(...taken.flatMap((change) => (change.kind === "add" ? [change.title] : [])));
				// A new task is in the answer that takes it, as with the real one.
				const tasks = taken.flatMap((change) => (change.kind === "add" ? [{ id: `t-${change.id}`, title: change.title, due: change.due, rule: null, labels: change.labels, done: null, deleted: false }] : []));
				return { token: "1", full: false, tasks, taken: new Map(taken.map(({ id }) => [id, `t-${id}`])), refused: new Map(refused.map(({ id }) => [id, "NO"])) };
			},
			task: async () => null,
			account: async () => "me",
			projects: async () => {
				if (todoist.projectsFailure) throw todoist.projectsFailure;
				return todoist.projects;
			},
		};
	},
}));

interface Plugin {
	app: FakeApp;
	commands: Command[];
	data: { todoist: { on: boolean; tag: string | null; project: unknown }; todoistTasks: { notes: Record<string, unknown> } };
	todoist: TodoistConnection;
	clock: FakeClock;
	syncNow(): Promise<void>;
	isSyncing(): boolean;
	requestStop(): void;
	onunload(): void;
	refreshLicence(silent?: boolean): Promise<unknown>;
}

const NOTE = "<!-- tagged-sync:actions -->\n## Actions\n- [ ] call Ben [[a.pdf#page=1|Page 1]] #work\n- [ ] order wood [[a.pdf#page=1|Page 1]]\n<!-- tagged-sync:actions-end -->\n<!-- tagged-sync:end -->\n";
const MINUTE = 60_000;

async function pluginWith(setup: { on?: boolean; pro?: boolean; token?: string | null; project?: unknown } = {}): Promise<Plugin> {
	const { default: TaggedSyncPlugin } = await import("./entry");
	const app = new FakeApp();
	await app.vault.create("Notes/1.md", NOTE);
	await app.vault.create("Notes/other.md", "mine");
	if (setup.token !== null) app.secretStorage.secrets.set("todoist", setup.token ?? "td-token");
	const plugin = new (TaggedSyncPlugin as unknown as new (a: unknown, m: unknown) => Plugin & { saved: unknown; scheduler: FakeClock })(app, { id: "tagged-sync", name: "Tagged Sync", version: "0.0.0" });
	plugin.saved = {
		deviceToken: "device-token",
		ocrBackend: "off",
		syncIndex: { ...EMPTY_SYNC_INDEX, rows: { u: { syncKey: "u", docId: "d", pageId: null, tag: "sync", entryHash: "h", pageHash: null, notePath: "Notes/1.md", status: "active", syncedAt: "s" } } },
		licence: setup.pro === false ? NO_LICENCE : { ...NO_LICENCE, trialStartedAt: new Date().toISOString() },
		todoist: { on: setup.on !== false, tokenSecret: "todoist", project: setup.project ?? null, tag: null },
	};
	plugin.clock = plugin.scheduler = new FakeClock();
	await (plugin as unknown as { onload(): Promise<void> }).onload();
	plugin.refreshLicence = async () => ({ tier: "pro" });
	takeNotices();
	return plugin;
}

/** Lets everything a timer started run to its end; a hash takes the crypto worker more than one tick. */
const settle = async (plugin: Plugin): Promise<void> => {
	for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setTimeout(resolve, 2));
	await plugin.todoist.settled();
};
const advance = async (plugin: Plugin, ms: number): Promise<void> => {
	plugin.clock.advance(ms);
	await settle(plugin);
};
const changed = (plugin: Plugin, path: string) => plugin.app.vault.trigger("modify", plugin.app.vault.getFileByPath(path));
function hold(): () => void {
	let release = (): void => undefined;
	todoist.gate = new Promise((resolve) => (release = resolve));
	return () => {
		todoist.gate = null;
		release();
	};
}

beforeEach(() => {
	Object.assign(todoist, { tokens: [], requests: [], added: [], failure: null, refuseProject: false, projects: [], projectsFailure: null, gate: null });
	Object.assign(engine, { during: null, down: false });
});

describe("when an exchange runs", () => {
	it("runs shortly after the start and then every few minutes, with this computer's token", async () => {
		const plugin = await pluginWith();
		plugin.todoist.start();
		expect(todoist.requests).toEqual([]);
		await advance(plugin, 10_000);
		expect(todoist.tokens).toEqual(["td-token"]);
		expect(todoist.added).toEqual(["call Ben", "order wood"]);

		await advance(plugin, 5 * MINUTE);
		await advance(plugin, 5 * MINUTE);
		expect(todoist.tokens).toHaveLength(3);
	});

	it("runs once shortly after changes in a synced note, at most every minute, and not for another file", async () => {
		const plugin = await pluginWith();
		await plugin.todoist.exchange();
		const ran = () => todoist.tokens.length;
		changed(plugin, "Notes/other.md");
		await advance(plugin, MINUTE);
		expect(ran()).toBe(1);

		changed(plugin, "Notes/1.md");
		await advance(plugin, 5_000);
		changed(plugin, "Notes/1.md");
		await advance(plugin, 5_000);
		expect(ran()).toBe(1);
		await advance(plugin, 5_000);
		expect(ran()).toBe(2);

		changed(plugin, "Notes/1.md");
		await advance(plugin, 50_000);
		expect(ran()).toBe(2);
		await advance(plugin, 10_000);
		expect(ran()).toBe(3);
	});

	it("does nothing while the switch is off, without Pro, or without a token", async () => {
		for (const setup of [{ on: false }, { pro: false }, { token: null }]) {
			const plugin = await pluginWith(setup);
			plugin.todoist.start();
			changed(plugin, "Notes/1.md");
			await advance(plugin, 10 * MINUTE);
			await plugin.syncNow();
		}
		expect(todoist.tokens).toEqual([]);
	});

	it("leaves no timer behind when it is switched off or the plugin is", async () => {
		const plugin = await pluginWith();
		const before = plugin.clock.armed;
		plugin.todoist.start();
		expect(plugin.clock.armed).toBe(before + 2);
		await plugin.todoist.change({ on: false });
		expect(plugin.clock.armed).toBe(before);

		const other = await pluginWith();
		other.todoist.start();
		other.onunload();
		other.todoist.start();
		await advance(other, 10 * MINUTE);
		expect(todoist.tokens).toEqual([]);
	});
});

describe("an exchange beside a sync", () => {
	it("runs at the end of a sync, with or without the tablet, and never during one", async () => {
		const plugin = await pluginWith();
		engine.during = async () => {
			await plugin.todoist.exchange();
			changed(plugin, "Notes/1.md");
			expect(todoist.requests).toEqual([]);
		};
		await plugin.syncNow();
		expect(todoist.added).toEqual(["call Ben", "order wood"]);

		engine.down = true;
		await plugin.syncNow();
		expect(todoist.tokens).toHaveLength(2);
	});

	it("does not run after a sync the user stopped", async () => {
		const plugin = await pluginWith();
		engine.during = async () => plugin.requestStop();
		await plugin.syncNow();
		expect(todoist.tokens).toEqual([]);
	});

	it("makes a sync wait until the one under way is done, instead of refusing it", async () => {
		const plugin = await pluginWith();
		const release = hold();
		const exchange = plugin.todoist.exchange();
		await vi.waitFor(() => expect(todoist.requests).toHaveLength(1));
		let read = false;
		engine.during = async () => {
			read = true;
		};
		const sync = plugin.syncNow();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect([plugin.isSyncing(), read]).toEqual([true, false]);

		release();
		await Promise.all([exchange, sync]);
		expect(read).toBe(true);
	});

	it("runs one at a time", async () => {
		const plugin = await pluginWith();
		await Promise.all([plugin.todoist.exchange(), plugin.todoist.exchange()]);
		expect(todoist.tokens).toHaveLength(1);
	});
});

describe("what the connection remembers and says", () => {
	it("names the last answer, and tells whoever watches", async () => {
		const plugin = await pluginWith();
		const told = vi.fn();
		plugin.todoist.onExchanged = told;
		expect(plugin.todoist.line()).toEqual({ text: "Checking…", tone: null });
		const says: Record<string, string> = { rejected: "not accepted", unreachable: "didn't answer", "bad-request": "failed" };
		for (const kind of ["rejected", "unreachable", "bad-request"] as const) {
			todoist.failure = new TodoistError(kind, "no");
			await plugin.todoist.exchange();
			expect(plugin.todoist.line()).toEqual({ text: expect.stringContaining(says[kind]) as string, tone: "error" });
		}
		todoist.failure = null;
		await plugin.todoist.exchange();
		expect(plugin.todoist.line()).toEqual({ text: "Connected — 2 tasks in Todoist.", tone: "success" });
		expect(told).toHaveBeenCalledTimes(4);
	});

	it("keeps a fault of its own out of the sync, and logs it", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const plugin = await pluginWith();
		todoist.failure = new RangeError("a fault");
		await plugin.syncNow();
		expect(warn).toHaveBeenCalledWith("Tagged Sync: the exchange with Todoist failed", todoist.failure);
		expect(plugin.todoist.lastCheck).toBe("failed");
		expect(plugin.isSyncing()).toBe(false);
		warn.mockRestore();
	});

	it("goes back to the Inbox when the project is gone, and says so until another is chosen", async () => {
		const plugin = await pluginWith({ project: { id: "p1", name: "Work" } });
		todoist.refuseProject = true;
		await plugin.todoist.exchange();
		expect(plugin.data.todoist.project).toBeNull();
		expect(todoist.added).toEqual(["call Ben", "order wood"]);
		expect(plugin.todoist.line().text).toContain("The project “Work” is no longer in Todoist, so new tasks go to the Inbox.");
	});

	it("keeps the project when Todoist refused the tasks for another reason", async () => {
		const plugin = await pluginWith({ project: { id: "p1", name: "Work" } });
		Object.assign(todoist, { refuseProject: true, projects: [{ id: "p1", name: "Work", inbox: false }] });
		await plugin.todoist.exchange();
		expect(plugin.data.todoist.project).toEqual({ id: "p1", name: "Work" });
	});

	it("keeps the project while Todoist does not say whether it is gone", async () => {
		const plugin = await pluginWith({ project: { id: "p1", name: "Work" } });
		Object.assign(todoist, { refuseProject: true, projectsFailure: new TodoistError("unreachable", "no") });
		await plugin.todoist.exchange();
		expect(plugin.data.todoist.project).toEqual({ id: "p1", name: "Work" });
		expect(plugin.todoist.lastCheck).toBe("unreachable");
		expect(await plugin.todoist.projects()).toEqual([]);
	});

	it("puts no word of the user's into the diagnostics", async () => {
		const plugin = await pluginWith({ project: { id: "p1", name: "Work" } });
		await plugin.todoist.exchange();
		expect(plugin.todoist.diagnostics()).toBe("On, 2 tasks, 0 refused, filter: none, project: chosen, last answer: ok");
		plugin.data.todoist = { ...plugin.data.todoist, project: null, tag: "#work" };
		expect(plugin.todoist.diagnostics()).toContain("filter: set, project: Inbox");
	});

	it("says what Todoist refused, in the singular too", async () => {
		const plugin = await pluginWith();
		await plugin.todoist.exchange();
		plugin.data.todoistTasks.notes = { a: { v: 1, synced: "", tasks: [{ kind: "adding", line: "- [ ] a", refused: "x" }] } };
		expect(plugin.todoist.line().text).toBe("Connected — 0 tasks in Todoist. Todoist refused 1 task — it is sent again when it changes.");
		plugin.data.todoistTasks.notes = { a: { v: 1, synced: "", tasks: [{ kind: "adding", line: "- [ ] a", refused: "x" }, { kind: "adding", line: "- [ ] b", refused: "x" }] } };
		expect(plugin.todoist.line().text).toContain("refused 2 tasks — they are sent again when they change.");
	});
});

describe("the question before tasks go", () => {
	it("names the number, the filter and another plugin's ids", () => {
		expect(newTasksQuestion({ count: 1, elsewhere: false }, null)).toBe("1 open task is listed under Actions in your notes and not in Todoist yet. Send it to Todoist? If not, only tasks that are added later go.");
		// Without a filter it says how to send fewer, as a whole vault can go with one click.
		expect(newTasksQuestion({ count: 77, elsewhere: false }, null)).toBe(
			"77 open tasks are listed under Actions in your notes and not in Todoist yet. Send them to Todoist? If not, only tasks that are added later go. To send only some of them, choose “Only new tasks from now on” and then name their tag under “Only tasks with this tag”.",
		);
		expect(newTasksQuestion({ count: 3, elsewhere: true }, "#work")).toBe(
			"3 open tasks with #work are listed under Actions in your notes and not in Todoist yet. Another Todoist plugin has left its id on some of them, so these would be in Todoist twice. Send them to Todoist? If not, only tasks that are added later go.",
		);
	});

	it("sends nothing while it is open, asks once, and leaves the tasks out on a no", async () => {
		const plugin = await pluginWith({ on: false });
		let answer = (_send: boolean): void => undefined;
		const host = (plugin.todoist as unknown as { host: { ask: unknown } }).host;
		const ask = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
		host.ask = ask;
		const first = plugin.todoist.change({ on: true });
		await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
		const second = plugin.todoist.change({ on: true });
		await plugin.syncNow();
		expect(ask).toHaveBeenCalledTimes(1);
		expect([plugin.data.todoist.on, todoist.tokens]).toEqual([false, []]);

		answer(false);
		await Promise.all([first, second]);
		expect(ask).toHaveBeenCalledTimes(1);
		expect(plugin.data.todoist.on).toBe(true);
		expect(todoist.added).toEqual([]);
	});

	it("loses no change made while another is being stored, and counts for the question with both", async () => {
		const plugin = await pluginWith({ on: false });
		const ask = vi.fn(async (_title: string, _text: string) => true);
		(plugin.todoist as unknown as { host: { ask: unknown } }).host.ask = ask;

		// Leaving the filter's field by a click on the switch.
		await Promise.all([plugin.todoist.change({ tag: "#work" }), plugin.todoist.change({ on: true })]);
		expect(plugin.data.todoist).toMatchObject({ on: true, tag: "#work" });
		expect(ask.mock.calls.map(([, text]) => text)).toEqual([expect.stringContaining("1 open task with #work")]);
		expect(todoist.added).toEqual(["call Ben"]);
	});

	it("asks when a wider filter would send tasks, and not when a narrower one sends none", async () => {
		const plugin = await pluginWith();
		plugin.data.todoist = { ...plugin.data.todoist, tag: "#work" };
		await plugin.todoist.exchange();
		const ask = vi.fn(async () => true);
		(plugin.todoist as unknown as { host: { ask: unknown } }).host.ask = ask;

		await plugin.todoist.change({ tag: "#home" });
		expect(ask).not.toHaveBeenCalled();
		await plugin.todoist.change({ tag: null });
		expect(ask).toHaveBeenCalledTimes(1);
		expect(todoist.added).toEqual(["call Ben", "order wood"]);
	});
});
