import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeClock } from "../tests/stubs/fake-clock";
import { type ButtonComponent, type Command, FakeApp, Platform, type Modal, modalLog, type Setting, takeModals, takeNotices, takeSettings, TFile } from "../tests/stubs/fake-obsidian";
import { NO_LICENCE } from "./licence-state";
import { registerOcrBackend } from "./ocr-registry";
import { UnavailableOcrBackend } from "./vision-ocr-backend";
import { ALREADY_RUNNING_NOTICE, NOT_CONNECTED_NOTICE, NOTHING_SYNCED_NOTICE } from "./sync-guards";

// Gap G29 -- the re-transcribe command surface and the confirmation in front of it.
//
// The engine half is covered: `reTranscribeAll` has six tests including checkpointing and stop. What
// had nothing was everything the user meets before it runs -- whether the command is offered at all,
// what the dialog says, and what happens to each of the three ways of saying no. That matters here
// more than for most dialogs: on a metered backend this command re-sends every page to a paid API,
// so a confirmation that resolves the wrong way spends the user's money on a click they did not make.
//
// This is the characterisation, written against the unmodified `main.ts` and kept afterwards.

vi.mock("rmapi-js", () => ({
	session: () => ({ raw: {} }),
	auth: async () => "session-token",
	register: async () => "device-token",
}));

const machine = vi.hoisted(() => ({ visionAvailable: false }));
vi.mock("./vision-ocr-runtime", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./vision-ocr-runtime")>();
	// Both, and not only the boolean: `visionPlatformSupported()` is defined as
	// `visionUnavailableReason() === null`, so mocking one and leaving the other real lets them
	// disagree -- and the one left real reads `os.platform()`, which is the machine the test happens
	// to run on. That is how a test passes on a Mac and fails on CI, or worse, passes on both for
	// opposite reasons.
	return {
		...actual,
		visionPlatformSupported: () => machine.visionAvailable,
		visionUnavailableReason: () => (machine.visionAvailable ? null : "macos-only"),
	};
});

/** The one-note engine, stubbed at the same seam: what it was handed, and what it answers. */
const noteEngine = vi.hoisted(() => ({
	calls: 0,
	row: null as unknown,
	/** What the engine was handed. */
	deps: null as unknown,
	/** What the engine hands `confirm`. The dialog `main.ts` assembles is made of exactly these two. */
	question: { pageCount: 12, handEdited: false } as { pageCount: number; handEdited: boolean; rewritesActions?: boolean },
	outcome: "written",
	/** The answer the dialog gave, or null where `main.ts` never opened one. */
	answer: null as boolean | null,
	/** The index the engine hands back, where a test needs to tell it from the one it was given. */
	returned: null as unknown,
	unreadPages: 0,
	/** A device that stops answering mid-run. The engine lets that reach the caller (spec §13). */
	fails: null as unknown,
}));

const engine = vi.hoisted(() => ({
	updated: 0,
	unreadPages: 0,
	stopped: false,
	calls: 0,
	/** What the engine was handed. */
	deps: null as unknown,
	/** Held open so a test can click the status bar while a run really is in flight. */
	release: null as (() => void) | null,
	digestRowKeys: [] as string[],
	syncs: 0,
	/** What the sync was handed. */
	syncDeps: null as unknown,
}));
vi.mock("./sync-engine", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./sync-engine")>();
	return {
		...actual,
		runSync: async (deps: unknown, index: unknown) => {
			engine.syncs++;
			engine.syncDeps = deps;
			if (engine.release === null) await new Promise<void>((resolve) => (engine.release = resolve));
			return {
				index,
				stopped: false,
				notesWritten: 0,
				unavailableOcrUnits: 0,
				failedOcrUnits: 0,
				editedNotesSkipped: 0,
				documentsSkipped: 0,
				shrunkNotes: 0,
				relaidDocuments: 0,
				skipErrors: [],
			};
		},
		reTranscribeAll: async (deps: unknown, index: unknown) => {
			engine.calls++;
			engine.deps = deps;
			return { updated: engine.updated, unreadPages: engine.unreadPages, index, stopped: engine.stopped, digestRowKeys: engine.digestRowKeys };
		},
		reTranscribeNote: async (
			deps: {
				confirm?: (question: { pageCount: number; handEdited: boolean }) => Promise<boolean>;
				onProgress?: (progress: unknown) => void;
				shouldStop?: () => boolean;
			},
			row: unknown,
			index: unknown,
		) => {
			noteEngine.calls++;
			noteEngine.row = row;
			noteEngine.deps = deps;
			if (noteEngine.fails !== null) throw noteEngine.fails;
			// The real engine polls the stop and reports progress; a stub that never did would leave
			// both wirings unexercised, which is exactly where a status bar quietly stops updating.
			deps.shouldStop?.();
			deps.onProgress?.({ phase: "working", done: 1, total: 1, document: "Notebook", tag: "sync", step: "transcribing", unitDone: 1, unitTotal: 1 });
			// The engine asks; `main.ts` decides whether there is anything worth asking about and words
			// it. Answering here is how a test sees which of the two it did.
			// A digest bails before the question, as the real engine does.
			noteEngine.answer = deps.confirm === undefined || noteEngine.outcome.startsWith("pdf-digest") ? null : await deps.confirm(noteEngine.question);
			return { outcome: noteEngine.answer === false ? "cancelled" : noteEngine.outcome, index: noteEngine.returned ?? index, unreadPages: noteEngine.unreadPages };
		},
	};
});

/** Starts a sync and leaves it in flight; the returned function lets it finish. */
async function syncInFlight(plugin: Plugin): Promise<() => Promise<void>> {
	engine.release = null;
	const running = plugin.syncNow();
	await settle();
	return async () => {
		engine.release?.();
		await running;
		takeNotices();
	};
}

vi.stubGlobal("createFragment", () => ({ appendText: () => undefined, createEl: () => ({}) }));
vi.stubGlobal("window", { open: () => undefined });

// A backend that produces text, costs nothing, and has no sentence of its own to add.
registerOcrBackend({
	id: "test-free",
	label: "Test free",
	metered: false,
	requiresLicence: false,
	needsBackgroundConsent: false,
	keepsSigns: () => "unmeasured",
	create: () => ({ id: "test-free", metered: false, keepsSigns: "unmeasured", fingerprint: "test", recognize: async () => ({ status: "skipped", pages: [], text: "", confidence: null }) }) as never,
});
// One that is registered but not configured enough to run: `create` returns null, which is what
// makes `resolveOcrBackend` fall back -- and say so, unless it was asked silently.
registerOcrBackend({
	id: "test-unconfigured",
	label: "Test unconfigured",
	metered: false,
	requiresLicence: false,
	needsBackgroundConsent: false,
	keepsSigns: () => "unmeasured",
	create: () => null,
});
// One only a licence unlocks, so a run over it re-reads the licence before it starts.
registerOcrBackend({
	id: "test-licenced",
	label: "Test licenced",
	metered: true,
	requiresLicence: true,
	needsBackgroundConsent: false,
	keepsSigns: () => "unmeasured",
	create: () => ({ id: "test-licenced", metered: true, keepsSigns: "unmeasured", fingerprint: "test", recognize: async () => ({ status: "skipped", pages: [], text: "", confidence: null }) }) as never,
});
// One that spends money per page, and says how long it takes.
registerOcrBackend({
	id: "test-paid",
	label: "Test paid",
	metered: true,
	requiresLicence: false,
	needsBackgroundConsent: true,
	keepsSigns: () => "unmeasured",
	create: () => ({ id: "test-paid", metered: true, keepsSigns: "unmeasured", fingerprint: "test", recognize: async () => ({ status: "skipped", pages: [], text: "", confidence: null }) }) as never,
	reTranscribeCaveat: (_settings, unitCount) => ` and takes about ${unitCount} minutes`,
});

interface Plugin {
	app: FakeApp;
	data: Record<string, unknown>;
	commands: Command[];
	statusBarItems: { dispatch(type: string, event?: unknown): void }[];
	syncNow(): Promise<void>;
	isSyncing(): boolean;
	refreshLicence(silent?: boolean): Promise<unknown>;
}

const activeRows = (count: number) =>
	Object.fromEntries(
		Array.from({ length: count }, (_, i) => [`doc-${i}`, { notePath: `n${i}.md`, status: "active", blockHash: "h" }]),
	);

async function pluginWith(saved: Record<string, unknown> = {}): Promise<Plugin> {
	const { default: TaggedSyncPlugin } = await import("./entry");
	const plugin = new (TaggedSyncPlugin as unknown as new (a: unknown, m: unknown) => Plugin & { saved: unknown })(
		new FakeApp(),
		{ id: "tagged-sync", name: "Tagged Sync", version: "0.0.0" },
	);
	plugin.saved = {
		deviceToken: "device-token",
		ocrBackend: "test-free",
		licence: { ...NO_LICENCE },
		syncIndex: { rows: activeRows(3) },
		...saved,
	};
	(plugin as unknown as { scheduler: FakeClock }).scheduler = new FakeClock();
	await (plugin as unknown as { onload(): Promise<void> }).onload();
	plugin.refreshLicence = async () => ({ tier: "free" });
	takeNotices();
	takeModals();
	takeSettings();
	return plugin;
}

function command(plugin: Plugin, id: string): Command {
	const found = plugin.commands.find((entry) => entry.id === `${id}`);
	if (!found) throw new Error(`no command ${id}`);
	return found;
}

/** Whether the palette would show it. `checkCallback(true)` is the question Obsidian asks. */
const offered = (plugin: Plugin, id: string): boolean => command(plugin, id).checkCallback?.(true) === true;

/** The dialog on screen: its title, the paragraph, and the two buttons. */
function dialog(): { modal: Modal; title: string; body: string; cancel: ButtonComponent; confirm: ButtonComponent } {
	const modals = takeModals();
	expect(modals).toHaveLength(1);
	const modal = modals[0];
	const setting = takeSettings().at(-1) as Setting;
	return {
		modal,
		title: modal.titleEl.text,
		body: modal.contentEl.allText().join(" "),
		cancel: setting.buttons[0],
		confirm: setting.buttons[1],
	};
}

/** Opens a note: creates the file and puts it on screen, which is what `getActiveFile()` answers. */
async function openNote(plugin: Plugin, path: string): Promise<TFile> {
	const file = (await plugin.app.vault.create(path, "")) as TFile;
	plugin.app.workspace.activeFile = file;
	return file;
}

/** Running the one-note command, the way the other tests run the whole-vault one. */
const reTranscribeNote = (plugin: Plugin, file: TFile): Promise<void> =>
	(plugin as unknown as { reTranscribeNote(file: TFile): Promise<void> }).reTranscribeNote(file);

/** Lets an `onClick` promise chain finish -- the fake's `click()` cannot await it. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
	machine.visionAvailable = false;
	engine.updated = 0;
	engine.unreadPages = 0;
	engine.stopped = false;
	engine.calls = 0;
	engine.deps = null;
	engine.release = null;
	engine.digestRowKeys = [];
	engine.syncs = 0;
	noteEngine.calls = 0;
	noteEngine.row = null;
	noteEngine.deps = null;
	noteEngine.question = { pageCount: 12, handEdited: false };
	noteEngine.outcome = "written";
	noteEngine.answer = null;
	noteEngine.returned = null;
	noteEngine.unreadPages = 0;
	noteEngine.fails = null;
	Platform.isDesktop = false;
	modalLog.length = 0;
	takeNotices();
	takeSettings();
});

describe("whether the re-transcribe command is offered at all", () => {
	it("is hidden with transcription switched off", async () => {
		// Pointless rather than broken: the command would fetch every notebook again and write the
		// same notes back with no transcript. Hidden from the palette instead of failing at run time.
		const plugin = await pluginWith({ ocrBackend: "off" });

		expect(offered(plugin, "re-transcribe-all")).toBe(false);
	});

	// Ticket 19, fixed. This was the shipped hole: the command was offered here, and running it
	// re-fetched every notebook and deleted every transcript in the vault -- `updateTranscript`
	// removes the whole section for a blank result, which `note-builder.test.ts` asserts on purpose.
	//
	// The adapter cannot answer this question and the assertions below say why: Apple Vision builds a
	// real `VisionOcrBackend` on every desktop and only reports the gap from inside `recognize()`, one
	// page at a time. So the entry is asked as well, through the `unavailableLabel()` the settings
	// dropdown already uses.
	//
	// Reachable, and not exotically: `data.json` is a synced file (see `settings-store.ts`), so a Mac
	// and a Windows machine on one vault share the selected backend.
	it("is hidden for Apple Vision on a Windows or Linux desktop, where it would produce nothing", async () => {
		Platform.isDesktop = true;
		machine.visionAvailable = false;
		const plugin = await pluginWith({ ocrBackend: "vision" });
		const backend = (plugin as unknown as { resolveOcrBackend(silent: boolean): { id: string } }).resolveOcrBackend(true);

		// The two facts that make the adapter useless as the sole witness.
		expect(backend.id).toBe("vision");
		expect(backend).not.toBeInstanceOf(UnavailableOcrBackend);

		expect(offered(plugin, "re-transcribe-all")).toBe(false);
	});

	it("is offered for Apple Vision on a Mac that can run it", async () => {
		// The other side of the same check, so the fix cannot be "hide it always".
		Platform.isDesktop = true;
		machine.visionAvailable = true;
		const plugin = await pluginWith({ ocrBackend: "vision" });

		expect(offered(plugin, "re-transcribe-all")).toBe(true);
	});

	it("is hidden for a backend this build does not have at all", async () => {
		// The other half of the same check, and the one that works: an id from another build resolves
		// to an `UnavailableOcrBackend`, which is what the check actually looks for.
		const plugin = await pluginWith({ ocrBackend: "test-free" });
		plugin.data.ocrBackend = "tesseract";

		expect(offered(plugin, "re-transcribe-all")).toBe(false);
	});

	it("is offered as soon as a backend that produces text is selected", async () => {
		const plugin = await pluginWith({ ocrBackend: "test-free" });

		expect(offered(plugin, "re-transcribe-all")).toBe(true);
	});

	it("asks the backend without letting it speak, so the palette cannot raise a notice", async () => {
		// The check runs every time the palette is opened, so it has to use the *silent* resolver. A
		// backend that falls back -- an unconfigured one, or a licence that lapsed -- announces the
		// fallback, and without the silent form that notice would fire for typing a letter into the
		// command palette. The backend here is one whose `create` returns null, because a backend that
		// resolves cleanly cannot tell the two forms apart, and the fallback only has something to say
		// where there is a free local backend to fall back *to*.
		Platform.isDesktop = true;
		machine.visionAvailable = true;
		const plugin = await pluginWith({ ocrBackend: "test-unconfigured" });
		offered(plugin, "re-transcribe-all");

		expect(takeNotices()).toEqual([]);
	});
});

describe("whether the stop command is offered", () => {
	it("is hidden while nothing is running, and there is nothing to confirm about it", async () => {
		// No confirmation on this one, unlike the status-bar click: a command the user went looking for
		// and named "Stop sync" *is* the intent, while a click on a status bar could be a slip.
		const plugin = await pluginWith();

		expect(offered(plugin, "stop-sync")).toBe(false);
	});
});

describe("the guards in front of the confirmation", () => {
	it("names the missing connection rather than a run the user cannot see", async () => {
		const plugin = await pluginWith({ deviceToken: null });
		await (plugin as unknown as { reTranscribeAll(): Promise<void> }).reTranscribeAll();

		expect(takeNotices()).toEqual([NOT_CONNECTED_NOTICE]);
		expect(takeModals()).toEqual([]);
	});

	it("refuses while a sync holds the index, without opening a dialog first", async () => {
		// The dialog is spared rather than shown and then refused: being asked to confirm something
		// that was never going to run is worse than being told why.
		const plugin = await pluginWith();
		const finish = await syncInFlight(plugin);
		await (plugin as unknown as { reTranscribeAll(): Promise<void> }).reTranscribeAll();

		expect(takeNotices()).toContain(ALREADY_RUNNING_NOTICE);
		expect(takeModals()).toEqual([]);
		await finish();
	});

	it("says there is nothing to re-transcribe instead of confirming a run over nothing", async () => {
		const plugin = await pluginWith({ syncIndex: { rows: {} } });
		await (plugin as unknown as { reTranscribeAll(): Promise<void> }).reTranscribeAll();

		expect(takeNotices()).toEqual([NOTHING_SYNCED_NOTICE]);
		expect(takeModals()).toEqual([]);
	});

	it("counts only the notes that are still in the vault", async () => {
		// An orphaned row names a note the user deleted. Re-transcribing one would write the deleted
		// note straight back.
		const plugin = await pluginWith({
			syncIndex: { rows: { a: { notePath: "a.md", status: "active" }, b: { notePath: "b.md", status: "orphaned" } } },
		});
		void (plugin as unknown as { reTranscribeAll(): Promise<void> }).reTranscribeAll();
		await settle();

		expect(dialog().body).toContain("Re-transcribe 1 synced note(s)");
	});
});

describe("what the confirmation says", () => {
	it("names the count, the backend and what the run costs in time and data", async () => {
		const plugin = await pluginWith({ ocrBackend: "test-free" });
		void (plugin as unknown as { reTranscribeAll(): Promise<void> }).reTranscribeAll();
		await settle();
		const asked = dialog();

		expect(asked.title).toBe("Re-transcribe synced notes");
		expect(asked.body).toContain("Re-transcribe 3 synced note(s)");
		expect(asked.body).toContain('"test-free" backend');
		expect(asked.body).toContain("This re-fetches each notebook from reMarkable");
		expect(asked.confirm.text).toBe("Re-transcribe");
		expect(asked.cancel.text).toBe("Cancel");
	});

	it("says nothing about money where no money is spent", async () => {
		const plugin = await pluginWith({ ocrBackend: "test-free" });
		void (plugin as unknown as { reTranscribeAll(): Promise<void> }).reTranscribeAll();
		await settle();

		expect(dialog().body).not.toContain("API quota");
	});

	it("names the API quota and the backend's own estimate where both apply", async () => {
		// The estimate is a total, not a rate: "about 3 minutes" decides the answer where "about a
		// minute a note" only hands the user a multiplication.
		const plugin = await pluginWith({ ocrBackend: "test-paid" });
		void (plugin as unknown as { reTranscribeAll(): Promise<void> }).reTranscribeAll();
		await settle();
		const body = dialog().body;

		expect(body).toContain("re-sends every page to your OCR provider, using your API quota");
		expect(body).toContain("takes about 3 minutes");
	});
});

describe("the three ways of saying no", () => {
	it("runs nothing when Cancel is pressed", async () => {
		const plugin = await pluginWith();
		const done = (plugin as unknown as { reTranscribeAll(): Promise<void> }).reTranscribeAll();
		await settle();

		dialog().cancel.click();
		await done;

		expect(engine.calls).toBe(0);
		expect(takeNotices()).toEqual([]);
	});

	it("runs nothing when the dialog is dismissed without an answer", async () => {
		// Escape and a click outside are the same path as Cancel: all three end in `onClose` with the
		// confirm flag still false, and the modal exposes nothing that tells them apart. That is the
		// characterisation -- one behaviour, three doors -- and it is why the flag defaults to false
		// rather than being set by whichever handler ran.
		const plugin = await pluginWith();
		const done = (plugin as unknown as { reTranscribeAll(): Promise<void> }).reTranscribeAll();
		await settle();

		dialog().modal.close();
		await done;

		expect(engine.calls).toBe(0);
	});

	it("runs, and says how many it refreshed, when the answer is yes", async () => {
		engine.updated = 3;
		const plugin = await pluginWith();
		const done = (plugin as unknown as { reTranscribeAll(): Promise<void> }).reTranscribeAll();
		await settle();

		dialog().confirm.click();
		await done;

		expect(engine.calls).toBe(1);
		expect(takeNotices()).toEqual(["Re-transcribed 3 note(s)."]);
	});

	it("says how many pages it could not read, which kept what they had before", async () => {
		engine.updated = 3;
		engine.unreadPages = 1;
		const plugin = await pluginWith();
		const done = (plugin as unknown as { reTranscribeAll(): Promise<void> }).reTranscribeAll();
		await settle();

		dialog().confirm.click();
		await done;

		expect(engine.calls).toBe(1);
		expect(takeNotices()).toEqual(['Re-transcribed 3 note(s). 1 page could not be read and keeps what it had before. "Copy diagnostics" shows why.']);
	});

	it("says a stopped run kept what it did, rather than reporting plain success", async () => {
		engine.updated = 1;
		engine.stopped = true;
		const plugin = await pluginWith();
		const done = (plugin as unknown as { reTranscribeAll(): Promise<void> }).reTranscribeAll();
		await settle();

		dialog().confirm.click();
		await done;

		expect(takeNotices()).toEqual(["Re-transcribe stopped. 1 note(s) refreshed; the rest are unchanged."]);
	});
});

describe("the dialog the status bar opens", () => {
	it("does not ask about stopping a run that is not happening", async () => {
		// The item stays on screen after a run ends, showing its outcome. Clicking that should do
		// nothing rather than explain itself.
		const plugin = await pluginWith();
		plugin.statusBarItems[0].dispatch("click");
		await settle();

		expect(takeModals()).toEqual([]);
	});

	it("states the delay, because a stop that keeps spinning reads as a broken button", async () => {
		const plugin = await pluginWith();
		const finish = await syncInFlight(plugin);
		plugin.statusBarItems[0].dispatch("click");
		await settle();
		const asked = dialog();

		expect(asked.title).toBe("Stop sync");
		expect(asked.body).toContain("finished first, so this can take a moment");
		expect(asked.body).toContain("Everything already written is kept");
		expect(asked.confirm.text).toBe("Stop");

		asked.cancel.click();
		await finish();
	});

	it("stops the run on yes and leaves it alone on no", async () => {
		const plugin = await pluginWith();
		const finish = await syncInFlight(plugin);
		plugin.statusBarItems[0].dispatch("click");
		await settle();
		dialog().cancel.click();
		await settle();
		expect((plugin as unknown as { stopRequested: boolean }).stopRequested).toBe(false);

		plugin.statusBarItems[0].dispatch("click");
		await settle();
		dialog().confirm.click();
		await settle();
		expect((plugin as unknown as { stopRequested: boolean }).stopRequested).toBe(true);
		await finish();
	});

	it("does not ask twice while the first stop is still pending", async () => {
		const plugin = await pluginWith();
		const finish = await syncInFlight(plugin);
		plugin.statusBarItems[0].dispatch("click");
		await settle();
		dialog().confirm.click();
		await settle();

		plugin.statusBarItems[0].dispatch("click");
		await settle();
		expect(takeModals()).toEqual([]);
		await finish();
	});
});

// C21 -- "Re-transcribe this note". The rule the visibility follows is the part most likely to be
// "fixed" back by somebody who reads `re-transcribe-all` first: a refusal is hidden when its cause is
// the plugin's *configuration*, and visible with a notice when its cause is the file on screen. A
// command that is merely missing teaches nothing -- the user cannot tell a typo from a broken plugin
// from an unsynced note.

describe("whether the one-note command is offered", () => {
	it("is hidden when nothing is open, because \"this note\" then has no referent", async () => {
		// The one file-reason that hides anyway. A notice here would read the screen back to somebody
		// who can see there is no editor.
		const plugin = await pluginWith();

		expect(offered(plugin, "re-transcribe-note")).toBe(false);
	});

	it("is offered on a note that was never synced, and refuses it out loud", async () => {
		// Visible, and in perhaps half of all invocations it only says no. That is the accepted cost of
		// the rule: the open file is something the user can act on -- open another note, sync first --
		// but only if they are told.
		const plugin = await pluginWith();
		const file = await openNote(plugin, "never-synced.md");

		expect(offered(plugin, "re-transcribe-note")).toBe(true);

		await reTranscribeNote(plugin, file);

		expect(takeNotices()).toEqual(["This note isn't synced from reMarkable."]);
		expect(noteEngine.calls).toBe(0);
	});

	it("is hidden with transcription switched off, exactly as the whole-vault command is", async () => {
		// Configuration, not the file: the user has to go to settings, and `re-transcribe-all` is
		// hidden at the same moment, so the feature is consistently absent rather than half-present.
		const plugin = await pluginWith({ ocrBackend: "off" });
		await openNote(plugin, "n0.md");

		expect(offered(plugin, "re-transcribe-note")).toBe(false);
		expect(offered(plugin, "re-transcribe-all")).toBe(false);
	});
});

describe("which row the open note belongs to", () => {
	it("names the notebook rather than the sync when the row is orphaned", async () => {
		// Filtering the lookup to `active` rows would collapse two different facts: a notebook deleted
		// from the device would become indistinguishable from a note that was never synced, and would
		// get the wrong sentence. So the lookup returns the row *with its status*.
		const plugin = await pluginWith({ syncIndex: { rows: { a: { notePath: "gone.md", status: "orphaned", blockHash: "h" } } } });
		const file = await openNote(plugin, "gone.md");

		await reTranscribeNote(plugin, file);

		expect(takeNotices()).toEqual(["The notebook for this note is no longer on your reMarkable."]);
		expect(noteEngine.calls).toBe(0);
	});

	it("uses the active row where an orphan names the same file", async () => {
		// Active beside orphaned on one path is shipped and pinned (`note-rename.test.ts`). Two
		// *active* rows on one path is not reachable, so preferring the active one settles the
		// collision without a new rule.
		const plugin = await pluginWith({
			syncIndex: {
				rows: {
					old: { syncKey: "old", notePath: "n.md", status: "orphaned", blockHash: "h" },
					now: { syncKey: "now", notePath: "n.md", status: "active", blockHash: "h" },
				},
			},
		});
		const file = await openNote(plugin, "n.md");

		await reTranscribeNote(plugin, file);

		expect(noteEngine.calls).toBe(1);
		expect(noteEngine.row).toMatchObject({ syncKey: "now", status: "active" });
	});
});

describe("what the one-note run asks before it starts", () => {
	it("asks once on a metered backend, and quotes the notebook's page count", async () => {
		// The number is the point. A warning without one ("this may use your API quota") is a warning
		// users learn to click through; the command says "this note" while the work is 47 pages.
		noteEngine.question = { pageCount: 47, handEdited: false };
		const plugin = await pluginWith({ ocrBackend: "test-paid" });
		const file = await openNote(plugin, "n0.md");
		const done = reTranscribeNote(plugin, file);
		await settle();
		const asked = dialog();

		expect(asked.title).toBe("Re-transcribe this note");
		expect(asked.body).toContain("47 page(s)");
		expect(asked.body).toContain("API quota");
		expect(asked.confirm.text).toBe("Re-transcribe");

		asked.confirm.click();
		await done;

		expect(noteEngine.answer).toBe(true);
	});

	it("asks nothing at all on a free backend and a note nobody has touched", async () => {
		// No standing confirmation: the whole-vault dialog's justification is the size of the run, and
		// it does not survive the drop to one note.
		const plugin = await pluginWith({ ocrBackend: "test-free" });
		const file = await openNote(plugin, "n0.md");

		await reTranscribeNote(plugin, file);

		expect(takeModals()).toEqual([]);
		expect(noteEngine.answer).toBe(true);
		expect(takeNotices()).toEqual(['Re-transcribed "n0".']);
	});

	it("asks once carrying both clauses for a hand-edited note on a metered backend, not twice", async () => {
		// Two facts about one decision. Two dialogs in sequence would be two decisions about one run,
		// and the second one would be answered without reading it.
		noteEngine.question = { pageCount: 3, handEdited: true };
		const plugin = await pluginWith({ ocrBackend: "test-paid" });
		const file = await openNote(plugin, "n0.md");
		const done = reTranscribeNote(plugin, file);
		await settle();
		const asked = dialog(); // asserts there is exactly one

		expect(asked.body).toContain('corrected the transcript in "n0" by hand');
		expect(asked.body).toContain("API quota");

		asked.confirm.click();
		await done;
	});

	it("says the Actions list is rewritten too when the engine says the run rewrites it", async () => {
		noteEngine.question = { pageCount: 3, handEdited: true, rewritesActions: true };
		const plugin = await pluginWith();
		const done = reTranscribeNote(plugin, await openNote(plugin, "n0.md"));
		await settle();
		const asked = dialog();

		expect(asked.body).toContain("It also rewrites the Actions list; ticked tasks stay ticked.");

		asked.confirm.click();
		await done;
	});
});

describe("what a finished one-note run leaves behind", () => {
	it("saves the index the engine handed back, exactly once", async () => {
		// The engine keeps no checkpoint for one document, so this is the only save there is -- and it
		// carries the refreshed block hash. Without it the next sync reads the plugin's own rewrite as
		// a hand edit and refuses to touch that note ever again.
		const refreshed = { rows: { a: { notePath: "n0.md", status: "active", blockHash: "refreshed" } } };
		noteEngine.returned = refreshed;
		const plugin = await pluginWith({ ocrBackend: "test-free" });
		const saveData = vi.spyOn(plugin as unknown as { saveData(data: unknown): Promise<void> }, "saveData");
		const file = await openNote(plugin, "n0.md");

		await reTranscribeNote(plugin, file);

		expect(saveData).toHaveBeenCalledTimes(1);
		expect(plugin.data.syncIndex).toBe(refreshed);
	});

	it("saves nothing where the run wrote nothing", async () => {
		// A refusal must not rewrite `data.json` -- a file Obsidian Sync is watching -- to record that
		// nothing happened.
		noteEngine.outcome = "pdf-digest-edited";
		const plugin = await pluginWith({ ocrBackend: "test-free" });
		const saveData = vi.spyOn(plugin as unknown as { saveData(data: unknown): Promise<void> }, "saveData");
		const file = await openNote(plugin, "n0.md");

		await reTranscribeNote(plugin, file);

		expect(saveData).not.toHaveBeenCalled();
		expect(engine.syncs).toBe(0);
		expect(takeNotices()).toEqual(['You changed "n0" by hand, so a sync leaves it as it is and cannot read your handwriting on it again. Nothing was changed.']);
	});

	it("says a note it could not read again was left as it was, and saves nothing", async () => {
		noteEngine.outcome = "unread";
		noteEngine.unreadPages = 1;
		const plugin = await pluginWith({ ocrBackend: "test-free" });
		const saveData = vi.spyOn(plugin as unknown as { saveData(data: unknown): Promise<void> }, "saveData");
		const file = await openNote(plugin, "n0.md");

		await reTranscribeNote(plugin, file);

		expect(saveData).not.toHaveBeenCalled();
		expect(takeNotices()).toEqual(['Could not read "n0" again, so it was left as it was. "Copy diagnostics" shows why.']);
	});

	it("names the pages that kept what they had before", async () => {
		noteEngine.unreadPages = 2;
		const plugin = await pluginWith({ ocrBackend: "test-free" });
		const file = await openNote(plugin, "n0.md");

		await reTranscribeNote(plugin, file);

		expect(takeNotices()).toEqual(['Re-transcribed "n0". 2 pages could not be read and keep what they had before. "Copy diagnostics" shows why.']);
	});
});

/**
 * Margin notes live in the digest, which only a sync writes. After switching to a better backend this
 * was the one thing no command could reach: both refused, and nothing on the tablet had changed.
 */
describe("reading a PDF's margin notes again", () => {
	const digestRows = () => ({
		rows: {
			mine: { syncKey: "mine", notePath: "n0.md", status: "active", blockHash: "h", docId: "doc-mine", renderVersion: 33 },
			// The same PDF under a page tag, or edited by hand: not what the reader asked for.
			sibling: { syncKey: "sibling", notePath: "n2.md", status: "active", blockHash: "h", docId: "doc-mine", renderVersion: 33 },
			other: { syncKey: "other", notePath: "n1.md", status: "active", blockHash: "h", docId: "doc-other", renderVersion: 33 },
		},
	});
	type Rows = ReturnType<typeof digestRows>["rows"];
	const rowsOf = (plugin: Plugin) => (plugin.data.syncIndex as unknown as { rows: Record<keyof Rows, { renderVersion?: number }> }).rows;

	beforeEach(() => {
		noteEngine.outcome = "pdf-digest";
		engine.release = () => undefined; // nothing holds the sync open
	});

	const withDigest = (saved: Record<string, unknown> = {}) => pluginWith({ syncIndex: digestRows(), marginNotes: true, marginNotesSynced: true, ...saved });

	it("makes that note due and syncs, without asking on a free backend", async () => {
		const plugin = await withDigest({ ocrBackend: "test-free" });
		const file = await openNote(plugin, "n0.md");

		await reTranscribeNote(plugin, file);
		await settle();

		expect(takeModals()).toEqual([]);
		expect(engine.syncs).toBe(1);
		expect(rowsOf(plugin).mine.renderVersion).toBeUndefined();
		expect(rowsOf(plugin).sibling.renderVersion).toBe(33);
		expect(rowsOf(plugin).other.renderVersion).toBe(33);
		expect(takeNotices().join(" ")).not.toContain("kept as a digest");
	});

	it("asks first on a backend that costs money, and a no leaves everything alone", async () => {
		const plugin = await withDigest({ ocrBackend: "test-paid" });
		const file = await openNote(plugin, "n0.md");

		const running = reTranscribeNote(plugin, file);
		await settle();
		const asked = dialog();
		expect(asked.body).toContain('This reads your handwriting on "n0" again and sends it to the "test-paid" backend, using your API quota.');
		asked.cancel.click();
		await running;

		expect(engine.syncs).toBe(0);
		expect(rowsOf(plugin).mine.renderVersion).toBe(33);
	});

	it("reads them on a yes", async () => {
		const plugin = await withDigest({ ocrBackend: "test-paid" });
		const file = await openNote(plugin, "n0.md");

		const running = reTranscribeNote(plugin, file);
		await settle();
		dialog().confirm.click();
		await running;

		expect(engine.syncs).toBe(1);
		expect(rowsOf(plugin).mine.renderVersion).toBeUndefined();
	});

	it("says there is nothing to read while the switch is off", async () => {
		const plugin = await withDigest({ ocrBackend: "test-free", marginNotes: false, marginNotesSynced: false });
		const file = await openNote(plugin, "n0.md");

		await reTranscribeNote(plugin, file);

		expect(engine.syncs).toBe(0);
		expect(rowsOf(plugin).mine.renderVersion).toBe(33);
		expect(takeNotices()).toEqual(['"Your notes on PDFs" is off, so there are no margin notes to read again. Nothing was changed.']);
	});

	// The tasks of a PDF are read by the sync too, whether or not the note has a digest.
	it("reads the tasks again with Actions on and Your notes on PDFs off, every page anew", async () => {
		const plugin = await withDigest({ ocrBackend: "test-free", marginNotes: false, marginNotesSynced: false, actions: true });
		(plugin as unknown as { entitlement(): unknown }).entitlement = () => ({ tier: "pro", since: "2026-12-01T00:00:00.000Z", stale: false });
		const rows = rowsOf(plugin) as Record<string, { renderVersion?: number; pagePrompts?: unknown }>;
		rows.mine.pagePrompts = { p0: "prompt" };
		rows.sibling.pagePrompts = { p0: "prompt" };

		await reTranscribeNote(plugin, await openNote(plugin, "n0.md"));

		expect(engine.syncs).toBe(1);
		const after = rowsOf(plugin) as typeof rows;
		expect([after.mine, after.sibling].map((row) => [row.renderVersion, row.pagePrompts])).toEqual([[undefined, undefined], [33, { p0: "prompt" }]]);
	});

	describe("for the whole vault", () => {
		const runAll = async (plugin: Plugin) => {
			const running = (plugin as unknown as { reTranscribeAll(): Promise<void> }).reTranscribeAll();
			await settle();
			dialog().confirm.click();
			await running;
		};

		it("makes the notes it was handed due, and syncs, with no notice about nothing re-transcribed", async () => {
			engine.digestRowKeys = ["mine"];
			const plugin = await withDigest({ ocrBackend: "test-free" });

			await runAll(plugin);

			expect(engine.syncs).toBe(1);
			expect(rowsOf(plugin).mine.renderVersion).toBeUndefined();
			expect(rowsOf(plugin).sibling.renderVersion).toBe(33);
			expect(takeNotices().join(" ")).not.toContain("Re-transcribed 0");
		});

		it("says so in the question, and names the notes it leaves out", async () => {
			const plugin = await withDigest({ ocrBackend: "test-free" });

			const running = (plugin as unknown as { reTranscribeAll(): Promise<void> }).reTranscribeAll();
			await settle();
			const asked = dialog();
			expect(asked.body).toContain("Your handwriting on PDFs is read again too, except in notes you edited by hand.");
			asked.cancel.click();
			await running;
		});

		it("neither promises nor reads them while the switch is off", async () => {
			engine.digestRowKeys = ["mine"];
			const plugin = await withDigest({ ocrBackend: "test-free", marginNotes: false, marginNotesSynced: false });

			const running = (plugin as unknown as { reTranscribeAll(): Promise<void> }).reTranscribeAll();
			await settle();
			const asked = dialog();
			expect(asked.body).not.toContain("handwriting on PDFs");
			asked.confirm.click();
			await running;

			expect(engine.syncs).toBe(0);
			expect(rowsOf(plugin).mine.renderVersion).toBe(33);
		});

		// Stopped means stopped: a sync starting behind the user's back would read on.
		it("starts no sync after a stopped run", async () => {
			engine.digestRowKeys = ["mine"];
			engine.stopped = true;
			const plugin = await withDigest({ ocrBackend: "test-free" });

			await runAll(plugin);

			expect(engine.syncs).toBe(0);
			expect(rowsOf(plugin).mine.renderVersion).toBe(33);
		});

		it("starts no sync when nothing needs it", async () => {
			const plugin = await withDigest({ ocrBackend: "test-free" });

			await runAll(plugin);

			expect(engine.syncs).toBe(0);
		});
	});
});

describe("the switch for margin notes, at the start of a sync", () => {
	const rows = { rows: { a: { notePath: "n0.md", status: "active", docId: "d", renderVersion: 33 } } };
	const versionOf = (plugin: Plugin) => (plugin.data.syncIndex as unknown as { rows: { a: { renderVersion?: number } } }).rows.a.renderVersion;

	beforeEach(() => {
		engine.release = () => undefined;
	});

	it("rewrites the notes when the switch moved since the last sync", async () => {
		const plugin = await pluginWith({ syncIndex: rows, marginNotes: true, marginNotesSynced: false });

		await plugin.syncNow();

		expect(versionOf(plugin)).toBeUndefined();
		expect(plugin.data.marginNotesSynced).toBe(true);
	});

	it("leaves them alone when it is back where it was", async () => {
		const plugin = await pluginWith({ syncIndex: rows, marginNotes: true, marginNotesSynced: true });

		await plugin.syncNow();

		expect(versionOf(plugin)).toBe(33);
	});

	it("makes the Zotero-linked documents due when a Zotero switch went on", async () => {
		const plugin = await pluginWith({
			syncIndex: rows,
			marginNotes: true,
			marginNotesSynced: true,
			zotero: { writeText: true, addRender: false },
			zoteroSwitchesSynced: { writeText: false, addRender: false },
			zoteroLinks: { d: { attachmentKey: "ATT1", library: "user", annotations: {} } },
		});

		await plugin.syncNow();

		expect(versionOf(plugin)).toBeUndefined();
	});
});

describe("the switch for the notebook background, at the start of a sync", () => {
	const rows = { rows: { a: { notePath: "n0.md", status: "active", docId: "d", renderVersion: 33 } } };
	const TRIAL = { ...NO_LICENCE, trialStartedAt: new Date().toISOString() };
	const redraw = (plugin: Plugin) => (plugin.data.syncIndex as unknown as { rows: { a: { redraw?: boolean } } }).rows.a.redraw;

	beforeEach(() => {
		engine.release = () => undefined;
	});

	it("draws the notebooks again with the background once it is on, and asks the licence", async () => {
		for (const [licence, on] of [[TRIAL, true], [{ ...NO_LICENCE }, false]] as const) {
			const plugin = await pluginWith({ syncIndex: rows, notebookBackground: true, licence });

			await plugin.syncNow();

			expect(engine.syncDeps).toMatchObject({ notebookBackground: on });
			expect(redraw(plugin)).toBe(on || undefined);
		}
	});

	// A sync draws only what changed, so one run alone would forget the names of the notebooks it left alone.
	it("keeps the names of the templates it could not draw from run to run, and gathers them anew when the switch moves", async () => {
		const plugin = await pluginWith({ syncIndex: rows, notebookBackground: true, notebookBackgroundDrawn: true, undrawnTemplates: ["LS Lines medium"], licence: TRIAL });
		await plugin.syncNow();
		const { onUndrawnTemplate } = engine.syncDeps as { onUndrawnTemplate(template: string): void };
		for (const template of ["Isometric", "LS Lines medium"]) onUndrawnTemplate(template);
		expect(plugin.data.undrawnTemplates).toEqual(["Isometric", "LS Lines medium"]);

		plugin.data.notebookBackground = false;
		await plugin.syncNow();
		expect(plugin.data.undrawnTemplates).toBeUndefined();
	});
});

describe("the one-note run's own refusals and failures", () => {
	it("names the missing connection instead of opening anything", async () => {
		// Same guard as the whole-vault command, and the same reason it runs before everything else:
        // being refused is better than being asked to confirm a run that was never going to happen.
		const plugin = await pluginWith({ deviceToken: null });
		const file = await openNote(plugin, "n0.md");

		await reTranscribeNote(plugin, file);

		expect(takeNotices()).toEqual([NOT_CONNECTED_NOTICE]);
		expect(noteEngine.calls).toBe(0);
	});

	it("refuses while a sync holds the index", async () => {
		const plugin = await pluginWith();
		const file = await openNote(plugin, "n0.md");
		const finish = await syncInFlight(plugin);

		await reTranscribeNote(plugin, file);

		expect(takeNotices()).toContain(ALREADY_RUNNING_NOTICE);
		expect(noteEngine.calls).toBe(0);
		await finish();
	});

	it("says a stopped run changed nothing, rather than reporting success over it", async () => {
		noteEngine.outcome = "stopped";
		const plugin = await pluginWith();
		const file = await openNote(plugin, "n0.md");

		await reTranscribeNote(plugin, file);

		expect(takeNotices()).toEqual(["Re-transcribe stopped. Nothing was changed."]);
	});

	it("explains a device that stopped answering, and releases the lock", async () => {
		// The ninth outcome, which the spec's table does not list because it is not an outcome of the
		// run: it is the transport, explained by the same sentence every other long job uses. What
		// matters is that it is said at all, and that the run lock does not survive it.
		noteEngine.fails = new Error("connection lost");
		const plugin = await pluginWith();
		const file = await openNote(plugin, "n0.md");

		await reTranscribeNote(plugin, file);

		expect(takeNotices()).not.toEqual([]);
		expect(plugin.isSyncing()).toBe(false);

		// Not everything thrown is an `Error` -- a rejected fetch can carry a string -- and the failure
		// record must not read "undefined: undefined" when it does.
		noteEngine.fails = "socket closed";
		await reTranscribeNote(plugin, await openNote(plugin, "n1.md"));

		expect(takeNotices()).not.toEqual([]);
		expect((plugin as unknown as { lastSyncError: string }).lastSyncError).toBe("socket closed");
	});

	it("says nothing and writes nothing when the dialog is answered no", async () => {
		// The only outcome with no sentence: the user has just said no themselves, and reading it back
		// to them is noise. Nothing may reach the note or `data.json` either.
		noteEngine.question = { pageCount: 9, handEdited: true };
		const plugin = await pluginWith({ ocrBackend: "test-paid" });
		const saveData = vi.spyOn(plugin as unknown as { saveData(data: unknown): Promise<void> }, "saveData");
		const file = await openNote(plugin, "n0.md");
		const done = reTranscribeNote(plugin, file);
		await settle();

		dialog().cancel.click();
		await done;

		expect(takeNotices()).toEqual([]);
		expect(saveData).not.toHaveBeenCalled();
	});

	it("re-reads a lapsed licence before it spends anything on the run", async () => {
		// The licence is not a second gate -- it never refuses the run -- but a card that expired
		// mid-notebook has to be seen *before* the backend is resolved, or the run bills a subscription
		// that is no longer there.
		const plugin = await pluginWith({ ocrBackend: "test-licenced" });
		const refreshLicence = vi.spyOn(plugin, "refreshLicence");
		const file = await openNote(plugin, "n0.md");

		await reTranscribeNote(plugin, file);

		expect(refreshLicence).toHaveBeenCalledTimes(1);
		expect(noteEngine.calls).toBe(1);
	});

	it("is what the palette actually runs, and not only what it shows", async () => {
		// `checkCallback(false)` is the invocation half of the same callback the palette asks with
		// `true`. Everything else here reaches the method directly, so without this nothing says the
		// command in the palette is wired to it at all.
		const plugin = await pluginWith();
		await openNote(plugin, "n0.md");

		command(plugin, "re-transcribe-note").checkCallback?.(false);
		await settle();

		expect(noteEngine.calls).toBe(1);
	});
});

/** A Pro vault with Actions on and one notebook note synced before it was: what the switch-on question counts. */
async function actionsVault(saved: Record<string, unknown> = {}): Promise<Plugin> {
	const plugin = await pluginWith({ ...saved, actions: true, syncIndex: { rows: { nb: { syncKey: "nb", docId: "doc-1", pageId: null, tag: "sync", notePath: "n.md", status: "active" } } } });
	(plugin as unknown as { entitlement(): unknown }).entitlement = () => ({ tier: "pro", since: "2026-12-01T00:00:00.000Z", stale: false });
	await plugin.app.vault.create("n.md", "> [!info]- Generated\n\n![[a/doc-1.pdf]]\n\n## Transcript\neins\n<!-- tagged-sync:end -->\n");
	return plugin;
}

/** The question switching Actions on asks, as the settings tab starts it. */
const askActionsReRead = (plugin: Plugin): Promise<void> => (plugin as unknown as { askActionsReRead(): Promise<void> }).askActionsReRead();

// Actions spec ticket 11: both commands write the Actions block as the sync does, so they get what it gets.
describe("what both re-transcribe commands write the Actions block with", () => {
	it("hands both commands the Actions settings and the clock a sync gets", async () => {
		const table = [{ sign: "!", kind: "open", tag: "#wichtig" }];
		const plugin = await pluginWith({ actions: true, signTable: table, boxSignsAdded: true, actionsHeading: "Aufgaben", actionsTag: "#todoist", actionsInBooks: true, dateOrder: "month-first" });
		const expected = { on: false, dateOrder: "month-first", signTable: table, heading: "Aufgaben", tag: "#todoist", books: true };

		await reTranscribeNote(plugin, await openNote(plugin, "n0.md"));
		const done = (plugin as unknown as { reTranscribeAll(): Promise<void> }).reTranscribeAll();
		await settle();
		dialog().confirm.click();
		await done;

		for (const deps of [noteEngine.deps, engine.deps] as { actions: unknown; now: () => string }[]) {
			// Off with the switch on: the gate decides, and this vault has no Pro.
			expect(deps.actions).toEqual(expected);
			expect(Number.isNaN(Date.parse(deps.now()))).toBe(false);
		}
		expect((engine.deps as { reRead?: unknown }).reRead).toBeUndefined();
	});

	// The question switching Actions on asks is the run's only one: a second dialog would ask it again, about
	// every note instead of the handwritten ones it reads.
	it("runs the re-read switching Actions on starts without the command's dialog, over the notes that question counted", async () => {
		engine.updated = 1;
		// A backend only a licence unlocks: the run re-reads the licence first, as the command's does.
		const plugin = await actionsVault({ ocrBackend: "test-licenced" });
		const refresh = vi.spyOn(plugin, "refreshLicence");

		const asking = askActionsReRead(plugin);
		await settle();
		const asked = dialog();
		expect(asked.title).toBe("Read synced pages for Actions");
		asked.confirm.click();
		await asking;

		expect(refresh).toHaveBeenCalledWith(false);
		expect(takeModals()).toEqual([]);
		expect(engine.calls).toBe(1);
		expect([...(engine.deps as { reRead: { syncKeys: Set<string> } }).reRead.syncKeys]).toEqual(["nb"]);
		expect(takeNotices()).toEqual(["Re-transcribed 1 note(s)."]);
		expect(plugin.data.actionsQuestionAsked).toBe(true);
	});

	// The licence is read again before the lock is taken; one that has just ended leaves no Actions to read
	// for, so nothing runs, the lock stays free and the question stays open.
	it("reads nothing and keeps the question open when the licence check before the run finds Pro ended", async () => {
		const plugin = await actionsVault({ ocrBackend: "test-licenced" });
		const vault = plugin as unknown as { entitlement(): unknown };
		plugin.refreshLicence = async () => {
			vault.entitlement = () => ({ tier: "free", reason: "trial-ended" });
			return vault.entitlement();
		};

		const asking = askActionsReRead(plugin);
		await settle();
		dialog().confirm.click();
		await asking;

		expect(engine.calls).toBe(0);
		expect(plugin.isSyncing()).toBe(false);
		expect(plugin.data.actionsQuestionAsked).toBe(false);
		expect(takeNotices()).toEqual(["You will be asked again after your next Sync now, or when you turn Actions on again."]);
	});

	// A yes the run refuses is not an answer: the notice says why, and the question comes again.
	it("keeps the question open when a sync is running as it is answered yes", async () => {
		const plugin = await actionsVault();
		const finish = await syncInFlight(plugin);
		takeNotices();

		const asking = askActionsReRead(plugin);
		await settle();
		dialog().confirm.click();
		await asking;

		expect(takeNotices()).toEqual([ALREADY_RUNNING_NOTICE, "You will be asked again after your next Sync now, or when you turn Actions on again."]);
		expect(engine.calls).toBe(0);
		expect(plugin.data.actionsQuestionAsked).toBe(false);
		await finish();
		const again = askActionsReRead(plugin);
		await settle();
		dialog().cancel.click();
		await again;
		expect(plugin.data.actionsQuestionAsked).toBe(true);
	});

	// The switch may come first and the reader later: a model still to download, a key still to enter. The
	// switch alone would then never ask.
	it("asks after a sync started by hand when the reader could not do Actions at the switch", async () => {
		const plugin = await actionsVault({ ocrBackend: "off" });
		await askActionsReRead(plugin);
		expect(takeModals()).toEqual([]);
		await (await syncInFlight(plugin))();
		await settle();
		expect(takeModals()).toEqual([]);

		plugin.data.ocrBackend = "test-free";
		await (await syncInFlight(plugin))();
		await settle();

		const asked = dialog();
		expect(asked.title).toBe("Read synced pages for Actions");
		asked.cancel.click();
		await settle();
		expect(plugin.data.actionsQuestionAsked).toBe(true);
	});

	// Otherwise a sign added to the table much later would bring the question up after a sync.
	it("takes the question as settled when a sync leaves no page to read again", async () => {
		const plugin = await actionsVault();
		plugin.data.syncIndex = { rows: {} };

		await (await syncInFlight(plugin))();
		await settle();

		expect(takeModals()).toEqual([]);
		expect(plugin.data.actionsQuestionAsked).toBe(true);
	});
});
