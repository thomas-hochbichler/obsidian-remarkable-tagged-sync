import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeClock } from "../tests/stubs/fake-clock";
import { FakeApp, takeNotices } from "../tests/stubs/fake-obsidian";
import { EMPTY_SYNC_INDEX, type SyncDeps, type SyncIndex } from "./sync-engine";

// A plugin turned off, or updated, while a sync is running. Obsidian drops the instance, but not the
// promises it is waiting on: the run goes on, with the settings it was loaded with. When the plugin is
// back on, a second instance owns `data.json`, and the first one's next save took the notes synced since
// out of the index. The next sync then wrote them a second time, as "… (sync).md" (2026-12-28).

vi.mock("rmapi-js", () => ({
	session: () => ({ raw: {} }),
	auth: async () => "session-token",
	register: async () => "device-token",
}));

const engine = vi.hoisted(() => ({
	runs: [] as { deps: unknown; finish: () => void; fail: () => void }[],
}));

vi.mock("./sync-engine", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./sync-engine")>();
	return {
		...actual,
		// The one thing the real engine does that matters here: it waits, then hands back its index.
		runSync: async (deps: SyncDeps, index: SyncIndex) => {
			await new Promise<void>((resolve, reject) => engine.runs.push({ deps, finish: resolve, fail: () => reject(new Error("net::ERR_TIMED_OUT")) }));
			return {
				index,
				stopped: deps.shouldStop?.() ?? false,
				documentIds: null,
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
		// The same wait. It asks for a sync after itself, as a run over PDFs with margin notes does.
		reTranscribeAll: async (deps: unknown, index: SyncIndex) => {
			await new Promise<void>((resolve, reject) => engine.runs.push({ deps, finish: resolve, fail: () => reject(new Error("net::ERR_TIMED_OUT")) }));
			return { updated: 1, unreadPages: 0, index, stopped: false, digestRowKeys: ["doc-1:sync"] };
		},
	};
});

interface Plugin {
	app: FakeApp;
	saved: unknown;
	syncNow(): Promise<void>;
	onunload(): void;
}

let clock: FakeClock;

async function loadWith(app: FakeApp): Promise<Plugin> {
	const { default: TaggedSyncPlugin } = await import("./entry");
	const plugin = new (TaggedSyncPlugin as unknown as new (a: unknown, m: unknown) => Plugin)(app, { id: "tagged-sync", name: "Tagged Sync", version: "0.0.0" });
	plugin.saved = {
		deviceToken: "device-token",
		ocrBackend: "off",
		syncIndex: { ...EMPTY_SYNC_INDEX, rows: {} },
		marginNotes: true,
		autoSync: { enabled: true, intervalHours: 6, autoTranscribeMetered: false },
	};
	(plugin as unknown as { scheduler: FakeClock }).scheduler = clock;
	(plugin as unknown as { refreshLicence: () => Promise<unknown> }).refreshLicence = async () => ({ tier: "free" });
	await (plugin as unknown as { onload(): Promise<void> }).onload();
	return plugin;
}

/** Starts a sync and turns the plugin off while the engine is waiting. */
async function unloadMidRun() {
	const plugin = await loadWith(new FakeApp());
	const syncing = plugin.syncNow();
	await vi.waitFor(() => expect(engine.runs).toHaveLength(1));
	const run = engine.runs[0];
	plugin.onunload();
	// What the next instance finds and from then on owns; the old one shares the file, not the object.
	plugin.saved = "the next instance's data";
	takeNotices();
	return { plugin, syncing, deps: run.deps as SyncDeps, finish: run.finish, fail: run.fail };
}

/** The same, with a note already written whose row is not saved yet. */
async function unloadMidNote() {
	const plugin = await loadWith(new FakeApp());
	const syncing = plugin.syncNow();
	await vi.waitFor(() => expect(engine.runs).toHaveLength(1));
	const run = engine.runs[0];
	const deps = run.deps as SyncDeps;
	await deps.noteStore.write("Note.md", "text");
	plugin.onunload();
	return { plugin, syncing, deps, finish: run.finish, fail: run.fail };
}

/** Loads the next instance without waiting for it. */
function loading(app: FakeApp): { loaded: boolean } {
	const next = { loaded: false };
	void loadWith(app).then(() => (next.loaded = true));
	return next;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function indexWithNote(): SyncIndex {
	const row = { syncKey: "doc-1:sync", docId: "doc-1", pageId: null, tag: "sync", entryHash: "h", pageHash: null, notePath: "Note.md", status: "active" as const, syncedAt: "2026-12-28T00:00:00.000Z" };
	return { ...EMPTY_SYNC_INDEX, rows: { [row.syncKey]: row } };
}

const savedRows = (plugin: Plugin) => Object.keys((plugin.saved as { syncIndex: SyncIndex }).syncIndex.rows);

beforeEach(() => {
	clock = new FakeClock();
	engine.runs.length = 0;
	takeNotices();
});

describe("a run that outlives its plugin", () => {
	it("is told to stop", async () => {
		const { deps, syncing, finish } = await unloadMidRun();

		expect(deps.shouldStop?.()).toBe(true);
		finish();
		await syncing;
	});

	it("never saves over what the next instance wrote", async () => {
		const { plugin, deps, syncing, finish } = await unloadMidRun();

		await deps.saveIndex?.({ ...EMPTY_SYNC_INDEX, rows: {} });
		finish();
		await syncing;

		expect(plugin.saved).toBe("the next instance's data");
	});

	it("writes and moves no note, because no row could be saved for it", async () => {
		const { plugin, deps, syncing, finish } = await unloadMidRun();

		await expect(deps.noteStore.write("Late.md", "text")).rejects.toThrow("turned off");
		await expect(deps.noteStore.move("A.md", "B.md")).rejects.toThrow("turned off");
		expect(plugin.app.vault.getFileByPath("Late.md")).toBeNull();
		finish();
		await syncing;
	});

	// A note is on disk well before its row is saved: Zotero's pass and the frontmatter come in between.
	// Cut off there, a new note was written twice and an existing one was taken for a hand edit for good.
	it("finishes the note it has begun, saves its row, and writes nothing after", async () => {
		const { plugin, deps, syncing, finish } = await unloadMidNote();

		await deps.noteStore.write("Note.md", "with its Zotero line");
		await deps.saveIndex?.(indexWithNote());
		expect(await deps.noteStore.read("Note.md")).toBe("with its Zotero line");
		expect(savedRows(plugin)).toEqual(["doc-1:sync"]);

		plugin.saved = "the next instance's data";
		await expect(deps.noteStore.write("Next.md", "text")).rejects.toThrow("turned off");
		await deps.saveIndex?.({ ...EMPTY_SYNC_INDEX, rows: {} });
		finish();
		await syncing;
		expect(plugin.saved).toBe("the next instance's data");
	});

	it("is waited for by the next instance until that row is saved", async () => {
		const { plugin, deps, syncing, finish } = await unloadMidNote();
		const next = loading(plugin.app);
		await settle();
		// A save that is not the index's -- a Zotero link, say -- leaves the note without its row.
		await (plugin as unknown as { saveData(data: unknown): Promise<void> }).saveData(plugin.saved);
		await settle();
		expect(next.loaded).toBe(false);

		await deps.saveIndex?.(indexWithNote());
		await settle();
		expect(next.loaded).toBe(true);
		finish();
		await syncing;
	});

	it("lets the next instance go on when it fails before the row is saved", async () => {
		const { plugin, syncing, fail } = await unloadMidNote();
		const next = loading(plugin.app);
		fail();
		await syncing;
		await settle();

		expect(next.loaded).toBe(true);
	});

	it("is waited for a minute at most, and then writes nothing more", async () => {
		// Its Zotero dialog may be open, with nobody there to answer it.
		const { plugin, deps, syncing, finish } = await unloadMidNote();
		const next = loading(plugin.app);
		await settle();
		clock.advance(59_999);
		await settle();
		expect(next.loaded).toBe(false);

		clock.advance(1);
		await settle();
		expect(next.loaded).toBe(true);
		plugin.saved = "the next instance's data";
		await expect(deps.noteStore.write("Note.md", "late")).rejects.toThrow("turned off");
		await deps.saveIndex?.(indexWithNote());
		expect(plugin.saved).toBe("the next instance's data");
		finish();
		await syncing;
	});

	it("is waited for by a third instance too, and the second, turned off while it waited, sets nothing up", async () => {
		const { plugin, deps, syncing, finish } = await unloadMidNote();
		const { default: TaggedSyncPlugin } = await import("./entry");
		const second = new (TaggedSyncPlugin as unknown as new (a: unknown, m: unknown) => Plugin & { commands: unknown[]; onload(): Promise<void> })(plugin.app, { id: "tagged-sync", name: "Tagged Sync", version: "0.0.0" });
		(second as unknown as { scheduler: FakeClock }).scheduler = clock;
		const secondLoad = second.onload();
		second.onunload();
		const third = loading(plugin.app);
		await settle();
		expect(third.loaded).toBe(false);

		await deps.saveIndex?.(indexWithNote());
		await secondLoad;
		await settle();
		expect(third.loaded).toBe(true);
		expect(second.commands).toEqual([]);
		finish();
		await syncing;
	});

	it("says nothing when it was a re-transcribe, and starts no sync after it", async () => {
		for (const end of ["finish", "fail"] as const) {
			engine.runs.length = 0;
			const plugin = await loadWith(new FakeApp());
			const running = (plugin as unknown as { runReTranscribeAll(backend: unknown): Promise<void> }).runReTranscribeAll({ id: "off", metered: false, recognize: async () => ({}) });
			await vi.waitFor(() => expect(engine.runs).toHaveLength(1));
			plugin.onunload();
			takeNotices();
			engine.runs[0][end]();
			await running;

			expect(takeNotices(), end).toEqual([]);
			expect(engine.runs, end).toHaveLength(1);
		}
	});

	it("says nothing and arms no timer, whether it ends or fails", async () => {
		for (const end of ["finish", "fail"] as const) {
			engine.runs.length = 0;
			const run = await unloadMidRun();
			run[end]();
			await run.syncing;

			expect(takeNotices(), end).toEqual([]);
			expect(clock.armed, end).toBe(0);
		}
	});
});

describe("a plugin turned off while it is still loading", () => {
	// Obsidian has run the cleanups by then. A view type registered after them is never taken back, and the
	// next switch-on throws "Attempting to register an existing view type" until Obsidian restarts.
	it("sets nothing up, whichever step it was waiting on", async () => {
		const { default: TaggedSyncPlugin } = await import("./entry");
		for (const step of ["loadData", "vaultHash"] as const) {
			const app = new FakeApp();
			const plugin = new (TaggedSyncPlugin as unknown as new (a: unknown, m: unknown) => Plugin & Record<typeof step, () => Promise<unknown>> & { commands: unknown[]; onload(): Promise<void> })(
				app,
				{ id: "tagged-sync", name: "Tagged Sync", version: "0.0.0" },
			);
			const real = plugin[step].bind(plugin);
			plugin[step] = async () => {
				plugin.onunload();
				return await real();
			};
			await plugin.onload();

			expect([...app.viewCreators.keys()], step).toEqual([]);
			expect(plugin.commands, step).toEqual([]);
		}
	});
});

describe("a run whose plugin stays on", () => {
	it("writes and moves notes as before", async () => {
		const plugin = await loadWith(new FakeApp());
		const syncing = plugin.syncNow();
		await vi.waitFor(() => expect(engine.runs).toHaveLength(1));
		const { noteStore } = engine.runs[0].deps as SyncDeps;

		await noteStore.write("Note.md", "text");
		await noteStore.move("Note.md", "Moved.md");

		expect(await noteStore.read("Moved.md")).toBe("text");
		engine.runs[0].finish();
		await syncing;
	});
});
