import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeClock } from "../tests/stubs/fake-clock";
import { FakeApp, type FakeEl, type FakeLeaf, takeNotices } from "../tests/stubs/fake-obsidian";
import { registerOcrBackend } from "./ocr-registry";
import { EMPTY_SYNC_INDEX } from "./sync-engine";
import { UnavailableOcrBackend } from "./vision-ocr-backend";

// The What's new and welcome tabs through the shipped plugin: when they open, what they remember, and
// what their buttons do. Which tab is due for which vault is decided in `whats-new.ts` and tested there.

vi.mock("rmapi-js", () => ({ session: () => ({ raw: {} }) }));

registerOcrBackend({
	id: "test-keeps-signs",
	label: "Test — keeps the signs",
	metered: false,
	requiresLicence: false,
	needsBackgroundConsent: false,
	keepsSigns: () => "measured",
	create: () => new UnavailableOcrBackend("test-keeps-signs"),
});

const SEEN = "remarkable-tagged-sync:whats-new-seen";
const NEWS = "tagged-sync-whats-new";
const WELCOME = "tagged-sync-welcome";
const DATA = { ocrBackend: "off", syncIndex: { ...EMPTY_SYNC_INDEX, rows: {} } };

interface Plugin {
	app: FakeApp;
	data: Record<string, unknown>;
	saved: unknown;
	saves: Record<string, unknown>[];
	commands: { id: string; name: string; callback?: () => unknown }[];
	settingTabs: { containerEl: FakeEl }[];
	entitlement(): unknown;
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

/** The *What's new* tab, opened from the palette. */
async function news(saved: Record<string, unknown> = {}, tier = "pro"): Promise<{ made: Plugin; leaf: FakeLeaf }> {
	const app = new FakeApp();
	app.saveLocalStorage(SEEN, "99.0");
	const made = await loaded({ ...DATA, ...saved }, app);
	made.entitlement = () => ({ tier });
	await made.commands.find((command) => command.id === "show-whats-new")!.callback!();
	return { made, leaf: app.workspace.leaves[0] };
}

beforeEach(() => void takeNotices());
afterEach(() => vi.unstubAllGlobals());

describe("when the tabs open by themselves", () => {
	it("opens the news in a tab of its own after an update, once", async () => {
		const app = new FakeApp();
		const made = await loaded(DATA, app);
		expect(open(app)).toEqual([NEWS]);
		expect(app.workspace.leaves[0].newLeaf).toBe("tab");
		expect(app.loadLocalStorage(SEEN)).toBe("1.13");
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
		expect(app.loadLocalStorage(SEEN)).toBe("1.13");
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

	it("names the release, and that Actions is Pro and off", async () => {
		const { leaf } = await news();
		const text = content(leaf).allText();
		expect(leaf.view!.getDisplayText()).toBe("What's new in Tagged Sync");
		expect(text).toContain("What's new in Tagged Sync 1.13");
		expect(text).toContain("Pro");
		expect(text.join(" ")).toContain("It is off until you turn it on.");
	});

	it("marks the handwritten line of the selected task, by click and by key", async () => {
		const { leaf } = await news();
		const band = content(leaf).querySelector(".tagged-sync-release-band")!;
		const tasks = find(content(leaf), (el) => el.attributes.role === "button");
		expect(tasks).toHaveLength(6);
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
		for (const [saved, tier, label, group] of [
			[{ ocrBackend: "test-keeps-signs", actions: true }, "pro", "Open Actions settings", "pro"],
			[{ ocrBackend: "off" }, "pro", "Choose another model", "transcription"],
			[{ ocrBackend: "test-keeps-signs" }, "free", "Open settings", "pro"],
		] as const) {
			const { made, leaf } = await news(saved, tier);
			const target = made.settingTabs[0].containerEl.createDiv({ cls: `tagged-sync-group-${group}` });
			expect(mainButton(leaf).text).toBe(label);
			mainButton(leaf).dispatch("click");
			expect(made.app.setting.opened).toBe(1);
			expect(made.app.setting.openTabs).toEqual(["tagged-sync"]);
			expect(target.scrolledIntoView).toBe(1);
		}
	});

	it("follows what the settings change behind it, and leaves the button alone when nothing did", async () => {
		const { made, leaf } = await news({ ocrBackend: "off" });
		const before = mainButton(leaf);
		await made.saveData(made.data);
		expect(mainButton(leaf)).toBe(before);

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

	it("opens the guide in the browser, and links to all changes", async () => {
		const opened: string[] = [];
		vi.stubGlobal("window", { open: (url: string) => opened.push(url) });
		const { leaf } = await news();
		buttons(leaf).find((el) => el.text === "Read about Actions")!.dispatch("click");
		expect(opened).toEqual([expect.stringMatching(/#actions-tasks-from-your-signs-pro$/)]);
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

		const target = made.settingTabs[0].containerEl.createDiv({ cls: "tagged-sync-group-connection" });
		mainButton(leaf).dispatch("click");
		expect(target.scrolledIntoView).toBe(1);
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
