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
