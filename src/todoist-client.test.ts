import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTodoistClient, FROM_THE_START, MAX_CHANGES, type TodoistChange, TodoistError } from "./todoist-client";

// The timeout reaches for `window.setTimeout`, which does not exist under vitest.
vi.stubGlobal("window", {
	setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
	clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
});

const TOKEN = "todoist-test-token";

interface Call {
	url: string;
	method: string | undefined;
	authorization: string | null;
	fields: Record<string, unknown>;
}

/** Answers each request in turn, and records what was asked; a field that holds JSON is read as such. */
function stubFetch(...responses: (Response | Error)[]) {
	const calls: Call[] = [];
	const impl = async (input: RequestInfo | URL, init?: RequestInit) => {
		const fields = Object.fromEntries([...new URLSearchParams(init?.body as string)].map(([name, value]) => [name, value.startsWith("[") ? JSON.parse(value) : value]));
		calls.push({ url: String(input), method: init?.method, authorization: new Headers(init?.headers).get("Authorization"), fields });
		const next = responses.shift();
		if (next === undefined) throw new Error(`unexpected extra request to ${String(input)}`);
		if (next instanceof Error) throw next;
		return next;
	};
	return { impl: impl as typeof fetch, calls };
}

const json = (body: unknown, init?: ResponseInit) => new Response(JSON.stringify(body), { status: 200, ...init });
const answer = (body: object = {}) => json({ sync_token: "next", full_sync: false, items: [], ...body });

let slept: number[] = [];
const sleep = async (ms: number) => {
	slept.push(ms);
};
beforeEach(() => {
	slept = [];
});

const client = (impl: typeof fetch, timeoutMs?: number) => createTodoistClient(TOKEN, impl, sleep, timeoutMs);
const failing = async (promise: Promise<unknown>) => {
	const error: unknown = await promise.catch((caught: unknown) => caught);
	return error instanceof TodoistError ? error.kind : error;
};

describe("an exchange with Todoist", () => {
	it("asks what changed since the token, and sends no commands when there is nothing to send", async () => {
		const { impl, calls } = stubFetch(answer());

		expect(await client(impl).exchange("last", [])).toEqual({ token: "next", full: false, tasks: [], taken: new Map(), refused: new Map() });
		expect(calls).toEqual([{ url: "https://api.todoist.com/api/v1/sync", method: "POST", authorization: `Bearer ${TOKEN}`, fields: { sync_token: "last", resource_types: ["items"] } }]);
	});

	it("sends each change in Todoist's form, and leaves out what is to stay", async () => {
		const { impl, calls } = stubFetch(answer());
		await client(impl).exchange("last", [
			{ kind: "add", id: "u1", title: "call Ben", due: "2027-01-08", labels: ["büro"], description: "[Open](obsidian://open)", project: "p1" },
			{ kind: "add", id: "u2", title: "order wood", due: null, labels: [], description: "", project: null },
			{ kind: "update", id: "u3", task: "t3", title: "call Anna" },
			{ kind: "update", id: "u4", task: "t4", due: null, labels: ["home"] },
			{ kind: "update", id: "u5", task: "t5", due: "2027-01-09" },
			{ kind: "update", id: "u8", task: "t8", due: "2027-01-09", rule: { words: "jeden Tag", lang: "de" } },
			{ kind: "close", id: "u6", task: "t6" },
			{ kind: "reopen", id: "u7", task: "t7" },
		]);

		expect(calls[0].fields.commands).toEqual([
			{ type: "item_add", uuid: "u1", temp_id: "u1", args: { content: "call Ben", description: "[Open](obsidian://open)", labels: ["büro"], due: { date: "2027-01-08" }, project_id: "p1" } },
			{ type: "item_add", uuid: "u2", temp_id: "u2", args: { content: "order wood", description: "", labels: [] } },
			{ type: "item_update", uuid: "u3", args: { id: "t3", content: "call Anna" } },
			{ type: "item_update", uuid: "u4", args: { id: "t4", due: null, labels: ["home"] } },
			{ type: "item_update", uuid: "u5", args: { id: "t5", due: { date: "2027-01-09" } } },
			{ type: "item_update", uuid: "u8", args: { id: "t8", due: { date: "2027-01-09", string: "jeden Tag", lang: "de", is_recurring: true } } },
			{ type: "item_close", uuid: "u6", args: { id: "t6" } },
			{ type: "item_uncomplete", uuid: "u7", args: { id: "t7" } },
		]);
	});

	it("tells the changes taken, with the id of a new task, from those refused and those not answered", async () => {
		const { impl } = stubFetch(
			answer({
				sync_status: { u1: "ok", u2: "ok", u3: { error_code: 22, error_tag: "ITEM_NOT_FOUND" }, u4: { error_code: 1 }, u6: "ok" },
				temp_id_mapping: { u1: "t1" },
			}),
		);
		const add = (id: string): TodoistChange => ({ kind: "add", id, title: "a", due: null, labels: [], description: "", project: null });
		const close = (id: string): TodoistChange => ({ kind: "close", id, task: `task of ${id}` });
		// u5 has no answer, and u6 is a new task without its id: neither may count as done.
		const { taken, refused } = await client(impl).exchange("last", [add("u1"), close("u2"), close("u3"), close("u4"), close("u5"), add("u6")]);

		expect([...taken]).toEqual([
			["u1", "t1"],
			["u2", "task of u2"],
		]);
		expect([...refused]).toEqual([
			["u3", "ITEM_NOT_FOUND"],
			["u4", "UNKNOWN"],
		]);
	});

	it("reads open, completed, deleted and recurring tasks as Todoist sent them on 2026-12-29", async () => {
		const { impl } = stubFetch(
			answer({
				full_sync: true,
				items: [
					{ id: "open", content: "call Ben @home", checked: false, is_deleted: false, due: null, labels: ["ts zwei worte", 7] },
					{ id: "done", content: "order wood", checked: true, is_deleted: false, completed_at: "2026-12-29T12:00:00.000000Z", due: { date: "2027-01-08" }, labels: [] },
					{ id: "gone", content: "", checked: false, is_deleted: true, due: null },
					{ id: "daily", content: "water plants", checked: false, is_deleted: false, due: { date: "2026-12-30", is_recurring: true, string: "jeden Tag", lang: "de" }, labels: [] },
					{ id: "weekly", content: "tidy up", checked: false, is_deleted: false, due: { date: "2027-01-04", is_recurring: true, string: "every week" }, labels: [] },
				],
			}),
		);
		const { full, tasks } = await client(impl).exchange(FROM_THE_START, []);

		expect(full).toBe(true);
		expect(tasks).toEqual([
			{ id: "open", title: "call Ben @home", due: null, rule: null, labels: ["ts zwei worte"], done: null, deleted: false },
			{ id: "done", title: "order wood", due: "2027-01-08", rule: null, labels: [], done: "2026-12-29", deleted: false },
			{ id: "gone", title: "", due: null, rule: null, labels: [], done: null, deleted: true },
			{ id: "daily", title: "water plants", due: "2026-12-30", rule: { words: "jeden Tag", lang: "de" }, labels: [], done: null, deleted: false },
			{ id: "weekly", title: "tidy up", due: "2027-01-04", rule: { words: "every week", lang: "en" }, labels: [], done: null, deleted: false },
		]);
	});

	it("takes the day here of a time, and never reads a completed task without its day as open", async () => {
		const late = new Date(2027, 0, 8, 23, 30).toISOString();
		const early = new Date(2027, 0, 9, 0, 15).toISOString();
		const task = (id: string, more: object) => ({ id, content: "a", checked: false, is_deleted: false, due: null, labels: [], ...more });
		const { impl } = stubFetch(
			answer({
				items: [
					task("no zone", { due: { date: "2027-01-08T09:00:00" } }),
					task("late", { due: { date: late } }),
					task("early", { due: { date: early } }),
					task("no day", { due: { date: "soon" } }),
					task("no moment", { due: { date: "2027-13-45T99:00:00Z" } }),
					task("changed", { checked: true, updated_at: early }),
					task("bare", { checked: true }),
				],
			}),
		);
		const { tasks } = await client(impl).exchange("last", []);

		expect(tasks.slice(0, 5).map(({ due }) => due)).toEqual(["2027-01-08", "2027-01-08", "2027-01-09", null, null]);
		expect(tasks[5].done).toBe("2027-01-09");
		expect(tasks[6].done).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
	});

	it("fails on an answer it cannot read, rather than take it for one without tasks", async () => {
		const bodies = [null, [], { full_sync: true, items: [] }, { sync_token: "next", full_sync: true }, { sync_token: "next", items: [{ content: "no id" }] }, { sync_token: "next", items: [{ id: "no title" }] },{ sync_token: "next", items: ["task"] }];
		for (const body of bodies) expect(await failing(client(stubFetch(json(body)).impl).exchange("last", []))).toBe("unreachable");
		expect(await failing(client(stubFetch(new Response("<html>")).impl).exchange("last", []))).toBe("unreachable");
	});

	it("says whether the token, the network or the request is at fault", async () => {
		const kinds = [401, 403, 400, 404, 429, 500, 503].map(async (status) => failing(client(stubFetch(new Response("{}", { status })).impl).exchange("last", [])));
		expect(await Promise.all(kinds)).toEqual(["rejected", "rejected", "bad-request", "bad-request", "unreachable", "unreachable", "unreachable"]);
		expect(await failing(client(stubFetch(new TypeError("net::ERR_INTERNET_DISCONNECTED")).impl).exchange("last", []))).toBe("unreachable");
	});

	it("stops waiting for a server that never answers", async () => {
		const silent = (() => new Promise<Response>(() => {})) as typeof fetch;
		expect(await failing(client(silent, 5).exchange("last", []))).toBe("unreachable");
	});

	it("waits once as long as Todoist asks, and sends the same changes with the same ids", async () => {
		const { impl, calls } = stubFetch(new Response("{}", { status: 429, headers: { "Retry-After": "3" } }), answer());
		await client(impl).exchange("last", [{ kind: "close", id: "u1", task: "t1" }]);

		expect(slept).toEqual([3000]);
		expect(calls[1]).toEqual(calls[0]);
	});

	it("refuses more changes than Todoist takes, before asking", async () => {
		const { impl, calls } = stubFetch();
		const changes = Array.from({ length: MAX_CHANGES + 1 }, (_, at): TodoistChange => ({ kind: "close", id: `u${at}`, task: `t${at}` }));

		expect(await failing(client(impl).exchange("last", changes))).toBeInstanceOf(RangeError);
		expect(calls).toEqual([]);
	});
});

describe("one task, and the account", () => {
	it("looks a task up by its id, and tells a deleted one from one it could not ask for", async () => {
		const { impl, calls } = stubFetch(json({ id: "a/b", content: "call Ben", checked: true, completed_at: "2026-12-29T12:00:00Z", labels: [] }), new Response("{}", { status: 404 }), new Response("{}", { status: 500 }), new Response("<html>"));
		const todoist = client(impl);

		expect(await todoist.task("a/b")).toEqual({ id: "a/b", title: "call Ben", due: null, rule: null, labels: [], done: "2026-12-29", deleted: false });
		expect(calls).toEqual([{ url: "https://api.todoist.com/api/v1/tasks/a%2Fb", method: "GET", authorization: `Bearer ${TOKEN}`, fields: {} }]);
		expect(await todoist.task("gone")).toBeNull();
		expect(await failing(todoist.task("t"))).toBe("unreachable");
		expect(await failing(todoist.task("t"))).toBe("unreachable");
	});

	it("names the account a token belongs to, and fails without one", async () => {
		const { impl, calls } = stubFetch(json({ user: { id: "123", email: "someone@example.com" } }), json({}));

		expect(await client(impl).account()).toBe("123");
		expect(calls[0].fields).toEqual({ sync_token: "*", resource_types: ["user"] });
		expect(await failing(client(impl).account())).toBe("unreachable");
	});
});

describe("the projects", () => {
	it("are listed with the Inbox marked, without archived and deleted ones", async () => {
		const { impl, calls } = stubFetch(
			json({
				projects: [
					{ id: "1", name: "Inbox", inbox_project: true },
					{ id: "2", name: "Haus & Garten", is_archived: false, is_deleted: false },
					{ id: "3", name: "Old", is_archived: true },
					{ id: "4", name: "Gone", is_deleted: true },
				],
			}),
		);

		expect(await client(impl).projects()).toEqual([
			{ id: "1", name: "Inbox", inbox: true },
			{ id: "2", name: "Haus & Garten", inbox: false },
		]);
		expect(calls[0].fields).toEqual({ sync_token: "*", resource_types: ["projects"] });
	});

	it("fail on an answer without them, and on a refused token", async () => {
		expect(await failing(client(stubFetch(json({})).impl).projects())).toBe("unreachable");
		expect(await failing(client(stubFetch(json({ projects: [{ id: 7, name: "Inbox" }] })).impl).projects())).toBe("unreachable");
		expect(await failing(client(stubFetch(new Response("{}", { status: 401 })).impl).projects())).toBe("rejected");
	});
});
