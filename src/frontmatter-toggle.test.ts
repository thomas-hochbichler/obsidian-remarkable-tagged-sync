import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeClock } from "../tests/stubs/fake-clock";
import { FakeApp, Platform, takeNotices, takeSettings } from "../tests/stubs/fake-obsidian";
import type { BackfillOptions } from "./frontmatter-pass";
import { NO_LICENCE } from "./licence-state";
import type { NoteStore } from "./note-builder";
import { registerOcrBackend } from "./ocr-registry";
import { ALREADY_RUNNING_NOTICE } from "./sync-guards";

// The wires behind the "Frontmatter properties" toggle. The passes themselves are tested in
// `frontmatter-pass.test.ts`; what had nothing was `setFrontmatterEnabled` -- whether the setting
// persists only what actually happened, which pass runs when, and whether a lapsed licence really
// stops the sync from writing keys. Same harness idea as `re-transcribe.test.ts`: the real
// `main.ts`, a faked engine and faked passes, so every assertion is about the wiring.

vi.mock("rmapi-js", () => ({
	session: () => ({ raw: {} }),
	auth: async () => "session-token",
	register: async () => "device-token",
}));

const machine = vi.hoisted(() => ({ visionAvailable: false }));
vi.mock("./vision-ocr-runtime", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./vision-ocr-runtime")>();
	return {
		...actual,
		visionPlatformSupported: () => machine.visionAvailable,
		visionUnavailableReason: () => (machine.visionAvailable ? null : "macos-only"),
	};
});

const passes = vi.hoisted(() => ({
	backfill: { written: 0, skipped: 0 },
	backfillError: null as unknown,
	backfillCalls: 0,
	cleaned: 0,
	cleanupCalls: 0,
	/** What a pass does while it runs, for the tests that turn the plugin off in the middle of one. */
	during: null as ((noteStore: NoteStore, options?: BackfillOptions) => Promise<void>) | null,
}));
vi.mock("./frontmatter-pass", () => ({
	backfillFrontmatter: async (_api: unknown, noteStore: NoteStore, _index: unknown, options?: BackfillOptions) => {
		passes.backfillCalls++;
		await passes.during?.(noteStore, options);
		if (passes.backfillError !== null) throw passes.backfillError;
		return passes.backfill;
	},
	cleanupFrontmatter: async (noteStore: NoteStore) => {
		passes.cleanupCalls++;
		await passes.during?.(noteStore);
		return passes.cleaned;
	},
}));

const engine = vi.hoisted(() => ({
	deps: null as { frontmatter?: boolean; actions?: { on: boolean; dateOrder: string; signTable: unknown; heading: string } } | null,
	/** Held open so a test can flip the toggle while a run really is in flight. */
	release: null as (() => void) | null,
}));
vi.mock("./sync-engine", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./sync-engine")>();
	return {
		...actual,
		runSync: async (deps: { frontmatter?: boolean; actions?: { on: boolean; dateOrder: string; signTable: unknown; heading: string } }, index: unknown) => {
			engine.deps = deps;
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
	};
});

vi.stubGlobal("createFragment", () => ({ appendText: () => undefined, createEl: () => ({}) }));
vi.stubGlobal("window", { open: () => undefined });

registerOcrBackend({
	id: "test-free",
	label: "Test free",
	metered: false,
	requiresLicence: false,
	needsBackgroundConsent: false,
	keepsSigns: () => "unmeasured",
	create: () => ({ id: "test-free", metered: false, keepsSigns: "unmeasured", fingerprint: "test", recognize: async () => ({ status: "skipped", pages: [], text: "", confidence: null }) }) as never,
});
// A backend only a licence unlocks: what makes the pre-flight ask for a licence re-check first.
registerOcrBackend({
	id: "test-gated",
	label: "Test gated",
	metered: false,
	requiresLicence: true,
	needsBackgroundConsent: false,
	keepsSigns: () => "unmeasured",
	create: () => ({ id: "test-gated", metered: false, keepsSigns: "unmeasured", fingerprint: "test", recognize: async () => ({ status: "skipped", pages: [], text: "", confidence: null }) }) as never,
});

interface Plugin {
	data: Record<string, unknown>;
	saves: unknown[];
	syncNow(): Promise<void>;
	setFrontmatterEnabled(enabled: boolean): Promise<void>;
	refreshLicence(silent?: boolean): Promise<unknown>;
	onunload(): void;
}

const TRIAL = { ...NO_LICENCE, trialStartedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString() };

async function pluginWith(saved: Record<string, unknown> = {}): Promise<Plugin> {
	const { default: TaggedSyncPlugin } = await import("./entry");
	const plugin = new (TaggedSyncPlugin as unknown as new (a: unknown, m: unknown) => Plugin & { saved: unknown })(
		new FakeApp(),
		{ id: "tagged-sync", name: "Tagged Sync", version: "0.0.0" },
	);
	plugin.saved = { deviceToken: "device-token", ocrBackend: "test-free", licence: TRIAL, ...saved };
	(plugin as unknown as { scheduler: FakeClock }).scheduler = new FakeClock();
	await (plugin as unknown as { onload(): Promise<void> }).onload();
	takeNotices();
	takeSettings();
	return plugin;
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Starts a sync and leaves it in flight; the returned function lets it finish. */
async function syncInFlight(plugin: Plugin): Promise<() => Promise<void>> {
	engine.release = null;
	const running = plugin.syncNow();
	await settle();
	takeNotices(); // the run's own "Syncing…" is not what these tests are about
	return async () => {
		engine.release?.();
		await running;
		takeNotices();
	};
}

beforeEach(() => {
	machine.visionAvailable = false;
	passes.backfill = { written: 0, skipped: 0 };
	passes.backfillError = null;
	passes.backfillCalls = 0;
	passes.cleaned = 0;
	passes.cleanupCalls = 0;
	passes.during = null;
	engine.deps = null;
	engine.release = null;
	Platform.isDesktop = false;
	takeNotices();
	takeSettings();
});

// The notes had the keys and the plugin forgot it had written them: the setting read off, and the tags
// it had added could never be removed again, because only the row says which are its own.
describe("turning the plugin off in the middle of a pass", () => {
	it("keeps the setting on and the rows of the notes already written, says nothing, and writes no further", async () => {
		const plugin = await pluginWith();
		passes.during = async (noteStore, options) => {
			await noteStore.write("A.md", "with keys");
			plugin.onunload();
			await options?.saveIndex?.();
			await noteStore.write("B.md", "with keys");
		};

		await plugin.setFrontmatterEnabled(true);

		expect(plugin.saves).toHaveLength(1);
		expect((plugin.saves[0] as { frontmatter: boolean }).frontmatter).toBe(true);
		expect(await (plugin as unknown as { app: FakeApp }).app.vault.adapter.exists("B.md")).toBe(false);
		expect(takeNotices()).toEqual([]);
	});

	it("finishes a clean-up it has begun and saves it, without a word", async () => {
		const plugin = await pluginWith({ frontmatter: true });
		passes.during = async (noteStore) => {
			await noteStore.write("A.md", "without keys");
			plugin.onunload();
			await noteStore.write("B.md", "without keys");
		};

		await plugin.setFrontmatterEnabled(false);

		expect((plugin.saves.at(-1) as { frontmatter: boolean }).frontmatter).toBe(false);
		expect(await (plugin as unknown as { app: FakeApp }).app.vault.adapter.exists("B.md")).toBe(true);
		expect(takeNotices()).toEqual([]);
	});
});

describe("turning the setting on", () => {
	it("runs the backfill and persists the setting with what the pass did", async () => {
		const plugin = await pluginWith();
		passes.backfill = { written: 3, skipped: 0 };

		await plugin.setFrontmatterEnabled(true);

		expect(passes.backfillCalls).toBe(1);
		expect(plugin.data.frontmatter).toBe(true);
		expect((plugin.saves.at(-1) as { frontmatter: boolean }).frontmatter).toBe(true);
		expect(takeNotices()).toEqual(["Frontmatter properties are on. Wrote them into 3 note(s)."]);
	});

	it("says out loud what it could not reach", async () => {
		const plugin = await pluginWith();
		passes.backfill = { written: 2, skipped: 1 };

		await plugin.setFrontmatterEnabled(true);

		expect(takeNotices()).toEqual([
			"Frontmatter properties are on. Wrote them into 2 note(s); 1 could not be reached and will catch up on their next sync.",
		]);
	});

	it("keeps the setting on when the pass dies halfway -- the next sync picks up what it missed", async () => {
		const plugin = await pluginWith();
		passes.backfillError = new Error("connection lost");

		await plugin.setFrontmatterEnabled(true);

		expect(plugin.data.frontmatter).toBe(true);
		expect((plugin.saves.at(-1) as { frontmatter: boolean }).frontmatter).toBe(true);
		expect(takeNotices()).toHaveLength(1);
	});

	it("survives a throw that is not an Error, and still reports", async () => {
		// The transport layer wraps most failures, but a raw rejection from deep inside a dependency
		// arrives as whatever it was thrown as.
		const plugin = await pluginWith();
		passes.backfillError = "socket hang up";

		await plugin.setFrontmatterEnabled(true);

		expect(takeNotices()).toHaveLength(1);
	});

	it("re-checks the licence first when the selected backend is one a licence unlocks", async () => {
		// The same rule every long job follows: a lapsed card must be discovered before the run, not
		// after it has spent the user's time.
		const plugin = await pluginWith({ ocrBackend: "test-gated" });
		let refreshed = 0;
		plugin.refreshLicence = async () => {
			refreshed++;
			return { tier: "trial" };
		};

		await plugin.setFrontmatterEnabled(true);

		expect(refreshed).toBe(1);
		expect(plugin.data.frontmatter).toBe(true);
	});

	it("is refused while a sync runs, and does not pretend it is on", async () => {
		const plugin = await pluginWith();
		const finish = await syncInFlight(plugin);

		await plugin.setFrontmatterEnabled(true);

		expect(takeNotices()).toEqual([ALREADY_RUNNING_NOTICE]);
		expect(plugin.data.frontmatter).toBe(false);
		expect(passes.backfillCalls).toBe(0);
		await finish();
	});
});

describe("turning the setting off", () => {
	it("runs the cleanup pass, persists off, and says what it removed", async () => {
		const plugin = await pluginWith({ frontmatter: true });
		passes.cleaned = 2;

		await plugin.setFrontmatterEnabled(false);

		expect(passes.cleanupCalls).toBe(1);
		expect(plugin.data.frontmatter).toBe(false);
		expect((plugin.saves.at(-1) as { frontmatter: boolean }).frontmatter).toBe(false);
		expect(takeNotices()).toEqual(["Frontmatter properties are off. Removed them from 2 note(s)."]);
	});

	it("says off even when there was nothing left to remove", async () => {
		const plugin = await pluginWith({ frontmatter: true });

		await plugin.setFrontmatterEnabled(false);

		expect(takeNotices()).toEqual(["Frontmatter properties are off."]);
	});

	it("is refused while a sync runs, and the setting stays on", async () => {
		const plugin = await pluginWith({ frontmatter: true });
		const finish = await syncInFlight(plugin);

		await plugin.setFrontmatterEnabled(false);

		expect(takeNotices()).toEqual(["A sync is running. Try again when it has finished."]);
		expect(plugin.data.frontmatter).toBe(true);
		expect(passes.cleanupCalls).toBe(0);
		await finish();
	});
});

/**
 * The backfill runs at the end of every sync that has the feature on, so old notes get the keys a
 * release added. Letting it throw took the whole run's report down with it -- the unavailable notice,
 * the backend's warnings, `lastSyncAt` -- for pages that were already written and would then never be
 * reported at all.
 */
describe("the backfill that runs at the end of a sync", () => {
	it("keeps the run's own report when the pass dies, and records the failure beside it", async () => {
		const plugin = await pluginWith({ frontmatter: true });
		passes.backfillError = new Error("connection lost");
		engine.release = () => {};

		await plugin.syncNow();

		expect(passes.backfillCalls).toBe(1);
		expect((plugin as unknown as { lastSyncError: string | null }).lastSyncError).toBe("frontmatter backfill failed: connection lost");
		// The run finished, so the next auto-sync counts from here rather than repeating this one.
		expect(plugin.data.lastSyncAt).toEqual(expect.any(String));
	});

	it("keeps a clean run's error empty, which is what diagnostics reads", async () => {
		const plugin = await pluginWith({ frontmatter: true });
		engine.release = () => {};

		await plugin.syncNow();

		expect(passes.backfillCalls).toBe(1);
		expect((plugin as unknown as { lastSyncError: string | null }).lastSyncError).toBeNull();
	});
});

describe("the licence gate on the sync itself", () => {
	it("hands the engine the feature only while the licence allows it", async () => {
		const trial = await pluginWith({ frontmatter: true });
		engine.release = () => {};
		await trial.syncNow();
		expect(engine.deps?.frontmatter).toBe(true);

		// The same vault with the setting still on and no entitlement left: the sync keeps working,
		// minus the Pro part -- and nothing in the vault is touched to say so.
		const lapsed = await pluginWith({ frontmatter: true, licence: { ...NO_LICENCE } });
		engine.release = () => {};
		await lapsed.syncNow();
		expect(engine.deps?.frontmatter).toBe(false);
	});
});

// The same harness, for the Actions switch: the engine hears the Actions settings once per run, `on` asked
// of the gate.
describe("the Actions gate on the sync itself", () => {
	it("hands the engine Actions only while the switch is on and the licence allows it", async () => {
		const trial = await pluginWith({ actions: true });
		engine.release = () => {};
		await trial.syncNow();
		expect(engine.deps?.actions?.on).toBe(true);

		const lapsed = await pluginWith({ actions: true, licence: { ...NO_LICENCE } });
		engine.release = () => {};
		await lapsed.syncNow();
		expect(engine.deps?.actions?.on).toBe(false);

		const off = await pluginWith();
		engine.release = () => {};
		await off.syncNow();
		expect(engine.deps?.actions?.on).toBe(false);
	});

	// Ticket 08: the table is read at each run, so an edit in the settings reaches the next page read
	// without a reload of the plugin.
	it("hands the engine the sign table and the heading as they stand when the run starts", async () => {
		const plugin = await pluginWith({ actions: true });
		engine.release = () => {};
		await plugin.syncNow();
		expect(engine.deps?.actions?.signTable).toEqual([
			{ sign: "•", kind: "open", tag: null },
			{ sign: "X", kind: "done", tag: null },
			{ sign: "○", kind: "open", tag: "#event" },
			{ sign: "☐", kind: "open", tag: null },
			{ sign: "☑", kind: "done", tag: null },
		]);
		expect(engine.deps?.actions?.heading).toBe("Actions");

		const edited = [{ sign: "!", kind: "open", tag: "#wichtig" }];
		plugin.data.signTable = edited;
		plugin.data.actionsHeading = "Aufgaben";
		await plugin.syncNow();
		expect(engine.deps?.actions?.signTable).toEqual(edited);
		expect(engine.deps?.actions?.heading).toBe("Aufgaben");
	});

	// "Automatic" is turned into the system's order once per run, so the engine never reads `navigator`.
	it("hands the engine the system's date order under Automatic, and the one the user set otherwise", async () => {
		try {
			vi.stubGlobal("navigator", { languages: ["de", "de-AT"] });
			const austria = await pluginWith({ actions: true });
			engine.release = () => {};
			await austria.syncNow();
			expect(engine.deps?.actions?.dateOrder).toBe("day-first");

			// A tag `Intl` cannot read is passed over, never thrown: it would stop every sync.
			vi.stubGlobal("navigator", { languages: ["no tag!", "de-AT"] });
			const unreadable = await pluginWith({ actions: true });
			engine.release = () => {};
			await unreadable.syncNow();
			expect(engine.deps?.actions?.dateOrder).toBe("day-first");

			vi.stubGlobal("navigator", { languages: ["en-US"] });
			const us = await pluginWith({ actions: true });
			engine.release = () => {};
			await us.syncNow();
			expect(engine.deps?.actions?.dateOrder).toBe("month-first");

			const set = await pluginWith({ actions: true, dateOrder: "day-first" });
			engine.release = () => {};
			await set.syncNow();
			expect(engine.deps?.actions?.dateOrder).toBe("day-first");
		} finally {
			vi.unstubAllGlobals();
			vi.stubGlobal("createFragment", () => ({ appendText: () => undefined, createEl: () => ({}) }));
			vi.stubGlobal("window", { open: () => undefined });
		}
	});
});
