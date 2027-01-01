import { beforeEach, describe, expect, it } from "vitest";
import { ACTIONS_BEGIN, ACTIONS_END, noteTasks, taskLines } from "./note-tasks";
import { type TodoistAnswer, type TodoistChange, type TodoistClient, TodoistError, type TodoistRule, type TodoistTask } from "./todoist-client";
import { type ExchangeInput, type ExchangeRow, exchangeWithTodoist, newTasks, todoistCounts, type TodoistState } from "./todoist-exchange";

type Held = { -readonly [K in keyof TodoistTask]: TodoistTask[K] } & { description: string; project: string | null; at: number };

/** Todoist in memory, answering as the real one did on 2026-12-29 and 2026-12-30. */
class FakeTodoist implements TodoistClient {
	readonly held = new Map<string, Held>();
	readonly sent: TodoistChange[] = [];
	accountId = "account";
	/** The next answer to a request with changes is lost: Todoist did it all, and nobody hears. */
	loseAnswer = false;
	failing: TodoistError | null = null;
	refuse: (change: TodoistChange) => boolean = () => false;
	/** Leaves the tasks a request changed out of its own answer. */
	silent = false;
	private clock = 0;
	private readonly seen = new Map<string, string>();

	all(): Held[] {
		return [...this.held.values()];
	}
	open(): string[] {
		return this.all()
			.filter((task) => task.done === null && !task.deleted)
			.map(({ title }) => title);
	}
	named(title: string): Held {
		const found = this.all().filter((task) => task.title === title);
		if (found.length !== 1) throw new Error(`${found.length} tasks are called ${title}`);
		return found[0];
	}
	/** A change made in Todoist's own app. */
	touch(title: string, change: Partial<Held>): void {
		Object.assign(this.named(title), change, { at: ++this.clock });
	}
	close(task: Held): void {
		if (task.rule !== null && task.due !== null) task.due = `${task.due.slice(0, 8)}${String(Number(task.due.slice(8)) + 1).padStart(2, "0")}`;
		else task.done = "2027-01-07";
		task.at = ++this.clock;
	}

	private take(change: TodoistChange): string | null {
		const before = this.seen.get(change.id);
		if (before !== undefined) return before;
		if (this.refuse(change)) return null;
		if (change.kind === "add") {
			const id = `t${this.held.size + 1}`;
			const { title, due, labels, description, project } = change;
			this.held.set(id, { id, title: title.trim(), due, rule: null, labels: [...labels], done: null, deleted: false, description, project, at: ++this.clock });
			this.seen.set(change.id, id);
			return id;
		}
		const task = this.held.get(change.task);
		if (task === undefined || (task.deleted && change.kind === "update")) return null;
		if (change.kind === "close") this.close(task);
		else if (change.kind === "reopen") Object.assign(task, { done: null, at: ++this.clock });
		else {
			const { title = task.title, due = task.due, labels = task.labels } = change;
			Object.assign(task, { title, due, labels, rule: change.due === undefined ? task.rule : (change.rule ?? null), at: ++this.clock });
		}
		this.seen.set(change.id, change.task);
		return change.task;
	}

	async exchange(token: string, changes: readonly TodoistChange[]): Promise<TodoistAnswer> {
		if (this.failing !== null) throw this.failing;
		this.sent.push(...changes);
		const taken = new Map<string, string>();
		const refused = new Map<string, string>();
		const from = this.clock;
		for (const change of changes) {
			const task = this.take(change);
			if (task === null) refused.set(change.id, "REFUSED");
			else taken.set(change.id, task);
		}
		if (this.loseAnswer && changes.length > 0) {
			this.loseAnswer = false;
			throw new TodoistError("unreachable", "lost");
		}
		const full = !/^\d+$/u.test(token);
		const since = this.silent && changes.length > 0 ? from + changes.length : Number(token);
		const listed = this.all().filter((task) => (full ? task.done === null && !task.deleted : task.at > since));
		return { token: String(this.clock), full, tasks: listed.map((task) => ({ ...task, title: task.deleted ? "" : task.title })), taken, refused };
	}
	async task(id: string): Promise<TodoistTask | null> {
		const task = this.held.get(id);
		return task === undefined || task.deleted ? null : { ...task };
	}
	async account(): Promise<string> {
		return this.accountId;
	}
	async projects(): Promise<[]> {
		return [];
	}
}

const link = (page = 1) => `[[att/doc.pdf#page=${page}|Page ${page}]]`;
const task = (text: string, rest = "", page = 1) => `- [ ] ${text} ${link(page)}${rest}`;
const done = (line: string) => line.replace("[ ]", "[x]");
const noteOf = (...lines: string[]) => ["> [!info]", "", "## Transcript", "some words", "", ACTIONS_BEGIN, "## Actions", ...lines, ACTIONS_END, "<!-- tagged-sync:end -->", "own words", ""].join("\n");

const row = (more: Partial<ExchangeRow> = {}): ExchangeRow => ({ syncKey: "doc:tag", docId: "doc", pageId: null, notePath: "Notes/Day (1).md", status: "active", syncedAt: "sync 1", ...more });

let todoist: FakeTodoist;
let files: Map<string, string>;
let writes: string[];
let saves: number;
let state: TodoistState;
let rows: ExchangeRow[];
let options: { project: string | null; tag: string | null; fingerprint: string };
let whileWriting: () => void;

const PATH = "Notes/Day (1).md";
const input = (): ExchangeInput => ({
	client: todoist,
	state,
	save: async () => {
		saves++;
	},
	rows,
	vault: {
		name: "My Vault",
		read: async (path) => files.get(path) ?? null,
		change: async (path, change) => {
			whileWriting();
			const content = files.get(path);
			if (content === undefined) return;
			files.set(path, change(content));
			writes.push(path);
		},
	},
	...options,
});
const exchange = async () => {
	// As `data.json` gives it back after a restart.
	state = JSON.parse(JSON.stringify(state)) as TodoistState;
	return await exchangeWithTodoist(input());
};
const lines = (path = PATH) =>
	files
		.get(path)!
		.split("\n")
		.filter((line) => line.startsWith("- ["));
/** The note as a sync writes it: the row knows it by a new time. */
const synced = (...tasks: string[]) => {
	files.set(PATH, noteOf(...tasks));
	rows = [row({ syncedAt: `sync ${Number(rows[0].syncedAt.slice(5)) + 1}` })];
};
/** The note as the user changes it. */
const typed = (from: string, to: string) => files.set(PATH, files.get(PATH)!.replace(from, () => to));

beforeEach(() => {
	todoist = new FakeTodoist();
	files = new Map([[PATH, noteOf(task("call Ben", " #urgent 📅 2027-01-08"), task("order wood"), done(task("pay Anna")), task("team lunch", " #event 📅 2027-01-07"))]]);
	writes = [];
	saves = 0;
	state = { notes: {} };
	rows = [row()];
	options = { project: null, tag: null, fingerprint: "one" };
	whileWriting = () => {};
});

describe("from the note to Todoist", () => {
	it("sends the open tasks with words, day, labels and the way back, and neither events nor done ones", async () => {
		expect(await exchange()).toEqual({ failure: null, projectGone: false });

		expect(todoist.open()).toEqual(["call Ben", "order wood"]);
		expect(todoist.named("call Ben")).toMatchObject({
			due: "2027-01-08",
			labels: ["urgent"],
			project: null,
			description: "[Open in Obsidian](obsidian://open?vault=My%20Vault&file=Notes%2FDay%20%281%29.md)",
		});
		expect(writes).toEqual([]);
	});

	it("sends and writes nothing over ten exchanges without a change, and saves nothing", async () => {
		await exchange();
		const [sent, saved] = [todoist.sent.length, saves];
		for (let time = 0; time < 10; time++) await exchange();

		expect(todoist.sent).toHaveLength(sent);
		expect(writes).toEqual([]);
		expect(saves).toBe(saved);
	});

	it("sends only what the filter lets through, a nested tag too, and a task once it gets the tag", async () => {
		options.tag = "#Work";
		synced(task("a", " #work"), task("b", " #work/home"), task("c", " #workshop"), task("d"));
		await exchange();
		expect(todoist.open()).toEqual(["a", "b"]);

		typed(task("d"), task("d", " #work"));
		// One that was sent stays connected without the tag.
		typed(task("a", " #work"), task("a2"));
		await exchange();
		expect(todoist.open()).toEqual(["a2", "b", "d"]);
		expect(todoist.named("a2").labels).toEqual([]);
	});

	it("sends new words, another day and other tags, and keeps the user's labels", async () => {
		await exchange();
		todoist.touch("call Ben", { labels: ["urgent", "phone"] });
		await exchange();
		typed(task("call Ben", " #urgent 📅 2027-01-08"), task("ask Ben about the roof", " #home 📅 2027-01-12"));
		typed(task("order wood"), task("order wood", " 📅 2027-01-09"));
		await exchange();

		expect(todoist.named("ask Ben about the roof")).toMatchObject({ id: "t1", due: "2027-01-12", labels: ["phone", "home"] });
		expect(todoist.named("order wood").due).toBe("2027-01-09");
		typed(" #home 📅 2027-01-12", " #home");
		await exchange();
		expect(todoist.named("ask Ben about the roof").due).toBeNull();
	});

	it("completes a ticked task and reopens it with the tick", async () => {
		await exchange();
		typed(task("order wood"), done(task("order wood")));
		await exchange();
		expect(todoist.open()).toEqual(["call Ben"]);
		typed(done(task("order wood")), task("order wood"));
		await exchange();
		expect(todoist.open()).toEqual(["call Ben", "order wood"]);
		// And once more, though the first time was the same change on the same task.
		typed(task("order wood"), done(task("order wood")));
		await exchange();
		expect(todoist.open()).toEqual(["call Ben"]);
	});

	it("completes a task whose line is gone, never deletes it, and reopens it when the line is back", async () => {
		await exchange();
		synced(task("call Ben", " #urgent 📅 2027-01-08"));
		await exchange();
		expect(todoist.named("order wood")).toMatchObject({ deleted: false, done: "2027-01-07" });

		// On another page, as one was put in before it.
		synced(task("call Ben", " #urgent 📅 2027-01-08", 2), task("order wood", "", 2));
		await exchange();
		expect(todoist.open()).toEqual(["call Ben", "order wood"]);
		expect(todoist.held.size).toBe(2);
	});

	it("leaves a task alone that was reopened in Todoist after its line had gone, and one done there before", async () => {
		await exchange();
		todoist.close(todoist.named("call Ben"));
		synced(task("paint the fence"));
		await exchange();
		const sent = todoist.sent.length;
		todoist.touch("order wood", { done: null });
		await exchange();
		await exchange();

		expect(todoist.sent).toHaveLength(sent);
		expect(todoist.sent.filter(({ kind }) => kind === "close")).toHaveLength(1);
	});

	it("takes another task in the place of an erased one for a new one after a sync, and for a rewording when the user typed", async () => {
		await exchange();
		synced(task("call Ben", " #urgent 📅 2027-01-08"), task("zzz"));
		await exchange();
		expect(todoist.open()).toEqual(["call Ben", "zzz"]);
		expect(todoist.named("order wood").done).not.toBeNull();

		typed(task("zzz"), task("something else entirely"));
		await exchange();
		expect(todoist.named("something else entirely").id).toBe("t3");
		expect(todoist.held.size).toBe(3);
	});

	it("says nothing about the tasks of a note that is gone or stands there half written", async () => {
		await exchange();
		const [whole, sent] = [files.get(PATH)!, todoist.sent.length];
		for (const broken of [null, "", whole.slice(0, 40)]) {
			if (broken === null) files.delete(PATH);
			else files.set(PATH, broken);
			expect((await exchange()).failure).toBeNull();
		}
		expect(todoist.sent).toHaveLength(sent);
		// What happened in Todoist meanwhile is not lost.
		todoist.touch("order wood", { title: "order oak" });
		await exchange();
		files.set(PATH, whole);
		await exchange();
		expect(lines()[1]).toBe(task("order oak"));
	});

	it("sends the tasks of a page that is in several notes once", async () => {
		rows = [row({ syncKey: "doc#p1:work", pageId: "p1", notePath: "page.md" }), row({ syncKey: "doc:work" }), row({ syncKey: "doc:home", notePath: "home.md" }), row({ syncKey: "other#p1:a", docId: "other", pageId: "p1", notePath: "a.md" }), row({ syncKey: "other#p1:b", docId: "other", pageId: "p1", notePath: "b.md" }), row({ syncKey: "other#p2:a", docId: "other", pageId: "p2", notePath: "c.md" })];
		// A note whose tag went on the tablet stays as it was: one still kept up to date comes before it.
		rows.push(row({ syncKey: "doc:gone", notePath: "old.md", status: "orphaned" }));
		files.set("old.md", noteOf(task("an old task")));
		for (const path of ["page.md", "home.md"]) files.set(path, files.get(PATH)!);
		for (const path of ["a.md", "b.md"]) files.set(path, noteOf(task("one")));
		files.set("c.md", noteOf(task("two")));
		await exchange();

		expect(todoist.open().sort()).toEqual(["call Ben", "one", "order wood", "two"]);
		// The note known already speaks for them, also when another would come first.
		rows = [row({ syncKey: "doc:a", notePath: "home.md" }), ...rows];
		await exchange();
		expect(todoist.held.size).toBe(4);
	});
});

describe("from Todoist to the note", () => {
	it("brings a tick with its day, new words, another day and a day taken off, and keeps all else on the line", async () => {
		synced(task("a", " #urgent 📅 2027-01-08 ⏫ ^id"), task("b", " 📅 2027-01-09"), task("c"), task("d"));
		await exchange();
		const sent = todoist.sent.length;
		todoist.touch("a", { title: "a in other\nwords", due: "2027-01-12" });
		todoist.touch("b", { due: null });
		todoist.touch("c", { due: "2027-01-20" });
		todoist.close(todoist.named("d"));
		await exchange();

		expect(lines()).toEqual([task("a in other words", " #urgent 📅 2027-01-12 ⏫ ^id"), task("b"), task("c", " 📅 2027-01-20"), `${done(task("d"))} ✅ 2027-01-07`]);
		expect(files.get(PATH)).toContain("own words");
		await exchange();
		// Nothing of it goes back, though Todoist holds the title with a line break.
		expect(todoist.sent).toHaveLength(sent);
		expect(writes).toHaveLength(1);
	});

	it("opens a task that was reopened there, and takes its done date off", async () => {
		await exchange();
		todoist.close(todoist.named("order wood"));
		await exchange();
		todoist.touch("order wood", { done: null });
		await exchange();
		expect(lines()[1]).toBe(task("order wood"));
	});

	it("takes the done date off a task that the user opens again in the note", async () => {
		await exchange();
		todoist.close(todoist.named("order wood"));
		await exchange();
		typed(done(task("order wood")), task("order wood"));
		await exchange();

		expect(lines()[1]).toBe(task("order wood"));
		expect(todoist.open()).toEqual(["call Ben", "order wood"]);
	});

	it("takes a task deleted there off the note, for good, and counts as the user's deletion for the next sync", async () => {
		await exchange();
		const before = taskLines(files.get(PATH)!);
		todoist.touch("call Ben", { deleted: true });
		await exchange();
		expect(lines()).toHaveLength(3);
		expect(noteTasks(files.get(PATH)!, { note: before, page: before })).toMatchObject({ added: false, missing: [before[0]] });

		// A line with the same words comes back on its page: not again. On another page it is a new task.
		synced(...before, task("call Ben", "", 2));
		await exchange();
		expect(todoist.all().filter(({ title }) => title === "call Ben")).toMatchObject([{ deleted: true }, { deleted: false }]);
	});

	it("keeps a task deleted there while lines of the user stand beneath it, and does not send it again", async () => {
		synced(task("call Ben"), "\t- his number is new");
		await exchange();
		todoist.touch("call Ben", { deleted: true });
		await exchange();
		typed(task("call Ben"), task("call Ben today"));
		await exchange();

		expect(lines()).toEqual([task("call Ben today")]);
		expect(todoist.held.size).toBe(1);
		synced(task("order wood"));
		await exchange();
		expect(todoist.open()).toEqual(["order wood"]);
	});

	it("moves a recurring task on in the note, from either side, and keeps its rule when the note names another day", async () => {
		const rule: TodoistRule = { words: "every day", lang: "en" };
		synced(task("water plants", " 📅 2027-01-08"));
		await exchange();
		todoist.touch("water plants", { rule });
		todoist.close(todoist.named("water plants"));
		await exchange();
		expect(lines()).toEqual([task("water plants", " 📅 2027-01-09")]);

		typed("[ ]", "[x]");
		await exchange();
		expect(lines()).toEqual([task("water plants", " 📅 2027-01-10")]);

		typed("2027-01-10", "2027-01-20");
		await exchange();
		expect(todoist.named("water plants")).toMatchObject({ due: "2027-01-20", rule });
	});

	it("finds out what became of a task that a full answer does not list", async () => {
		synced(task("a"), task("b"), task("c"));
		await exchange();
		todoist.close(todoist.named("a"));
		todoist.touch("b", { deleted: true });
		state.since = "unknown";
		await exchange();

		expect(lines()).toEqual([`${done(task("a"))} ✅ 2027-01-07`, task("c")]);
	});

	it("works on the note as it is when it is written, not as it was read", async () => {
		await exchange();
		todoist.close(todoist.named("order wood"));
		whileWriting = () => typed(task("call Ben", " #urgent 📅 2027-01-08"), task("call Ben now", " #urgent 📅 2027-01-08"));
		await exchange();

		expect(lines().slice(0, 2)).toEqual([task("call Ben now", " #urgent 📅 2027-01-08"), `${done(task("order wood"))} ✅ 2027-01-07`]);
		expect(todoist.named("call Ben now").id).toBe("t1");
	});

	it("writes nothing into a note that lost its end meanwhile", async () => {
		await exchange();
		todoist.close(todoist.named("order wood"));
		const whole = files.get(PATH)!;
		whileWriting = () => files.set(PATH, "half");
		await exchange();
		expect(files.get(PATH)).toBe("half");

		whileWriting = () => {};
		files.set(PATH, whole);
		await exchange();
		expect(lines()[1]).toBe(`${done(task("order wood"))} ✅ 2027-01-07`);
	});
});

describe("a note that changes its place or loses its list", () => {
	it("keeps what came from Todoist for the next time when the note is renamed before it is written", async () => {
		await exchange();
		todoist.close(todoist.named("order wood"));
		const whole = files.get(PATH)!;
		whileWriting = () => files.delete(PATH);
		await exchange();

		whileWriting = () => {};
		files.set("Notes/Night.md", whole);
		rows = [row({ notePath: "Notes/Night.md" })];
		await exchange();
		expect(lines("Notes/Night.md")[1]).toBe(`${done(task("order wood"))} ✅ 2027-01-07`);
	});

	it("completes nothing when the user takes the whole list off, and all of it when the pages have no task any more", async () => {
		await exchange();
		const listed = files.get(PATH)!;
		const bare = listed.replace(/<!-- tagged-sync:actions -->[\s\S]*<!-- tagged-sync:actions-end -->\n/u, "");
		expect(bare).not.toContain("order wood");
		files.set(PATH, bare);
		// The last sync wrote a list, so its absence is the user's doing; the next sync writes it again.
		rows = [row({ actionsLines: taskLines(listed) })];
		await exchange();
		expect(todoist.open()).toEqual(["call Ben", "order wood"]);

		rows = [row({ syncedAt: "sync 2" })];
		await exchange();
		expect(todoist.open()).toEqual([]);
	});
});

describe("when both sides changed a task", () => {
	it("lets the note win for words and day, each field on its own, and done win over open", async () => {
		synced(task("a", " 📅 2027-01-08"), task("b", " 📅 2027-01-08"), task("c"));
		await exchange();
		todoist.touch("a", { title: "a there", due: "2027-01-10" });
		todoist.touch("b", { title: "b there" });
		todoist.close(todoist.named("c"));
		typed(task("a", " 📅 2027-01-08"), task("a here", " 📅 2027-01-09"));
		typed(task("b", " 📅 2027-01-08"), task("b", " 📅 2027-01-12"));
		typed(task("c"), done(task("c here")));
		await exchange();

		expect(lines()).toEqual([task("a here", " 📅 2027-01-09"), task("b there", " 📅 2027-01-12"), done(task("c here"))]);
		expect(todoist.all().map(({ title, due, done: day }) => [title, due, day !== null])).toEqual([
			["a here", "2027-01-09", false],
			["b there", "2027-01-12", false],
			["c here", null, true],
		]);
	});

	it("opens a done task that both opened, and forgets one that both took away", async () => {
		await exchange();
		typed(task("order wood"), done(task("order wood")));
		await exchange();
		typed(done(task("order wood")), task("order wood"));
		todoist.touch("order wood", { done: null });
		await exchange();
		expect(lines()[1]).toBe(task("order wood"));
		expect(todoist.open()).toEqual(["call Ben", "order wood"]);

		const sent = todoist.sent.length;
		synced(task("call Ben", " #urgent 📅 2027-01-08"));
		todoist.touch("order wood", { deleted: true });
		await exchange();
		expect(todoist.sent).toHaveLength(sent);
	});

	it("never leaves a task without words, on either side", async () => {
		await exchange();
		todoist.touch("order wood", { title: "  " });
		typed("call Ben ", " ");
		await exchange();

		expect(lines().slice(0, 2)).toEqual([task("call Ben", " #urgent 📅 2027-01-08"), task("order wood")]);
		expect(todoist.named("call Ben").id).toBe("t1");
	});
});

describe("when something goes wrong", () => {
	it("makes no task twice after a lost answer, also when the task changed meanwhile, or its line went", async () => {
		todoist.loseAnswer = true;
		expect((await exchange()).failure).toBe("unreachable");
		typed("call Ben ", "call Ben now ");
		synced(...lines().filter((line) => !line.includes("order wood")));
		await exchange();

		expect(todoist.held.size).toBe(2);
		expect(todoist.open()).toEqual(["call Ben now"]);
	});

	it("moves a recurring task on once after a lost answer", async () => {
		synced(task("water plants", " 📅 2027-01-08"));
		await exchange();
		todoist.touch("water plants", { rule: { words: "every day", lang: "en" } });
		typed("[ ]", "[x]");
		todoist.loseAnswer = true;
		await exchange();
		await exchange();
		expect(todoist.named("water plants").due).toBe("2027-01-09");
	});

	it("sends a change again that Todoist said nothing about", async () => {
		const { exchange: ask } = todoist;
		todoist.exchange = async (token, changes) => ({ ...(await ask.call(todoist, token, [])), taken: new Map(changes.map(() => ["another", "t9"])) });
		expect(await exchange()).toEqual({ failure: null, projectGone: false });
		expect(todoist.held.size).toBe(0);
		todoist.exchange = ask;
		await exchange();
		expect(todoist.open()).toEqual(["call Ben", "order wood"]);
	});

	it("sends a change again that did not arrive", async () => {
		await exchange();
		typed("order wood", "order oak");
		todoist.failing = new TodoistError("rejected", "no");
		expect((await exchange()).failure).toBe("rejected");
		todoist.failing = null;
		await exchange();
		expect(todoist.named("order oak").id).toBe("t2");
	});

	it("makes one task when two computers send the same new one", async () => {
		const mine = state;
		await exchange();
		// The other computer has not seen this one's data yet.
		state = { ...mine, notes: {} };
		await exchange();
		expect(todoist.held.size).toBe(2);
	});

	it("makes a task again that was deleted there before the records were lost, as often as that happens, and keeps its line", async () => {
		const before = lines();
		await exchange();
		for (const id of ["t1", "t3"]) {
			Object.assign(todoist.held.get(id)!, { deleted: true });
			// The plugin was removed and installed again.
			state = { notes: {} };
			await exchange();
			expect(todoist.open().sort()).toEqual(["call Ben", "order wood"]);
			expect(lines()).toEqual(before);
		}
		todoist.sent.length = 0;
		await exchange();
		expect(todoist.sent).toEqual([]);
	});

	it("takes over what became of a task that is still there when the records were lost", async () => {
		await exchange();
		todoist.touch("call Ben", { due: "2027-01-12" });
		todoist.close(todoist.named("order wood"));
		state = { notes: {} };
		await exchange();

		expect(todoist.held.size).toBe(2);
		expect(lines().slice(0, 2)).toEqual([task("call Ben", " #urgent 📅 2027-01-12"), `${done(task("order wood"))} ✅ 2027-01-07`]);
	});

	it("does not make a task again that was deleted there when its line has gone too", async () => {
		todoist.loseAnswer = true;
		await exchange();
		Object.assign(todoist.held.get("t2")!, { deleted: true });
		synced(...lines().filter((line) => !line.includes("order wood")));
		await exchange();
		expect(todoist.held.size).toBe(2);
	});

	it("does not take its own change for one made in Todoist when the answer leaves the task out", async () => {
		await exchange();
		todoist.silent = true;
		typed(task("order wood"), done(task("order oak", " 📅 2027-01-09")));
		await exchange();
		await exchange();

		expect(lines()[1]).toBe(done(task("order oak", " 📅 2027-01-09")));
		expect(todoist.named("order oak")).toMatchObject({ due: "2027-01-09", done: "2027-01-07" });
	});

	it("sets a refused task and a refused change aside until they say something else, and sends the others", async () => {
		const bad = (change: TodoistChange) => (change.kind === "add" || change.kind === "update") && change.title?.includes("bad") === true;
		todoist.refuse = bad;
		synced(task("bad one"), task("good one"));
		await exchange();
		typed(task("good one"), task("good turned bad"));
		await exchange();
		const sent = todoist.sent.length;
		await exchange();
		expect(todoist.sent).toHaveLength(sent);
		expect(todoist.open()).toEqual(["good one"]);

		typed("bad one", "fine one");
		typed("good turned bad", "good again");
		await exchange();
		expect(todoist.open().sort()).toEqual(["fine one", "good again"]);
		// A refused new task that is erased is forgotten.
		synced(task("fine one"), task("good again"), task("bad two"));
		await exchange();
		synced(task("fine one"), task("good again"));
		await exchange();
		expect(todoist.open()).toHaveLength(2);
	});

	it("does not complete a task again and again when Todoist refuses", async () => {
		await exchange();
		todoist.refuse = ({ kind }) => kind === "close";
		synced(task("call Ben", " #urgent 📅 2027-01-08"));
		await exchange();
		const sent = todoist.sent.length;
		await exchange();
		expect(todoist.sent).toHaveLength(sent);
	});

	it("sees a task as deleted when a change to it is refused for that", async () => {
		await exchange();
		typed("order wood", "order oak");
		const { exchange: ask } = todoist;
		// Deleted between the question and the change.
		let asked = 0;
		todoist.exchange = async (token, changes) => {
			if (asked++ === 1) todoist.touch("order wood", { deleted: true });
			const answer = await ask.call(todoist, token, changes);
			return { ...answer, tasks: [] };
		};
		await exchange();
		expect(lines()).toHaveLength(3);
	});

	it("sends new tasks to the Inbox when their project is gone, and says so", async () => {
		options.project = "p1";
		todoist.refuse = (change) => change.kind === "add" && change.project === "p1";
		expect(await exchange()).toEqual({ failure: null, projectGone: true });
		expect(todoist.named("call Ben").project).toBeNull();
		expect(await exchange()).toEqual({ failure: null, projectGone: false });
	});

	it("stops before anything is sent or read with a token of another account, and goes on with a new one of the same", async () => {
		await exchange();
		options.fingerprint = "two";
		await exchange();
		expect(state.fingerprint).toBe("two");

		options.fingerprint = "three";
		todoist.accountId = "someone else";
		const [sent, before] = [todoist.sent.length, files.get(PATH)];
		typed("order wood", "order oak");
		expect(await exchange()).toEqual({ failure: "other-account", projectGone: false });
		expect(todoist.sent).toHaveLength(sent);
		expect(files.get(PATH)).toBe(before!.replace("order wood", "order oak"));
	});

	it("leaves the tasks a newer version recorded as they are", async () => {
		const newer = { v: 2, whatever: true };
		state = { notes: { "doc:tag": newer } };
		await exchange();
		expect(todoist.sent).toEqual([]);
		expect(state.notes).toEqual({ "doc:tag": newer });
	});

	it("lets a fault of its own through, rather than call it Todoist's", async () => {
		todoist.account = async () => {
			throw new RangeError("a fault");
		};
		await expect(exchange()).rejects.toThrow("a fault");
	});

	it("sends more changes than one request takes in several", async () => {
		synced(...Array.from({ length: 230 }, (_, at) => task(`task number ${at}`)));
		await exchange();
		expect(todoist.held.size).toBe(230);
		expect(todoist.sent).toHaveLength(230);
	});
});

describe("the question when the connection is switched on", () => {
	it("counts the tasks that would go, by the filter, and leaves them out for good on no", async () => {
		expect(await newTasks({ ...input(), tag: "#urgent" })).toEqual({ count: 1, elsewhere: false });
		expect(await newTasks(input())).toEqual({ count: 2, elsewhere: false });
		expect(state.notes).toEqual({});

		await newTasks(input(), "leave-out");
		await exchange();
		typed(task("order wood"), task("order oak"));
		typed(done(task("pay Anna")), task("pay Anna"));
		await exchange();
		// Later ones go: also a task that was done and is open again.
		expect(todoist.open()).toEqual(["pay Anna"]);

		synced(task("paint the fence"), "- [ ] a task without a page");
		await exchange();
		expect(todoist.open()).toEqual(["paint the fence", "a task without a page"]);
	});

	it("counts no task that is on its way or in Todoist already, and keeps those connected", async () => {
		todoist.loseAnswer = true;
		await exchange();
		expect((await newTasks(input())).count).toBe(0);
		await exchange();
		synced(...lines(), task("paint the fence"));
		expect((await newTasks(input(), "leave-out")).count).toBe(1);
		typed("order wood", "order oak");
		await exchange();
		expect(todoist.open()).toEqual(["call Ben", "order oak"]);
	});

	it("asks again about tasks left out before, reworded ones too, and sends them on a yes", async () => {
		await newTasks(input(), "leave-out");
		await exchange();
		typed("order wood", "order oak");
		expect((await newTasks(input())).count).toBe(2);
		await newTasks(input(), "send");
		await exchange();
		expect(todoist.open()).toEqual(["call Ben", "order oak"]);
	});

	it("notices the id of another Todoist plugin on a task that would go", async () => {
		for (const id of ["%%[tid:: [6jH](https://app.todoist.com/app/task/6jH)]%%", "<!-- todoist-id:6jH -->", "[todoist_id:: 6jH]"]) {
			synced(task("order wood", ` ${id}`), task("call Ben"));
			expect(await newTasks(input()), id).toEqual({ count: 2, elsewhere: true });
		}
		// Not on one that stays here anyway.
		synced(done(task("order wood", " <!-- todoist-id:6jH -->")), task("call Ben"));
		expect((await newTasks(input())).elsewhere).toBe(false);
	});

	it("counts what is in Todoist and what it refused", async () => {
		todoist.refuse = (change) => change.kind === "add" && change.title === "order wood";
		await exchange();
		expect(todoistCounts(state)).toEqual({ connected: 1, refused: 1 });
		synced(task("order wood"));
		await exchange();
		expect(todoistCounts(state)).toEqual({ connected: 0, refused: 1 });
		expect(todoistCounts({ notes: { other: { v: 2 } } })).toEqual({ connected: 0, refused: 0 });
	});

	it("keeps no record of a note once it has no task", async () => {
		synced(task("team lunch", " #event"));
		await exchange();
		synced();
		await exchange();
		const saved = saves;
		await exchange();
		expect(saves).toBe(saved);
		expect(state.notes).toEqual({ "doc:tag": { v: 1, synced: "sync 3", tasks: [] } });
	});
});
