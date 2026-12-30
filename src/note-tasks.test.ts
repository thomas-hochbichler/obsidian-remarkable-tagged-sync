import { describe, expect, it } from "vitest";
import { ACTIONS_BEGIN, ACTIONS_END, alike, noteTasks, relinked, replaceTasks, taskLines, taskParts, ticked, tickOf, withChanges, withoutTasks } from "./note-tasks";

const link = (page: number, label = page) => `[[att/doc.pdf#page=${page}|Page ${label}]]`;
const block = (...lines: string[]) => [ACTIONS_BEGIN, "## Actions", ...lines, ACTIONS_END].join("\n");
const same = (...lines: string[]) => ({ note: lines, page: lines });

describe("withoutTasks and taskLines", () => {
	it("take the tasks and what is indented beneath them, and leave every other line to the edit check", () => {
		const note = `before\n${block("  loose", `- [x] a ${link(1)} ✅ 2027-01-08`, "\t- a comment", "    more", "", "  after a gap", `- [ ] b ${link(1)}`, "own words")}\nafter`;

		expect(withoutTasks(note)).toBe(`before\n${block("  loose", "", "  after a gap", "own words")}\nafter`);
		expect(taskLines(note)).toEqual([`- [ ] a ${link(1)}`, `- [ ] b ${link(1)}`]);
	});

	it("take a done or cancelled date off wherever Tasks put it, in both of its formats", () => {
		const dates = [" ✅ 2027-01-08", " ❌ 2027-01-08", "  [completion:: 2027-01-08]", "  [cancelled:: 2027-01-08]"];
		expect(taskLines(block(...dates.flatMap((date) => [`- [x] a ${link(1)}${date}`, `- [-] a ${link(1)}${date} ^id`])))).toEqual(dates.flatMap(() => [`- [ ] a ${link(1)}`, `- [ ] a ${link(1)} ^id`]));
	});
});

describe("taskParts", () => {
	it("cuts a line at its last page link, or at the first thing that is no word when it has none", () => {
		expect(taskParts(`- [ ] see ${link(2)} first ${link(1, 3)} #home 📅 2027-01-08`)).toEqual({ text: `see ${link(2)} first`, link: { path: "att/doc.pdf", page: 1, label: 3 }, rest: " #home 📅 2027-01-08" });
		expect(taskParts("- [ ] Ben fragen (Tel. 5) #todoist %%[tid:: x]%%")).toEqual({ text: "Ben fragen (Tel. 5)", link: null, rest: " #todoist %%[tid:: x]%%" });
		expect(["📅 2027-01-08", "<!-- id -->", "[due:: 2027-01-08]", "🆔 abc", "⏫", "^id"].map((rest) => taskParts(`- [ ] a ${rest}`))).toEqual(
			["📅 2027-01-08", "<!-- id -->", "[due:: 2027-01-08]", "🆔 abc", "⏫", "^id"].map((rest) => ({ text: "a", link: null, rest: ` ${rest}` })),
		);
		// A number sign that starts no tag belongs to the words.
		expect(taskParts("- [ ] fix #12 today")).toEqual({ text: "fix #12 today", link: null, rest: "" });
	});
});

describe("tickOf and ticked", () => {
	it("read a tick with its done date and put it back, before a block id", () => {
		expect(tickOf(`- [ ] a ${link(1)} ✅ 2027-01-08`)).toBeNull();
		expect(tickOf(`- [-] a ${link(1)} ❌ 2027-01-08`)).toBeNull();
		expect(tickOf(`- [X] a ${link(1)}`)).toBe("");
		expect(tickOf(`- [x] a ${link(1)} ✅ 2027-01-08 ^id`)).toBe(" ✅ 2027-01-08");
		expect(ticked(`- [ ] a ${link(1)} ^id`, " ✅ 2027-01-08")).toBe(`- [x] a ${link(1)} ✅ 2027-01-08 ^id`);
	});
});

describe("alike", () => {
	it("holds for a text that goes on where the other ends, or that differs by at most the share", () => {
		expect(alike("call Ben", "call Ben about the roof of the house", 0.1)).toBe(true);
		expect(alike("call Ben about the roof of the house", "call Ben", 0.1)).toBe(true);
		// Also when the shorter one was read a letter off: seen on 2026-12-29, where the task app then got a new task.
		expect(alike("Angebot einholan bis 8.1.2027", "Angebot einholen bis 8.1.2027 und vergleichen", 1 / 3)).toBe(true);
		expect(alike("call Ben", "call Bender", 0.1)).toBe(false);
		expect(alike("", "call Ben", 0.1)).toBe(false);
		expect(alike("call Ben", "call Jen", 1 / 3)).toBe(true);
		expect(alike("buy wood", "call Jen", 1 / 3)).toBe(false);
	});
});

describe("noteTasks", () => {
	const [a, b, c] = ["order wood", "call Ben", "measure the pit"].map((text) => `- [ ] ${text} ${link(1)}`);

	it("knows a written line again, and gives it the line its page gave", () => {
		const read = noteTasks(block(b.replace("[ ]", "[x]"), "\t- a comment", a), { note: [a, b, c], page: ["page a", "page b", "page c"] });

		expect(read).toEqual({
			tasks: [
				{ line: b.replace("[ ]", "[x]"), below: ["\t- a comment"], page: "page b" },
				{ line: a, below: [], page: "page a" },
			],
			missing: ["page c"],
			added: false,
		});
	});

	it("takes a line reworded beyond likeness for the one missing between its neighbours", () => {
		const other = `- [ ] something else entirely, much longer ${link(1)}`;
		// `d` is deleted, so two written lines are left for the one: its neighbours tell.
		const d = `- [ ] paint the fence ${link(1)}`;
		const read = noteTasks(block(a, other, c), same(a, b, c, d));

		expect(read.added).toBe(false);
		expect(read.tasks.map((task) => task.page)).toEqual([a, b, c]);
		expect(read.missing).toEqual([d]);
	});

	it("gives lines all reworded their places in order", () => {
		const read = noteTasks(block(`- [ ] zzz ${link(1)}`, `- [ ] qqqqqqqqqqqqqqqqqqqqqqqq ${link(1)}`), same(a, b));
		expect(read.tasks.map((task) => task.page)).toEqual([a, b]);
		expect(read.added).toBe(false);
	});

	it("counts a line as added when there is one too many, when it cannot tell, and when it links to another page", () => {
		expect(noteTasks(block(a, b, `- [ ] my own ${link(1)}`), same(a, b)).added).toBe(true);
		expect(noteTasks(block(a, a), same(a)).added).toBe(true);
		expect(noteTasks(block(`- [ ] zzz ${link(1)}`), same(a, b)).added).toBe(true);
		expect(noteTasks(block(a.replace("page=1|Page 1", "page=2|Page 2")), same(a)).added).toBe(true);
		// Nothing recorded for the note: whatever stands there is the user's.
		expect(noteTasks(block(a), same()).added).toBe(true);
		expect(noteTasks("no block here", same(a))).toEqual({ tasks: [], missing: [a], added: false });
	});

	it("prefers the id over the words, and the closest words over the order", () => {
		const id = " %%[tid:: 1]%%";
		// The user swapped the words of two tasks; each keeps its id.
		const swapped = noteTasks(block(`- [ ] call Ben ${link(1)}${id}`, `- [ ] order wood ${link(1)}`), same(`${a}${id}`, b));
		expect(swapped.tasks.map((task) => task.page)).toEqual([`${a}${id}`, b]);

		const close = noteTasks(block(`- [ ] measure the pits ${link(1)}`, `- [ ] call Benno ${link(1)}`), same(a, b, c));
		expect(close.tasks.map((task) => task.page)).toEqual([c, b]);
		expect(close.missing).toEqual([a]);
	});

	// Sync Todoist 1.2.0 writes the due date in a comment of its own, behind the one with the id.
	it("does not take a comment holding a due date for an id: two tasks due the same day have the same one", () => {
		const due = ' <!-- todoist-due:{"date":"2027-01-08","isRecurring":false} -->';
		const [first, second] = [`${a} <!-- todoist-id:6jH2 -->${due}`, `${b} <!-- todoist-id:6jH3 -->${due}`];
		const read = noteTasks(block(second.replace("call Ben", "ask him about the roof")), same(first, second));

		expect(read.tasks.map((task) => task.page)).toEqual([second]);
		expect(read.missing).toEqual([first]);
	});
});

describe("withChanges", () => {
	const page = `- [ ] call Ben ${link(1)} #urgent 📅 2027-01-08`;
	const task = (line: string, was = page) => ({ line, below: [], page: was });

	it("gives a line nobody changed as its page gives it now", () => {
		const now = `- [ ] call Benn ${link(1)} #home`;
		expect(withChanges(task(`${page.replace("[ ]", "[x]")} ✅ 2027-01-07`), now, false)).toBe(now);
	});

	it("moves the plugin's own tags with the page, and leaves the user's and a tag the user took off", () => {
		const line = `- [ ] call Ben ${link(1)} #urgent #mine 📅 2027-01-08`;
		expect(withChanges(task(line), page.replace("#urgent", "#home"), false)).toBe(`- [ ] call Ben ${link(1)} #mine #home 📅 2027-01-08`);
		expect(withChanges(task(line), page.replace("#urgent", "#urgent #mine"), false)).toBe(line);
		expect(withChanges(task(line), page.replace("#urgent", "#urgent #todoist"), false)).toBe(`- [ ] call Ben ${link(1)} #urgent #mine #todoist 📅 2027-01-08`);
		expect(withChanges(task(`- [ ] call Ben ${link(1)} 📅 2027-01-08`), page, false)).toBe(`- [ ] call Ben ${link(1)} 📅 2027-01-08`);
		// `#urgently` is another tag, not `#urgent` and the rest of a word.
		expect(withChanges(task(`- [ ] call Ben ${link(1)} #urgently 📅 2027-01-08`), page.replace(" #urgent", ""), false)).toBe(`- [ ] call Ben ${link(1)} #urgently 📅 2027-01-08`);
	});

	it("takes the page's due date once it changes, also none, and puts a new one before a block id", () => {
		const line = `${page.replace("2027-01-08", "2027-01-12")} ⏫`;
		expect(withChanges(task(line), page, false)).toBe(line);
		expect(withChanges(task(line), page.replace("2027-01-08", "2027-01-15"), false)).toBe(`${page.replace("2027-01-08", "2027-01-15")} ⏫`);
		expect(withChanges(task(line), page.replace(" 📅 2027-01-08", ""), false)).toBe(`- [ ] call Ben ${link(1)} #urgent ⏫`);

		const none = page.replace(" 📅 2027-01-08", "");
		expect(withChanges(task(`${none} ^id`, none), page, false)).toBe(`${page} ^id`);
		expect(["📆 2027-01-09", "🗓️2027-01-09", "🗓 2027-01-09"].map((date) => withChanges(task(`${none} ${date} ^id`, none), none, false))).toEqual(Array(3).fill(`${none} 📅 2027-01-09 ^id`));
	});

	it("keeps the user's words unless the page's changed, and never leaves a task without any", () => {
		const line = page.replace("call Ben", "talk to Ben");
		const read = page.replace("call Ben", "call Been");
		expect(withChanges(task(line), read, false)).toBe(line);
		expect(withChanges(task(line), read, true)).toBe(read);
		expect(withChanges(task(`- [ ]  ${link(1)} #urgent 📅 2027-01-08`), read, false)).toBe(read);
	});
});

describe("relinked and replaceTasks", () => {
	const from = { path: "att/doc.pdf", page: 1, label: 1 };

	it("points a line at its page's new place, keeping its tick, or takes the link of a gone page off", () => {
		const line = `- [x] a ${link(1)} #home ✅ 2027-01-08`;
		expect(relinked(line, from, 1)).toBe(line);
		expect(relinked(line, from, 3)).toBe(`- [x] a ${link(3)} #home ✅ 2027-01-08`);
		expect(relinked(line, from, null)).toBe("- [x] a #home ✅ 2027-01-08");
		// A task app took the link off: it is put back, with the label it had while its page stays.
		expect(relinked("- [ ] a #home", { ...from, label: 7 }, 1)).toBe(`- [ ] a ${link(1, 7)} #home`);
	});

	it("puts the tasks back in their places among the block's other lines", () => {
		expect(replaceTasks(block("stopped", "- [ ] a", "\t- comment", "- [x] b"), ["- [ ] A", "- [x] B"])).toBe(block("stopped", "- [ ] A", "\t- comment", "- [x] B"));
	});
});
