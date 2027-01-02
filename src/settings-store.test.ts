import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NO_LICENCE } from "./licence-state";
import { DEFAULT_AUTO_SYNC, DEFAULT_DATA, migrateSettings, type SettingsEnv } from "./settings-store";
import { mappingFingerprint } from "./tag-router";

// Gap G20 -- settings migration and the state after an upgrade. Every field of `data.json` is read
// raw and there is no schema version; the two properties that stand in for one are asserted here:
// the read is **total** (every input yields a complete object) and **idempotent** (a file it has
// already read reads to itself).
//
// This file imports neither `obsidian` nor `rmapi-js` nor the plugin. That is what `SettingsEnv` buys:
// the registry is filled by side-effect imports and the platform default is an `os` read, so left
// un-injected a test here would watch every stored backend get coerced and call it a pass.
//
// What the *shipped* plugin does with the real registry and the real platform is
// `settings-on-load.test.ts`.

/** A build that knows two backends. Neither is "vision", so a coercion here cannot pass by accident. */
const ENV: SettingsEnv = {
	isKnownBackend: (id) => id === "off" || id === "anthropic",
	defaultBackend: "off",
};

const MAC: SettingsEnv = { ...ENV, defaultBackend: "vision" };

describe("migrateSettings", () => {
	it("gives a first install every default", () => {
		expect(migrateSettings(null, MAC)).toEqual({ ...DEFAULT_DATA, ocrBackend: "vision" });
	});

	it("is total: nothing a data.json could hold makes it throw or return a hole", () => {
		// `loadData()` reads a file a user can edit, and a sync conflict can leave anything in it.
		for (const junk of [null, undefined, "", "a string", 0, 1, true, false, [], [1, 2], NaN]) {
			const data = migrateSettings(junk, ENV);
			expect(Object.keys(data).sort()).toEqual(Object.keys(DEFAULT_DATA).sort());
			expect(data.licence).toEqual(NO_LICENCE);
			expect(data.autoSync).toEqual(DEFAULT_AUTO_SYNC);
		}
	});

	it("is idempotent: reading its own output changes nothing", () => {
		const once = migrateSettings({ ocrBackendChoice: "anthropic", autoSync: { enabled: true } }, ENV);
		expect(migrateSettings(once, ENV)).toEqual(once);
	});

	it("takes the current key name over the one it replaced", () => {
		// Both can be present: `ocrBackendChoice` is never deleted from the file, only stopped being
		// written. The newer key is the one the user last chose with.
		expect(migrateSettings({ ocrBackend: "anthropic", ocrBackendChoice: "off" }, ENV).ocrBackend).toBe("anthropic");
	});

	it("still reads the pre-1.1 key name when it is the only one there", () => {
		expect(migrateSettings({ ocrBackendChoice: "anthropic" }, ENV).ocrBackend).toBe("anthropic");
	});

	it.each([
		["a retired backend", "tesseract"],
		["the other retired backend", "llm-vision"],
		["a real id this particular build does not ship", "anthropic"],
		["an empty string", ""],
		["something that is not a string at all", 7],
	])("resets %s to the platform default", (_what, stored) => {
		// A build without the paid half is the interesting case: `anthropic` is a real id that this
		// particular build cannot construct, and leaving it would fail at transcription time instead.
		const buildWithoutPaidBackends: SettingsEnv = { isKnownBackend: (id) => id === "off", defaultBackend: "off" };
		expect(migrateSettings({ ocrBackend: stored }, buildWithoutPaidBackends).ocrBackend).toBe("off");
	});

	it("keeps a backend this build does know", () => {
		expect(migrateSettings({ ocrBackend: "anthropic" }, ENV).ocrBackend).toBe("anthropic");
	});

	it("asks the environment rather than deciding the platform itself", () => {
		expect(migrateSettings(null, { ...ENV, defaultBackend: "vision" }).ocrBackend).toBe("vision");
		expect(migrateSettings(null, { ...ENV, defaultBackend: "off" }).ocrBackend).toBe("off");
	});

	it("drops the single API key the pre-multi-provider version stored", () => {
		// Users re-enter their key once, under the per-provider model. Carrying it forward would mean
		// guessing which provider a key from a version that only had one belongs to.
		const data = migrateSettings({ llmVisionApiKey: "sk-old-secret" }, ENV);
		expect(data.llmProviders).toEqual({});
		expect(JSON.stringify(data)).not.toContain("sk-old-secret");
	});

	it("keeps each backend's own settings blob untouched", () => {
		const providers = { anthropic: { apiKey: "sk-1" }, openai: { apiKey: "sk-2", model: "gpt-x" } };
		expect(migrateSettings({ llmProviders: providers }, ENV).llmProviders).toEqual(providers);
	});

	it.each([
		["the master toggle alone", { enabled: true }, { enabled: true, intervalHours: 6, autoTranscribeMetered: false }],
		["launch-only", { intervalHours: null }, { enabled: false, intervalHours: null, autoTranscribeMetered: false }],
		["the metered consent alone", { autoTranscribeMetered: true }, { enabled: false, intervalHours: 6, autoTranscribeMetered: true }],
		["an empty block", {}, DEFAULT_AUTO_SYNC],
	])("fills an autoSync block holding %s from the defaults", (_what, stored, expected) => {
		expect(migrateSettings({ autoSync: stored }, ENV).autoSync).toEqual(expected);
	});

	it("fills a half-written licence block the same way", () => {
		// `data.json` travels between machines through Obsidian Sync, so it can arrive written by a
		// version that did not have all of these fields. Missing beats rejected.
		expect(migrateSettings({ licence: { key: "abc" } }, ENV).licence).toEqual({ ...NO_LICENCE, key: "abc" });
	});

	it("keeps a whole working install exactly as it found it", () => {
		const stored = {
			deviceToken: "device-token",
			primaryTransport: "ssh",
			fallbackTransport: "cloud",
			ssh: { host: "192.168.1.9", port: 22, privateKey: "PEM", hostKeyFingerprint: "SHA256:abc" },
			sshHashes: { "doc.content|12|1000": "a".repeat(64) },
			zotero: { useWeb: true, apiKey: "P9c46b0lkV2XzAoUTqPmPuGZ", useLocal: true, localKeys: { "1PUT74VpHXuE": "0".repeat(32) }, folder: "Papers", sendOverSsh: true, sendTag: "lesen", groups: [], writeText: false, addRender: true },
			zoteroLinks: { "576dc0a6-323b-468e-bd69-a2ae6c25dbb9": { attachmentKey: "5IDIN5M2", library: "user", annotations: {} } },
			vaultSends: { "1f7c2a90-5b4e-4d1a-9c3e-7a2b8e6d0f11": { origin: "Specs/Login-Spec.md", kind: "note", sentAt: "2026-11-13T10:00:00.000Z", name: "Login-Spec", folderId: "f-1", seenAt: "2026-11-13T11:00:00.000Z" } },
			vaultSend: { folder: "Inbox", tablet: "paperPro", textSize: "large", toolbarRight: true, tabletSeen: "rm12", tabletSeenAt: "2026-11-12T09:00:00.000Z" },
			tagFolderMap: { "#work": "Work" },
			syncIndex: { version: 4, rows: { "doc/1": { note: "Work/One.md" } } },
			ocrBackend: "anthropic",
			llmProviders: { anthropic: { apiKey: "sk-1" } },
			ocrUnavailableNoticeShown: true,
			legacyOcrLossesMarked: true,
			autoSync: { enabled: true, intervalHours: null, autoTranscribeMetered: true },
			lastSyncAt: "2026-08-01T00:00:00.000Z",
			attachmentsFolder: "Attachments",
			marginNotes: true,
			frontmatter: true,
			notebookBackground: true,
			notebookBackgroundDrawn: true,
			undrawnTemplates: ["Isometric"],
			actions: true,
			dateOrder: "month-first",
			signTable: [
				{ sign: "•", kind: "open", tag: null },
				{ sign: "!", kind: "open", tag: "#wichtig" },
				{ sign: "☑", kind: "done", tag: null },
			],
			boxSignsAdded: true,
			actionsHeading: "Aufgaben",
			actionsTag: "#todoist",
			actionsInBooks: true,
			actionsQuestionAsked: true,
			licence: { ...NO_LICENCE, key: "k", activationId: "a", validatedAt: "2026-08-01T00:00:00.000Z" },
			readwise: { push: true, tokenSecret: "readwise-token" },
			readwiseBooks: { "576dc0a6-323b-468e-bd69-a2ae6c25dbb9": { title: "Cape Marrow", bookId: 64836623, highlights: { "p:1a2b": { pushed: { text: "A.", location: 1 }, id: 901 } } } },
			readwiseAccount: "3f2a9c01b7de",
			readwiseRecording: true,
			todoist: { on: true, tokenSecret: "todoist-token", project: { id: "6X7rM8997g3RQmvh", name: "Work" }, tag: "#work" },
			todoistTasks: { account: "123", fingerprint: "3f2a9c01b7de", since: "abc", notes: { "doc/1": { v: 1, synced: "", tasks: [] }, "doc/2": { v: 9, from: "a newer build" } } },
			showWhatsNew: false,
		};
		expect(migrateSettings(structuredClone(stored), ENV)).toEqual(stored);
	});

	it("reads Todoist settings and tasks it cannot use, or none, as not connected", () => {
		for (const todoist of [undefined, null, "junk", [], { on: "yes", tokenSecret: 7, project: "p1", tag: "work" }, { project: { id: "p1" }, tag: "#12" }]) {
			expect(migrateSettings({ todoist }, ENV).todoist, JSON.stringify(todoist)).toEqual({ on: false, tokenSecret: null, project: null, tag: null });
		}
		for (const todoistTasks of [undefined, "junk", { account: 7, since: "", notes: ["a"] }]) {
			expect(migrateSettings({ todoistTasks }, ENV).todoistTasks, JSON.stringify(todoistTasks)).toEqual({ notes: {} });
		}
		// An exchange changes them in place, so no two vaults may share the default.
		expect(migrateSettings({}, ENV).todoistTasks.notes).not.toBe(migrateSettings({}, ENV).todoistTasks.notes);
	});

	it("never leaves the fallback naming the source the primary resolved to", () => {
		// The pair has one rule -- the two are never the same -- and it has to survive a primary that
		// could not be read. Checked against the raw stored value instead, `{"nonsense", "cloud"}`
		// resolved the primary to "cloud" and kept the fallback, leaving both pointing at the cloud:
		// a fallback that is a second attempt at what just failed, and a settings picker handed a
		// value it does not offer.
		const junk = migrateSettings({ primaryTransport: "nonsense", fallbackTransport: "cloud" }, ENV);
		expect(junk.primaryTransport).toBe("cloud");
		expect(junk.fallbackTransport).toBeNull();

		const explicit = migrateSettings({ primaryTransport: "ssh", fallbackTransport: "ssh" }, ENV);
		expect(explicit.fallbackTransport).toBeNull();
	});

	it("keeps a 1.9.x Zotero block writing text and adding no render", () => {
		// Zotero spec §1: the two switches are new in 1.10.0, and their defaults are today's behaviour.
		const zotero = migrateSettings({ zotero: { useWeb: true, apiKey: "k", sendTag: "lesen" } }, ENV).zotero;
		expect([zotero.writeText, zotero.addRender, zotero.sendTag]).toEqual([true, false, "lesen"]);
	});

	// The setting is a dropdown: a value it does not offer, from a hand edit or a later version, would be
	// handed to it as it is.
	it("reads a date order it does not offer, or none, as Automatic", () => {
		expect(migrateSettings({ dateOrder: "sideways" }, ENV).dateOrder).toBe("automatic");
		expect(migrateSettings({}, ENV).dateOrder).toBe("automatic");
		expect(migrateSettings({ dateOrder: "day-first" }, ENV).dateOrder).toBe("day-first");
	});

	// Ticket 08. The table reaches the prompt and the heading reaches every note, so a value the editor
	// would refuse -- from a hand edit or a later version -- is read as the default, never handed on.
	it("reads a sign table or an Actions heading the settings would refuse, or none, as the default", () => {
		const DEFAULT_TABLE = [
			{ sign: "•", kind: "open", tag: null },
			{ sign: "X", kind: "done", tag: null },
			{ sign: "○", kind: "open", tag: "#event" },
			{ sign: "☐", kind: "open", tag: null },
			{ sign: "☑", kind: "done", tag: null },
		];
		expect(migrateSettings({}, ENV).signTable).toEqual(DEFAULT_TABLE);
		for (const signTable of [
			"• open",
			[{ sign: "!", kind: "open", tag: null }, { sign: "!", kind: "done", tag: null }],
			[{ sign: "", kind: "open", tag: null }],
			[{ sign: "!!!!", kind: "open", tag: null }],
			[{ sign: "!", kind: "later", tag: null }],
			[{ sign: "!", kind: "open", tag: "#my tag" }],
			[{ sign: "!", kind: "open", tag: "wichtig" }],
			[null],
		]) {
			expect(migrateSettings({ signTable }, ENV).signTable, JSON.stringify(signTable)).toEqual(DEFAULT_TABLE);
		}
		// Two signs with the same kind and tag are fine, and so is a table emptied on purpose.
		const twoOpen = [
			{ sign: "•", kind: "open", tag: null },
			{ sign: "*", kind: "open", tag: null },
		];
		expect(migrateSettings({ signTable: twoOpen, boxSignsAdded: true }, ENV).signTable).toEqual(twoOpen);
		expect(migrateSettings({ signTable: [] }, ENV).signTable).toEqual([]);

		expect(migrateSettings({}, ENV).actionsHeading).toBe("Actions");
		for (const actionsHeading of ["", "   ", "Transcript", "Digest", "Highlights", "Two\nlines", 7]) {
			expect(migrateSettings({ actionsHeading }, ENV).actionsHeading, JSON.stringify(actionsHeading)).toBe("Actions");
		}
		expect(migrateSettings({ actionsHeading: "Aufgaben" }, ENV).actionsHeading).toBe("Aufgaben");
	});

	it("reads a tag for every task that Obsidian would not take, or none, as no tag", () => {
		for (const actionsTag of [undefined, null, 7, "", "todoist", "#two words", "#12"]) {
			expect(migrateSettings({ actionsTag }, ENV).actionsTag, JSON.stringify(actionsTag)).toBeNull();
		}
		expect(migrateSettings({ actionsTag: "#todoist" }, ENV).actionsTag).toBe("#todoist");
	});

	// #319. A table from before the boxes were in the default gets them, once: a user who then takes them out
	// again keeps them out. The user's own table too: on 2027-01-02 a tester with a row for "!" wrote tasks
	// beside boxes, and none was listed.
	it("adds the two boxes to a table of 1.13.0 once, the user's own too, and not to an emptied one", () => {
		const old = [
			{ sign: "•", kind: "open", tag: null },
			{ sign: "X", kind: "done", tag: null },
			{ sign: "○", kind: "open", tag: "#event" },
		];
		const upgraded = migrateSettings({ signTable: old }, ENV);
		expect(upgraded.signTable.map((row) => row.sign)).toEqual(["•", "X", "○", "☐", "☑"]);
		expect(migrateSettings({ ...upgraded, signTable: old }, ENV).signTable).toEqual(old);

		const empty = { sign: "☐", kind: "open", tag: null };
		const ticked = { sign: "☑", kind: "done", tag: null };
		const own = [...old, { sign: "@", kind: "open", tag: "#followup" }];
		const added = migrateSettings({ signTable: own }, ENV);
		expect(added.signTable).toEqual([...own, empty, ticked]);
		expect(migrateSettings({ ...added, signTable: own }, ENV).signTable).toEqual(own);
		// A box the user picked from the list keeps its meaning.
		const shopping = { sign: "☐", kind: "open", tag: "#shopping" };
		expect(migrateSettings({ signTable: [shopping, ...old] }, ENV).signTable).toEqual([shopping, ...old, ticked]);
		// Emptied, it says that no sign makes a task.
		expect(migrateSettings({ signTable: [] }, ENV).signTable).toEqual([]);
	});

	// Ticket 11: the question switching Actions on asks is asked once. A data.json without the record,
	// as every earlier release wrote, has not been asked; one that says so stays asked across restarts.
	it("reads no record of the Actions question as not asked, and keeps one that it was", () => {
		expect(migrateSettings({}, ENV).actionsQuestionAsked).toBe(false);
		expect(migrateSettings({ actionsQuestionAsked: true }, ENV).actionsQuestionAsked).toBe(true);
	});

	it("honours a marginNotes: true written by a 1.1.0 beta", () => {
		expect(migrateSettings({ marginNotes: true }, ENV).marginNotes).toBe(true);
		expect(migrateSettings({}, ENV).marginNotes).toBe(false);
	});

	describe("the Readwise push (Readwise spec §3)", () => {
		it("gives the data.json the last release wrote the push off, no token and no books", () => {
			const legacy: unknown = JSON.parse(readFileSync(join(process.cwd(), "test-fixtures", "legacy-state", "vault", ".obsidian", "plugins", "remarkable-tagged-sync", "data.json"), "utf8"));

			const data = migrateSettings(legacy, ENV);

			expect([data.readwise, data.readwiseBooks]).toEqual([{ push: false, tokenSecret: null }, {}]);
			expect(["readwiseAccount", "readwiseAccountBefore", "readwiseAccountClash", "readwiseRecording"].filter((key) => key in data)).toEqual([]);
		});

		it("fills a half-written readwise block from the defaults", () => {
			expect(migrateSettings({ readwise: { push: true } }, ENV).readwise).toEqual({ push: true, tokenSecret: null });
		});

		// A book this build cannot read was written by another install of this vault (spec §3).
		it("carries the books whole, a malformed one included", () => {
			const readwiseBooks = { "doc-1": { title: "Cape Marrow", highlights: {} }, "doc-2": "written by a newer build" };

			expect(migrateSettings({ readwiseBooks }, ENV).readwiseBooks).toEqual(readwiseBooks);
		});

		// Recording spreads the map; a string would come back as one book per character.
		it("reads books that are no map as none", () => {
			for (const readwiseBooks of ["junk", [{ title: "Cape Marrow" }], null]) expect(migrateSettings({ readwiseBooks }, ENV).readwiseBooks).toEqual({});
		});

		it("keeps the account and recording marks only where they read as such", () => {
			const marks = { readwiseAccount: "3f2a9c01b7de", readwiseAccountBefore: "0c4e8a1f9b23", readwiseAccountClash: true, readwiseRecording: true };

			expect(migrateSettings(marks, ENV)).toMatchObject(marks);
			const junk = migrateSettings({ readwiseAccount: 7, readwiseAccountBefore: "", readwiseAccountClash: "yes", readwiseRecording: 1 }, ENV);
			expect(["readwiseAccount", "readwiseAccountBefore", "readwiseAccountClash", "readwiseRecording"].filter((key) => key in junk)).toEqual([]);
		});
	});

	describe("the record of vault sends (send spec §5)", () => {
		it("gives the data.json the last release wrote an empty record", () => {
			const legacy: unknown = JSON.parse(readFileSync(join(process.cwd(), "test-fixtures", "legacy-state", "vault", ".obsidian", "plugins", "remarkable-tagged-sync", "data.json"), "utf8"));

			expect(migrateSettings(legacy, ENV).vaultSends).toEqual({});
		});

		// An entry this build cannot read was written by another install of this vault (§5).
		it("carries the record whole, a malformed entry included", () => {
			const vaultSends = { "doc-1": { origin: "Specs/Login-Spec.md", kind: "note", sentAt: "2026-11-13T10:00:00.000Z" }, "doc-2": "written by a newer build" };

			expect(migrateSettings({ vaultSends }, ENV).vaultSends).toEqual(vaultSends);
		});

		// A rename spreads the map; a string would come back as one entry per character.
		it("reads a record that is no map as empty", () => {
			for (const vaultSends of ["junk", [{ origin: "Specs/Login-Spec.md" }], null]) expect(migrateSettings({ vaultSends }, ENV).vaultSends).toEqual({});
		});
	});

	describe("the Send from the vault group (send spec §7)", () => {
		it("gives the data.json the last release wrote folder Obsidian, no tablet chosen, Normal and the toolbar on the left", () => {
			const legacy: unknown = JSON.parse(readFileSync(join(process.cwd(), "test-fixtures", "legacy-state", "vault", ".obsidian", "plugins", "remarkable-tagged-sync", "data.json"), "utf8"));

			expect(migrateSettings(legacy, ENV).vaultSend).toEqual({ folder: "Obsidian", tablet: "auto", textSize: "normal", toolbarRight: false, tabletSeen: null, tabletSeenAt: null });
		});

		it("fills a half-written group from the defaults and never takes the Zotero folder for its own", () => {
			const data = migrateSettings({ zotero: { folder: "Inbox" }, vaultSend: { textSize: "large" } }, ENV);

			expect(data.vaultSend).toEqual({ ...DEFAULT_DATA.vaultSend, textSize: "large" });
			expect(data.zotero.folder).toBe("Inbox");
		});
	});

	it("keeps an attachments folder the user chose, and defaults the rest", () => {
		expect(migrateSettings({ attachmentsFolder: "Attachments" }, ENV).attachmentsFolder).toBe("Attachments");
		expect(migrateSettings({}, ENV).attachmentsFolder).toBe("tagged-sync/attachments");
	});

	describe("stamps the folder a pre-1.7 row was written under (#101)", () => {
		// Rows written before `folder` existed carry only `notePath`, and that follows the user's moves.
		// The stamp gives each row the one fact the re-target check needs and the old release never
		// recorded: which folder the mapping pointed at when the note was written.
		const row = (notePath: string, tag = "sync", status = "active") => ({
			syncKey: `doc-1:${tag}`,
			docId: "doc-1",
			pageId: null,
			tag,
			entryHash: "h1",
			pageHash: null,
			notePath,
			status,
			syncedAt: "2026-08-01T00:00:00.000Z",
		});

		it("takes the folder from the settings when the index was last synced with them", () => {
			// The reporter's vault: 35 notes moved out of the mapped folder, settings untouched since.
			// The note was written under today's mapping, wherever the user moved it afterwards.
			const stored = {
				tagFolderMap: { sync: "Tagged" },
				syncIndex: { rootHash: "root", mappings: mappingFingerprint({ sync: "Tagged" }), rows: { "doc-1:sync": row("Elsewhere/Alpha.md") } },
			};

			const data = migrateSettings(stored, ENV);

			expect(data.syncIndex.rows["doc-1:sync"].folder).toBe("Tagged");
		});

		it("takes the folder from the note's own path when the settings changed since the last sync", () => {
			// Re-targeted under the old release, not synced since: the old release could only have
			// written the note under its then-mapping, so the path is the witness, and the upgrade sync
			// sees the pending re-target and moves the note.
			const stored = {
				tagFolderMap: { sync: "New" },
				syncIndex: { rootHash: "root", mappings: mappingFingerprint({ sync: "Old" }), rows: { "doc-1:sync": row("Old/Alpha.md") } },
			};

			const data = migrateSettings(stored, ENV);

			expect(data.syncIndex.rows["doc-1:sync"].folder).toBe("Old");
		});

		it("leaves a row alone when its tag is no longer mapped, it is not active, or it already carries a folder", () => {
			const stored = {
				tagFolderMap: { sync: "Tagged" },
				syncIndex: {
					rootHash: "root",
					mappings: mappingFingerprint({ sync: "Tagged" }),
					rows: {
						"doc-1:gone": row("Was/Alpha.md", "gone"),
						"doc-1:sync": { ...row("Elsewhere/Alpha.md"), status: "orphaned" },
						"doc-2:sync": { ...row("Elsewhere/Beta.md"), syncKey: "doc-2:sync", docId: "doc-2", folder: "Before" },
					},
				},
			};

			const data = migrateSettings(stored, ENV);

			expect(data.syncIndex.rows["doc-1:gone"].folder).toBeUndefined();
			expect(data.syncIndex.rows["doc-1:sync"].folder).toBeUndefined();
			expect(data.syncIndex.rows["doc-2:sync"].folder).toBe("Before");
		});
	});

	it("does not hand two installs the same syncIndex object", () => {
		// `onVaultRename` writes into `data.syncIndex.rows` in place. Handing a fresh install the
		// module-level EMPTY_SYNC_INDEX itself means one install's rename can be seen by the next --
		// in production a small blast radius, in a test run a shared-state hazard across whole files.
		const first = migrateSettings(null, ENV);
		const second = migrateSettings(null, ENV);

		first.syncIndex.rows["doc/1"] = { note: "x" } as never;

		expect(second.syncIndex.rows).toEqual({});
	});

	it("does not alias the defaults it spread from either", () => {
		const data = migrateSettings(null, ENV);
		data.autoSync.enabled = true;
		data.licence.key = "leaked";
		data.vaultSend.folder = "leaked";

		expect(DEFAULT_AUTO_SYNC.enabled).toBe(false);
		expect(NO_LICENCE.key).toBeNull();
		expect(DEFAULT_DATA.vaultSend.folder).toBe("Obsidian");
	});
});
