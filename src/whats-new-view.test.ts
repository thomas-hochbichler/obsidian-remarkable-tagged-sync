import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeClock } from "../tests/stubs/fake-clock";
import { FakeApp, type FakeEl, type FakeLeaf, takeNotices } from "../tests/stubs/fake-obsidian";
import type { Entitlement } from "./licence-state";
import type { SignKeeping } from "./ocr-backend";
import { registerOcrBackend } from "./ocr-registry";
import { EMPTY_SYNC_INDEX } from "./sync-engine";
import { UnavailableOcrBackend } from "./vision-ocr-backend";
import { WHATS_NEW_RELEASE } from "./whats-new";

// The What's new and welcome tabs through the shipped plugin: when they open, what they remember, and
// what their buttons do. Which tab is due for which vault is decided in `whats-new.ts` and tested there.

vi.mock("rmapi-js", () => ({ session: () => ({ raw: {} }) }));

/** What the test backend says; the managed model says "none" until its download is done. */
let signKeeping: SignKeeping = "measured";
registerOcrBackend({
	id: "test-keeps-signs",
	label: "Test — keeps the signs",
	metered: false,
	requiresLicence: false,
	needsBackgroundConsent: false,
	keepsSigns: () => signKeeping,
	create: () => new UnavailableOcrBackend("test-keeps-signs"),
});

const SEEN = "remarkable-tagged-sync:whats-new-seen";
const NEWS = "tagged-sync-whats-new";
const WELCOME = "tagged-sync-welcome";
const DATA = { ocrBackend: "off", syncIndex: { ...EMPTY_SYNC_INDEX, rows: {} } };
const PRO: Entitlement = { tier: "pro", since: "2026-12-01T00:00:00.000Z", stale: false };
const FREE: Entitlement = { tier: "free", reason: "never-bought" };

interface Plugin {
	app: FakeApp;
	data: Record<string, unknown>;
	saved: unknown;
	saves: Record<string, unknown>[];
	commands: { id: string; name: string; callback?: () => unknown }[];
	settingTabs: { containerEl: FakeEl }[];
	entitlement(): Entitlement;
	offerActionsReRead(): void;
	saveData(data: unknown): Promise<void>;
	onload(): Promise<void>;
	onunload(): void;
	onUserEnable(): void;
}

async function plugin(app: FakeApp, saved: unknown): Promise<Plugin> {
	const { default: TaggedSyncPlugin } = await import("./entry");
	const made = new (TaggedSyncPlugin as unknown as new (a: unknown, m: unknown) => Plugin)(app, { id: "tagged-sync", name: "Tagged Sync", version: "0.0.0" });
	made.saved = saved;
	(made as unknown as { scheduler: FakeClock }).scheduler = new FakeClock();
	return made;
}

/** A plugin loaded into a workspace that is ready, as an update or a click on *Enable* finds it. */
async function loaded(saved: unknown, app = new FakeApp()): Promise<Plugin> {
	const made = await plugin(app, saved);
	app.workspace.layoutReady = true;
	await made.onload();
	await settle();
	return made;
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const open = (app: FakeApp): string[] => app.workspace.leaves.map((leaf) => leaf.view?.getViewType() ?? "");
const content = (leaf: FakeLeaf): FakeEl => leaf.view!.contentEl;

function find(el: FakeEl, matches: (el: FakeEl) => boolean): FakeEl[] {
	return el.children.flatMap((child) => [...(matches(child) ? [child] : []), ...find(child, matches)]);
}
const buttons = (leaf: FakeLeaf): FakeEl[] => find(content(leaf), (el) => el.tag === "button");
const mainButton = (leaf: FakeLeaf): FakeEl => buttons(leaf).find((el) => el.classes.has("mod-cta"))!;
/** The one before *Read about templates*, whatever it says. */
const backgroundButton = (leaf: FakeLeaf): FakeEl => buttons(leaf)[buttons(leaf).findIndex((el) => el.text === "Read about templates") - 1];

/** Whether the settings scroll to `group` once `press` was done -- and not before their window has a size. */
function scrollsTo(made: Plugin, group: string, press: () => void): boolean {
	const settings = made.settingTabs[0].containerEl;
	const target = settings.createDiv({ cls: `tagged-sync-group-${group}` });
	press();
	expect(target.scrolledIntoView).toBe(0);
	for (const frame of settings.win.frames) frame();
	return target.scrolledIntoView === 1;
}

/** The *What's new* tab, opened from the palette. */
async function news(saved: Record<string, unknown> = {}, entitlement = PRO): Promise<{ made: Plugin; leaf: FakeLeaf }> {
	const app = new FakeApp();
	app.saveLocalStorage(SEEN, "99.0");
	const made = await loaded({ ...DATA, ...saved }, app);
	made.entitlement = () => entitlement;
	await made.commands.find((command) => command.id === "show-whats-new")!.callback!();
	return { made, leaf: app.workspace.leaves[0] };
}

beforeEach(() => {
	takeNotices();
	signKeeping = "measured";
});
afterEach(() => vi.unstubAllGlobals());

describe("when the tabs open by themselves", () => {
	it("opens the news in a tab of its own after an update, once", async () => {
		const app = new FakeApp();
		const made = await loaded(DATA, app);
		expect(open(app)).toEqual([NEWS]);
		expect(app.workspace.leaves[0].newLeaf).toBe("tab");
		expect(app.loadLocalStorage(SEEN)).toBe(WHATS_NEW_RELEASE);
		// The store calls this right after an update.
		made.onUserEnable();
		await settle();
		expect(open(app)).toEqual([NEWS]);

		app.workspace.leaves.length = 0;
		await loaded(DATA, app);
		expect(open(app)).toEqual([]);
	});

	it("waits for the workspace at Obsidian's own start", async () => {
		const app = new FakeApp();
		await (await plugin(app, DATA)).onload();
		expect(open(app)).toEqual([]);
		app.workspace.markLayoutReady();
		await settle();
		expect(open(app)).toEqual([NEWS]);
	});

	it("welcomes a new install when the user switches it on, and not again", async () => {
		const app = new FakeApp();
		const made = await loaded(null, app);
		// Not at the start: this could be a vault whose data.json is still on its way.
		expect(open(app)).toEqual([]);
		expect(app.loadLocalStorage(SEEN)).toBeNull();

		made.onUserEnable();
		await settle();
		expect(open(app)).toEqual([WELCOME]);

		app.workspace.leaves.length = 0;
		(await loaded(null, app)).onUserEnable();
		await settle();
		expect(open(app)).toEqual([]);
	});

	it("opens nothing with the setting off, and does not catch up when it is switched on", async () => {
		const app = new FakeApp();
		await loaded({ ...DATA, showWhatsNew: false }, app);
		expect(open(app)).toEqual([]);
		await loaded({ ...DATA, showWhatsNew: true }, app);
		expect(open(app)).toEqual([]);
	});

	it("opens nothing once the plugin is unloaded", async () => {
		const app = new FakeApp();
		const made = await plugin(app, DATA);
		await made.onload();
		made.onunload();
		app.workspace.markLayoutReady();
		await settle();
		expect(open(app)).toEqual([]);
		expect(app.loadLocalStorage(SEEN)).toBeNull();
	});

	it("logs a tab that cannot be opened, and does not try again at every start", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		const app = new FakeApp();
		const made = await plugin(app, DATA);
		await made.onload();
		app.viewCreators.clear();
		app.workspace.markLayoutReady();
		await settle();
		expect(logged).toHaveBeenCalledWith(expect.stringContaining("whats-new"), expect.any(Error));
		expect(app.loadLocalStorage(SEEN)).toBe(WHATS_NEW_RELEASE);
		logged.mockRestore();
	});
});

describe("the What's new tab", () => {
	it("comes to the front instead of opening twice", async () => {
		const { made, leaf } = await news();
		await made.commands.find((command) => command.id === "show-whats-new")!.callback!();
		expect(made.app.workspace.leaves).toEqual([leaf]);
		expect(made.app.workspace.revealed).toEqual([leaf]);
	});

	it("names the release, and that Notebook background and Actions are Pro and off", async () => {
		const { leaf } = await news();
		const text = content(leaf).allText();
		expect(leaf.view!.getDisplayText()).toBe("What's new in Tagged Sync");
		expect(text).toContain(`What's new in Tagged Sync ${WHATS_NEW_RELEASE}`);
		for (const tag of ["h1", "h2"]) {
			expect(find(content(leaf), (el) => el.tag === tag && el.allText().includes("Pro"))).toHaveLength(1);
		}
		expect(text.join(" ")).toContain("It is off until you turn it on.");
		expect(text.join(" ")).toContain("This is off too until you turn it on.");
	});

	it("says what goes to Todoist, and that Todoist has no part in it", async () => {
		const { leaf } = await news();
		const text = content(leaf).allText().join(" ");
		expect(text).toContain("the names of your vault, folders and notes go to Todoist's servers in the U.S.");
		// Todoist's condition for a paid plugin (docs/specs/todoist-connection.md).
		expect(text).toContain("Not created by, affiliated with, or supported by Todoist.");
	});

	it("turns Notebook background on with the sync that draws it, and then leads to its settings", async () => {
		const { made, leaf } = await news();
		const synced: unknown[] = [];
		(made as unknown as { syncNow(): void }).syncNow = () => void synced.push(made.saves.at(-1)!.notebookBackground);
		expect(backgroundButton(leaf).text).toBe("Turn on Notebook background");

		backgroundButton(leaf).dispatch("click");
		await settle();
		expect(synced).toEqual([true]);
		expect(backgroundButton(leaf).text).toBe("Open background settings");
		expect(scrollsTo(made, "vault", () => backgroundButton(leaf).dispatch("click"))).toBe(true);
	});

	it("leads a vault without Pro from Notebook background to Pro, and turns nothing on", async () => {
		const { made, leaf } = await news({}, FREE);
		expect(backgroundButton(leaf).text).toBe("Open settings");
		expect(scrollsTo(made, "pro", () => backgroundButton(leaf).dispatch("click"))).toBe(true);
		expect(made.data.notebookBackground).toBe(false);
	});

	it("marks the handwritten line of the selected task, by click and by key", async () => {
		const { leaf } = await news();
		const band = content(leaf).querySelector(".tagged-sync-release-band")!;
		const tasks = find(content(leaf), (el) => el.attributes.role === "button");
		expect(tasks).toHaveLength(6);
		// Each shows the link to its page, as in a note.
		for (const task of tasks) expect(task.allText()).toContain("Page 1");
		expect(band.attributes["data-line"]).toBe("0");

		tasks[2].dispatch("click");
		expect(band.attributes["data-line"]).toBe("2");
		expect(tasks.map((task) => task.attributes["aria-pressed"])).toEqual(["false", "false", "true", "false", "false", "false"]);

		// Space would otherwise scroll the page.
		expect(tasks[4].dispatch("keydown", { key: " " }).defaultPrevented).toBe(true);
		expect(band.attributes["data-line"]).toBe("4");
		tasks[5].dispatch("keydown", { key: "Enter" });
		expect(band.attributes["data-line"]).toBe("5");
		expect(tasks[0].dispatch("keydown", { key: "Tab" }).defaultPrevented).toBe(false);
		expect(band.attributes["data-line"]).toBe("5");
	});

	it("turns Actions on, asks about the pages already synced, and then leads to its settings", async () => {
		const { made, leaf } = await news({ ocrBackend: "test-keeps-signs" });
		const asked = vi.fn();
		made.offerActionsReRead = asked;
		expect(mainButton(leaf).text).toBe("Turn on Actions");

		mainButton(leaf).dispatch("click");
		await settle();
		expect(made.saves.at(-1)!.actions).toBe(true);
		expect(asked).toHaveBeenCalledOnce();
		expect(mainButton(leaf).text).toBe("Open Actions settings");
	});

	it("opens the settings at the group that is the next step", async () => {
		for (const [saved, entitlement, label, group] of [
			[{ ocrBackend: "test-keeps-signs", actions: true }, PRO, "Open Actions settings", "pro"],
			[{ ocrBackend: "off" }, PRO, "Choose another model", "transcription"],
			[{ ocrBackend: "test-keeps-signs" }, FREE, "Open settings", "pro"],
		] as const) {
			const { made, leaf } = await news(saved, entitlement);
			expect(mainButton(leaf).text).toBe(label);
			expect(scrollsTo(made, group, () => mainButton(leaf).dispatch("click"))).toBe(true);
			expect(made.app.setting.opened).toBe(1);
			expect(made.app.setting.openTabs).toEqual(["tagged-sync"]);
		}
	});

	it("asks again when the user comes back to it, as a finished download saves nothing", async () => {
		signKeeping = "none";
		const { made, leaf } = await news({ ocrBackend: "test-keeps-signs" });
		const page = content(leaf).querySelector(".tagged-sync-release-page")!;
		expect(mainButton(leaf).text).toBe("Choose another model");

		signKeeping = "measured";
		page.dispatch("pointerenter");
		expect(mainButton(leaf).text).toBe("Turn on Actions");

		// A trial that ended meanwhile, likewise.
		made.entitlement = () => ({ tier: "free", reason: "trial-ended" });
		page.dispatch("pointerenter");
		expect(mainButton(leaf).text).toBe("Open settings");
		expect(backgroundButton(leaf).text).toBe("Open settings");
	});

	it("follows what the settings change behind it, and leaves the button alone when nothing did", async () => {
		const { made, leaf } = await news({ ocrBackend: "off" });
		const before = [mainButton(leaf), backgroundButton(leaf)];
		await made.saveData(made.data);
		expect(mainButton(leaf)).toBe(before[0]);
		expect(backgroundButton(leaf)).toBe(before[1]);

		made.data.ocrBackend = "test-keeps-signs";
		made.data.showWhatsNew = false;
		await made.saveData(made.data);
		expect(mainButton(leaf).text).toBe("Turn on Actions");
		expect(content(leaf).allText().join(" ")).toContain("the model Actions was measured with");
		expect(find(content(leaf), (el) => el.attributes.type === "checkbox")[0].checked).toBe(false);
	});

	it("is not touched by a save before it is drawn", async () => {
		const { made } = await news();
		const leaf = made.app.workspace.getLeaf("tab");
		leaf.view = made.app.viewCreators.get(NEWS)!(leaf);
		// Obsidian's stand-in for a background tab nobody has looked at since the start: the type, not the view.
		made.app.workspace.getLeaf("tab").view = { getViewType: () => NEWS } as FakeLeaf["view"];
		await made.saveData(made.data);
		expect(content(leaf).children).toEqual([]);
	});

	it("carries its own off switch", async () => {
		const { made, leaf } = await news();
		const keep = find(content(leaf), (el) => el.attributes.type === "checkbox")[0];
		expect(keep.checked).toBe(true);
		keep.checked = false;
		keep.dispatch("change");
		expect(made.saves.at(-1)!.showWhatsNew).toBe(false);
	});

	it("opens the guides in the browser, and links to all changes", async () => {
		const opened: string[] = [];
		vi.stubGlobal("window", { open: (url: string) => opened.push(url) });
		const { leaf } = await news();
		for (const text of ["Read about templates", "Read about Actions", "Read about Todoist"]) buttons(leaf).find((el) => el.text === text)!.dispatch("click");
		expect(opened).toEqual([expect.stringMatching(/#notebook-background-pro$/), expect.stringMatching(/#actions-tasks-from-your-signs-pro$/), expect.stringMatching(/#todoist$/)]);
		expect(find(content(leaf), (el) => el.tag === "a").map((el) => el.attributes.href)).toEqual([expect.stringMatching(/CHANGELOG\.md$/)]);
	});
});

describe("the welcome tab", () => {
	it("shows the first steps without a word about Pro, and leads to the connection and the guide", async () => {
		const opened: string[] = [];
		vi.stubGlobal("window", { open: (url: string) => opened.push(url) });
		const made = await loaded(null);
		made.onUserEnable();
		await settle();
		const leaf = made.app.workspace.leaves[0];
		expect(leaf.view!.getDisplayText()).toBe("Welcome to Tagged Sync");
		expect(find(content(leaf), (el) => el.tag === "strong").map((el) => el.text)).toEqual([
			"Connect your reMarkable",
			"Tag a notebook on the tablet",
			"Choose a folder for the tag, then sync",
		]);
		expect(content(leaf).allText().join(" ")).not.toMatch(/\bPro\b/);

		expect(scrollsTo(made, "connection", () => mainButton(leaf).dispatch("click"))).toBe(true);
		buttons(leaf).find((el) => el.text === "Read the guide")!.dispatch("click");
		expect(opened).toEqual([expect.stringMatching(/#install-and-set-up$/)]);
	});

	it("promises a transcript only where something transcribes", async () => {
		const said = async (ocrBackend: string): Promise<string> => {
			const made = await loaded({ ...DATA, ocrBackend, showWhatsNew: false });
			const leaf = made.app.workspace.getLeaf("tab");
			await leaf.setViewState({ type: WELCOME });
			return content(leaf).allText().join(" ");
		};
		expect(await said("test-keeps-signs")).toContain("with its handwriting transcribed");
		// The default off macOS, where nothing transcribes until it is set up.
		expect(await said("off")).toContain("choose a model under Transcription");
		expect(await said("off")).not.toContain("transcribed");
	});
});
