import { readFileSync } from "node:fs";
import type { Content, Entry } from "rmapi-js";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { HandOver } from "./hand-over";
import type { NoteStore } from "./note-builder";
import { EMPTY_SYNC_INDEX, runSync, type SyncDeps, type SyncIndex } from "./sync-engine";
import { TagRouter } from "./tag-router";
import type { ZoteroNoteParts } from "./zotero-sync";

// The real engine and a plugin turned off while Zotero's pass runs: after the note is written, before
// its row is saved. That pass can wait for a dialog, so it is by far the widest moment of the kind.
// `unload-mid-run.test.ts` holds the plugin's side of it.

const INK = new Uint8Array(readFileSync("./test-fixtures/rmv6/notebook-with-image.rm"));

async function sourcePdf(): Promise<Uint8Array> {
	const doc = await PDFDocument.create();
	doc.addPage([100, 100]).drawRectangle({ x: 0, y: 0, width: 100, height: 100 });
	return await doc.save();
}

/** One tagged PDF; `version` is what moves when the document is edited on the tablet. */
async function apiAt(version: string): Promise<SyncDeps["api"]> {
	const pdf = await sourcePdf();
	const entry = { id: "doc-1", hash: `doc-${version}`, visibleName: "Prompting", lastModified: "1000", pinned: false, parent: "", type: "DocumentType", fileType: "pdf", lastOpened: "0", tags: [{ name: "sync", timestamp: 0 }] };
	const page = { id: "p0", idx: { timestamp: "1:1", value: "a" }, redir: { timestamp: "1:1", value: 0 } };
	const content = { fileType: "pdf", pageCount: 1, cPages: { lastOpened: { timestamp: "1:1", value: "" }, original: { timestamp: "1:1", value: 0 }, uuids: null, pages: [page] } };
	return {
		listItems: async () => [entry as unknown as Entry],
		getContent: async () => content as unknown as Content,
		getPdf: async () => pdf,
		raw: {
			getRootHash: async () => [`root-${version}`, 1, 4],
			getEntries: async () => ({ entries: [{ id: "doc-1/p0.rm", hash: `page-${version}`, type: 0, subfiles: 0, size: 0 }] }),
			getHash: async () => INK,
		},
	} as unknown as SyncDeps["api"];
}

/** A vault and a `data.json` that outlive each instance of the plugin. */
function vault() {
	const files = new Map<string, string>();
	let saved: SyncIndex = EMPTY_SYNC_INDEX;
	const store: NoteStore = {
		read: async (path) => files.get(path) ?? null,
		exists: async (path) => files.has(path),
		ensureFolder: async () => undefined,
		write: async (path, content) => void files.set(path, content),
		move: async () => undefined,
	};
	/** One sync by an instance of its own, turned off during Zotero's pass when `cut`. */
	const sync = async (version: string, cut = false) => {
		const handOver = new HandOver({});
		const save = async (index: SyncIndex) => {
			if (handOver.mayWrite()) saved = structuredClone(index);
			handOver.rowsSaved();
		};
		const result = await runSync(
			{
				api: await apiAt(version),
				tagRouter: new TagRouter({ sync: "Notes" }),
				marginNotes: false,
				now: () => "2026-12-28T00:00:00.000Z",
				noteStore: handOver.guard(store),
				attachmentStore: { ensureFolder: async () => undefined, writeBinary: async () => undefined },
				ocrBackend: { id: "off", metered: false, keepsSigns: "none", fingerprint: "test", recognize: async () => ({ status: "skipped", text: "", confidence: null, pages: null }) },
				shouldStop: () => handOver.unloaded,
				saveIndex: save,
				zotero: {
					run: async () => {
						if (cut) handOver.unload();
						return { line: `Zotero: ${version}`, links: {}, keys: {}, notices: [] } as unknown as ZoteroNoteParts;
					},
				},
			} as unknown as SyncDeps,
			structuredClone(saved),
		);
		await save(result.index);
		return result;
	};
	return { files, sync };
}

describe("a plugin turned off between a note and its row", () => {
	it("leaves one note, not two, when the note was new", async () => {
		const { files, sync } = vault();
		await sync("1", true);
		await sync("1");

		expect([...files.keys()]).toEqual(["Notes/Prompting.md"]);
	});

	it("leaves a note the next syncs still update, when it was there before", async () => {
		const { files, sync } = vault();
		await sync("1");
		await sync("2", true);
		const next = await sync("3");

		expect(next.editedNotesSkipped).toBe(0);
		expect(files.get("Notes/Prompting.md")).toContain("Zotero: 3");
	});
});
