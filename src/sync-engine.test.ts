import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { PDFArray, PDFDocument, PDFName, type PDFRawStream } from "pdf-lib";
import type { Content, CPages, DocumentContent, Entry, ItemRef, Metadata } from "rmapi-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pageOf, stroke } from "../tests/support/crossed-dot-page";
import type { AttachmentStore } from "./attachment-writer";
import { buildDigest } from "./digest-pipeline";
import { blockHashOf, extractManagedBlock, type NoteStore, type OcrStatus } from "./note-builder";
import { formatLocalMinute } from "./frontmatter";
import { remapRows } from "./note-rename";
import type { OcrBackend, OcrPageResult, OcrResult, SignKeeping } from "./ocr-backend";
import type { PagePrint } from "./pdf-print";
import { RM_1_2 } from "./pdf-renderer";
import type { PdfPageText, PdfTextDocument } from "./pdf-text";
import { encodeGrayscalePng } from "./png-encoder";
import { parseRmV6, type RmLayer, type RmPage } from "./rm-parser";
import { isDocumentText } from "./scene-text";
import { Platform } from "obsidian";
import { digestId, NOT_TRANSCRIBED } from "./digest-builder";
import { md5Hex } from "./file-md5";
import type { ZoteroNoteParts, ZoteroPass, ZoteroUnit } from "./zotero-sync";
import { readEpubBook } from "./epub-text";
import type { BookSources } from "./readwise-book";
import type { ReadwiseRecorder, ReadwiseUnit } from "./readwise-push";
import {
	collectHighlights,
	EMPTY_SYNC_INDEX,
	invalidateRenders,
	invalidateRows,
	LEGACY_OCR_RETRY,
	markLegacyOcrLosses,
	pendingOcrRetries,
	notebookSyncKey,
	pageSyncKey,
	planActionsReRead,
	RENDER_VERSION,
	renderNotes,
	reTranscribeAll,
	reTranscribeNote,
	runSync,
	settleMarginNotesChoice,
	settleNotebookBackground,
	settleZoteroSwitches,
	type SyncApi,
	type SyncDeps,
	type SyncIndex,
	type SyncIndexRow,
	type SyncProgress,
} from "./sync-engine";
import { mappingFingerprint, TagRouter } from "./tag-router";
import { newTasks } from "./todoist-exchange";
import { transcriptFingerprint } from "./transcript-store";
import { OffOcrBackend } from "./off-ocr-backend";
import { addTextLayer, type LayerReader } from "./text-layer";
import { UnavailableOcrBackend, type VisionBatchResult, VisionOcrBackend } from "./vision-ocr-backend";
import { applySyncMarks, type StoredVaultSends } from "./vault-sends";
import { actionsOn, type ActionsSettings, DEFAULT_ACTIONS_HEADING, DEFAULT_SIGN_TABLE, type SignRow } from "./actions";
import type { Entitlement } from "./licence-state";

// The real pipeline runs in every test but one: every partial failure inside it is deliberately
// caught, so a build that *throws* -- which the sync engine still has to survive -- can only be
// staged from outside. The spy delegates to the real implementation until a test says otherwise.
vi.mock("./digest-pipeline", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./digest-pipeline")>();
	return { ...actual, buildDigest: vi.fn(actual.buildDigest) };
});

// Which notebook pages count as a document is measured from the typed text itself and has its own
// tests (`scene-text.test.ts`). Here it is a switch, so a notebook can be put on either path without
// a fixture carrying a `root_text` block: what these tests are about is which path the engine takes.
vi.mock("./scene-text", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./scene-text")>();
	return { ...actual, isDocumentText: vi.fn(actual.isDocumentText) };
});

// Every fixture with typed text also has ink anchored to it, so a page whose typed text is all that
// sets it apart is staged by dropping the anchor groups -- the parse of a page whose nodes carry none.
vi.mock("./rm-parser", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./rm-parser")>();
	return { ...actual, parseRmV6: vi.fn(actual.parseRmV6) };
});

// A book's OPF is read from a real archive in `epub-text.test.ts`. Here it is whatever a test says, so a
// fixture need not be a zip; it delegates to the real reader until a test says otherwise.
vi.mock("./epub-text", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./epub-text")>();
	return { ...actual, readEpubBook: vi.fn(actual.readEpubBook) };
});

// Laying the layer fails only on a PDF pdf-lib cannot load, and the sync renders its PDFs itself. The
// spy stages that failure; it delegates to the real implementation until a test says otherwise.
vi.mock("./text-layer", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./text-layer")>();
	return { ...actual, addTextLayer: vi.fn(actual.addTextLayer) };
});

const FIXTURE_PATH = "./test-fixtures/rmv6/normal-a-stroke-2-layers.rm";
const PAGE_BYTES = new Uint8Array(readFileSync(FIXTURE_PATH));
/** A v6 page file with nothing after its header: what a page whose layers were all deleted parses to -- no strokes, no highlights, no text. */
const BLANK_PAGE_BYTES = new TextEncoder().encode("reMarkable .lines file, version=6          ");
// A page whose nodes carry no anchor, so nothing about it is placed -- unlike FIXTURE_PATH, whose two
// group nodes are anchored to its typed text.
const UNANCHORED_PAGE_BYTES = new Uint8Array(readFileSync("./test-fixtures/rmv6/color-and-tool-v3.14.4.rm"));
/** A page carrying two typed-text highlights, for the shrink warning. */
const HIGHLIGHTED_PAGE_BYTES = new Uint8Array(readFileSync("./test-fixtures/rmv6/cape-marrow-typed-highlights.rm"));
/** A page that shows one picture, and the bytes of a picture -- neither is in the other, as on the device. */
const PAGE_WITH_IMAGE_BYTES = new Uint8Array(readFileSync("./test-fixtures/rmv6/notebook-with-image.rm"));
const PICTURE_BYTES = encodeGrayscalePng({ width: 4, height: 2, pixels: new Uint8Array(8).fill(128) });
const NOW = "2026-01-01T00:00:00.000Z";

function documentEntry(overrides: Partial<Entry> = {}): Entry {
	return {
		id: "doc-1",
		hash: "hash-1",
		visibleName: "Notebook",
		lastModified: "1000",
		pinned: false,
		parent: "",
		type: "DocumentType",
		fileType: "notebook",
		lastOpened: "0",
		...overrides,
	} as Entry;
}

function collectionEntry(overrides: Partial<Entry> = {}): Entry {
	return {
		id: "folder-1",
		hash: "hash-folder-1",
		visibleName: "Folder",
		lastModified: "1000",
		pinned: false,
		parent: "",
		type: "CollectionType",
		...overrides,
	} as Entry;
}

function documentContent(overrides: Partial<Content> = {}): Content {
	return {
		coverPageNumber: 0,
		documentMetadata: {},
		extraMetadata: {},
		fileType: "notebook",
		fontName: "",
		lineHeight: -1,
		orientation: "portrait",
		pageCount: 1,
		textAlignment: "",
		textScale: 1,
		...overrides,
	} as Content;
}

function cPages(pageIds: string[]): DocumentContent["cPages"] {
	return {
		lastOpened: { timestamp: "1:1", value: "" },
		original: { timestamp: "1:1", value: 0 },
		uuids: null,
		pages: pageIds.map((id, i) => ({ id, idx: { timestamp: "1:1", value: String.fromCharCode(97 + i) } })),
	};
}

/**
 * cPages carrying per-page `deleted` / `redir` markers -- for PDF-backed docs (redir = source page)
 * and deletion cases. `deleted` is the marker's numeric CRDT value: 1 deleted, 0 present-but-live.
 *
 * `idx` overrides the CRDT position, which otherwise follows array order. That default is why the
 * engine's `.sort()` by `idx` was a no-op in every one of the repo's fixtures: array order and idx
 * order agreed everywhere, so deleting the sort changed nothing anywhere (gap G05). A page moved in
 * the device's page overview is exactly the case where they disagree.
 */
function cPagesWith(pages: { id: string; deleted?: number; redir?: number; idx?: string }[]): CPages {
	return {
		lastOpened: { timestamp: "1:1", value: "" },
		original: { timestamp: "1:1", value: 0 },
		uuids: null,
		pages: pages.map((page, i) => ({
			id: page.id,
			idx: { timestamp: "1:1", value: page.idx ?? String.fromCharCode(97 + i) },
			...(page.deleted !== undefined ? { deleted: { timestamp: "1:1", value: page.deleted } } : {}),
			...(page.redir !== undefined ? { redir: { timestamp: "1:1", value: page.redir } } : {}),
		})),
	};
}

/** A source PDF with the given per-page [width, height] sizes; each page gets a content stream so it can be embedded. */
async function makeSourcePdf(sizes: [number, number][]): Promise<Uint8Array> {
	const doc = await PDFDocument.create();
	for (const [w, h] of sizes) {
		const page = doc.addPage([w, h]);
		page.drawRectangle({ x: 0, y: 0, width: w, height: h });
	}
	return doc.save();
}

/** The bytes handed to the attachment store's `writeBinary` for a given attachment path, loaded back. */
async function embeddedPdf(store: AttachmentStore, path: string): Promise<PDFDocument> {
	const call = (store.writeBinary as ReturnType<typeof vi.fn>).mock.calls.find((c) => c[0] === path);
	if (!call) throw new Error(`no attachment written at ${path}`);
	return PDFDocument.load(call[1]);
}

async function embeddedPageCount(store: AttachmentStore, path: string): Promise<number> {
	return (await embeddedPdf(store, path)).getPageCount();
}

interface FakeApiOptions {
	rootHash: string;
	entries: Entry[];
	contentById?: Record<string, Content>;
	metadataById?: Record<string, Metadata>;
	pageHashesByDoc?: Record<string, Record<string, string>>;
	/** Pictures in a page's own folder, `docId -> pageId -> fileName -> hash`, as the device's index lists them. */
	pageImagesByDoc?: Record<string, Record<string, Record<string, string>>>;
	/** Raw source-PDF bytes returned by `getPdf`, keyed by doc id -- for PDF-backed docs. */
	sourcePdfByDoc?: Record<string, Uint8Array>;
}

function fakeApi(opts: FakeApiOptions): SyncApi & {
	listItems: ReturnType<typeof vi.fn>;
	getContent: ReturnType<typeof vi.fn>;
	getMetadata: ReturnType<typeof vi.fn>;
	getPdf: ReturnType<typeof vi.fn>;
	raw: { getRootHash: ReturnType<typeof vi.fn>; getEntries: ReturnType<typeof vi.fn>; getHash: ReturnType<typeof vi.fn> };
} {
	return {
		listItems: vi.fn().mockResolvedValue(opts.entries),
		getPdf: vi.fn(async ({ id }: ItemRef) => {
			const pdf = opts.sourcePdfByDoc?.[id];
			if (!pdf) throw new Error(`no source pdf for ${id}`);
			return pdf;
		}),
		getContent: vi.fn(async ({ id }: ItemRef) => {
			const content = opts.contentById?.[id];
			if (!content) throw new Error(`no content for ${id}`);
			return content;
		}),
		getMetadata: vi.fn(
			async ({ id }: ItemRef) =>
				opts.metadataById?.[id] ??
				({ lastModified: "0", parent: "", pinned: false, type: "DocumentType", visibleName: "x" } as Metadata),
		),
		raw: {
			getRootHash: vi.fn().mockResolvedValue([opts.rootHash, 1, 4]),
			getEntries: vi.fn(async ({ id: docId }: ItemRef) => {
				const pageHashes = opts.pageHashesByDoc?.[docId] ?? {};
				const images = Object.entries(opts.pageImagesByDoc?.[docId] ?? {}).flatMap(([pageId, files]) =>
					Object.entries(files).map(([fileName, hash]) => ({ id: `${docId}/${pageId}/${fileName}`, hash })),
				);
				return {
					entries: [
						...Object.entries(pageHashes).map(([pageId, hash]) => ({ id: `${docId}/${pageId}.rm`, hash })),
						...images,
					].map((entry) => ({ ...entry, type: 0 as const, subfiles: 0, size: 0 })),
				};
			}),
			getHash: vi.fn().mockResolvedValue(PAGE_BYTES),
		},
	};
}

function fakeNoteStore(): NoteStore & { write: ReturnType<typeof vi.fn>; move: ReturnType<typeof vi.fn> } {
	const files: Record<string, string> = {};
	return {
		read: vi.fn(async (path: string) => files[path] ?? null),
		// Exact-match on purpose. This double is a map, not a filesystem, so it has no case folding
		// to model -- and keeping it exact is what shows that the switch from `read` to `exists`
		// changed nothing anywhere the two agree. Where they disagree is `vault-stores.test.ts`.
		exists: vi.fn(async (path: string) => path in files),
		write: vi.fn(async (path: string, content: string) => {
			files[path] = content;
		}),
		move: vi.fn(async (fromPath: string, toPath: string) => {
			if (fromPath in files) {
				files[toPath] = files[fromPath];
				delete files[fromPath];
			}
		}),
		ensureFolder: vi.fn().mockResolvedValue(undefined),
	};
}

function fakeAttachmentStore(): AttachmentStore {
	return {
		ensureFolder: vi.fn().mockResolvedValue(undefined),
		writeBinary: vi.fn().mockResolvedValue(undefined),
	};
}

/**
 * A backend that never actually transcribes, matching pre-OCR-wiring test expectations unless a test
 * overrides it.
 *
 * `pages` defaults to null -- no per-page information, the shape `off` and every pre-page-anchoring
 * backend return -- so a test that says nothing about pages keeps asserting the flat transcript it
 * always did. Tests that care about page anchoring pass `pages` explicitly.
 */
function fakeOcrBackend(result: Omit<OcrResult, "pages"> & { pages?: OcrPageResult[] | null } = { status: "skipped", text: "", confidence: null }): OcrBackend {
	const full: OcrResult = { pages: null, ...result };
	return {
		id: "vision",
		metered: false,
		keepsSigns: "none",
		fingerprint: "test-backend",
		// Honours the same empty-list contract every real backend has (`vision-ocr-backend.ts:90`):
		// nothing in, `skipped` out, no work done. The sync engine leans on it to keep a PDF unit from
		// being transcribed a second time over its whole scene, and a fake that answered anyway would
		// hide exactly the regression these tests are here to catch.
		recognize: vi.fn(async (pages: RmPage[]): Promise<OcrResult> => (pages.length === 0 ? { status: "skipped", pages: [], text: "", confidence: null } : full)),
	};
}

/** A backend that answers per page, as every shipped one does -- which is what page-anchors a transcript. */
function perPageOcrBackend(text = "handwriting"): OcrBackend {
	return {
		id: "vision",
		metered: false,
		keepsSigns: "none",
		fingerprint: "test-backend",
		recognize: vi.fn(
			async (pages: RmPage[]): Promise<OcrResult> => ({
				status: pages.length === 0 ? "skipped" : "ok",
				pages: pages.map(() => ({ status: "ok" as const, text })),
				text: pages.map(() => text).join("\n\n"),
				confidence: null,
			}),
		),
	};
}

/** A backend that reads every page it is handed and finds nothing on any of them -- per page, as a shipped one answers. */
function emptyPerPageOcrBackend(): OcrBackend {
	return {
		id: "vision",
		metered: false,
		keepsSigns: "none",
		fingerprint: "test-backend",
		recognize: vi.fn(
			async (pages: RmPage[]): Promise<OcrResult> => ({
				status: "ok",
				pages: pages.map(() => ({ status: "skipped" as const, text: "" })),
				text: "",
				confidence: null,
			}),
		),
	};
}

/** Apple Vision on Windows: the backend never looked at a page, so it has nothing per page to say. */
function unavailableOcrBackend(): OcrBackend {
	return { id: "vision", metered: false, keepsSigns: "none", fingerprint: "test-backend", recognize: vi.fn(async (): Promise<OcrResult> => ({ status: "unavailable", pages: null, text: "", confidence: null })) };
}

/** A backend that is available and still produces nothing -- the case that used to vanish into console.warn. */
function throwingOcrBackend(): OcrBackend {
	return { id: "vision", metered: false, keepsSigns: "none", fingerprint: "test-backend", recognize: vi.fn().mockRejectedValue(new Error("vision blew up")) };
}

/**
 * A backend that answers the pages it is handed in order: a string is that page read, `null` a page
 * that failed -- the shape a cut-off or refused answer leaves behind. It stands for the downloaded model
 * and keeps the signs it keeps (measured, the managed 8B's value) unless the test declares another value.
 */
function scriptedPageBackend(answers: (string | null)[], keepsSigns: SignKeeping = "measured"): OcrBackend {
	return {
		id: "local",
		metered: false,
		keepsSigns,
		fingerprint: "test-backend",
		recognize: vi.fn(async (pages: RmPage[]): Promise<OcrResult> => {
			const results = pages.map((_, index) => {
				const answer = answers[index] ?? null;
				return answer === null ? { status: "failed" as const, text: "" } : { status: "ok" as const, text: answer };
			});
			const failed = results.some((result) => result.status === "failed");
			return {
				status: results.some((result) => result.status === "ok") ? "ok" : "failed",
				pages: results,
				text: results.map((result) => result.text).filter((text) => text !== "").join("\n\n"),
				confidence: null,
				warnings: failed ? ["a page was cut off"] : [],
			};
		}),
	};
}

function baseDeps(api: SyncApi, tagFolderMap: Record<string, string>) {
	return {
		api,
		tagRouter: new TagRouter(tagFolderMap),
		noteStore: fakeNoteStore(),
		attachmentStore: fakeAttachmentStore(),
		ocrBackend: fakeOcrBackend(),
		// On, so the digest tests below exercise the whole pipeline. The shipped default is off (F20)
		// and `runSync` honours it when the caller says nothing -- pinned by its own test.
		marginNotes: true,
		now: () => NOW,
	};
}

type WorkingProgress = Extract<SyncProgress, { phase: "working" }>;
type ScanningProgress = Extract<SyncProgress, { phase: "scanning" }>;

/** Every `working` message a run emitted, in order. */
function workingMessages(onProgress: ReturnType<typeof vi.fn>): WorkingProgress[] {
	return (onProgress.mock.calls.map((call) => call[0]) as SyncProgress[]).filter(
		(progress): progress is WorkingProgress => progress.phase === "working",
	);
}

function scanningMessages(onProgress: ReturnType<typeof vi.fn>): ScanningProgress[] {
	return (onProgress.mock.calls.map((call) => call[0]) as SyncProgress[]).filter(
		(progress): progress is ScanningProgress => progress.phase === "scanning",
	);
}

/** A backend that ticks more often than it was handed pages -- a rate-limit retry, or a rescue pass. */
function overTickingOcrBackend(ticksPerPage: number): OcrBackend {
	return {
		id: "vision",
		metered: false,
		keepsSigns: "none",
		fingerprint: "test-backend",
		recognize: vi.fn(async (pages: RmPage[], onPage?: () => void): Promise<OcrResult> => {
			for (const _page of pages) for (let i = 0; i < ticksPerPage; i++) onPage?.();
			return { status: "ok", pages: pages.map(() => ({ status: "ok" as const, text: "x" })), text: "x", confidence: null };
		}),
	};
}

/** A backend that reports each page as it finishes -- what the local model and the LLM backends do. */
function tickingOcrBackend(): OcrBackend {
	return {
		id: "vision",
		metered: false,
		keepsSigns: "none",
		fingerprint: "test-backend",
		recognize: vi.fn(async (pages: RmPage[], onPage?: () => void): Promise<OcrResult> => {
			for (const _page of pages) onPage?.();
			return { status: "ok", pages: pages.map(() => ({ status: "ok" as const, text: "x" })), text: "x", confidence: null };
		}),
	};
}

describe("runSync progress", () => {
	/** One tagged three-page notebook, and one untagged document the sync walks past. */
	function twoDocs() {
		return fakeApi({
			rootHash: "root-1",
			entries: [
				documentEntry({ id: "doc-1", hash: "hash-1", visibleName: "First", tags: [{ name: "sync", timestamp: 0 }] }),
				documentEntry({ id: "doc-2", hash: "hash-2", visibleName: "Second" }),
			],
			contentById: {
				"doc-1": documentContent({ cPages: cPages(["page-a", "page-b", "page-c"]) }),
				"doc-2": documentContent({ cPages: cPages(["page-x"]) }),
			},
			pageHashesByDoc: { "doc-1": { "page-a": "ha", "page-b": "hb", "page-c": "hc" }, "doc-2": { "page-x": "hx" } },
		});
	}

	// The whole point of the rebuild: the old counter was the walk position through every document on
	// the device, so it raced through the ones nothing happens to and then sat still on the one that
	// mattered.
	it("counts the pages it will really work on, not the documents it walks past", async () => {
		const onProgress = vi.fn();

		await runSync({ ...baseDeps(twoDocs(), { sync: "Target" }), onProgress }, EMPTY_SYNC_INDEX);

		expect(workingMessages(onProgress).at(-1)).toEqual({
			phase: "working",
			done: 3,
			total: 3,
			document: "First",
			tag: "sync",
			step: "writing",
			unitDone: 3,
			unitTotal: 3,
		});
	});

	// Otherwise the user watches a spinner while the counting is counted, with nothing to say how long
	// that will take either.
	it("reports the scan's own counter before the bar can start", async () => {
		const onProgress = vi.fn();

		await runSync({ ...baseDeps(twoDocs(), { sync: "Target" }), onProgress }, EMPTY_SYNC_INDEX);

		const scans = scanningMessages(onProgress);
		expect(scans[0]).toEqual({ phase: "scanning", checked: 0, candidates: 0 }); // before the root-hash gate
		expect(scans[1]).toEqual({ phase: "scanning", checked: 0, candidates: 2 }); // no document reached yet
		expect(scans.at(-1)).toEqual({ phase: "scanning", checked: 2, candidates: 2, document: expect.any(String) });
	});

	/**
	 * Several documents are open at once, so `checked` can stand still for a long time while they are
	 * fetched -- long enough to read as a hang. The name is reported when a document is *begun*,
	 * which is the only part that keeps moving in the meantime.
	 */
	it("names the document it reached, before that document is finished", async () => {
		const onProgress = vi.fn();

		await runSync({ ...baseDeps(twoDocs(), { sync: "Target" }), onProgress }, EMPTY_SYNC_INDEX);

		const named = scanningMessages(onProgress).filter((progress) => progress.document !== undefined);
		expect(named[0]).toMatchObject({ checked: 0 }); // reported before its own count advanced
		expect(new Set(named.map((progress) => progress.document))).toEqual(new Set(["First", "Second"]));
	});

	it("reports scanning even when the root-hash gate returns early", async () => {
		const api = fakeApi({ rootHash: "root-1", entries: [documentEntry()] });
		const onProgress = vi.fn();
		const deps = { ...baseDeps(api, { sync: "Target" }), onProgress };

		await runSync(deps, { rootHash: "root-1", mappings: mappingFingerprint({ sync: "Target" }), rows: {} });

		expect(onProgress.mock.calls.map((call) => call[0])).toEqual([{ phase: "scanning", checked: 0, candidates: 0 }]);
	});

	// A notebook with two mapped tags is written twice over the same pages, and really does render and
	// transcribe them twice -- there is no cache between the tags. The bar tracks time spent.
	it("counts a notebook's pages once per mapped tag", async () => {
		const api = fakeApi({
			rootHash: "root-1",
			entries: [documentEntry({ hash: "hash-1", tags: [{ name: "sync", timestamp: 0 }, { name: "review", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a", "page-b", "page-c"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "ha", "page-b": "hb", "page-c": "hc" } },
		});
		const onProgress = vi.fn();

		await runSync({ ...baseDeps(api, { sync: "A", review: "B" }), onProgress }, EMPTY_SYNC_INDEX);

		expect(workingMessages(onProgress).at(-1)).toMatchObject({ done: 6, total: 6 });
	});

	/**
	 * The assertion that catches a scan which drifted from the run. Every unit kind in one fixture: a
	 * notebook under two tags, a tagged page, and a document that produces nothing at all.
	 */
	it("never goes backwards, and ends exactly on the scanned total", async () => {
		const api = fakeApi({
			rootHash: "root-1",
			entries: [
				documentEntry({ id: "doc-1", hash: "hash-1", visibleName: "First", tags: [{ name: "sync", timestamp: 0 }, { name: "review", timestamp: 0 }] }),
				documentEntry({ id: "doc-2", hash: "hash-2", visibleName: "Second" }),
			],
			contentById: {
				"doc-1": documentContent({
					cPages: cPages(["page-a", "page-b", "page-c"]),
					pageTags: [{ name: "todo", timestamp: 0, pageId: "page-b" }],
				}),
				"doc-2": documentContent({ cPages: cPages(["page-x"]) }),
			},
			pageHashesByDoc: { "doc-1": { "page-a": "ha", "page-b": "hb", "page-c": "hc" }, "doc-2": { "page-x": "hx" } },
		});
		const onProgress = vi.fn();

		await runSync({ ...baseDeps(api, { sync: "A", review: "B", todo: "T" }), onProgress, ocrBackend: tickingOcrBackend() }, EMPTY_SYNC_INDEX);

		const done = workingMessages(onProgress).map((progress) => progress.done);
		expect(done).toEqual([...done].sort((a, b) => a - b));
		// 3 pages x 2 notebook tags, plus the one tagged page.
		expect(workingMessages(onProgress).at(-1)).toMatchObject({ done: 7, total: 7 });
	});

	// Gap G39. Every progress test met `tickingOcrBackend`, which ticks exactly once per page it is
	// handed, so a bar that counts past its own total was unconstructible -- and removing the guard
	// passed all 996 tests. A backend that ticks more often is not exotic: a retry after a rate limit
	// and Vision's own rescue pass both read a page more than once.
	it("never counts past the total, however often a backend says a page is done", async () => {
		const onProgress = vi.fn();

		await runSync({ ...baseDeps(twoDocs(), { sync: "Target" }), onProgress, ocrBackend: overTickingOcrBackend(3) }, EMPTY_SYNC_INDEX);

		const working = workingMessages(onProgress);
		// A percentage past 100 makes the plugin look broken at exactly the moment it is nearly done,
		// and the status bar clamps its own bar -- so an over-count here would go unnoticed until the
		// number beside it read "4 of 3".
		expect(working.every((progress) => progress.done <= progress.total)).toBe(true);
		expect(working.at(-1)).toMatchObject({ done: 3, total: 3 });
	});

	it("moves the bar page by page when the backend can say so", async () => {
		const onProgress = vi.fn();

		await runSync({ ...baseDeps(twoDocs(), { sync: "Target" }), onProgress, ocrBackend: tickingOcrBackend() }, EMPTY_SYNC_INDEX);

		// The first is the sub-phase changing before a page is transcribed; then one per page.
		expect(workingMessages(onProgress).filter((progress) => progress.step === "transcribing").map((progress) => progress.done)).toEqual([0, 1, 2, 3]);
	});

	// Vision, `off`, and a reused transcript cannot report a page as it lands. The unit still has to
	// count for exactly its pages, or the bar stops short.
	it("counts a whole unit at once when the backend cannot report per page", async () => {
		const onProgress = vi.fn();

		await runSync({ ...baseDeps(twoDocs(), { sync: "Target" }), onProgress }, EMPTY_SYNC_INDEX);

		expect(workingMessages(onProgress).map((progress) => progress.done)).toEqual([0, 0, 3]);
	});

	// A page rendered during the scan is a page rendered twice: the fetch would be a cache hit, the
	// parse would not.
	it("renders nothing while it is only counting", async () => {
		const api = twoDocs();
		await runSync(baseDeps(api, { sync: "Target" }), EMPTY_SYNC_INDEX);

		expect(api.raw.getHash).toHaveBeenCalledTimes(3); // the notebook's three pages, once each
	});

	it("skips a document the scan could not read, and reports it once", async () => {
		const api = fakeApi({
			rootHash: "root-1",
			entries: [
				documentEntry({ id: "doc-1", hash: "hash-1", visibleName: "First", tags: [{ name: "sync", timestamp: 0 }] }),
				documentEntry({ id: "doc-2", hash: "hash-2", visibleName: "Second", tags: [{ name: "sync", timestamp: 0 }] }),
			],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) }, // doc-2 has none
			pageHashesByDoc: { "doc-1": { "page-a": "ha" } },
		});
		const onProgress = vi.fn();

		const result = await runSync({ ...baseDeps(api, { sync: "Target" }), onProgress }, EMPTY_SYNC_INDEX);

		expect(result.documentsSkipped).toBe(1);
		expect(result.skipErrors).toEqual([expect.stringContaining('failed to read "Second"')]);
		expect(api.getContent.mock.calls.filter((call) => (call[0] as ItemRef).id === "doc-2")).toHaveLength(1);
		expect(workingMessages(onProgress).at(-1)).toMatchObject({ done: 1, total: 1 });
	});

	// The denominator is fixed when the scan ends, so anything that drops out afterwards counts as
	// done. The failure is in the run's own report; the bar does not have to carry it as well.
	it("fills the bar for a unit that failed to render", async () => {
		const api = twoDocs();
		api.raw.getHash.mockRejectedValue(new Error("page fetch failed"));
		const onProgress = vi.fn();

		const result = await runSync({ ...baseDeps(api, { sync: "Target" }), onProgress }, EMPTY_SYNC_INDEX);

		expect(result.notesWritten).toBe(0);
		expect(workingMessages(onProgress).at(-1)).toMatchObject({ done: 3, total: 3, step: "writing" });
	});

	it("leaves a note the user edited out of the denominator", async () => {
		const first = { ...baseDeps(twoDocs(), { sync: "Target" }), ocrBackend: fakeOcrBackend({ status: "ok", text: "misread", confidence: null }) };
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		const path = synced.index.rows[notebookSyncKey("doc-1", "sync")].notePath;
		await first.noteStore.write(path, (await first.noteStore.read(path))!.replace("## Transcript", "## Transcript\nby hand"));

		// A device-side change, so the document is reopened and the unit is reached at all.
		const changed = twoDocs();
		changed.listItems.mockResolvedValue([
			documentEntry({ id: "doc-1", hash: "hash-9", visibleName: "First", tags: [{ name: "sync", timestamp: 0 }] }),
		]);
		changed.raw.getRootHash.mockResolvedValue(["root-9", 1, 4]);
		const onProgress = vi.fn();

		const result = await runSync({ ...baseDeps(changed, { sync: "Target" }), noteStore: first.noteStore, onProgress }, synced.index);

		expect(result.editedNotesSkipped).toBe(1);
		expect(workingMessages(onProgress)).toEqual([]); // nothing to write, so no bar at all
	});

	it("emits no working message when there is nothing to do", async () => {
		const api = fakeApi({
			rootHash: "root-1",
			entries: [documentEntry({ id: "doc-1", hash: "hash-1" })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "ha" } },
		});
		const onProgress = vi.fn();

		await runSync({ ...baseDeps(api, { sync: "Target" }), onProgress }, EMPTY_SYNC_INDEX);

		expect(workingMessages(onProgress)).toEqual([]);
	});

	// Nothing has been written when the scan is stopped, so there is nothing to checkpoint -- but the
	// caller still has to hear that this run was stopped rather than finished.
	it("returns stopped, having written nothing, when the stop lands during the scan", async () => {
		const deps = { ...baseDeps(twoDocs(), { sync: "Target" }), shouldStop: () => true };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.stopped).toBe(true);
		expect(deps.noteStore.write).not.toHaveBeenCalled();
	});
});

describe("runSync", () => {

	it("root-hash gate: unchanged root hash performs zero fetches beyond the root-hash check", async () => {
		const api = fakeApi({ rootHash: "root-1", entries: [documentEntry()] });
		const previousIndex: SyncIndex = { rootHash: "root-1", mappings: mappingFingerprint({ sync: "Target" }), rows: {} };
		const deps = baseDeps(api, { sync: "Target" });

		const result = await runSync(deps, previousIndex);

		expect(result.notesWritten).toBe(0);
		expect(result.index).toBe(previousIndex);
		// No listing, so nothing to say about what is on the tablet: the Zotero links keep what they know.
		expect(result.documentIds).toBeNull();
		expect(api.raw.getRootHash).toHaveBeenCalledTimes(1);
		expect(api.listItems).not.toHaveBeenCalled();
		expect(api.getContent).not.toHaveBeenCalled();
	});

	// Gap G05. Every fixture in this repo builds `cPages` with `idx` in array order, so the engine's
	// `.sort()` by `idx` was a no-op in all 123 tests -- deleting it entirely passed the suite. A page
	// dragged in the device's page overview is precisely where the two orders part.
	//
	// If it shipped: the wrong page of the embedded PDF, the wrong number in every transcript heading
	// and every `#page=` anchor -- for a notebook the user reordered themselves and will never think
	// to check.
	it("follows the order the device holds, not the order the pages arrived in", async () => {
		// Written first, second, third; then dragged so that the third page sits at the front.
		const content = documentContent({
			cPages: cPagesWith([
				{ id: "page-first", idx: "b" },
				{ id: "page-second", idx: "c" },
				{ id: "page-moved", idx: "a" },
			]),
		});
		const api = fakeApi({
			rootHash: "root-reordered",
			entries: [documentEntry({ tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": content },
			pageHashesByDoc: { "doc-1": { "page-first": "hash-first", "page-second": "hash-second", "page-moved": "hash-moved" } },
		});
		const deps = baseDeps(api, { sync: "Target" });

		await runSync(deps, EMPTY_SYNC_INDEX);

		// The sequence of pages the engine asks the device for *is* the order it settled on.
		const fetched = api.raw.getHash.mock.calls.map((call) => (call[0] as ItemRef).id);
		expect(fetched).toEqual(["doc-1/page-moved.rm", "doc-1/page-first.rm", "doc-1/page-second.rm"]);
	});

	it("root-hash gate: a mapping change re-scans even though the root hash is unchanged", async () => {
		const entry = documentEntry({ tags: [{ name: "sync", timestamp: 0 }] });
		const content = documentContent({ cPages: cPages(["page-a"]) });
		const api = fakeApi({
			rootHash: "root-1",
			entries: [entry],
			contentById: { "doc-1": content },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		// The last sync ran with no mappings at all: it saved the root hash and zero rows. The user
		// then mapped a tag in settings; nothing changed on the device, so the root hash is the same.
		const previousIndex: SyncIndex = { rootHash: "root-1", mappings: mappingFingerprint({}), rows: {} };
		const deps = baseDeps(api, { sync: "Target" });

		const result = await runSync(deps, previousIndex);

		expect(result.notesWritten).toBe(1);
		expect(result.index.mappings).toBe(mappingFingerprint({ sync: "Target" }));
		// The run listed, and says so: every document the listing found, for the Zotero links to judge by.
		expect(result.documentIds).toEqual(["doc-1"]);
	});

	it("self-heals: recreates a note the user deleted by hand, even though the root hash is unchanged", async () => {
		const entry = documentEntry({ hash: "hash-1", tags: [{ name: "sync", timestamp: 0 }] });
		const content = documentContent({ cPages: cPages(["page-a"]) });
		const api = fakeApi({
			rootHash: "root-1",
			entries: [entry],
			contentById: { "doc-1": content },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const previousIndex: SyncIndex = {
			rootHash: "root-1", // unchanged since the last sync -- nothing moved on the device
			mappings: mappingFingerprint({ sync: "Target" }), // unchanged too -- only the missing note reopens the gate
			rows: {
				[notebookSyncKey("doc-1", "sync")]: {
					syncKey: notebookSyncKey("doc-1", "sync"),
					docId: "doc-1",
					pageId: null,
					tag: "sync",
					entryHash: "hash-1",
					pageHash: null,
					notePath: "Target/Notebook.md",
					status: "active",
					syncedAt: "2025-12-01T00:00:00.000Z",
					renderVersion: RENDER_VERSION,
				},
			},
		};
		const deps = baseDeps(api, { sync: "Target" });
		// Note deliberately NOT seeded into the note store: simulates the user deleting it.

		const result = await runSync(deps, previousIndex);

		expect(result.notesWritten).toBe(1);
		expect(deps.noteStore.write).toHaveBeenCalledWith("Target/Notebook.md", expect.any(String));
		expect(result.index.rows[notebookSyncKey("doc-1", "sync")]).toMatchObject({
			notePath: "Target/Notebook.md",
			status: "active",
		});
	});

	it("does not touch an orphaned row's note just because it's missing -- only active rows self-heal", async () => {
		const api = fakeApi({ rootHash: "root-1", entries: [documentEntry({ hash: "hash-1" })] });
		const previousIndex: SyncIndex = {
			rootHash: "root-1",
			mappings: mappingFingerprint({ sync: "Target" }),
			rows: {
				[notebookSyncKey("doc-1", "sync")]: {
					syncKey: notebookSyncKey("doc-1", "sync"),
					docId: "doc-1",
					pageId: null,
					tag: "sync",
					entryHash: "hash-1",
					pageHash: null,
					notePath: "Target/Notebook.md",
					status: "orphaned",
					syncedAt: "2025-12-01T00:00:00.000Z",
				},
			},
		};
		const deps = baseDeps(api, { sync: "Target" });

		const result = await runSync(deps, previousIndex);

		expect(result.notesWritten).toBe(0);
		expect(result.index).toBe(previousIndex);
		expect(api.listItems).not.toHaveBeenCalled();
	});

	it("fetches the picture a page shows and draws it into the attachment", async () => {
		// The bytes of a picture are a file of their own in the page's folder, so a page that shows one
		// takes a second fetch -- and without it the attachment keeps the gap and puts nothing in it.
		const entry = documentEntry({ tags: [{ name: "sync", timestamp: 0 }] });
		const api = fakeApi({
			rootHash: "root-2",
			entries: [entry],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			pageImagesByDoc: { "doc-1": { "page-a": { "picture.png": "hash-picture" } } },
		});
		api.raw.getHash.mockImplementation(async ({ id }: ItemRef) => (id.endsWith(".rm") ? PAGE_WITH_IMAGE_BYTES : PICTURE_BYTES));
		const deps = baseDeps(api, { sync: "Target" });

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(api.raw.getHash).toHaveBeenCalledWith({ id: "doc-1/page-a/picture.png", hash: "hash-picture" });
		const written = (deps.attachmentStore.writeBinary as ReturnType<typeof vi.fn>).mock.calls.find(
			(call) => call[0] === "tagged-sync/attachments/doc-1.pdf",
		);
		// The XObject the picture became; its dictionary is written uncompressed.
		expect(new TextDecoder().decode(written![1])).toContain("/Image");
	});

	it("leaves a document for the next sync when nobody answers for its picture", async () => {
		// Drawn without it, the row counted as current, so the picture never came: nothing on the tablet changes.
		const api = fakeApi({
			rootHash: "root-2",
			entries: [documentEntry({ tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			pageImagesByDoc: { "doc-1": { "page-a": { "picture.png": "hash-picture" } } },
		});
		let line = "net::ERR_TIMED_OUT";
		api.raw.getHash.mockImplementation(async ({ id }: ItemRef) => {
			if (id.endsWith(".rm")) return PAGE_WITH_IMAGE_BYTES;
			if (line !== "") throw new Error(line);
			return PICTURE_BYTES;
		});
		const deps = baseDeps(api, { sync: "Target" });

		const cut = await runSync(deps, EMPTY_SYNC_INDEX);
		expect(cut.notesWritten).toBe(0);
		expect(cut.skipErrors.join("\n")).toContain("ERR_TIMED_OUT");

		// Nothing has changed on the tablet since: the root hash is the same.
		line = "";
		expect((await runSync(deps, cut.index)).notesWritten).toBe(1);

		// One the cloud answers for, and does not have, is still drawn without: it will not come later either.
		line = "failed reMarkable request: 404";
		expect((await runSync(baseDeps(api, { sync: "Target" }), EMPTY_SYNC_INDEX)).notesWritten).toBe(1);
	});

	it("reads a document again on the next sync when nobody answered for it, and one that is broken only when the tablet changes", async () => {
		// The connection drops after the listing. With the new root hash saved, the next sync said
		// "up to date" and the documents stayed out of the vault until something changed on the tablet.
		const api = fakeApi({
			rootHash: "root-2",
			entries: [documentEntry({ tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const read = api.getContent.getMockImplementation()!;
		const deps = baseDeps(api, { sync: "Target" });

		api.getContent.mockRejectedValue(new Error("net::ERR_INTERNET_DISCONNECTED"));
		const cut = await runSync(deps, EMPTY_SYNC_INDEX);
		expect(cut.documentsSkipped).toBe(1);
		api.getContent.mockImplementation(read);
		expect((await runSync(deps, cut.index)).notesWritten).toBe(1);

		api.getContent.mockRejectedValue(new Error("not a document"));
		const broken = await runSync(baseDeps(api, { sync: "Target" }), EMPTY_SYNC_INDEX);
		api.listItems.mockClear();
		await runSync(deps, broken.index);
		expect(api.listItems).not.toHaveBeenCalled();
	});

	it("creates one notebook-level note embedding all live pages in order", async () => {
		const entry = documentEntry({ tags: [{ name: "sync", timestamp: 0 }] });
		const content = documentContent({ cPages: cPages(["page-a", "page-b"]) });
		const api = fakeApi({
			rootHash: "root-2",
			entries: [entry],
			contentById: { "doc-1": content },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a", "page-b": "hash-b" } },
		});
		const deps = baseDeps(api, { sync: "Target" });

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.notesWritten).toBe(1);
		expect(deps.noteStore.write).toHaveBeenCalledTimes(1);
		const [path, written] = deps.noteStore.write.mock.calls[0];
		expect(path).toBe("Target/Notebook.md");
		expect(written).not.toContain("## Transcript"); // empty OCR result -> no empty heading
		expect(written).toContain("![[tagged-sync/attachments/doc-1.pdf]]");
		expect(api.raw.getHash).toHaveBeenCalledWith({ id: "doc-1/page-a.rm", hash: "hash-a" });
		expect(api.raw.getHash).toHaveBeenCalledWith({ id: "doc-1/page-b.rm", hash: "hash-b" });

		const syncKey = notebookSyncKey("doc-1", "sync");
		expect(result.index.rows[syncKey]).toMatchObject({
			syncKey,
			docId: "doc-1",
			pageId: null,
			tag: "sync",
			entryHash: "hash-1",
			pageHash: null,
			notePath: "Target/Notebook.md",
			status: "active",
		});
		expect(result.index.rootHash).toBe("root-2");
	});

	it("creates one note per tagged page, independent of any notebook-level tag", async () => {
		const entry = documentEntry();
		const content = documentContent({
			cPages: cPages(["page-a", "page-b"]),
			pageTags: [{ name: "todo", timestamp: 0, pageId: "page-b" }],
		});
		const api = fakeApi({
			rootHash: "root-3",
			entries: [entry],
			contentById: { "doc-1": content },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a", "page-b": "hash-b" } },
		});
		const deps = baseDeps(api, { todo: "Todo" });

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.notesWritten).toBe(1);
		const [path, written] = deps.noteStore.write.mock.calls[0];
		expect(path).toBe("Todo/Notebook — Page 2.md");
		expect(written).toContain("[!info]- Generated by Tagged Sync");
		expect(api.raw.getHash).toHaveBeenCalledTimes(1);
		expect(api.raw.getHash).toHaveBeenCalledWith({ id: "doc-1/page-b.rm", hash: "hash-b" });

		const syncKey = pageSyncKey("doc-1", "page-b", "todo");
		expect(result.index.rows[syncKey]).toMatchObject({ docId: "doc-1", pageId: "page-b", tag: "todo", pageHash: "hash-b" });
	});

	it("fires notebook and page tags independently for the same document", async () => {
		const entry = documentEntry({ tags: [{ name: "sync", timestamp: 0 }] });
		const content = documentContent({
			cPages: cPages(["page-a"]),
			pageTags: [{ name: "todo", timestamp: 0, pageId: "page-a" }],
		});
		const api = fakeApi({
			rootHash: "root-4",
			entries: [entry],
			contentById: { "doc-1": content },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const deps = baseDeps(api, { sync: "Target", todo: "Todo" });

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.notesWritten).toBe(2);
		expect(Object.keys(result.index.rows).sort()).toEqual(
			[notebookSyncKey("doc-1", "sync"), pageSyncKey("doc-1", "page-a", "todo")].sort(),
		);
	});

	it("ignores tags with no folder mapping", async () => {
		const entry = documentEntry({ tags: [{ name: "unmapped", timestamp: 0 }] });
		const content = documentContent({ pageTags: [{ name: "also-unmapped", timestamp: 0, pageId: "page-a" }] });
		const api = fakeApi({ rootHash: "root-5", entries: [entry], contentById: { "doc-1": content } });
		const deps = baseDeps(api, { sync: "Target" });

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.notesWritten).toBe(0);
		expect(result.index.rows).toEqual({});
		expect(api.getContent).toHaveBeenCalled(); // never-indexed docs are opened once regardless of mapping, per level 2
	});

	it("syncs a notebook that inherits a mapped tag from its parent folder", async () => {
		const folder = collectionEntry({ tags: [{ name: "sync", timestamp: 0 }] });
		const entry = documentEntry({ parent: folder.id });
		const api = fakeApi({
			rootHash: "root-folder-tag",
			entries: [folder, entry],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const deps = baseDeps(api, { sync: "Target" });

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.notesWritten).toBe(1);
		expect(result.index.rows[notebookSyncKey("doc-1", "sync")]).toMatchObject({
			docId: "doc-1",
			tag: "sync",
			status: "active",
		});
		expect(deps.noteStore.write).toHaveBeenCalledWith("Target/Notebook.md", expect.any(String));
	});

	it("rescans once after upgrading from the unversioned routing fingerprint", async () => {
		const folder = collectionEntry({ tags: [{ name: "sync", timestamp: 0 }] });
		const entry = documentEntry({ parent: folder.id });
		const api = fakeApi({
			rootHash: "root-already-seen",
			entries: [folder, entry],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const deps = baseDeps(api, { sync: "Target" });
		const legacyFingerprint = JSON.stringify([["sync", "Target"]]);

		const result = await runSync(deps, {
			rootHash: "root-already-seen",
			mappings: legacyFingerprint,
			rows: {},
		});

		expect(api.listItems).toHaveBeenCalledOnce();
		expect(result.notesWritten).toBe(1);
		expect(result.index.mappings).toBe(mappingFingerprint({ sync: "Target" }));
	});

	it("reopens an unchanged notebook and orphans its note when an inherited folder tag is removed", async () => {
		const taggedFolder = collectionEntry({ tags: [{ name: "sync", timestamp: 0 }] });
		const entry = documentEntry({ parent: taggedFolder.id, hash: "hash-unchanged" });
		const content = documentContent({ cPages: cPages(["page-a"]) });
		const firstApi = fakeApi({
			rootHash: "root-before-folder-tag-removal",
			entries: [taggedFolder, entry],
			contentById: { "doc-1": content },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const noteStore = fakeNoteStore();
		const attachmentStore = fakeAttachmentStore();
		const firstDeps = { ...baseDeps(firstApi, { sync: "Target" }), noteStore, attachmentStore };
		const first = await runSync(firstDeps, EMPTY_SYNC_INDEX);

		const untaggedFolder = collectionEntry({ hash: "hash-folder-2", tags: [] });
		const secondApi = fakeApi({
			rootHash: "root-after-folder-tag-removal",
			entries: [untaggedFolder, entry],
			contentById: { "doc-1": content },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const secondDeps = { ...baseDeps(secondApi, { sync: "Target" }), noteStore, attachmentStore };

		const second = await runSync(secondDeps, first.index);

		expect(secondApi.getContent).toHaveBeenCalledWith(expect.objectContaining({ id: "doc-1", hash: "hash-unchanged" }));
		expect(second.notesWritten).toBe(0);
		expect(second.index.rows[notebookSyncKey("doc-1", "sync")].status).toBe("orphaned");
	});

	// Gap G12. A clean 1:1 tag swap is a rename and the note moves. Anything messier is meant to fall
	// back to orphaning *everything* that dropped out -- and `=== 1 && === 1` -> `>= 1 && >= 1` passed
	// all 996 tests, because every tag-diff fixture in the repo was the clean 1:1 case, from three
	// angles.
	//
	// Loosened, one of the two removed tags is renamed and the other is simply forgotten: its row
	// stays `active` forever, naming a note the sync will never write again and which no later sync
	// will reconcile.
	it("orphans every tag that dropped out, not just the first, when two go and two arrive", async () => {
		const mappings = { work: "Work", home: "Home", archive: "Archive", ideas: "Ideas" };
		const content = documentContent({ cPages: cPages(["page-a"]) });
		const noteStore = fakeNoteStore();
		const attachmentStore = fakeAttachmentStore();
		const docWith = (hash: string, rootHash: string, tags: string[]) =>
			fakeApi({
				rootHash,
				entries: [documentEntry({ hash, tags: tags.map((name) => ({ name, timestamp: 0 })) })],
				contentById: { "doc-1": content },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});

		const first = await runSync(
			{ ...baseDeps(docWith("hash-1", "root-before-messy", ["work", "home"]), mappings), noteStore, attachmentStore },
			EMPTY_SYNC_INDEX,
		);
		expect(first.notesWritten).toBe(2);

		// Both old tags off, both new tags on, in one edit on the device.
		const second = await runSync(
			{ ...baseDeps(docWith("hash-2", "root-after-messy", ["archive", "ideas"]), mappings), noteStore, attachmentStore },
			first.index,
		);

		expect(second.index.rows[notebookSyncKey("doc-1", "work")].status).toBe("orphaned");
		expect(second.index.rows[notebookSyncKey("doc-1", "home")].status).toBe("orphaned");
		expect(second.index.rows[notebookSyncKey("doc-1", "archive")]).toMatchObject({
			status: "active",
			notePath: "Archive/Notebook.md",
		});
		expect(second.index.rows[notebookSyncKey("doc-1", "ideas")]).toMatchObject({
			status: "active",
			notePath: "Ideas/Notebook.md",
		});
	});

	// Gap G10. The reconcile test compares the mapped tags a document has now against the tags its
	// active rows carry, and it compares them two ways: by size, and by membership. Only the size half
	// was tested -- addition and removal both change it -- so dropping the membership half passed all
	// 996 tests. A folder re-tagged from one mapped tag to another keeps the size at one.
	//
	// The document's own hash never moves for a folder tag, so nothing else in the sync can see it:
	// the note stays in the old folder, under the old tag, and no later sync ever notices.
	it("moves a notebook when its folder is re-tagged from one mapped tag to another", async () => {
		const entry = documentEntry({ parent: "folder-1", hash: "hash-unchanged" });
		const content = documentContent({ cPages: cPages(["page-a"]) });
		const noteStore = fakeNoteStore();
		const attachmentStore = fakeAttachmentStore();
		const mappings = { work: "Work", home: "Home" };

		const first = await runSync(
			{
				...baseDeps(
					fakeApi({
						rootHash: "root-before-retag",
						entries: [collectionEntry({ tags: [{ name: "work", timestamp: 0 }] }), entry],
						contentById: { "doc-1": content },
						pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
					}),
					mappings,
				),
				noteStore,
				attachmentStore,
			},
			EMPTY_SYNC_INDEX,
		);
		expect(first.index.rows[notebookSyncKey("doc-1", "work")].notePath).toBe("Work/Notebook.md");

		// The folder is re-tagged on the device. One tag out, one tag in -- the set size never moves.
		const secondApi = fakeApi({
			rootHash: "root-after-retag",
			entries: [collectionEntry({ hash: "hash-folder-2", tags: [{ name: "home", timestamp: 0 }] }), entry],
			contentById: { "doc-1": content },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const second = await runSync({ ...baseDeps(secondApi, mappings), noteStore, attachmentStore }, first.index);

		// Reopened despite an unchanged document hash, and the note now lives under the new tag. One
		// tag out and one in is a clean swap, so it is a *rename*: the note moves rather than being
		// orphaned and written again, and the old row goes with it.
		expect(secondApi.getContent).toHaveBeenCalledWith(expect.objectContaining({ id: "doc-1", hash: "hash-unchanged" }));
		expect(second.index.rows[notebookSyncKey("doc-1", "work")]).toBeUndefined();
		expect(second.index.rows[notebookSyncKey("doc-1", "home")]).toMatchObject({
			status: "active",
			notePath: "Home/Notebook.md",
		});
	});

	/**
	 * A renderer fix changes nothing on the device, so both hash gates would happily skip every
	 * already-synced note and leave its attachment wrong forever. The stored render version is the
	 * only signal that the note, not the document, is out of date.
	 */
	it("re-renders a note left by an older renderer, even though neither hash changed", async () => {
		const entry = documentEntry({ hash: "hash-1", tags: [{ name: "sync", timestamp: 0 }] });
		const api = fakeApi({
			rootHash: "root-5",
			entries: [entry],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const staleRow = {
			syncKey: notebookSyncKey("doc-1", "sync"),
			docId: "doc-1",
			pageId: null,
			tag: "sync",
			entryHash: "hash-1",
			pageHash: null,
			notePath: "Target/Notebook.md",
			status: "active" as const,
			syncedAt: "2025-12-01T00:00:00.000Z",
			renderVersion: RENDER_VERSION - 1,
		};
		const deps = baseDeps(api, { sync: "Target" });
		await deps.noteStore.write("Target/Notebook.md", "stub");

		// Same root hash and same entry hash as the stored row -- only the render version differs.
		const result = await runSync(deps, { rootHash: "root-5", rows: { [staleRow.syncKey]: staleRow } });

		expect(result.notesWritten).toBe(1);
		expect(result.index.rows[staleRow.syncKey].renderVersion).toBe(RENDER_VERSION);
	});

	it("level 2: skips opening a notebook whose entry hash matches the stored row", async () => {
		const entry = documentEntry({ hash: "hash-1", tags: [{ name: "sync", timestamp: 0 }] });
		const api = fakeApi({ rootHash: "root-6", entries: [entry] });
		const previousIndex: SyncIndex = {
			rootHash: "root-5",
			rows: {
				[notebookSyncKey("doc-1", "sync")]: {
					syncKey: notebookSyncKey("doc-1", "sync"),
					docId: "doc-1",
					pageId: null,
					tag: "sync",
					entryHash: "hash-1",
					pageHash: null,
					notePath: "Target/Notebook.md",
					status: "active",
					syncedAt: "2025-12-01T00:00:00.000Z",
					renderVersion: RENDER_VERSION,
				},
			},
		};
		const deps = baseDeps(api, { sync: "Target" });
		await deps.noteStore.write("Target/Notebook.md", "stub");

		const result = await runSync(deps, previousIndex);

		expect(result.notesWritten).toBe(0);
		expect(api.getContent).not.toHaveBeenCalled();
		expect(result.index.rows).toEqual(previousIndex.rows);
	});

	it("level 2: opens a hash-unchanged notebook anyway when a newly-mapped tag on it has no row yet", async () => {
		const entry = documentEntry({
			hash: "hash-1",
			tags: [
				{ name: "sync", timestamp: 0 },
				{ name: "extra", timestamp: 0 },
			],
		});
		const content = documentContent({
			tags: [{ name: "sync", timestamp: 0 }, { name: "extra", timestamp: 0 }],
			cPages: cPages(["page-a"]),
		});
		const api = fakeApi({
			rootHash: "root-6b",
			entries: [entry],
			contentById: { "doc-1": content },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const previousIndex: SyncIndex = {
			rootHash: "root-5",
			rows: {
				[notebookSyncKey("doc-1", "sync")]: {
					syncKey: notebookSyncKey("doc-1", "sync"),
					docId: "doc-1",
					pageId: null,
					tag: "sync",
					entryHash: "hash-1",
					pageHash: null,
					notePath: "Target/Notebook.md",
					status: "active",
					syncedAt: "2025-12-01T00:00:00.000Z",
				},
			},
		};
		// "extra" was just mapped to a folder in settings; the notebook itself hasn't changed on-device.
		const deps = baseDeps(api, { sync: "Target", extra: "Extra" });

		const result = await runSync(deps, previousIndex);

		expect(api.getContent).toHaveBeenCalled();
		// Opening the notebook re-writes every mapped notebook tag on it, not just the newly-covered one.
		expect(result.notesWritten).toBe(2);
		expect(result.index.rows[notebookSyncKey("doc-1", "extra")]).toMatchObject({ docId: "doc-1", tag: "extra" });
		expect(result.index.rows[notebookSyncKey("doc-1", "sync")]).toMatchObject({ docId: "doc-1", tag: "sync" });
	});

	it("level 3: re-renders only the page whose hash changed, and bumps entryHash on the untouched row", async () => {
		const entry = documentEntry({ hash: "hash-new" });
		const content = documentContent({
			cPages: cPages(["page-a", "page-b"]),
			pageTags: [
				{ name: "todo", timestamp: 0, pageId: "page-a" },
				{ name: "todo", timestamp: 0, pageId: "page-b" },
			],
		});
		const api = fakeApi({
			rootHash: "root-7",
			entries: [entry],
			contentById: { "doc-1": content },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a-old", "page-b": "hash-b-new" } },
		});
		const previousIndex: SyncIndex = {
			rootHash: "root-6",
			rows: {
				[pageSyncKey("doc-1", "page-a", "todo")]: {
					syncKey: pageSyncKey("doc-1", "page-a", "todo"),
					docId: "doc-1",
					pageId: "page-a",
					tag: "todo",
					entryHash: "hash-old",
					pageHash: "hash-a-old",
					notePath: "Todo/Notebook — Page 1.md",
					status: "active",
					syncedAt: "2025-12-01T00:00:00.000Z",
					// Current-version rows, so this test isolates the hash gate. A row rendered by an older
					// renderer is its own exception to that gate and has its own test below.
					renderVersion: RENDER_VERSION,
				},
				[pageSyncKey("doc-1", "page-b", "todo")]: {
					syncKey: pageSyncKey("doc-1", "page-b", "todo"),
					docId: "doc-1",
					pageId: "page-b",
					tag: "todo",
					entryHash: "hash-old",
					pageHash: "hash-b-old",
					notePath: "Todo/Notebook — Page 2.md",
					status: "active",
					syncedAt: "2025-12-01T00:00:00.000Z",
					renderVersion: RENDER_VERSION,
				},
			},
		};
		const deps = baseDeps(api, { todo: "Todo" });
		await deps.noteStore.write("Todo/Notebook — Page 1.md", "stub");
		await deps.noteStore.write("Todo/Notebook — Page 2.md", "stub");

		const result = await runSync(deps, previousIndex);

		expect(result.notesWritten).toBe(1);
		expect(api.raw.getHash).toHaveBeenCalledTimes(1);
		expect(api.raw.getHash).toHaveBeenCalledWith({ id: "doc-1/page-b.rm", hash: "hash-b-new" });

		const rowA = result.index.rows[pageSyncKey("doc-1", "page-a", "todo")];
		expect(rowA.pageHash).toBe("hash-a-old"); // untouched
		expect(rowA.entryHash).toBe("hash-new"); // bumped so future syncs compare against the current hash

		const rowB = result.index.rows[pageSyncKey("doc-1", "page-b", "todo")];
		expect(rowB.pageHash).toBe("hash-b-new");
		expect(rowB.entryHash).toBe("hash-new");
		expect(rowB.syncedAt).toBe(NOW);
	});

	it("level 3: self-heals a page-tag note deleted by hand even though its page hash didn't change", async () => {
		const entry = documentEntry({ hash: "hash-1" });
		const content = documentContent({
			cPages: cPages(["page-a"]),
			pageTags: [{ name: "todo", timestamp: 0, pageId: "page-a" }],
		});
		const api = fakeApi({
			rootHash: "root-1",
			entries: [entry],
			contentById: { "doc-1": content },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const previousIndex: SyncIndex = {
			rootHash: "root-1",
			rows: {
				[pageSyncKey("doc-1", "page-a", "todo")]: {
					syncKey: pageSyncKey("doc-1", "page-a", "todo"),
					docId: "doc-1",
					pageId: "page-a",
					tag: "todo",
					entryHash: "hash-1",
					pageHash: "hash-a",
					notePath: "Todo/Notebook — Page 1.md",
					status: "active",
					syncedAt: "2025-12-01T00:00:00.000Z",
					// Gap G11. This row used to carry no `renderVersion`, which made `isStaleRender` true
					// and re-rendered the note for that reason instead -- so the missing-note check this
					// test is named for did all of nothing, and deleting it passed all 996 tests. Current
					// version, so the only thing that can rebuild the note is that it is gone.
					renderVersion: RENDER_VERSION,
				},
			},
		};
		const deps = baseDeps(api, { todo: "Todo" });
		// Note deliberately NOT seeded into the note store: simulates the user deleting it.

		const result = await runSync(deps, previousIndex);

		expect(result.notesWritten).toBe(1);
		expect(api.raw.getHash).toHaveBeenCalledWith({ id: "doc-1/page-a.rm", hash: "hash-a" });
		expect(deps.noteStore.write).toHaveBeenCalledWith("Todo/Notebook — Page 1.md", expect.any(String));
	});

	it("level 3: re-renders a page-tag note rendered by an older renderer, unchanged page hash and all", async () => {
		// Without this exception the RENDER_VERSION bump never reaches a page-tag note: nothing on the
		// device changes when the renderer does, so its page hash stays equal forever and the gate skips
		// it every time. That is how a page-tagged PDF would have been left without its digest.
		const entry = documentEntry({ hash: "hash-1" });
		const content = documentContent({
			cPages: cPages(["page-a"]),
			pageTags: [{ name: "todo", timestamp: 0, pageId: "page-a" }],
		});
		const staleRow = {
			syncKey: pageSyncKey("doc-1", "page-a", "todo"),
			docId: "doc-1",
			pageId: "page-a",
			tag: "todo",
			entryHash: "hash-1",
			pageHash: "hash-a",
			notePath: "Todo/Notebook — Page 1.md",
			status: "active" as const,
			syncedAt: "2025-12-01T00:00:00.000Z",
		};
		const run = async (renderVersion: number) => {
			const api = fakeApi({
				rootHash: "root-1",
				entries: [entry],
				contentById: { "doc-1": content },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const deps = baseDeps(api, { todo: "Todo" });
			await deps.noteStore.write("Todo/Notebook — Page 1.md", "stub");
			return runSync(deps, { rootHash: "root-1", rows: { [staleRow.syncKey]: { ...staleRow, renderVersion } } });
		};

		expect((await run(RENDER_VERSION - 1)).notesWritten).toBe(1);
		expect((await run(RENDER_VERSION)).notesWritten).toBe(0);
	});

	it("keeps the transcript a stale-render rebuild already has, instead of re-running a metered backend", async () => {
		// A RENDER_VERSION bump re-renders every note, and writeUnit transcribes whatever it renders --
		// so without this a bump bills an llm-vision user for the whole vault to get the same text back.
		// The device has not changed; only our renderer has.
		const entry = documentEntry({ hash: "hash-1" });
		const content = documentContent({
			cPages: cPages(["page-a"]),
			pageTags: [{ name: "todo", timestamp: 0, pageId: "page-a" }],
		});
		const staleRow = {
			syncKey: pageSyncKey("doc-1", "page-a", "todo"),
			docId: "doc-1",
			pageId: "page-a",
			tag: "todo",
			entryHash: "hash-1",
			pageHash: "hash-a",
			notePath: "Todo/Notebook — Page 1.md",
			status: "active" as const,
			syncedAt: "2025-12-01T00:00:00.000Z",
			renderVersion: RENDER_VERSION - 1,
		};
		const api = fakeApi({
			rootHash: "root-1",
			entries: [entry],
			contentById: { "doc-1": content },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		api.raw.getHash.mockResolvedValue(UNANCHORED_PAGE_BYTES);
		const deps = baseDeps(api, { todo: "Todo" });
		await deps.noteStore.write(
			"Todo/Notebook — Page 1.md",
			"> [!info]- x\n\n![[a.pdf]]\n\n## Transcript\nwhat the backend said last time\n<!-- tagged-sync:end -->\n",
		);
		deps.noteStore.write.mockClear();

		const result = await runSync(deps, { rootHash: "root-1", rows: { [staleRow.syncKey]: staleRow } });

		expect(result.notesWritten).toBe(1);
		expect(deps.ocrBackend.recognize).not.toHaveBeenCalled();
		expect(deps.noteStore.write.mock.calls[0][1]).toContain("what the backend said last time");
	});

	// Gap G02, and the common case rather than an exotic one: a renderer bump lands while the user has
	// also been writing. The reuse above is only safe because the device did not move; dropping the
	// `|| !deviceUnchanged` leg passed all 996 tests, and shipped a note with the new render, the
	// previous words, and nothing saying so.
	it("does not keep the old transcript when the page changed as well as the renderer", async () => {
		const entry = documentEntry({ hash: "hash-2" });
		const content = documentContent({
			cPages: cPages(["page-a"]),
			pageTags: [{ name: "todo", timestamp: 0, pageId: "page-a" }],
		});
		const staleRow = {
			syncKey: pageSyncKey("doc-1", "page-a", "todo"),
			docId: "doc-1",
			pageId: "page-a",
			tag: "todo",
			// Both moved: the renderer since the note was written, and the page since it was last read.
			entryHash: "hash-1",
			pageHash: "hash-a-before",
			notePath: "Todo/Notebook — Page 1.md",
			status: "active" as const,
			syncedAt: "2025-12-01T00:00:00.000Z",
			renderVersion: RENDER_VERSION - 1,
		};
		const api = fakeApi({
			rootHash: "root-2",
			entries: [entry],
			contentById: { "doc-1": content },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a-after" } },
		});
		// The same unanchored bytes the reuse test uses, so the *only* difference between the two is
		// that the page moved. Otherwise this would pass for the reason the test above it is about.
		api.raw.getHash.mockResolvedValue(UNANCHORED_PAGE_BYTES);
		const deps = baseDeps(api, { todo: "Todo" });
		await deps.noteStore.write(
			"Todo/Notebook — Page 1.md",
			"> [!info]- x\n\n![[a.pdf]]\n\n## Transcript\nwhat the backend said last time\n<!-- tagged-sync:end -->\n",
		);
		deps.noteStore.write.mockClear();

		const result = await runSync(deps, { rootHash: "root-2", rows: { [staleRow.syncKey]: staleRow } });

		expect(result.notesWritten).toBe(1);
		expect(deps.ocrBackend.recognize).toHaveBeenCalled();
		expect(deps.noteStore.write.mock.calls[0][1]).not.toContain("what the backend said last time");
	});

	it("re-transcribes a stale-render rebuild whose ink the parser has now placed", async () => {
		// The one case worth paying for: placing anchored ink changes what the OCR rasterizer sees, so
		// the stored transcript was made from an overlapped page. The fixture's nodes are anchored.
		const entry = documentEntry({ hash: "hash-1" });
		const content = documentContent({
			cPages: cPages(["page-a"]),
			pageTags: [{ name: "todo", timestamp: 0, pageId: "page-a" }],
		});
		const staleRow = {
			syncKey: pageSyncKey("doc-1", "page-a", "todo"),
			docId: "doc-1",
			pageId: "page-a",
			tag: "todo",
			entryHash: "hash-1",
			pageHash: "hash-a",
			notePath: "Todo/Notebook — Page 1.md",
			status: "active" as const,
			syncedAt: "2025-12-01T00:00:00.000Z",
			renderVersion: RENDER_VERSION - 1,
		};
		const api = fakeApi({
			rootHash: "root-1",
			entries: [entry],
			contentById: { "doc-1": content },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const deps = baseDeps(api, { todo: "Todo" });
		await deps.noteStore.write("Todo/Notebook — Page 1.md", "> [!info]- x\n\n![[a.pdf]]\n\n## Transcript\nstale\n<!-- tagged-sync:end -->\n");

		await runSync(deps, { rootHash: "root-1", rows: { [staleRow.syncKey]: staleRow } });

		expect(deps.ocrBackend.recognize).toHaveBeenCalled();
	});

	it("skips a page tag whose page no longer exists on the device", async () => {
		const entry = documentEntry();
		const content = documentContent({ pageTags: [{ name: "todo", timestamp: 0, pageId: "gone" }] });
		const api = fakeApi({
			rootHash: "root-8",
			entries: [entry],
			contentById: { "doc-1": content },
			pageHashesByDoc: { "doc-1": {} },
		});
		const deps = baseDeps(api, { todo: "Todo" });

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.notesWritten).toBe(0);
		expect(result.index.rows).toEqual({});
	});

	it("writes the OCR backend's transcript into the note's managed transcript region", async () => {
		const entry = documentEntry({ tags: [{ name: "sync", timestamp: 0 }] });
		const content = documentContent({ cPages: cPages(["page-a"]) });
		const api = fakeApi({
			rootHash: "root-ocr",
			entries: [entry],
			contentById: { "doc-1": content },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const deps = {
			...baseDeps(api, { sync: "Target" }),
			ocrBackend: fakeOcrBackend({ status: "ok", text: "Hello world", confidence: 91 }),
		};

		await runSync(deps, EMPTY_SYNC_INDEX);

		const [, written] = deps.noteStore.write.mock.calls[0];
		expect(written).toContain("## Transcript\nHello world");
		expect(vi.mocked(deps.ocrBackend.recognize).mock.calls[0][0]).toEqual(expect.any(Array));
	});

	it("degrades to an empty transcript, without failing the sync, when the OCR backend throws", async () => {
		const entry = documentEntry({ tags: [{ name: "sync", timestamp: 0 }] });
		const content = documentContent({ cPages: cPages(["page-a"]) });
		const api = fakeApi({
			rootHash: "root-ocr-throw",
			entries: [entry],
			contentById: { "doc-1": content },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const throwingBackend: OcrBackend = { id: "vision", metered: false, keepsSigns: "none", fingerprint: "test-backend", recognize: vi.fn().mockRejectedValue(new Error("boom")) };
		const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: throwingBackend };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.notesWritten).toBe(1);
		const [, written] = deps.noteStore.write.mock.calls[0];
		expect(written).not.toContain("## Transcript"); // failure -> no empty heading
		expect(written).toContain("![[tagged-sync/attachments/doc-1.pdf]]"); // render still written
	});

	it("skips a document whose content fails to load, and continues syncing the rest", async () => {
		const broken = documentEntry({ id: "doc-broken", hash: "hash-broken", tags: [{ name: "sync", timestamp: 0 }] });
		const ok = documentEntry({ id: "doc-1", tags: [{ name: "sync", timestamp: 0 }] });
		const api = fakeApi({
			rootHash: "root-9",
			entries: [broken, ok],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const deps = baseDeps(api, { sync: "Target" });

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.notesWritten).toBe(1);
		expect(result.index.rows[notebookSyncKey("doc-1", "sync")]).toBeDefined();
		expect(result.index.rows[notebookSyncKey("doc-broken", "sync")]).toBeUndefined();
	});

	describe("documents in the trash", () => {
		// Deleting on the device only re-parents into `trash`; the tombstone the transports hide
		// (`deleted: true`) is only written by the next cloud sync. Until then the document still
		// enumerates, with its own tags and page tags intact in its `.content`.
		it("writes nothing for a page-tagged document sitting in the trash", async () => {
			const entry = documentEntry({ parent: "trash" });
			const content = documentContent({
				cPages: cPages(["page-a"]),
				pageTags: [{ name: "sync", timestamp: 0, pageId: "page-a" }],
			});
			const api = fakeApi({
				rootHash: "root-a",
				entries: [entry],
				contentById: { "doc-1": content },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const deps = baseDeps(api, { sync: "Target" });

			const result = await runSync(deps, EMPTY_SYNC_INDEX);

			expect(result.notesWritten).toBe(0);
			expect(deps.noteStore.write).not.toHaveBeenCalled();
			expect(result.index.rows).toEqual({});
		});

		it("orphans the rows of a document moved to the trash, instead of resurrecting its hand-deleted note", async () => {
			const entry = documentEntry({ hash: "hash-1", parent: "trash", tags: [{ name: "sync", timestamp: 0 }] });
			const content = documentContent({ cPages: cPages(["page-a"]) });
			const api = fakeApi({
				rootHash: "root-b", // the trash move changed the account
				entries: [entry],
				contentById: { "doc-1": content },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const previousIndex: SyncIndex = {
				rootHash: "root-a",
				mappings: mappingFingerprint({ sync: "Target" }),
				rows: {
					[notebookSyncKey("doc-1", "sync")]: {
						syncKey: notebookSyncKey("doc-1", "sync"),
						docId: "doc-1",
						pageId: null,
						tag: "sync",
						entryHash: "hash-1",
						pageHash: null,
						notePath: "Target/Notebook.md",
						status: "active",
						syncedAt: "2025-12-01T00:00:00.000Z",
						renderVersion: RENDER_VERSION,
					},
				},
			};
			const deps = baseDeps(api, { sync: "Target" });
			// The note is deliberately NOT in the store: the user already deleted it by hand. Without
			// the trash check, self-heal would write it right back.

			const result = await runSync(deps, previousIndex);

			expect(result.notesWritten).toBe(0);
			expect(deps.noteStore.write).not.toHaveBeenCalled();
			expect(result.index.rows[notebookSyncKey("doc-1", "sync")].status).toBe("orphaned");
		});

		it("treats a document inside a trashed folder as deleted too", async () => {
			// Trashing a folder re-parents only the folder; its children still point at it.
			const folder = collectionEntry({ id: "folder-1", parent: "trash" });
			const entry = documentEntry({ parent: "folder-1", tags: [{ name: "sync", timestamp: 0 }] });
			const content = documentContent({ cPages: cPages(["page-a"]) });
			const api = fakeApi({
				rootHash: "root-a",
				entries: [folder, entry],
				contentById: { "doc-1": content },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const deps = baseDeps(api, { sync: "Target" });

			const result = await runSync(deps, EMPTY_SYNC_INDEX);

			expect(result.notesWritten).toBe(0);
			expect(deps.noteStore.write).not.toHaveBeenCalled();
		});
	});

	describe("edge cases (ticket 11)", () => {
		it("orphans a note whose document disappears from the enumeration, without deleting it", async () => {
			const entry = documentEntry({ tags: [{ name: "sync", timestamp: 0 }] });
			const content = documentContent({ cPages: cPages(["page-a"]) });
			const api1 = fakeApi({
				rootHash: "root-a",
				entries: [entry],
				contentById: { "doc-1": content },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const deps = baseDeps(api1, { sync: "Target" });

			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			expect(first.index.rows[notebookSyncKey("doc-1", "sync")].status).toBe("active");

			const api2 = fakeApi({ rootHash: "root-b", entries: [] });
			const second = await runSync({ ...deps, api: api2 }, first.index);

			const row = second.index.rows[notebookSyncKey("doc-1", "sync")];
			expect(row.status).toBe("orphaned");
			expect(row.notePath).toBe("Target/Notebook.md");
			const written = await deps.noteStore.read("Target/Notebook.md");
			expect(written).not.toBeNull(); // never deleted
			expect(written).not.toContain("sync-status"); // orphaning is index-only -- no in-note signal (invisible-sync-state 02)
		});

		it("flips an orphaned note back to active when its document reappears, even with an unchanged entry hash", async () => {
			const entry = documentEntry({ tags: [{ name: "sync", timestamp: 0 }] });
			const content = documentContent({ cPages: cPages(["page-a"]) });
			const api1 = fakeApi({
				rootHash: "root-a",
				entries: [entry],
				contentById: { "doc-1": content },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const deps = baseDeps(api1, { sync: "Target" });
			const first = await runSync(deps, EMPTY_SYNC_INDEX);

			const api2 = fakeApi({ rootHash: "root-b", entries: [] });
			const second = await runSync({ ...deps, api: api2 }, first.index);
			expect(second.index.rows[notebookSyncKey("doc-1", "sync")].status).toBe("orphaned");

			// Reappears with the exact same entry hash as before it vanished -- level 2 must still
			// reopen it because it has an orphaned row, or the flip-back could never happen.
			const api3 = fakeApi({
				rootHash: "root-c",
				entries: [entry],
				contentById: { "doc-1": content },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const third = await runSync({ ...deps, api: api3 }, second.index);

			const row = third.index.rows[notebookSyncKey("doc-1", "sync")];
			expect(row.status).toBe("active");
			// Revival re-renders the note (index row flips back to active); there's no in-note status to check.
			expect(await deps.noteStore.read("Target/Notebook.md")).toContain("[!info]- Generated by Tagged Sync");
		});

		it("orphans a note whose tag is removed from the notebook, without touching the doc's other synced tags", async () => {
			const entryFirst = documentEntry({
				tags: [
					{ name: "sync", timestamp: 0 },
					{ name: "keep", timestamp: 0 },
				],
			});
			const contentFirst = documentContent({ cPages: cPages(["page-a"]) });
			const api1 = fakeApi({
				rootHash: "root-a",
				entries: [entryFirst],
				contentById: { "doc-1": contentFirst },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const deps = baseDeps(api1, { sync: "Target", keep: "Keep" });
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			expect(first.notesWritten).toBe(2);

			const entrySecond = documentEntry({ hash: "hash-2", tags: [{ name: "keep", timestamp: 0 }] });
			const contentSecond = documentContent({ cPages: cPages(["page-a"]) });
			const api2 = fakeApi({
				rootHash: "root-b",
				entries: [entrySecond],
				contentById: { "doc-1": contentSecond },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const second = await runSync({ ...deps, api: api2 }, first.index);

			expect(second.index.rows[notebookSyncKey("doc-1", "sync")].status).toBe("orphaned");
			expect(second.index.rows[notebookSyncKey("doc-1", "keep")].status).toBe("active");
		});

		it("moves the note to the new folder when a tag changes to a different mapped tag, instead of orphaning + duplicating", async () => {
			const entryFirst = documentEntry({ tags: [{ name: "school", timestamp: 0 }] });
			const contentFirst = documentContent({ cPages: cPages(["page-a"]) });
			const api1 = fakeApi({
				rootHash: "root-a",
				entries: [entryFirst],
				contentById: { "doc-1": contentFirst },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const deps = baseDeps(api1, { school: "School", work: "Work" });
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			expect(first.index.rows[notebookSyncKey("doc-1", "school")].notePath).toBe("School/Notebook.md");

			const entrySecond = documentEntry({ hash: "hash-2", tags: [{ name: "work", timestamp: 0 }] });
			const contentSecond = documentContent({ cPages: cPages(["page-a"]) });
			const api2 = fakeApi({
				rootHash: "root-b",
				entries: [entrySecond],
				contentById: { "doc-1": contentSecond },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const second = await runSync({ ...deps, api: api2 }, first.index);

			expect(second.index.rows[notebookSyncKey("doc-1", "school")]).toBeUndefined();
			const row = second.index.rows[notebookSyncKey("doc-1", "work")];
			expect(row.notePath).toBe("Work/Notebook.md");
			expect(row.status).toBe("active");
			expect(deps.noteStore.move).toHaveBeenCalledWith("School/Notebook.md", "Work/Notebook.md");
			expect(await deps.noteStore.read("School/Notebook.md")).toBeNull();
			expect(await deps.noteStore.read("Work/Notebook.md")).toContain("[!info]- Generated by Tagged Sync");
		});

		it("moves a page-level note to the new folder when its page tag changes to a different mapped tag", async () => {
			const contentFirst = documentContent({
				cPages: cPages(["page-a"]),
				pageTags: [{ name: "school", timestamp: 0, pageId: "page-a" }],
			});
			const api1 = fakeApi({
				rootHash: "root-a",
				entries: [documentEntry()],
				contentById: { "doc-1": contentFirst },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const deps = baseDeps(api1, { school: "School", work: "Work" });
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			expect(first.index.rows[pageSyncKey("doc-1", "page-a", "school")].notePath).toBe("School/Notebook — Page 1.md");

			const contentSecond = documentContent({
				cPages: cPages(["page-a"]),
				pageTags: [{ name: "work", timestamp: 0, pageId: "page-a" }],
			});
			const api2 = fakeApi({
				rootHash: "root-b",
				entries: [documentEntry({ hash: "hash-2" })],
				contentById: { "doc-1": contentSecond },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } }, // page itself unchanged -- only the tag on it changed
			});
			const second = await runSync({ ...deps, api: api2 }, first.index);

			expect(second.index.rows[pageSyncKey("doc-1", "page-a", "school")]).toBeUndefined();
			const row = second.index.rows[pageSyncKey("doc-1", "page-a", "work")];
			expect(row.notePath).toBe("Work/Notebook — Page 1.md");
			expect(row.status).toBe("active");
			expect(deps.noteStore.move).toHaveBeenCalledWith("School/Notebook — Page 1.md", "Work/Notebook — Page 1.md");
			expect(await deps.noteStore.read("School/Notebook — Page 1.md")).toBeNull();
			expect(await deps.noteStore.read("Work/Notebook — Page 1.md")).toContain("[!info]- Generated by Tagged Sync");
		});

		it("moves the note when the tag keeps its name but the settings re-target it to another folder", async () => {
			const entry = documentEntry({ tags: [{ name: "sync", timestamp: 0 }] });
			const content = documentContent({ cPages: cPages(["page-a"]) });
			const api = fakeApi({
				rootHash: "root-a",
				entries: [entry],
				contentById: { "doc-1": content },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const deps = baseDeps(api, { sync: "Old" });
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			expect(first.index.rows[notebookSyncKey("doc-1", "sync")].notePath).toBe("Old/Notebook.md");

			// Nothing at all changed on the device -- same root hash, same entry hash. Only the mapping
			// in settings now points "sync" somewhere else.
			const second = await runSync({ ...deps, tagRouter: new TagRouter({ sync: "New" }) }, first.index);

			expect(second.index.rows[notebookSyncKey("doc-1", "sync")].notePath).toBe("New/Notebook.md");
			expect(deps.noteStore.move).toHaveBeenCalledWith("Old/Notebook.md", "New/Notebook.md");
			expect(await deps.noteStore.read("Old/Notebook.md")).toBeNull();
			expect(await deps.noteStore.read("New/Notebook.md")).toContain("[!info]- Generated by Tagged Sync");
		});

		it("does not read a trailing slash dropped from the mapping as a re-target (#101)", async () => {
			// "Tagged/" and "Tagged" are the same folder. The mapping is stored as the user typed it,
			// so trimming the slash changes the fingerprint and forces a full scan -- but no row may
			// come out of that scan re-targeted, or the cosmetic edit re-fetches and re-transcribes
			// every note under the tag.
			const entry = documentEntry({ tags: [{ name: "sync", timestamp: 0 }] });
			const content = documentContent({ cPages: cPages(["page-a"]) });
			const api = fakeApi({
				rootHash: "root-a",
				entries: [entry],
				contentById: { "doc-1": content },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const deps = baseDeps(api, { sync: "Tagged/" });
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			expect(first.index.rows[notebookSyncKey("doc-1", "sync")].notePath).toBe("Tagged/Notebook.md");

			deps.noteStore.write.mockClear();
			deps.noteStore.move.mockClear();
			api.getContent.mockClear();
			const second = await runSync({ ...deps, tagRouter: new TagRouter({ sync: "Tagged" }) }, first.index);

			expect(second.notesWritten).toBe(0);
			expect(deps.noteStore.write).not.toHaveBeenCalled();
			expect(deps.noteStore.move).not.toHaveBeenCalled();
			expect(api.getContent).not.toHaveBeenCalledWith("doc-1");
		});

		it("writes into the new folder when the note was deleted before the mapping was re-targeted", async () => {
			const entry = documentEntry({ hash: "hash-1", tags: [{ name: "sync", timestamp: 0 }] });
			const content = documentContent({ cPages: cPages(["page-a"]) });
			const api = fakeApi({
				rootHash: "root-1",
				entries: [entry],
				contentById: { "doc-1": content },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const previousIndex: SyncIndex = {
				rootHash: "root-1",
				mappings: mappingFingerprint({ sync: "Old" }),
				rows: {
					[notebookSyncKey("doc-1", "sync")]: {
						syncKey: notebookSyncKey("doc-1", "sync"),
						docId: "doc-1",
						pageId: null,
						tag: "sync",
						entryHash: "hash-1",
						pageHash: null,
						notePath: "Old/Notebook.md",
						folder: "Old",
						status: "active",
						syncedAt: "2025-12-01T00:00:00.000Z",
						renderVersion: RENDER_VERSION,
					},
				},
			};
			const deps = baseDeps(api, { sync: "New" });
			// Note deliberately NOT seeded into the note store: the user deleted it, then re-targeted the tag.

			const result = await runSync(deps, previousIndex);

			expect(deps.noteStore.write).toHaveBeenCalledWith("New/Notebook.md", expect.any(String));
			expect(deps.noteStore.write).not.toHaveBeenCalledWith("Old/Notebook.md", expect.any(String));
			expect(result.index.rows[notebookSyncKey("doc-1", "sync")].notePath).toBe("New/Notebook.md");
		});

		it("leaves a note the user moved where it is when the mapping is re-targeted, and moves the one still in the old folder", async () => {
			// The #101 reporter keeps every synced note outside the mapped folder, sorted by device
			// hierarchy. Re-targeting the tag in settings must not undo that: the mapping says where the
			// tag's notes go by default, and a note the user sorted by hand already has its place.
			const contentById = { "doc-1": documentContent({ cPages: cPages(["p1"]) }), "doc-2": documentContent({ cPages: cPages(["p2"]) }) };
			const pageHashesByDoc = { "doc-1": { p1: "h-p1" }, "doc-2": { p2: "h-p2" } };
			const tagged = (id: string, hash: string, name: string) => documentEntry({ id, hash, visibleName: name, tags: [{ name: "sync", timestamp: 0 }] });
			const api = fakeApi({ rootHash: "root-1", entries: [tagged("doc-1", "h1", "Alpha"), tagged("doc-2", "h2", "Beta")], contentById, pageHashesByDoc });
			const deps = baseDeps(api, { sync: "Old" });
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			expect(first.notesWritten).toBe(2);

			// The user moves Alpha out of the mapped folder; main.ts follows the rename through remapRows.
			await deps.noteStore.move("Old/Alpha.md", "Elsewhere/Alpha.md");
			const rows = remapRows(first.index.rows, { kind: "file", from: "Old/Alpha.md", to: "Elsewhere/Alpha.md" }) ?? first.index.rows;

			// Nothing changed on the device. Only the mapping now points "sync" at "New".
			deps.noteStore.write.mockClear();
			deps.noteStore.move.mockClear();
			const second = await runSync({ ...deps, tagRouter: new TagRouter({ sync: "New" }) }, { ...first.index, rows });

			expect(deps.noteStore.move).toHaveBeenCalledTimes(1);
			expect(deps.noteStore.move).toHaveBeenCalledWith("Old/Beta.md", "New/Beta.md");
			expect(await deps.noteStore.read("Elsewhere/Alpha.md")).not.toBeNull();
			expect(await deps.noteStore.read("New/Alpha.md")).toBeNull();
			expect(second.index.rows[notebookSyncKey("doc-1", "sync")].notePath).toBe("Elsewhere/Alpha.md");
			expect(second.index.rows[notebookSyncKey("doc-2", "sync")].notePath).toBe("New/Beta.md");
		});

		it("moves a page-level note when its page tag is re-targeted, even though the page itself is unchanged", async () => {
			const content = documentContent({
				cPages: cPages(["page-a"]),
				pageTags: [{ name: "todo", timestamp: 0, pageId: "page-a" }],
			});
			const api = fakeApi({
				rootHash: "root-a",
				entries: [documentEntry()],
				contentById: { "doc-1": content },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const deps = baseDeps(api, { todo: "Old" });
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			expect(first.index.rows[pageSyncKey("doc-1", "page-a", "todo")].notePath).toBe("Old/Notebook — Page 1.md");

			const second = await runSync({ ...deps, tagRouter: new TagRouter({ todo: "New" }) }, first.index);

			expect(second.index.rows[pageSyncKey("doc-1", "page-a", "todo")].notePath).toBe("New/Notebook — Page 1.md");
			expect(deps.noteStore.move).toHaveBeenCalledWith("Old/Notebook — Page 1.md", "New/Notebook — Page 1.md");
			expect(await deps.noteStore.read("Old/Notebook — Page 1.md")).toBeNull();
		});

		it("leaves a note the user moved where it is when another document gains the tag (#101)", async () => {
			// Issue #101: the reporter moved 35 synced notes into folders of their own, then tagged one
			// more document on the device. Every one of the 35 was re-fetched, re-transcribed and
			// dragged back into the mapped folder -- 352 metered OCR calls for one tag change. The
			// re-target check read "note outside the mapped folder" as "the mapping was re-targeted".
			const contentById = { "doc-1": documentContent({ cPages: cPages(["p1"]) }), "doc-2": documentContent({ cPages: cPages(["p2"]) }), "doc-3": documentContent({ cPages: cPages(["p3"]) }) };
			const pageHashesByDoc = { "doc-1": { p1: "h-p1" }, "doc-2": { p2: "h-p2" }, "doc-3": { p3: "h-p3" } };
			const tagged = (id: string, hash: string, name: string) => documentEntry({ id, hash, visibleName: name, tags: [{ name: "sync", timestamp: 0 }] });
			const before = fakeApi({
				rootHash: "root-1",
				entries: [tagged("doc-1", "h1", "Alpha"), tagged("doc-2", "h2", "Beta"), documentEntry({ id: "doc-3", hash: "h3", visibleName: "Gamma" })],
				contentById,
				pageHashesByDoc,
			});
			const deps = baseDeps(before, { sync: "Tagged" });
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			expect(first.notesWritten).toBe(2);
			const transcriptions = () => (deps.ocrBackend.recognize as ReturnType<typeof vi.fn>).mock.calls.filter((call) => (call[0] as RmPage[]).length > 0).length;
			expect(transcriptions()).toBe(2);

			// The user moves both notes; main.ts follows the vault's rename events through remapRows.
			await deps.noteStore.move("Tagged/Alpha.md", "Elsewhere/Alpha.md");
			await deps.noteStore.move("Tagged/Beta.md", "Elsewhere/Beta.md");
			let rows = first.index.rows;
			rows = remapRows(rows, { kind: "file", from: "Tagged/Alpha.md", to: "Elsewhere/Alpha.md" }) ?? rows;
			rows = remapRows(rows, { kind: "file", from: "Tagged/Beta.md", to: "Elsewhere/Beta.md" }) ?? rows;

			// Only the third document changed on the device: it gained the tag. Alpha and Beta are
			// byte-identical to the first run.
			const after = fakeApi({
				rootHash: "root-2",
				entries: [tagged("doc-1", "h1", "Alpha"), tagged("doc-2", "h2", "Beta"), tagged("doc-3", "h3b", "Gamma")],
				contentById,
				pageHashesByDoc,
			});
			deps.noteStore.write.mockClear();
			deps.noteStore.move.mockClear();
			const second = await runSync({ ...deps, api: after }, { ...first.index, rows });

			expect(second.notesWritten).toBe(1);
			expect(transcriptions()).toBe(3); // the reporter's 352: only the new document is transcribed
			expect(deps.noteStore.write).toHaveBeenCalledTimes(1);
			expect(deps.noteStore.write).toHaveBeenCalledWith("Tagged/Gamma.md", expect.any(String));
			expect(deps.noteStore.move).not.toHaveBeenCalled();
			expect(await deps.noteStore.read("Elsewhere/Alpha.md")).not.toBeNull();
			expect(await deps.noteStore.read("Elsewhere/Beta.md")).not.toBeNull();
			expect(second.index.rows[notebookSyncKey("doc-1", "sync")].notePath).toBe("Elsewhere/Alpha.md");
		});

		it("does not reopen an unchanged document just because one of its tags was removed long ago (#101)", async () => {
			// The Demo vault's Alice: five rows orphaned by tags removed weeks earlier. Every full scan
			// reopened the book anyway -- downloaded, re-rendered, digest re-transcribed per cluster on a
			// metered backend -- because "any orphaned row" was read as "may have come back".
			const pageHashesByDoc = { "doc-1": { "page-a": "h-a" }, "doc-2": { "page-b": "h-b" } };
			const withPageTag = documentContent({ cPages: cPages(["page-a"]), pageTags: [{ name: "sync", timestamp: 0, pageId: "page-a" }] });
			const withoutPageTag = documentContent({ cPages: cPages(["page-a"]) });
			const two = documentContent({ cPages: cPages(["page-b"]) });
			const tagged = (id: string, hash: string, name: string) => documentEntry({ id, hash, visibleName: name, tags: [{ name: "sync", timestamp: 0 }] });

			const deps = baseDeps(
				fakeApi({ rootHash: "root-1", entries: [tagged("doc-1", "h1", "One"), documentEntry({ id: "doc-2", hash: "h2", visibleName: "Two" })], contentById: { "doc-1": withPageTag, "doc-2": two }, pageHashesByDoc }),
				{ sync: "Tagged" },
			);
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			expect(first.notesWritten).toBe(2); // the notebook and its tagged page

			// The page tag is removed on the device: its row is orphaned while the document is open.
			const removed = fakeApi({ rootHash: "root-2", entries: [tagged("doc-1", "h1b", "One"), documentEntry({ id: "doc-2", hash: "h2", visibleName: "Two" })], contentById: { "doc-1": withoutPageTag, "doc-2": two }, pageHashesByDoc });
			const second = await runSync({ ...deps, api: removed }, first.index);
			expect(second.index.rows[pageSyncKey("doc-1", "page-a", "sync")].status).toBe("orphaned");

			// Weeks later the other document gains the tag. doc-1 is byte-identical to the last run.
			const later = fakeApi({ rootHash: "root-3", entries: [tagged("doc-1", "h1b", "One"), tagged("doc-2", "h2b", "Two")], contentById: { "doc-1": withoutPageTag, "doc-2": two }, pageHashesByDoc });
			deps.noteStore.write.mockClear();
			const third = await runSync({ ...deps, api: later }, second.index);

			expect(third.notesWritten).toBe(1);
			expect(deps.noteStore.write).toHaveBeenCalledTimes(1);
			expect(deps.noteStore.write).toHaveBeenCalledWith("Tagged/Two.md", expect.any(String));
			expect(later.getContent).not.toHaveBeenCalledWith("doc-1");
		});

		it("still revives a page-tagged document that comes back from the trash with the hash it left with", async () => {
			// The case the blanket "any orphaned row reopens" rule was there for, on the one document
			// shape the notebook-tag reconcile check cannot see: page tags live in the content, which
			// is only read once the document is open. The vanish pass clears the row's hash so that
			// the return fails the hash gate instead.
			const content = documentContent({ cPages: cPages(["page-a"]), pageTags: [{ name: "todo", timestamp: 0, pageId: "page-a" }] });
			const pageHashesByDoc = { "doc-1": { "page-a": "h-a" } };
			const deps = baseDeps(fakeApi({ rootHash: "root-1", entries: [documentEntry()], contentById: { "doc-1": content }, pageHashesByDoc }), { todo: "Todo" });
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			const key = pageSyncKey("doc-1", "page-a", "todo");
			expect(first.index.rows[key].status).toBe("active");

			const gone = await runSync({ ...deps, api: fakeApi({ rootHash: "root-2", entries: [] }) }, first.index);
			expect(gone.index.rows[key].status).toBe("orphaned");

			const back = await runSync({ ...deps, api: fakeApi({ rootHash: "root-3", entries: [documentEntry()], contentById: { "doc-1": content }, pageHashesByDoc }) }, gone.index);

			expect(back.index.rows[key].status).toBe("active");
			expect(back.notesWritten).toBe(1);
		});

		it("disambiguates two tags on the same page routed to the same folder, instead of one overwriting the other", async () => {
			const entry = documentEntry();
			const content = documentContent({
				cPages: cPages(["page-a"]),
				pageTags: [
					{ name: "todo", timestamp: 0, pageId: "page-a" },
					{ name: "urgent", timestamp: 0, pageId: "page-a" },
				],
			});
			const api = fakeApi({
				rootHash: "root-x",
				entries: [entry],
				contentById: { "doc-1": content },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const deps = baseDeps(api, { todo: "Shared", urgent: "Shared" });

			const result = await runSync(deps, EMPTY_SYNC_INDEX);

			expect(result.notesWritten).toBe(2);
			const paths = Object.values(result.index.rows)
				.map((row) => row.notePath)
				.sort();
			expect(paths).toEqual(["Shared/Notebook — Page 1 (urgent).md", "Shared/Notebook — Page 1.md"]);
		});

		it("cold index: duplicates rather than clobbers (the accepted Approach A trade -- no in-note identity to re-find by)", async () => {
			const entry = documentEntry({ tags: [{ name: "sync", timestamp: 0 }] });
			const content = documentContent({ cPages: cPages(["page-a"]) });
			const api = fakeApi({
				rootHash: "root-1",
				entries: [entry],
				contentById: { "doc-1": content },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const deps = baseDeps(api, { sync: "Target" });

			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			expect(first.notesWritten).toBe(1);

			// Simulates a cold/missing index (e.g. vault synced to a fresh machine): previousIndex is
			// empty again, but the note itself still exists in the vault from the earlier sync. With
			// identity out of the note (invisible-sync-state), the sync can no longer recognise it as its
			// own -- so it writes a fresh, suffixed duplicate rather than overwriting the user's file.
			const second = await runSync(deps, EMPTY_SYNC_INDEX);

			expect(second.notesWritten).toBe(1);
			expect(deps.noteStore.write.mock.calls.map((call) => call[0])).toEqual(["Target/Notebook.md", "Target/Notebook (sync).md"]);
			expect(second.index.rows[notebookSyncKey("doc-1", "sync")].notePath).toBe("Target/Notebook (sync).md");
		});
	});

	describe("PDF-backed documents", () => {
		it("composites every page for a notebook-level tag, instead of an empty render", async () => {
			const entry = documentEntry({ fileType: "pdf", tags: [{ name: "sync", timestamp: 0 }] });
			// A PDF-backed doc: pages exist in cPages (redir -> source page) but none has a `.rm` file.
			const content = documentContent({
				fileType: "pdf",
				pageCount: 3,
				cPages: cPagesWith([{ id: "p0", redir: 0 }, { id: "p1", redir: 1 }, { id: "p2", redir: 2 }]),
			});
			const source = await makeSourcePdf([[100, 100], [200, 200], [300, 300]]);
			const api = fakeApi({
				rootHash: "root-pdf",
				entries: [entry],
				contentById: { "doc-1": content },
				sourcePdfByDoc: { "doc-1": source }, // no pageHashesByDoc: zero `.rm` files, an unannotated upload
			});
			const deps = baseDeps(api, { sync: "Target" });

			const result = await runSync(deps, EMPTY_SYNC_INDEX);

			expect(result.notesWritten).toBe(1);
			expect(api.getPdf).toHaveBeenCalledWith(expect.objectContaining({ id: "doc-1", hash: "hash-1" }));
			// All 3 source pages present -- the reported bug produced a 0-page PDF here.
			expect(await embeddedPageCount(deps.attachmentStore, "tagged-sync/attachments/doc-1.pdf")).toBe(3);
		});

		// Measured on the device: a page inserted after page 8 of a book took source page 9 -- printing a
		// page of the book, which the reader had never written on and which had a synced note of its
		// own, underneath their handwriting.
		it("draws a page inserted on the device on a blank sheet, not on the source page it displaced", async () => {
			const entry = documentEntry({ fileType: "epub", tags: [] });
			const content = documentContent({
				fileType: "epub",
				pageCount: 3,
				// The inserted page carries no `redir`: there is no source page for it to point at.
				cPages: cPagesWith([{ id: "p0", redir: 0 }, { id: "inserted" }, { id: "p1", redir: 1 }]),
				pageTags: [{ name: "sync", timestamp: 0, pageId: "inserted" }],
			});
			const source = await makeSourcePdf([[100, 100], [200, 200]]);
			const api = fakeApi({
				rootHash: "root-inserted",
				entries: [entry],
				contentById: { "doc-1": content },
				sourcePdfByDoc: { "doc-1": source },
				pageHashesByDoc: { "doc-1": { inserted: "ink-hash" } },
			});
			const deps = baseDeps(api, { sync: "Target" });

			await runSync(deps, EMPTY_SYNC_INDEX);

			const page = (await embeddedPdf(deps.attachmentStore, "tagged-sync/attachments/doc-1-inserted.pdf")).getPage(0);
			// 200x200 is the source page sitting at the inserted page's position -- the page it used to
			// borrow. A device-sized sheet is what a page with no source page of its own gets.
			expect([page.getWidth(), page.getHeight()]).not.toEqual([200, 200]);
			expect(page.getWidth()).toBeGreaterThan(300);
		});

		it("composites the source page with its annotation, and OCRs the handwriting, for a page-level tag", async () => {
			const entry = documentEntry({ fileType: "pdf", tags: [{ name: "sync", timestamp: 0 }] });
			const content = documentContent({
				fileType: "pdf",
				pageCount: 3,
				cPages: cPagesWith([{ id: "p0", redir: 0 }, { id: "p1", redir: 1 }, { id: "p2", redir: 2 }]),
				pageTags: [{ name: "todo", timestamp: 0, pageId: "p1" }],
			});
			const source = await makeSourcePdf([[100, 100], [200, 200], [300, 300]]);
			const api = fakeApi({
				rootHash: "root-pdf-page",
				entries: [entry],
				contentById: { "doc-1": content },
				sourcePdfByDoc: { "doc-1": source },
				pageHashesByDoc: { "doc-1": { p1: "anno-hash" } }, // p1 carries a handwritten annotation
			});
			const deps = {
				...baseDeps(api, { todo: "Todo" }),
				ocrBackend: fakeOcrBackend({ status: "ok", text: "my note", confidence: 88 }),
			};

			const result = await runSync(deps, EMPTY_SYNC_INDEX);

			expect(result.notesWritten).toBe(1);
			const path = "tagged-sync/attachments/doc-1-p1.pdf";
			const call = (deps.attachmentStore.writeBinary as ReturnType<typeof vi.fn>).mock.calls.find((c) => c[0] === path);
			expect((await PDFDocument.load(call![1])).getPageCount()).toBe(1);
			// The annotation scene is OCR'd (its handwriting), and its text lands in the note -- inside the
			// digest, which is what a PDF-backed unit carries instead of a transcript.
			expect((deps.ocrBackend.recognize as ReturnType<typeof vi.fn>).mock.calls[0][0]).toHaveLength(1);
			expect(deps.noteStore.write.mock.calls[0][1]).toContain("my note");
			// Page position (1-based document order) shows in the note's filename, not frontmatter.
			expect(deps.noteStore.write.mock.calls[0][0]).toContain("Page 2");
		});

		it("treats a tagged EPUB as PDF-backed: the book the device rendered, with its annotations", async () => {
			const entry = documentEntry({ fileType: "epub", tags: [{ name: "sync", timestamp: 0 }] });
			// The device converts an EPUB to a PDF on-device and keeps that render in the cloud next to
			// the `.epub`, so the document looks exactly like an uploaded PDF: cPages with redir, and
			// `getPdf` returning the rendered book (spec §2).
			const content = documentContent({
				fileType: "epub",
				pageCount: 2,
				cPages: cPagesWith([{ id: "p0", redir: 0 }, { id: "p1", redir: 1 }]),
			});
			const source = await makeSourcePdf([[100, 100], [200, 200]]);
			const api = fakeApi({
				rootHash: "root-epub",
				entries: [entry],
				contentById: { "doc-1": content },
				sourcePdfByDoc: { "doc-1": source },
				pageHashesByDoc: { "doc-1": { p1: "anno-hash" } }, // p1 carries handwriting
			});
			const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: fakeOcrBackend({ status: "ok", text: "my note", confidence: 88 }) };

			const result = await runSync(deps, EMPTY_SYNC_INDEX);

			expect(result.notesWritten).toBe(1);
			// Without the gate the doc falls into the notebook branch: no source fetch, and the ink
			// rendered on a blank page with none of the book text under it.
			expect(api.getPdf).toHaveBeenCalledWith(expect.objectContaining({ id: "doc-1", hash: "hash-1" }));
			expect(await embeddedPageCount(deps.attachmentStore, "tagged-sync/attachments/doc-1.pdf")).toBe(2);
			expect(deps.noteStore.write.mock.calls[0][1]).toContain("## Digest");
		});

		it("skips OCR for a PDF whose pages carry no handwritten annotations", async () => {
			const entry = documentEntry({ fileType: "pdf", tags: [{ name: "sync", timestamp: 0 }] });
			const content = documentContent({
				fileType: "pdf",
				pageCount: 2,
				cPages: cPagesWith([{ id: "p0", redir: 0 }, { id: "p1", redir: 1 }]),
			});
			const source = await makeSourcePdf([[100, 100], [200, 200]]);
			const api = fakeApi({
				rootHash: "root-pdf-noanno",
				entries: [entry],
				contentById: { "doc-1": content },
				sourcePdfByDoc: { "doc-1": source },
			});
			const deps = baseDeps(api, { sync: "Target" });

			await runSync(deps, EMPTY_SYNC_INDEX);

			// No `.rm` scenes -> nothing to transcribe, and the backend is not called even to be told so:
			// an unavailable one would answer "unavailable" to an empty question, and the unit's status is
			// now the worse of the digest's and the transcript's rather than the digest's alone.
			expect(deps.ocrBackend.recognize).not.toHaveBeenCalled();
		});
	});

	describe("annotation digest", () => {
		/** A PDF-backed doc whose single page carries the handwriting fixture -- the input every digest test starts from. */
		async function annotatedPdf(rootHash: string) {
			const entry = documentEntry({ fileType: "pdf", tags: [{ name: "sync", timestamp: 0 }] });
			const content = documentContent({ fileType: "pdf", pageCount: 1, cPages: cPagesWith([{ id: "p0", redir: 0 }]) });
			return fakeApi({
				rootHash,
				entries: [entry],
				contentById: { "doc-1": content },
				sourcePdfByDoc: { "doc-1": await makeSourcePdf([[100, 100]]) },
				pageHashesByDoc: { "doc-1": { p0: "anno-hash" } },
			});
		}

		/**
		 * Everything written to the attachments folder that is not the embed. It has to stay empty: the
		 * digest names where a note's handwriting sits and the vault keeps no image of it (ticket 04).
		 */
		function imagesWritten(store: AttachmentStore): string[] {
			return (store.writeBinary as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0] as string).filter((path) => !path.endsWith(".pdf"));
		}

		it("gives a PDF-backed note a digest instead of a transcript", async () => {
			const api = await annotatedPdf("root-digest");
			const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: fakeOcrBackend({ status: "ok", text: "my note", confidence: 88 }) };

			await runSync(deps, EMPTY_SYNC_INDEX);

			const written = deps.noteStore.write.mock.calls[0][1] as string;
			expect(written).toContain("## Digest");
			// The digest carries the highlights itself, so neither of the sections it replaces comes back.
			expect(written).not.toContain("## Transcript");
			expect(written).not.toContain("## Highlights");
		});

		it("transcribes a PDF-backed unit once, per margin note, never a second time over the whole scene", async () => {
			// The digest OCRs each cluster on its own, so the whole-scene pass `writeUnit` used to run
			// would be a second round of Vision processes whose result is then thrown away.
			const api = await annotatedPdf("root-once");
			const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: fakeOcrBackend({ status: "ok", text: "my note", confidence: 88 }) };

			await runSync(deps, EMPTY_SYNC_INDEX);

			const scenes = (deps.ocrBackend.recognize as ReturnType<typeof vi.fn>).mock.calls.flatMap(
				(call) => call[0] as { layers: unknown[]; highlights?: unknown[] }[],
			);
			// Every scene handed to the backend is a single cluster: one layer, no highlights. The
			// whole-scene pass would carry the page's own layers and its highlights. (`writeUnit` still
			// calls the backend with an empty page list, which returns `skipped` without spawning.)
			expect(scenes.length).toBeGreaterThan(0);
			for (const scene of scenes) {
				expect(scene.layers).toHaveLength(1);
				expect(scene.highlights ?? []).toHaveLength(0);
			}
		});

		it("still reports an unavailable backend, so the platform notice keeps firing", async () => {
			// The counter that drives the one-time "Vision cannot run here" notice now comes from the
			// digest's own transcription; a Windows user with margin notes still has to hear it.
			const api = await annotatedPdf("root-unavailable");
			const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: fakeOcrBackend({ status: "unavailable", text: "", confidence: null }) };

			const result = await runSync(deps, EMPTY_SYNC_INDEX);

			expect(result.unavailableOcrUnits).toBe(1);
			// F18: nothing is dropped -- every margin note still gets an entry, which says in words that
			// it could not be read and carries the place its handwriting sits.
			const written = deps.noteStore.write.mock.calls[0][1] as string;
			expect(written).toContain("Handwriting that could not be transcribed.");
			expect(imagesWritten(deps.attachmentStore)).toEqual([]);
		});

		// F20's default, and the trap it has to avoid: with no margin notes the digest can come out
		// empty, an empty digest falls back to `## Transcript`, and a whole-scene OCR pass would hand
		// the same handwriting back as flat page text -- worse than what the user switched off.
		it("switches margin notes off by default, and runs no OCR at all for a PDF unit", async () => {
			const api = await annotatedPdf("root-default-off");
			const { marginNotes: _off, ...deps } = {
				...baseDeps(api, { sync: "Target" }),
				ocrBackend: fakeOcrBackend({ status: "ok", text: "my note", confidence: 88 }),
			};

			await runSync(deps, EMPTY_SYNC_INDEX);

			const written = deps.noteStore.write.mock.calls[0][1] as string;
			expect(written).not.toContain("[!handwritten]");
			expect(written).not.toContain("## Transcript");
			const scenes = (deps.ocrBackend.recognize as ReturnType<typeof vi.fn>).mock.calls.flatMap((call) => call[0] as unknown[]);
			expect(scenes).toHaveLength(0);
		});

		// The reason the digest exists is a page carrying text somebody else wrote, and `fileType` is not
		// what says so: the "Read on reMarkable" extension delivers a web article as a *notebook* whose
		// text is typed into the scene. Such a page got the whole printed article read back to it by an
		// OCR pass and written into the vault as a transcript.
		it("gives a notebook whose text was typed a digest, not a transcript of its own text", async () => {
			vi.mocked(isDocumentText).mockReturnValueOnce(true); // one page, one call -- and it cleans itself up
			const entry = documentEntry({ tags: [{ name: "sync", timestamp: 0 }] });
			const api = fakeApi({
				rootHash: "root-typed",
				entries: [entry],
				contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: fakeOcrBackend({ status: "ok", text: "my note", confidence: 88 }) };

			await runSync(deps, EMPTY_SYNC_INDEX);

			const written = deps.noteStore.write.mock.calls[0][1] as string;
			expect(written).toContain("## Digest");
			expect(written).not.toContain("## Transcript");
		});

		it("reads a typed page's own text rather than fetching a source PDF it does not have", async () => {
			// `getPdf` is what a PDF-backed unit's digest reads its text from. A notebook has no such file,
			// and asking for one would fail the whole unit.
			vi.mocked(isDocumentText).mockReturnValueOnce(true); // one page, one call -- and it cleans itself up
			const entry = documentEntry({ tags: [{ name: "sync", timestamp: 0 }] });
			const api = fakeApi({
				rootHash: "root-typed-nopdf",
				entries: [entry],
				contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: fakeOcrBackend({ status: "ok", text: "my note", confidence: 88 }) };

			const result = await runSync(deps, EMPTY_SYNC_INDEX);

			expect(api.getPdf).not.toHaveBeenCalled();
			expect(result.skipErrors).toEqual([]);
		});

		it("transcribes such a page per margin note, never a second time over the whole scene", async () => {
			vi.mocked(isDocumentText).mockReturnValueOnce(true); // one page, one call -- and it cleans itself up
			const entry = documentEntry({ tags: [{ name: "sync", timestamp: 0 }] });
			const api = fakeApi({
				rootHash: "root-typed-once",
				entries: [entry],
				contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: fakeOcrBackend({ status: "ok", text: "my note", confidence: 88 }) };

			await runSync(deps, EMPTY_SYNC_INDEX);

			const scenes = (deps.ocrBackend.recognize as ReturnType<typeof vi.fn>).mock.calls.flatMap(
				(call) => call[0] as { layers: unknown[] }[],
			);
			expect(scenes.length).toBeGreaterThan(0);
			for (const scene of scenes) expect(scene.layers).toHaveLength(1);
		});

		it("leaves a handwritten notebook on the transcript path, untouched", async () => {
			const entry = documentEntry({ tags: [{ name: "sync", timestamp: 0 }] });
			const api = fakeApi({
				rootHash: "root-handwritten",
				entries: [entry],
				contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
			const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: fakeOcrBackend({ status: "ok", text: "my note", confidence: 88 }) };

			await runSync(deps, EMPTY_SYNC_INDEX);

			const written = deps.noteStore.write.mock.calls[0][1] as string;
			expect(written).toContain("## Transcript\nmy note");
			expect(written).not.toContain("## Digest");
			expect(imagesWritten(deps.attachmentStore)).toEqual([]);
		});

		// The switch's two directions, end to end. `invalidateRenders` is what the settings toggle calls;
		// without it neither sync would run at all, because nothing changed on the device.
		it("adds the notes when the setting is turned on, and takes them away again", async () => {
			const api = await annotatedPdf("root-toggle");
			const off = { ...baseDeps(api, { sync: "Target" }), marginNotes: false, ocrBackend: fakeOcrBackend({ status: "ok", text: "my note", confidence: 88 }) };

			const first = await runSync(off, EMPTY_SYNC_INDEX);
			expect(off.noteStore.write.mock.calls.at(-1)![1] as string).not.toContain("[!handwritten]");

			const on = { ...off, marginNotes: true };
			const second = await runSync(on, invalidateRenders(first.index));
			expect(on.noteStore.write.mock.calls.at(-1)![1] as string).toContain("[!handwritten]");

			const again = { ...off, noteStore: fakeNoteStore(), attachmentStore: fakeAttachmentStore() };
			await runSync(again, invalidateRenders(second.index));

			// Nothing is left behind on the way out: the entries go with the setting, and there was never
			// a file in the vault to clean up after them.
			expect(again.noteStore.write.mock.calls.at(-1)![1] as string).not.toContain("[!handwritten]");
			expect(imagesWritten(again.attachmentStore)).toEqual([]);
		});

		// Zotero spec §10 P7: switching *Write text to Zotero* or *Add the render to Zotero* on makes the
		// Zotero-linked documents due once, so the Zotero pass runs for them without a change on the tablet.
		it("rewrites a Zotero-linked document once after a Zotero switch is turned on, then skips it again", async () => {
			const api = await annotatedPdf("root-zotero-on");
			const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: fakeOcrBackend({ status: "ok", text: "my note", confidence: 88 }) };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);

			const due = await runSync(deps, invalidateRenders(first.index, ["doc-1"]));
			const settled = await runSync(deps, due.index);

			expect([first.notesWritten, due.notesWritten, settled.notesWritten]).toEqual([1, 1, 0]);
		});

		/** F15/F16, acceptance 3: the digest is regenerated wholesale every sync, so an unchanged document has to come out identical -- otherwise every sync would rewrite every note. */
		it("re-syncing an unchanged document writes the same note", async () => {
			const api = await annotatedPdf("root-twice");
			const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: fakeOcrBackend({ status: "ok", text: "my note", confidence: 88 }) };

			await runSync(deps, EMPTY_SYNC_INDEX);
			await runSync(deps, EMPTY_SYNC_INDEX);

			const writes = deps.noteStore.write.mock.calls;
			expect(writes[1][1]).toBe(writes[0][1]);
			expect(imagesWritten(deps.attachmentStore)).toEqual([]);
		});

		it("writes nothing at all for a document the change-detection gate skipped", async () => {
			const entry = documentEntry({ fileType: "pdf", hash: "hash-1", tags: [{ name: "sync", timestamp: 0 }] });
			const api = fakeApi({ rootHash: "root-new", entries: [entry] });
			const row = {
				syncKey: notebookSyncKey("doc-1", "sync"),
				docId: "doc-1",
				pageId: null,
				tag: "sync",
				entryHash: "hash-1",
				pageHash: null,
				notePath: "Target/Notebook.md",
				status: "active" as const,
				syncedAt: "2025-12-01T00:00:00.000Z",
				renderVersion: RENDER_VERSION,
			};
			const deps = baseDeps(api, { sync: "Target" });
			await deps.noteStore.write("Target/Notebook.md", "stub");

			// Past level 1 (the root hash moved), stopped by level 2 (this document's entry hash did not).
			const result = await runSync(deps, { rootHash: "root-old", mappings: mappingFingerprint({ sync: "Target" }), rows: { [row.syncKey]: row } });

			expect(result.notesWritten).toBe(0);
			expect(imagesWritten(deps.attachmentStore)).toEqual([]);
		});

		it("still writes the note, and reports the reason, when the digest build throws", async () => {
			const api = await annotatedPdf("root-digest-fails");
			const deps = baseDeps(api, { sync: "Target" });
			vi.mocked(buildDigest).mockRejectedValueOnce(new Error("digest blew up"));

			const result = await runSync(deps, EMPTY_SYNC_INDEX);

			expect(result.notesWritten).toBe(1);
			const written = deps.noteStore.write.mock.calls[0][1] as string;
			expect(written).not.toContain("## Digest");
			expect(written).toContain("![[tagged-sync/attachments/doc-1.pdf]]");
			expect(result.skipErrors).toEqual(['failed to build the digest for "Notebook" for tag "sync": Error: digest blew up']);
		});
	});

	describe("blank and empty pages", () => {
		it("keeps a blank page (no .rm file) in the notebook render, preserving later page indices", async () => {
			const entry = documentEntry({ tags: [{ name: "sync", timestamp: 0 }] });
			// Middle page has no `.rm` file and no `deleted` marker: a real, still-live page never drawn on.
			const content = documentContent({
				pageCount: 3,
				cPages: cPagesWith([{ id: "page-a" }, { id: "blank" }, { id: "page-c" }]),
				pageTags: [{ name: "todo", timestamp: 0, pageId: "page-c" }],
			});
			const api = fakeApi({
				rootHash: "root-blank",
				entries: [entry],
				contentById: { "doc-1": content },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a", "page-c": "hash-c" } }, // no hash for "blank"
			});
			const deps = baseDeps(api, { sync: "Target", todo: "Todo" });

			await runSync(deps, EMPTY_SYNC_INDEX);

			// Notebook note embeds all 3 pages, blank included -- not 2 with the blank silently dropped.
			expect(await embeddedPageCount(deps.attachmentStore, "tagged-sync/attachments/doc-1.pdf")).toBe(3);
			// The tag on the third page reports page 3, not 2 (which is what dropping the blank would give).
			const pageNote = deps.noteStore.write.mock.calls.find((c) => (c[0] as string).startsWith("Todo/"));
			expect(pageNote![0]).toContain("Page 3");
		});

		it("keeps a page whose `deleted` marker is 0, preserving later page indices", async () => {
			const entry = documentEntry({ tags: [{ name: "sync", timestamp: 0 }] });
			// A restored page keeps its `deleted` marker with value 0 -- present, but live.
			const content = documentContent({
				pageCount: 3,
				cPages: cPagesWith([{ id: "page-a" }, { id: "restored", deleted: 0 }, { id: "page-c" }]),
				pageTags: [{ name: "todo", timestamp: 0, pageId: "page-c" }],
			});
			const api = fakeApi({
				rootHash: "root-restored",
				entries: [entry],
				contentById: { "doc-1": content },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a", restored: "hash-r", "page-c": "hash-c" } },
			});
			const deps = baseDeps(api, { sync: "Target", todo: "Todo" });

			await runSync(deps, EMPTY_SYNC_INDEX);

			expect(await embeddedPageCount(deps.attachmentStore, "tagged-sync/attachments/doc-1.pdf")).toBe(3);
			const pageNote = deps.noteStore.write.mock.calls.find((c) => (c[0] as string).startsWith("Todo/"));
			expect(pageNote![0]).toContain("Page 3");
		});

		it("skips a notebook whose only pages are deleted, without writing an empty note", async () => {
			const entry = documentEntry({ tags: [{ name: "sync", timestamp: 0 }] });
			const content = documentContent({ cPages: cPagesWith([{ id: "gone", deleted: 1 }]) });
			const api = fakeApi({
				rootHash: "root-empty",
				entries: [entry],
				contentById: { "doc-1": content },
				pageHashesByDoc: { "doc-1": {} },
			});
			const deps = baseDeps(api, { sync: "Target" });

			const result = await runSync(deps, EMPTY_SYNC_INDEX);

			expect(result.notesWritten).toBe(0);
			expect(deps.noteStore.write).not.toHaveBeenCalled();
			expect(result.index.rows).toEqual({});
		});
	});
});

/**
 * Issue #115: a typed block on one page suppressed transcription of the whole notebook.
 *
 * `isDocumentText` is per page and was applied per document, so one typed page sent every page into
 * the digest; the handwritten ones produced no digest entry (there is nothing to annotate) and were
 * never transcribed either, because the digest had "run". The result was a note carrying the embed
 * and nothing else -- and zero backend requests, which is what the reporter measured.
 *
 * `buildDigest` is staged here rather than driven through a fixture. What these tests are about is
 * which pages the engine hands it, what it does with the pages it kept back, and what it writes when
 * the digest comes back empty -- none of which is a property of any `.rm` file.
 */
describe("a notebook with typed and handwritten pages (issue #115)", () => {
	/** Classifies the notebook's pages in order: `typedPages(false, true, false)` is a typed page 2. */
	function typedPages(...isDocument: boolean[]): void {
		for (const answer of isDocument) vi.mocked(isDocumentText).mockReturnValueOnce(answer);
	}

	function threePageNotebook(rootHash: string, hash = "hash-1") {
		return fakeApi({
			rootHash,
			entries: [documentEntry({ hash, visibleName: "Notebook", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a", "page-b", "page-c"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a", "page-b": "hash-b", "page-c": "hash-c" } },
		});
	}

	/** What `buildDigest` came back with, in the shape the engine reads. */
	function digestBuild(markdown: string, covered: number[], ocr: OcrStatus = "skipped") {
		return { markdown, warnings: [], ocr, covered, pages: [], ocrWarnings: [] as string[], ocrRetryable: false, unreadHandwriting: 0 };
	}

	const lastWrite = (deps: { noteStore: { write: ReturnType<typeof vi.fn> } }) => deps.noteStore.write.mock.calls.at(-1)![1] as string;
	const scenesSent = (backend: OcrBackend) => (backend.recognize as ReturnType<typeof vi.fn>).mock.calls.flatMap((call) => call[0] as RmPage[]);

	/** A dead server under the digest's margin notes is as fixable as one under a notebook, and says so the same way. */
	it("raises the digest's backend warnings as a notebook's are raised, once", async () => {
		typedPages(false, true, false);
		const warning = "Could not reach the server at http://localhost:11434/v1 — margin notes were not transcribed. Is it running?";
		vi.mocked(buildDigest).mockResolvedValueOnce({ ...digestBuild("", [], "failed"), ocrWarnings: [warning] });
		const deps = { ...baseDeps(threePageNotebook("root-digest-warning"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.backendWarnings).toEqual([warning]);
		// The diagnostics name the document, which the backend's sentence cannot.
		expect(result.skipErrors).toContainEqual(expect.stringMatching(/^Digest of ".+" for tag "sync": Could not reach the server/));
	});

	// The digest also reads pages added on the device, as whole pages: their warning is no margin note's.
	it("does not call a lost added page a margin note", async () => {
		typedPages(false, true, false);
		const warning = "Could not reach the server at http://localhost:11434/v1 — pages added on the tablet were not transcribed. Is it running?";
		vi.mocked(buildDigest).mockResolvedValueOnce({ ...digestBuild("", [], "failed"), ocrWarnings: [warning] });
		const deps = { ...baseDeps(threePageNotebook("root-digest-page-warning"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.skipErrors).toContainEqual(`Digest of "Notebook" for tag "sync": ${warning}`);
		expect(result.skipErrors.join("\n")).not.toMatch(/margin note/i);
	});

	/**
	 * A digest that lost transcriptions used to be stamped as done: the device is unchanged, so no gate
	 * reopened the document, and re-transcribe refuses a digest -- its margin notes stayed unread for good.
	 */
	describe("trying a digest's lost transcriptions again", () => {
		const key = notebookSyncKey("doc-1", "sync");
		const failedDigest = (retryable: boolean) => ({ ...digestBuild("", [], "failed"), ocrRetryable: retryable });
		const builds = () => vi.mocked(buildDigest).mock.calls.length;
		const minutesLater = (minutes: number) => () => new Date(Date.parse(NOW) + minutes * 60_000).toISOString();

		// Not on the very next sync: a server that stays off for days would otherwise have every
		// auto-sync render the PDF, ask the dead server once per note and rewrite the note.
		it("tries again an hour after nothing answered, and stops once it has read", async () => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(failedDigest(true));
			const deps = { ...baseDeps(threePageNotebook("root-retry-unreachable"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			expect(first.index.rows[key].ocrRetry).toEqual({ with: expect.any(String), retryable: true, at: NOW });

			const before = builds();
			const soon = await runSync({ ...deps, now: minutesLater(30) }, first.index);
			expect(builds() - before).toBe(0);

			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild("", [], "ok"));
			const later = await runSync({ ...deps, now: minutesLater(61) }, soon.index);

			expect(builds() - before).toBe(1);
			expect(later.index.rows[key].ocrRetry).toBeUndefined();
		});

		// A failure that repeats starts the hour again, or a dead server would be asked on every sync
		// from the second hour on.
		it("moves the hour forward when the retry fails as well", async () => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(failedDigest(true));
			const deps = { ...baseDeps(threePageNotebook("root-retry-again"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);

			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(failedDigest(true));
			const second = await runSync({ ...deps, now: minutesLater(61) }, first.index);

			expect(second.index.rows[key].ocrRetry?.at).toBe(minutesLater(61)());
		});

		// The hour counts from the failure, not from the start of the sync: the first sync of a large
		// library can take seventy minutes, and a PDF it failed near the end was due again at once.
		it("starts the hour when the digest failed, not when the sync started", async () => {
			typedPages(false, true, false);
			let clock = NOW;
			vi.mocked(buildDigest).mockImplementationOnce(async () => {
				clock = minutesLater(70)();
				return failedDigest(true);
			});
			const deps = { ...baseDeps(threePageNotebook("root-retry-long-sync"), { sync: "Target" }), ocrBackend: perPageOcrBackend(), now: () => clock };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			expect(first.index.rows[key].ocrRetry?.at).toBe(minutesLater(70)());

			const before = builds();
			await runSync({ ...deps, now: minutesLater(75) }, first.index);
			expect(builds() - before).toBe(0);
		});

		// The hour is for a server that is down. A different model is the user doing something about it.
		it("tries a different backend or model at once, within the hour", async () => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(failedDigest(true));
			const deps = { ...baseDeps(threePageNotebook("root-retry-switched"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);

			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild("", [], "ok"));
			const before = builds();
			await runSync({ ...deps, ocrBackend: { ...perPageOcrBackend(), fingerprint: "another-model" } }, first.index);

			expect(builds() - before).toBe(1);
		});

		// The hour is for auto-sync. Someone pressing "Sync now" has likely just started the server, and
		// a sync that passed the PDF by would look as if it had not noticed.
		it("tries again at once when the user syncs by hand", async () => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(failedDigest(true));
			const deps = { ...baseDeps(threePageNotebook("root-retry-manual"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);

			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild("", [], "ok"));
			const before = builds();
			await runSync({ ...deps, now: minutesLater(30), manual: true }, first.index);

			expect(builds() - before).toBe(1);
		});

		// By hand or not, a refusal comes back the same with the same model.
		it("does not try a refusal again by hand either", async () => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(failedDigest(false));
			const deps = { ...baseDeps(threePageNotebook("root-retry-manual-answered"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);

			const before = builds();
			await runSync({ ...deps, manual: true }, first.index);

			expect(builds() - before).toBe(0);
		});

		// A truncation or a refusal comes back the same with the same model: retried on every sync, it
		// would bill a metered backend for every note of the PDF each time.
		it("waits for a different backend or model when the server did answer", async () => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(failedDigest(false));
			const deps = { ...baseDeps(threePageNotebook("root-retry-answered"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);

			const before = builds();
			const same = await runSync(deps, first.index);
			expect(builds() - before).toBe(0);

			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild("", [], "ok"));
			await runSync({ ...deps, ocrBackend: { ...perPageOcrBackend(), fingerprint: "another-model" } }, same.index);
			expect(builds() - before).toBe(1);
		});

		it("leaves the note of a typed page as it was when reading the handwriting beside it again fails", async () => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild("read well", [], "ok"));
			const deps = { ...baseDeps(threePageNotebook("root-reread-typed"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };
			const { index } = await runSync(deps, EMPTY_SYNC_INDEX);
			const before = await deps.noteStore.read(index.rows[key].notePath);

			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce({ ...failedDigest(true), markdown: `> ${NOT_TRANSCRIBED}` });
			const second = await runSync(deps, invalidateRows(index, [key]));

			expect(await deps.noteStore.read(index.rows[key].notePath)).toBe(before);
			expect(second.failedOcrUnits).toBe(1);
		});

		// The skip notice tells the user to undo the edit. Had the skip dropped the retry, undoing it
		// would bring back the note -- without the margin notes it was waiting to read.
		it("keeps the retry of a note the user has edited, so undoing the edit brings it back", async () => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(failedDigest(true));
			const deps = { ...baseDeps(threePageNotebook("root-retry-edited"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			const path = first.index.rows[key].notePath;
			await deps.noteStore.write(path, (await deps.noteStore.read(path))!.replace("## Transcript", "## Transcript\nmine"));

			const second = await runSync({ ...deps, now: minutesLater(61) }, first.index);

			expect(second.editedNotesSkipped).toBe(1);
			expect(second.index.rows[key].ocrRetry).toEqual(first.index.rows[key].ocrRetry);
		});

		// Off reads nothing, and neither does a backend that cannot run here. Retrying under either
		// would rewrite the note for nothing and spend the retry the real backend still needs.
		it.each([
			["off", (): OcrBackend => ({ ...perPageOcrBackend(), id: "off", fingerprint: "off" })],
			["unavailable", (): OcrBackend => new UnavailableOcrBackend("vision")],
		])("does not retry under a backend that reads nothing (%s)", async (name, readsNothing) => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(failedDigest(true));
			const deps = { ...baseDeps(threePageNotebook(`root-retry-${name}`), { sync: "Target" }), ocrBackend: perPageOcrBackend() };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);

			const before = builds();
			const second = await runSync({ ...deps, ocrBackend: readsNothing(), now: minutesLater(61) }, first.index);

			expect(builds() - before).toBe(0);
			expect(second.index.rows[key].ocrRetry).toEqual(first.index.rows[key].ocrRetry);
		});

		// A note rewritten under Off for another reason -- here the notebook changed -- read none of the
		// margin notes the real backend lost, so it must not clear their retry.
		it("keeps the retry when a backend that reads nothing rewrites the note", async () => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(failedDigest(true));
			const deps = { ...baseDeps(threePageNotebook("root-retry-off-edit"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);

			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild("", []));
			const before = builds();
			const second = await runSync({ ...deps, api: threePageNotebook("root-retry-off-edit-2", "hash-2"), ocrBackend: { ...perPageOcrBackend(), id: "off", fingerprint: "off" } }, first.index);

			expect(builds() - before).toBe(1);
			expect(second.index.rows[key].ocrRetry).toEqual(first.index.rows[key].ocrRetry);
		});

		// "unavailable" lost the notes as surely as "failed" did, so the retry now names the backend that
		// came up empty. The one kept from before named another backend, and so reopened the PDF on
		// every sync for the same answer.
		it("writes a new retry when the retry finds the backend unavailable", async () => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(failedDigest(true));
			const deps = { ...baseDeps(threePageNotebook("root-retry-unavailable-build"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);

			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild("", [], "unavailable"));
			const before = builds();
			const second = await runSync({ ...deps, ocrBackend: { ...perPageOcrBackend(), fingerprint: "another-model" } }, first.index);

			expect(builds() - before).toBe(1);
			expect(second.index.rows[key].ocrRetry).toEqual({ with: transcriptFingerprint("another-model"), retryable: false, at: NOW });
		});

		// The server was off, and an hour later downloading the PDF failed. The build read nothing, so
		// dropping the retry here lost the margin notes the server still owed for good.
		it("keeps the retry when the digest build throws", async () => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(failedDigest(true));
			const deps = { ...baseDeps(threePageNotebook("root-retry-build-throws"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);

			typedPages(false, true, false);
			vi.mocked(buildDigest).mockRejectedValueOnce(new Error("download failed"));
			const before = builds();
			const second = await runSync({ ...deps, now: minutesLater(61) }, first.index);

			expect(builds() - before).toBe(1);
			expect(second.notesWritten).toBe(1);
			expect(second.index.rows[key].ocrRetry).toEqual(first.index.rows[key].ocrRetry);
		});

		// Synced before the downloaded model was ready: the notice used to send the reader to
		// re-transcribe, which refuses a digest, and nothing else ever read the margin notes.
		it("reads a digest again once the model that was not ready is", async () => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild("", [], "unavailable"));
			const deps = { ...baseDeps(threePageNotebook("root-retry-not-ready"), { sync: "Target" }), ocrBackend: new UnavailableOcrBackend("vision", true) };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			expect(first.index.rows[key].ocrRetry?.with).toBe(transcriptFingerprint("unavailable"));

			const before = builds();
			const waiting = await runSync({ ...deps, now: minutesLater(61) }, first.index);
			expect(builds() - before).toBe(0);

			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild("", [], "ok"));
			await runSync({ ...deps, ocrBackend: perPageOcrBackend() }, waiting.index);
			expect(builds() - before).toBe(1);
		});

		// Some notes failed, then the local engine stopped: `worstOcrStatus` calls that "unavailable",
		// which used to keep a retry there was none of. A repaired engine keeps its fingerprint, so only
		// the hour brings it back -- the backend says it was not reached.
		it("tries again an hour after the engine stopped", async () => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce({ ...digestBuild("", [], "unavailable"), ocrRetryable: true });
			const deps = { ...baseDeps(threePageNotebook("root-retry-engine-stopped"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			expect(first.index.rows[key].ocrRetry).toEqual({ with: expect.any(String), retryable: true, at: NOW });

			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild("", [], "ok"));
			const before = builds();
			await runSync({ ...deps, now: minutesLater(61) }, first.index);
			expect(builds() - before).toBe(1);
		});

		// Apple Vision on a machine it cannot run on answers "unavailable" with its real fingerprint, on
		// every page. Tried on the hour, every PDF it saw would be downloaded, rendered and rewritten for
		// the same answer; a different backend still reads it.
		it("does not try a backend that cannot run here again on the hour", async () => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild("", [], "unavailable"));
			const deps = { ...baseDeps(threePageNotebook("root-retry-cannot-run"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			expect(first.index.rows[key].ocrRetry).toEqual({ with: transcriptFingerprint("test-backend"), retryable: false, at: NOW });

			const before = builds();
			await runSync({ ...deps, now: minutesLater(61) }, first.index);
			expect(builds() - before).toBe(0);
		});

		// The reported case: a PDF whose notes 1.8.2 lost has no `ocrRetry`, because 1.8.2 never wrote
		// one, so the retry that 1.8.3 brought never reached the very notes it was built for.
		it("reads a PDF again once whose note an older version wrote with notes it could not read", async () => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild(`> ${NOT_TRANSCRIBED}`, [], "ok"));
			const deps = { ...baseDeps(threePageNotebook("root-retry-legacy"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			expect(first.index.rows[key].ocrRetry).toBeUndefined();

			const marked = await markLegacyOcrLosses(first.index, deps.noteStore, NOW, deps.ocrBackend);
			expect(marked.rows[key].ocrRetry).toEqual({ with: LEGACY_OCR_RETRY, retryable: false, at: NOW });

			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild("", [], "ok"));
			const before = builds();
			const second = await runSync(deps, marked);
			expect(builds() - before).toBe(1);
			expect(second.index.rows[key].ocrRetry).toBeUndefined();
		});

		it("leaves a note alone that reads everything, or that already waits for a retry", async () => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild("> every note read", [], "ok"));
			const deps = { ...baseDeps(threePageNotebook("root-retry-legacy-clean"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			expect(await markLegacyOcrLosses(first.index, deps.noteStore, NOW, deps.ocrBackend)).toEqual(first.index);

			const waiting: SyncIndex = { ...first.index, rows: { [key]: { ...first.index.rows[key], ocrRetry: { with: "x", retryable: true, at: NOW } } } };
			await deps.noteStore.write(waiting.rows[key].notePath, `> ${NOT_TRANSCRIBED}`);
			expect(await markLegacyOcrLosses(waiting, deps.noteStore, minutesLater(5)(), deps.ocrBackend)).toEqual(waiting);
		});

		// A sync would skip the note anyway -- it never overwrites the user's own words -- so marked, the row
		// would keep its retry for good and the diagnostics would count it as waiting forever.
		it("leaves a note alone that the user edited", async () => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild(`> ${NOT_TRANSCRIBED}`, [], "ok"));
			const deps = { ...baseDeps(threePageNotebook("root-retry-legacy-edited"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			const notePath = first.index.rows[key].notePath;
			const written = (await deps.noteStore.read(notePath)) ?? "";
			await deps.noteStore.write(notePath, written.replace(NOT_TRANSCRIBED, `${NOT_TRANSCRIBED} Read it myself: build on rock.`));

			expect(await markLegacyOcrLosses(first.index, deps.noteStore, NOW, deps.ocrBackend)).toEqual(first.index);
		});

		// Off writes the same sentence for every margin note -- it never looked -- and 1.8.3 gives such a note
		// no retry on purpose. Marked, a vault on Off would count every PDF as waiting, and the first Sync
		// now after switching to a paid backend would read, and bill, every margin note in the library.
		it("marks nothing under a backend that reads nothing", async () => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild(`> ${NOT_TRANSCRIBED}`, [], "skipped"));
			const deps = { ...baseDeps(threePageNotebook("root-retry-legacy-off"), { sync: "Target" }), ocrBackend: new OffOcrBackend() };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);

			expect(await markLegacyOcrLosses(first.index, deps.noteStore, NOW, deps.ocrBackend)).toEqual(first.index);
			expect(await markLegacyOcrLosses(first.index, deps.noteStore, NOW, new UnavailableOcrBackend("vision"))).toEqual(first.index);
		});

		// The pass is a courtesy: a note the vault cannot hand over is skipped, never the sync. Thrown, it
		// would stop every sync before it opened the tablet, and the flag would never be set.
		it("skips a note it cannot read", async () => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild(`> ${NOT_TRANSCRIBED}`, [], "ok"));
			const deps = { ...baseDeps(threePageNotebook("root-retry-legacy-unreadable"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			deps.noteStore.read = vi.fn().mockRejectedValue(new Error("ENOENT: no such file"));

			expect(await markLegacyOcrLosses(first.index, deps.noteStore, NOW, deps.ocrBackend)).toEqual(first.index);
		});

		it("counts the documents whose rows wait for a retry, for the diagnostics", async () => {
			typedPages(false, true, false);
			vi.mocked(buildDigest).mockResolvedValueOnce(failedDigest(true));
			const deps = { ...baseDeps(threePageNotebook("root-retry-count"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			expect(pendingOcrRetries(first.index)).toBe(1);

			// A PDF tagged page by page has a row per tag, each with its own digest: still one document.
			const second = { ...first.index.rows[key], syncKey: "doc-1|another", tag: "another" };
			expect(pendingOcrRetries({ ...first.index, rows: { ...first.index.rows, [second.syncKey]: second } })).toBe(1);

			const orphaned: SyncIndex = { ...first.index, rows: { [key]: { ...first.index.rows[key], status: "orphaned" } } };
			expect(pendingOcrRetries(orphaned)).toBe(0);
		});
	});

	// The reported case, end to end: one typed page with nothing marked on it. The digest builds and
	// renders nothing, and before this the note ended there -- with the two handwritten pages lost.
	it("transcribes the handwritten pages when the typed page's digest comes out empty", async () => {
		typedPages(false, true, false);
		vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild("", []));
		const deps = { ...baseDeps(threePageNotebook("root-115-empty"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };

		await runSync(deps, EMPTY_SYNC_INDEX);

		const written = lastWrite(deps);
		expect(written).toContain("## Transcript");
		expect(written).toContain("|Page 1]]\n\nhandwriting");
		expect(written).toContain("|Page 3]]\n\nhandwriting");
		expect(written).not.toContain("## Digest");
	});

	// Not transcribed and not blank: "No text on page 2" would be false printed over a page that is
	// nothing but text, and rasterising it to read the words back costs a request for a worse copy.
	it("names the typed page in the transcript rather than transcribing it", async () => {
		typedPages(false, true, false);
		vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild("", []));
		const deps = { ...baseDeps(threePageNotebook("root-115-named"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(lastWrite(deps)).toContain("*Page 2 is typed text — see the embedded page.*");
		expect(lastWrite(deps)).not.toContain("No text on page 2");
		expect(scenesSent(deps.ocrBackend)).toHaveLength(2);
	});

	// The format wall this map existed to break: `buildManagedBlock` returned a digest *instead of* a
	// transcript, so a notebook that needs both used to lose one of them.
	it("carries both sections in one note, digest first", async () => {
		typedPages(false, true, false);
		vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild("\n### Prinzipien\n\nA ==marked== sentence.", [2], "ok"));
		const deps = { ...baseDeps(threePageNotebook("root-115-both"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };

		await runSync(deps, EMPTY_SYNC_INDEX);

		const written = lastWrite(deps);
		expect(written).toContain("## Digest");
		expect(written).toContain("## Transcript");
		expect(written.indexOf("## Digest")).toBeLessThan(written.indexOf("## Transcript"));
		// The digest carries page 2, so the transcript does not point at it a second time.
		expect(written).not.toContain("Page 2 is typed text");
	});

	// A heading over one sentence is the price. The case where a reader most needs to be told why
	// there is no text is exactly the one where there is nothing else on the page to tell them.
	it("keeps a Transcript heading for an all-typed notebook, carrying only the naming line", async () => {
		typedPages(true, true, true);
		vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild("", []));
		const deps = { ...baseDeps(threePageNotebook("root-115-alltyped"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(lastWrite(deps)).toContain("## Transcript\n*Pages 1–3 are typed text — see the embedded pages.*");
		expect(scenesSent(deps.ocrBackend)).toHaveLength(0);
	});

	// The one case where "did the digest run at all" still decides something: a build that threw
	// covers nothing, so the unit is transcribed whole rather than left with an empty note.
	it("transcribes every page when the digest build throws", async () => {
		typedPages(false, true, false);
		vi.mocked(buildDigest).mockRejectedValueOnce(new Error("digest blew up"));
		const deps = { ...baseDeps(threePageNotebook("root-115-threw"), { sync: "Target" }), ocrBackend: perPageOcrBackend() };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(scenesSent(deps.ocrBackend)).toHaveLength(3);
		expect(lastWrite(deps)).toContain("## Transcript");
		expect(result.skipErrors).toContainEqual(expect.stringContaining("failed to build the digest"));
	});

	// `digest.ocr ?? ocr` was right while exactly one half of a unit ever did work. In a mixed
	// notebook both do, and preferring the digest would report a failed transcription as its "ok".
	it("reports the worse of the digest's outcome and the transcript's", async () => {
		typedPages(false, true, false);
		vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild("\n### Prinzipien\n\nx", [2], "ok"));
		const deps = { ...baseDeps(threePageNotebook("root-115-worse"), { sync: "Target" }), ocrBackend: throwingOcrBackend() };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.failedOcrUnits).toBe(1);
	});

	// Ticket 05. The device only makes a highlight where there is machine text under it, so this is a
	// short typed block on an otherwise handwritten page -- under the threshold, and therefore not a
	// digest page. Its quotes used to go down with the subsumption rule.
	it("folds an uncovered page's highlights into the transcript, under the page they were made on", async () => {
		typedPages(false, true, false);
		vi.mocked(buildDigest).mockResolvedValueOnce(digestBuild("\n### Prinzipien\n\nx", [2], "ok"));
		const api = threePageNotebook("root-115-quotes");
		api.raw.getHash = vi.fn(async ({ id: path }: ItemRef) => (path.includes("page-c") ? HIGHLIGHTED_PAGE_BYTES : PAGE_BYTES));
		const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: perPageOcrBackend() };

		await runSync(deps, EMPTY_SYNC_INDEX);

		const written = lastWrite(deps);
		const page3 = written.slice(written.indexOf("|Page 3]]"));
		// Quotes above the prose, and told apart by their form rather than by a label: the device's own
		// words are bullets, what was read off the ink is a paragraph.
		expect(page3.indexOf("\n- ")).toBeLessThan(page3.indexOf("handwriting"));
		expect(written).not.toContain("## Highlights");
	});

	it("leaves a notebook with no digest its own Highlights section", async () => {
		typedPages(false, false, false);
		const api = threePageNotebook("root-115-nodigest");
		api.raw.getHash = vi.fn(async ({ id: path }: ItemRef) => (path.includes("page-c") ? HIGHLIGHTED_PAGE_BYTES : PAGE_BYTES));
		const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: perPageOcrBackend() };

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(lastWrite(deps)).toContain("## Highlights");
		expect(lastWrite(deps)).not.toContain("## Digest");
	});
});

/**
 * Ticket 04: the net under the two routes tickets 01 and 02 closed.
 *
 * A unit written with neither a digest nor a transcript cannot pass silently, and the loss is
 * permanent without this: the device hash has not changed, so the next sync skips the document and
 * the page that vanished is never looked at again.
 */
describe("a unit that would be written with neither section", () => {
	function onePageNotebook(rootHash: string, hash: string) {
		return fakeApi({
			rootHash,
			entries: [documentEntry({ hash, visibleName: "Notebook", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
	}
	const KEY = notebookSyncKey("doc-1", "sync");
	const EMPTY_LINE = "neither a digest nor a transcript";

	// The refusal is what makes the loss non-permanent as well as visible: a skipped document records
	// no new entry hash, so whatever fixes the underlying bug repairs the note by itself next run.
	it("leaves the previous note standing, reports it, and reopens the document next run", async () => {
		const first = { ...baseDeps(onePageNotebook("root-04-a", "hash-1"), { sync: "Target" }), ocrBackend: perPageOcrBackend("real text") };
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		const path = synced.index.rows[KEY].notePath;
		expect(await first.noteStore.read(path)).toContain("real text");

		const second = {
			...baseDeps(onePageNotebook("root-04-a2", "hash-2"), { sync: "Target" }),
			noteStore: first.noteStore,
			ocrBackend: emptyPerPageOcrBackend(),
		};
		const result = await runSync(second, synced.index);

		expect(await first.noteStore.read(path)).toContain("real text");
		expect(result.notesWritten).toBe(0);
		// The counter, not just the line: `documentsSkipped` is the one part of the result that speaks
		// on screen without being asked. A bare `skipErrors` entry reaches "Copy diagnostics" and
		// nothing else.
		expect(result.documentsSkipped).toBe(1);
		expect(result.skipErrors).toContainEqual(expect.stringContaining(EMPTY_LINE));
		expect(result.index.rows[KEY].entryHash).toBe("hash-1");
	});

	// A page tag is its own unit, with its own note, and the same refusal has to hold there: one
	// tagged page of a notebook is as easy to empty as the notebook note, and just as unrecoverable.
	it("refuses the same way for a page-tagged unit", async () => {
		function onePageTag(rootHash: string, hash: string, pageHash: string) {
			return fakeApi({
				rootHash,
				entries: [documentEntry({ hash, visibleName: "Notebook", tags: [] })],
				contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]), pageTags: [{ name: "todo", timestamp: 0, pageId: "page-a" }] }) },
				pageHashesByDoc: { "doc-1": { "page-a": pageHash } },
			});
		}
		const first = { ...baseDeps(onePageTag("root-04-e", "hash-1", "page-hash-1"), { todo: "Target" }), ocrBackend: perPageOcrBackend("real text") };
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		const path = synced.index.rows[pageSyncKey("doc-1", "page-a", "todo")].notePath;
		expect(await first.noteStore.read(path)).toContain("real text");

		const second = {
			...baseDeps(onePageTag("root-04-e2", "hash-2", "page-hash-2"), { todo: "Target" }),
			noteStore: first.noteStore,
			ocrBackend: emptyPerPageOcrBackend(),
		};
		const result = await runSync(second, synced.index);

		expect(await first.noteStore.read(path)).toContain("real text");
		expect(result.documentsSkipped).toBe(1);
		expect(result.skipErrors).toContainEqual(expect.stringContaining(EMPTY_LINE));
	});

	// The render is written after the transcript and before the refusal is decided, so the refused
	// sync still leaves the new render behind -- the retry would write the same file.
	it("writes the render once, after the transcript, even when the empty block is refused", async () => {
		const first = { ...baseDeps(onePageNotebook("root-15-a", "hash-1"), { sync: "Target" }), ocrBackend: perPageOcrBackend("real text") };
		const synced = await runSync(first, EMPTY_SYNC_INDEX);

		const ocrBackend = emptyPerPageOcrBackend();
		const second = { ...baseDeps(onePageNotebook("root-15-a2", "hash-2"), { sync: "Target" }), noteStore: first.noteStore, ocrBackend };
		const result = await runSync(second, synced.index);

		expect(result.skipErrors).toContainEqual(expect.stringContaining(EMPTY_LINE));
		const writes = vi.mocked(second.attachmentStore.writeBinary).mock;
		expect(writes.calls.map(([path]) => path)).toEqual(["tagged-sync/attachments/doc-1.pdf"]);
		expect(writes.invocationCallOrder[0]).toBeGreaterThan(vi.mocked(ocrBackend.recognize).mock.invocationCallOrder[0]);
	});

	// Desk test 2026-09-13: the reader deleted a page's whole annotation layer; the render came back
	// blank and the note kept quoting the old marks, because the net took the empty block for a loss.
	// A unit that is blank on the tablet is the explanation it lacked: there is nothing left that
	// the render, drawn from the same scene, does not also lack -- so the note follows the tablet.
	it("rewrites the note when the pages themselves are empty now, and says why the sections went", async () => {
		const first = { ...baseDeps(onePageNotebook("root-04-g", "hash-1"), { sync: "Target" }), ocrBackend: perPageOcrBackend("real text") };
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		const path = synced.index.rows[KEY].notePath;
		expect(await first.noteStore.read(path)).toContain("real text");

		// The page is still there but carries nothing any more -- what a deleted layer leaves behind.
		const erased = onePageNotebook("root-04-g2", "hash-2");
		erased.raw.getHash.mockResolvedValue(BLANK_PAGE_BYTES);
		const second = { ...baseDeps(erased, { sync: "Target" }), noteStore: first.noteStore, ocrBackend: emptyPerPageOcrBackend() };
		const result = await runSync(second, synced.index);

		expect(await first.noteStore.read(path)).not.toContain("real text");
		expect(result.notesWritten).toBe(1);
		expect(result.documentsSkipped).toBe(0);
		expect(result.skipErrors).toContainEqual(expect.stringContaining("its pages are empty on the tablet now"));
		expect(result.index.rows[KEY].entryHash).toBe("hash-2");
	});

	// "Never replace content with nothing", not "never write nothing". Refusing here would leave a
	// freshly tagged blank notebook with no note at all and a skip notice on every run, forever.
	it("writes the empty note for a unit that has none yet, and reports it without a notice", async () => {
		const deps = { ...baseDeps(onePageNotebook("root-04-b", "hash-1"), { sync: "Target" }), ocrBackend: emptyPerPageOcrBackend() };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.notesWritten).toBe(1);
		expect(result.documentsSkipped).toBe(0);
		expect(result.skipErrors).toContainEqual(expect.stringContaining(`was written with ${EMPTY_LINE}`));
	});

	// The instance ticket 04 names: a one-page unit over a page that was never drawn on. It is not
	// silent because it is empty -- transcription was on, the backend was asked, and the note came back
	// with nothing in it, which is the shape the net exists to catch. It is written and not refused
	// because there is nothing there to lose.
	it("writes and reports a unit over a page that was never drawn on", async () => {
		const blankPage = fakeApi({
			rootHash: "root-04-f",
			entries: [documentEntry({ hash: "hash-1", visibleName: "Notebook", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": {} }, // no `.rm` file: a live page the user never wrote on
		});
		const deps = { ...baseDeps(blankPage, { sync: "Target" }), ocrBackend: emptyPerPageOcrBackend() };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.notesWritten).toBe(1);
		expect(result.documentsSkipped).toBe(0);
		expect(result.skipErrors).toContainEqual(expect.stringContaining(`was written with ${EMPTY_LINE}`));
	});

	// `OffOcrBackend` returns no per-page results and no text, which is exactly "I never looked".
	// An embed-only note is then what the user asked for, and it has to stay silent.
	it("says nothing when transcription is off", async () => {
		const deps = { ...baseDeps(onePageNotebook("root-04-c", "hash-1"), { sync: "Target" }), ocrBackend: fakeOcrBackend() };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.notesWritten).toBe(1);
		expect(result.skipErrors).not.toContainEqual(expect.stringContaining(EMPTY_LINE));
	});

	// A second flag for a fact that already has its own counter and its own notice is the one users
	// learn to ignore.
	it("does not report an empty note a second time when the backend was unavailable", async () => {
		const deps = { ...baseDeps(onePageNotebook("root-04-d", "hash-1"), { sync: "Target" }), ocrBackend: unavailableOcrBackend() };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.unavailableOcrUnits).toBe(1);
		expect(result.skipErrors).not.toContainEqual(expect.stringContaining(EMPTY_LINE));
	});
});

describe("the text layer (searchable PDF)", () => {
	/** A box over the page's whole ink: every stroke counts as read, so Vision's rescue pass never runs. */
	const WHOLE_PAGE = { x: 0, y: 0, w: 1, h: 1 };
	/** What Vision reads on every page: one line of two words, each with a box of its own. */
	const READ: VisionBatchResult = {
		lines: ["Rapoldeck Hütte"],
		boxes: [WHOLE_PAGE],
		words: [
			[
				{ text: "Rapoldeck", box: { x: 0, y: 0, w: 0.6, h: 1 } },
				{ text: "Hütte", box: { x: 0.7, y: 0, w: 0.3, h: 1 } },
			],
		],
		revision: 3,
	};

	/** Apple Vision as the backend, its driver answering each page from `answers` in turn (the last one repeats). */
	function vision(...answers: VisionBatchResult[]) {
		let read = 0;
		const runBatch = vi.fn(async (images: Uint8Array[]) => images.map(() => answers[Math.min(read++, answers.length - 1)]));
		return { backend: new VisionOcrBackend({ runBatch, probe: async () => true }), runBatch };
	}

	function notebook(rootHash: string, pageIds = ["page-a"]) {
		return fakeApi({
			rootHash,
			entries: [documentEntry({ hash: "hash-1", visibleName: "Notebook", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(pageIds) }) },
			pageHashesByDoc: { "doc-1": Object.fromEntries(pageIds.map((id) => [id, `hash-${id}`])) },
		});
	}

	/** The words of one page of a written attachment that are written invisibly -- the layer, and nothing the render shows. */
	async function invisibleWords(store: AttachmentStore, path: string, page = 0): Promise<string[]> {
		const doc = await embeddedPdf(store, path);
		const contents = doc.getPage(page).node.Contents();
		const refs = contents instanceof PDFArray ? contents.asArray() : contents ? [contents] : [];
		const ops = refs
			.map((ref) => {
				const stream = doc.context.lookup(ref) as PDFRawStream;
				return stream.dict.get(PDFName.of("Filter")) ? inflateSync(stream.contents).toString("latin1") : Buffer.from(stream.contents).toString("latin1");
			})
			.join("\n");
		const layers = Array.from(ops.matchAll(/BT\n3 Tr\n([\s\S]*?)\nET/g), (match) => match[1]);
		return layers.flatMap((layer) => Array.from(layer.matchAll(/<([0-9A-F]*)> Tj/g), (match) => Buffer.from(match[1], "hex").toString("latin1")));
	}

	it("lays Vision's words invisibly over the notebook's render, from the one reading that wrote the transcript", async () => {
		const { backend, runBatch } = vision(READ);
		// As the plugin wires it on a Mac: the one Vision is backend and layer reader both.
		const deps = { ...baseDeps(notebook("root-16-a"), { sync: "Target" }), ocrBackend: backend, layerReader: backend };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await invisibleWords(deps.attachmentStore, "tagged-sync/attachments/doc-1.pdf")).toEqual(["Rapoldeck ", "Hütte "]);
		expect(await deps.noteStore.read(result.index.rows[notebookSyncKey("doc-1", "sync")].notePath)).toContain("Rapoldeck Hütte");
		expect(runBatch).toHaveBeenCalledTimes(1);
		expect(vi.mocked(deps.attachmentStore.writeBinary)).toHaveBeenCalledTimes(1);
	});

	it("lays the words over a page note's render the same way", async () => {
		const api = fakeApi({
			rootHash: "root-16-b",
			entries: [documentEntry({ hash: "hash-1", visibleName: "Notebook", tags: [] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]), pageTags: [{ name: "todo", timestamp: 0, pageId: "page-a" }] }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const deps = { ...baseDeps(api, { todo: "Target" }), ocrBackend: vision(READ).backend };

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await invisibleWords(deps.attachmentStore, "tagged-sync/attachments/doc-1-page-a.pdf")).toEqual(["Rapoldeck ", "Hütte "]);
	});

	it("gives a page Vision could not read no layer, and the other pages theirs", async () => {
		const { backend } = vision(READ, { error: "unreadable_image" });
		const deps = { ...baseDeps(notebook("root-16-c", ["page-a", "page-b"]), { sync: "Target" }), ocrBackend: backend, layerReader: backend };

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await invisibleWords(deps.attachmentStore, "tagged-sync/attachments/doc-1.pdf", 0)).toEqual(["Rapoldeck ", "Hütte "]);
		expect(await invisibleWords(deps.attachmentStore, "tagged-sync/attachments/doc-1.pdf", 1)).toEqual([]);
	});

	// Typed text is real text in the render already (`drawPageText`); a second, invisible copy would
	// make every search hit it twice.
	it("gives the text typed on a page no invisible copy, while the transcript still carries it", async () => {
		const api = notebook("root-16-d");
		api.raw.getHash = vi.fn(async () => HIGHLIGHTED_PAGE_BYTES);
		vi.mocked(isDocumentText).mockReturnValueOnce(false); // the page's handwriting is transcribed, its typed text with it
		const { backend, runBatch } = vision(READ);
		const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: backend, layerReader: backend };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await deps.noteStore.read(result.index.rows[notebookSyncKey("doc-1", "sync")].notePath)).toContain("Cape Marrow");
		expect(await invisibleWords(deps.attachmentStore, "tagged-sync/attachments/doc-1.pdf")).toEqual(["Rapoldeck ", "Hütte "]);
		expect(runBatch).toHaveBeenCalledTimes(1);
	});

	// Ink that is only a marker band, say: Vision returns text off the rescue pass, and the page pass
	// it would read again holds no word. Reading it twice would find the same nothing.
	it("does not read a page again for its boxes when Vision read it as the backend and placed no word", async () => {
		const { backend, runBatch } = vision({ lines: [], boxes: [], words: [], revision: 3 }, { lines: ["Rapoldeck"], boxes: [WHOLE_PAGE], words: [[{ text: "Rapoldeck", box: WHOLE_PAGE }]], revision: 3 });
		const deps = { ...baseDeps(notebook("root-18-b"), { sync: "Target" }), ocrBackend: backend, layerReader: backend };

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await invisibleWords(deps.attachmentStore, "tagged-sync/attachments/doc-1.pdf")).toEqual([]);
		expect(runBatch).toHaveBeenCalledTimes(2); // the page and its rescue, and no third time
	});

	/** A model backend (Ollama here) that reads `answers` off the pages it is handed, in order; `null` is a page that failed. */
	function model(...answers: (string | null)[]): OcrBackend {
		return { ...scriptedPageBackend(answers), id: "ollama" };
	}

	it("lays another backend's words over the render, on the boxes Vision reads for them", async () => {
		const { backend: reader, runBatch } = vision(READ);
		const deps = { ...baseDeps(notebook("root-18-a"), { sync: "Target" }), ocrBackend: model("**Rapoldeck** Hütte"), layerReader: reader };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await invisibleWords(deps.attachmentStore, "tagged-sync/attachments/doc-1.pdf")).toEqual(["Rapoldeck ", "Hütte "]);
		expect(await deps.noteStore.read(result.index.rows[notebookSyncKey("doc-1", "sync")].notePath)).toContain("**Rapoldeck** Hütte");
		expect(runBatch).toHaveBeenCalledTimes(1);
		expect(vi.mocked(deps.attachmentStore.writeBinary)).toHaveBeenCalledTimes(1);
	});

	/** The notebook again on a later sync: `hash` is the document's, `pages` each page's own. */
	function notebookAgain(rootHash: string, hash: string, pages: Record<string, string>, bytes = PAGE_BYTES) {
		const api = fakeApi({
			rootHash,
			entries: [documentEntry({ hash, visibleName: "Notebook", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(Object.keys(pages)) }) },
			pageHashesByDoc: { "doc-1": pages },
		});
		api.raw.getHash = vi.fn(async () => bytes);
		return api;
	}

	/** A sync's backend and layer reader, as the plugin wires them on a Mac: with Apple Vision they are one. */
	const BACKENDS: [string, () => { backend: OcrBackend; reader: LayerReader; runBatch: ReturnType<typeof vision>["runBatch"] }][] = [
		[
			"another backend",
			() => {
				const { backend: reader, runBatch } = vision(READ);
				return { backend: model("Rapoldeck Hütte", "Rapoldeck Hütte"), reader, runBatch };
			},
		],
		[
			"Apple Vision",
			() => {
				const { backend, runBatch } = vision(READ);
				return { backend, reader: backend, runBatch };
			},
		],
	];

	// Page a's text comes out of the store on the second sync, unread; its layer must not go missing.
	it.each(BACKENDS)("gives a page whose text comes from the store a layer, with %s as the backend", async (_case, setUp) => {
		const pages = { "page-a": "h-a", "page-b": "h-b" };
		const before = setUp();
		const first = { ...baseDeps(notebookAgain("root-18-e", "hash-1", pages), { sync: "Target" }), ocrBackend: before.backend, layerReader: before.reader };
		const synced = await runSync(first, EMPTY_SYNC_INDEX);

		const { backend, reader } = setUp();
		const second = { ...baseDeps(notebookAgain("root-18-e2", "hash-2", { ...pages, "page-b": "h-b-edited" }), { sync: "Target" }), noteStore: first.noteStore, ocrBackend: backend, layerReader: reader };
		const result = await runSync(second, synced.index);

		expect(result.reusedPageTranscriptions).toBe(1);
		expect(await invisibleWords(second.attachmentStore, "tagged-sync/attachments/doc-1.pdf", 0)).toEqual(["Rapoldeck ", "Hütte "]);
		expect(await invisibleWords(second.attachmentStore, "tagged-sync/attachments/doc-1.pdf", 1)).toEqual(["Rapoldeck ", "Hütte "]);
	});

	// A rebuild for the renderer alone keeps the note's transcript and reads nothing for it
	// (`keepTranscript`). The boxes are read all the same: without them there is nothing to place on.
	it.each(BACKENDS)("gives a unit that keeps its whole transcript a layer, with %s as the backend", async (_case, setUp) => {
		const pages = { "page-a": "h-a", "page-b": "h-b" };
		const before = setUp();
		const first = { ...baseDeps(notebookAgain("root-18-f", "hash-1", pages, UNANCHORED_PAGE_BYTES), { sync: "Target" }), ocrBackend: before.backend, layerReader: before.reader };
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		const key = notebookSyncKey("doc-1", "sync");
		const stale: SyncIndex = { ...synced.index, rows: { [key]: { ...synced.index.rows[key], renderVersion: RENDER_VERSION - 1 } } };

		const { backend, reader, runBatch } = setUp();
		const recognize = vi.spyOn(backend, "recognize");
		const rebuild = { ...baseDeps(notebookAgain("root-18-f", "hash-1", pages, UNANCHORED_PAGE_BYTES), { sync: "Target" }), noteStore: first.noteStore, ocrBackend: backend, layerReader: reader };
		const result = await runSync(rebuild, stale);

		expect(result.notesWritten).toBe(1);
		expect(recognize).not.toHaveBeenCalled();
		expect(runBatch.mock.calls.map(([images]) => images.length)).toEqual([2]); // the boxes, once, and no transcript
		expect(await invisibleWords(rebuild.attachmentStore, "tagged-sync/attachments/doc-1.pdf", 0)).toEqual(["Rapoldeck ", "Hütte "]);
		expect(await invisibleWords(rebuild.attachmentStore, "tagged-sync/attachments/doc-1.pdf", 1)).toEqual(["Rapoldeck ", "Hütte "]);
	});

	// A model reads the typed text off the page along with the ink. Vision's page pass never sees it --
	// the rasterizer draws ink only -- so the typed words find no box and stay out of the layer.
	it("gives the text typed on a page no invisible copy when another backend read it with the handwriting", async () => {
		const api = notebook("root-18-g");
		api.raw.getHash = vi.fn(async () => HIGHLIGHTED_PAGE_BYTES);
		vi.mocked(isDocumentText).mockReturnValueOnce(false);
		const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: model("Rapoldeck Hütte\nCape Marrow"), layerReader: vision(READ).backend };

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await invisibleWords(deps.attachmentStore, "tagged-sync/attachments/doc-1.pdf")).toEqual(["Rapoldeck ", "Hütte "]);
	});

	it("gives a page the backend failed on no layer, and no Vision text in its place", async () => {
		const { backend: reader, runBatch } = vision(READ);
		const deps = { ...baseDeps(notebook("root-18-c", ["page-a", "page-b"]), { sync: "Target" }), ocrBackend: model("Rapoldeck Hütte", null), layerReader: reader };

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await invisibleWords(deps.attachmentStore, "tagged-sync/attachments/doc-1.pdf", 0)).toEqual(["Rapoldeck ", "Hütte "]);
		expect(await invisibleWords(deps.attachmentStore, "tagged-sync/attachments/doc-1.pdf", 1)).toEqual([]);
		expect(runBatch.mock.calls.map(([images]) => images.length)).toEqual([1]); // the failed page is not even read for boxes
	});

	it.each([
		["the permission is missing", { runBatch: vi.fn(), probe: async () => false }],
		["osascript fails", { runBatch: vi.fn().mockRejectedValue(new Error("osascript failed")), probe: async () => true }],
	])("writes the render without a layer when Vision cannot run at all (%s), and says nothing new", async (_case, options) => {
		const deps = { ...baseDeps(notebook("root-18-d"), { sync: "Target" }), ocrBackend: model("Rapoldeck Hütte"), layerReader: new VisionOcrBackend(options) };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await invisibleWords(deps.attachmentStore, "tagged-sync/attachments/doc-1.pdf")).toEqual([]);
		expect(result.notesWritten).toBe(1);
		expect(result.skipErrors).toEqual([]);
	});

	// "Copy diagnostics" reads this (spec §2.7). A page counts as layered only if its render carries
	// words; every other way of ending up without them counts against it.
	it.each([
		["every word is placed", () => model("Rapoldeck Hütte", "Rapoldeck Hütte"), () => vision(READ).backend, { pages: 2, layered: 2, placed: 4, leftOut: 0 }],
		["a word Vision did not see is left out", () => model("Rapoldeck Hütte Gipfel", "Rapoldeck Hütte"), () => vision(READ).backend, { pages: 2, layered: 2, placed: 4, leftOut: 1 }],
		["Vision gives no boxes for a page", () => model("Rapoldeck Hütte", "Rapoldeck Hütte"), () => vision(READ, { error: "unreadable_image" }).backend, { pages: 2, layered: 1, placed: 2, leftOut: 2 }],
		["the backend failed on a page", () => model("Rapoldeck Hütte", null), () => vision(READ).backend, { pages: 2, layered: 1, placed: 2, leftOut: 0 }],
		["Vision cannot run at all", () => model("Rapoldeck Hütte", "Rapoldeck Hütte"), () => new VisionOcrBackend({ runBatch: vi.fn(), probe: async () => false }), { pages: 2, layered: 0, placed: 0, leftOut: 4 }],
	])("counts the layer for diagnostics when %s", async (_case, backend, reader, expected) => {
		const deps = { ...baseDeps(notebook("root-21", ["page-a", "page-b"]), { sync: "Target" }), ocrBackend: backend(), layerReader: reader() };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.textLayer).toEqual(expected);
	});

	it("counts no page as layered when the layer cannot be laid over the render", async () => {
		vi.mocked(addTextLayer).mockRejectedValueOnce(new Error("pdf-lib could not load the render"));
		const deps = { ...baseDeps(notebook("root-21-b", ["page-a", "page-b"]), { sync: "Target" }), ocrBackend: model("Rapoldeck Hütte", "Rapoldeck Hütte"), layerReader: vision(READ).backend };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.textLayer).toEqual({ pages: 2, layered: 0, placed: 0, leftOut: 4 });
	});

	// Nothing was measured: off macOS there is no layer to count, and a sync that wrote no render has
	// none either. "Copy diagnostics" then keeps the figure it had rather than reading "0 of 0".
	it.each([
		["the sync has no layer reader (Windows, Linux)", "root-21-c", () => ({ ocrBackend: model("Rapoldeck Hütte") })],
		["the sync writes no render", "root-21-d", () => ({ ocrBackend: model("Rapoldeck Hütte"), layerReader: vision(READ).backend, mapped: false })],
	])("measures no layer when %s", async (_case, root, setUp) => {
		const { mapped, ...wiring } = { mapped: true, ...setUp() };
		const deps = { ...baseDeps(notebook(root), mapped ? { sync: "Target" } : { other: "Target" }), ...wiring };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.textLayer).toBeNull();
	});

	// Off macOS the plugin hands the sync no layer reader at all. One whose probe says no stands in here,
	// so the spy can show nothing was spawned however the reader got there.
	it.each([
		["transcription is off", (): OcrBackend => new OffOcrBackend(), true],
		["Apple Vision cannot run here (Windows, Linux)", (): OcrBackend => new UnavailableOcrBackend("vision"), false],
		["another backend reads on Windows or Linux", (): OcrBackend => model("Rapoldeck Hütte"), false],
	])("writes the render without a layer, and runs no Vision, when %s", async (_case, backend, onMac) => {
		const runBatch = vi.fn(async (images: Uint8Array[]) => images.map(() => READ));
		const deps = { ...baseDeps(notebook("root-16-e"), { sync: "Target" }), ocrBackend: backend(), layerReader: new VisionOcrBackend({ runBatch, probe: async () => onMac }) };

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await invisibleWords(deps.attachmentStore, "tagged-sync/attachments/doc-1.pdf")).toEqual([]);
		expect(runBatch).not.toHaveBeenCalled();
	});

	// Every note synced before 1.9.0 carries `renderVersion` 31 (spec §2.4). The first sync after the
	// update writes its PDF again, with the layer, and the backend reads almost nothing again.
	describe("a note synced before 1.9.0 (renderVersion 31)", () => {
		const key = notebookSyncKey("doc-1", "sync");
		const renderedBy31 = (index: SyncIndex): SyncIndex => ({ ...index, rows: { [key]: { ...index.rows[key], renderVersion: 31 } } });

		/**
		 * Page a has nothing placed on it and no typed text; page b is `pageB` -- by default its anchored
		 * ink is placed, which makes it worth reading again after a renderer step.
		 */
		function twoPageNotebook(pageB = PAGE_BYTES) {
			const api = notebookAgain("root-19", "hash-1", { "page-a": "h-a", "page-b": "h-b" });
			api.raw.getHash = vi.fn(async ({ id: path }: ItemRef) => (path.includes("page-b") ? pageB : UNANCHORED_PAGE_BYTES));
			return api;
		}

		/** The notebook as 1.8 left it: synced once, its row rendered by renderer 31. */
		async function syncedBefore(backend: OcrBackend, reader?: LayerReader, pageB?: typeof PAGE_BYTES) {
			const deps = { ...baseDeps(twoPageNotebook(pageB), { sync: "Target" }), ocrBackend: backend, layerReader: reader };
			return { noteStore: deps.noteStore, index: renderedBy31((await runSync(deps, EMPTY_SYNC_INDEX)).index) };
		}

		/** The first sync after the update, on the same device. */
		function upgrade(synced: Awaited<ReturnType<typeof syncedBefore>>, backend: OcrBackend, reader: LayerReader, pageB?: typeof PAGE_BYTES) {
			const deps = { ...baseDeps(twoPageNotebook(pageB), { sync: "Target" }), noteStore: synced.noteStore, ocrBackend: backend, layerReader: reader };
			return { deps, run: () => runSync(deps, synced.index) };
		}

		it.each(BACKENDS)("writes its PDF again with a layer, reading only the page whose anchors are placed, with %s as the backend", async (_case, setUp) => {
			const before = setUp();
			const synced = await syncedBefore(before.backend, before.reader);

			const { backend, reader, runBatch } = setUp();
			const recognize = vi.spyOn(backend, "recognize");
			const { deps, run } = upgrade(synced, backend, reader);
			const result = await run();

			expect(result.notesWritten).toBe(1);
			expect(result.reusedPageTranscriptions).toBe(1);
			expect(recognize.mock.calls.map(([pages]) => pages.length)).toEqual([1]);
			expect(runBatch.mock.calls.flatMap(([images]) => images)).toHaveLength(2); // each page once, for its text or for its boxes
			expect(vi.mocked(deps.attachmentStore.writeBinary)).toHaveBeenCalledTimes(1);
			expect(await invisibleWords(deps.attachmentStore, "tagged-sync/attachments/doc-1.pdf", 0)).toEqual(["Rapoldeck ", "Hütte "]);
			expect(await invisibleWords(deps.attachmentStore, "tagged-sync/attachments/doc-1.pdf", 1)).toEqual(["Rapoldeck ", "Hütte "]);
			expect(result.index.rows[key].renderVersion).toBe(RENDER_VERSION);
		});

		// Its transcript was written before typed text was transcribed at all, so it lacks words the page has.
		it("reads a page carrying typed text again, and only that page", async () => {
			const parse = vi.mocked(parseRmV6).getMockImplementation()!;
			vi.mocked(parseRmV6).mockImplementation((bytes) => {
				const page = parse(bytes);
				return { ...page, layers: page.layers.map(({ anchor: _anchor, placement: _placement, ...layer }) => layer) };
			});
			vi.mocked(isDocumentText).mockReturnValue(false); // the typed page's handwriting is transcribed, its typed text with it
			try {
				const synced = await syncedBefore(model("Rapoldeck Hütte", "Rapoldeck Hütte"), vision(READ).backend, HIGHLIGHTED_PAGE_BYTES);

				const backend = model("Rapoldeck Hütte\nCape Marrow");
				const { run } = upgrade(synced, backend, vision(READ).backend, HIGHLIGHTED_PAGE_BYTES);
				const result = await run();

				expect(result.notesWritten).toBe(1);
				expect(result.reusedPageTranscriptions).toBe(1);
				expect(vi.mocked(backend.recognize).mock.calls.map(([pages]) => pages.length)).toEqual([1]);
			} finally {
				vi.mocked(isDocumentText).mockReset();
				vi.mocked(parseRmV6).mockReset();
			}
		});

		// Off macOS the plugin hands the sync no layer reader at all; one whose probe says no stands in, so
		// the spy can show nothing was spawned.
		it("writes its PDF again without a layer on Windows or Linux, and runs no Vision", async () => {
			const synced = await syncedBefore(model("Rapoldeck Hütte", "Rapoldeck Hütte"));

			const runBatch = vi.fn(async (images: Uint8Array[]) => images.map(() => READ));
			const backend = model("Rapoldeck Hütte");
			const { deps, run } = upgrade(synced, backend, new VisionOcrBackend({ runBatch, probe: async () => false }));
			const result = await run();

			expect(result.notesWritten).toBe(1);
			expect(result.reusedPageTranscriptions).toBe(1);
			expect(vi.mocked(backend.recognize).mock.calls.map(([pages]) => pages.length)).toEqual([1]);
			expect(vi.mocked(deps.attachmentStore.writeBinary)).toHaveBeenCalledTimes(1);
			expect(await invisibleWords(deps.attachmentStore, "tagged-sync/attachments/doc-1.pdf")).toEqual([]);
			expect(runBatch).not.toHaveBeenCalled();
			expect(result.index.rows[key].renderVersion).toBe(RENDER_VERSION);
		});

		// It gets its layer through Re-transcribe instead (spec §2.5).
		it("skips it when the user edited it, and leaves its PDF as it was", async () => {
			const synced = await syncedBefore(model("Rapoldeck Hütte", "Rapoldeck Hütte"));
			const path = synced.index.rows[key].notePath;
			await synced.noteStore.write(path, (await synced.noteStore.read(path))!.replace("## Transcript", "## Transcript\ncorrected by hand"));

			const { backend: reader, runBatch } = vision(READ);
			const { deps, run } = upgrade(synced, model("Rapoldeck Hütte"), reader);
			const result = await run();

			expect(result.editedNotesSkipped).toBe(1);
			expect(result.notesWritten).toBe(0);
			expect(vi.mocked(deps.attachmentStore.writeBinary)).not.toHaveBeenCalled();
			expect(runBatch).not.toHaveBeenCalled();
			expect(await synced.noteStore.read(path)).toContain("corrected by hand");
			expect(result.index.rows[key].renderVersion).toBe(31);
		});
	});

	// Re-transcribe writes the render too, so its layer says what the new transcript says (spec §2.5).
	describe("re-transcribe", () => {
		const key = notebookSyncKey("doc-1", "sync");
		const PATH = "tagged-sync/attachments/doc-1.pdf";

		/** A two-page notebook, synced once by a model that read `before`. */
		async function synced(...before: (string | null)[]) {
			const deps = { ...baseDeps(notebook("root-20", ["page-a", "page-b"]), { sync: "Target" }), ocrBackend: model(...before), layerReader: vision(READ).backend };
			return { noteStore: deps.noteStore, index: (await runSync(deps, EMPTY_SYNC_INDEX)).index };
		}

		/** The re-transcribe's own deps: a fresh attachment store, so only what this run wrote is in it. */
		function again(noteStore: NoteStore, backend: OcrBackend, reader: LayerReader = vision(READ).backend) {
			return { api: notebook("root-20", ["page-a", "page-b"]), noteStore, attachmentStore: fakeAttachmentStore(), now: () => NOW, ocrBackend: backend, layerReader: reader };
		}

		// Both commands run the one body, `reTranscribeRow`, so both write the PDF.
		const COMMANDS: [string, (deps: ReturnType<typeof again>, index: SyncIndex) => Promise<SyncIndex>][] = [
			["Re-transcribe this note", async (deps, index) => (await reTranscribeNote(deps, index.rows[key], index)).index],
			["Re-transcribe all synced notes", async (deps, index) => (await reTranscribeAll(deps, index)).index],
		];

		it.each(COMMANDS)("lays the new transcript over the same render when a page is read again (%s)", async (_command, run) => {
			const first = await synced("Rapoldeck", "Rapoldeck");
			const deps = again(first.noteStore, model("Rapoldeck Hütte", "Rapoldeck Hütte"));

			const index = await run(deps, first.index);

			expect(await invisibleWords(deps.attachmentStore, PATH, 0)).toEqual(["Rapoldeck ", "Hütte "]);
			expect(await invisibleWords(deps.attachmentStore, PATH, 1)).toEqual(["Rapoldeck ", "Hütte "]);
			expect(vi.mocked(deps.attachmentStore.writeBinary)).toHaveBeenCalledTimes(1);
			expect(await embeddedPageCount(deps.attachmentStore, PATH)).toBe(2);
			expect(await first.noteStore.read(index.rows[key].notePath)).toContain(`![[${PATH}]]`);
			expect(index.rows[key].renderVersion).toBe(first.index.rows[key].renderVersion);
		});

		it("lays a page's earlier text over the render when the page could not be read again", async () => {
			const first = await synced("Rapoldeck Hütte", "Rapoldeck Hütte");
			const deps = again(first.noteStore, model("Rapoldeck", null));

			const { outcome } = await reTranscribeNote(deps, first.index.rows[key], first.index);

			expect(outcome).toBe("written");
			expect(await invisibleWords(deps.attachmentStore, PATH, 0)).toEqual(["Rapoldeck "]);
			expect(await invisibleWords(deps.attachmentStore, PATH, 1)).toEqual(["Rapoldeck ", "Hütte "]);
		});

		it("leaves the render as it was when nothing could be read, like the note", async () => {
			const first = await synced("Rapoldeck Hütte", "Rapoldeck Hütte");
			const deps = again(first.noteStore, model(null, null));

			const { outcome } = await reTranscribeNote(deps, first.index.rows[key], first.index);

			expect(outcome).toBe("unread");
			expect(vi.mocked(deps.attachmentStore.writeBinary)).not.toHaveBeenCalled();
		});

		// The user broke the managed block: the note keeps what it says, so the render keeps what it says.
		it("leaves the render as it was when the note has nowhere to write the transcript", async () => {
			const first = await synced("Rapoldeck", "Rapoldeck");
			await first.noteStore.write(first.index.rows[key].notePath, "# My own words, and no fence left\n");
			const deps = again(first.noteStore, model("Rapoldeck Hütte", "Rapoldeck Hütte"));

			const { outcome } = await reTranscribeNote(deps, first.index.rows[key], first.index);

			expect(outcome).toBe("no-transcript-section");
			expect(vi.mocked(deps.attachmentStore.writeBinary)).not.toHaveBeenCalled();
		});

		// The note is rewritten by then, and a lost `blockHash` would make the next sync read it as a hand edit.
		it("still hands back the refreshed block hash when the render cannot be written", async () => {
			const first = await synced("Rapoldeck", "Rapoldeck");
			const deps = again(first.noteStore, model("Rapoldeck Hütte", "Rapoldeck Hütte"));
			vi.mocked(deps.attachmentStore.writeBinary).mockRejectedValue(new Error("disk full"));

			const { outcome, index } = await reTranscribeNote(deps, first.index.rows[key], first.index);

			expect(outcome).toBe("written");
			expect(index.rows[key].blockHash).not.toBe(first.index.rows[key].blockHash);
		});

		// The sync skips a note edited by hand and leaves its render without the layer (spec §2.4).
		it("gives a note edited by hand its layer", async () => {
			const first = await synced("Rapoldeck Hütte", "Rapoldeck Hütte");
			const path = first.index.rows[key].notePath;
			await first.noteStore.write(path, (await first.noteStore.read(path))!.replace("## Transcript", "## Transcript\ncorrected by hand"));
			const deps = { ...again(first.noteStore, model("Rapoldeck Hütte", "Rapoldeck Hütte")), confirm: async () => true };

			const { outcome } = await reTranscribeNote(deps, first.index.rows[key], first.index);

			expect(outcome).toBe("written");
			expect(await invisibleWords(deps.attachmentStore, PATH, 0)).toEqual(["Rapoldeck ", "Hütte "]);
		});

		// The note's embed is hand-broken, or was written by a much older version. The render goes where the sync puts it.
		it("writes the render where the sync writes it when the note no longer embeds it", async () => {
			const first = await synced("Rapoldeck", "Rapoldeck");
			const path = first.index.rows[key].notePath;
			await first.noteStore.write(path, (await first.noteStore.read(path))!.replace(`![[${PATH}]]`, ""));
			const deps = again(first.noteStore, model("Rapoldeck Hütte", "Rapoldeck Hütte"));

			const { outcome } = await reTranscribeNote(deps, first.index.rows[key], first.index);

			expect(outcome).toBe("written");
			expect(await invisibleWords(deps.attachmentStore, PATH, 0)).toEqual(["Rapoldeck ", "Hütte "]);
		});

		it("writes a page note's render with the new layer", async () => {
			const api = () =>
				fakeApi({
					rootHash: "root-20-page",
					entries: [documentEntry({ hash: "hash-1", visibleName: "Notebook", tags: [] })],
					contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]), pageTags: [{ name: "todo", timestamp: 0, pageId: "page-a" }] }) },
					pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
				});
			const first = { ...baseDeps(api(), { todo: "Target" }), ocrBackend: model("Rapoldeck"), layerReader: vision(READ).backend };
			const synced = await runSync(first, EMPTY_SYNC_INDEX);
			const deps = { api: api(), noteStore: first.noteStore, attachmentStore: fakeAttachmentStore(), now: () => NOW, ocrBackend: model("Rapoldeck Hütte"), layerReader: vision(READ).backend };

			await reTranscribeAll(deps, synced.index);

			expect(await invisibleWords(deps.attachmentStore, "tagged-sync/attachments/doc-1-page-a.pdf")).toEqual(["Rapoldeck ", "Hütte "]);
		});

		describe("a PDF whose margin notes are kept as a digest", () => {
			const PDF_KEY = notebookSyncKey("doc-1", "sync");
			const book = async () =>
				fakeApi({
					rootHash: "root-20-digest",
					entries: [documentEntry({ fileType: "pdf", visibleName: "Book", tags: [{ name: "sync", timestamp: 0 }] })],
					contentById: { "doc-1": documentContent({ fileType: "pdf", pageCount: 2, cPages: cPagesWith([{ id: "p0", redir: 0 }, { id: "p1", redir: 1 }]) }) },
					sourcePdfByDoc: { "doc-1": await makeSourcePdf([[100, 100], [200, 200]]) },
					pageHashesByDoc: { "doc-1": { p1: "anno-hash" } },
				});

			async function syncedBook() {
				const first = { ...baseDeps(await book(), { sync: "Target" }), ocrBackend: fakeOcrBackend({ status: "ok", text: "my note", confidence: 88 }) };
				const { index } = await runSync(first, EMPTY_SYNC_INDEX);
				expect(await first.noteStore.read(index.rows[PDF_KEY].notePath)).toContain("## Digest");
				return { noteStore: first.noteStore, index, path: index.rows[PDF_KEY].notePath };
			}

			const rerun = async (noteStore: NoteStore) => {
				const ocrBackend = fakeOcrBackend({ status: "ok", text: "read again", confidence: 88 });
				return { deps: { api: await book(), noteStore, attachmentStore: fakeAttachmentStore(), now: () => NOW, ocrBackend }, ocrBackend };
			};

			// The transcript region refuses a PDF's digest, so reading its pages first paid for a certain no.
			it("sends no page in a whole-vault run, and hands the document back to be read by a sync", async () => {
				const { noteStore, index } = await syncedBook();
				const { deps, ocrBackend } = await rerun(noteStore);
				const totals: number[] = [];

				const result = await reTranscribeAll({ ...deps, onProgress: (progress) => progress.phase === "working" && totals.push(progress.total) }, index);

				expect(vi.mocked(ocrBackend.recognize)).not.toHaveBeenCalled();
				expect(result.updated).toBe(0);
				expect(result.digestRowKeys).toEqual([PDF_KEY]);
				// The bar counts what the run will do, and it will not read this PDF's pages.
				expect(totals).toEqual([]);
			});

			// No note to read means no digest to keep, so it is read like any other.
			it("counts the pages of a note gone from the vault", async () => {
				const { noteStore, index } = await syncedBook();
				const { deps } = await rerun(noteStore);
				vi.mocked(noteStore.read).mockResolvedValue(null);
				const totals: number[] = [];

				await reTranscribeAll({ ...deps, onProgress: (progress) => progress.phase === "working" && totals.push(progress.total) }, index);

				expect(totals.length).toBeGreaterThan(0);
			});

			// A sync never overwrites a note edited by hand, so reading its margin notes would pay for nothing.
			it("does not hand back a note edited by hand", async () => {
				const { noteStore, index, path } = await syncedBook();
				await noteStore.write(path, (await noteStore.read(path))!.replace("## Digest", "## Digest\ncorrected by hand"));
				const { deps } = await rerun(noteStore);

				expect((await reTranscribeAll(deps, index)).digestRowKeys).toEqual([]);
			});

			it("says so for one note, untouched or edited by hand", async () => {
				const { noteStore, index, path } = await syncedBook();
				const { deps, ocrBackend } = await rerun(noteStore);

				expect((await reTranscribeNote(deps, index.rows[PDF_KEY], index)).outcome).toBe("pdf-digest");

				await noteStore.write(path, (await noteStore.read(path))!.replace("## Digest", "## Digest\ncorrected by hand"));

				expect((await reTranscribeNote(deps, index.rows[PDF_KEY], index)).outcome).toBe("pdf-digest-edited");
				expect(vi.mocked(ocrBackend.recognize)).not.toHaveBeenCalled();
			});
		});

		// An annotated PDF or a book gets no layer in 1.9.0 (spec §2.3), so there is nothing to write again.
		it("writes no render for an annotated PDF", async () => {
			const book = async () =>
				fakeApi({
					rootHash: "root-20-pdf",
					entries: [documentEntry({ fileType: "pdf", visibleName: "Book", tags: [{ name: "sync", timestamp: 0 }] })],
					contentById: { "doc-1": documentContent({ fileType: "pdf", pageCount: 1, cPages: cPagesWith([{ id: "p0", redir: 0 }]) }) },
					sourcePdfByDoc: { "doc-1": await makeSourcePdf([[100, 100]]) },
					pageHashesByDoc: { "doc-1": { p0: "p0-anno" } },
				});
			const first = { ...baseDeps(await book(), { sync: "Target" }), marginNotes: false };
			const synced = await runSync(first, EMPTY_SYNC_INDEX);
			const deps = { api: await book(), noteStore: first.noteStore, attachmentStore: fakeAttachmentStore(), now: () => NOW, ocrBackend: model("on the margin"), layerReader: vision(READ).backend };

			const { updated } = await reTranscribeAll(deps, synced.index);

			expect(updated).toBe(1);
			expect(vi.mocked(deps.attachmentStore.writeBinary)).not.toHaveBeenCalled();
		});
	});
});

// Since a current note stays shut when its document opens for another one, nothing else would ever repair it.
describe("a unit that failed to render", () => {
	const document = async (rootHash: string, hash: string, tagged: { tags?: { name: string; timestamp: number }[]; pageTags?: { name: string; timestamp: number; pageId: string }[] }) =>
		fakeApi({
			rootHash,
			entries: [documentEntry({ fileType: "pdf", visibleName: "Book", hash, tags: tagged.tags ?? [] })],
			contentById: { "doc-1": documentContent({ fileType: "pdf", pageCount: 2, cPages: cPagesWith([{ id: "p0", redir: 0 }, { id: "p1", redir: 1 }]), pageTags: tagged.pageTags ?? [] }) },
			sourcePdfByDoc: { "doc-1": await makeSourcePdf([[100, 100], [200, 200]]) },
			pageHashesByDoc: { "doc-1": { p1: "anno-hash" } },
		});

	it.each([
		["a document tag", { tags: [{ name: "sync", timestamp: 0 }] }, notebookSyncKey("doc-1", "sync")],
		["a page tag", { pageTags: [{ name: "sync", timestamp: 0, pageId: "p1" }] }, pageSyncKey("doc-1", "p1", "sync")],
	])("under %s is tried again on the next sync", async (_, tagged, key) => {
		const deps = baseDeps(await document("root-1", "hash-1", tagged), { sync: "Target" });
		const { index } = await runSync(deps, EMPTY_SYNC_INDEX);
		const failing = await document("root-2", "hash-2", tagged);
		failing.raw.getHash.mockRejectedValue(new Error("page fetch failed"));

		const broken = await runSync({ ...deps, api: failing }, index);
		expect(broken.notesWritten).toBe(0);
		expect(broken.index.rows[key].entryHash).toBe("hash-1");

		const healed = await runSync({ ...deps, api: await document("root-3", "hash-2", tagged) }, broken.index);
		expect(healed.notesWritten).toBe(1);
		expect(healed.index.rows[key].entryHash).toBe("hash-2");
	});
});

describe("the screen the synced pages declared (send spec §7)", () => {
	// Pages that name their screen in `scene_info`: a reMarkable 2's and a Paper Pro's. PAGE_BYTES names none.
	const RM2_PAGE_BYTES = new Uint8Array(readFileSync("./test-fixtures/rmv6/weather-station-page1.rm"));
	const PRO_PAGE_BYTES = UNANCHORED_PAGE_BYTES;
	const OLDER = Date.UTC(2026, 9, 1);
	const NEWER = Date.UTC(2026, 10, 1);

	const notebook = (id: string, lastModified: number, pageHash: string) => ({
		entry: documentEntry({ id, hash: `hash-${id}`, visibleName: id, lastModified: String(lastModified), tags: [{ name: "sync", timestamp: 0 }] }),
		content: documentContent({ cPages: cPages(["p0"]) }),
		pageHashes: { p0: pageHash },
	});

	async function syncOf(docs: ReturnType<typeof notebook>[], bytesByHash: Record<string, Uint8Array>) {
		const api = fakeApi({
			rootHash: "root-1",
			entries: docs.map((doc) => doc.entry),
			contentById: Object.fromEntries(docs.map((doc) => [doc.entry.id, doc.content])),
			pageHashesByDoc: Object.fromEntries(docs.map((doc) => [doc.entry.id, doc.pageHashes])),
		});
		api.raw.getHash.mockImplementation(async ({ hash }: { hash: string }) => bytesByHash[hash]);
		return runSync(baseDeps(api, { sync: "Notes" }), EMPTY_SYNC_INDEX);
	}

	// Two tablets on one account: the listing's order must not decide which one the guess follows.
	it("reports the newest rendered document's screen, whatever order the listing has", async () => {
		const bytes = { rm2: RM2_PAGE_BYTES, pro: PRO_PAGE_BYTES };
		const older = notebook("doc-old", OLDER, "rm2");
		const newer = notebook("doc-new", NEWER, "pro");

		const expected = { tablet: "paperPro", at: new Date(NEWER).toISOString() };
		expect((await syncOf([newer, older], bytes)).screenSeen).toEqual(expected);
		expect((await syncOf([older, newer], bytes)).screenSeen).toEqual(expected);
	});

	it("reports the screen of a PDF's annotations too", async () => {
		const api = fakeApi({
			rootHash: "root-1",
			entries: [documentEntry({ fileType: "pdf", visibleName: "Book", lastModified: String(OLDER), tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ fileType: "pdf", pageCount: 1, cPages: cPagesWith([{ id: "p0", redir: 0 }]) }) },
			sourcePdfByDoc: { "doc-1": await makeSourcePdf([[595, 842]]) },
			pageHashesByDoc: { "doc-1": { p0: "rm2" } },
		});
		api.raw.getHash.mockResolvedValue(RM2_PAGE_BYTES);

		const result = await runSync(baseDeps(api, { sync: "Notes" }), EMPTY_SYNC_INDEX);

		expect(result.screenSeen).toEqual({ tablet: "rm12", at: new Date(OLDER).toISOString() });
	});

	it("reports nothing when no rendered page declares a screen, or nothing was rendered", async () => {
		expect((await syncOf([notebook("doc-1", NEWER, "plain")], { plain: PAGE_BYTES })).screenSeen).toBeNull();
		expect((await syncOf([], {})).screenSeen).toBeNull();
	});
});

describe("a document the vault sent (send spec §6, ADR 0002)", () => {
	const SENT_AT = "2026-11-13T10:00:00.000Z";
	const ORIGIN = "Specs/Login-Spec.md";
	const NOTE = "Reviews/Login-Spec — marked up.md";
	const sendOf = (overrides: Record<string, unknown> = {}): StoredVaultSends => ({
		"doc-1": { origin: ORIGIN, kind: "note", sentAt: SENT_AT, name: "Login-Spec", folderId: "f-1", ...overrides },
	});

	/**
	 * A note the vault printed, three pages on the tablet: ink on the first and the last, and by default
	 * one page tag on the middle page, which carries none -- the user tags a page, not the document.
	 */
	async function sentPdf(opts: { rootHash?: string; hash?: string; tags?: string[]; pageTags?: { name: string; pageId: string }[]; ink?: Record<string, string>; parent?: string; extra?: Entry[] } = {}) {
		return fakeApi({
			rootHash: opts.rootHash ?? "root-1",
			entries: [
				documentEntry({ hash: opts.hash ?? "hash-1", fileType: "pdf", visibleName: "Login-Spec", parent: opts.parent ?? "", tags: (opts.tags ?? []).map((name) => ({ name, timestamp: 0 })) }),
				...(opts.extra ?? []),
			],
			contentById: {
				"doc-1": documentContent({
					fileType: "pdf",
					pageCount: 3,
					cPages: cPagesWith([{ id: "p0", redir: 0 }, { id: "p1", redir: 1 }, { id: "p2", redir: 2 }]),
					pageTags: (opts.pageTags ?? [{ name: "sync", pageId: "p1" }]).map((pageTag) => ({ ...pageTag, timestamp: 0 })),
				}),
			},
			sourcePdfByDoc: { "doc-1": await makeSourcePdf([[100, 100], [100, 100], [100, 100]]) },
			pageHashesByDoc: { "doc-1": opts.ink ?? { p0: "ink-0", p2: "ink-2" } },
		});
	}

	/** The engine's deps as the plugin builds them: the record read live, the origin file in the vault. */
	async function depsWith(api: SyncApi, tagFolderMap: Record<string, string>, record: { current: StoredVaultSends }, origin = ORIGIN) {
		const deps = { ...baseDeps(api, tagFolderMap), vaultSends: () => record.current };
		await deps.noteStore.write(origin, "# Login-Spec\n");
		deps.noteStore.write.mockClear();
		return deps;
	}

	it("brings a page tag back as one note for the whole document, the marks on its untagged pages included", async () => {
		const deps = await depsWith(await sentPdf(), { sync: "Reviews" }, { current: sendOf() });

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(Object.keys(result.index.rows)).toEqual([notebookSyncKey("doc-1", "sync")]);
		expect(result.index.rows[notebookSyncKey("doc-1", "sync")].notePath).toBe(NOTE);
		expect(await embeddedPageCount(deps.attachmentStore, "tagged-sync/attachments/doc-1.pdf")).toBe(3);
		expect(vi.mocked(buildDigest).mock.calls.at(-1)![1].pages.map((page) => page.pageId)).toEqual(["p0", "p1", "p2"]);
		expect(result.sendMarks).toEqual({ "doc-1": { promotedTags: ["sync"] } });
	});

	it("keeps the page-note rule for the same PDF when the vault did not send it", async () => {
		const deps = baseDeps(await sentPdf(), { sync: "Reviews" });

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(Object.keys(result.index.rows)).toEqual([pageSyncKey("doc-1", "p1", "sync")]);
		expect(result.index.rows[pageSyncKey("doc-1", "p1", "sync")].notePath).toBe("Reviews/Login-Spec — Page 2.md");
		expect(result.sendMarks).toEqual({});
	});

	// §12 F1: the bar's total is the pre-scan's plan, and the run must walk the same one.
	it("counts the whole document in the pre-scan, the steps the run then reports", async () => {
		const onProgress = vi.fn();
		const deps = { ...(await depsWith(await sentPdf(), { sync: "Reviews" }, { current: sendOf() })), onProgress };

		await runSync(deps, EMPTY_SYNC_INDEX);

		const working = workingMessages(onProgress);
		expect(new Set(working.map((message) => message.total))).toEqual(new Set([3]));
		expect(working.at(-1)).toMatchObject({ done: 3, total: 3 });
	});

	it("writes one note per mapped tag, each in its tag's folder", async () => {
		const deps = await depsWith(await sentPdf({ tags: ["work"] }), { sync: "Reviews", work: "Work" }, { current: sendOf() });

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(Object.values(result.index.rows).map((row) => [row.tag, row.notePath])).toEqual([
			["work", "Work/Login-Spec — marked up.md"],
			["sync", NOTE],
		]);
	});

	// §6.2: a date here would read as "another copy" -- it is the same copy under its other tag.
	it("tells two tags routed to one folder apart by the tag, not by the date", async () => {
		const deps = await depsWith(await sentPdf({ tags: ["work"] }), { sync: "Reviews", work: "Reviews" }, { current: sendOf() });

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(Object.values(result.index.rows).map((row) => row.notePath)).toEqual([NOTE, "Reviews/Login-Spec — marked up (sync).md"]);
	});

	it("names a name an earlier copy's note holds with the send date", async () => {
		const deps = await depsWith(await sentPdf(), { sync: "Reviews" }, { current: sendOf() });
		await deps.noteStore.write(NOTE, "the earlier copy's note");

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.index.rows[notebookSyncKey("doc-1", "sync")].notePath).toBe("Reviews/Login-Spec — marked up 2026-11-13.md");
		expect(await deps.noteStore.read(NOTE)).toBe("the earlier copy's note");
	});

	it("names its origin in the callout, with a link that opens it", async () => {
		const deps = await depsWith(await sentPdf(), { sync: "Reviews" }, { current: sendOf() });

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await deps.noteStore.read(NOTE)).toContain("do not edit\n> Every sync rewrites this note. Keep your own thoughts in a separate note and link back to this one.\n> Sent from [[Specs/Login-Spec|Login-Spec]] on 2026-11-13\n");
	});

	// `[[C# notes]]` would be read as a link to the heading " notes" of a note called "C".
	it("links an origin whose path holds # with a Markdown link", async () => {
		const origin = "Specs/C# notes.md";
		const deps = await depsWith(await sentPdf(), { sync: "Reviews" }, { current: sendOf({ origin }) }, origin);

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await deps.noteStore.read(NOTE)).toContain("> Sent from [C# notes](<Specs/C# notes.md>) on 2026-11-13\n");
	});

	describe("the document gate (§6.1)", () => {
		it("does not open a reviewed document again when only something else on the account changed", async () => {
			const record = { current: sendOf() };
			const deps = await depsWith(await sentPdf(), { sync: "Reviews" }, record);
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			record.current = applySyncMarks(record.current, first.sendMarks);
			const api = await sentPdf({ rootHash: "root-2" });

			await runSync({ ...deps, api }, first.index);

			expect(api.getContent).not.toHaveBeenCalled();
		});

		// What the field is for: the listing has no page tags, so the row from one never matches it.
		it("would open it on every sync without the page tags the last opening promoted", async () => {
			const deps = await depsWith(await sentPdf(), { sync: "Reviews" }, { current: sendOf() });
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			const api = await sentPdf({ rootHash: "root-2" });

			await runSync({ ...deps, api }, first.index);

			expect(api.getContent).toHaveBeenCalledTimes(2);
		});

		it("opens it when a folder tag is taken off, and orphans that tag's note", async () => {
			const record = { current: sendOf() };
			const folder = (tags: string[], hash: string) => collectionEntry({ hash, tags: tags.map((name) => ({ name, timestamp: 0 })) });
			const deps = await depsWith(await sentPdf({ parent: "folder-1", extra: [folder(["work"], "folder-a")] }), { sync: "Reviews", work: "Work" }, record);
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			record.current = applySyncMarks(record.current, first.sendMarks);
			// A folder tag moves the folder's hash, never the document's.
			const api = await sentPdf({ rootHash: "root-2", parent: "folder-1", extra: [folder([], "folder-b")] });

			const second = await runSync({ ...deps, api }, first.index);

			expect(api.getContent).toHaveBeenCalled();
			expect(second.index.rows[notebookSyncKey("doc-1", "work")].status).toBe("orphaned");
			expect(second.index.rows[notebookSyncKey("doc-1", "sync")].status).toBe("active");
		});
	});

	describe("the origin line (§6.3)", () => {
		// §12 F5, and §11 P1: Obsidian rewrites the link inside the note when the origin is renamed with
		// "Automatically update internal links" on. Hashed, that rewrite read as the user's own edit and
		// the note was never written again.
		it("still writes the note after Obsidian rewrote the link on a rename, and names the new path", async () => {
			const record = { current: sendOf() };
			const deps = await depsWith(await sentPdf(), { sync: "Reviews" }, record);
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			await deps.noteStore.move(ORIGIN, "Specs/Login.md");
			await deps.noteStore.write(NOTE, (await deps.noteStore.read(NOTE))!.replace("[[Specs/Login-Spec|", "[[Specs/Login|"));
			record.current = { "doc-1": { ...(record.current["doc-1"] as object), origin: "Specs/Login.md" } };

			const second = await runSync({ ...deps, api: await sentPdf({ rootHash: "root-2", hash: "hash-2" }) }, first.index);

			expect([second.editedNotesSkipped, second.notesWritten]).toEqual([0, 1]);
			expect(await deps.noteStore.read(NOTE)).toContain("> Sent from [[Specs/Login|Login]] on 2026-11-13\n");
		});

		it("still leaves the note alone when the user wrote anywhere else in its block", async () => {
			const deps = await depsWith(await sentPdf(), { sync: "Reviews" }, { current: sendOf() });
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			await deps.noteStore.write(NOTE, (await deps.noteStore.read(NOTE))!.replace("\n<!-- tagged-sync:end -->", "\nmy own words\n<!-- tagged-sync:end -->"));

			const second = await runSync({ ...deps, api: await sentPdf({ rootHash: "root-2", hash: "hash-2" }) }, first.index);

			expect([second.editedNotesSkipped, second.notesWritten]).toEqual([1, 0]);
			expect(await deps.noteStore.read(NOTE)).toContain("my own words");
		});

		it("turns into the file's name once the origin is gone, at the next write and not before", async () => {
			const deps = await depsWith(await sentPdf(), { sync: "Reviews" }, { current: sendOf() });
			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			await deps.noteStore.move(ORIGIN, "elsewhere.md"); // the fake store has no delete: gone from its path is what counts
			deps.noteStore.write.mockClear();

			const unchanged = await runSync({ ...deps, api: await sentPdf({ rootHash: "root-2" }) }, first.index);
			expect(deps.noteStore.write).not.toHaveBeenCalled();
			await runSync({ ...deps, api: await sentPdf({ rootHash: "root-3", hash: "hash-2" }) }, unchanged.index);

			expect(await deps.noteStore.read(NOTE)).toContain('> Sent from "Login-Spec" on 2026-11-13 — no longer in the vault\n');
		});
	});

	describe("Zotero (§6.4)", () => {
		const pass = (seen: string[]): ZoteroPass => ({
			run: async (unit) => {
				seen.push(unit.docId);
				return { line: null, links: {}, keys: {}, notices: [] };
			},
		});

		it("never matches a note the vault printed", async () => {
			const seen: string[] = [];
			const deps = await depsWith(await sentPdf(), { sync: "Reviews" }, { current: sendOf() });

			await runSync({ ...deps, zotero: pass(seen) }, EMPTY_SYNC_INDEX);

			expect(seen).toEqual([]);
			expect(deps.api.getPdf).toHaveBeenCalled(); // rendered all the same -- only the matching is left out
		});

		it("passes a PDF the vault sent through it like any PDF", async () => {
			const seen: string[] = [];
			const deps = await depsWith(await sentPdf(), { sync: "Reviews" }, { current: sendOf({ kind: "pdf", origin: "Papers/Login-Spec.pdf" }) }, "Papers/Login-Spec.pdf");

			await runSync({ ...deps, zotero: pass(seen) }, EMPTY_SYNC_INDEX);

			expect(seen).toEqual(["doc-1"]);
			expect(await deps.noteStore.read(NOTE)).toContain("> Sent from [[Papers/Login-Spec.pdf|Login-Spec]] on 2026-11-13\n");
		});
	});

	describe("marks but no tag (§6.5)", () => {
		const NO_TAG = '"Login-Spec" has marks on it but no sync tag, so nothing came back. Tag it, or any page of it, with "sync" on the tablet.';
		const entriesAsked = (api: SyncApi) => vi.mocked(api.raw.getEntries).mock.calls.filter(([ref]) => ref.id === "doc-1").length;

		it("says once that a sent copy has marks but no tag, and not again at the next sync", async () => {
			const record = { current: sendOf() };
			const deps = await depsWith(await sentPdf({ pageTags: [] }), { sync: "Reviews" }, record);

			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			record.current = applySyncMarks(record.current, first.sendMarks);
			const api = await sentPdf({ rootHash: "root-2", hash: "hash-2", pageTags: [] });
			const second = await runSync({ ...deps, api }, first.index);

			expect(first.vaultSendNotices).toEqual([NO_TAG]);
			expect(first.sendMarks).toEqual({ "doc-1": { inkCheckedHash: "hash-1", saidNoTag: true } });
			expect(second.vaultSendNotices).toEqual([]);
			expect(entriesAsked(api)).toBe(0);
		});

		it("looks at a copy without marks once per change of its hash, and says nothing", async () => {
			const record = { current: sendOf() };
			const deps = await depsWith(await sentPdf({ pageTags: [], ink: {} }), { sync: "Reviews" }, record);

			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			record.current = applySyncMarks(record.current, first.sendMarks);
			const unchanged = await sentPdf({ rootHash: "root-2", pageTags: [], ink: {} });
			await runSync({ ...deps, api: unchanged }, first.index);
			const changed = await sentPdf({ rootHash: "root-3", hash: "hash-2", pageTags: [] });
			const third = await runSync({ ...deps, api: changed }, first.index);

			expect(first.vaultSendNotices).toEqual([]);
			expect(entriesAsked(deps.api)).toBe(1);
			expect(entriesAsked(unchanged)).toBe(0);
			expect(third.vaultSendNotices).toEqual([NO_TAG]);
		});

		it("says nothing of a document the vault did not send", async () => {
			const deps = baseDeps(await sentPdf({ pageTags: [] }), { sync: "Reviews" });

			const result = await runSync(deps, EMPTY_SYNC_INDEX);

			expect(result.vaultSendNotices).toEqual([]);
			expect(entriesAsked(deps.api)).toBe(0);
		});

		it("says nothing when the look fails, and looks again at the next sync", async () => {
			const api = await sentPdf({ pageTags: [] });
			api.raw.getEntries.mockRejectedValueOnce(new Error("HTTP 503"));
			const deps = await depsWith(api, { sync: "Reviews" }, { current: sendOf() });

			const failed = await runSync(deps, EMPTY_SYNC_INDEX);
			const next = await runSync({ ...deps, api: await sentPdf({ rootHash: "root-2", pageTags: [] }) }, failed.index);

			expect(failed.vaultSendNotices).toEqual([]);
			expect(failed.sendMarks).toEqual({});
			expect(failed.skipErrors).toEqual(['failed to look for marks on "Login-Spec": Error: HTTP 503']);
			expect(next.vaultSendNotices).toEqual([NO_TAG]);
		});

		// "Nothing came back" would be false: a note did, and only its tag was taken off since.
		it("says nothing of a copy whose tag was taken off after its note came back", async () => {
			const record = { current: sendOf() };
			const deps = await depsWith(await sentPdf(), { sync: "Reviews" }, record);
			const tagged = await runSync(deps, EMPTY_SYNC_INDEX);
			record.current = applySyncMarks(record.current, tagged.sendMarks);

			const untagged = await runSync({ ...deps, api: await sentPdf({ rootHash: "root-2", hash: "hash-2", pageTags: [] }) }, tagged.index);
			const again = await runSync({ ...deps, api: await sentPdf({ rootHash: "root-3", hash: "hash-3", pageTags: [] }) }, untagged.index);

			expect(untagged.index.rows[notebookSyncKey("doc-1", "sync")].status).toBe("orphaned");
			expect([untagged.vaultSendNotices, again.vaultSendNotices]).toEqual([[], []]);
		});

		it("names every mapped tag when there are several", async () => {
			const deps = await depsWith(await sentPdf({ pageTags: [] }), { sync: "Reviews", work: "Work" }, { current: sendOf() });

			const result = await runSync(deps, EMPTY_SYNC_INDEX);

			expect(result.vaultSendNotices).toEqual(['"Login-Spec" has marks on it but no sync tag, so nothing came back. Tag it, or any page of it, with one of your sync tags ("sync", "work") on the tablet.']);
		});
	});

	describe("handwriting not read (§6.5)", () => {
		const UNREAD = '"Login-Spec" has handwriting on it that was not read. Switch on "Your notes on PDFs" in the settings to get it as text.';
		/** As the plugin ships: *Your notes on PDFs* off (`baseDeps` turns it on for the digest's own tests). */
		const switchedOff = async (api: SyncApi, tagFolderMap: Record<string, string>, record: { current: StoredVaultSends }) => ({
			...(await depsWith(api, tagFolderMap, record)),
			marginNotes: false,
		});

		it("says once that a sent copy's handwriting was not read, and not again at the next write", async () => {
			const record = { current: sendOf() };
			const deps = await switchedOff(await sentPdf(), { sync: "Reviews" }, record);

			const first = await runSync(deps, EMPTY_SYNC_INDEX);
			record.current = applySyncMarks(record.current, first.sendMarks);
			const second = await runSync({ ...deps, api: await sentPdf({ rootHash: "root-2", hash: "hash-2" }) }, first.index);

			expect(first.vaultSendNotices).toEqual([UNREAD]);
			expect(first.sendMarks["doc-1"]).toMatchObject({ saidUnread: true });
			expect(second.notesWritten).toBe(1);
			expect(second.vaultSendNotices).toEqual([]);
		});

		it("says it once for a copy that comes back under two tags", async () => {
			const deps = await switchedOff(await sentPdf({ tags: ["work"] }), { sync: "Reviews", work: "Work" }, { current: sendOf() });

			const result = await runSync(deps, EMPTY_SYNC_INDEX);

			expect(result.vaultSendNotices).toEqual([UNREAD]);
		});

		// The flag could be written into such an entry and never read back: said on every write, for good.
		it("never says it of a copy whose record this build cannot read", async () => {
			const deps = await switchedOff(await sentPdf(), { sync: "Reviews" }, { current: { "doc-1": { origin: ORIGIN, kind: "a newer kind" } } });

			const result = await runSync(deps, EMPTY_SYNC_INDEX);

			expect(result.notesWritten).toBe(1);
			expect(result.vaultSendNotices).toEqual([]);
		});

		it("never says it with Your notes on PDFs on", async () => {
			const deps = { ...(await depsWith(await sentPdf(), { sync: "Reviews" }, { current: sendOf() })), marginNotes: true };

			const result = await runSync(deps, EMPTY_SYNC_INDEX);

			expect(result.vaultSendNotices).toEqual([]);
		});

		it("never says it of a document the vault did not send", async () => {
			const deps = { ...baseDeps(await sentPdf({ tags: ["sync"] }), { sync: "Reviews" }), marginNotes: false };

			const result = await runSync(deps, EMPTY_SYNC_INDEX);

			expect(result.vaultSendNotices).toEqual([]);
		});

		// A blank page added for a longer remark is exactly where a reviewer writes one.
		it("counts ink on a page added on the tablet", async () => {
			const api = await sentPdf({ ink: { added: "ink-added" } });
			const content = documentContent({
				fileType: "pdf",
				pageCount: 3,
				cPages: cPagesWith([{ id: "p0", redir: 0 }, { id: "p1", redir: 1 }, { id: "p2", redir: 2 }, { id: "added" }]),
				pageTags: [{ name: "sync", pageId: "p1", timestamp: 0 }],
			});
			api.getContent.mockResolvedValue(content);
			const deps = await switchedOff(api, { sync: "Reviews" }, { current: sendOf() });

			const result = await runSync(deps, EMPTY_SYNC_INDEX);

			expect(vi.mocked(buildDigest).mock.calls.at(-1)![1].pages.find((page) => page.pageId === "added")?.appended).toBe(true);
			expect(result.vaultSendNotices).toEqual([UNREAD]);
		});
	});

	// §12 F12: the README's "tag it when you want it back" rests on what a copy nobody wrote on gives.
	it("brings a tagged copy nobody wrote on back as the callout and the render, with no digest", async () => {
		const deps = await depsWith(await sentPdf({ tags: ["sync"], pageTags: [], ink: {} }), { sync: "Reviews" }, { current: sendOf() });

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		const note = (await deps.noteStore.read(NOTE))!;
		expect(result.notesWritten).toBe(1);
		expect(note).toContain("> Sent from [[Specs/Login-Spec|Login-Spec]] on 2026-11-13\n\n![[tagged-sync/attachments/doc-1.pdf]]\n");
		expect(note).not.toContain("## Digest");
		// For diagnostics only, as for any tagged PDF nobody wrote on: no notice says it.
		expect(result.skipErrors).toContain('"Login-Spec" for tag "sync" was written with neither a digest nor a transcript');
	});
});

describe("a digest read again with nothing changed on the tablet", () => {
	const KEY = notebookSyncKey("doc-1", "sync");
	const OTHER_KEY = notebookSyncKey("doc-1", "other");
	const READ = { status: "ok", text: "my good reading", confidence: 88 } as const;
	const DEAD = { status: "failed", text: "", confidence: null } as const;

	const book = async (hash = "hash-1", tags = [{ name: "sync", timestamp: 0 }]) =>
		fakeApi({
			rootHash: `root-${hash}`,
			entries: [documentEntry({ fileType: "pdf", visibleName: "Book", hash, tags })],
			contentById: { "doc-1": documentContent({ fileType: "pdf", pageCount: 2, cPages: cPagesWith([{ id: "p0", redir: 0 }, { id: "p1", redir: 1 }]) }) },
			sourcePdfByDoc: { "doc-1": await makeSourcePdf([[100, 100], [200, 200]]) },
			pageHashesByDoc: { "doc-1": { p1: "anno-hash" } },
		});

	async function synced() {
		const deps = { ...baseDeps(await book(), { sync: "Target" }), ocrBackend: fakeOcrBackend(READ) };
		const { index } = await runSync(deps, EMPTY_SYNC_INDEX);
		const path = index.rows[KEY].notePath;
		const before = (await deps.noteStore.read(path))!;
		expect(before).toContain("my good reading");
		return { deps, index, path, before };
	}

	// The backend was off, or refused: nothing about the note is better for trying, and a sync must not
	// trade a good reading for "could not be transcribed".
	it.each(["failed", "unavailable"] as const)("keeps the note as it was when the reading comes back %s", async (status) => {
		const { deps, index, path, before } = await synced();

		const again = await runSync({ ...deps, api: await book(), ocrBackend: fakeOcrBackend({ ...DEAD, status }) }, invalidateRows(index, [KEY]));

		expect(await deps.noteStore.read(path)).toBe(before);
		expect(again.notesWritten).toBe(0);
		expect(again.index.rows[KEY].renderVersion).toBe(RENDER_VERSION);
		expect(again.index.rows[KEY].ocrRetry?.with).toBeDefined();
	});

	// A refusal repeats with the same backend, and on a paid one it would bill every sync.
	it("does not try again with the same backend", async () => {
		const { deps, index } = await synced();
		const dead = fakeOcrBackend(DEAD);
		const again = await runSync({ ...deps, api: await book(), ocrBackend: dead }, invalidateRows(index, [KEY]));
		vi.mocked(dead.recognize).mockClear();

		await runSync({ ...deps, api: await book(), ocrBackend: dead }, again.index);

		expect(vi.mocked(dead.recognize)).not.toHaveBeenCalled();
	});

	it("reads it again under another backend, and writes that", async () => {
		const { deps, index, path } = await synced();
		const again = await runSync({ ...deps, api: await book(), ocrBackend: fakeOcrBackend(DEAD) }, invalidateRows(index, [KEY]));

		await runSync({ ...deps, api: await book(), ocrBackend: { ...fakeOcrBackend({ ...READ, text: "a better reading" }), fingerprint: "better" } }, again.index);

		expect(await deps.noteStore.read(path)).toContain("a better reading");
	});

	// The tablet changed, so the old note describes a page that is gone: it has to be written.
	it("writes the note when the tablet did change", async () => {
		const { deps, index, path } = await synced();

		await runSync({ ...deps, api: await book("hash-2"), ocrBackend: fakeOcrBackend(DEAD) }, index);

		expect(await deps.noteStore.read(path)).toContain(NOT_TRANSCRIBED);
	});

	it("keeps the note when the digest build throws", async () => {
		const { deps, index, path, before } = await synced();
		vi.mocked(buildDigest).mockRejectedValueOnce(new Error("digest blew up"));

		const again = await runSync({ ...deps, api: await book(), ocrBackend: fakeOcrBackend(READ) }, invalidateRows(index, [KEY]));

		expect(await deps.noteStore.read(path)).toBe(before);
		expect(again.notesWritten).toBe(0);
	});

	// The build said nothing about the note, so what made it due still stands.
	it("tries again on the next sync after the digest build threw, when no retry was waiting", async () => {
		const { deps, index } = await synced();
		vi.mocked(buildDigest).mockRejectedValueOnce(new Error("digest blew up"));
		const again = await runSync({ ...deps, api: await book(), ocrBackend: fakeOcrBackend(READ) }, invalidateRows(index, [KEY]));
		expect(again.index.rows[KEY].ocrRetry).toBeUndefined();

		const next = await runSync({ ...deps, api: await book(), ocrBackend: fakeOcrBackend(READ) }, again.index);

		expect(next.notesWritten).toBe(1);
	});

	it.each([
		["failed", "failedOcrUnits"],
		["unavailable", "unavailableOcrUnits"],
	] as const)("reports a note kept for a reading that came back %s", async (status, count) => {
		const { deps, index } = await synced();

		const again = await runSync({ ...deps, api: await book(), ocrBackend: fakeOcrBackend({ ...DEAD, status }) }, invalidateRows(index, [KEY]));

		expect(again[count]).toBe(1);
	});

	// A backfill, or *Push to Readwise again*, makes the note due for its record. A refusal is not tried
	// again under the same backend, so the highlights would otherwise stay out of Readwise for good.
	it("still records a kept note for Readwise, named without the Zotero pass", async () => {
		const { deps, index } = await synced();
		const units: ReadwiseUnit[] = [];
		const readwise: ReadwiseRecorder = {
			record: async (unit) => {
				units.push(unit);
			},
		};

		await runSync({ ...deps, api: await book(), ocrBackend: fakeOcrBackend(DEAD), readwise }, invalidateRows(index, [KEY]));

		expect(units).toHaveLength(1);
		expect(units[0]).toMatchObject({ docId: "doc-1", scope: "document" });
		expect(units[0].embedPath).toMatch(/\/doc-1\.pdf$/);
		expect(await units[0].sources()).toEqual({ visibleName: "Book" });
	});

	it("records nothing for a note kept because the digest build threw", async () => {
		const { deps, index } = await synced();
		const record = vi.fn(async () => {});
		vi.mocked(buildDigest).mockRejectedValueOnce(new Error("digest blew up"));

		await runSync({ ...deps, api: await book(), ocrBackend: fakeOcrBackend(READ), readwise: { record } }, invalidateRows(index, [KEY]));

		expect(record).not.toHaveBeenCalled();
	});

	// The note belongs somewhere else now, so keeping it would leave it in the wrong place.
	it("writes the note when its tag now goes to another folder", async () => {
		const { deps, index } = await synced();
		const moved = baseDeps(await book(), { sync: "Elsewhere" });

		const again = await runSync({ ...moved, noteStore: deps.noteStore, attachmentStore: deps.attachmentStore, ocrBackend: fakeOcrBackend(DEAD) }, invalidateRows(index, [KEY]));

		expect(again.notesWritten).toBe(1);
		expect(again.index.rows[KEY].notePath).toMatch(/^Elsewhere\//);
	});

	it("writes the note when its tag was renamed", async () => {
		const { deps, index } = await synced();
		const renamed = baseDeps(await book("hash-1", [{ name: "other", timestamp: 0 }]), { sync: "Target", other: "Target" });

		const again = await runSync({ ...renamed, noteStore: deps.noteStore, attachmentStore: deps.attachmentStore, ocrBackend: fakeOcrBackend(DEAD) }, index);

		expect(again.notesWritten).toBe(1);
		expect(again.index.rows[OTHER_KEY]).toBeDefined();
	});

	it("brings back a note deleted from the vault, whatever the reading", async () => {
		const { deps, index } = await synced();
		vi.mocked(deps.noteStore.read).mockResolvedValue(null);

		const again = await runSync({ ...deps, api: await book(), ocrBackend: fakeOcrBackend(DEAD) }, invalidateRows(index, [KEY]));

		expect(again.notesWritten).toBe(1);
	});

	it("keeps a page-tagged note the same way", async () => {
		const tagged = async () =>
			fakeApi({
				rootHash: "root-page",
				entries: [documentEntry({ fileType: "pdf", visibleName: "Book", hash: "hash-1", tags: [] })],
				contentById: {
					"doc-1": documentContent({ fileType: "pdf", pageCount: 2, cPages: cPagesWith([{ id: "p0", redir: 0 }, { id: "p1", redir: 1 }]), pageTags: [{ name: "todo", timestamp: 0, pageId: "p1" }] }),
				},
				sourcePdfByDoc: { "doc-1": await makeSourcePdf([[100, 100], [200, 200]]) },
				pageHashesByDoc: { "doc-1": { p1: "anno-hash" } },
			});
		const PAGE_KEY = pageSyncKey("doc-1", "p1", "todo");
		const deps = { ...baseDeps(await tagged(), { todo: "Target" }), ocrBackend: fakeOcrBackend(READ) };
		const { index } = await runSync(deps, EMPTY_SYNC_INDEX);
		const path = index.rows[PAGE_KEY].notePath;
		const before = await deps.noteStore.read(path);
		expect(before).toContain("my good reading");

		const again = await runSync({ ...deps, api: await tagged(), ocrBackend: fakeOcrBackend(DEAD) }, invalidateRows(index, [PAGE_KEY]));

		expect(await deps.noteStore.read(path)).toBe(before);
		expect(again.index.rows[PAGE_KEY].renderVersion).toBe(RENDER_VERSION);
	});

	// The note that loses nothing by being written: an earlier failure read better this time, or the same.
	it("writes the note when it was unread before as well", async () => {
		const deps = { ...baseDeps(await book(), { sync: "Target" }), ocrBackend: fakeOcrBackend(DEAD) };
		const { index } = await runSync(deps, EMPTY_SYNC_INDEX);

		const again = await runSync({ ...deps, api: await book(), ocrBackend: fakeOcrBackend(DEAD) }, invalidateRows(index, [KEY]));

		expect(again.notesWritten).toBe(1);
	});

	// A hand-edited note keeps its row stale for good, so the document reopens on every sync. That must
	// not rewrite its other notes each time: on a paid backend, a bill on every sync.
	it("does not read a sibling again on every sync because a hand-edited note keeps the document open", async () => {
		const tags = [{ name: "sync", timestamp: 0 }, { name: "other", timestamp: 0 }];
		const deps = { ...baseDeps(await book("hash-1", tags), { sync: "Target", other: "Other" }), ocrBackend: fakeOcrBackend(READ) };
		const { index } = await runSync(deps, EMPTY_SYNC_INDEX);
		const path = index.rows[KEY].notePath;
		await deps.noteStore.write(path, (await deps.noteStore.read(path))!.replace("## Digest", "## Digest\ncorrected by hand"));
		const counting = fakeOcrBackend(READ);

		const first = await runSync({ ...deps, api: await book("hash-1", tags), ocrBackend: counting }, invalidateRenders(index));
		expect(first.index.rows[OTHER_KEY].renderVersion).toBe(RENDER_VERSION);
		vi.mocked(counting.recognize).mockClear();

		const second = await runSync({ ...deps, api: await book("hash-1", tags), ocrBackend: counting }, first.index);

		expect(vi.mocked(counting.recognize)).not.toHaveBeenCalled();
		expect(second.notesWritten).toBe(0);
	});
});

describe("invalidateRows", () => {
	// A whole document would take a hand-edited sibling with it: a sync skips that row and never restores
	// its version, so the document would reopen, and its other notes be read again, on every sync.
	it("makes only the named rows due, not the rest of their document", () => {
		const index = {
			...EMPTY_SYNC_INDEX,
			rows: {
				mine: { status: "active", docId: "d", renderVersion: 7 } as SyncIndexRow,
				sibling: { status: "active", docId: "d", renderVersion: 7 } as SyncIndexRow,
			},
		};

		const { rows } = invalidateRows(index, ["mine", "gone"]);

		expect(rows.mine.renderVersion).toBeUndefined();
		expect(rows.sibling.renderVersion).toBe(7);
		expect(Object.keys(rows)).toEqual(["mine", "sibling"]);
	});
});

describe("settleMarginNotesChoice", () => {
	const rows = (): SyncIndex => ({ ...EMPTY_SYNC_INDEX, rows: { a: { status: "active", docId: "d", renderVersion: 7 } as SyncIndexRow } });

	it("makes every note due when the switch differs from what the last sync ran with", () => {
		const data = { syncIndex: rows(), marginNotes: true, marginNotesSynced: false };

		expect(settleMarginNotesChoice(data)).toBe(true);

		expect(data.syncIndex.rows.a.renderVersion).toBeUndefined();
		expect(data.marginNotesSynced).toBe(true);
	});

	// The switch knocked off and straight back on: the notes already say what the switch says, and on a
	// paid backend reading every margin note again would be a bill for a slip of the finger.
	it("does nothing when the switch is back where the last sync left it", () => {
		const data = { syncIndex: rows(), marginNotes: true, marginNotesSynced: true };

		expect(settleMarginNotesChoice(data)).toBe(false);

		expect(data.syncIndex.rows.a.renderVersion).toBe(7);
	});

	it("only remembers the switch on a vault that never recorded it", () => {
		const data: { syncIndex: SyncIndex; marginNotes: boolean; marginNotesSynced?: boolean } = { syncIndex: rows(), marginNotes: true };

		expect(settleMarginNotesChoice(data)).toBe(true);

		expect(data.syncIndex.rows.a.renderVersion).toBe(7);
		expect(data.marginNotesSynced).toBe(true);
	});
});

describe("settleNotebookBackground", () => {
	const rows = (): SyncIndex => ({
		...EMPTY_SYNC_INDEX,
		rows: {
			notebook: { status: "active", docId: "n", renderVersion: 7 } as SyncIndexRow,
			paper: { status: "active", docId: "p", renderVersion: 7, sourcePageCount: 12 } as SyncIndexRow,
			gone: { status: "orphaned", docId: "g", renderVersion: 7 } as SyncIndexRow,
		},
	});
	const due = (index: SyncIndex) => Object.keys(index.rows).filter((key) => index.rows[key].redraw === true);

	// Reading a PDF's margin notes again would cost money on a paid backend, for a PDF that stays the same.
	it("makes the notebooks due when the background goes on, and again when the user turns it off", () => {
		const data: Parameters<typeof settleNotebookBackground>[0] = { syncIndex: rows(), notebookBackground: true };
		expect(settleNotebookBackground(data, true)).toBe(true);
		expect(due(data.syncIndex)).toEqual(["notebook"]);
		expect(data.syncIndex.rows.notebook.renderVersion).toBe(7);

		const off = { ...data, syncIndex: rows(), notebookBackground: false };
		expect(settleNotebookBackground(off, false)).toBe(true);
		expect(due(off.syncIndex)).toEqual(["notebook"]);
	});

	it("does nothing while the background stays as the last sync drew it, or was never on", () => {
		for (const drawn of [true, false, undefined]) {
			const data = { syncIndex: rows(), notebookBackground: drawn === true, notebookBackgroundDrawn: drawn };
			expect(settleNotebookBackground(data, drawn === true)).toBe(false);
			expect(due(data.syncIndex)).toEqual([]);
		}
	});

	it("takes no background away when the licence ends, and draws the missing ones once it is back", () => {
		const data = { syncIndex: rows(), notebookBackground: true, notebookBackgroundDrawn: true };
		expect(settleNotebookBackground(data, false)).toBe(true);
		expect(due(data.syncIndex)).toEqual([]);

		expect(settleNotebookBackground(data, true)).toBe(true);
		expect(due(data.syncIndex)).toEqual(["notebook"]);
	});
});

describe("settleZoteroSwitches", () => {
	const rows = (): SyncIndex => ({
		...EMPTY_SYNC_INDEX,
		rows: {
			linked: { status: "active", docId: "linked-doc", renderVersion: 7 } as SyncIndexRow,
			other: { status: "active", docId: "other-doc", renderVersion: 7 } as SyncIndexRow,
		},
	});
	const LINKED = ["linked-doc"];

	it("makes the linked documents due when a switch went on since the last sync", () => {
		const data = { syncIndex: rows(), zotero: { writeText: true, addRender: false }, zoteroSwitchesSynced: { writeText: false, addRender: false } };

		expect(settleZoteroSwitches(data, LINKED)).toBe(true);

		expect(data.syncIndex.rows.linked.renderVersion).toBeUndefined();
		expect(data.syncIndex.rows.other.renderVersion).toBe(7);
		expect(data.zoteroSwitchesSynced).toEqual({ writeText: true, addRender: false });
	});

	it("does the same when the render switch went on", () => {
		const data = { syncIndex: rows(), zotero: { writeText: true, addRender: true }, zoteroSwitchesSynced: { writeText: true, addRender: false } };

		settleZoteroSwitches(data, LINKED);

		expect(data.syncIndex.rows.linked.renderVersion).toBeUndefined();
	});

	it("does nothing when the switches are back where the last sync left them", () => {
		const data = { syncIndex: rows(), zotero: { writeText: true, addRender: false }, zoteroSwitchesSynced: { writeText: true, addRender: false } };

		expect(settleZoteroSwitches(data, LINKED)).toBe(false);

		expect(data.syncIndex.rows.linked.renderVersion).toBe(7);
	});

	it("only records a switch that went off", () => {
		const data = { syncIndex: rows(), zotero: { writeText: false, addRender: false }, zoteroSwitchesSynced: { writeText: true, addRender: false } };

		expect(settleZoteroSwitches(data, LINKED)).toBe(true);

		expect(data.syncIndex.rows.linked.renderVersion).toBe(7);
		expect(data.zoteroSwitchesSynced).toEqual({ writeText: false, addRender: false });
	});

	it("only remembers the switches on a vault that never recorded them", () => {
		const data: Parameters<typeof settleZoteroSwitches>[0] = { syncIndex: rows(), zotero: { writeText: true, addRender: true } };

		expect(settleZoteroSwitches(data, LINKED)).toBe(true);

		expect(data.syncIndex.rows.linked.renderVersion).toBe(7);
		expect(data.zoteroSwitchesSynced).toEqual({ writeText: true, addRender: true });
	});
});

describe("reTranscribeAll", () => {
	function notebookApi() {
		return fakeApi({
			rootHash: "root-1",
			entries: [documentEntry({ hash: "hash-1", visibleName: "Notebook", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
	}

	/**
	 * The denominator is the pages of every active row -- counted structurally, from the document's
	 * live pages. Counting it with `ocrPagesForRow`, which is the function that answers this question
	 * everywhere else, would render every page a second time.
	 */
	it("counts the pages of every row it will re-transcribe, without rendering them to find out", async () => {
		const twoPages = () =>
			fakeApi({
				rootHash: "root-1",
				entries: [documentEntry({ hash: "hash-1", visibleName: "Notebook", tags: [{ name: "sync", timestamp: 0 }] })],
				contentById: { "doc-1": documentContent({ cPages: cPages(["page-a", "page-b"]) }) },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a", "page-b": "hash-b" } },
			});
		const first = baseDeps(twoPages(), { sync: "Target" });
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		const api = twoPages();
		const onProgress = vi.fn();

		await reTranscribeAll(
			{ api, noteStore: first.noteStore, attachmentStore: fakeAttachmentStore(), now: () => NOW, ocrBackend: tickingOcrBackend(), onProgress },
			synced.index,
		);

		expect(workingMessages(onProgress).at(-1)).toMatchObject({ done: 2, total: 2, document: "Notebook", tag: "sync" });
		expect(api.raw.getHash).toHaveBeenCalledTimes(2); // the run's own render, and no other
	});

	// Worse than the sync's duplicate: a note whose block was rewritten while its stored blockHash was
	// lost reads as a hand edit forever after, and nothing signals it. Without the per-note checkpoint
	// an interrupted re-transcribe froze every note it had already touched.
	it("counts the pages it could not read, across every note, and leaves those notes as they were", async () => {
		const noteStore = fakeNoteStore();
		const first = await runSync({ ...baseDeps(notebookApi(), { sync: "Target" }), noteStore, ocrBackend: perPageOcrBackend("good text") }, EMPTY_SYNC_INDEX);
		const notePath = Object.values(first.index.rows)[0].notePath;
		const before = await noteStore.read(notePath);

		const result = await reTranscribeAll({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api: notebookApi(), noteStore, ocrBackend: scriptedPageBackend([null]) }, first.index);

		expect(result).toMatchObject({ updated: 0, unreadPages: 1, stopped: false });
		expect(await noteStore.read(notePath)).toBe(before);
	});

	function twoDocs(rootHash: string, hashSuffix: string) {
		return fakeApi({
			rootHash,
			entries: [
				documentEntry({ id: "doc-1", hash: `hash-1${hashSuffix}`, visibleName: "First", tags: [{ name: "sync", timestamp: 0 }] }),
				documentEntry({ id: "doc-2", hash: `hash-2${hashSuffix}`, visibleName: "Second", tags: [{ name: "sync", timestamp: 0 }] }),
			],
			contentById: {
				"doc-1": documentContent({ cPages: cPages(["page-a"]) }),
				"doc-2": documentContent({ cPages: cPages(["page-b"]) }),
			},
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" }, "doc-2": { "page-b": "hash-b" } },
		});
	}

	// The content is asked for twice: once to count the pages, once by the run itself.
	it.each([
		["while the pages are counted", 0],
		["once the run reaches it", 1],
	])("leaves a document it cannot read %s as it was, and still refreshes the next", async (_when, goodAnswers) => {
		const noteStore = fakeNoteStore();
		const synced = await runSync({ ...baseDeps(twoDocs("root-1", ""), { sync: "Target" }), noteStore, ocrBackend: perPageOcrBackend("old") }, EMPTY_SYNC_INDEX);
		const first = await noteStore.read("Target/First.md");
		const api = twoDocs("root-1", "");
		const healthy = twoDocs("root-1", "");
		let asked = 0;
		api.getContent.mockImplementation(async (ref: ItemRef) => {
			if (ref.id === "doc-1" && asked++ >= goodAnswers) throw new Error("reMarkable is not answering");
			return healthy.getContent(ref) as unknown;
		});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

		const result = await reTranscribeAll({ api, noteStore, attachmentStore: fakeAttachmentStore(), now: () => NOW, ocrBackend: perPageOcrBackend("fresh") }, synced.index);

		expect(result).toMatchObject({ updated: 1, stopped: false });
		expect(await noteStore.read("Target/First.md")).toBe(first);
		expect(await noteStore.read("Target/Second.md")).toContain("fresh");
		expect(asked).toBe(goodAnswers + 1);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining('failed to read "First"'), expect.any(Error));
		warn.mockRestore();
	});

	// "Hands back the block hashes" below stops before the first page, where there are none yet.
	it("keeps the note it finished when stopped before the next, and that note is not read as a hand edit", async () => {
		const noteStore = fakeNoteStore();
		const synced = await runSync({ ...baseDeps(twoDocs("root-1", ""), { sync: "Target" }), noteStore, ocrBackend: perPageOcrBackend("old") }, EMPTY_SYNC_INDEX);
		const second = await noteStore.read("Target/Second.md");
		const backend = perPageOcrBackend("fresh");
		const recognize = backend.recognize as ReturnType<typeof vi.fn>;

		const stopped = await reTranscribeAll(
			{ api: twoDocs("root-1", ""), noteStore, attachmentStore: fakeAttachmentStore(), now: () => NOW, ocrBackend: backend, shouldStop: () => recognize.mock.calls.length > 0 },
			synced.index,
		);

		expect(stopped).toMatchObject({ updated: 1, stopped: true });
		expect(await noteStore.read("Target/First.md")).toContain("fresh");
		expect(await noteStore.read("Target/Second.md")).toBe(second);
		const after = await runSync({ ...baseDeps(twoDocs("root-2", "b"), { sync: "Target" }), noteStore }, stopped.index);
		expect(after.editedNotesSkipped).toBe(0);
	});

	it("checkpoints each refreshed block hash, so an interruption cannot freeze the notes it already rewrote", async () => {
		const noteStore = fakeNoteStore();
		const synced = await runSync({ ...baseDeps(twoDocs("root-1", ""), { sync: "Target" }), noteStore }, EMPTY_SYNC_INDEX);

		// Re-transcribe both, dying right after the first note's hash was checkpointed.
		const saved: SyncIndex[] = [];
		await expect(
			reTranscribeAll(
				{
					api: twoDocs("root-1", ""),
					noteStore,
					attachmentStore: fakeAttachmentStore(),
					now: () => NOW,
					ocrBackend: fakeOcrBackend({ status: "ok", text: "fresh text", confidence: null }),
					saveIndex: async (index) => {
						saved.push(index);
						if (saved.length === 2) throw new Error("interrupted");
					},
				},
				synced.index,
			),
		).rejects.toThrow("interrupted");

		expect(saved).not.toHaveLength(0); // the whole point: something reached disk before the throw

		// The next sync reopens both documents (device hashes moved). The note the re-transcribe
		// rewrote must still read as the plugin's own work, not as a hand edit.
		// Resuming from the pre-re-transcribe index instead yields 2 -- both rewritten notes frozen.
		const after = await runSync({ ...baseDeps(twoDocs("root-2", "b"), { sync: "Target" }), noteStore }, saved.at(-1)!);

		expect(after.editedNotesSkipped).toBe(0);
	});

	// The dangerous half of a stopped re-transcribe: a note whose block was rewritten but whose
	// blockHash was dropped reads as a hand edit to the next sync, which then never touches it again.
	it("hands back the block hashes it already refreshed when stopped", async () => {
		const api = notebookApi();
		const noteStore = fakeNoteStore();
		const first = await runSync({ ...baseDeps(api, { sync: "Target" }), noteStore }, EMPTY_SYNC_INDEX);

		const newBackend: OcrBackend = { id: "vision", metered: false, keepsSigns: "none", fingerprint: "test-backend", recognize: vi.fn().mockResolvedValue({ status: "ok", text: "fresh", confidence: null }) };
		const stopped = await reTranscribeAll({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore, ocrBackend: newBackend, shouldStop: () => true }, first.index);

		expect(stopped.stopped).toBe(true);
		expect(stopped.updated).toBe(0);
		expect(newBackend.recognize).not.toHaveBeenCalled();
		expect(stopped.index.rows).toEqual(first.index.rows);
	});

	it("re-runs OCR over active notes and rewrites only the transcript region", async () => {
		const api = notebookApi();
		const noteStore = fakeNoteStore();
		const first = await runSync(
			{ ...baseDeps(api, { sync: "Target" }), noteStore, ocrBackend: fakeOcrBackend({ status: "ok", text: "old garbage", confidence: null }) },
			EMPTY_SYNC_INDEX,
		);
		const notePath = "Target/Notebook.md";
		expect((await noteStore.read(notePath))!).toContain("old garbage");

		const newBackend: OcrBackend = { id: "vision", metered: false, keepsSigns: "none", fingerprint: "test-backend", recognize: vi.fn().mockResolvedValue({ status: "ok", text: "fresh vision text", confidence: null }) };
		const { updated } = await reTranscribeAll({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore, ocrBackend: newBackend }, first.index);

		expect(updated).toBe(1);
		expect(newBackend.recognize).toHaveBeenCalledTimes(1);
		const content = (await noteStore.read(notePath))!;
		expect(content).toContain("## Transcript\nfresh vision text\n<!-- tagged-sync:end -->");
		expect(content).not.toContain("old garbage");
		// The embed is untouched.
		expect(content).toContain("![[");
	});

	/**
	 * Ticket 06. Since #115 a notebook's note legitimately carries a digest *and* a transcript, so the
	 * blanket "leave any note with a digest alone" would have left this command unable to repair the
	 * very notes the bug damaged. The relaxation is per caller and per row kind, not global.
	 */
	describe("a note that carries a digest", () => {
		function twoPageNotebook(rootHash: string) {
			return fakeApi({
				rootHash,
				entries: [documentEntry({ hash: "hash-1", visibleName: "Notebook", tags: [{ name: "sync", timestamp: 0 }] })],
				contentById: { "doc-1": documentContent({ cPages: cPages(["page-a", "page-b"]) }) },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a", "page-b": "hash-b" } },
			});
		}

		/**
		 * One digest entry for one page, in the shape `renderDigest` writes it -- the trailing `#page=`
		 * link included, because that link is how the re-transcribe path reads back which pages the
		 * digest carries (`readDigestPages`).
		 */
		function digestBody(embedPage: number): string {
			return `\n### Prinzipien\n\nA ==marked== sentence. · [[tagged-sync/attachments/doc-1.pdf#page=${embedPage}|p. ${embedPage}]]`;
		}

		/** A mixed notebook, synced: page 1 typed and in the digest, page 2 handwritten and transcribed. */
		async function syncedMixedNotebook(rootHash: string, pageBBytes = PAGE_BYTES) {
			vi.mocked(isDocumentText).mockReturnValueOnce(true).mockReturnValueOnce(false);
			vi.mocked(buildDigest).mockResolvedValueOnce({ markdown: digestBody(1), warnings: [], ocr: "ok", covered: [1], pages: [], ocrWarnings: [], ocrRetryable: false, unreadHandwriting: 0 });
			const api = twoPageNotebook(rootHash);
			api.raw.getHash = vi.fn(async ({ id: path }: ItemRef) => (path.includes("page-b") ? pageBBytes : PAGE_BYTES));
			const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: perPageOcrBackend("before") };
			const synced = await runSync(deps, EMPTY_SYNC_INDEX);
			return { api, noteStore: deps.noteStore, index: synced.index, notePath: synced.index.rows[notebookSyncKey("doc-1", "sync")].notePath };
		}

		it("rewrites a notebook's transcript and leaves its digest as it was", async () => {
			const { api, noteStore, index, notePath } = await syncedMixedNotebook("root-06-notebook");
			expect((await noteStore.read(notePath))!).toContain("before");

			vi.mocked(isDocumentText).mockReturnValueOnce(true).mockReturnValueOnce(false);
			const { updated } = await reTranscribeAll({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore, ocrBackend: perPageOcrBackend("after") }, index);

			const note = (await noteStore.read(notePath))!;
			expect(updated).toBe(1);
			expect(note).toContain("## Digest\n\n### Prinzipien");
			expect(note).toContain("after");
			expect(note).not.toContain("before");
		});

		// `updateTranscript` replaces the whole transcript region, so a quote folded into it by the sync
		// is deleted unless this path writes it back -- permanently, which is the loss this command is
		// meant to repair rather than cause.
		it("writes a folded quote back rather than deleting it with the region it sits in", async () => {
			const { api, noteStore, index, notePath } = await syncedMixedNotebook("root-06-quotes", HIGHLIGHTED_PAGE_BYTES);
			const quoted = (await noteStore.read(notePath))!.split("\n").filter((line) => line.startsWith("- "));
			expect(quoted.length).toBeGreaterThan(0);

			vi.mocked(isDocumentText).mockReturnValueOnce(true).mockReturnValueOnce(false);
			await reTranscribeAll({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore, ocrBackend: perPageOcrBackend("after") }, index);

			expect((await noteStore.read(notePath))!.split("\n").filter((line) => line.startsWith("- "))).toEqual(quoted);
		});

		// The command classifies per page exactly as the sync does, which makes it cheaper rather than
		// dearer: a page of typed text is never sent to a backend that would guess at words the note
		// already shows. Nor is it named here -- the digest above carries it, and "see the embedded
		// page" printed under its own entries reads as a contradiction.
		it("neither sends nor names a typed page the digest already carries", async () => {
			const { api, noteStore, index, notePath } = await syncedMixedNotebook("root-06-typed");

			vi.mocked(isDocumentText).mockReturnValueOnce(true).mockReturnValueOnce(false);
			const backend = perPageOcrBackend("after");
			await reTranscribeAll({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore, ocrBackend: backend }, index);

			expect((backend.recognize as ReturnType<typeof vi.fn>).mock.calls.flatMap((call) => call[0] as RmPage[])).toHaveLength(1);
			expect((await noteStore.read(notePath))!).not.toContain("is typed text");
		});

		// Both paths hand the Actions writer the pages the transcript is responsible for, so the row's days are
		// the sync's: a typed page the digest carries has none on either (Actions spec ticket 11).
		it("records first-seen days for the pages a sync records them for, beside a digest", async () => {
			const { api, noteStore, index } = await syncedMixedNotebook("root-06-seen");
			const key = notebookSyncKey("doc-1", "sync");
			expect(Object.keys(index.rows[key].firstSeen ?? {})).toEqual(["page-b"]);

			vi.mocked(isDocumentText).mockReturnValueOnce(true).mockReturnValueOnce(false);
			const result = await reTranscribeAll({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore, ocrBackend: perPageOcrBackend("after") }, index);

			expect(result.index.rows[key].firstSeen).toEqual(index.rows[key].firstSeen);
		});

		// The reported shape: a typed page with nothing marked on it, so no digest was written at all.
		// Nothing else in the note accounts for that page, and the naming line is the whole point.
		it("names a typed page when the note has no digest to carry it", async () => {
			vi.mocked(isDocumentText).mockReturnValueOnce(true).mockReturnValueOnce(false);
			vi.mocked(buildDigest).mockResolvedValueOnce({ markdown: "", warnings: [], ocr: "skipped", covered: [], pages: [], ocrWarnings: [], ocrRetryable: false, unreadHandwriting: 0 });
			const api = twoPageNotebook("root-06-nodigest");
			const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: perPageOcrBackend("before") };
			const synced = await runSync(deps, EMPTY_SYNC_INDEX);
			const notePath = synced.index.rows[notebookSyncKey("doc-1", "sync")].notePath;
			expect((await deps.noteStore.read(notePath))!).not.toContain("## Digest");

			vi.mocked(isDocumentText).mockReturnValueOnce(true).mockReturnValueOnce(false);
			await reTranscribeAll({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore: deps.noteStore, ocrBackend: perPageOcrBackend("after") }, synced.index);

			expect((await deps.noteStore.read(notePath))!).toContain("*Page 1 is typed text — see the embedded page.*");
		});

		// The third of `splitForTranscript`'s three outcomes, which the note has to be read to tell from
		// the second: the digest saw this page and produced nothing for it, so nothing above accounts
		// for it and the sync names it. Filtering every typed page out because the note has *a* digest
		// dropped it instead, and the two paths then disagreed about the same notebook (ticket 06).
		it("names a typed page the note's digest saw and found nothing on", async () => {
			vi.mocked(isDocumentText).mockReturnValueOnce(true).mockReturnValueOnce(true);
			vi.mocked(buildDigest).mockResolvedValueOnce({ markdown: digestBody(1), warnings: [], ocr: "ok", covered: [1], pages: [], ocrWarnings: [], ocrRetryable: false, unreadHandwriting: 0 });
			const api = twoPageNotebook("root-06-uncovered");
			const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: perPageOcrBackend("before") };
			const synced = await runSync(deps, EMPTY_SYNC_INDEX);
			const notePath = synced.index.rows[notebookSyncKey("doc-1", "sync")].notePath;
			expect((await deps.noteStore.read(notePath))!).toContain("*Page 2 is typed text — see the embedded page.*");

			vi.mocked(isDocumentText).mockReturnValueOnce(true).mockReturnValueOnce(true);
			const backend = perPageOcrBackend("after");
			await reTranscribeAll({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore: deps.noteStore, ocrBackend: backend }, synced.index);

			const note = (await deps.noteStore.read(notePath))!;
			expect(note).toContain("*Page 2 is typed text — see the embedded page.*");
			expect(note).not.toContain("*Page 1 is typed text");
			expect(backend.recognize).not.toHaveBeenCalled();
		});

		// The refusal that stays. Growing a flat transcript into an annotated PDF's digest note would
		// put its handwriting back in the note with margin notes off -- the leak F20 exists to prevent.
		it("still refuses an annotated PDF's digest note", async () => {
			const api = fakeApi({
				rootHash: "root-06-pdf",
				entries: [documentEntry({ fileType: "pdf", visibleName: "Book", tags: [{ name: "sync", timestamp: 0 }] })],
				contentById: { "doc-1": documentContent({ fileType: "pdf", pageCount: 1, cPages: cPagesWith([{ id: "p0", redir: 0 }]) }) },
				sourcePdfByDoc: { "doc-1": await makeSourcePdf([[100, 100]]) },
				pageHashesByDoc: { "doc-1": { p0: "anno-hash" } },
			});
			const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: fakeOcrBackend({ status: "ok", text: "my note", confidence: 88 }) };
			const synced = await runSync(deps, EMPTY_SYNC_INDEX);
			const notePath = synced.index.rows[notebookSyncKey("doc-1", "sync")].notePath;
			const before = (await deps.noteStore.read(notePath))!;
			expect(before).toContain("## Digest");

			const { updated } = await reTranscribeAll({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore: deps.noteStore, ocrBackend: perPageOcrBackend("leaked") }, synced.index);

			expect(updated).toBe(0);
			expect(await deps.noteStore.read(notePath)).toBe(before);
		});
	});

	it("leaves a note untouched when its document is gone from the device", async () => {
		const api = notebookApi();
		const noteStore = fakeNoteStore();
		const first = await runSync(
			{ ...baseDeps(api, { sync: "Target" }), noteStore, ocrBackend: fakeOcrBackend({ status: "ok", text: "keep me", confidence: null }) },
			EMPTY_SYNC_INDEX,
		);
		const before = (await noteStore.read("Target/Notebook.md"))!;

		const emptyApi = fakeApi({ rootHash: "root-2", entries: [] });
		const newBackend = fakeOcrBackend({ status: "ok", text: "should not appear", confidence: null });
		const { updated } = await reTranscribeAll({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api: emptyApi, noteStore, ocrBackend: newBackend }, first.index);

		expect(updated).toBe(0);
		expect(newBackend.recognize).not.toHaveBeenCalled();
		expect(await noteStore.read("Target/Notebook.md")).toBe(before);
	});

	it("skips orphaned rows", async () => {
		const api = notebookApi();
		const noteStore = fakeNoteStore();
		const first = await runSync(
			{ ...baseDeps(api, { sync: "Target" }), noteStore, ocrBackend: fakeOcrBackend({ status: "ok", text: "x", confidence: null }) },
			EMPTY_SYNC_INDEX,
		);
		// Orphan every row.
		const orphanedIndex: SyncIndex = {
			rootHash: first.index.rootHash,
			rows: Object.fromEntries(Object.entries(first.index.rows).map(([key, row]) => [key, { ...row, status: "orphaned" as const }])),
		};

		const newBackend = fakeOcrBackend({ status: "ok", text: "nope", confidence: null });
		const { updated } = await reTranscribeAll({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore, ocrBackend: newBackend }, orphanedIndex);

		expect(updated).toBe(0);
		expect(newBackend.recognize).not.toHaveBeenCalled();
	});
});

// C21 -- re-transcribing one note. The run around the shared body is what differs from the
// whole-vault command, and these are the two places where the difference is worth money: the refusal
// that now happens before any page is rendered, and the index the caller saves exactly once.
describe("reTranscribeNote", () => {
	const KEY = notebookSyncKey("doc-1", "sync");

	function twoPageNotebook(rootHash: string) {
		return fakeApi({
			rootHash,
			entries: [documentEntry({ hash: "hash-1", visibleName: "Notebook", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a", "page-b"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a", "page-b": "hash-b" } },
		});
	}

	// The point of the early bail is the money, not the message: `updateTranscript` refuses this pair
	// anyway, but only after every page has been rendered and sent, so on a metered backend the user
	// paid for a guaranteed no. The assertion is therefore on the backend, not on the outcome name.
	it("refuses an annotated PDF's digest note before the backend is asked for a single page", async () => {
		const api = fakeApi({
			rootHash: "root-c21-pdf",
			entries: [documentEntry({ fileType: "pdf", visibleName: "Book", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ fileType: "pdf", pageCount: 1, cPages: cPagesWith([{ id: "p0", redir: 0 }]) }) },
			sourcePdfByDoc: { "doc-1": await makeSourcePdf([[100, 100]]) },
			pageHashesByDoc: { "doc-1": { p0: "anno-hash" } },
		});
		const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: fakeOcrBackend({ status: "ok", text: "my note", confidence: 88 }) };
		const synced = await runSync(deps, EMPTY_SYNC_INDEX);
		const notePath = synced.index.rows[KEY].notePath;
		const before = (await deps.noteStore.read(notePath))!;
		expect(before).toContain("## Digest");

		const backend = perPageOcrBackend("leaked");
		const { outcome } = await reTranscribeNote({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore: deps.noteStore, ocrBackend: backend }, synced.index.rows[KEY], synced.index);

		expect(outcome).toBe("pdf-digest");
		expect(backend.recognize).not.toHaveBeenCalled();
		expect(await deps.noteStore.read(notePath)).toBe(before);
	});

	// One document is one save, so this path keeps no checkpoint of its own -- `ReTranscribeNoteDeps`
	// omits `saveIndex` outright, so there is nothing left to assert about it here and the "saved
	// once" belongs to the caller. The store rides along on the row's own terms, which is what makes
	// the two commands leave the same thing behind for the next sync (issue #117).
	it("hands back one index carrying the refreshed block hash and the page store", async () => {
		const api = twoPageNotebook("root-c21-note");
		const noteStore = fakeNoteStore();
		const first = await runSync(
			{ ...baseDeps(api, { sync: "Target" }), noteStore, ocrBackend: fakeOcrBackend({ status: "ok", text: "old garbage", confidence: null }) },
			EMPTY_SYNC_INDEX,
		);
		// Per page, because the store keys text to a page's own `.rm` hash: only a backend that answers
		// per page produces the `readPages` it is built from.
		const newBackend = perPageOcrBackend("fresh text");
		const { outcome, index } = await reTranscribeNote({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore, ocrBackend: newBackend }, first.index.rows[KEY], first.index);

		expect(outcome).toBe("written");
		expect(index.rows[KEY].blockHash).not.toBe(first.index.rows[KEY].blockHash);
		expect(index.rows[KEY].transcribedPages).toHaveLength(2);
		expect(index.rows[KEY].transcribedWith).toBeDefined();
		expect((await noteStore.read(index.rows[KEY].notePath))!).toContain("fresh text");
	});

	// The number in the dialog is the number of pages the run is about to send, taken from the
	// document itself. A warning users can check against the notebook in front of them is one they
	// read; a hard-coded or guessed figure is one they learn to click through.
	// A re-transcribe is asked to make a note better. In the 1.8.4 E2E a cut-off answer replaced a page's
	// good transcript with "Could not read this page", and no sync brought it back: nothing on the
	// device had changed.
	it("leaves a one-page note as it was when its page could not be read again", async () => {
		const api = fakeApi({
			rootHash: "root-unread-one",
			entries: [documentEntry({ hash: "hash-1", visibleName: "Notebook", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const noteStore = fakeNoteStore();
		const first = await runSync({ ...baseDeps(api, { sync: "Target" }), noteStore, ocrBackend: perPageOcrBackend("good text") }, EMPTY_SYNC_INDEX);
		const notePath = first.index.rows[KEY].notePath;
		const before = await noteStore.read(notePath);

		const result = await reTranscribeNote({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore, ocrBackend: scriptedPageBackend([null]) }, first.index.rows[KEY], first.index);

		expect(result).toMatchObject({ outcome: "unread", unreadPages: 1, index: first.index });
		expect(await noteStore.read(notePath)).toBe(before);
	});

	it("leaves the note as it was when the backend throws", async () => {
		const api = twoPageNotebook("root-unread-throw");
		const noteStore = fakeNoteStore();
		const first = await runSync({ ...baseDeps(api, { sync: "Target" }), noteStore, ocrBackend: perPageOcrBackend("good text") }, EMPTY_SYNC_INDEX);
		const notePath = first.index.rows[KEY].notePath;
		const before = await noteStore.read(notePath);

		const result = await reTranscribeNote({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore, ocrBackend: throwingOcrBackend() }, first.index.rows[KEY], first.index);

		expect(result).toMatchObject({ outcome: "unread", unreadPages: 2 });
		expect(await noteStore.read(notePath)).toBe(before);
	});

	it("writes the pages it read and keeps the earlier text of the page it could not read", async () => {
		const api = twoPageNotebook("root-unread-keep");
		const noteStore = fakeNoteStore();
		const first = await runSync({ ...baseDeps(api, { sync: "Target" }), noteStore, ocrBackend: scriptedPageBackend(["old first", "old second"]) }, EMPTY_SYNC_INDEX);

		const result = await reTranscribeNote({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore, ocrBackend: scriptedPageBackend(["new first", null]) }, first.index.rows[KEY], first.index);

		expect(result).toMatchObject({ outcome: "written", unreadPages: 1 });
		const note = (await noteStore.read(first.index.rows[KEY].notePath))!;
		expect(note).toContain("new first");
		expect(note).toContain("old second");
		expect(note).not.toContain("old first");
		expect(note).not.toContain("Could not read this page");
	});

	// Nothing to keep, so nothing is lost either: the page says what it said before.
	it("still says a page could not be read when it had no text before either", async () => {
		const api = twoPageNotebook("root-unread-none");
		const noteStore = fakeNoteStore();
		const first = await runSync({ ...baseDeps(api, { sync: "Target" }), noteStore, ocrBackend: scriptedPageBackend(["old first", null]) }, EMPTY_SYNC_INDEX);

		const result = await reTranscribeNote({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore, ocrBackend: scriptedPageBackend(["new first", null]) }, first.index.rows[KEY], first.index);

		expect(result).toMatchObject({ outcome: "written", unreadPages: 1 });
		const note = (await noteStore.read(first.index.rows[KEY].notePath))!;
		expect(note).toContain("new first");
		expect(note).toContain("Could not read this page");
	});

	it("says a page could not be read when the note had no transcript to keep it from", async () => {
		const api = twoPageNotebook("root-unread-blank");
		const noteStore = fakeNoteStore();
		const first = await runSync({ ...baseDeps(api, { sync: "Target" }), noteStore, ocrBackend: unavailableOcrBackend() }, EMPTY_SYNC_INDEX);

		const result = await reTranscribeNote({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore, ocrBackend: scriptedPageBackend(["new first", null]) }, first.index.rows[KEY], first.index);

		expect(result).toMatchObject({ outcome: "written", unreadPages: 1 });
		const note = (await noteStore.read(first.index.rows[KEY].notePath))!;
		expect(note).toContain("new first");
		expect(note).toContain("Could not read this page");
	});

	it("quotes the document's own live pages to the dialog, not a number of its own", async () => {
		const api = twoPageNotebook("root-c21-count");
		const noteStore = fakeNoteStore();
		const first = await runSync({ ...baseDeps(api, { sync: "Target" }), noteStore }, EMPTY_SYNC_INDEX);
		const confirm = vi.fn(async () => false);

		const backend = perPageOcrBackend("never");
		const { outcome } = await reTranscribeNote({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore, ocrBackend: backend, confirm }, first.index.rows[KEY], first.index);

		expect(confirm).toHaveBeenCalledWith({ pageCount: 2, handEdited: false, rewritesActions: false });
		expect(outcome).toBe("cancelled");
		expect(backend.recognize).not.toHaveBeenCalled();
	});

	// A page-tagged row whose page has gone, inside a document that is still on the device: the index
	// says active and the listing agrees, so nothing before this catches it. Asking about "0 page(s)"
	// and then refusing is exactly the dialog the order of the run exists to prevent.
	it("refuses a tagged page that is gone from its document without asking about it first", async () => {
		const api = twoPageNotebook("root-c21-gone");
		const noteStore = fakeNoteStore();
		const first = await runSync({ ...baseDeps(api, { sync: "Target" }), noteStore }, EMPTY_SYNC_INDEX);
		const confirm = vi.fn(async () => true);

		const backend = perPageOcrBackend("never");
		const { outcome } = await reTranscribeNote({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore, ocrBackend: backend, confirm }, { ...first.index.rows[KEY], pageId: "page-that-left" }, first.index);

		expect(outcome).toBe("not-on-device");
		expect(confirm).not.toHaveBeenCalled();
		expect(backend.recognize).not.toHaveBeenCalled();
	});

	// The index said active and the device disagrees. Two places in the code, one sentence for the
	// user -- and the free half of it, since the listing is the first thing this path asks for.
	it("says the notebook is gone when the document has left the account", async () => {
		const api = twoPageNotebook("root-c21-absent");
		const noteStore = fakeNoteStore();
		const first = await runSync({ ...baseDeps(api, { sync: "Target" }), noteStore }, EMPTY_SYNC_INDEX);
		const before = (await noteStore.read(first.index.rows[KEY].notePath))!;

		const backend = perPageOcrBackend("never");
		const { outcome, index } = await reTranscribeNote({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api: fakeApi({ rootHash: "root-2", entries: [] }), noteStore, ocrBackend: backend }, first.index.rows[KEY], first.index);

		expect(outcome).toBe("not-on-device");
		expect(backend.recognize).not.toHaveBeenCalled();
		expect(index).toBe(first.index); // nothing to save, so nothing new to save
		expect(await noteStore.read(first.index.rows[KEY].notePath)).toBe(before);
	});

	it("stops before it fetches anything, and again while the dialog was open", async () => {
		// Two polls, and the second one earns its place: a dialog can sit open for minutes, and a stop
		// pressed in that time must not be answered by a run that starts anyway.
		const api = twoPageNotebook("root-c21-stop");
		const noteStore = fakeNoteStore();
		const first = await runSync({ ...baseDeps(api, { sync: "Target" }), noteStore }, EMPTY_SYNC_INDEX);

		const early = perPageOcrBackend("never");
		expect((await reTranscribeNote({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore, ocrBackend: early, shouldStop: () => true }, first.index.rows[KEY], first.index)).outcome).toBe("stopped");
		expect(early.recognize).not.toHaveBeenCalled();

		const late = perPageOcrBackend("never");
		const stopWhileAsking = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
		const { outcome } = await reTranscribeNote({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore, ocrBackend: late, shouldStop: stopWhileAsking, confirm: async () => true }, first.index.rows[KEY], first.index);

		expect(outcome).toBe("stopped");
		expect(late.recognize).not.toHaveBeenCalled();
	});

	// The backend found nothing, so `updateTranscript` removed the whole section and reported success.
	// The behaviour is the whole-vault command's and does not change here; what changes is that the
	// caller can now say it out loud instead of reporting a plain success over a note that lost its text.
	it("reports an empty result as its own outcome, not as a plain success", async () => {
		const api = twoPageNotebook("root-c21-empty");
		const noteStore = fakeNoteStore();
		const first = await runSync(
			{ ...baseDeps(api, { sync: "Target" }), noteStore, ocrBackend: perPageOcrBackend("old words") },
			EMPTY_SYNC_INDEX,
		);
		const notePath = first.index.rows[KEY].notePath;
		expect((await noteStore.read(notePath))!).toContain("old words");

		const silent = fakeOcrBackend({ status: "ok", text: "", confidence: null });
		const { outcome, index } = await reTranscribeNote({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore, ocrBackend: silent, confirm: async () => true }, first.index.rows[KEY], first.index);

		expect(outcome).toBe("emptied");
		expect((await noteStore.read(notePath))!).not.toContain("## Transcript");
		// Still a write, so the refreshed hash still has to reach the caller.
		expect(index.rows[KEY].blockHash).not.toBe(first.index.rows[KEY].blockHash);
	});

	it("says a note with no fence has nowhere to write into", async () => {
		// The user broke the managed block, or a much older version wrote the note. Nothing can be
		// repaired there, and the sentence has to say which of the refusals this is.
		const api = twoPageNotebook("root-c21-nofence");
		const noteStore = fakeNoteStore();
		const first = await runSync({ ...baseDeps(api, { sync: "Target" }), noteStore }, EMPTY_SYNC_INDEX);
		const notePath = first.index.rows[KEY].notePath;
		await noteStore.write(notePath, "# My own words, and no fence left\n");

		const { outcome, index } = await reTranscribeNote({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api, noteStore, ocrBackend: perPageOcrBackend("fresh") }, first.index.rows[KEY], first.index);

		expect(outcome).toBe("no-transcript-section");
		expect(index).toBe(first.index);
		expect(await noteStore.read(notePath)).toBe("# My own words, and no fence left\n");
	});
});

describe("collectHighlights", () => {
	/** A highlight with one rect at (x, y); `text` is the raw captured run. */
	const hl = (text: string, x = 0, y = 0) => ({ id: "hl-1", color: 9, text, rects: [{ x, y, width: 1, height: 1 }] });

	it("orders a page's quotes top-to-bottom then left-to-right by rect anchor", () => {
		const groups = collectHighlights([
			{ pageLabel: 1, embedPage: 1, highlights: [hl("bottom", 0, 500), hl("top-right", 300, 10), hl("top-left", 20, 10)] },
		]);

		expect(groups).toEqual([{ pageLabel: 1, embedPage: 1, quotes: ["top-left", "top-right", "bottom"] }]);
	});

	// Gap G07. Every highlight in this repo was built with a single 1x1 rect, so `Math.min` and
	// `Math.max` over the rects were the same number everywhere and the anchor rule was never
	// exercised. A quote that wraps across printed lines has one rect per line -- which is most
	// quotes -- and then the two disagree.
	it("anchors a wrapped quote at where it starts, not where it ends", () => {
		// Reading order is the promise. `wrapped` begins above `below` and ends beneath it, which is
		// exactly what a quote running over a line break looks like: sorted by its last rect it would
		// come second, and the digest would list the two in the order the reader did not read them.
		const wrapped = { id: "hl-wrapped", color: 9, text: "wrapped", rects: [
			{ x: 400, y: 100, width: 100, height: 10 },
			{ x: 20, y: 300, width: 100, height: 10 },
		] };
		const below = { id: "hl-below", color: 9, text: "below", rects: [{ x: 20, y: 200, width: 100, height: 10 }] };

		const groups = collectHighlights([{ pageLabel: 1, embedPage: 1, highlights: [below, wrapped] }]);

		expect(groups[0].quotes).toEqual(["wrapped", "below"]);
	});

	// Characterisation, and a narrow one worth having written down. The anchor is
	// `(min y, min x)` over the rects, so for a wrapped quote it is a corner that does not exist on
	// the page: the top comes from the first line and the left from the second. Where two quotes share
	// a top edge, that decides the order -- and here it decides it against reading order.
	it("anchors a wrapped quote at a corner it does not have, which reorders a shared printed line", () => {
		// One printed line at y=100 carrying two quotes: `second` begins at x=150, `wrapped` begins to
		// its right at x=300 and runs on to the next line at x=20. A reader meets `second` first.
		const wrapped = { id: "hl-wrapped", color: 9, text: "wrapped", rects: [
			{ x: 300, y: 100, width: 200, height: 10 },
			{ x: 20, y: 120, width: 100, height: 10 },
		] };
		const second = { id: "hl-second", color: 9, text: "second", rects: [{ x: 150, y: 100, width: 100, height: 10 }] };

		const groups = collectHighlights([{ pageLabel: 1, embedPage: 1, highlights: [second, wrapped] }]);

		// `wrapped` wins on the left edge it borrowed from its second line. Pinned as it is rather than
		// fixed: it needs two quotes on one line with the earlier one wrapping, and which corner is
		// right is a question for the digest spec rather than for this test.
		expect(groups[0].quotes).toEqual(["wrapped", "second"]);
	});

	it("collapses internal newlines and whitespace runs so a wrapped run is one flowing bullet", () => {
		const groups = collectHighlights([{ pageLabel: 1, embedPage: 1, highlights: [hl("  Reading changes\nthe   past.  ")] }]);

		expect(groups[0].quotes).toEqual(["Reading changes the past."]);
	});

	it("drops empty and whitespace-only runs, and omits a page left with no quotes", () => {
		const groups = collectHighlights([
			{ pageLabel: 1, embedPage: 1, highlights: [hl("kept"), hl(""), hl("   \n  ")] },
			{ pageLabel: 2, embedPage: 2, highlights: [hl(""), hl("\t ")] },
		]);

		expect(groups).toEqual([{ pageLabel: 1, embedPage: 1, quotes: ["kept"] }]);
	});

	it("passes through the page label and embed anchor a page-level note supplies (label = notebook position, anchor = 1)", () => {
		const groups = collectHighlights([{ pageLabel: 5, embedPage: 1, highlights: [hl("a quote")] }]);

		expect(groups).toEqual([{ pageLabel: 5, embedPage: 1, quotes: ["a quote"] }]);
	});

	it("returns an empty list when nothing has highlights", () => {
		expect(collectHighlights([{ pageLabel: 1, embedPage: 1, highlights: [] }])).toEqual([]);
	});
});

// RC1 item 5. Without a mid-run checkpoint an interrupted sync leaves written notes with no index
// row, and the next sync writes "Notebook (sync).md" beside each of them -- duplicates that never
// self-heal. The first sync is both the longest and the likeliest to be interrupted.
describe("index checkpointing", () => {
	function twoTaggedDocs() {
		const entries = [
			documentEntry({ id: "doc-1", hash: "hash-1", visibleName: "First", tags: [{ name: "sync", timestamp: 0 }] }),
			documentEntry({ id: "doc-2", hash: "hash-2", visibleName: "Second", tags: [{ name: "sync", timestamp: 0 }] }),
		];
		return fakeApi({
			rootHash: "root-2",
			entries,
			contentById: {
				"doc-1": documentContent({ cPages: cPages(["page-a"]) }),
				"doc-2": documentContent({ cPages: cPages(["page-b"]) }),
			},
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" }, "doc-2": { "page-b": "hash-b" } },
		});
	}

	it("saves the index as soon as each note is written, then again at the end of its document", async () => {
		const saveIndex = vi.fn().mockResolvedValue(undefined);
		const deps = { ...baseDeps(twoTaggedDocs(), { sync: "Target" }), saveIndex };

		await runSync(deps, { rootHash: "root-1", rows: {} });

		// One note per document here, so: note, document, note, document.
		const rowKeys = saveIndex.mock.calls.map((call) => Object.keys(call[0].rows));
		expect(rowKeys).toEqual([
			[notebookSyncKey("doc-1", "sync")],
			[notebookSyncKey("doc-1", "sync")],
			[notebookSyncKey("doc-1", "sync"), notebookSyncKey("doc-2", "sync")],
			[notebookSyncKey("doc-1", "sync"), notebookSyncKey("doc-2", "sync")],
		]);
	});

	// The document-level checkpoint never closed the window *inside* a document, and a document is one
	// unit per mapped tag -- two tags routed to one folder collide on the same filename, which is
	// exactly where a lost row turns into a permanent "Notebook (sync).md" beside the real note.
	it("survives an interruption BETWEEN two units of one document without duplicating", async () => {
		function twoTaggedUnits() {
			return fakeApi({
				rootHash: "root-2",
				entries: [
					documentEntry({
						id: "doc-1",
						hash: "hash-1",
						visibleName: "Notebook",
						tags: [
							{ name: "sync", timestamp: 0 },
							{ name: "work", timestamp: 0 },
						],
					}),
				],
				contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
				pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
			});
		}
		// Both tags route to one folder, so the second unit can only be told apart by its suffix.
		const folders = { sync: "Target", work: "Target" };

		const noteStore = fakeNoteStore();
		const realWrite = noteStore.write;
		let writes = 0;
		noteStore.write = vi.fn(async (path: string, content: string) => {
			if (++writes === 2) throw new Error("interrupted"); // died after the first unit was written
			await realWrite(path, content);
		});

		const saved: SyncIndex[] = [];
		await expect(
			runSync({ ...baseDeps(twoTaggedUnits(), folders), noteStore, saveIndex: async (index) => void saved.push(index) }, { rootHash: "root-1", rows: {} }),
		).rejects.toThrow("interrupted");

		// The first unit's row reached disk before the second one was even attempted.
		expect(saved.at(-1)!.rows).toHaveProperty(notebookSyncKey("doc-1", "sync"));

		// Resume against the same vault, with writing restored.
		noteStore.write = realWrite;
		const resumed = await runSync({ ...baseDeps(twoTaggedUnits(), folders), noteStore }, saved.at(-1)!);

		const paths = Object.values(resumed.index.rows).map((row) => row.notePath);
		expect(paths).toEqual(["Target/Notebook.md", "Target/Notebook (work).md"]);
		expect(paths.some((path) => path.includes("(sync)"))).toBe(false);
	});

	it("checkpoints the PREVIOUS root hash, so an interrupted run is re-scanned rather than looking complete", async () => {
		const saveIndex = vi.fn().mockResolvedValue(undefined);
		const deps = { ...baseDeps(twoTaggedDocs(), { sync: "Target" }), saveIndex };

		const result = await runSync(deps, { rootHash: "root-1", rows: {} });

		for (const call of saveIndex.mock.calls) expect(call[0].rootHash).toBe("root-1");
		expect(result.index.rootHash).toBe("root-2");
	});

	it("survives an interruption without duplicating: the checkpointed row is reused as the note's path", async () => {
		const api = twoTaggedDocs();
		const saved: SyncIndex[] = [];
		const failing = {
			...baseDeps(api, { sync: "Target" }),
			saveIndex: async (index: SyncIndex) => {
				saved.push(index);
				if (saved.length === 1) throw new Error("interrupted");
			},
		};

		await expect(runSync(failing, { rootHash: "root-1", rows: {} })).rejects.toThrow("interrupted");

		// Resume from what was persisted before the interruption, against the same vault.
		const resumed = { ...baseDeps(twoTaggedDocs(), { sync: "Target" }), noteStore: failing.noteStore };
		const result = await runSync(resumed, saved[0]);

		const paths = Object.values(result.index.rows).map((row) => row.notePath);
		expect(paths).toEqual(["Target/First.md", "Target/Second.md"]);
		expect(paths.some((path) => path.includes("(sync)"))).toBe(false);
	});

	// A user stop is an interruption the plugin causes on purpose, so it has to land on exactly the
	// footing the checkpoint above establishes for the accidental kind: nothing half-written, and
	// nothing that lets the next run believe the vault is up to date.
	describe("stopping a run", () => {
		it("does nothing at all when the signal is already set", async () => {
			const deps = baseDeps(twoTaggedDocs(), { sync: "Target" });
			const result = await runSync({ ...deps, shouldStop: () => true }, { rootHash: "root-1", rows: {} });

			expect(result.stopped).toBe(true);
			expect(result.notesWritten).toBe(0);
			expect(result.index.rows).toEqual({});
			expect(deps.noteStore.write).not.toHaveBeenCalled();
		});

		it("hands back the PREVIOUS root hash, so a caller that persists it regardless cannot mark the vault up to date", async () => {
			const deps = baseDeps(twoTaggedDocs(), { sync: "Target" });
			const result = await runSync({ ...deps, shouldStop: () => true }, { rootHash: "root-1", rows: {} });

			expect(result.index.rootHash).toBe("root-1");
		});

		it("keeps the documents it finished and resumes them without duplicating", async () => {
			const deps = baseDeps(twoTaggedDocs(), { sync: "Target" });
			const saveIndex = vi.fn().mockResolvedValue(undefined);
			// Stop once the first document has been checkpointed -- the boundary the user's click lands on.
			let stop = false;
			const stopped = await runSync(
				{
					...deps,
					saveIndex: async (index) => {
						await saveIndex(index);
						stop = true;
					},
					shouldStop: () => stop,
				},
				{ rootHash: "root-1", rows: {} },
			);

			expect(stopped.stopped).toBe(true);
			expect(Object.keys(stopped.index.rows)).toEqual([notebookSyncKey("doc-1", "sync")]);
			// The stop path checkpoints again on its way out -- redundant when the stop is caught at a
			// document boundary as here, load-bearing when it is caught between two units of one document.
			expect(saveIndex.mock.lastCall![0]).toEqual(stopped.index);

			// The next ordinary sync completes the job against the same vault, over the stopped index.
			const resumed = await runSync({ ...baseDeps(twoTaggedDocs(), { sync: "Target" }), noteStore: deps.noteStore }, stopped.index);

			const paths = Object.values(resumed.index.rows).map((row) => row.notePath);
			expect(paths).toEqual(["Target/First.md", "Target/Second.md"]);
			expect(paths.some((path) => path.includes("(sync)"))).toBe(false);
			expect(resumed.index.rootHash).toBe("root-2");
		});

		// Not a correctness fix -- the sweep reads the *full* enumeration, so its verdict would be right
		// however far the loop got. It is skipped because orphaning is user-visible state, and a run the
		// user cut short should make no judgement it was not asked for. The next complete run sweeps.
		it("makes no orphaning judgements it was cut short of finishing", async () => {
			const goneRow: SyncIndexRow = {
				syncKey: notebookSyncKey("doc-gone", "sync"),
				docId: "doc-gone",
				pageId: null,
				tag: "sync",
				entryHash: "hash-gone",
				pageHash: null,
				notePath: "Target/Gone.md",
				status: "active",
				syncedAt: NOW,
				renderVersion: RENDER_VERSION,
			};
			const previous = { rootHash: "root-1", rows: { [goneRow.syncKey]: goneRow } };

			const stopped = await runSync({ ...baseDeps(twoTaggedDocs(), { sync: "Target" }), shouldStop: () => true }, previous);
			expect(stopped.index.rows[goneRow.syncKey].status).toBe("active");

			const completed = await runSync(baseDeps(twoTaggedDocs(), { sync: "Target" }), previous);
			expect(completed.index.rows[goneRow.syncKey].status).toBe("orphaned");
		});

		it("reports a completed run as not stopped", async () => {
			const result = await runSync(baseDeps(twoTaggedDocs(), { sync: "Target" }), { rootHash: "root-1", rows: {} });

			expect(result.stopped).toBe(false);
		});
	});
});

// RC1 item 6. The fence warning is an HTML comment, invisible in Reading and Live Preview, so
// correcting a misread word in "## Transcript" reads as an ordinary edit -- and used to be erased.
describe("edited sync blocks", () => {
	function taggedDoc(hash = "hash-2", rootHash = "root-2") {
		return fakeApi({
			rootHash,
			entries: [documentEntry({ hash, tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
	}

	/**
	 * Syncs once so a note and its blockHash row exist, then hands both back for a second run. The
	 * OCR backend produces text, so the note has the "## Transcript" section these tests edit into.
	 */
	async function syncedOnce() {
		const ocrBackend = fakeOcrBackend({ status: "ok", text: "misread text", confidence: 0.9 });
		const deps = { ...baseDeps(taggedDoc(), { sync: "Target" }), ocrBackend };
		const first = await runSync(deps, { rootHash: "root-1", rows: {} });
		return { noteStore: deps.noteStore, index: first.index };
	}

	/** The document as it looks after a device-side change, so the second sync actually reaches the write. */
	const changedDoc = () => taggedDoc("hash-3", "root-3");

	it("records a block hash on every row it writes", async () => {
		const { index } = await syncedOnce();
		expect(index.rows[notebookSyncKey("doc-1", "sync")].blockHash).toMatch(/^[0-9a-f]{8}$/);
	});

	it("refuses to overwrite a note edited inside the block, and reports it", async () => {
		const { noteStore, index } = await syncedOnce();
		const path = index.rows[notebookSyncKey("doc-1", "sync")].notePath;
		const edited = (await noteStore.read(path))!.replace("## Transcript", "## Transcript\ncorrected by hand");
		await noteStore.write(path, edited);

		const second = { ...baseDeps(changedDoc(), { sync: "Target" }), noteStore };
		const result = await runSync(second, index);

		expect(result.editedNotesSkipped).toBe(1);
		expect(result.notesWritten).toBe(0);
		expect(await noteStore.read(path)).toContain("corrected by hand");
	});

	it("keeps re-checking an edited note instead of bumping its entryHash and going quiet", async () => {
		const { noteStore, index } = await syncedOnce();
		const key = notebookSyncKey("doc-1", "sync");
		const path = index.rows[key].notePath;
		await noteStore.write(path, (await noteStore.read(path))!.replace("## Transcript", "## Transcript\nmine"));

		const second = { ...baseDeps(changedDoc(), { sync: "Target" }), noteStore };
		const result = await runSync(second, index);

		// A bumped entryHash would make the next sync's level-2 check skip the document entirely.
		expect(result.index.rows[key].entryHash).toBe(index.rows[key].entryHash);
		expect(result.index.rows[key].entryHash).not.toBe("hash-3");
	});

	it("still writes when the user edited only below the block", async () => {
		const { noteStore, index } = await syncedOnce();
		const path = index.rows[notebookSyncKey("doc-1", "sync")].notePath;
		await noteStore.write(path, `${await noteStore.read(path)}\n\nmy own notes`);

		const second = { ...baseDeps(changedDoc(), { sync: "Target" }), noteStore };
		const result = await runSync(second, index);

		expect(result.editedNotesSkipped).toBe(0);
		expect(result.notesWritten).toBe(1);
		expect(await noteStore.read(path)).toContain("my own notes");
	});

	// The ownership callout changed what every managed block renders to. The edit check compares the
	// block on disk against the hash of what the *last sync* wrote, not against what today's code
	// would write -- so a note from before the callout must regenerate, not be mistaken for edited.
	it("regenerates a note written before the ownership callout, keeping what the user wrote below it", async () => {
		const { noteStore, index } = await syncedOnce();
		const key = notebookSyncKey("doc-1", "sync");
		const path = index.rows[key].notePath;
		// A 1.0.8 note exactly: the old begin marker where the callout now sits.
		const beforeCallout = (await noteStore.read(path))!.replace(
			/> \[!info\]-[^\n]*\n[^\n]*\n\n/,
			"<!-- tagged-sync:begin — do not edit inside this block -->\n",
		);
		expect(beforeCallout).not.toContain("[!info]"); // or the test would pass without an old note to migrate
		await noteStore.write(path, `${beforeCallout}\n## My own thoughts\n`);
		const legacyRow = { ...index.rows[key], blockHash: blockHashOf(extractManagedBlock(beforeCallout)!) };

		const second = { ...baseDeps(changedDoc(), { sync: "Target" }), noteStore };
		const result = await runSync(second, { ...index, rows: { [key]: legacyRow } });

		const written = (await noteStore.read(path))!;
		expect(result.editedNotesSkipped).toBe(0);
		expect(written).toContain("> [!info]- Generated by Tagged Sync — do not edit");
		expect(written).not.toContain("tagged-sync:begin");
		expect(written).toContain("## My own thoughts");
	});

	// The hole the begin marker used to leave open: text above it sat outside the block, so the hash
	// said "unchanged" and the next sync overwrote it without a word. The block now starts at the top
	// of the body, so the same text registers as an edit and the note is left alone.
	it("treats text typed above the callout as an edit rather than overwriting it", async () => {
		const { noteStore, index } = await syncedOnce();
		const path = index.rows[notebookSyncKey("doc-1", "sync")].notePath;
		await noteStore.write(path, `a thought I put at the very top\n\n${await noteStore.read(path)}`);

		const second = { ...baseDeps(changedDoc(), { sync: "Target" }), noteStore };
		const result = await runSync(second, index);

		expect(result.editedNotesSkipped).toBe(1);
		expect(await noteStore.read(path)).toContain("a thought I put at the very top");
	});

	// An orphaned row still names a file, and its note is still a file the user can edit, delete, or
	// replace. The document coming back revives the row and writes to that name -- so if the check
	// only ever looked at active rows, revival would be a hole straight through it.
	it("does not overwrite a note the user changed while its row was orphaned", async () => {
		const { noteStore, index } = await syncedOnce();
		const key = notebookSyncKey("doc-1", "sync");
		const path = index.rows[key].notePath;
		await noteStore.write(path, (await noteStore.read(path))!.replace("## Transcript", "## Transcript\nmine now"));

		const second = { ...baseDeps(changedDoc(), { sync: "Target" }), noteStore };
		const result = await runSync(second, { ...index, rows: { [key]: { ...index.rows[key], status: "orphaned" } } });

		expect(result.editedNotesSkipped).toBe(1);
		expect(await noteStore.read(path)).toContain("mine now");
	});

	// The same hole, reached without anyone editing anything. A rename can put one note at a path an
	// orphaned row still claims -- possible once that row's own note was deleted, so the name is free
	// as far as the vault is concerned. Reviving the row then writes over a note that belongs to a
	// different row entirely, and the user loses it with nothing on screen.
	it("does not overwrite a different synced note that now sits at an orphaned row's path", async () => {
		const { noteStore, index } = await syncedOnce();
		const key = notebookSyncKey("doc-1", "sync");
		const path = index.rows[key].notePath;
		// Another synced note, moved here by a rename: a real managed block, just not this row's.
		await noteStore.write(path, (await noteStore.read(path))!.replace("misread text", "the other note's transcript"));

		const second = { ...baseDeps(changedDoc(), { sync: "Target" }), noteStore };
		const result = await runSync(second, { ...index, rows: { [key]: { ...index.rows[key], status: "orphaned" } } });

		expect(result.notesWritten).toBe(0);
		expect(await noteStore.read(path)).toContain("the other note's transcript");
	});

	it("still revives an orphaned row whose note is untouched", async () => {
		// The protection must not cost the ordinary case: a document comes back, its note was left
		// alone, and it is rewritten and made active again.
		const { noteStore, index } = await syncedOnce();
		const key = notebookSyncKey("doc-1", "sync");

		const second = { ...baseDeps(changedDoc(), { sync: "Target" }), noteStore };
		const result = await runSync(second, { ...index, rows: { [key]: { ...index.rows[key], status: "orphaned" } } });

		expect(result.editedNotesSkipped).toBe(0);
		expect(result.notesWritten).toBe(1);
		expect(result.index.rows[key].status).toBe("active");
	});

	it("still re-creates an orphaned row's note when the user deleted it", async () => {
		// Nothing on disk to protect, so nothing to mistake for an edit. An empty store is the vault
		// after the user cleared the note out.
		const { index } = await syncedOnce();
		const key = notebookSyncKey("doc-1", "sync");

		const second = baseDeps(changedDoc(), { sync: "Target" });
		const result = await runSync(second, { ...index, rows: { [key]: { ...index.rows[key], status: "orphaned" } } });

		expect(result.editedNotesSkipped).toBe(0);
		expect(result.notesWritten).toBe(1);
	});

	it("leaves rows written before blockHash existed unprotected, so they catch up on one write", async () => {
		const { noteStore, index } = await syncedOnce();
		const key = notebookSyncKey("doc-1", "sync");
		const path = index.rows[key].notePath;
		await noteStore.write(path, (await noteStore.read(path))!.replace("## Transcript", "## Transcript\nold edit"));
		const { blockHash: _dropped, ...legacyRow } = index.rows[key];

		const second = { ...baseDeps(changedDoc(), { sync: "Target" }), noteStore };
		const result = await runSync(second, { rootHash: "root-2", rows: { [key]: legacyRow } });

		expect(result.editedNotesSkipped).toBe(0);
		expect(result.index.rows[key].blockHash).toBeDefined();
	});

	it("protects an edited note through a tag rename, where the row it is written from is the OLD tag's", async () => {
		const { noteStore, index } = await syncedOnce();
		const path = index.rows[notebookSyncKey("doc-1", "sync")].notePath;
		await noteStore.write(path, (await noteStore.read(path))!.replace("## Transcript", "## Transcript\nkeep me"));

		// The device-side tag changes "sync" -> "other", which diffUnitTags reads as a rename (move).
		const renamed = fakeApi({
			rootHash: "root-3",
			entries: [documentEntry({ hash: "hash-3", tags: [{ name: "other", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const second = { ...baseDeps(renamed, { sync: "Target", other: "Elsewhere" }), noteStore };
		const result = await runSync(second, index);

		expect(result.editedNotesSkipped).toBe(1);
		expect(await noteStore.read(path)).toContain("keep me");
	});

	it("re-transcribe refreshes the block hash, so the next sync does not read its own work as an edit", async () => {
		const { noteStore, index } = await syncedOnce();
		const key = notebookSyncKey("doc-1", "sync");

		const retranscribed = await reTranscribeAll(
			{ api: taggedDoc(), noteStore, attachmentStore: fakeAttachmentStore(), now: () => NOW, ocrBackend: fakeOcrBackend({ status: "ok", text: "fresh text", confidence: null }) },
			index,
		);
		expect(retranscribed.updated).toBe(1);
		expect(retranscribed.index.rows[key].blockHash).not.toBe(index.rows[key].blockHash);

		const second = { ...baseDeps(changedDoc(), { sync: "Target" }), noteStore };
		const result = await runSync(second, retranscribed.index);

		expect(result.editedNotesSkipped).toBe(0);
	});
});

// RC1 item 7's fifth message: skipped documents were console.warn only, while the notice still
// reported plain success.
describe("skipped documents", () => {
	it("counts a document whose content cannot be read", async () => {
		const api = fakeApi({
			rootHash: "root-2",
			entries: [
				documentEntry({ id: "doc-1", hash: "hash-1", visibleName: "Broken", tags: [{ name: "sync", timestamp: 0 }] }),
			],
			contentById: {},
		});
		const result = await runSync(baseDeps(api, { sync: "Target" }), { rootHash: "root-1", rows: {} });

		expect(result.documentsSkipped).toBe(1);
		expect(result.notesWritten).toBe(0);
	});

	it("carries each skip's raw error text, for Copy diagnostics", async () => {
		// The console.warn alone was invisible to "Copy diagnostics": a partially-successful sync
		// reported "Last error: none" while the skipped document's error sat only in the console.
		const api = fakeApi({
			rootHash: "root-2",
			entries: [
				documentEntry({ id: "doc-1", hash: "hash-1", visibleName: "Broken", tags: [{ name: "sync", timestamp: 0 }] }),
			],
			contentById: {},
		});
		const result = await runSync(baseDeps(api, { sync: "Target" }), { rootHash: "root-1", rows: {} });

		expect(result.skipErrors).toEqual(['failed to read "Broken" during sync: Error: no content for doc-1']);
	});

	// Gap G35's engine half, and the row it was written against (D16.4) turned out to be wrong: an
	// attachment the vault refuses does **not** become a counted skip. It fails the whole sync.
	//
	// Defensible for the case that produces it -- a full disk is a whole-vault problem, and `main.ts`
	// catches this and shows a failed status carrying the reason -- but it is not per-document, and a
	// single unwritable path would take down documents that would have synced. Characterised as it is;
	// whether the blast radius should shrink is a product question.
	it("fails the whole sync when the vault refuses an attachment, rather than skipping that document", async () => {
		const api = fakeApi({
			rootHash: "root-refused",
			entries: [documentEntry({ visibleName: "Notebook", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const attachmentStore = fakeAttachmentStore();
		(attachmentStore.writeBinary as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("ENOSPC: no space left on device"));

		await expect(runSync({ ...baseDeps(api, { sync: "Target" }), attachmentStore }, EMPTY_SYNC_INDEX)).rejects.toThrow(
			"ENOSPC",
		);
	});

	// The other half of the same promise: nothing empty ever reaches the vault. The engine refuses a
	// notebook with no pages before it renders anything, so `writeAttachment` is never handed zero
	// bytes -- which is why the writer itself is free to write exactly what it is given.
	it("refuses a notebook with no pages rather than embedding an empty PDF", async () => {
		const api = fakeApi({
			rootHash: "root-empty",
			entries: [documentEntry({ visibleName: "Empty", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages([]) }) },
			pageHashesByDoc: { "doc-1": {} },
		});
		const attachmentStore = fakeAttachmentStore();

		const result = await runSync({ ...baseDeps(api, { sync: "Target" }), attachmentStore }, EMPTY_SYNC_INDEX);

		expect(result.notesWritten).toBe(0);
		expect(attachmentStore.writeBinary).not.toHaveBeenCalled();
	});

	// Gap G31's scan half. Nothing in the suite ever made `listItems` reject, so the cloud going down
	// mid-scan -- the most ordinary failure this plugin has -- ran nowhere.
	it("fails the sync when the account listing cannot be fetched, rather than reporting nothing to do", async () => {
		const api = fakeApi({ rootHash: "root-down", entries: [] });
		api.listItems.mockRejectedValue(new Error("Request failed, status 503"));

		// Loud, and it has to be: "0 notes" from a sync that never saw the account is indistinguishable
		// from a sync that found nothing changed, and the second is the good news the first is not.
		await expect(runSync(baseDeps(api, { sync: "Target" }), EMPTY_SYNC_INDEX)).rejects.toThrow("503");
	});

	it("writes nothing and reports a clean run for an account with no documents at all", async () => {
		// A fresh reMarkable, or one whose documents are all untagged. Not a failure, and it must not
		// look like one -- nor may it orphan anything, because there is nothing to compare against.
		const api = fakeApi({ rootHash: "root-empty-account", entries: [] });

		const result = await runSync(baseDeps(api, { sync: "Target" }), EMPTY_SYNC_INDEX);

		expect(result).toMatchObject({ notesWritten: 0, documentsSkipped: 0, skipErrors: [] });
		expect(result.index.rows).toEqual({});
		expect(result.index.rootHash).toBe("root-empty-account");
	});

	it("is zero on a clean sync", async () => {
		const api = fakeApi({
			rootHash: "root-2",
			entries: [documentEntry({ hash: "hash-2", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const result = await runSync(baseDeps(api, { sync: "Target" }), { rootHash: "root-1", rows: {} });

		expect(result.documentsSkipped).toBe(0);
		expect(result.notesWritten).toBe(1);
	});
});

// A failed transcription used to leave an empty "## Transcript", a console.warn nobody reads, and a
// notice announcing plain success -- the note looked synced and simply had no text.
describe("failed transcription", () => {
	function taggedDoc() {
		return fakeApi({
			rootHash: "root-2",
			entries: [documentEntry({ hash: "hash-2", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
	}

	it("counts a unit whose backend threw, and still writes the note", async () => {
		const deps = { ...baseDeps(taggedDoc(), { sync: "Target" }), ocrBackend: throwingOcrBackend() };
		const result = await runSync(deps, { rootHash: "root-1", rows: {} });

		expect(result.failedOcrUnits).toBe(1);
		// The render must never be lost just because the transcript was.
		expect(result.notesWritten).toBe(1);
	});

	it("does not count a blank page, which is skipped rather than failed", async () => {
		const deps = { ...baseDeps(taggedDoc(), { sync: "Target" }), ocrBackend: fakeOcrBackend() };
		const result = await runSync(deps, { rootHash: "root-1", rows: {} });

		expect(result.failedOcrUnits).toBe(0);
		expect(result.notesWritten).toBe(1);
	});

	it("does not count an unavailable backend, which has its own one-time notice", async () => {
		const unavailable = fakeOcrBackend({ status: "unavailable", text: "", confidence: null });
		const deps = { ...baseDeps(taggedDoc(), { sync: "Target" }), ocrBackend: unavailable };
		const result = await runSync(deps, { rootHash: "root-1", rows: {} });

		expect(result.failedOcrUnits).toBe(0);
		expect(result.unavailableOcrUnits).toBe(1);
	});

	// A tagged page is a unit like any other, and the notice at the end of the sync counts units. A
	// vault tagging pages rather than notebooks would have been told nothing at all.
	it("counts a tagged page whose transcript the backend could not produce", async () => {
		const api = fakeApi({
			rootHash: "root-2",
			entries: [documentEntry({ hash: "hash-2" })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]), pageTags: [{ name: "todo", timestamp: 0, pageId: "page-a" }] }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const deps = { ...baseDeps(api, { todo: "Todo" }), ocrBackend: fakeOcrBackend({ status: "unavailable", text: "", confidence: null }) };

		const result = await runSync(deps, { rootHash: "root-1", rows: {} });

		expect(result.notesWritten).toBe(1);
		expect(result.unavailableOcrUnits).toBe(1);
		expect(result.failedOcrUnits).toBe(0);
	});

	// A page the backend lost while the rest of the unit read fine: the note is written and the unit
	// counts as ok, so the warning is the only trace the loss leaves anywhere -- and a vault tagging
	// pages had that trace only on the notebook path.
	it("raises what the backend warned about while transcribing a tagged page", async () => {
		const warning: OcrBackend = {
			id: "vision",
			metered: false,
			keepsSigns: "none",
			fingerprint: "test-backend",
			recognize: vi.fn(async (pages: RmPage[]): Promise<OcrResult> => ({
				status: "ok",
				pages: pages.map(() => ({ status: "ok" as const, text: "read" })),
				text: "read",
				confidence: null,
				warnings: ["a page's answer was cut off"],
			})),
		};
		const api = fakeApi({
			rootHash: "root-2",
			entries: [documentEntry({ hash: "hash-2" })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]), pageTags: [{ name: "todo", timestamp: 0, pageId: "page-a" }] }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const deps = { ...baseDeps(api, { todo: "Todo" }), ocrBackend: warning };

		const result = await runSync(deps, { rootHash: "root-1", rows: {} });

		expect(result.notesWritten).toBe(1);
		expect(result.backendWarnings).toEqual(["a page's answer was cut off"]);
		expect(result.skipErrors).toContainEqual(expect.stringMatching(/^page 1 of ".+" for tag "todo": a page's answer was cut off$/));
	});

	/**
	 * The same sentence from every unit the backend touched is one fact about the run, not one per
	 * note: the end-of-sync notice raises each warning as its own `Notice`, so two notebooks that both
	 * lost a line would stack the identical message twice on screen.
	 */
	it("says a warning the backend repeated across units only once", async () => {
		const repeating: OcrBackend = {
			id: "vision",
			metered: false,
			keepsSigns: "none",
			fingerprint: "test-backend",
			recognize: vi.fn(async (pages: RmPage[]): Promise<OcrResult> => ({
				status: "ok",
				pages: pages.map(() => ({ status: "ok" as const, text: "read" })),
				text: "read",
				confidence: null,
				warnings: ["a page's answer was cut off"],
			})),
		};
		const api = fakeApi({
			rootHash: "root-2",
			entries: [
				documentEntry({ hash: "hash-2", tags: [{ name: "sync", timestamp: 0 }] }),
				documentEntry({ id: "doc-2", hash: "hash-3", visibleName: "Second", tags: [{ name: "sync", timestamp: 0 }] }),
			],
			contentById: {
				"doc-1": documentContent({ cPages: cPages(["page-a"]) }),
				"doc-2": documentContent({ cPages: cPages(["page-b"]) }),
			},
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" }, "doc-2": { "page-b": "hash-b" } },
		});
		const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: repeating };

		const result = await runSync(deps, { rootHash: "root-1", rows: {} });

		expect(result.notesWritten).toBe(2);
		expect(result.backendWarnings).toEqual(["a page's answer was cut off"]);
		// Diagnostics keeps every occurrence, each with its unit: there the question is which unit lost
		// what, and a reporter whose page went missing could not tell which notebook to look in.
		expect(result.skipErrors).toEqual(expect.arrayContaining([`"Notebook" for tag "sync": a page's answer was cut off`, `"Second" for tag "sync": a page's answer was cut off`]));
	});
});

describe("invalidateRenders", () => {
	const row = (overrides: Partial<SyncIndexRow> = {}): SyncIndexRow => ({
		syncKey: "doc-1::sync",
		docId: "doc-1",
		pageId: null,
		tag: "sync",
		entryHash: "hash-1",
		pageHash: null,
		notePath: "Target/My Notebook.md",
		status: "active",
		syncedAt: NOW,
		renderVersion: RENDER_VERSION,
		...overrides,
	});

	it("makes an up-to-date row stale, so a setting change reaches notes the device never touched", () => {
		const index: SyncIndex = { rootHash: "root-1", rows: { "doc-1::sync": row() } };

		const result = invalidateRenders(index);

		expect(result.rows["doc-1::sync"].renderVersion).toBeUndefined();
		expect(result.rootHash).toBe("root-1");
	});

	it("leaves an orphaned row alone -- it has no note the plugin still writes", () => {
		const orphan = row({ syncKey: "doc-2::sync", docId: "doc-2", status: "orphaned" });
		const index: SyncIndex = { rootHash: "root-1", rows: { "doc-2::sync": orphan } };

		expect(invalidateRenders(index).rows["doc-2::sync"].renderVersion).toBe(RENDER_VERSION);
	});

	it("makes only the named documents stale when given some -- every row of each, page rows included", () => {
		const index: SyncIndex = {
			rootHash: "root-1",
			rows: {
				"doc-1::sync": row(),
				"doc-1::p3::sync": row({ syncKey: "doc-1::p3::sync", pageId: "p3", notePath: "Target/My Notebook p3.md" }),
				"doc-2::sync": row({ syncKey: "doc-2::sync", docId: "doc-2", notePath: "Target/Other.md" }),
			},
		};

		const result = invalidateRenders(index, ["doc-1"]);

		expect(Object.values(result.rows).map((each) => each.renderVersion)).toEqual([undefined, undefined, RENDER_VERSION]);
	});

	it("keeps every other field, so nothing but the render gate moves", () => {
		const index: SyncIndex = { rootHash: "root-1", mappings: "fingerprint", rows: { "doc-1::sync": row({ blockHash: "abcd1234" }) } };

		const result = invalidateRenders(index);

		expect(result.mappings).toBe("fingerprint");
		expect(result.rows["doc-1::sync"]).toMatchObject({ notePath: "Target/My Notebook.md", blockHash: "abcd1234", status: "active" });
	});
});

describe("renderNotes", () => {
	const layer = (overrides: Partial<RmLayer>): RmLayer => ({ id: "l", name: null, strokes: [], ...overrides });
	const scene = (layers: RmLayer[]): RmPage => ({ formatVersion: 6, layers });
	const label = (index: number) => `Page ${index + 1}`;

	it("says nothing when every node placed and every layer is visible", () => {
		const page = scene([layer({ placement: "applied", visible: true }), layer({ visible: true })]);

		expect(renderNotes([page], label)).toEqual([]);
	});

	it("tells the reader what to do about a page it could not place, without naming the format", () => {
		const page = scene([layer({ placement: "no-text" })]);

		expect(renderNotes([page], label)).toEqual([
			"Page 1: some handwriting could not be placed and may appear overlapped or shifted. Open the page on the device to read it.",
		]);
	});

	it("reports a page once, however many of its nodes could not be placed", () => {
		const page = scene([layer({ placement: "unknown-anchor" }), layer({ placement: "no-text" }), layer({ placement: "applied" })]);

		expect(renderNotes([page], label)).toHaveLength(1);
	});

	it("reports a layer the device hides, since the render shows it anyway", () => {
		const page = scene([layer({ visible: false })]);

		expect(renderNotes([page], label)).toEqual(["Page 1: a layer hidden on the device is shown in the render."]);
	});

	it("numbers each page of a notebook separately", () => {
		const pages = [scene([layer({ placement: "applied" })]), scene([layer({ placement: "no-text" })])];

		expect(renderNotes(pages, label)).toEqual([expect.stringContaining("Page 2")]);
	});
});

describe("page-anchored transcripts", () => {
	/** A backend that answers with exactly the per-page results a test names, in input order. */
	function perPageBackend(...pages: OcrPageResult[]): OcrBackend {
		return {
			id: "vision",
			metered: false,
			keepsSigns: "none",
			fingerprint: "test-backend",
			recognize: vi.fn(async (input: RmPage[]): Promise<OcrResult> => {
				const given = pages.slice(0, input.length);
				return {
					status: "ok",
					pages: given,
					text: given
						.filter((page) => page.status === "ok")
						.map((page) => page.text)
						.join("\n\n"),
					confidence: null,
				};
			}),
		};
	}

	/** A notebook with `count` pages, all tagged for sync -- the shape the reported "Daily" note has. */
	function notebookOf(count: number, rootHash: string) {
		const pageIds = Array.from({ length: count }, (_, i) => `page-${i}`);
		return fakeApi({
			rootHash,
			entries: [documentEntry({ tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(pageIds) }) },
			pageHashesByDoc: { "doc-1": Object.fromEntries(pageIds.map((id, i) => [id, `hash-${i}`])) },
		});
	}

	it("heads each page of a notebook and names the blank ones once", async () => {
		const deps = {
			...baseDeps(notebookOf(3, "root-anchored"), { sync: "Target" }),
			ocrBackend: perPageBackend({ status: "ok", text: "first page" }, { status: "skipped", text: "" }, { status: "ok", text: "third page" }),
		};

		await runSync(deps, EMPTY_SYNC_INDEX);

		const written = deps.noteStore.write.mock.calls[0][1] as string;
		const embed = "tagged-sync/attachments/doc-1.pdf";
		expect(written).toContain(`## Transcript\n### [[${embed}#page=1|Page 1]]\n\nfirst page`);
		expect(written).toContain(`### [[${embed}#page=3|Page 3]]\n\nthird page`);
		expect(written).toContain("*No text on page 2.*");
		// The page that produced nothing gets no heading of its own.
		expect(written).not.toContain("Page 2]]");
	});

	it("marks a page the backend could not read, on the page it happened to", async () => {
		const deps = {
			...baseDeps(notebookOf(2, "root-anchored-fail"), { sync: "Target" }),
			ocrBackend: perPageBackend({ status: "ok", text: "readable" }, { status: "failed", text: "" }),
		};

		await runSync(deps, EMPTY_SYNC_INDEX);

		const written = deps.noteStore.write.mock.calls[0][1] as string;
		expect(written).toContain("|Page 2]]\n\n> [!warning] Could not read this page");
		// A failure is named once, on its page -- never again in the blank-page footnote.
		expect(written).not.toContain("No text on");
	});

	// Attaching a transcript to the wrong page is worse than an honest unlabelled blob, so a backend
	// that miscounts loses its page structure rather than having it guessed at.
	it("drops the page structure, keeping the text, when a backend returns the wrong number of results", async () => {
		const backend: OcrBackend = {
			id: "vision",
			metered: false,
			keepsSigns: "none",
			fingerprint: "test-backend",
			recognize: vi.fn(async (): Promise<OcrResult> => ({ status: "ok", pages: [{ status: "ok", text: "only one" }], text: "only one", confidence: null })),
		};
		const deps = { ...baseDeps(notebookOf(3, "root-anchored-arity"), { sync: "Target" }), ocrBackend: backend };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		const written = deps.noteStore.write.mock.calls[0][1] as string;
		expect(written).toContain("## Transcript\nonly one");
		expect(written).not.toContain("Page 1]]");
		expect(result.skipErrors.some((error) => error.includes("could not be split by page"))).toBe(true);
	});

	// `off` and an unavailable backend never looked at a page, so the note reads exactly as it did
	// before transcripts were page-anchored.
	it("leaves a backend with no per-page information rendering flat", async () => {
		const deps = {
			...baseDeps(notebookOf(3, "root-anchored-flat"), { sync: "Target" }),
			ocrBackend: fakeOcrBackend({ status: "ok", text: "one flat blob", confidence: null }),
		};

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(deps.noteStore.write.mock.calls[0][1] as string).toContain("## Transcript\none flat blob\n");
	});

	// The ordinal used to be destroyed before any backend saw it: a PDF written on pages 1, 3 and 5
	// reached `recognize` as a three-element array indexed 0, 1, 2, with nothing to recover it from.
	// `annotationOcrPages` now keeps the label beside every scene.
	//
	// Not exercised end-to-end here, and deliberately: a PDF-backed unit gets a `## Digest` instead of
	// a transcript, and only falls through to one if the digest build throws. The digest is already
	// page-anchored by its own route, so this fix now serves that fallback and `reTranscribeAll`.
	// Gap G09, first half. This test used to be named "sends only the annotated pages of a PDF to the
	// backend" and asserted `scenes.length <= drawnOn.length` -- which **sending nothing satisfies**,
	// and sending nothing is exactly what it was measuring: with margin notes off there is no
	// page-wide pass at all for a book. `scene: page.annotations` -> `null` therefore passed all 996
	// tests while every book in every vault shipped with an empty transcript.
	//
	// So it says what it can actually show, which is the money-safety half. The claim it used to make
	// is asserted in the test below, on the path where it is observable.
	it("sends no page of a book to the backend at all while margin notes are off", async () => {
		const drawnOn = ["p0", "p2", "p4"];
		const api = fakeApi({
			rootHash: "root-anchored-pdf",
			entries: [documentEntry({ fileType: "pdf", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: {
				"doc-1": documentContent({ fileType: "pdf", pageCount: 5, cPages: cPagesWith([0, 1, 2, 3, 4].map((i) => ({ id: `p${i}`, redir: i }))) }),
			},
			sourcePdfByDoc: { "doc-1": await makeSourcePdf([[100, 100], [100, 100], [100, 100], [100, 100], [100, 100]]) },
			pageHashesByDoc: { "doc-1": Object.fromEntries(drawnOn.map((id) => [id, `${id}-anno`])) },
		});
		const deps = { ...baseDeps(api, { sync: "Target" }), marginNotes: false };

		await runSync(deps, EMPTY_SYNC_INDEX);

		// A book gets a `## Digest`, built from the highlights it already carries. A cloud backend
		// bills per page, and a 40-page PDF annotated on five would cost eight times over for nothing.
		// The backend is still *called* -- once, with nothing, which is its "skipped" contract -- so the
		// assertion is on the pages, not on the call.
		const scenes = (deps.ocrBackend.recognize as ReturnType<typeof vi.fn>).mock.calls.flatMap((call) => call[0] as RmPage[]);
		expect(scenes).toEqual([]);
	});

	// Gaps G09 and G06 together, from the one place a PDF-backed unit's transcript is observable.
	//
	// A sync writes a `## Digest` for a book and never a transcript, so the labels `annotationOcrPages`
	// attaches are invisible there. `reTranscribeAll` is the path that renders them -- and the same
	// labels feed the digest fallback when a digest build throws.
	//
	// The notebook twin of this is covered and the identical mutation there fails two tests by name;
	// on the book path `pageLabel: index + 1` -> `index` passed all 996.
	it("labels a book's transcript with the source page each annotation is on, not with its position among them", async () => {
		const drawnOn = ["p0", "p2", "p4"];
		const book = async (rootHash: string) =>
			fakeApi({
				rootHash,
				entries: [documentEntry({ fileType: "pdf", visibleName: "Book", tags: [{ name: "sync", timestamp: 0 }] })],
				contentById: {
					"doc-1": documentContent({ fileType: "pdf", pageCount: 5, cPages: cPagesWith([0, 1, 2, 3, 4].map((i) => ({ id: `p${i}`, redir: i }))) }),
				},
				sourcePdfByDoc: { "doc-1": await makeSourcePdf([[100, 100], [100, 100], [100, 100], [100, 100], [100, 100]]) },
				pageHashesByDoc: { "doc-1": Object.fromEntries(drawnOn.map((id) => [id, `${id}-anno`])) },
			});

		const deps = { ...baseDeps(await book("root-book-labels"), { sync: "Target" }), marginNotes: false };
		const synced = await runSync(deps, EMPTY_SYNC_INDEX);

		const backend = perPageBackend(
			{ status: "ok", text: "on page one" },
			{ status: "ok", text: "on page three" },
			{ status: "ok", text: "on page five" },
		);
		await reTranscribeAll({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api: await book("root-book-labels"), noteStore: deps.noteStore, ocrBackend: backend }, synced.index);

		const written = deps.noteStore.write.mock.calls.at(-1)![1] as string;
		// The three annotated pages carry their real ordinals, and each heading anchors at the same
		// page of the embedded book -- a reader clicking "Page 5" must land on page 5.
		expect(written).toContain("#page=1|Page 1]]\n\non page one");
		expect(written).toContain("#page=3|Page 3]]\n\non page three");
		expect(written).toContain("#page=5|Page 5]]\n\non page five");
		// And the pages nobody wrote on are named as the pages they are.
		expect(written).toContain("*No text on pages 2, 4.*");

		// Exactly the annotated pages were sent -- the other two never reached a backend that bills.
		const sent = (backend.recognize as ReturnType<typeof vi.fn>).mock.calls.flatMap((call) => call[0] as RmPage[]);
		expect(sent).toHaveLength(drawnOn.length);
	});
});

// A reMarkable redoes a book's whole PDF when its font, size or margins change. Measured on the
// device: the marks all survive, byte for byte, and the text under them moves -- so they end up
// describing sentences nobody marked. The page count is the only trace of it we can see.
describe("a book laid out again under its marks", () => {
	/** A PDF-backed document of `sources` source pages, plus `inserted` pages added on the device. */
	async function book(sources: number, generation: 1 | 2 | 3, inserted = 0) {
		const pages = [
			...Array.from({ length: sources }, (_, i) => ({ id: `p${i}`, redir: i })),
			...Array.from({ length: inserted }, (_, i) => ({ id: `added${i}` })),
		];
		const api = fakeApi({
			rootHash: `root-${generation}`,
			entries: [documentEntry({ hash: `hash-${generation}`, fileType: "epub", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ fileType: "epub", pageCount: pages.length, cPages: cPagesWith(pages) }) },
			sourcePdfByDoc: { "doc-1": await makeSourcePdf(Array.from({ length: sources }, () => [100, 100] as [number, number])) },
		});
		return api;
	}

	it("says so, naming both page counts", async () => {
		const first = baseDeps(await book(2, 1), { sync: "Target" });
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		expect(synced.index.rows[notebookSyncKey("doc-1", "sync")].sourcePageCount).toBe(2);

		const result = await runSync({ ...baseDeps(await book(3, 2), { sync: "Target" }), noteStore: first.noteStore }, synced.index);

		expect(result.skipErrors).toContainEqual(expect.stringContaining('"Notebook" now has 3 pages where it had 2'));
		expect(result.relaidDocuments).toBe(1);
	});

	// Said once. The layout has already happened, the reader cannot undo it, and a line on every sync
	// from here on is a line they learn to skip.
	it("says it once, not on every sync afterwards", async () => {
		const first = baseDeps(await book(2, 1), { sync: "Target" });
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		const warned = await runSync({ ...baseDeps(await book(3, 2), { sync: "Target" }), noteStore: first.noteStore }, synced.index);

		const again = await runSync({ ...baseDeps(await book(3, 3), { sync: "Target" }), noteStore: first.noteStore }, warned.index);

		expect(again.skipErrors).not.toContainEqual(expect.stringContaining("pages where it had"));
		expect(again.relaidDocuments).toBe(0);
	});

	// Test A on the real device: inserting a page changes the document's page count and nothing about
	// the book, and the marks on every other page still describe what they always did.
	it("does not mistake a page added on the device for a re-layout", async () => {
		const first = baseDeps(await book(2, 1), { sync: "Target" });
		const synced = await runSync(first, EMPTY_SYNC_INDEX);

		const result = await runSync({ ...baseDeps(await book(2, 2, 1), { sync: "Target" }), noteStore: first.noteStore }, synced.index);

		expect(result.skipErrors).not.toContainEqual(expect.stringContaining("pages where it had"));
		expect(result.relaidDocuments).toBe(0);
	});

	it("compares nothing against a row written before the count existed", async () => {
		const first = baseDeps(await book(2, 1), { sync: "Target" });
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		delete synced.index.rows[notebookSyncKey("doc-1", "sync")].sourcePageCount;

		const result = await runSync({ ...baseDeps(await book(3, 2), { sync: "Target" }), noteStore: first.noteStore }, synced.index);

		expect(result.relaidDocuments).toBe(0);
	});
});

// A reMarkable redoes a book's whole PDF when its font or margins change, and the annotations made on
// the old render do not always survive it (spec §4). The sync still mirrors -- but not in silence.
describe("a re-sync that finds fewer highlights", () => {
	const KEY = notebookSyncKey("doc-1", "sync");

	/** The tagged notebook at one point in its life, with `bytes` as its only page. */
	function deviceWith(bytes: Uint8Array, generation: 1 | 2) {
		const api = fakeApi({
			rootHash: `root-${generation}`,
			entries: [documentEntry({ hash: `hash-${generation}`, tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": `page-hash-${generation}` } },
		});
		api.raw.getHash.mockResolvedValue(bytes);
		return api;
	}

	it("says how many were lost, and mirrors the device anyway", async () => {
		const first = baseDeps(deviceWith(HIGHLIGHTED_PAGE_BYTES, 1), { sync: "Target" });
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		expect(synced.index.rows[KEY].highlightCount).toBe(2);

		// The same page as the device holds it after redoing its conversion: no highlights left.
		const result = await runSync({ ...baseDeps(deviceWith(PAGE_BYTES, 2), { sync: "Target" }), noteStore: first.noteStore }, synced.index);

		expect(result.skipErrors).toContainEqual(expect.stringContaining('"Notebook" now has 0 highlights where the last sync found 2'));
		// Counted as well as written down: the count is what the plugin turns into a notice, and a line
		// only "Copy diagnostics" would show is one nobody reads in time to restore a backup.
		expect(result.shrunkNotes).toBe(1);
		expect(result.notesWritten).toBe(1);
		expect(result.index.rows[KEY].highlightCount).toBe(0);
	});

	it("stays quiet when the count grows", async () => {
		const first = baseDeps(deviceWith(PAGE_BYTES, 1), { sync: "Target" });
		const synced = await runSync(first, EMPTY_SYNC_INDEX);

		const result = await runSync({ ...baseDeps(deviceWith(HIGHLIGHTED_PAGE_BYTES, 2), { sync: "Target" }), noteStore: first.noteStore }, synced.index);

		// The highlighted fixture page legitimately reports unplaced handwriting (its highlighter
		// strokes carry no anchor, as the device wrote them); quiet here means no SHRINK warning.
		expect(result.skipErrors).not.toContainEqual(expect.stringContaining("highlights where"));
		expect(result.shrunkNotes).toBe(0);
	});

	// Gap G26, and the leg that matters most because it is the common one. This test used to be named
	// "stays quiet when the count holds, **or grows**" and only ran "grows", so `count >= previous` ->
	// `count > previous` passed all 996 tests -- while shipped, every re-sync of an unchanged book
	// would cry data loss. That trains the reader to ignore the one warning that means it.
	it("stays quiet when the count holds, which is what an unchanged re-sync does", async () => {
		const first = baseDeps(deviceWith(HIGHLIGHTED_PAGE_BYTES, 1), { sync: "Target" });
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		expect(synced.index.rows[KEY].highlightCount).toBe(2);

		// The same two highlights, a second time. Only the document hash moved, which is what re-opens it.
		const result = await runSync(
			{ ...baseDeps(deviceWith(HIGHLIGHTED_PAGE_BYTES, 2), { sync: "Target" }), noteStore: first.noteStore },
			synced.index,
		);

		expect(result.index.rows[KEY].highlightCount).toBe(2);
		expect(result.skipErrors).not.toContainEqual(expect.stringContaining("highlights where"));
		expect(result.shrunkNotes).toBe(0);
	});

	// A row from before the count was recorded has nothing to compare against. It goes uncompared
	// once and is protected from the sync after that -- the same one-round catch-up `renderVersion`
	// and `blockHash` take.
	it("compares nothing against a row written before the count existed", async () => {
		const first = baseDeps(deviceWith(HIGHLIGHTED_PAGE_BYTES, 1), { sync: "Target" });
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		delete synced.index.rows[KEY].highlightCount;

		const result = await runSync({ ...baseDeps(deviceWith(PAGE_BYTES, 2), { sync: "Target" }), noteStore: first.noteStore }, synced.index);

		expect(result.skipErrors).toEqual([]);
		expect(result.index.rows[KEY].highlightCount).toBe(0);
	});
});

describe("frontmatter properties (Pro)", () => {
	/** One tagged notebook inside a device folder, carrying a second, unmapped tag. */
	function taggedNotebook() {
		return fakeApi({
			rootHash: "root-1",
			entries: [
				collectionEntry({ id: "folder-1", visibleName: "Work" }),
				documentEntry({
					id: "doc-1",
					hash: "hash-1",
					visibleName: "Notebook",
					parent: "folder-1",
					pinned: true,
					lastModified: String(Date.UTC(2026, 0, 1, 8, 0)),
					tags: [
						{ name: "sync", timestamp: 0 },
						{ name: "projekt x", timestamp: 0 },
					],
				}),
			],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "ha" } },
		});
	}

	it("writes the note's device tags and metadata into its frontmatter when the feature is on", async () => {
		const deps = { ...baseDeps(taggedNotebook(), { sync: "Target" }), frontmatter: true };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		const note = await deps.noteStore.read("Target/Notebook.md");
		// Every document tag plus the selector, namespaced and without '#' -- what keeps
		// `FROM #remarkable` a universal base query.
		expect(note).toContain("tags:\n  - remarkable/sync\n  - remarkable/projekt-x\n");
		expect(note).toContain(`remarkable-modified: ${formatLocalMinute(new Date(Date.UTC(2026, 0, 1, 8, 0)))}\n`);
		expect(note).toContain(`remarkable-synced: ${formatLocalMinute(new Date(NOW))}\n`);
		expect(note).toContain("remarkable-folder: Work\n");
		expect(note).toContain("remarkable-type: notebook\n");
		expect(note).toContain("remarkable-pinned: true\n");
		expect(note).toContain("remarkable-uuid: doc-1\n");
		// The row tracks the tags, so the next write and the cleanup pass remove exactly these.
		expect(result.index.rows[notebookSyncKey("doc-1", "sync")].frontmatterTags).toEqual(["remarkable/sync", "remarkable/projekt-x"]);
	});

	it("does not freeze the note as hand-edited: the managed block still hashes to its row", async () => {
		const deps = { ...baseDeps(taggedNotebook(), { sync: "Target" }), frontmatter: true };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		const note = await deps.noteStore.read("Target/Notebook.md");
		expect(blockHashOf(extractManagedBlock(note!)!)).toBe(result.index.rows[notebookSyncKey("doc-1", "sync")].blockHash);
	});

	it("removes a tag that left the device from the note, and only that one", async () => {
		const first = { ...baseDeps(taggedNotebook(), { sync: "Target" }), frontmatter: true };
		const synced = await runSync(first, EMPTY_SYNC_INDEX);

		// The same notebook, minus the second tag: a changed hash reopens it, and the note's tags
		// follow the device. Only the tracked tag goes -- that is the whole point of tracking.
		const changed = fakeApi({
			rootHash: "root-2",
			entries: [
				collectionEntry({ id: "folder-1", visibleName: "Work" }),
				documentEntry({ id: "doc-1", hash: "hash-2", visibleName: "Notebook", parent: "folder-1", tags: [{ name: "sync", timestamp: 0 }] }),
			],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "ha" } },
		});
		const second = { ...baseDeps(changed, { sync: "Target" }), noteStore: first.noteStore, frontmatter: true };

		const result = await runSync(second, synced.index);

		const note = await first.noteStore.read("Target/Notebook.md");
		expect(note).toContain("tags:\n  - remarkable/sync\n");
		expect(note).not.toContain("remarkable/projekt-x");
		expect(result.index.rows[notebookSyncKey("doc-1", "sync")].frontmatterTags).toEqual(["remarkable/sync"]);
	});

	it("names an annotated PDF a pdf and a book an epub", async () => {
		const source = await makeSourcePdf([[100, 100]]);
		const api = fakeApi({
			rootHash: "root-types",
			entries: [
				documentEntry({ id: "doc-pdf", hash: "hash-p", visibleName: "Paper", fileType: "pdf", tags: [{ name: "sync", timestamp: 0 }] }),
				documentEntry({ id: "doc-epub", hash: "hash-e", visibleName: "Book", fileType: "epub", tags: [{ name: "sync", timestamp: 0 }] }),
			],
			contentById: {
				"doc-pdf": documentContent({ fileType: "pdf", pageCount: 1, cPages: cPagesWith([{ id: "p0", redir: 0 }]) }),
				"doc-epub": documentContent({ fileType: "epub", pageCount: 1, cPages: cPagesWith([{ id: "p0", redir: 0 }]) }),
			},
			sourcePdfByDoc: { "doc-pdf": source, "doc-epub": source },
		});
		const deps = { ...baseDeps(api, { sync: "Target" }), frontmatter: true };

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await deps.noteStore.read("Target/Paper.md")).toContain("remarkable-type: pdf\n");
		expect(await deps.noteStore.read("Target/Book.md")).toContain("remarkable-type: epub\n");
	});

	it("writes no frontmatter at all when the caller says nothing -- the shipped default", async () => {
		const deps = baseDeps(taggedNotebook(), { sync: "Target" });

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		const note = await deps.noteStore.read("Target/Notebook.md");
		expect(note!.startsWith("---")).toBe(false);
		expect(result.index.rows[notebookSyncKey("doc-1", "sync")].frontmatterTags).toBeUndefined();
	});
});

describe("transcribing only the pages that changed (issue #117)", () => {
	const KEY = notebookSyncKey("doc-1", "sync");
	const NOTE = "Target/Notebook.md";

	/**
	 * A notebook whose per-page `.rm` hashes are given explicitly -- the two levels of change detection
	 * the store sits between: the document's `hash`, and each page's own.
	 */
	function notebook(rootHash: string, hash: string, pages: Record<string, string>) {
		return fakeApi({
			rootHash,
			entries: [documentEntry({ hash, visibleName: "Notebook", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(Object.keys(pages)) }) },
			pageHashesByDoc: { "doc-1": pages },
		});
	}

	const THREE = { "page-a": "h-a", "page-b": "h-b", "page-c": "h-c" };

	/**
	 * A backend whose every page reads differently, so a note can be asked *which run* each of its
	 * pages came from. `perPageOcrBackend` cannot answer that: every page it ever produces is the same
	 * string, so a store that reused the wrong page would look exactly like one that reused the right
	 * one.
	 */
	function countingOcrBackend(fingerprint = "test-backend", prefix = "read"): OcrBackend & { reads: number } {
		const backend = {
			id: "vision" as const,
			metered: false,
			keepsSigns: "none" as const,
			fingerprint,
			reads: 0,
			recognize: vi.fn(async (pages: RmPage[]): Promise<OcrResult> => {
				const results = pages.map(() => ({ status: "ok" as const, text: `${prefix}-${++backend.reads}` }));
				return { status: pages.length === 0 ? "skipped" : "ok", pages: results, text: results.map((result) => result.text).join("\n\n"), confidence: null };
			}),
		};
		return backend;
	}

	/** How many pages reached the backend on a run, across every call it made. */
	const pagesSent = (backend: OcrBackend) => (backend.recognize as ReturnType<typeof vi.fn>).mock.calls.reduce((sum, call) => sum + (call[0] as RmPage[]).length, 0);

	/** Syncs a fresh three-page notebook and hands back everything a second run needs. */
	async function firstSync(rootHash: string) {
		const backend = countingOcrBackend();
		const deps = { ...baseDeps(notebook(rootHash, "hash-1", THREE), { sync: "Target" }), ocrBackend: backend };
		return { deps, synced: await runSync(deps, EMPTY_SYNC_INDEX), backend };
	}

	/** The second run: one page edited, the rest untouched, against the note the first run wrote. */
	function nextSync(first: Awaited<ReturnType<typeof firstSync>>, rootHash: string, backend: OcrBackend, pages: Record<string, string> = { ...THREE, "page-b": "h-b-edited" }) {
		return {
			...baseDeps(notebook(rootHash, "hash-2", pages), { sync: "Target" }),
			noteStore: first.deps.noteStore,
			ocrBackend: backend,
		};
	}

	// The reporter's measurement, inverted: editing one page of an eleven-page notebook produced
	// eleven requests. One page changed, so one page is read.
	it("sends only the changed page to the backend on the next sync", async () => {
		const first = await firstSync("root-117-a");
		expect(pagesSent(first.backend)).toBe(3);

		const second = countingOcrBackend();
		const result = await runSync(nextSync(first, "root-117-a2", second), first.synced.index);

		expect(pagesSent(second)).toBe(1);
		expect(result.reusedPageTranscriptions).toBe(2);
		expect(result.pageTranscriptionsConsidered).toBe(3);
	});

	// The pages that were not read must still be in the note, under the same headings, with the same
	// words. A store that skipped the request and dropped the text would pass the count above.
	it("keeps the unchanged pages' own text in the rewritten note", async () => {
		const first = await firstSync("root-117-b");
		await runSync(nextSync(first, "root-117-b2", countingOcrBackend("test-backend", "fresh")), first.synced.index);

		const note = (await first.deps.noteStore.read(NOTE))!;
		expect(note).toMatch(/\|Page 1\]\]\n\nread-1/); // untouched, still the first run's words
		expect(note).toMatch(/\|Page 2\]\]\n\nfresh-1/); // the edited page, read this run
		expect(note).toMatch(/\|Page 3\]\]\n\nread-3/); // untouched
	});

	// The reason the store keeps each page's *label* rather than its position: the note anchors by
	// ordinal, so inserting a page renumbers every heading below it. Reading the old text back by the
	// new ordinal would hand page 4 the text of page 3 -- silently, because both are plausible
	// handwriting.
	it("does not misattribute stored text when a page is inserted above it", async () => {
		const first = await firstSync("root-117-c");
		const second = countingOcrBackend("test-backend", "fresh");
		await runSync(nextSync(first, "root-117-c2", second, { "page-a": "h-a", "page-b": "h-b", "page-new": "h-new", "page-c": "h-c" }), first.synced.index);

		expect(pagesSent(second)).toBe(1);
		const note = (await first.deps.noteStore.read(NOTE))!;
		expect(note).toMatch(/\|Page 3\]\]\n\nfresh-1/); // the inserted page, read this run
		expect(note).toMatch(/\|Page 4\]\]\n\nread-3/); // what used to be page 3, unread and unmoved
	});

	// The reporter's own worry, and the part he called the hardest: the Model field is free text and
	// people do switch. One note carrying two models' readings is the outcome this prevents.
	it("reads the whole notebook again when the model has changed", async () => {
		const first = await firstSync("root-117-d");
		const second = countingOcrBackend("ollama|http://localhost:11434|gemma3:4b");
		const result = await runSync(nextSync(first, "root-117-d2", second), first.synced.index);

		expect(pagesSent(second)).toBe(3);
		expect(result.reusedPageTranscriptions).toBe(0);
	});

	// Not a new hazard but a repair. Before the store, a changed notebook synced against a backend that
	// was down was rewritten with `renderTranscript(…, null, "")` -- no `## Transcript` section at all,
	// and `emptyBlockReport` deliberately does not refuse that for `unavailable`. The transcript was
	// simply gone because Ollama was not running.
	it("keeps the stored pages when the backend is unavailable, instead of emptying the transcript", async () => {
		const first = await firstSync("root-117-e");
		await runSync(nextSync(first, "root-117-e2", unavailableOcrBackend()), first.synced.index);

		const note = (await first.deps.noteStore.read(NOTE))!;
		expect(note).toContain("## Transcript");
		expect(note).toContain("read-1");
		expect(note).toContain("read-3");
		// The page that *was* asked for says so, rather than passing as a page with nothing on it.
		expect(note).toContain("Could not read this page");
	});

	// Every warning the shipped backends raise names pages they marked `failed`, and a failed page is
	// never stored. The rule used to empty the store on any warning, so a server that was down for
	// one sync threw away every page already read and the next edit re-read the whole notebook.
	it("keeps the pages that came back ok when the backend warned about the ones it failed", async () => {
		const warning: OcrBackend = {
			id: "vision",
			metered: false,
			keepsSigns: "none",
			fingerprint: "test-backend",
			recognize: vi.fn(async (pages: RmPage[]): Promise<OcrResult> => ({
				status: "ok",
				pages: pages.map((_, index) => (index === 1 ? { status: "failed" as const, text: "" } : { status: "ok" as const, text: "read" })),
				text: "read",
				confidence: null,
				warnings: ["a page's answer was cut off"],
			})),
		};
		const deps = { ...baseDeps(notebook("root-117-f", "hash-1", THREE), { sync: "Target" }), ocrBackend: warning };
		const synced = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(synced.index.rows[KEY].transcribedPages).toHaveLength(2);
		expect(synced.backendWarnings).toEqual(["a page's answer was cut off"]);
	});

	// Ticket 04's easy-to-miss half. Without it the user pays twice -- once for the command, and again
	// on the next sync of every notebook it touched -- which would make the command dearer than it was
	// before the store existed.
	it("leaves a store behind Re-transcribe all notes, so the next sync does not read it all again", async () => {
		const first = await firstSync("root-117-g");
		const after = countingOcrBackend();
		const retranscribed = await reTranscribeAll({ attachmentStore: fakeAttachmentStore(), now: () => NOW, api: notebook("root-117-g", "hash-1", THREE), noteStore: first.deps.noteStore, ocrBackend: after }, first.synced.index);

		expect(pagesSent(after)).toBe(3); // the command reads everything, store or no store
		expect(retranscribed.index.rows[KEY].transcribedPages).toHaveLength(3);

		const third = countingOcrBackend();
		await runSync(nextSync(first, "root-117-g2", third), retranscribed.index);
		expect(pagesSent(third)).toBe(1);
	});

	// A document can change without any of its pages changing -- a page deleted, a title edited, a tag
	// added. The backend is then not called at all, and `runOcr` must still report the unit as `ok`
	// rather than `skipped`: the note it wrote is full of transcript, and `skipped` would mean the
	// opposite of what happened.
	it("calls the backend not at all when the document changed but none of its pages did", async () => {
		const first = await firstSync("root-117-i");
		const second = countingOcrBackend();
		await runSync(nextSync(first, "root-117-i2", second, THREE), first.synced.index);

		expect(pagesSent(second)).toBe(0);
		const note = (await first.deps.noteStore.read(NOTE))!;
		expect(note).toMatch(/\|Page 1\]\]\n\nread-1/);
		expect(note).toMatch(/\|Page 3\]\]\n\nread-3/);
	});

	// Why the store keeps a quote count at all (ticket 01). A handwritten page of a notebook that also
	// has a digest carries its highlights folded into the transcript, as bullets above the text (#115
	// ticket 05). Reading that page back without dropping exactly those bullets would grow a quote into
	// the transcript on every sync -- so the count has to travel with the page, not be re-derived under
	// a digest coverage that may since have moved.
	it("remembers how many quotes were folded in above a page, and drops exactly those on reuse", async () => {
		const api = notebook("root-117-m", "hash-1", THREE);
		api.raw.getHash.mockImplementation(async ({ id: path }: ItemRef) => (path.includes("page-c") ? HIGHLIGHTED_PAGE_BYTES : PAGE_BYTES));
		// Page 1 reads as a document, so the unit gets a digest -- which is what makes page 3's quotes
		// fold into the transcript instead of standing in their own `## Highlights` section.
		for (const answer of [true, false, false]) vi.mocked(isDocumentText).mockReturnValueOnce(answer);
		vi.mocked(buildDigest).mockResolvedValueOnce({ markdown: "a digest", warnings: [], ocr: "ok", covered: [1], pages: [], ocrWarnings: [], ocrRetryable: false, unreadHandwriting: 0 });

		const backend = countingOcrBackend();
		const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: backend };
		const synced = await runSync(deps, EMPTY_SYNC_INDEX);

		const page3 = synced.index.rows[KEY].transcribedPages!.find((page) => page.label === 3)!;
		expect(page3.quotes).toBeGreaterThan(0);

		// Reused on the next sync: the note must come back with the same words, and not with a quote
		// bullet promoted into the transcript.
		const before = (await deps.noteStore.read(NOTE))!;
		const secondApi = notebook("root-117-m2", "hash-2", { ...THREE, "page-b": "h-b-edited" });
		secondApi.raw.getHash.mockImplementation(async ({ id: path }: ItemRef) => (path.includes("page-c") ? HIGHLIGHTED_PAGE_BYTES : PAGE_BYTES));
		for (const answer of [true, false, false]) vi.mocked(isDocumentText).mockReturnValueOnce(answer);
		vi.mocked(buildDigest).mockResolvedValueOnce({ markdown: "a digest", warnings: [], ocr: "ok", covered: [1], pages: [], ocrWarnings: [], ocrRetryable: false, unreadHandwriting: 0 });
		await runSync({ ...baseDeps(secondApi, { sync: "Target" }), noteStore: deps.noteStore, ocrBackend: countingOcrBackend("test-backend", "fresh") }, synced.index);

		const after = (await deps.noteStore.read(NOTE))!;
		const section = (note: string) => note.slice(note.indexOf("|Page 3]]"));
		expect(section(after)).toBe(section(before));
	});

	// The text lives in the note, so a note that is gone takes the store's usefulness with it. Fail-soft
	// into transcribing, exactly as `reusableTranscript` does for the same reason -- never an empty
	// transcript written over a real one.
	it("reads every page again when the note it stored the text in has gone", async () => {
		const first = await firstSync("root-117-l");
		await first.deps.noteStore.move(NOTE, "Target/Moved by hand.md");

		const second = countingOcrBackend();
		await runSync(nextSync(first, "root-117-l2", second), first.synced.index);

		expect(pagesSent(second)).toBe(3);
	});

	/** Marks a row's render as out of date, which is the one thing `RENDER_VERSION` exists to say. */
	const staleRender = (index: SyncIndex): SyncIndex => ({ ...index, rows: { [KEY]: { ...index.rows[KEY], renderVersion: RENDER_VERSION - 1 } } });

	// `reusableTranscript`'s carve-out, now per page: placing anchored ink changes what the OCR
	// rasterizer sees, so after a renderer change such a page is worth re-reading. These fixture pages
	// are all anchored, so all three go back to the backend -- the store does not paper over a bump.
	it("re-reads a page carrying placed anchors when the renderer has changed under it", async () => {
		const first = await firstSync("root-117-j");
		const second = countingOcrBackend();
		await runSync(nextSync(first, "root-117-j2", second), staleRender(first.synced.index));

		expect(pagesSent(second)).toBe(3);
	});

	// A rebuild triggered by the renderer alone runs no OCR at all: `reusableTranscript` hands the
	// note's own transcript back through `keepTranscript`. There is no fingerprint to stamp and no page
	// result to store -- so the store must be carried through untouched rather than cleared, or every
	// notebook in the vault would owe a full catch-up round for a change that read nothing (ticket 03).
	it("carries the store through a rebuild that only the renderer triggered", async () => {
		// Pages with nothing placed on them: the case `reusableTranscript` was written for, and the only
		// one where a render bump alone keeps the transcript.
		const api = notebook("root-117-k", "hash-1", THREE);
		api.raw.getHash.mockResolvedValue(UNANCHORED_PAGE_BYTES);
		const backend = countingOcrBackend();
		const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: backend };
		const first = { deps, synced: await runSync(deps, EMPTY_SYNC_INDEX), backend };

		const rebuildApi = notebook("root-117-k", "hash-1", THREE);
		rebuildApi.raw.getHash.mockResolvedValue(UNANCHORED_PAGE_BYTES);
		const rebuild = countingOcrBackend();
		const rebuilt = await runSync({ ...baseDeps(rebuildApi, { sync: "Target" }), noteStore: deps.noteStore, ocrBackend: rebuild }, staleRender(first.synced.index));

		expect(pagesSent(rebuild)).toBe(0); // nothing read
		expect(rebuilt.index.rows[KEY].transcribedPages).toHaveLength(3); // and nothing forgotten

		const thirdApi = notebook("root-117-k2", "hash-2", { ...THREE, "page-b": "h-b-edited" });
		thirdApi.raw.getHash.mockResolvedValue(UNANCHORED_PAGE_BYTES);
		const third = countingOcrBackend();
		await runSync({ ...baseDeps(thirdApi, { sync: "Target" }), noteStore: deps.noteStore, ocrBackend: third }, rebuilt.index);
		expect(pagesSent(third)).toBe(1);
	});

	// The one-round catch-up: an index written before this feature has no store, so the notebook's next
	// change reads it whole -- the run it was going to pay for in full anyway -- and is cheap after.
	it("reads a notebook whole once when its row predates the store", async () => {
		const first = await firstSync("root-117-h");
		const legacy: SyncIndex = {
			...first.synced.index,
			rows: { [KEY]: { ...first.synced.index.rows[KEY], transcribedPages: undefined, transcribedWith: undefined } },
		};

		const second = countingOcrBackend();
		const result = await runSync(nextSync(first, "root-117-h2", second), legacy);

		expect(pagesSent(second)).toBe(3);
		expect(result.index.rows[KEY].transcribedPages).toHaveLength(3);
	});
});

describe("frontmatter page keys (Pro, #107)", () => {
	/** Three live pages: a notebook tag on the document, a page tag on the second page. */
	function threePages(rootHash = "root-1", hash = "hash-1") {
		return fakeApi({
			rootHash,
			entries: [documentEntry({ hash, tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: {
				"doc-1": documentContent({
					cPages: cPages(["page-a", "page-b", "page-c"]),
					pageTags: [{ name: "todo", timestamp: 0, pageId: "page-b" }],
				}),
			},
			pageHashesByDoc: { "doc-1": { "page-a": "ha", "page-b": "hb", "page-c": "hc" } },
		});
	}

	it("counts the pages of the note, not of the document", async () => {
		const deps = { ...baseDeps(threePages(), { sync: "Target", todo: "Pages" }), frontmatter: true };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		// The cost signal is what *this note* costs: a notebook-tag note is transcribed page by page,
		// a page-tag note is one request. Reporting the document total on both would tell the page
		// note it costs three pages of work for one page of handwriting.
		const notebook = await deps.noteStore.read(result.index.rows[notebookSyncKey("doc-1", "sync")].notePath);
		const page = await deps.noteStore.read(result.index.rows[pageSyncKey("doc-1", "page-b", "todo")].notePath);
		expect(notebook).toContain("remarkable-pages: 3\n");
		expect(page).toContain("remarkable-pages: 1\n");
	});

	it("writes a page note's position in the document, and none on a notebook note", async () => {
		const deps = { ...baseDeps(threePages(), { sync: "Target", todo: "Pages" }), frontmatter: true };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		const notebook = await deps.noteStore.read(result.index.rows[notebookSyncKey("doc-1", "sync")].notePath);
		const page = await deps.noteStore.read(result.index.rows[pageSyncKey("doc-1", "page-b", "todo")].notePath);
		expect(page).toContain("remarkable-page: 2\n");
		// A notebook note covers pages 1..3, so it has no current page -- and that absence is what a
		// vault view filters on to get the page notes alone.
		expect(notebook).not.toContain("remarkable-page:");
	});
});

describe("remarkable-uuid and remarkable-note-id are a contract (Pro, #109)", () => {
	function ids() {
		let minted = 0;
		return () => `note-${++minted}`;
	}

	function taggedPages(tags: { name: string; timestamp: number }[], rootHash = "root-1", hash = "hash-1") {
		return fakeApi({
			rootHash,
			entries: [documentEntry({ hash, tags })],
			contentById: {
				"doc-1": documentContent({
					cPages: cPages(["page-a", "page-b"]),
					pageTags: [{ name: "todo", timestamp: 0, pageId: "page-b" }],
				}),
			},
			pageHashesByDoc: { "doc-1": { "page-a": "ha", "page-b": "hb" } },
		});
	}

	it("gives every written note both keys, whichever tag granularity produced it", async () => {
		const deps = { ...baseDeps(taggedPages([{ name: "sync", timestamp: 0 }]), { sync: "Target", todo: "Pages" }), frontmatter: true, newNoteId: ids() };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		for (const key of [notebookSyncKey("doc-1", "sync"), pageSyncKey("doc-1", "page-b", "todo")]) {
			const note = await deps.noteStore.read(result.index.rows[key].notePath);
			// The document's id, shared by every note made from it -- and this note's own, which is not.
			expect(note).toContain("remarkable-uuid: doc-1\n");
			expect(note).toContain(`remarkable-note-id: ${result.index.rows[key].noteId}\n`);
		}
	});

	it("changes neither value when the same document is synced again", async () => {
		const first = { ...baseDeps(taggedPages([{ name: "sync", timestamp: 0 }]), { sync: "Target", todo: "Pages" }), frontmatter: true, newNoteId: ids() };
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		const key = notebookSyncKey("doc-1", "sync");
		const before = synced.index.rows[key].noteId;

		// A changed hash reopens the document and rewrites the note: the write that could regenerate.
		const second = {
			...baseDeps(taggedPages([{ name: "sync", timestamp: 0 }], "root-2", "hash-2"), { sync: "Target", todo: "Pages" }),
			noteStore: first.noteStore,
			frontmatter: true,
			// Deliberately not the first run's generator: a regenerated id has to be *visible* as one,
			// or the assertion passes on a mint that happened to repeat.
			newNoteId: () => "regenerated",
		};
		const result = await runSync(second, synced.index);

		expect(result.index.rows[key].noteId).toBe(before);
		expect(await first.noteStore.read(result.index.rows[key].notePath)).toContain(`remarkable-note-id: ${before}\n`);
	});

	it("keeps the note's id when its mapped tag is renamed", async () => {
		const first = { ...baseDeps(taggedPages([{ name: "sync", timestamp: 0 }]), { sync: "Target" }), frontmatter: true, newNoteId: ids() };
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		const before = synced.index.rows[notebookSyncKey("doc-1", "sync")].noteId;

		// "sync" -> "other" is a clean 1:1 swap, which diffUnitTags reads as a rename: the row moves to
		// a new syncKey and the old one is deleted. An id derived from that key would change here --
		// which is exactly the silent break the contract exists to prevent.
		const second = {
			...baseDeps(taggedPages([{ name: "other", timestamp: 0 }], "root-2", "hash-2"), { sync: "Target", other: "Elsewhere" }),
			noteStore: first.noteStore,
			frontmatter: true,
			newNoteId: () => "regenerated",
		};
		const result = await runSync(second, synced.index);

		const moved = result.index.rows[notebookSyncKey("doc-1", "other")];
		expect(moved.noteId).toBe(before);
		expect(await first.noteStore.read(moved.notePath)).toContain(`remarkable-note-id: ${before}\n`);
	});

	it("gives the two notes of a two-tag document the same uuid and different ids", async () => {
		const api = taggedPages([
			{ name: "sync", timestamp: 0 },
			{ name: "archive", timestamp: 0 },
		]);
		const deps = { ...baseDeps(api, { sync: "Target", archive: "Archive" }), frontmatter: true, newNoteId: ids() };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		const one = result.index.rows[notebookSyncKey("doc-1", "sync")];
		const other = result.index.rows[notebookSyncKey("doc-1", "archive")];
		const notes = [await deps.noteStore.read(one.notePath), await deps.noteStore.read(other.notePath)];
		// Same document, so the same uuid -- which is precisely why the uuid cannot be the per-note
		// identity, and why the note id is minted rather than derived from the document and page.
		expect(notes[0]).toContain("remarkable-uuid: doc-1\n");
		expect(notes[1]).toContain("remarkable-uuid: doc-1\n");
		expect(one.noteId).not.toBe(other.noteId);
		expect(notes[0]).toContain(`remarkable-note-id: ${one.noteId}\n`);
		expect(notes[1]).toContain(`remarkable-note-id: ${other.noteId}\n`);
	});
});

describe("the Zotero half of a sync (spec §3.4)", () => {
	/** A PDF-backed doc whose single page carries the handwriting fixture, so the unit gets a digest. */
	async function zoteroDocument(rootHash: string, hash = "hash-1") {
		return fakeApi({
			rootHash,
			entries: [documentEntry({ hash, fileType: "pdf", visibleName: "Prompting", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ fileType: "pdf", pageCount: 1, cPages: cPagesWith([{ id: "p0", redir: 0 }]) }) },
			sourcePdfByDoc: { "doc-1": await makeSourcePdf([[100, 100]]) },
			pageHashesByDoc: { "doc-1": { p0: "anno-hash" } },
		});
	}

	const LINE = "Zotero: [Smith 2024 · Prompting](zotero://select/library/items/ITEM1) · highlights written back 2026-09-11";

	/** A pass that answers `parts`, and records every unit it was asked about. */
	function fakePass(parts: Partial<ZoteroNoteParts> = {}, seen: ZoteroUnit[] = []): { zotero: ZoteroPass; seen: ZoteroUnit[] } {
		return {
			seen,
			zotero: {
				run: async (unit) => {
					seen.push(unit);
					return { line: LINE, links: {}, keys: { zoteroKey: "ITEM1", citekey: "smith2024prompting" }, notices: [], ...parts };
				},
			},
		};
	}

	// §3.4.1, and the whole reason the Zotero part is a second write: by the time anything talks to
	// Zotero, the note is on disk with every highlight the tablet had.
	it("asks Zotero only after the note is written, and about the note that is already there", async () => {
		const api = await zoteroDocument("root-zotero-order");
		const deps = baseDeps(api, { sync: "Target" });
		const seen: ZoteroUnit[] = [];
		const onDisk: (string | null)[] = [];
		const zotero: ZoteroPass = {
			run: async (unit) => {
				seen.push(unit);
				onDisk.push(await deps.noteStore.read(unit.notePath));
				return { line: null, links: {}, keys: {}, notices: [] };
			},
		};

		await runSync({ ...deps, zotero }, EMPTY_SYNC_INDEX);

		expect(seen.map((unit) => unit.docId)).toEqual(["doc-1"]);
		expect(seen[0].notePath).toBe("Target/Prompting.md");
		expect(onDisk[0]).toContain("Generated by Tagged Sync");
	});

	it("writes the line into the ownership callout, and the row's hash agrees with what is on disk", async () => {
		const api = await zoteroDocument("root-zotero-line");
		const deps = { ...baseDeps(api, { sync: "Target" }), ...fakePass() };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		const note = (await deps.noteStore.read("Target/Prompting.md"))!;
		expect(note).toContain(`> ${LINE}`);
		// Without this the next sync reads its own second write as a hand edit and refuses to touch the
		// note ever again.
		expect(blockHashOf(extractManagedBlock(note)!)).toBe(result.index.rows[notebookSyncKey("doc-1", "sync")].blockHash);
	});

	it("tells the pass when this write recreates a note the user deleted by hand", async () => {
		const api = await zoteroDocument("root-1");
		const row = notebookSyncKey("doc-1", "sync");
		const previousIndex: SyncIndex = {
			rootHash: "root-1", // unchanged -- only the missing note reopens the document
			mappings: mappingFingerprint({ sync: "Target" }),
			rows: { [row]: { syncKey: row, docId: "doc-1", pageId: null, tag: "sync", entryHash: "hash-1", pageHash: null, notePath: "Target/Prompting.md", status: "active", syncedAt: "2025-12-01T00:00:00.000Z", renderVersion: RENDER_VERSION } },
		};
		const seen: ZoteroUnit[] = [];

		await runSync({ ...baseDeps(api, { sync: "Target" }), ...fakePass({}, seen) }, EMPTY_SYNC_INDEX);
		await runSync({ ...baseDeps(api, { sync: "Target" }), ...fakePass({}, seen) }, previousIndex); // note deliberately not seeded

		expect(seen.map((unit) => unit.noteWasDeleted)).toEqual([false, true]);
	});

	it("writes the two Zotero keys into the frontmatter the Pro toggle already owns", async () => {
		const api = await zoteroDocument("root-zotero-keys");
		const deps = { ...baseDeps(api, { sync: "Target" }), frontmatter: true, ...fakePass() };

		await runSync(deps, EMPTY_SYNC_INDEX);

		const note = (await deps.noteStore.read("Target/Prompting.md"))!;
		expect(note).toContain("zotero-key: ITEM1\n");
		expect(note).toContain("citekey: smith2024prompting\n");
	});

	it("offers a notebook to nothing: there is no source file for Zotero to hold", async () => {
		const api = fakeApi({
			rootHash: "root-zotero-notebook",
			entries: [documentEntry({ tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const deps = { ...baseDeps(api, { sync: "Target" }), ...fakePass() };

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(deps.seen).toEqual([]);
	});

	it("hands over the hash of the file the tablet holds, not of the render in the vault", async () => {
		Platform.isDesktop = true;
		const source = await makeSourcePdf([[100, 100]]);
		const api = fakeApi({
			rootHash: "root-zotero-md5",
			entries: [documentEntry({ fileType: "pdf", visibleName: "Prompting", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ fileType: "pdf", pageCount: 1, cPages: cPagesWith([{ id: "p0", redir: 0 }]) }) },
			sourcePdfByDoc: { "doc-1": source },
			pageHashesByDoc: { "doc-1": { p0: "anno-hash" } },
		});
		const hashes: (string | null)[] = [];
		const zotero: ZoteroPass = {
			run: async (unit) => {
				hashes.push(await unit.md5());
				return { line: null, links: {}, keys: {}, notices: [] };
			},
		};

		await runSync({ ...baseDeps(api, { sync: "Target" }), zotero }, EMPTY_SYNC_INDEX);

		expect(hashes).toEqual([md5Hex(source)]);
	});

	// A document synced under a notebook tag *and* a page tag is two notes of one paper, so the same
	// sentence arrives twice. The report says it once; diagnostics keeps both, because they are two
	// notes that did not get their highlights.
	it("says a repeated sentence once in the report, and once per note in diagnostics", async () => {
		const api = fakeApi({
			rootHash: "root-zotero-twice",
			entries: [documentEntry({ fileType: "pdf", visibleName: "Prompting", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: {
				"doc-1": documentContent({
					fileType: "pdf",
					pageCount: 2,
					cPages: cPagesWith([{ id: "p0", redir: 0 }, { id: "p1", redir: 1 }]),
					pageTags: [{ name: "todo", timestamp: 0, pageId: "p1" }],
				}),
			},
			sourcePdfByDoc: { "doc-1": await makeSourcePdf([[100, 100], [100, 100]]) },
			pageHashesByDoc: { "doc-1": { p0: "anno-hash", p1: "anno-hash-2" } },
		});
		const notice = 'Zotero: "Prompting" was not written back — Zotero could not be reached. The next sync tries again.';
		const deps = { ...baseDeps(api, { sync: "Target", todo: "Todo" }), ...fakePass({ line: null, notices: [notice] }) };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(deps.seen).toHaveLength(2);
		expect(result.zoteroNotices).toEqual([notice]);
		expect(result.skipErrors.filter((line) => line === notice)).toHaveLength(2);
	});

	it("gives a page-tag note its Zotero part too: a paper read a page at a time is still that paper", async () => {
		const api = fakeApi({
			rootHash: "root-zotero-page",
			entries: [documentEntry({ fileType: "pdf", visibleName: "Prompting", tags: [] })],
			contentById: {
				"doc-1": documentContent({
					fileType: "pdf",
					pageCount: 2,
					cPages: cPagesWith([{ id: "p0", redir: 0 }, { id: "p1", redir: 1 }]),
					pageTags: [{ name: "todo", timestamp: 0, pageId: "p1" }],
				}),
			},
			sourcePdfByDoc: { "doc-1": await makeSourcePdf([[100, 100], [100, 100]]) },
			pageHashesByDoc: { "doc-1": { p1: "anno-hash" } },
		});
		const deps = { ...baseDeps(api, { todo: "Todo" }), ...fakePass() };

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(deps.seen.map((unit) => unit.notePath)).toEqual(["Todo/Prompting — Page 2.md"]);
		expect(await deps.noteStore.read("Todo/Prompting — Page 2.md")).toContain(`> ${LINE}`);
	});

	describe("pages added on the tablet (#246)", () => {
		/** p0, p1 are the PDF's; one page added ahead of them, one after p0, two after p1. */
		async function withAddedPages(rootHash: string, pageTags: { name: string; timestamp: number; pageId: string }[] = []) {
			return fakeApi({
				rootHash,
				entries: [documentEntry({ fileType: "pdf", visibleName: "Prompting", tags: pageTags.length > 0 ? [] : [{ name: "sync", timestamp: 0 }] })],
				contentById: {
					"doc-1": documentContent({
						fileType: "pdf",
						pageCount: 2,
						cPages: cPagesWith([{ id: "a0" }, { id: "p0", redir: 0 }, { id: "a1" }, { id: "p1", redir: 1 }, { id: "a2" }, { id: "a3" }]),
						pageTags,
					}),
				},
				sourcePdfByDoc: { "doc-1": await makeSourcePdf([[100, 100], [100, 100]]) },
				pageHashesByDoc: { "doc-1": { p0: "anno-hash", a1: "anno-hash" } },
			});
		}

		const placesGiven = () =>
			Object.fromEntries(vi.mocked(buildDigest).mock.calls.at(-1)![1].pages.filter((page) => page.appended).map((page) => [page.pageId, page.place]));

		// The title of each Zotero note says where its page sits: "Added page 2 after p. 2".
		it("tells the digest where each added page sits among the PDF's own pages", async () => {
			await runSync({ ...baseDeps(await withAddedPages("root-added-places"), { sync: "Target" }), ...fakePass() }, EMPTY_SYNC_INDEX);

			expect(placesGiven()).toEqual({
				a0: { relation: "before", sourceIndex: 0, nth: null },
				a1: { relation: "after", sourceIndex: 0, nth: null },
				a2: { relation: "after", sourceIndex: 1, nth: 1 },
				a3: { relation: "after", sourceIndex: 1, nth: 2 },
			});
		});

		it("lets a whole-document unit speak for every added page, and a page tag for its one page", async () => {
			const whole = fakePass();
			await runSync({ ...baseDeps(await withAddedPages("root-added-whole"), { sync: "Target" }), ...whole }, EMPTY_SYNC_INDEX);
			const page = fakePass();
			await runSync({ ...baseDeps(await withAddedPages("root-added-page", [{ name: "todo", timestamp: 0, pageId: "a1" }]), { todo: "Todo" }), ...page }, EMPTY_SYNC_INDEX);

			expect(whole.seen.map((unit) => unit.addedPages)).toEqual(["document"]);
			expect(page.seen.map((unit) => unit.addedPages)).toEqual([{ blockId: digestId("nt", "a1", "page") }]);
		});

		// With *Your notes on PDFs* off the digest reads no added page, and a failed build read none:
		// either way, a missing entry says nothing about the page.
		it("lets a unit speak for no added page when the switch is off or the digest failed", async () => {
			const off = fakePass();
			await runSync({ ...baseDeps(await withAddedPages("root-added-off"), { sync: "Target" }), marginNotes: false, ...off }, EMPTY_SYNC_INDEX);
			vi.mocked(buildDigest).mockRejectedValueOnce(new Error("pdf.js went away"));
			const failed = fakePass();
			await runSync({ ...baseDeps(await withAddedPages("root-added-failed"), { sync: "Target" }), ...failed }, EMPTY_SYNC_INDEX);

			expect([...off.seen, ...failed.seen].map((unit) => unit.addedPages)).toEqual(["none", "none"]);
		});
	});

	// Zotero spec §4.1: the render in Zotero is byte for byte the vault's, and only a whole document's.
	it("hands the Zotero half the render it wrote to the vault, for a whole-document unit only", async () => {
		Platform.isDesktop = true;
		const api = fakeApi({
			rootHash: "root-zotero-render",
			entries: [documentEntry({ fileType: "pdf", visibleName: "Prompting", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: {
				"doc-1": documentContent({
					fileType: "pdf",
					pageCount: 2,
					cPages: cPagesWith([{ id: "p0", redir: 0 }, { id: "p1", redir: 1 }]),
					pageTags: [{ name: "todo", timestamp: 0, pageId: "p1" }],
				}),
			},
			sourcePdfByDoc: { "doc-1": await makeSourcePdf([[100, 100], [100, 100]]) },
			pageHashesByDoc: { "doc-1": { p1: "anno-hash" } },
		});
		const deps = { ...baseDeps(api, { sync: "Target", todo: "Todo" }), ...fakePass() };

		await runSync(deps, EMPTY_SYNC_INDEX);

		const [whole, page] = deps.seen;
		const written = new Uint8Array((deps.attachmentStore.writeBinary as ReturnType<typeof vi.fn>).mock.calls.find(([path]) => path === "tagged-sync/attachments/doc-1.pdf")![1] as ArrayBuffer);
		expect(whole.render?.bytes).toEqual(written);
		expect(whole.render?.md5()).toBe(md5Hex(written));
		expect(page.render).toBeUndefined();
	});

	it("says what the Zotero half could not do, in the run's report and in diagnostics", async () => {
		const api = await zoteroDocument("root-zotero-notice");
		const notice = 'Zotero: "Prompting" was not written back — Zotero could not be reached. The next sync tries again.';
		const deps = { ...baseDeps(api, { sync: "Target" }), ...fakePass({ line: null, notices: [notice] }) };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(result.zoteroNotices).toEqual([notice]);
		expect(result.skipErrors).toContain(notice);
	});

	it("writes the note once where there is no Zotero part to add", async () => {
		const api = await zoteroDocument("root-zotero-quiet");
		const deps = { ...baseDeps(api, { sync: "Target" }), ...fakePass({ line: null, keys: { zoteroKey: null, citekey: null } }) };

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(deps.noteStore.write.mock.calls.filter((call) => call[0] === "Target/Prompting.md")).toHaveLength(1);
	});

	// §5: the sync goes on as the free one, `data.json` is untouched, and the note loses the one line
	// that was Pro. The keys stay, because a pass that did not run knows nothing about this document.
	it("drops the callout line and keeps the frontmatter keys when the licence has lapsed", async () => {
		const first = { ...baseDeps(await zoteroDocument("root-lapse-1"), { sync: "Target" }), frontmatter: true, ...fakePass() };
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		expect(await first.noteStore.read("Target/Prompting.md")).toContain("zotero://select");

		// The same document, annotated again, and no Zotero half at all this time -- which is what a
		// lapsed licence, an unconfigured vault and a free one all look like from in here.
		const lapsed = { ...baseDeps(await zoteroDocument("root-lapse-2", "hash-2"), { sync: "Target" }), frontmatter: true, noteStore: first.noteStore };
		const result = await runSync(lapsed, synced.index);

		const note = (await first.noteStore.read("Target/Prompting.md"))!;
		expect(note).not.toContain("zotero://select");
		expect(note).toContain("zotero-key: ITEM1");
		expect(blockHashOf(extractManagedBlock(note)!)).toBe(result.index.rows[notebookSyncKey("doc-1", "sync")].blockHash);
	});
});

describe("the Readwise record (Readwise spec §4.1, §4.2)", () => {
	/** A recorder that keeps every unit it is handed, with the book sources it was offered resolved. */
	function fakeRecorder() {
		const seen: { unit: ReadwiseUnit; sources: BookSources }[] = [];
		const readwise: ReadwiseRecorder = {
			record: async (unit) => {
				seen.push({ unit, sources: await unit.sources() });
			},
		};
		return { readwise, seen };
	}

	type Tag = { name: string; timestamp: number };

	async function pdfDocument(rootHash: string, opts: { fileType?: "pdf" | "epub"; pageTags?: (Tag & { pageId: string })[]; hash?: string } = {}) {
		const fileType = opts.fileType ?? "pdf";
		return fakeApi({
			rootHash,
			entries: [documentEntry({ hash: opts.hash ?? "hash-1", fileType, visibleName: "Prompting", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: {
				"doc-1": documentContent({ fileType, pageCount: 2, cPages: cPagesWith([{ id: "p0", redir: 0 }, { id: "p1", redir: 1 }]), pageTags: opts.pageTags ?? [] }),
			},
			sourcePdfByDoc: { "doc-1": await makeSourcePdf([[100, 100], [100, 100]]) },
			pageHashesByDoc: { "doc-1": { p0: "anno-hash", p1: "anno-hash-2" } },
		});
	}

	/** A book: the rendered PDF, and beside it the `.epub` the tablet keeps, which `fetch` answers for. */
	async function epubDocument(rootHash: string, fetch: () => Promise<Uint8Array>) {
		const api = await pdfDocument(rootHash, { fileType: "epub" });
		const listed = api.raw.getEntries.getMockImplementation() as (ref: ItemRef) => Promise<{ entries: object[] }>;
		api.raw.getEntries.mockImplementation(async (ref: ItemRef) => {
			const files = await listed(ref);
			return { entries: [...files.entries, { id: "doc-1.epub", hash: "epub-hash", type: 0, subfiles: 0, size: 0 }] };
		});
		api.raw.getHash.mockImplementation(async (ref: ItemRef) => (ref.id === "doc-1.epub" ? await fetch() : PAGE_BYTES));
		return api;
	}

	const ALICE = { text: "", chapters: [], title: "Alice", authors: ["Lewis Carroll"] };

	it("records a PDF's whole-document unit after its note is written, numbered by the PDF's own pages", async () => {
		const deps = baseDeps(await pdfDocument("root-rw-pdf"), { sync: "Target" });
		const seen: { unit: ReadwiseUnit; onDisk: string | null }[] = [];
		const readwise: ReadwiseRecorder = {
			record: async (unit) => {
				seen.push({ unit, onDisk: await deps.noteStore.read("Target/Prompting.md") });
			},
		};

		await runSync({ ...deps, readwise }, EMPTY_SYNC_INDEX);

		expect(seen).toHaveLength(1);
		expect(seen[0].unit).toMatchObject({ docId: "doc-1", scope: "document", pageOrder: null, marginNotes: true });
		expect(seen[0].unit.pages.map((page) => page.embedPage)).toEqual([1, 2]);
		expect(seen[0].unit.embedPath).toMatch(/\/doc-1\.pdf$/);
		expect(seen[0].onDisk).toContain("## Digest");
	});

	it("records a page-tag unit for its one page, beside the document tag's unit of the same document", async () => {
		const api = await pdfDocument("root-rw-page", { pageTags: [{ name: "todo", timestamp: 0, pageId: "p1" }] });
		const { readwise, seen } = fakeRecorder();

		await runSync({ ...baseDeps(api, { sync: "Target", todo: "Todo" }), readwise }, EMPTY_SYNC_INDEX);

		expect(seen.map(({ unit }) => [unit.docId, unit.scope])).toEqual([
			["doc-1", "document"],
			["doc-1", { pageId: "p1" }],
		]);
		expect(seen[1].unit.embedPath).toMatch(/\/doc-1-p1\.pdf$/);
	});

	it("records nothing a failed digest build could speak for", async () => {
		vi.mocked(buildDigest).mockRejectedValueOnce(new Error("pdf.js went away"));
		const { readwise, seen } = fakeRecorder();

		await runSync({ ...baseDeps(await pdfDocument("root-rw-failed"), { sync: "Target" }), readwise }, EMPTY_SYNC_INDEX);

		expect(seen.map(({ unit }) => [unit.scope, unit.pages])).toEqual([["none", []]]);
	});

	it("hands over the vault's margin-notes setting, which the digest was built under", async () => {
		const { readwise, seen } = fakeRecorder();

		await runSync({ ...baseDeps(await pdfDocument("root-rw-margin"), { sync: "Target" }), marginNotes: false, readwise }, EMPTY_SYNC_INDEX);

		expect(seen.map(({ unit }) => unit.marginNotes)).toEqual([false]);
	});

	it("records a notebook's typed pages, numbered by the notebook's page order", async () => {
		vi.mocked(isDocumentText).mockReturnValueOnce(false).mockReturnValueOnce(true).mockReturnValueOnce(false);
		const api = fakeApi({
			rootHash: "root-rw-typed",
			entries: [documentEntry({ visibleName: "Article", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a", "page-b", "page-c"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a", "page-b": "hash-b", "page-c": "hash-c" } },
		});
		const { readwise, seen } = fakeRecorder();

		await runSync({ ...baseDeps(api, { sync: "Target" }), readwise }, EMPTY_SYNC_INDEX);

		expect(seen).toHaveLength(1);
		expect(seen[0].unit).toMatchObject({ scope: "document", pageOrder: ["page-a", "page-b", "page-c"], category: "articles" });
		expect(seen[0].unit.pages).toHaveLength(1);
		expect(seen[0].sources).toEqual({ visibleName: "Article" });
	});

	// Spec §4.2: a whole-document unit speaks for every record of the book -- also those of a page whose
	// typed text has since become handwriting. A notebook with no typed page left has none to push.
	it("records a handwritten notebook as having nothing, so typed pages it no longer has are cleaned up", async () => {
		const api = fakeApi({
			rootHash: "root-rw-notebook",
			entries: [documentEntry({ tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(["page-a"]) }) },
			pageHashesByDoc: { "doc-1": { "page-a": "hash-a" } },
		});
		const { readwise, seen } = fakeRecorder();

		await runSync({ ...baseDeps(api, { sync: "Target" }), readwise }, EMPTY_SYNC_INDEX);

		expect(seen.map(({ unit }) => [unit.scope, unit.pages])).toEqual([["document", []]]);
	});

	it("records nothing for a note frozen by a hand edit", async () => {
		const first = baseDeps(await pdfDocument("root-rw-frozen-1"), { sync: "Target" });
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		const path = synced.index.rows[notebookSyncKey("doc-1", "sync")].notePath;
		await first.noteStore.write(path, (await first.noteStore.read(path))!.replace("## Digest", "## Digest\nby hand"));
		const { readwise, seen } = fakeRecorder();

		const result = await runSync({ ...baseDeps(await pdfDocument("root-rw-frozen-2", { hash: "hash-9" }), { sync: "Target" }), noteStore: first.noteStore, readwise }, synced.index);

		expect(result.editedNotesSkipped).toBe(1);
		expect(seen).toEqual([]);
	});

	it("offers the paper the Zotero pass linked to name the book", async () => {
		const paper = { title: "Prompting at Scale", creators: [{ creatorType: "author", firstName: "Ada", lastName: "Smith" }] };
		const zotero: ZoteroPass = { run: async () => ({ line: null, links: {}, keys: {}, notices: [], paper }) };
		const { readwise, seen } = fakeRecorder();

		await runSync({ ...baseDeps(await pdfDocument("root-rw-zotero"), { sync: "Target" }), zotero, readwise }, EMPTY_SYNC_INDEX);

		expect(seen[0].sources).toEqual({ zotero: paper, visibleName: "Prompting" });
	});

	// Spec review B10: the book is named at its first record for good, so an EPUB's own title is read
	// then, even when no quote needed the book to correct its wording.
	it("offers an EPUB's own title and authors", async () => {
		vi.mocked(readEpubBook).mockResolvedValueOnce(ALICE);
		const { readwise, seen } = fakeRecorder();

		await runSync({ ...baseDeps(await epubDocument("root-rw-epub", async () => PAGE_BYTES), { sync: "Target" }), readwise }, EMPTY_SYNC_INDEX);

		expect(seen[0].sources).toEqual({ epub: ALICE, visibleName: "Prompting" });
	});

	// The user, 2026-11-02: an annotated paper under Books read wrong. An EPUB is a book; everything else an article.
	it.each([
		["an EPUB", "books", "epub"],
		["a PDF", "articles", "pdf"],
	] as const)("files %s under %s", async (_name, category, fileType) => {
		const { readwise, seen } = fakeRecorder();

		await runSync({ ...baseDeps(await pdfDocument(`root-rw-category-${fileType}`, { fileType }), { sync: "Target" }), readwise }, EMPTY_SYNC_INDEX);

		expect(seen.map(({ unit }) => unit.category)).toEqual([category]);
	});

	// A document the recorder already knows is named: fetching its book again would buy nothing.
	it("fetches the EPUB only when the recorder asks for the sources", async () => {
		const fetch = vi.fn(async () => PAGE_BYTES);
		const readwise: ReadwiseRecorder = { record: async () => {} };

		await runSync({ ...baseDeps(await epubDocument("root-rw-epub-quiet", fetch), { sync: "Target" }), readwise }, EMPTY_SYNC_INDEX);

		expect(fetch).not.toHaveBeenCalled();
	});

	// A book named after the tablet's file is still a book: a fetch that fails costs its OPF, not the record.
	it("offers no EPUB metadata when the book cannot be fetched", async () => {
		const { readwise, seen } = fakeRecorder();
		const api = await epubDocument("root-rw-epub-fail", async () => {
			throw new Error("network went away");
		});

		await runSync({ ...baseDeps(api, { sync: "Target" }), readwise }, EMPTY_SYNC_INDEX);

		expect(seen[0].sources).toEqual({ visibleName: "Prompting" });
	});
});

/** A run's Actions settings: on or off as the gate said, with the default table and heading, day first unless `over` says otherwise. */
function actionsWith(on: boolean, over: Partial<ActionsSettings> = {}): ActionsSettings {
	return { on, dateOrder: "day-first", signTable: DEFAULT_SIGN_TABLE, heading: DEFAULT_ACTIONS_HEADING, tag: null, books: false, ...over };
}

describe("Actions on PDFs (Pro, issue #317)", () => {
	const KEY = notebookSyncKey("doc-1", "sync");
	const NOTE = "Target/Planner.md";
	const EMBED = "tagged-sync/attachments/doc-1.pdf";
	const SIZE = { width: 600, height: 800 };
	const link = (page: number, label = page) => `[[${EMBED}#page=${page}|Page ${label}]]`;

	/** The scene's place of a point of a page of that size, from its top left. */
	const at = (x: number, y: number): [number, number] => [(x - 300) / RM_1_2.pxToPt, y / RM_1_2.pxToPt];
	const INK = pageOf(stroke(at(70, 96), at(110, 100), at(160, 98)));
	/** A planner's page: the heading "Work", with the ink below it. */
	const PRINT: PagePrint = { widthPt: 600, heightPt: 800, picture: false, shapes: [{ kind: "text", text: "Work", x: 50, y: 60, size: 12, bold: true }] };
	const FORM: PdfPageText = { label: "1", ...SIZE, lines: [{ text: "Work", x: 50, y: 740, width: 30, height: 12 }] };
	const BOOK: PdfPageText = { label: "1", ...SIZE, lines: [0, 1, 2, 3, 4].map((i) => ({ text: "one line of running text in a book", x: 200, y: 400 - 12 * i, width: 300, height: 10 })) };

	const pdfText = (page: PdfPageText, print: PagePrint = PRINT): PdfTextDocument => ({ pageCount: 3, page: async () => page, headings: async () => [], print: async () => print });

	/** A PDF with ink on the pages of `ink`, page id to hash; `added` ids are pages added on the tablet. */
	async function planner(hash: string, ink: Record<string, string>, { order = ["p0", "p1", "p2"], added = [] as string[], tags = ["sync"], pageTags = [] as string[] } = {}) {
		const api = fakeApi({
			rootHash: `root-${hash}`,
			entries: [documentEntry({ fileType: "pdf", visibleName: "Planner", hash, tags: tags.map((name) => ({ name, timestamp: 0 })) })],
			contentById: {
				"doc-1": documentContent({
					fileType: "pdf",
					pageCount: order.length,
					cPages: cPagesWith(order.map((id) => (added.includes(id) ? { id } : { id, redir: Number(id.slice(1)) }))),
					pageTags: pageTags.map((pageId) => ({ name: "todo", pageId, timestamp: 0 })),
				}),
			},
			sourcePdfByDoc: { "doc-1": await makeSourcePdf([[600, 800], [600, 800], [600, 800]]) },
			pageHashesByDoc: { "doc-1": ink },
		});
		return api;
	}

	/** Reads whole pages as `answers`, in their order, as every real backend does without Actions: a page without words is skipped. */
	const pageReader = (answers: string[]): OcrBackend =>
		fakeOcrBackend({ status: "ok", text: answers.join("\n\n"), confidence: 90, pages: answers.map((text) => (text === "" ? { status: "skipped", text } : { status: "ok", text })) });

	/** Reads margin notes as "note", and the pages sent for Actions, in their order, as `answers`, each under the page's heading as a reader writes it. */
	function reader(answers: (string | null)[], failure: Partial<OcrResult> = {}): OcrBackend {
		const actions = scriptedPageBackend(answers.map((answer) => (answer === null ? null : `## Work\n${answer}`)));
		const digest = fakeOcrBackend({ status: "ok", text: "note", confidence: 90 });
		return {
			...actions,
			recognize: vi.fn(async (...args: Parameters<OcrBackend["recognize"]>) => (args[3]?.actions === true ? { ...(await actions.recognize(...args)), ...failure } : digest.recognize(...args))),
		};
	}
	const forActions = (backend: OcrBackend) => vi.mocked(backend.recognize).mock.calls.filter((call) => call[3]?.actions === true);

	function depsOf(api: SyncApi, answers: (string | null)[], over: Partial<SyncDeps> = {}) {
		return { ...baseDeps(api, { sync: "Target", todo: "Todo" }), ocrBackend: reader(answers), actions: actionsWith(true), loadPdfText: async () => pdfText(FORM), ...over };
	}

	async function taskLines(store: NoteStore, path = NOTE): Promise<string[] | null> {
		const block = /<!-- tagged-sync:actions -->\n## Actions\n([\s\S]*?)\n<!-- tagged-sync:actions-end -->/.exec((await store.read(path))!);
		return block === null ? null : block[1].split("\n");
	}

	beforeEach(() => {
		vi.mocked(parseRmV6).mockReturnValue(INK);
	});
	afterEach(async () => {
		const actual = await vi.importActual<typeof import("./rm-parser")>("./rm-parser");
		vi.mocked(parseRmV6).mockReset().mockImplementation(actual.parseRmV6);
	});

	/** The PDF is a book, and its margins are read for Actions. */
	const BOOKS: Partial<SyncDeps> = { loadPdfText: async () => pdfText(BOOK), actions: actionsWith(true, { books: true }) };

	it("lists the tasks of a planner's written pages under its transcript, tagged with the printed heading", async () => {
		const deps = depsOf(await planner("h1", { p0: "a", p2: "c" }), ["• Milch kaufen", "X Rechnung bezahlen"]);

		const { index, skipErrors } = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await taskLines(deps.noteStore)).toEqual([`- [ ] Milch kaufen ${link(1)} #work`, `- [x] Rechnung bezahlen ${link(3)} #work`]);
		const note = (await deps.noteStore.read(NOTE))!;
		expect(note).toContain(`## Transcript\n### ${link(1)}\n\n## Work\n• Milch kaufen\n\n### ${link(3)}\n\n## Work\nX Rechnung bezahlen\n<!-- tagged-sync:actions -->`);
		expect(note).not.toContain("## Digest");
		expect(skipErrors).toEqual([]);
		// Each page once, and nothing else.
		expect(vi.mocked(deps.ocrBackend.recognize)).toHaveBeenCalledTimes(1);
		const [[scenes, , framing]] = forActions(deps.ocrBackend);
		expect([scenes.length, framing, scenes[0].background?.unshown]).toEqual([2, "page", true]);
		expect(index.rows[KEY]).toMatchObject({ transcribedPages: [{ id: "p0", hash: "a", label: 1 }, { id: "p2", hash: "c", label: 3 }], firstSeen: { p0: expect.anything(), p2: expect.anything() } });
	});

	it("gives the digest of a book the same words as with Actions off", async () => {
		const digests: string[] = [];
		for (const on of [true, false]) {
			const deps = depsOf(await planner("h1", { p0: "a" }), ["• Milch kaufen"], { ...BOOKS, actions: actionsWith(on, { books: true }) });
			await runSync(deps, EMPTY_SYNC_INDEX);
			const note = (await deps.noteStore.read(NOTE))!;
			digests.push(note.slice(note.indexOf("## Digest"), note.indexOf("<!-- tagged-sync:")));
			if (!on) {
				expect(forActions(deps.ocrBackend)).toEqual([]);
				expect(note).not.toContain("tagged-sync:actions");
			}
		}
		expect(digests[0]).toContain("note");
		expect(digests[0].trimEnd()).toBe(digests[1].trimEnd());
	});

	it("gives a planner its transcript with Actions off too, read with what the page prints", async () => {
		const deps = depsOf(await planner("h1", { p0: "a" }), [], { actions: actionsWith(false), ocrBackend: pageReader(["note"]) });
		const { index } = await runSync(deps, EMPTY_SYNC_INDEX);

		const note = (await deps.noteStore.read(NOTE))!;
		expect(note).toContain(`## Transcript\n### ${link(1)}\n\nnote\n`);
		expect(note).not.toMatch(/## Digest|tagged-sync:actions/u);
		const [[scenes, , framing, options]] = vi.mocked(deps.ocrBackend.recognize).mock.calls;
		expect([scenes[0].background?.unshown, framing, options]).toEqual([true, "page", { actions: false }]);

		// The document changed, this page did not: its text is kept, not read again.
		const later = { ...deps, api: await planner("h2", { p0: "a", p1: "b" }), ocrBackend: pageReader(["new"]) };
		const again = await runSync(later, index);
		expect(vi.mocked(later.ocrBackend.recognize).mock.calls.map(([sent]) => sent.length)).toEqual([1]);
		expect(await deps.noteStore.read(NOTE)).toContain(`### ${link(1)}\n\nnote\n\n### ${link(2)}\n\nnew\n`);

		// Both re-transcribe commands leave the note to a sync, which knows what the pages print.
		const commands = { api: later.api, noteStore: deps.noteStore, attachmentStore: deps.attachmentStore, ocrBackend: pageReader([]), actions: actionsWith(false), now: () => NOW };
		expect(await reTranscribeAll(commands, again.index)).toMatchObject({ updated: 0, digestRowKeys: [KEY] });
		expect((await reTranscribeNote(commands, again.index.rows[KEY], again.index)).outcome).toBe("pdf-digest");

		// Actions switched on: at the next change every page is read for its tasks.
		const on = { ...deps, api: await planner("h3", { p0: "a", p1: "b" }), ocrBackend: reader(["• Milch kaufen", "• Holz bestellen"]), actions: actionsWith(true) };
		await runSync(on, again.index);
		expect(await taskLines(deps.noteStore)).toHaveLength(2);
	});

	it("shows no transcript with Your notes on PDFs off, and takes away the one a planner had", async () => {
		const deps = depsOf(await planner("h1", { p0: "a" }), ["• Milch kaufen"]);
		const { index } = await runSync(deps, EMPTY_SYNC_INDEX);

		const off = { ...deps, marginNotes: false, ocrBackend: reader([]) };
		const { skipErrors, index: without } = await runSync(off, invalidateRenders(index));
		expect(skipErrors.join("\n")).not.toContain("neither a digest nor a transcript");
		expect(off.ocrBackend.recognize).not.toHaveBeenCalled();
		expect(await deps.noteStore.read(NOTE)).not.toContain("## Transcript");
		expect(await taskLines(deps.noteStore)).toHaveLength(1);

		// On again: the note holds no text of the page any more, so it is read.
		await runSync({ ...deps, ocrBackend: reader(["• Milch kaufen"]) }, invalidateRenders(without));
		expect(await deps.noteStore.read(NOTE)).toContain("## Work\n• Milch kaufen");
	});

	it("reads a page with a drawing and no words once", async () => {
		const deps = depsOf(await planner("h1", { p0: "a", p1: "b" }), [], { ocrBackend: { ...pageReader(["", "• Holz bestellen"]), keepsSigns: "measured" } });
		const { index } = await runSync(deps, EMPTY_SYNC_INDEX);
		expect(await deps.noteStore.read(NOTE)).toContain("*No text on page 1.*");
		expect(index.rows[KEY].transcribedPages).toMatchObject([{ id: "p0", hash: "a", blank: true }, { id: "p1", hash: "b" }]);

		const later = { ...deps, api: await planner("h2", { p0: "a", p1: "b" }), ocrBackend: reader([]) };
		await runSync(later, index);
		expect(later.ocrBackend.recognize).not.toHaveBeenCalled();
		expect(await deps.noteStore.read(NOTE)).toContain("*No text on page 1.*");
	});

	it("keeps the highlights of a planner's page in the digest, above its transcript", async () => {
		vi.mocked(parseRmV6).mockReturnValue({ ...INK, highlights: [{ id: "1:9", text: "Work", color: 3, rects: [] }] });
		const deps = depsOf(await planner("h1", { p0: "a" }), ["• Milch kaufen"]);
		await runSync(deps, EMPTY_SYNC_INDEX);
		expect(await deps.noteStore.read(NOTE)).toMatch(/## Digest\n[\s\S]*Work[\s\S]*\n## Transcript\n[\s\S]*• Milch kaufen/u);
	});

	it("hands Zotero and Readwise one note for each page of a planner, in the words of the transcript", async () => {
		const record = vi.fn<ReadwiseRecorder["record"]>(async () => {});
		const run = vi.fn(async (_input: Parameters<ZoteroPass["run"]>[0]) => ({ line: null, links: {}, notices: [] }));
		const deps = depsOf(await planner("h1", { p0: "a", p2: "c" }), ["• Milch kaufen\n# Notiz", "X Rechnung bezahlen"], { readwise: { record }, zotero: { run } as unknown as ZoteroPass });
		const { index } = await runSync(deps, EMPTY_SYNC_INDEX);

		const pages = [
			{ embedPage: 1, source: { index: 0 }, notes: [{ key: "p0:page", text: "Work\n• Milch kaufen\nNotiz", rect: { x: expect.any(Number) } }] },
			{ embedPage: 3, source: { index: 2 }, notes: [{ key: "p2:page", text: "Work\nX Rechnung bezahlen" }] },
		];
		expect(record.mock.calls[0][0].pages).toMatchObject(pages);
		expect(run.mock.calls[0][0]).toMatchObject({ pages, covered: [0, 1, 2] });

		// A page that cannot be read says nothing about what they hold of it.
		await runSync({ ...deps, api: await planner("h2", { p1: "b" }), ocrBackend: reader([null]) }, index);
		expect(record.mock.calls[1][0].pages).toMatchObject([{ embedPage: 2, notes: [{ key: "p1:page", text: "" }] }]);
		expect(run.mock.calls[1][0].covered).toEqual([0, 2]);
	});

	it("gives the Todoist connection the tasks of a planner and of a book's margin", async () => {
		for (const books of [{}, BOOKS]) {
			const deps = depsOf(await planner("h1", { p0: "a", p2: "c" }), ["• Milch kaufen", "X Rechnung bezahlen"], books);
			const { index } = await runSync(deps, EMPTY_SYNC_INDEX);
			const vault = { name: "Vault", read: (path: string) => deps.noteStore.read(path), change: async () => {} };
			expect(await newTasks({ state: { notes: {} }, rows: Object.values(index.rows), vault, tag: null })).toEqual({ count: 1, elsewhere: false });
		}
	});

	/** The reader above, with margin notes read as `note`. */
	const readerOf = (note: string, answers: (string | null)[]): OcrBackend => {
		const [forDigest, tasks] = [fakeOcrBackend({ status: "ok", text: note, confidence: 90 }), reader(answers)];
		return { ...tasks, recognize: vi.fn(async (...args: Parameters<OcrBackend["recognize"]>) => (args[3]?.actions === true ? tasks : forDigest).recognize(...args)) };
	};

	it("lists a margin note that is a task under Actions alone, and hands it to Readwise as before", async () => {
		const record = vi.fn<ReadwiseRecorder["record"]>(async () => {});
		const deps = depsOf(await planner("h1", { p0: "a" }), [], { ...BOOKS, ocrBackend: readerOf("• Milch kaufen", ["• Milch kaufen"]), readwise: { record } });

		const { index, skipErrors } = await runSync(deps, EMPTY_SYNC_INDEX);

		const note = (await deps.noteStore.read(NOTE))!;
		expect(note).not.toContain("## Digest");
		expect(note.match(/Milch kaufen/gu)).toHaveLength(1);
		expect(await taskLines(deps.noteStore)).toEqual([`- [ ] Milch kaufen ${link(1)}`]);
		expect(skipErrors).toEqual([]);
		expect(record.mock.calls[0][0].pages[0].notes).toMatchObject([{ text: "• Milch kaufen" }]);

		// Ticked, reworded and synced again with the page unchanged: the note does not come back.
		await deps.noteStore.write(NOTE, note.replace("- [ ] Milch kaufen", "- [x] Hafermilch kaufen"));
		await runSync({ ...deps, api: await planner("h2", { p0: "a" }), ocrBackend: readerOf("• Milch kaufen", []) }, index);
		expect(await deps.noteStore.read(NOTE)).not.toContain("## Digest");
		expect(await taskLines(deps.noteStore)).toEqual([`- [x] Hafermilch kaufen ${link(1)}`]);
	});

	it("moves the task out of the digest of a note written before", async () => {
		const before = depsOf(await planner("h1", { p0: "a" }), [], { ...BOOKS, ocrBackend: readerOf("• Milch kaufen", []), actions: actionsWith(false) });
		const { index } = await runSync(before, EMPTY_SYNC_INDEX);
		expect(await before.noteStore.read(NOTE)).toContain("## Digest");

		const { skipErrors } = await runSync({ ...before, api: await planner("h2", { p0: "a" }), ocrBackend: readerOf("• Milch kaufen", ["• Milch kaufen"]), actions: BOOKS.actions }, index);

		expect(skipErrors).toEqual([]);
		expect(await before.noteStore.read(NOTE)).not.toContain("## Digest");
		expect(await taskLines(before.noteStore)).toEqual([`- [ ] Milch kaufen ${link(1)}`]);
	});

	it("shows a margin note in the digest again once its task was deleted", async () => {
		const deps = depsOf(await planner("h1", { p0: "a" }), [], { ...BOOKS, ocrBackend: readerOf("• Milch kaufen", ["• Milch kaufen"]) });
		const { index } = await runSync(deps, EMPTY_SYNC_INDEX);
		await deps.noteStore.write(NOTE, (await deps.noteStore.read(NOTE))!.replace(/- \[ \] Milch.*\n/u, ""));

		await runSync({ ...deps, api: await planner("h2", { p0: "a2" }), ocrBackend: readerOf("• Milch kaufen", ["• Milch kaufen"]) }, index);

		expect(await taskLines(deps.noteStore)).toBeNull();
		expect(await deps.noteStore.read(NOTE)).toMatch(/## Digest[\s\S]*• Milch kaufen/u);
	});

	it("leaves the note as it was when a re-read fails and its margin notes were all tasks", async () => {
		const deps = depsOf(await planner("h1", { p0: "a" }), [], { ...BOOKS, ocrBackend: readerOf("• Milch kaufen", ["• Milch kaufen"]) });
		const { index } = await runSync(deps, EMPTY_SYNC_INDEX);
		const before =await deps.noteStore.read(NOTE);

		await runSync({ ...deps, ocrBackend: fakeOcrBackend({ status: "failed", text: "", confidence: null }) }, invalidateRows(index, [KEY]));

		expect(await deps.noteStore.read(NOTE)).toBe(before);
	});

	it("lists tasks with Your notes on PDFs off too, and does not call the note empty", async () => {
		const deps = depsOf(await planner("h1", { p0: "a" }), ["• Milch kaufen"], { marginNotes: false });

		const { skipErrors } = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await taskLines(deps.noteStore)).toEqual([`- [ ] Milch kaufen ${link(1)} #work`]);
		expect(skipErrors.join("\n")).not.toContain("neither a digest nor a transcript");
	});

	it("reads only the page that changed, keeps the tasks of the others, and moves their links", async () => {
		const first = depsOf(await planner("h1", { p0: "a", p1: "b" }), ["• Milch kaufen", "• Holz bestellen\n• Beton gießen"]);
		const { index } = await runSync(first, EMPTY_SYNC_INDEX);
		// Ticked in Obsidian, and one task deleted there.
		const note = (await first.noteStore.read(NOTE))!;
		await first.noteStore.write(NOTE, note.replace("- [ ] Milch kaufen", "- [x] Milch kaufen").replace(/- \[ \] Beton.*\n/u, ""));

		const later = { ...first, api: await planner("h2", { p0: "a", p1: "b2" }, { order: ["p2", "p0", "p1"] }), ocrBackend: reader(["• Holz bestellen\n• Beton gießen\n• Nägel holen"]) };
		const again = await runSync(later, index);

		expect(forActions(later.ocrBackend).map(([scenes]) => scenes.length)).toEqual([1]);
		expect(await taskLines(first.noteStore)).toEqual([`- [x] Milch kaufen ${link(2)} #work`, `- [ ] Holz bestellen ${link(3)} #work`, `- [ ] Nägel holen ${link(3)} #work`]);
		expect(again.index.rows[KEY].transcribedPages).toMatchObject([{ id: "p0", hash: "a", label: 2 }, { id: "p1", hash: "b2", label: 3 }]);
	});

	it("takes the open tasks away with the ink they stood in", async () => {
		const first = depsOf(await planner("h1", { p0: "a", p1: "b" }), ["• Milch kaufen", "• Holz bestellen"]);
		const { index } = await runSync(first, EMPTY_SYNC_INDEX);

		vi.mocked(parseRmV6).mockReturnValue(pageOf());
		const later = { ...first, api: await planner("h2", { p0: "a2", p1: "b2" }), ocrBackend: reader([]) };
		await runSync({ ...later, marginNotes: false }, index);

		expect(forActions(later.ocrBackend)).toEqual([]);
		expect(await taskLines(first.noteStore)).toBeNull();
	});

	it("reads no page of a book until Actions in books and articles is on, then joins a note's rows to its task", async () => {
		const closed = depsOf(await planner("h1", { p0: "a" }), ["• Quelle"], { loadPdfText: async () => pdfText(BOOK) });
		const { index } = await runSync(closed, EMPTY_SYNC_INDEX);
		expect(forActions(closed.ocrBackend)).toEqual([]);
		expect(await taskLines(closed.noteStore)).toBeNull();

		const open = { ...closed, api: await planner("h2", { p0: "a" }), ocrBackend: reader(["• Quelle\nprüfen\n\nnur ein Gedanke"]), actions: actionsWith(true, { books: true }) };
		await runSync(open, index);
		expect(await taskLines(closed.noteStore)).toEqual([`- [ ] Quelle prüfen ${link(1)}`]);
	});

	it("lists the tasks of a tagged page, and of a page added on the tablet", async () => {
		const deps = depsOf(await planner("h1", { extra: "x", p1: "b" }, { order: ["p0", "extra", "p1"], added: ["extra"], pageTags: ["p1"] }), ["• Milch kaufen", "• Holz bestellen"], { loadPdfText: async () => pdfText(FORM) });

		const { index } = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await taskLines(deps.noteStore)).toEqual([`- [ ] Milch kaufen ${link(2)}`, `- [ ] Holz bestellen ${link(3)} #work`]);
		expect(await taskLines(deps.noteStore, index.rows[pageSyncKey("doc-1", "p1", "todo")].notePath)).toEqual([`- [ ] Milch kaufen [[tagged-sync/attachments/doc-1-p1.pdf#page=1|Page 3]] #work`]);
	});

	it("keeps the tasks of a page that could not be read, says so, and reads it at the next Sync now", async () => {
		const first = depsOf(await planner("h1", { p0: "a" }), ["• Milch kaufen"]);
		const { index } = await runSync(first, EMPTY_SYNC_INDEX);
		const before = await first.noteStore.read(NOTE);

		const api = await planner("h2", { p0: "a2" });
		const down = await runSync({ ...first, api, ocrBackend: reader([null], { retryable: true }) }, index);
		expect(await first.noteStore.read(NOTE)).toBe(before);
		expect(down.failedOcrUnits).toBe(1);
		expect(down.skipErrors).toEqual(['"Planner" for tag "sync": a page was cut off']);
		expect(down.index.rows[KEY].ocrRetry).toMatchObject({ retryable: true });

		const up = { ...first, api, ocrBackend: reader(["• Milch kaufen\n• Brot holen"]) };
		expect((await runSync(up, down.index)).notesWritten).toBe(0);
		const read = await runSync({ ...up, manual: true }, down.index);
		expect(await taskLines(first.noteStore)).toEqual([`- [ ] Milch kaufen ${link(1)} #work`, `- [ ] Brot holen ${link(1)} #work`]);
		expect(read.index.rows[KEY].ocrRetry).toBeUndefined();
	});

	// A retry reads the digest again too, at the user's cost on a paid backend.
	it("tries a refused page again by itself only where the digest read nothing", async () => {
		const refused = async (marginNotes: boolean) => {
			const deps = depsOf(await planner("h1", { p0: "a" }), [], { ...BOOKS, marginNotes, ocrBackend: reader([null], { refused: true }) });
			return (await runSync(deps, EMPTY_SYNC_INDEX)).index.rows[KEY].ocrRetry?.retryable;
		};
		expect([await refused(true), await refused(false)]).toEqual([false, true]);
	});

	it("keeps the tasks when the reader breaks off, and tries again by itself when the margin notes had no answer either", async () => {
		const first = depsOf(await planner("h1", { p0: "a" }), ["• Milch kaufen"], BOOKS);
		const { index } = await runSync(first, EMPTY_SYNC_INDEX);

		const api = await planner("h2", { p0: "a2" });
		const breaking = reader([]);
		vi.mocked(breaking.recognize).mockImplementation(async (...args) => {
			if (args[3]?.actions === true) throw new Error("gone");
			return { status: "failed", text: "", confidence: null, pages: null, retryable: true };
		});
		const broken = await runSync({ ...first, api, ocrBackend: breaking }, index);

		expect(await taskLines(first.noteStore)).toEqual([`- [ ] Milch kaufen ${link(1)}`]);
		expect(broken.index.rows[KEY].ocrRetry).toMatchObject({ retryable: true });
	});

	it("leaves the block alone while the model is not ready, and reads the pages once it is", async () => {
		const first = depsOf(await planner("h1", { p0: "a" }), ["• Milch kaufen"], { marginNotes: false });
		const { index } = await runSync(first, EMPTY_SYNC_INDEX);
		const before = await first.noteStore.read(NOTE);

		const api = await planner("h2", { p0: "a2" });
		const waiting = await runSync({ ...first, api, ocrBackend: new UnavailableOcrBackend("local") }, index);
		expect(await first.noteStore.read(NOTE)).toBe(before);
		expect(waiting.unavailableOcrUnits).toBe(1);

		await runSync({ ...first, api, ocrBackend: reader(["• Brot holen"]) }, waiting.index);
		expect(await taskLines(first.noteStore)).toEqual([`- [ ] Brot holen ${link(1)} #work`]);
	});

	it("keeps the block with a line saying since when it stands still once Actions is off", async () => {
		const first = depsOf(await planner("h1", { p0: "a" }), ["• Milch kaufen"]);
		const { index } = await runSync(first, EMPTY_SYNC_INDEX);

		const off = { ...first, api: await planner("h2", { p0: "a2" }), ocrBackend: pageReader(["• Brot holen"]), actions: actionsWith(false) };
		const stopped = await runSync(off, index);
		expect(forActions(off.ocrBackend)).toEqual([]);
		expect(await taskLines(first.noteStore)).toEqual([expect.stringContaining("Actions stopped updating on"), `- [ ] Milch kaufen ${link(1)} #work`]);
		expect(await first.noteStore.read(NOTE)).toContain(`### ${link(1)}\n\n• Brot holen\n`);

		// The page was read for its transcript alone, so it is read for its tasks when Actions is on again.
		await runSync({ ...first, api: await planner("h3", { p0: "a2" }), ocrBackend: reader(["• Brot holen"]) }, stopped.index);
		expect(await taskLines(first.noteStore)).toEqual([`- [ ] Brot holen ${link(1)} #work`]);
	});

	it("reads every page again when the note was deleted, or the whole note is to be read again", async () => {
		const first = depsOf(await planner("h1", { p0: "a", p1: "b" }), ["• Milch kaufen", "• Holz bestellen"]);
		const { index } = await runSync(first, EMPTY_SYNC_INDEX);

		const again = { ...first, ocrBackend: reader(["• Brot kaufen", "• Holz bestellen"]) };
		await runSync(again, invalidateRows(index, [KEY], true));
		expect(await taskLines(first.noteStore)).toEqual([`- [ ] Brot kaufen ${link(1)} #work`, `- [ ] Holz bestellen ${link(2)} #work`]);

		const gone = { ...depsOf(await planner("h1", { p0: "a", p1: "b" }), ["• Milch kaufen", "• Holz bestellen"]) };
		await runSync(gone, index);
		expect(await taskLines(gone.noteStore)).toHaveLength(2);
	});

	it("does not read the unchanged pages again when the note is only written again", async () => {
		const first = depsOf(await planner("h1", { p0: "a" }), ["• Milch kaufen"]);
		const { index } = await runSync(first, EMPTY_SYNC_INDEX);
		const before = await first.noteStore.read(NOTE);

		const again = { ...first, ocrBackend: reader(["read again"]) };
		expect((await runSync(again, invalidateRenders(index))).notesWritten).toBe(1);
		expect(forActions(again.ocrBackend)).toEqual([]);
		expect(await first.noteStore.read(NOTE)).toBe(before);
	});

	it("names a page read with an earlier sign table, and keeps its tasks", async () => {
		const first = depsOf(await planner("h1", { p0: "a" }), ["• Milch kaufen"]);
		const { index } = await runSync(first, EMPTY_SYNC_INDEX);

		const table = [...DEFAULT_SIGN_TABLE, { sign: "!", kind: "open" as const, tag: "#wichtig" }];
		const other = { ...first, api: await planner("h2", { p0: "a" }), ocrBackend: reader([]), actions: actionsWith(true, { signTable: table }) };
		await runSync(other, index);

		expect(forActions(other.ocrBackend)).toEqual([]);
		expect(await taskLines(first.noteStore)).toEqual([`- [ ] Milch kaufen ${link(1)} #work`, "", "Page 1 was read with an earlier sign table. Run Re-transcribe this note."]);
	});

	it("writes the note without tasks when a page cannot be looked at, and says when its boxes could not be read", async () => {
		const broken = { ...pdfText(FORM), print: async () => Promise.reject(new Error("pdf.js gave up")) };
		const deps = depsOf(await planner("h1", { p0: "a" }), ["• Milch kaufen"], { loadPdfText: async () => broken });
		const { skipErrors, failedOcrUnits } = await runSync(deps, EMPTY_SYNC_INDEX);
		expect(await deps.noteStore.read(NOTE)).toContain("## Digest");
		expect([skipErrors, failedOcrUnits]).toEqual([['"Planner" for tag "sync": A page could not be looked at for Actions (Error: pdf.js gave up).'], 1]);

		const wordsOnly = depsOf(await planner("h1", { p0: "a" }), ["• Milch kaufen"], { loadPdfText: async () => pdfText(FORM, { ...PRINT, unread: new Error("new path format") }) });
		const read = await runSync(wordsOnly, EMPTY_SYNC_INDEX);
		expect(await taskLines(wordsOnly.noteStore)).toEqual([`- [ ] Milch kaufen ${link(1)} #work`]);
		expect(read.skipErrors).toEqual(['The lines and boxes printed on page 1 of "Planner" could not be read, so its printed checkboxes give no tasks: Error: new path format']);

		// Without Actions no box gives a task, so there is nothing to say.
		const off = await runSync({ ...wordsOnly, noteStore: depsOf(wordsOnly.api, []).noteStore, ocrBackend: pageReader(["note"]), actions: actionsWith(false) }, EMPTY_SYNC_INDEX);
		expect(off.skipErrors).toEqual([]);
	});

	it("says which pages of a planner are unread while the model is not ready, and reads them once it is", async () => {
		// The note of a book whose digest failed holds a transcript, and its row names no page of it.
		vi.mocked(buildDigest).mockRejectedValueOnce(new Error("digest blew up"));
		const first = depsOf(await planner("h1", { p0: "a" }), [], { loadPdfText: async () => pdfText(BOOK), actions: actionsWith(false), ocrBackend: pageReader(["flat"]) });
		const { index } = await runSync(first, EMPTY_SYNC_INDEX);
		expect(await first.noteStore.read(NOTE)).toContain("flat");

		const form = { ...first, loadPdfText: async () => pdfText(FORM) };
		const waiting = await runSync({ ...form, api: await planner("h2", { p0: "a" }), ocrBackend: new UnavailableOcrBackend("local") }, index);
		expect(await first.noteStore.read(NOTE)).toContain(`### ${link(1)}\n\n> [!warning] Could not read this page`);
		expect([waiting.unavailableOcrUnits, waiting.skipErrors]).toEqual([1, []]);

		await runSync({ ...form, ocrBackend: pageReader(["read"]) }, waiting.index);
		expect(await first.noteStore.read(NOTE)).toContain(`### ${link(1)}\n\nread\n`);
	});

	// The transcript a failed digest falls back to is read with today's prompt; the tasks come on their own.
	it("lists the tasks when the digest fails, and gives the transcript in its place no sign-keeping prompt", async () => {
		vi.mocked(buildDigest).mockRejectedValueOnce(new Error("digest blew up"));
		const deps = depsOf(await planner("h1", { p0: "a" }), ["• Milch kaufen"], BOOKS);

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(vi.mocked(deps.ocrBackend.recognize).mock.calls.map((call) => call[3])).toEqual([{ actions: true }, {}]);
		expect(await taskLines(deps.noteStore)).toEqual([`- [ ] Milch kaufen ${link(1)}`]);
	});

	it("keeps a planner's transcript when the digest fails, and adds the other pages to it in their order", async () => {
		vi.mocked(buildDigest).mockRejectedValueOnce(new Error("digest blew up"));
		// Page 2 is a page of running text between two to write on.
		const mixed: PdfTextDocument = { ...pdfText(FORM), page: async (index) => (index === 1 ? BOOK : FORM) };
		const ocrBackend = scriptedPageBackend([]);
		vi.mocked(ocrBackend.recognize).mockImplementation(async (...args) => (args[3]?.actions === true ? pageReader(["one", "three"]) : pageReader(["two"])).recognize(...args));
		const deps = depsOf(await planner("h1", { p0: "a", p1: "b", p2: "c" }), [], { loadPdfText: async () => mixed, ocrBackend });

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await deps.noteStore.read(NOTE)).toContain(`## Transcript\n### ${link(1)}\n\none\n\n### ${link(2)}\n\ntwo\n\n### ${link(3)}\n\nthree\n`);
	});

	it("keeps the text of a planner's page that could not be read, and shows a page never read as such", async () => {
		const first = depsOf(await planner("h1", { p0: "a" }), ["• Milch kaufen"]);
		const { index } = await runSync(first, EMPTY_SYNC_INDEX);

		const down = await runSync({ ...first, api: await planner("h2", { p0: "a2", p1: "b" }), ocrBackend: reader([null, null]) }, index);
		const note = (await first.noteStore.read(NOTE))!;
		expect(note).toContain(`### ${link(1)}\n\n## Work\n• Milch kaufen\n\n### ${link(2)}\n\n> [!warning] Could not read this page`);
		expect(down.failedOcrUnits).toBe(1);

		// Both are read once the reader answers.
		const up = { ...first, api: await planner("h3", { p0: "a2", p1: "b" }), ocrBackend: reader(["• Brot holen", "• Holz bestellen"]) };
		await runSync(up, down.index);
		expect(await first.noteStore.read(NOTE)).toContain(`### ${link(1)}\n\n## Work\n• Brot holen\n\n### ${link(2)}\n\n## Work\n• Holz bestellen\n`);
	});

	// The note of a version before the transcript: its handwriting stands in the digest.
	it("leaves a planner's old digest note as it is until its pages can be read, then gives it a transcript", async () => {
		const old = depsOf(await planner("h1", { p0: "a" }), [], { loadPdfText: async () => pdfText(BOOK), actions: actionsWith(false) });
		const { index } = await runSync(old, EMPTY_SYNC_INDEX);
		const before = await old.noteStore.read(NOTE);
		expect(before).toContain("## Digest");

		const failing = { ...old, loadPdfText: async () => pdfText(FORM), ocrBackend: scriptedPageBackend([null]) };
		const record = vi.fn<ReadwiseRecorder["record"]>(async () => {});
		const kept = await runSync({ ...failing, readwise: { record } }, invalidateRenders(index));
		expect(await old.noteStore.read(NOTE)).toBe(before);
		expect([kept.failedOcrUnits, kept.skipErrors]).toEqual([1, ['"Planner" for tag "sync": a page was cut off']]);
		expect(record.mock.calls[0][0].pages).toMatchObject([{ notes: [{ key: "p0:page", text: "" }] }]);

		const waiting = await runSync({ ...failing, ocrBackend: new UnavailableOcrBackend("local") }, invalidateRenders(index));
		expect(await old.noteStore.read(NOTE)).toBe(before);
		expect(waiting.unavailableOcrUnits).toBe(1);

		await runSync({ ...failing, ocrBackend: pageReader(["read"]) }, waiting.index);
		const after = await old.noteStore.read(NOTE);
		expect(after).toContain("## Transcript");
		expect(after).not.toContain("## Digest");
	});

	it("gives a tagged page of a planner a transcript of its own, and reads it again only when it changed", async () => {
		const deps = depsOf(await planner("h1", { p1: "b" }, { tags: [], pageTags: ["p1"] }), ["• Milch kaufen"]);
		const { index } = await runSync(deps, EMPTY_SYNC_INDEX);
		const path = index.rows[pageSyncKey("doc-1", "p1", "todo")].notePath;
		expect(await deps.noteStore.read(path)).toContain("## Transcript\n## Work\n• Milch kaufen\n");
		const before = await deps.noteStore.read(path);

		const again = { ...deps, ocrBackend: reader([]) };
		await runSync(again, invalidateRenders(index));
		expect(again.ocrBackend.recognize).not.toHaveBeenCalled();
		expect(await deps.noteStore.read(path)).toBe(before);
	});

	it("shows no transcript under Off, and reports nothing", async () => {
		const deps = depsOf(await planner("h1", { p0: "a" }), [], { ocrBackend: new OffOcrBackend(), actions: actionsWith(false) });
		const { skipErrors, failedOcrUnits, unavailableOcrUnits } = await runSync(deps, EMPTY_SYNC_INDEX);
		expect(await deps.noteStore.read(NOTE)).not.toMatch(/## Transcript|Could not read/u);
		expect([skipErrors, failedOcrUnits, unavailableOcrUnits]).toEqual([[], 0, 0]);
	});

	it("opens the PDF once for the digest and the tasks, and fills the bar to its end", async () => {
		const onProgress = vi.fn();
		const loadText = vi.fn(async () => pdfText(FORM));
		const deps = depsOf(await planner("h1", { p0: "a", p1: "b" }), ["• Milch kaufen", "• Holz bestellen"], { loadPdfText: loadText, onProgress });

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(loadText).toHaveBeenCalledTimes(1);
		const done = workingMessages(onProgress).map((message) => message.done);
		expect(done).toEqual([...done].sort((a, b) => a - b));
		expect(done.at(-1)).toBe(3);
	});

	it("leaves a PDF to the sync in both re-transcribe commands while Actions is on, also without a digest", async () => {
		const deps = depsOf(await planner("h1", { p0: "a" }), ["• Milch kaufen"], { marginNotes: false });
		const { index } = await runSync(deps, EMPTY_SYNC_INDEX);
		const again = { api: deps.api, noteStore: deps.noteStore, attachmentStore: deps.attachmentStore, ocrBackend: reader([]), actions: deps.actions, now: () => NOW };

		expect(await reTranscribeAll(again, index)).toMatchObject({ updated: 0, digestRowKeys: [KEY] });
		expect((await reTranscribeNote(again, index.rows[KEY], index)).outcome).toBe("pdf-digest");
		expect(again.ocrBackend.recognize).not.toHaveBeenCalled();
	});
});

describe("Actions (Pro, Actions spec ticket 04)", () => {
	const NOTE = "Target/Notebook.md";
	const EMBED = "tagged-sync/attachments/doc-1.pdf";
	const CALLOUT =
		"> [!info]- Generated by Tagged Sync — do not edit\n" +
		"> Every sync rewrites this note. Keep your own thoughts in a separate note and link back to this one.";
	const TWO = { "page-a": "h-a", "page-b": "h-b" };

	const PRO: Entitlement = { tier: "pro", since: "2026-12-01T00:00:00.000Z", stale: false };
	const FREE: Entitlement = { tier: "free", reason: "never-bought" };

	/** The page ticket 04 names: every sign of the default table, the signs it leaves out, a struck task and a plain line. */
	const SIGNED_PAGE = [
		"• Fundament ausmessen",
		"X Werkzeugliste schreiben",
		"x Mails beantworten",
		"○ Lieferung Holz Di 14:00",
		"> Holz bestellen",
		"— Notiz",
		"~~• Gutschein einlösen~~",
		"Schalung erst nach dem Regen",
	].join("\n");

	/** A two-page notebook with explicit page hashes: the second sync can change the document and keep every page. */
	function notebook(rootHash: string, hash: string, pages: Record<string, string> = TWO) {
		return fakeApi({
			rootHash,
			entries: [documentEntry({ hash, visibleName: "Notebook", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(Object.keys(pages)) }) },
			pageHashesByDoc: { "doc-1": pages },
		});
	}

	function depsFor(rootHash: string, answers: (string | null)[], actions: boolean) {
		return { ...baseDeps(notebook(rootHash, "hash-1"), { sync: "Target" }), ocrBackend: scriptedPageBackend(answers), actions: actionsWith(actions) };
	}

	// The user's order (2026-12-28): the PDF, then the transcript, then the Actions, last in the managed block.
	it("lists a page's open tasks, done tasks and events in a block after the transcript", async () => {
		const deps = depsFor("root-actions-a", [SIGNED_PAGE, "Nur Text auf Seite zwei"], actionsOn(true, PRO));

		await runSync(deps, EMPTY_SYNC_INDEX);

		const note = (await deps.noteStore.read(NOTE))!;
		const link = `[[${EMBED}#page=1|Page 1]]`;
		expect(note.startsWith(`${CALLOUT}\n> Under Actions you can tick, reword and reschedule tasks. Any other edit stops updates.\n\n![[${EMBED}]]\n\n## Transcript\n`)).toBe(true);
		expect(note).toContain(
			`Nur Text auf Seite zwei\n<!-- tagged-sync:actions -->\n## Actions\n` +
				`- [ ] Fundament ausmessen ${link}\n` +
				`- [x] Werkzeugliste schreiben ${link}\n` +
				`- [x] Mails beantworten ${link}\n` +
				// Tuesday after the day the page was first seen (ticket 07): `NOW` is 1 January 2026, or still
				// 31 December 2025 west of UTC, and the Tuesday after either is 6 January.
				`- [ ] Lieferung Holz Di 14:00 ${link} #event 📅 2026-01-06\n` +
				`<!-- tagged-sync:actions-end -->\n<!-- tagged-sync:end -->`,
		);
		// The page itself is read with the sign-keeping prompt: the run asked the reader for it.
		expect((deps.ocrBackend.recognize as ReturnType<typeof vi.fn>).mock.calls[0].slice(2)).toEqual(["page", { actions: true }]);
	});

	it("keeps a name after the sign in the task, and takes no word that merely starts with X", async () => {
		const deps = depsFor("root-actions-b", ["Besprechung mit dem Zimmerer", "• @Ben Angebot einholen\nXylophon kaufen"], actionsOn(true, PRO));

		await runSync(deps, EMPTY_SYNC_INDEX);

		const note = (await deps.noteStore.read(NOTE))!;
		expect(note).toContain(`<!-- tagged-sync:actions -->\n## Actions\n- [ ] @Ben Angebot einholen [[${EMBED}#page=2|Page 2]]\n<!-- tagged-sync:actions-end -->`);
	});

	// The ticket's struck line starts with "~~•", so its first token is no sign at all; a model may as
	// well strike only the text after the sign, and that task was given up just the same.
	it("reads × as done, and gives no task for a line struck after its sign", async () => {
		const deps = depsFor("root-actions-b2", ["× Rechnung bezahlt\n• ~~Gutschein einlösen~~", "Nur Text"], actionsOn(true, PRO));

		await runSync(deps, EMPTY_SYNC_INDEX);

		const note = (await deps.noteStore.read(NOTE))!;
		expect(note).toContain(`<!-- tagged-sync:actions -->\n## Actions\n- [x] Rechnung bezahlt [[${EMBED}#page=1|Page 1]]\n<!-- tagged-sync:actions-end -->`);
	});

	// Only a task struck whole was given up. Two struck words with plain text between them are a task
	// the writer still has, with its words crossed out as written.
	it("keeps a line struck only in parts as an open task, its text as written", async () => {
		const deps = depsFor("root-actions-b3", ["• ~~Schrauben~~ und ~~Dübel~~", "Nur Text"], actionsOn(true, PRO));

		await runSync(deps, EMPTY_SYNC_INDEX);

		const note = (await deps.noteStore.read(NOTE))!;
		expect(note).toContain(`<!-- tagged-sync:actions -->\n## Actions\n- [ ] ~~Schrauben~~ und ~~Dübel~~ [[${EMBED}#page=1|Page 1]]\n<!-- tagged-sync:actions-end -->`);
	});

	it("writes no block when no line is signed, nor when the reader cannot run", async () => {
		// A blank line, a single word and a sign with nothing after it are no task either; a page that
		// could not be read has no lines at all.
		const unsigned = depsFor("root-actions-c", ["Schalung erst nach dem Regen\n\nNotiz\n> Holz bestellen\n• ", null], actionsOn(true, PRO));
		await runSync(unsigned, EMPTY_SYNC_INDEX);
		expect(await unsigned.noteStore.read(NOTE)).not.toContain("Actions");

		// A reader that keeps the signs but cannot run answers for no page at all -- the managed model whose
		// engine stopped (`LocalOcrBackend`): the note ships with its render alone.
		const stopped: OcrBackend = {
			id: "local",
			metered: false,
			keepsSigns: "measured",
			fingerprint: "test-backend",
			recognize: vi.fn(async (): Promise<OcrResult> => ({ status: "unavailable", pages: null, text: "", confidence: null, retryable: true })),
		};
		const unavailable = { ...depsFor("root-actions-c2", [], actionsOn(true, PRO)), ocrBackend: stopped };
		await runSync(unavailable, EMPTY_SYNC_INDEX);
		const note = (await unavailable.noteStore.read(NOTE))!;
		expect(note).toContain(`![[${EMBED}]]`);
		expect(note).not.toContain("Actions");
	});

	it("writes today's note for a free vault, and for Pro with Actions off", async () => {
		const today =
			`${CALLOUT}\n\n![[${EMBED}]]\n\n## Transcript\n` +
			`### [[${EMBED}#page=1|Page 1]]\n\n${SIGNED_PAGE}\n\n` +
			`### [[${EMBED}#page=2|Page 2]]\n\nNur Text auf Seite zwei\n<!-- tagged-sync:end -->\n`;

		const free = depsFor("root-actions-d", [SIGNED_PAGE, "Nur Text auf Seite zwei"], actionsOn(true, FREE));
		await runSync(free, EMPTY_SYNC_INDEX);
		expect(await free.noteStore.read(NOTE)).toBe(today);
		expect((free.ocrBackend.recognize as ReturnType<typeof vi.fn>).mock.calls[0][3]).toEqual({ actions: false });

		const off = depsFor("root-actions-d2", [SIGNED_PAGE, "Nur Text auf Seite zwei"], actionsOn(false, PRO));
		await runSync(off, EMPTY_SYNC_INDEX);
		expect(await off.noteStore.read(NOTE)).toBe(today);
	});

	// The block is made from the pages, and an unchanged page keeps the text it was stored with -- so the
	// note is the same, and the block's lines are never read back as page text.
	it("gives the same note when the notebook changes but none of its pages do, and reads no page again", async () => {
		const first = depsFor("root-actions-e", [SIGNED_PAGE, "• @Ben Angebot einholen"], actionsOn(true, PRO));
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		const before = await first.noteStore.read(NOTE);

		const again = { ...first, api: notebook("root-actions-e2", "hash-2"), ocrBackend: scriptedPageBackend(["read again"]) };
		const result = await runSync(again, synced.index);

		expect(again.ocrBackend.recognize).not.toHaveBeenCalled();
		expect(result.reusedPageTranscriptions).toBe(2);
		expect(result.notesWritten).toBe(1);
		expect(await first.noteStore.read(NOTE)).toBe(before);
	});

	// Turning Actions on is no reason to read every stored page again: the transcript version and the
	// fingerprint the store keys on do not take the prompt.
	it("reads no stored page again when Actions is switched on", async () => {
		const first = depsFor("root-actions-f", [SIGNED_PAGE, "Nur Text auf Seite zwei"], actionsOn(false, PRO));
		const synced = await runSync(first, EMPTY_SYNC_INDEX);

		const on = { ...first, api: notebook("root-actions-f2", "hash-2"), ocrBackend: scriptedPageBackend(["read again"]), actions: actionsWith(actionsOn(true, PRO)) };
		const result = await runSync(on, synced.index);

		expect(on.ocrBackend.recognize).not.toHaveBeenCalled();
		expect(result.reusedPageTranscriptions).toBe(2);
	});

	// A rebuild for the renderer alone reads nothing and keeps the note's transcript as it stands
	// (`keepTranscript`), so it has no page answer to make a block from: it keeps the block the note has.
	it("keeps the note's Actions block when only the renderer changed", async () => {
		const api = notebook("root-actions-g", "hash-1");
		api.raw.getHash = vi.fn(async () => UNANCHORED_PAGE_BYTES);
		const first = { ...baseDeps(api, { sync: "Target" }), ocrBackend: scriptedPageBackend([SIGNED_PAGE, "Nur Text auf Seite zwei"]), actions: actionsWith(actionsOn(true, PRO)) };
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		const before = (await first.noteStore.read(NOTE))!;
		expect(before).toContain("<!-- tagged-sync:actions -->\n## Actions\n- [ ] Fundament ausmessen");
		const key = notebookSyncKey("doc-1", "sync");
		const stale: SyncIndex = { ...synced.index, rows: { [key]: { ...synced.index.rows[key], renderVersion: RENDER_VERSION - 1 } } };

		const rebuild = { ...first, ocrBackend: scriptedPageBackend(["read again"]) };
		const result = await runSync(rebuild, stale);

		expect(result.notesWritten).toBe(1);
		expect(rebuild.ocrBackend.recognize).not.toHaveBeenCalled();
		expect(await first.noteStore.read(NOTE)).toBe(before);
	});

	// Without its text a PDF cannot be told from a book, whose pages are read only with the option on. The
	// transcript a failed digest falls back to is read with today's prompt either way.
	it("reads no page for Actions of a PDF whose text cannot be opened, even when its digest fails", async () => {
		const api = fakeApi({
			rootHash: "root-actions-h",
			entries: [documentEntry({ fileType: "pdf", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ fileType: "pdf", pageCount: 1, cPages: cPagesWith([{ id: "p0", redir: 0 }]) }) },
			sourcePdfByDoc: { "doc-1": await makeSourcePdf([[100, 100]]) },
			pageHashesByDoc: { "doc-1": { p0: "anno-hash" } },
		});
		vi.mocked(buildDigest).mockRejectedValueOnce(new Error("digest blew up"));
		const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: scriptedPageBackend(["• Fundament ausmessen"]), actions: actionsWith(actionsOn(true, PRO)) };

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect((deps.ocrBackend.recognize as ReturnType<typeof vi.fn>).mock.calls.map((call) => call.slice(2))).toEqual([["page", {}]]);
		const note = (await deps.noteStore.read(NOTE))!;
		expect(note).toContain("• Fundament ausmessen");
		expect(note).not.toContain("<!-- tagged-sync:actions -->");
	});
});

describe("Due dates under Actions (Pro, Actions spec ticket 07)", () => {
	const NOTE = "Target/Notebook.md";
	const EMBED = "tagged-sync/attachments/doc-1.pdf";
	const PRO: Entitlement = { tier: "pro", since: "2026-12-01T00:00:00.000Z", stale: false };
	// Midday, so the local day is the same in every time zone a test machine runs in.
	const DEC_27 = "2026-12-27T12:00:00.000Z";

	function notebook(rootHash: string, hash: string, pages: Record<string, string> = { "page-a": "h-a", "page-b": "h-b" }) {
		return fakeApi({
			rootHash,
			entries: [documentEntry({ hash, visibleName: "Notebook", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(Object.keys(pages)) }) },
			pageHashesByDoc: { "doc-1": pages },
		});
	}

	function depsFor(rootHash: string, answers: (string | null)[], clock = DEC_27) {
		return { ...baseDeps(notebook(rootHash, "hash-1"), { sync: "Target" }), ocrBackend: scriptedPageBackend(answers), actions: actionsWith(actionsOn(true, PRO)), now: () => clock };
	}

	/** The block's task lines, without the markers and the heading. */
	async function taskLines(deps: { noteStore: NoteStore }): Promise<string[]> {
		const note = (await deps.noteStore.read(NOTE))!;
		const block = /<!-- tagged-sync:actions -->\n## Actions\n([\s\S]*?)\n<!-- tagged-sync:actions-end -->/.exec(note);
		return block === null ? [] : block[1].split("\n");
	}

	const link = (page: number) => `[[${EMBED}#page=${page}|Page ${page}]]`;

	// The first three against a page dated at its top; the fourth on a page with no date, first seen on
	// the day of this sync.
	it("resolves the spec's examples against the date at the top of the page, else the day it was first seen", async () => {
		const page = ["Fr 8.1.2027", "• Fundament ausmessen bis 20.1.", "• @Ben Angebot Holzhandel einholen bis Fr", "○ Lieferung Holz Di 14:00"].join("\n");
		const deps = depsFor("root-due-a", [page, "• Prüfe SEO Ergebnisse am 31.12."]);

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await taskLines(deps)).toEqual([
			`- [ ] Fundament ausmessen bis 20.1. ${link(1)} 📅 2027-01-20`,
			`- [ ] @Ben Angebot Holzhandel einholen bis Fr ${link(1)} 📅 2027-01-15`,
			`- [ ] Lieferung Holz Di 14:00 ${link(1)} #event 📅 2027-01-12`,
			`- [ ] Prüfe SEO Ergebnisse am 31.12. ${link(2)} 📅 2026-12-31`,
		]);
	});

	it("counts a page's relative words from the day it was first seen, and keeps that day when the page is rewritten later", async () => {
		// One page: a row of a one-page notebook stores no page transcripts, and must keep the day anyway.
		const first = { ...depsFor("root-seen-a", ["• morgen Beton gießen"]), api: notebook("root-seen-a", "hash-1", { "page-a": "h-a" }) };
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		expect(await taskLines(first)).toEqual([`- [ ] morgen Beton gießen ${link(1)} 📅 2026-12-28`]);

		// Nine days later the page has changed and a second page was added: that one is first seen today.
		const later = {
			...first,
			api: notebook("root-seen-a2", "hash-2", { "page-a": "h-a2", "page-b": "h-b" }),
			ocrBackend: scriptedPageBackend(["• morgen Beton gießen\n• Schalung abbauen", "• morgen Gerüst stellen"]),
			now: () => "2027-01-05T12:00:00.000Z",
		};
		await runSync(later, synced.index);

		expect(await taskLines(later)).toEqual([
			`- [ ] morgen Beton gießen ${link(1)} 📅 2026-12-28`,
			`- [ ] Schalung abbauen ${link(1)}`,
			`- [ ] morgen Gerüst stellen ${link(2)} 📅 2027-01-06`,
		]);
	});

	// A page-tag note is a page of its own, with its own row: it keeps its day the same way.
	it("keeps the first-seen day of a page-tag note when the page is rewritten later", async () => {
		const tagged = (rootHash: string, hash: string, pageHash: string) =>
			fakeApi({
				rootHash,
				entries: [documentEntry({ hash, visibleName: "Notebook", tags: [] })],
				contentById: { "doc-1": documentContent({ cPages: cPages(["page-a", "page-b"]), pageTags: [{ name: "sync", timestamp: 0, pageId: "page-b" }] }) },
				pageHashesByDoc: { "doc-1": { "page-a": "h-a", "page-b": pageHash } },
			});
		const key = pageSyncKey("doc-1", "page-b", "sync");
		const first = { ...depsFor("root-seen-page", ["• morgen Beton gießen"]), api: tagged("root-seen-page", "hash-1", "h-b") };
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		const lines = async () => {
			const note = (await first.noteStore.read(synced.index.rows[key].notePath))!;
			return note.split("\n").filter((line) => line.startsWith("- ["));
		};
		expect(await lines()).toEqual([expect.stringMatching(/^- \[ \] morgen Beton gießen .* 📅 2026-12-28$/)]);

		const later = { ...first, api: tagged("root-seen-page2", "hash-2", "h-b2"), ocrBackend: scriptedPageBackend(["• morgen Beton gießen\n• Schalung abbauen"]), now: () => "2027-01-05T12:00:00.000Z" };
		const result = await runSync(later, synced.index);

		expect(result.index.rows[key].firstSeen).toEqual({ "page-b": "2026-12-27" });
		expect(await lines()).toEqual([expect.stringMatching(/^- \[ \] morgen Beton gießen .* 📅 2026-12-28$/), expect.stringMatching(/^- \[ \] Schalung abbauen \[\[[^\]]+\]\]$/)]);
	});

	// A row written before first-seen days were recorded held its pages on a day nobody knows. A guess
	// would invent a deadline, so relative words get none; an absolute date needs no anchor, and takes
	// its year from the day of the sync. The row's store of read pages names the pages it held, so a
	// page added since is first seen on the day of this sync.
	it("gives relative words no due date on a page synced before first-seen days were recorded, still resolves an absolute date, and counts a page added since from the day of the sync", async () => {
		const first = depsFor("root-seen-b", ["Notizen", "Nur Text"]);
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		const key = notebookSyncKey("doc-1", "sync");
		const before: SyncIndex = { ...synced.index, rows: { [key]: { ...synced.index.rows[key], firstSeen: undefined } } };

		const later = {
			...first,
			api: notebook("root-seen-b2", "hash-2", { "page-a": "h-a2", "page-b": "h-b", "page-c": "h-c" }),
			ocrBackend: scriptedPageBackend(["• Angebot bis Fr\n• Bestellung bis 16.1.", "• morgen Gerüst stellen"]),
		};
		const result = await runSync(later, before);

		expect(await taskLines(later)).toEqual([`- [ ] Angebot bis Fr ${link(1)}`, `- [ ] Bestellung bis 16.1. ${link(1)} 📅 2027-01-16`, `- [ ] morgen Gerüst stellen ${link(3)} 📅 2026-12-28`]);
		expect(result.index.rows[key].firstSeen).toEqual({ "page-a": null, "page-b": null, "page-c": "2026-12-27" });
	});

	// A page from before first-seen days has no day of its own, but a date without a year on it must not
	// move a year when the page is rewritten a year on: it takes its year from the day of the first write
	// after the update, kept in the row. So does a date without a year at the top of the page. Relative
	// words below no date still get none.
	it("resolves a date without a year on a page from before first-seen days the same on every later rewrite", async () => {
		const first = depsFor("root-seen-e", ["Notizen", "Nur Text"]);
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		const key = notebookSyncKey("doc-1", "sync");
		const before: SyncIndex = { ...synced.index, rows: { [key]: { ...synced.index.rows[key], firstSeen: undefined } } };
		const pages = ["• Bestellung bis 16.1.\n• Angebot bis Fr", "Fr 8.1.\n• Angebot bis Fr"];
		const resolved = [`- [ ] Bestellung bis 16.1. ${link(1)} 📅 2027-01-16`, `- [ ] Angebot bis Fr ${link(1)}`, `- [ ] Angebot bis Fr ${link(2)} 📅 2027-01-15`];

		// The first write after the update, on 27 December 2026.
		const update = { ...first, api: notebook("root-seen-e2", "hash-2", { "page-a": "h-a2", "page-b": "h-b2" }), ocrBackend: scriptedPageBackend(pages) };
		const updated = await runSync(update, before);
		expect(await taskLines(update)).toEqual(resolved);

		// Nearly a year later both pages change again, and their words do not.
		const later = { ...first, api: notebook("root-seen-e3", "hash-3", { "page-a": "h-a3", "page-b": "h-b3" }), ocrBackend: scriptedPageBackend(pages), now: () => "2027-12-20T12:00:00.000Z" };
		await runSync(later, updated.index);
		expect(await taskLines(later)).toEqual(resolved);
	});

	// The store names only the pages that were read. A one-page notebook stores none, and a page that could
	// not be read is missing from it, so a page added since looks the same as that one. Where the old row
	// cannot tell, every page stays without a first-seen day: a wrong one would invent a deadline.
	it("keeps every page without a first-seen day when the old row cannot tell its pages from a page added since", async () => {
		const key = notebookSyncKey("doc-1", "sync");
		const old = (index: SyncIndex): SyncIndex => ({ ...index, rows: { [key]: { ...index.rows[key], firstSeen: undefined } } });

		// A one-page notebook: its row stores no page transcripts at all.
		const single = { ...depsFor("root-seen-c", ["Notizen"]), api: notebook("root-seen-c", "hash-1", { "page-a": "h-a" }) };
		const singleSynced = await runSync(single, EMPTY_SYNC_INDEX);
		const singleLater = { ...single, api: notebook("root-seen-c2", "hash-2", { "page-a": "h-a", "page-b": "h-b" }), ocrBackend: scriptedPageBackend(["Notizen", "• morgen Gerüst stellen"]) };
		const singleResult = await runSync(singleLater, old(singleSynced.index));
		expect(await taskLines(singleLater)).toEqual([`- [ ] morgen Gerüst stellen ${link(2)}`]);
		expect(singleResult.index.rows[key].firstSeen).toEqual({ "page-a": null, "page-b": null });

		// Page 2 could not be read: the store holds page 1 alone, and the note says page 2 was not read.
		const failed = depsFor("root-seen-d", ["Notizen", null]);
		const failedSynced = await runSync(failed, EMPTY_SYNC_INDEX);
		expect(failedSynced.index.rows[key].transcribedPages?.map((page) => page.id)).toEqual(["page-a"]);
		const failedLater = {
			...failed,
			api: notebook("root-seen-d2", "hash-2", { "page-a": "h-a", "page-b": "h-b", "page-c": "h-c" }),
			ocrBackend: scriptedPageBackend(["Nur Text", "• morgen Gerüst stellen"]),
		};
		const failedResult = await runSync(failedLater, old(failedSynced.index));
		expect(await taskLines(failedLater)).toEqual([`- [ ] morgen Gerüst stellen ${link(3)}`]);
		expect(failedResult.index.rows[key].firstSeen).toEqual({ "page-a": null, "page-b": null, "page-c": null });
	});

	// The top of a page is its first three lines before any signed line; a moved task (">") is signed
	// too. A date there without a year is the latest such day at most a month after the page was first
	// seen (Sunday 27 December 2026); a page whose top holds no valid date counts from that day itself.
	it("takes the date at the top of a page from its first three lines before any signed line, its year from the day the page was first seen", async () => {
		const pages = [
			"Mo 28.12.\n• Angebot bis Fr",
			"Fr 8.1.\n• Angebot bis Fr",
			"31.2.\n• Angebot bis Fr",
			"Baustelle\nHolzhaus\nBen und Anna\nFr 8.1.2027\n• Angebot bis Fr",
			"> Holz bestellen\nFr 8.1.2027\n• Angebot bis Fr",
		];
		const deps = { ...depsFor("root-due-top", pages), api: notebook("root-due-top", "hash-1", { p1: "h1", p2: "h2", p3: "h3", p4: "h4", p5: "h5" }) };

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await taskLines(deps)).toEqual([
			`- [ ] Angebot bis Fr ${link(1)} 📅 2027-01-01`,
			`- [ ] Angebot bis Fr ${link(2)} 📅 2027-01-15`,
			`- [ ] Angebot bis Fr ${link(3)} 📅 2027-01-01`,
			`- [ ] Angebot bis Fr ${link(4)} 📅 2027-01-01`,
			`- [ ] Angebot bis Fr ${link(5)} 📅 2027-01-01`,
		]);
	});

	// The tablet's own checklist prints "Deadline" at its top. A date beside that word is the due date of
	// every task on that page that names no day itself. An event does not move to it, a date that cannot be
	// read stays without one, and the next page has a deadline of its own or none.
	it("gives the deadline at the top of a page to its tasks without date words, and to no event", async () => {
		const page = ["Deadline 30/12.", "", "☐ read the book", "☑ play a game", "☐ call Ben by 5 January", "☐ pay the bill bis 31.2.", "☐ tidy up someday", "○ Demo for team"].join("\n");
		const deps = depsFor("root-deadline-a", [page, "☐ watch TV"]);

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await taskLines(deps)).toEqual([
			`- [ ] read the book ${link(1)} 📅 2026-12-30`,
			`- [x] play a game ${link(1)} 📅 2026-12-30`,
			`- [ ] call Ben by 5 January ${link(1)} 📅 2027-01-05`,
			`- [ ] pay the bill bis 31.2. ${link(1)}`,
			`- [ ] tidy up someday ${link(1)}`,
			`- [ ] Demo for team ${link(1)} #event`,
			`- [ ] watch TV ${link(2)}`,
		]);
	});

	// "Deadline 30.12." is no day the page was written on: "tomorrow" still counts from the page's own
	// date, or from the day it was first seen (Sunday 27 December 2026).
	it("does not take the deadline at the top of a page for the day it was written", async () => {
		const deps = depsFor("root-deadline-b", ["Deadline: 15.1.\n☐ order wood tomorrow\n☐ paint", "Fr 8.1.2027\nDeadline 20.1.\n☐ order wood tomorrow\n☐ paint"]);

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await taskLines(deps)).toEqual([
			`- [ ] order wood tomorrow ${link(1)} 📅 2026-12-28`,
			`- [ ] paint ${link(1)} 📅 2027-01-15`,
			`- [ ] order wood tomorrow ${link(2)} 📅 2027-01-09`,
			`- [ ] paint ${link(2)} 📅 2027-01-20`,
		]);
	});

	// The word has to start the line and only a date may follow it, before the first signed line.
	it("reads a deadline in English and German, and none from a sentence, an empty field or a line below a task", async () => {
		const deadlines: [string, string | null][] = [
			["Deadline 30/12", "2026-12-30"],
			["**Deadline:** Fr 8.1.", "2027-01-08"],
			["DEADLINE - January 5th, 2027", "2027-01-05"],
			["Deadline Friday", "2027-01-01"],
			["Due date: 2027-01-05", "2027-01-05"],
			["Due by 5 January", "2027-01-05"],
			["Fällig am 5.1.", "2027-01-05"],
			["Frist: 5. Januar", "2027-01-05"],
			["Abgabe bis 5.1.", "2027-01-05"],
			["Deadline", null],
			["Deadline 31.2.", null],
			["Deadline for the report 5.1.", null],
			["Due diligence 5.1.", null],
			["The deadline 5.1.", null],
			["☐ call Ben\nDeadline 5.1.", null],
		];
		const pages = Object.fromEntries(deadlines.map((_, at) => [`p${at}`, `h${at}`]));
		const deps = { ...depsFor("root-deadline-c", deadlines.map(([top]) => `${top}\n☐ paint`)), api: notebook("root-deadline-c", "hash-1", pages) };

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect((await taskLines(deps)).filter((line) => line.includes("paint"))).toEqual(deadlines.map(([, due], at) => `- [ ] paint ${link(at + 1)}${due === null ? "" : ` 📅 ${due}`}`));
	});

	// A date without a year takes the first such day on or after the page's date, the page's own day
	// included, unless it lies up to 31 days before it: a day just past is a task written overdue. A day
	// that does not exist and a line without date words get none: no invented deadline.
	it("resolves a date without a year against the page's date, and gives none for an invalid date or no date words", async () => {
		const page = ["20.12.2026", "• Bestellung bis 16.1.", "• Abrechnung bis 31.2.", "• Inventur bis 16.13.", "• Werkzeug aufräumen", "• Treffen am 20.12.", "• Rückblick am 19.12."].join("\n");
		const deps = depsFor("root-due-b", [page, "Nur Text"]);

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await taskLines(deps)).toEqual([
			`- [ ] Bestellung bis 16.1. ${link(1)} 📅 2027-01-16`,
			`- [ ] Abrechnung bis 31.2. ${link(1)}`,
			`- [ ] Inventur bis 16.13. ${link(1)}`,
			`- [ ] Werkzeug aufräumen ${link(1)}`,
			`- [ ] Treffen am 20.12. ${link(1)} 📅 2026-12-20`,
			`- [ ] Rückblick am 19.12. ${link(1)} 📅 2026-12-19`,
		]);
	});

	// A task written with a date just past is overdue, not a year away: up to 31 days before the page's
	// date (or the day it was first seen) the date stays in that past day, from the 32nd day it is next
	// year's. Page 1 is dated 5 January 2027; page 2 has no date and is first seen on 18 January 2027.
	it("keeps a date without a year up to 31 days before the page's date in that past day, as an overdue task", async () => {
		const page = ["5.1.2027", "• Abrechnung am 28.12.", "• Inventur am 5.12.", "• Termin am 4.12."].join("\n");
		const deps = depsFor("root-due-past", [page, "• Bestellung bis 16.1."], "2027-01-18T12:00:00.000Z");

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await taskLines(deps)).toEqual([
			`- [ ] Abrechnung am 28.12. ${link(1)} 📅 2026-12-28`,
			`- [ ] Inventur am 5.12. ${link(1)} 📅 2026-12-05`,
			`- [ ] Termin am 4.12. ${link(1)} 📅 2027-12-04`,
			`- [ ] Bestellung bis 16.1. ${link(2)} 📅 2027-01-16`,
		]);
	});

	// "9.30" stands for "9:30" (ticket 01 saw it). After a weekday it is the time of that day, and before
	// "Uhr" it is a time even after "bis", which otherwise lets a dotted pair without its closing dot count.
	it("keeps a time in the text and never reads it as a date", async () => {
		const page = ["Fr 8.1.2027", "• Mo 9.30 Call", "• Anruf bis 9.10 Uhr", "• Abholung bis 9.10"].join("\n");
		const deps = depsFor("root-due-c", [page, "Nur Text"]);

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await taskLines(deps)).toEqual([
			`- [ ] Mo 9.30 Call ${link(1)} 📅 2027-01-11`,
			`- [ ] Anruf bis 9.10 Uhr ${link(1)}`,
			`- [ ] Abholung bis 9.10 ${link(1)} 📅 2027-10-09`,
		]);
	});

	// The word tables of the Intelligence Engine, one line per kind of word in each language, on a page
	// dated Friday 8 January 2027. Expected days counted by hand on a calendar.
	it("reads the German and English date words of its tables", async () => {
		const table: [string, string | null][] = [
			["heute Holz holen", "2027-01-08"],
			["morgen Schalung", "2027-01-09"],
			["übermorgen Beton", "2027-01-10"],
			["today call Ben", "2027-01-08"],
			["tomorrow order wood", "2027-01-09"],
			["day after tomorrow pay", "2027-01-10"],
			["bis Freitag Angebot", "2027-01-15"],
			["by Friday quote", "2027-01-15"],
			["by Mon invoice", "2027-01-11"],
			["Termin Fr.", "2027-01-15"],
			["am So grillen", "2027-01-10"],
			["Wed 14:00 call", "2027-01-13"],
			["diese Woche Rechnung", "2027-01-08"],
			["this week invoice", "2027-01-08"],
			["nächste Woche Gerüst", "2027-01-15"],
			["next week review", "2027-01-15"],
			["Monatsende Abrechnung", "2027-01-31"],
			["end of month report", "2027-01-31"],
			["nächsten Monat Steuer", "2027-02-28"],
			["next month taxes", "2027-02-28"],
			["in 3 Tagen Beton", "2027-01-11"],
			["in two weeks review", "2027-01-22"],
			["in einem Monat Prüfung", "2027-02-08"],
			["irgendwann aufräumen", null],
			["someday tidy up", null],
			["Rechnung 16.1.2027", "2027-01-16"],
			["Rechnung 16.1.27", "2027-01-16"],
			["bis 20.1 Fundament", "2027-01-20"],
			["Abgabe Jan 16", "2027-01-16"],
			["Abgabe 16. Jänner", "2027-01-16"],
			["Report due January 16th", "2027-01-16"],
			["Audit 3 March 2027", "2027-03-03"],
			["Meeting 2027-02-03", "2027-02-03"],
			// A named weekday wins over the day words: "Morgen" after it is the morning, not tomorrow.
			["Freitag Morgen Zahnarzt", "2027-01-15"],
		];
		const page = ["Fr 8.1.2027", ...table.map(([words]) => `• ${words}`)].join("\n");
		const deps = depsFor("root-due-d", [page, "Nur Text"]);

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await taskLines(deps)).toEqual(table.map(([words, due]) => `- [ ] ${words} ${link(1)}${due === null ? "" : ` 📅 ${due}`}`));
	});

	// "do" and "so" are words of their own, and a dotted or slashed pair with nothing that makes it a date
	// is a version, a measure or a fraction: a short weekday needs a dot, a word such as "bis" before it,
	// or a time after it; a slash pair needs a year, or such a word or a weekday before it.
	it("reads no date into a short weekday that is a word of its own, nor into a number with a dot or a slash", async () => {
		const lines = ["Do the laundry", "So geht das", "Sat nav kaufen", "Version 1.2 testen", "2.5 m Holz", "1/2 Liter Milch", "Support 24/7"];
		const deps = depsFor("root-due-e", [["Fr 8.1.2027", ...lines.map((words) => `• ${words}`)].join("\n"), "Nur Text"]);

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await taskLines(deps)).toEqual(lines.map((words) => `- [ ] ${words} ${link(1)}`));
	});

	// The page is dated a Monday, so the weekday of this week and that of the next are both ahead.
	it("reads a weekday beside \"next week\" as that day of next week, before or after the words", async () => {
		const table: [string, string][] = [
			["Bericht nächste Woche Dienstag", "2026-12-29"],
			["Bericht Dienstag nächster Woche", "2026-12-29"],
			["report next week on Tuesday", "2026-12-29"],
			["Bericht nächste Woche Montag", "2026-12-28"],
			["Grillen nächste Woche Sonntag", "2027-01-03"],
			["Bericht Dienstag", "2026-12-22"],
			["Bericht nächste Woche", "2027-01-01"],
		];
		const deps = depsFor("root-due-g", [["21.12.2026", ...table.map(([words]) => `• ${words}`)].join("\n"), "Nur Text"]);

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await taskLines(deps)).toEqual(table.map(([words, due]) => `- [ ] ${words} ${link(1)} 📅 ${due}`));
	});

	// "so", "do", "sun", "sat" and "wed" are words of their own when written small, at the end of a
	// sentence or before a number too; the weekday is written with a capital, or after a word such as "bis".
	it("reads a small \"so.\" or \"sun.\" as a word and a capital one as the weekday", async () => {
		const words = ["Wir lassen es so.", "Buy cream for the sun.", "do 2 h of training"];
		const days: [string, string][] = [["Grillen So.", "2027-01-10"], ["Lunch Sun.", "2027-01-10"], ["Training Do 18 h", "2027-01-14"], ["grillen bis so", "2027-01-10"], ["Termin fr.", "2027-01-15"]];
		const deps = depsFor("root-due-h", [["Fr 8.1.2027", ...[...words, ...days.map(([line]) => line)].map((line) => `• ${line}`)].join("\n"), "Nur Text"]);

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await taskLines(deps)).toEqual([...words.map((line) => `- [ ] ${line} ${link(1)}`), ...days.map(([line, due]) => `- [ ] ${line} ${link(1)} 📅 ${due}`)]);
	});

	it("reads \"Morgen\" after \"jeden\" or \"am\" as the morning, not as tomorrow", async () => {
		const mornings = ["Jeden Morgen Vitamine nehmen", "Am Morgen lüften"];
		const deps = depsFor("root-due-i", [["Fr 8.1.2027", ...mornings.map((line) => `• ${line}`), "• Bis morgen Angebot"].join("\n"), "Nur Text"]);

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await taskLines(deps)).toEqual([...mornings.map((line) => `- [ ] ${line} ${link(1)}`), `- [ ] Bis morgen Angebot ${link(1)} 📅 2027-01-09`]);
	});

	it("reads \"til\" before a date and a weekday as it reads \"till\"", async () => {
		const table: [string, string][] = [["post it til 02/01.", "2027-01-02"], ["post it 'til 2.1", "2027-01-02"], ["report til Fri", "2027-01-01"], ["report till Fri", "2027-01-01"]];
		const deps = depsFor("root-due-j", [["28.12.2026", ...table.map(([words]) => `• ${words}`)].join("\n"), "Nur Text"]);

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await taskLines(deps)).toEqual(table.map(([words, due]) => `- [ ] ${words} ${link(1)} 📅 ${due}`));
	});

	// A number above 12 cannot be the month, so it decides the order; only when both could be does the
	// setting. The page is dated 27.12.2026, so 5 January and May 1 both lie ahead.
	it("reads a slash date by the date order when both numbers could be the month, and by the number above 12 otherwise", async () => {
		const page = ["27.12.2026", "• Holz bis 5/1", "• Lieferung 2/3/2027", "• Silvester am 31/12", "• Abgabe Fr 1/13"].join("\n");
		const dayFirst = { ...depsFor("root-due-f", [page, "Nur Text"]), actions: actionsWith(true, { dateOrder: "day-first" }) };
		const monthFirst = { ...depsFor("root-due-f2", [page, "Nur Text"]), actions: actionsWith(true, { dateOrder: "month-first" }) };

		await runSync(dayFirst, EMPTY_SYNC_INDEX);
		await runSync(monthFirst, EMPTY_SYNC_INDEX);

		const decided = [`- [ ] Silvester am 31/12 ${link(1)} 📅 2026-12-31`, `- [ ] Abgabe Fr 1/13 ${link(1)} 📅 2027-01-13`];
		expect(await taskLines(dayFirst)).toEqual([`- [ ] Holz bis 5/1 ${link(1)} 📅 2027-01-05`, `- [ ] Lieferung 2/3/2027 ${link(1)} 📅 2027-03-02`, ...decided]);
		expect(await taskLines(monthFirst)).toEqual([`- [ ] Holz bis 5/1 ${link(1)} 📅 2027-05-01`, `- [ ] Lieferung 2/3/2027 ${link(1)} 📅 2027-02-03`, ...decided]);
	});
});

describe("Ticking in Obsidian (Pro, Actions spec ticket 05)", () => {
	const NOTE = "Target/Notebook.md";
	const KEY = notebookSyncKey("doc-1", "sync");
	const PRO: Entitlement = { tier: "pro", since: "2026-12-01T00:00:00.000Z", stale: false };

	/** A two-page notebook: a later sync changes the document and only the pages it names. */
	function notebook(rootHash: string, hash: string, pages: Record<string, string>) {
		return fakeApi({
			rootHash,
			entries: [documentEntry({ hash, visibleName: "Notebook", tags: [{ name: "sync", timestamp: 0 }] })],
			contentById: { "doc-1": documentContent({ cPages: cPages(Object.keys(pages)) }) },
			pageHashesByDoc: { "doc-1": pages },
		});
	}

	// Every user's notes were written before this ticket. Had the edit check changed the hash of a note
	// without an Actions block, the update would read each of them as edited by hand and never touch it
	// again. The literal is the hash this build stored before the ticket, for the same note.
	it("stores the same block hash as before for a note without an Actions block", async () => {
		const deps = { ...baseDeps(notebook("root-tick-hash", "hash-1", { "page-a": "h-a", "page-b": "h-b" }), { sync: "Target" }), ocrBackend: scriptedPageBackend(["• Fundament ausmessen", "Nur Text"]), actions: actionsWith(actionsOn(false, PRO)) };

		const result = await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await deps.noteStore.read(NOTE)).not.toContain("<!-- tagged-sync:actions -->");
		expect(result.index.rows[KEY].blockHash).toBe("fc9fe47e");
	});

	const EMBED = "tagged-sync/attachments/doc-1.pdf";
	const LINK = `[[${EMBED}#page=1|Page 1]]`;
	const FIRST = { "page-a": "h-a", "page-b": "h-b" };
	/** The tablet after a line was added on the first page: only that page is read again. */
	const INKED = { "page-a": "h-a2", "page-b": "h-b" };

	/** Syncs the notebook once, with Actions on for a Pro vault, and returns what the next sync needs. */
	async function syncedOnce(rootHash: string, page1: string) {
		const deps = { ...baseDeps(notebook(rootHash, "hash-1", FIRST), { sync: "Target" }), ocrBackend: scriptedPageBackend([page1, "Nur Text"]), actions: actionsWith(actionsOn(true, PRO)) };
		const synced = await runSync(deps, EMPTY_SYNC_INDEX);
		return { deps, index: synced.index };
	}

	/** Edits the note the way Obsidian saves it: one exact piece of text swapped for another. */
	async function edit(store: NoteStore, from: string, to: string): Promise<void> {
		const note = (await store.read(NOTE))!;
		expect(note).toContain(from);
		await store.write(NOTE, note.replace(from, to));
	}

	/** Syncs again after ink was added on the first page, which the reader now returns as `page1`. */
	function inkedAgain(first: Awaited<ReturnType<typeof syncedOnce>>, rootHash: string, page1: string, actions = actionsOn(true, PRO)) {
		return runSync({ ...first.deps, api: notebook(rootHash, "hash-2", INKED), ocrBackend: scriptedPageBackend([page1]), actions: actionsWith(actions) }, first.index);
	}

	// The exact line the Tasks plugin leaves on ticking (Tasks 8.8.0, checked in ticket 05): `[ ]` turns
	// into `[x]` and ` ✅ <today>` goes at the very end of the line.
	it("does not count a tick with the Tasks done date as an edit of the note", async () => {
		const first = await syncedOnce("root-tick-a", "• Fundament ausmessen");
		await edit(first.deps.noteStore, `- [ ] Fundament ausmessen ${LINK}\n`, `- [x] Fundament ausmessen ${LINK} ✅ 2027-01-08\n`);

		const result = await inkedAgain(first, "root-tick-a2", "• Fundament ausmessen\n• Schalung bestellen");

		expect(result.editedNotesSkipped).toBe(0);
		expect(result.notesWritten).toBe(1);
		expect(await first.deps.noteStore.read(NOTE)).toContain(`- [ ] Schalung bestellen ${LINK}\n`);
	});

	it("keeps a tick made in Obsidian, with its done date, when the tablet adds a line", async () => {
		const first = await syncedOnce("root-keep-a", "• Fundament ausmessen");
		await edit(first.deps.noteStore, `- [ ] Fundament ausmessen ${LINK}\n`, `- [x] Fundament ausmessen ${LINK} ✅ 2027-01-08\n`);

		await inkedAgain(first, "root-keep-a2", "• Fundament ausmessen\n• Schalung bestellen");

		expect(await first.deps.noteStore.read(NOTE)).toContain(
			`## Actions\n- [x] Fundament ausmessen ${LINK} ✅ 2027-01-08\n- [ ] Schalung bestellen ${LINK}\n<!-- tagged-sync:actions-end -->`,
		);
	});

	it("gives the tick of the second of two equal lines to the second after a rewrite", async () => {
		const first = await syncedOnce("root-keep-b", "• Angebot einholen\n• Angebot einholen");
		await edit(
			first.deps.noteStore,
			`- [ ] Angebot einholen ${LINK}\n- [ ] Angebot einholen ${LINK}\n`,
			`- [ ] Angebot einholen ${LINK}\n- [x] Angebot einholen ${LINK} ✅ 2027-01-08\n`,
		);

		await inkedAgain(first, "root-keep-b2", "• Angebot einholen\n• Angebot einholen\n• Schalung bestellen");

		expect(await first.deps.noteStore.read(NOTE)).toContain(
			`## Actions\n- [ ] Angebot einholen ${LINK}\n- [x] Angebot einholen ${LINK} ✅ 2027-01-08\n- [ ] Schalung bestellen ${LINK}\n`,
		);
	});

	// A tick is never lost while Actions runs for the note: the line it was on may be gone from the new
	// reading, or read with another word, and the ticked line stays as it was, at its page.
	it("keeps a ticked task as done when its line is gone from the new reading", async () => {
		const first = await syncedOnce("root-keep-c", "• Fundament ausmessen");
		await edit(first.deps.noteStore, `- [ ] Fundament ausmessen ${LINK}\n`, `- [x] Fundament ausmessen ${LINK} ✅ 2027-01-08\n`);
		await inkedAgain(first, "root-keep-c2", "• Schalung bestellen");
		expect(await first.deps.noteStore.read(NOTE)).toContain(
			`## Actions\n- [ ] Schalung bestellen ${LINK}\n- [x] Fundament ausmessen ${LINK} ✅ 2027-01-08\n<!-- tagged-sync:actions-end -->`,
		);

		// Not even a page without a single item left drops it.
		const second = await syncedOnce("root-keep-d", "• Fundament ausmessen");
		await edit(second.deps.noteStore, `- [ ] Fundament ausmessen ${LINK}\n`, `- [x] Fundament ausmessen ${LINK} ✅ 2027-01-08\n`);
		await inkedAgain(second, "root-keep-d2", "Fundament erledigt, Notiz dazu");
		expect(await second.deps.noteStore.read(NOTE)).toContain(`## Actions\n- [x] Fundament ausmessen ${LINK} ✅ 2027-01-08\n<!-- tagged-sync:actions-end -->`);
	});

	// The ticket's second exact Tasks line: on an event, the done date goes after the tag.
	it("keeps the tick of an event, its done date after the tag", async () => {
		// "Di" gets the Tuesday after the day the page was first seen (ticket 07): 6 January 2026 from `NOW`.
		// Tasks puts its done date after the due date, at the very end of the line.
		const first = await syncedOnce("root-keep-f", "○ Lieferung Holz Di 14:00");
		await edit(first.deps.noteStore, `- [ ] Lieferung Holz Di 14:00 ${LINK} #event 📅 2026-01-06\n`, `- [x] Lieferung Holz Di 14:00 ${LINK} #event 📅 2026-01-06 ✅ 2026-12-27\n`);

		const result = await inkedAgain(first, "root-keep-f2", "○ Lieferung Holz Di 14:00\n• Schalung bestellen");

		expect(result.editedNotesSkipped).toBe(0);
		expect(await first.deps.noteStore.read(NOTE)).toContain(`## Actions\n- [x] Lieferung Holz Di 14:00 ${LINK} #event 📅 2026-01-06 ✅ 2026-12-27\n- [ ] Schalung bestellen ${LINK}\n`);
	});

	// Only Tasks' status menu writes a cancelled line; its default toggle goes between ` ` and `x`. The edit
	// check treats the cancelled date like the done date, but the status means nothing of its own: the
	// rewritten line takes what the tablet says.
	it("does not freeze a cancelled task, and gives it back what the tablet says", async () => {
		const first = await syncedOnce("root-keep-g", "• Fundament ausmessen");
		await edit(first.deps.noteStore, `- [ ] Fundament ausmessen ${LINK}\n`, `- [-] Fundament ausmessen ${LINK} ❌ 2027-01-08\n`);

		const result = await inkedAgain(first, "root-keep-g2", "• Fundament ausmessen\n• Schalung bestellen");

		expect(result.editedNotesSkipped).toBe(0);
		expect(await first.deps.noteStore.read(NOTE)).toContain(`## Actions\n- [ ] Fundament ausmessen ${LINK}\n- [ ] Schalung bestellen ${LINK}\n`);
	});

	// The same words on another page are another task: a tick stays on its page.
	it("carries a tick only to the same words on the same page", async () => {
		const deps = { ...baseDeps(notebook("root-keep-h", "hash-1", FIRST), { sync: "Target" }), ocrBackend: scriptedPageBackend(["• Angebot einholen", "• Angebot einholen"]), actions: actionsWith(actionsOn(true, PRO)) };
		const first = { deps, index: (await runSync(deps, EMPTY_SYNC_INDEX)).index };
		await edit(deps.noteStore, `- [ ] Angebot einholen ${LINK}\n`, `- [x] Angebot einholen ${LINK} ✅ 2027-01-08\n`);

		await inkedAgain(first, "root-keep-h2", "• Schalung bestellen");

		const page2 = `[[${EMBED}#page=2|Page 2]]`;
		expect(await deps.noteStore.read(NOTE)).toContain(
			`## Actions\n- [ ] Schalung bestellen ${LINK}\n- [x] Angebot einholen ${LINK} ✅ 2027-01-08\n- [ ] Angebot einholen ${page2}\n<!-- tagged-sync:actions-end -->`,
		);
	});

	// A tick belongs to its page, not to the page's place in the notebook: a page inserted before it on the
	// tablet makes it page 3, and the tick goes along. The unchanged pages are not read again.
	it("keeps a tick on its page when a page is inserted before it on the tablet", async () => {
		const deps = { ...baseDeps(notebook("root-move-a", "hash-1", FIRST), { sync: "Target" }), ocrBackend: scriptedPageBackend(["• Fundament ausmessen", "• Angebot einholen"]), actions: actionsWith(actionsOn(true, PRO)) };
		const synced = await runSync(deps, EMPTY_SYNC_INDEX);
		const page = (n: number) => `[[${EMBED}#page=${n}|Page ${n}]]`;
		await edit(deps.noteStore, `- [ ] Angebot einholen ${page(2)}\n`, `- [x] Angebot einholen ${page(2)} ✅ 2027-01-08\n`);

		const inserted = { ...deps, api: notebook("root-move-a2", "hash-2", { "page-a": "h-a", "page-new": "h-new", "page-b": "h-b" }), ocrBackend: scriptedPageBackend(["• Holz bestellen"]) };
		await runSync(inserted, synced.index);

		expect(await deps.noteStore.read(NOTE)).toContain(
			`## Actions\n- [ ] Fundament ausmessen ${page(1)}\n- [ ] Holz bestellen ${page(2)}\n- [x] Angebot einholen ${page(3)} ✅ 2027-01-08\n<!-- tagged-sync:actions-end -->`,
		);
	});

	// A ticked line that matches nothing in the new reading stays done; when its page moved, it moves too,
	// and its link points at the page's new place.
	it("moves a kept ticked line to where its page is now", async () => {
		const deps = { ...baseDeps(notebook("root-move-d", "hash-1", FIRST), { sync: "Target" }), ocrBackend: scriptedPageBackend(["• Fundament ausmessen", "• Angebot einholen"]), actions: actionsWith(actionsOn(true, PRO)) };
		const synced = await runSync(deps, EMPTY_SYNC_INDEX);
		const page = (n: number) => `[[${EMBED}#page=${n}|Page ${n}]]`;
		await edit(deps.noteStore, `- [ ] Angebot einholen ${page(2)}\n`, `- [x] Angebot einholen ${page(2)} ✅ 2027-01-08\n`);

		const inserted = { ...deps, api: notebook("root-move-d2", "hash-2", { "page-a": "h-a", "page-new": "h-new", "page-b": "h-b2" }), ocrBackend: scriptedPageBackend(["• Holz bestellen", "Angebot erledigt"]) };
		await runSync(inserted, synced.index);

		expect(await deps.noteStore.read(NOTE)).toContain(
			`## Actions\n- [ ] Fundament ausmessen ${page(1)}\n- [ ] Holz bestellen ${page(2)}\n- [x] Angebot einholen ${page(3)} ✅ 2027-01-08\n<!-- tagged-sync:actions-end -->`,
		);
	});

	// A page deleted on the tablet takes its ticks with it from every match: the same words on the page now
	// in its place are another task. The ticked line stays, like any tick that matches nothing, but without
	// its link, whose number is the new page's.
	it("gives the tick of a page deleted on the tablet to no task of the page now in its place", async () => {
		const deps = { ...baseDeps(notebook("root-move-b", "hash-1", FIRST), { sync: "Target" }), ocrBackend: scriptedPageBackend(["Nur Text", "• Angebot einholen"]), actions: actionsWith(actionsOn(true, PRO)) };
		const synced = await runSync(deps, EMPTY_SYNC_INDEX);
		const page2 = `[[${EMBED}#page=2|Page 2]]`;
		await edit(deps.noteStore, `- [ ] Angebot einholen ${page2}\n`, `- [x] Angebot einholen ${page2} ✅ 2027-01-08\n`);

		const replaced = { ...deps, api: notebook("root-move-b2", "hash-2", { "page-a": "h-a", "page-c": "h-c" }), ocrBackend: scriptedPageBackend(["• Angebot einholen"]) };
		await runSync(replaced, synced.index);

		expect(await deps.noteStore.read(NOTE)).toContain(`## Actions\n- [ ] Angebot einholen ${page2}\n- [x] Angebot einholen ✅ 2027-01-08\n<!-- tagged-sync:actions-end -->`);
	});

	// The store names only the pages read in the last write. A page that could not be read then is missing
	// from it, though it is still there: its kept ticked line goes by the page's place, and finds its task
	// again once the page is read.
	it("keeps a tick on a page that could not be read in the sync before", async () => {
		const deps = { ...baseDeps(notebook("root-move-e", "hash-1", FIRST), { sync: "Target" }), ocrBackend: scriptedPageBackend(["• Fundament ausmessen", "• Angebot einholen"]), actions: actionsWith(actionsOn(true, PRO)) };
		const synced = await runSync(deps, EMPTY_SYNC_INDEX);
		const page = (n: number) => `[[${EMBED}#page=${n}|Page ${n}]]`;
		await edit(deps.noteStore, `- [ ] Angebot einholen ${page(2)}\n`, `- [x] Angebot einholen ${page(2)} ✅ 2027-01-08\n`);

		const unread = { ...deps, api: notebook("root-move-e2", "hash-2", { "page-a": "h-a", "page-b": "h-b2" }), ocrBackend: scriptedPageBackend([null]) };
		const missed = await runSync(unread, synced.index);
		expect(missed.index.rows[KEY].transcribedPages?.map((stored) => stored.id)).toEqual(["page-a"]);

		const read = { ...deps, api: notebook("root-move-e3", "hash-3", { "page-a": "h-a", "page-b": "h-b3" }), ocrBackend: scriptedPageBackend(["• Angebot einholen"]) };
		await runSync(read, missed.index);

		expect(await deps.noteStore.read(NOTE)).toContain(`## Actions\n- [ ] Fundament ausmessen ${page(1)}\n- [x] Angebot einholen ${page(2)} ✅ 2027-01-08\n<!-- tagged-sync:actions-end -->`);
	});

	// A one-page notebook stores no page transcripts, so nothing names the page behind a link: a tick goes
	// by the page's place, which is all such a note has.
	it("keeps a tick in a one-page notebook, whose row names no page", async () => {
		const one = { "page-a": "h-a" };
		const deps = { ...baseDeps(notebook("root-move-c", "hash-1", one), { sync: "Target" }), ocrBackend: scriptedPageBackend(["• Fundament ausmessen"]), actions: actionsWith(actionsOn(true, PRO)) };
		const synced = await runSync(deps, EMPTY_SYNC_INDEX);
		expect(synced.index.rows[KEY].transcribedPages).toBeUndefined();
		await edit(deps.noteStore, `- [ ] Fundament ausmessen ${LINK}\n`, `- [x] Fundament ausmessen ${LINK} ✅ 2027-01-08\n`);

		const inked = { ...deps, api: notebook("root-move-c2", "hash-2", { "page-a": "h-a2" }), ocrBackend: scriptedPageBackend(["• Fundament ausmessen\n• Schalung bestellen"]) };
		await runSync(inked, synced.index);

		expect(await deps.noteStore.read(NOTE)).toContain(`## Actions\n- [x] Fundament ausmessen ${LINK} ✅ 2027-01-08\n- [ ] Schalung bestellen ${LINK}\n<!-- tagged-sync:actions-end -->`);
	});

	// A new reading may space the same words differently; runs of spaces count as one.
	it("carries a tick to the same words read with other spacing", async () => {
		const first = await syncedOnce("root-keep-i", "• Fundament  ausmessen");
		await edit(first.deps.noteStore, `- [ ] Fundament  ausmessen ${LINK}\n`, `- [x] Fundament  ausmessen ${LINK} ✅ 2027-01-08\n`);

		await inkedAgain(first, "root-keep-i2", "• Fundament ausmessen\n• Schalung bestellen");

		expect(await first.deps.noteStore.read(NOTE)).toContain(`## Actions\n- [x] Fundament ausmessen ${LINK} ✅ 2027-01-08\n- [ ] Schalung bestellen ${LINK}\n`);
	});

	it("ticks a task marked done on the tablet though the previous block had it open", async () => {
		const first = await syncedOnce("root-keep-e", "• Fundament ausmessen");

		await inkedAgain(first, "root-keep-e2", "X Fundament ausmessen");

		expect(await first.deps.noteStore.read(NOTE)).toContain(`## Actions\n- [x] Fundament ausmessen ${LINK}\n<!-- tagged-sync:actions-end -->`);
	});

	/** Syncs once more with the first page changed again, read as `page1`. */
	function inkedThird(first: Awaited<ReturnType<typeof syncedOnce>>, index: SyncIndex, rootHash: string, page1: string) {
		return runSync({ ...first.deps, api: notebook(rootHash, `hash-${rootHash}`, { "page-a": `h-${rootHash}`, "page-b": "h-b" }), ocrBackend: scriptedPageBackend([page1]), actions: actionsWith(actionsOn(true, PRO)) }, index);
	}

	const tick = (text: string) => [`- [ ] ${text} ${LINK}\n`, `- [x] ${text} ${LINK} ✅ 2027-01-08\n`] as const;

	// A re-reading after new ink may read an unchanged line with a letter or two off. The tick goes along
	// when nothing else on the page is that close: the line shows the new words and keeps its done date.
	it("carries a tick to its line read again with a letter off", async () => {
		const first = await syncedOnce("root-near-a", "• Fundament ausmessen");
		await edit(first.deps.noteStore, ...tick("Fundament ausmessen"));

		await inkedAgain(first, "root-near-a2", "• Fundament ausmesen\n• Schalung bestellen");

		expect(await first.deps.noteStore.read(NOTE)).toContain(`## Actions\n- [x] Fundament ausmesen ${LINK} ✅ 2027-01-08\n- [ ] Schalung bestellen ${LINK}\n<!-- tagged-sync:actions-end -->`);
	});

	// Each case below must keep the tick where it was, the new line open: a wrong match hides an open task.
	it("does not carry a tick when two new lines are close to it", async () => {
		const first = await syncedOnce("root-near-b", "• Mama anrufen bitte");
		await edit(first.deps.noteStore, ...tick("Mama anrufen bitte"));

		await inkedAgain(first, "root-near-b2", "• Mami anrufen bitte\n• Mamu anrufen bitte");

		expect(await first.deps.noteStore.read(NOTE)).toContain(
			`## Actions\n- [ ] Mami anrufen bitte ${LINK}\n- [ ] Mamu anrufen bitte ${LINK}\n- [x] Mama anrufen bitte ${LINK} ✅ 2027-01-08\n`,
		);
	});

	it("does not carry a tick to a line with other digits", async () => {
		const first = await syncedOnce("root-near-c", "• Bestellung 12 abholen");
		await edit(first.deps.noteStore, ...tick("Bestellung 12 abholen"));

		await inkedAgain(first, "root-near-c2", "• Bestellung 13 abholen");

		expect(await first.deps.noteStore.read(NOTE)).toContain(`## Actions\n- [ ] Bestellung 13 abholen ${LINK}\n- [x] Bestellung 12 abholen ${LINK} ✅ 2027-01-08\n`);
	});

	it("does not carry a tick to a line due on another day", async () => {
		const first = await syncedOnce("root-near-d", "• Bericht schreiben bis Mo");
		const note = (await first.deps.noteStore.read(NOTE))!;
		const line = note.split("\n").find((l) => l.startsWith("- [ ] Bericht schreiben bis Mo "))!;
		expect(line).toContain("📅");
		await edit(first.deps.noteStore, line, `${line.replace("- [ ]", "- [x]")} ✅ 2027-01-08`);

		await inkedAgain(first, "root-near-d2", "• Bericht schreiben bis Mi");

		const after = (await first.deps.noteStore.read(NOTE))!;
		expect(after).toMatch(/- \[ \] Bericht schreiben bis Mi .*📅/u);
		expect(after).toMatch(/- \[x\] Bericht schreiben bis Mo .* ✅ 2027-01-08/u);
	});

	it("does not carry a tick when an open line of the page is just as close", async () => {
		const first = await syncedOnce("root-near-e", "• Anruf bei Ben machen\n• Anruf bei Jen machen");
		await edit(first.deps.noteStore, ...tick("Anruf bei Ben machen"));

		await inkedAgain(first, "root-near-e2", "• Anruf bei Jem machen");

		expect(await first.deps.noteStore.read(NOTE)).toContain(`## Actions\n- [ ] Anruf bei Jem machen ${LINK}\n- [x] Anruf bei Ben machen ${LINK} ✅ 2027-01-08\n`);
	});

	// A ticked line kept after its words left the page is history, not a task waiting: the same words
	// written there later are a new task, open.
	it("gives the tick of a line gone from the page to no task written there later", async () => {
		const first = await syncedOnce("root-stale-a", "• Fundament ausmessen");
		await edit(first.deps.noteStore, ...tick("Fundament ausmessen"));
		const gone = await inkedAgain(first, "root-stale-a2", "• Schalung bestellen");

		await inkedThird(first, gone.index, "root-stale-a3", "• Schalung bestellen\n• Fundament ausmessen");

		expect(await first.deps.noteStore.read(NOTE)).toContain(
			`## Actions\n- [ ] Schalung bestellen ${LINK}\n- [ ] Fundament ausmessen ${LINK}\n- [x] Fundament ausmessen ${LINK} ✅ 2027-01-08\n`,
		);
	});

	// A ticked line left behind goes once a line close to it on its page is done too: nothing open hides.
	it("drops a left-behind ticked line once a close line of its page is done", async () => {
		const first = await syncedOnce("root-clean-a", "• Mama anrufen bitte");
		await edit(first.deps.noteStore, ...tick("Mama anrufen bitte"));
		const twice = await inkedAgain(first, "root-clean-a2", "• Mami anrufen bitte\n• Mamu anrufen bitte");

		await inkedThird(first, twice.index, "root-clean-a3", "X Mami anrufen bitte\n• Mamu anrufen bitte");

		expect(await first.deps.noteStore.read(NOTE)).toContain(`## Actions\n- [x] Mami anrufen bitte ${LINK}\n- [ ] Mamu anrufen bitte ${LINK}\n<!-- tagged-sync:actions-end -->`);
	});

	// A line crossed on the tablet is done whichever task it was, so the old line may be further off than for
	// a tick that turns a line done, and a digit inside a word counts as a letter read off.
	it("keeps one line for a done task read with other words and digits each time", async () => {
		const first = await syncedOnce("root-twin-a", "• pack boxes for ROOMIC");
		await edit(first.deps.noteStore, ...tick("pack boxes for ROOMIC"));
		const second = await inkedAgain(first, "root-twin-a2", "X pack boxes on ROOM10");
		expect(await first.deps.noteStore.read(NOTE)).toContain(`## Actions\n- [x] pack boxes on ROOM10 ${LINK} ✅ 2027-01-08\n<!-- tagged-sync:actions-end -->`);

		await inkedThird(first, second.index, "root-twin-a3", "X pack boxes en ROOM1C\n• order paint");

		expect(await first.deps.noteStore.read(NOTE)).toContain(`## Actions\n- [x] pack boxes en ROOM1C ${LINK} ✅ 2027-01-08\n- [ ] order paint ${LINK}\n<!-- tagged-sync:actions-end -->`);
	});

	it("replaces the closest of two done tasks with the one read anew", async () => {
		const first = await syncedOnce("root-twin-f", "• pack boxes for ROOMIC\n• pack bags for ROOMIC");
		await edit(first.deps.noteStore, ...tick("pack boxes for ROOMIC"));
		await edit(first.deps.noteStore, ...tick("pack bags for ROOMIC"));

		await inkedAgain(first, "root-twin-f2", "X pack bags on ROOM10");

		expect(await first.deps.noteStore.read(NOTE)).toContain(`## Actions\n- [x] pack bags on ROOM10 ${LINK} ✅ 2027-01-08\n- [x] pack boxes for ROOMIC ${LINK} ✅ 2027-01-08\n`);
	});

	it("keeps both done tasks when the number between them is another", async () => {
		const first = await syncedOnce("root-twin-b", "X call Ann 14:00");

		await inkedAgain(first, "root-twin-b2", "X call Ann 15:00");

		expect(await first.deps.noteStore.read(NOTE)).toContain(`## Actions\n- [x] call Ann 15:00 ${LINK}\n- [x] call Ann 14:00 ${LINK}\n<!-- tagged-sync:actions-end -->`);
	});

	it("leaves a line open that is open on the tablet and read with other digits", async () => {
		const first = await syncedOnce("root-twin-c", "• pack boxes for ROOMIC");
		await edit(first.deps.noteStore, ...tick("pack boxes for ROOMIC"));

		await inkedAgain(first, "root-twin-c2", "• pack boxes for ROOM1C");

		expect(await first.deps.noteStore.read(NOTE)).toContain(`## Actions\n- [ ] pack boxes for ROOM1C ${LINK}\n- [x] pack boxes for ROOMIC ${LINK} ✅ 2027-01-08\n`);
	});

	// A reading can skip a line once. Its tick, set in Obsidian only, must still be there when it comes back.
	it("keeps the tick of a skipped line beside a done line like it", async () => {
		const first = await syncedOnce("root-twin-d", "• call Anna back\n• order paint\nX call Ben back");
		await edit(first.deps.noteStore, ...tick("call Anna back"));

		await inkedAgain(first, "root-twin-d2", "• order paint\nX call Ben back\nX call Jan back");

		expect(await first.deps.noteStore.read(NOTE)).toContain(
			`## Actions\n- [ ] order paint ${LINK}\n- [x] call Ben back ${LINK}\n- [x] call Jan back ${LINK}\n- [x] call Anna back ${LINK} ✅ 2027-01-08\n<!-- tagged-sync:actions-end -->`,
		);
	});

	it("drops a left-behind ticked line once its line, read with other digits, is done", async () => {
		const first = await syncedOnce("root-twin-e", "• pack boxes for ROOMIC");
		await edit(first.deps.noteStore, ...tick("pack boxes for ROOMIC"));
		const twice = await inkedAgain(first, "root-twin-e2", "• pack boxes for ROOM1C");

		await inkedThird(first, twice.index, "root-twin-e3", "X pack boxes for ROOM1C");

		expect(await first.deps.noteStore.read(NOTE)).toContain(`## Actions\n- [x] pack boxes for ROOM1C ${LINK}\n<!-- tagged-sync:actions-end -->`);
	});

	// Deleting a task line in the block says "this one is done for me": no edit, and it does not come
	// back while its page shows the same words, or words a letter off.
	it("does not count a deleted task line as an edit, and does not bring it back", async () => {
		const first = await syncedOnce("root-del-a", "• Fundament ausmessen\n• Schalung bestellen");
		await edit(first.deps.noteStore, `- [ ] Fundament ausmessen ${LINK}\n`, "");

		const second = await inkedAgain(first, "root-del-a2", "• Fundament ausmessen\n• Schalung bestellen\n• Holz kaufen");
		expect(second.editedNotesSkipped).toBe(0);
		expect(await first.deps.noteStore.read(NOTE)).toContain(`## Actions\n- [ ] Schalung bestellen ${LINK}\n- [ ] Holz kaufen ${LINK}\n<!-- tagged-sync:actions-end -->`);

		const third = await inkedThird(first, second.index, "root-del-a3", "• Fundament ausmesen\n• Schalung bestellen\n• Holz kaufen");
		expect(third.editedNotesSkipped).toBe(0);
		expect(await first.deps.noteStore.read(NOTE)).not.toContain("- [ ] Fundament");
	});

	// A deleted task is remembered by its page: through syncs that do not read that page again, and
	// forgotten with the page once it is deleted on the tablet.
	it("remembers a deleted task while its page is not read, and forgets it with its page", async () => {
		const page2 = `[[${EMBED}#page=2|Page 2]]`;
		const deps = { ...baseDeps(notebook("root-del-c", "hash-1", FIRST), { sync: "Target" }), ocrBackend: scriptedPageBackend(["• Fundament ausmessen", "• Angebot einholen"]), actions: actionsWith(actionsOn(true, PRO)) };
		const synced = await runSync(deps, EMPTY_SYNC_INDEX);
		await edit(deps.noteStore, `- [ ] Angebot einholen ${page2}\n`, "");

		const inked = await runSync({ ...deps, api: notebook("root-del-c2", "hash-2", INKED), ocrBackend: scriptedPageBackend(["• Fundament ausmessen\n• Holz kaufen"]) }, synced.index);
		expect(inked.index.rows[KEY].deletedTasks).toEqual([{ page: 2, text: "Angebot einholen" }]);

		const reread = await runSync({ ...deps, api: notebook("root-del-c3", "hash-3", { "page-a": "h-a2", "page-b": "h-b2" }), ocrBackend: scriptedPageBackend(["• Angebot einholen"]) }, inked.index);
		expect(reread.editedNotesSkipped).toBe(0);
		expect(await deps.noteStore.read(NOTE)).not.toContain(`- [ ] Angebot einholen`);

		const removed = await runSync({ ...deps, api: notebook("root-del-c4", "hash-4", { "page-a": "h-a3" }), ocrBackend: scriptedPageBackend(["• Fundament ausmessen"]) }, reread.index);
		expect(removed.index.rows[KEY].deletedTasks).toBeUndefined();
	});

	it("forgets a deleted task once its page is read without it", async () => {
		const first = await syncedOnce("root-del-e", "• Fundament ausmessen\n• Schalung bestellen");
		await edit(first.deps.noteStore, `- [ ] Fundament ausmessen ${LINK}\n`, "");

		const result = await inkedAgain(first, "root-del-e2", "• Schalung bestellen");

		expect(result.index.rows[KEY].deletedTasks).toBeUndefined();
	});

	it("forgets a task deleted from a page that is deleted on the tablet in the same sync", async () => {
		const page2 = `[[${EMBED}#page=2|Page 2]]`;
		const deps = { ...baseDeps(notebook("root-del-d", "hash-1", FIRST), { sync: "Target" }), ocrBackend: scriptedPageBackend(["• Fundament ausmessen", "• Angebot einholen"]), actions: actionsWith(actionsOn(true, PRO)) };
		const synced = await runSync(deps, EMPTY_SYNC_INDEX);
		await edit(deps.noteStore, `- [ ] Angebot einholen ${page2}\n`, "");

		const result = await runSync({ ...deps, api: notebook("root-del-d2", "hash-2", { "page-a": "h-a2" }), ocrBackend: scriptedPageBackend(["• Fundament ausmessen"]) }, synced.index);

		expect(result.editedNotesSkipped).toBe(0);
		expect(result.index.rows[KEY].deletedTasks).toBeUndefined();
	});

	// What Another Simple Todoist Sync 0.8.8 wrote on 2026-12-29: the id right behind the tag it looks for.
	const TID = "%%[tid:: [6jH2P2mPV6QPhrPP](https://app.todoist.com/app/task/6jH2P2mPV6QPhrPP)]%%";
	/** The task lines and what stands beneath them, as the note has them now. */
	const block = async (store: NoteStore) => /## Actions\n([\s\S]*?)\n<!-- tagged-sync:actions-end -->/.exec((await store.read(NOTE))!)?.[1].split("\n") ?? [];

	it("keeps the id a task app puts on a line, on the same task, when the tablet adds a line", async () => {
		const first = await syncedOnce("root-app-a", "• Fundament ausmessen\n• Schalung bestellen bis 9.1.");
		await edit(first.deps.noteStore, `Schalung bestellen bis 9.1. ${LINK} 📅`, `Schalung bestellen bis 9.1. ${LINK} #todoist ${TID} 📅`);

		const second = await inkedAgain(first, "root-app-a2", "• Holz kaufen\n• Fundament ausmessen\n• Schalung bestelen bis 9.1.");
		expect(second.editedNotesSkipped).toBe(0);
		const kept = [`- [ ] Holz kaufen ${LINK}`, `- [ ] Fundament ausmessen ${LINK}`, `- [ ] Schalung bestelen bis 9.1. ${LINK} #todoist ${TID} 📅 2026-01-09`];
		expect(await block(first.deps.noteStore)).toEqual(kept);

		// And again from the note that has it: the id is on the line once.
		const third = await inkedThird(first, second.index, "root-app-a3", "• Holz kaufen\n• Fundament ausmessen\n• Schalung bestellen bis 9.1.");
		expect(third.editedNotesSkipped).toBe(0);
		expect(await block(first.deps.noteStore)).toEqual([...kept.slice(0, 2), kept[2].replace("bestelen", "bestellen")]);
	});

	it("keeps whatever else is put behind a task: an id in any form, a tag, a link, a field of Tasks, words", async () => {
		const additions = [
			" 🆔 abc123",
			" <!-- todoist-id:6jH2 -->",
			" %%[todoist_id:: 6789]%% [link](https://app.todoist.com/app/task/6789)",
			" ^task-1",
			" #home [[Projects/House]]",
			" ⏫ 🛫 2027-01-05",
			" (ask Ben first)",
		];
		for (const added of additions) {
			const first = await syncedOnce("root-app-b", "• Fundament ausmessen");
			await edit(first.deps.noteStore, `- [ ] Fundament ausmessen ${LINK}\n`, `- [ ] Fundament ausmessen ${LINK}${added}\n`);

			const result = await inkedAgain(first, "root-app-b2", "• Fundament ausmessen\n• Schalung bestellen");

			expect(result.editedNotesSkipped, added).toBe(0);
			expect(await block(first.deps.noteStore)).toEqual([`- [ ] Fundament ausmessen ${LINK}${added}`, `- [ ] Schalung bestellen ${LINK}`]);
		}
	});

	it("does not count a trailing space as an edit", async () => {
		const first = await syncedOnce("root-app-c", "• Fundament ausmessen");
		await edit(first.deps.noteStore, `- [ ] Fundament ausmessen ${LINK}\n`, `- [ ] Fundament ausmessen ${LINK} \n`);

		expect((await inkedAgain(first, "root-app-c2", "• Fundament ausmessen\n• Holz kaufen")).editedNotesSkipped).toBe(0);
		expect(await block(first.deps.noteStore)).toEqual([`- [ ] Fundament ausmessen ${LINK}`, `- [ ] Holz kaufen ${LINK}`]);
	});

	// Decided by the user on 2026-12-29: a date moved in Obsidian or a task app stays until the page names another.
	it("keeps a moved due date until the page names another day", async () => {
		const first = await syncedOnce("root-app-d", "• Bericht bis 9.1.");
		await edit(first.deps.noteStore, "📅 2026-01-09", "📅 2026-01-12");

		const second = await inkedAgain(first, "root-app-d2", "• Bericht bis 9.1.\n• Holz kaufen");
		expect(second.editedNotesSkipped).toBe(0);
		expect(await block(first.deps.noteStore)).toEqual([`- [ ] Bericht bis 9.1. ${LINK} 📅 2026-01-12`, `- [ ] Holz kaufen ${LINK}`]);

		// Not only for the one sync that saw it move.
		const third = await inkedThird(first, second.index, "root-app-d3", "• Bericht bis 9.1.\n• Holz kaufen\n• Kies");
		expect((await block(first.deps.noteStore))[0]).toBe(`- [ ] Bericht bis 9.1. ${LINK} 📅 2026-01-12`);

		await inkedThird(first, third.index, "root-app-d4", "• Bericht bis 15.1.\n• Holz kaufen\n• Kies");
		expect((await block(first.deps.noteStore))[0]).toBe(`- [ ] Bericht bis 15.1. ${LINK} 📅 2026-01-15`);
	});

	it("keeps a due date taken off a task, and one put on a task without any", async () => {
		const first = await syncedOnce("root-app-e", "• Bericht bis 9.1.\n• Holz kaufen");
		await edit(first.deps.noteStore, " 📅 2026-01-09", "");
		// The form the Todoist plugin puts a new date in, before its tag, where Tasks would not find it.
		await edit(first.deps.noteStore, `Holz kaufen ${LINK}`, `Holz kaufen ${LINK}  🗓️2026-01-07 #todoist ${TID}`);

		const result = await inkedAgain(first, "root-app-e2", "• Bericht bis 9.1.\n• Holz kaufen\n• Kies");

		expect(result.editedNotesSkipped).toBe(0);
		expect(await block(first.deps.noteStore)).toEqual([`- [ ] Bericht bis 9.1. ${LINK}`, `- [ ] Holz kaufen ${LINK} #todoist ${TID} 📅 2026-01-07`, `- [ ] Kies ${LINK}`]);
	});

	// Decided by the user on 2026-12-29: their words stay until they change the line on the tablet.
	it("keeps reworded tasks until their line changes on the page", async () => {
		const first = await syncedOnce("root-app-f", "• promot feature\n• Ben anrufen");
		await edit(first.deps.noteStore, "- [ ] promot feature", "- [ ] promote the feature");
		await edit(first.deps.noteStore, `- [ ] Ben anrufen ${LINK}`, `- [ ] Mit Ben über das Dach reden ${LINK} #todoist ${TID}`);

		const second = await inkedAgain(first, "root-app-f2", "• promot feature\n• Ben anrufen\n• Kies");
		expect(second.editedNotesSkipped).toBe(0);
		const own = [`- [ ] promote the feature ${LINK}`, `- [ ] Mit Ben über das Dach reden ${LINK} #todoist ${TID}`];
		expect(await block(first.deps.noteStore)).toEqual([...own, `- [ ] Kies ${LINK}`]);

		// Read a letter off, the line has not changed.
		const third = await inkedThird(first, second.index, "root-app-f3", "• promot featur\n• Ben anrufen\n• Kies");
		expect((await block(first.deps.noteStore)).slice(0, 2)).toEqual(own);

		// Written on, it has: the page's words again, and still the same task in the task app.
		await inkedThird(first, third.index, "root-app-f4", "• promot featur\n• Ben anrufen bis 9.1.\n• Kies");
		expect((await block(first.deps.noteStore)).slice(0, 2)).toEqual([own[0], `- [ ] Ben anrufen bis 9.1. ${LINK} #todoist ${TID} 📅 2026-01-09`]);
	});

	// In Todoist the page link is part of the title, so a new title may come back without it.
	it("puts the page link back on a task renamed without it", async () => {
		const first = await syncedOnce("root-app-g", "• Ben anrufen bis 9.1.\n• Holz kaufen");
		await edit(first.deps.noteStore, `- [ ] Ben anrufen bis 9.1. ${LINK} 📅`, `- [ ] Ben fragen #todoist ${TID} 📅`);

		const result = await inkedAgain(first, "root-app-g2", "• Ben anrufen bis 9.1.\n• Holz kaufen\n• Kies");

		expect(result.editedNotesSkipped).toBe(0);
		expect(await block(first.deps.noteStore)).toEqual([`- [ ] Ben fragen ${LINK} #todoist ${TID} 📅 2026-01-09`, `- [ ] Holz kaufen ${LINK}`, `- [ ] Kies ${LINK}`]);
	});

	// Todoist's comments, and anything else indented under a task, are the user's.
	it("keeps the lines beneath a task with it, and a task that has some although it left the page", async () => {
		const first = await syncedOnce("root-app-h", "• Fundament ausmessen\n• Holz kaufen\n• Kies");
		const comment = "\t- Tue Dec 29 2026 17:45:48 a comment from the phone";
		await edit(first.deps.noteStore, `- [ ] Fundament ausmessen ${LINK}\n`, `- [ ] Fundament ausmessen ${LINK}\n${comment}\n`);
		await edit(first.deps.noteStore, `- [ ] Kies ${LINK}\n`, `- [ ] Kies ${LINK}\n    - [ ] zwei Säcke\n`);

		const second = await inkedAgain(first, "root-app-h2", "• Zaun\n• Fundament ausmessen\n• Holz kaufen\n• Kies");
		expect(second.editedNotesSkipped).toBe(0);
		const rows = [`- [ ] Zaun ${LINK}`, `- [ ] Fundament ausmessen ${LINK}`, comment, `- [ ] Holz kaufen ${LINK}`, `- [ ] Kies ${LINK}`, "    - [ ] zwei Säcke"];
		expect(await block(first.deps.noteStore)).toEqual(rows);

		await inkedThird(first, second.index, "root-app-h3", "• Zaun");
		expect(await block(first.deps.noteStore)).toEqual([rows[0], rows[1], rows[2], rows[4], rows[5]]);
	});

	it("carries a tick made in a task app, with what the app put on the line", async () => {
		const first = await syncedOnce("root-app-i", "• Fundament ausmessen\n• Holz kaufen");
		await edit(first.deps.noteStore, `- [ ] Fundament ausmessen ${LINK}\n`, `- [x] Fundament ausmessen ${LINK} #todoist ${TID}\n`);
		// Tasks puts its done date before a block id, which has to stay last.
		await edit(first.deps.noteStore, `- [ ] Holz kaufen ${LINK}\n`, `- [x] Holz kaufen ${LINK} ✅ 2027-01-08 ^wood\n`);

		const second = await inkedAgain(first, "root-app-i2", "• Fundament ausmessen\n• Holz kaufen\n• Kies");
		expect(second.editedNotesSkipped).toBe(0);
		const ticked = [`- [x] Fundament ausmessen ${LINK} #todoist ${TID}`, `- [x] Holz kaufen ${LINK} ✅ 2027-01-08 ^wood`];
		expect(await block(first.deps.noteStore)).toEqual([...ticked, `- [ ] Kies ${LINK}`]);

		// Gone from the page, they stay as they are.
		await inkedThird(first, second.index, "root-app-i3", "• Kies");
		expect(await block(first.deps.noteStore)).toEqual([`- [ ] Kies ${LINK}`, ...ticked]);
	});

	it("does not bring back a deleted task that had an id or other words", async () => {
		const first = await syncedOnce("root-app-j", "• Fundament ausmessen\n• Ben anrufen\n• Kies");
		await edit(first.deps.noteStore, `- [ ] Fundament ausmessen ${LINK}`, `- [ ] Fundament ausmessen ${LINK} #todoist ${TID}`);
		await edit(first.deps.noteStore, "- [ ] Ben anrufen", "- [ ] Mit Ben reden");
		const second = await inkedAgain(first, "root-app-j2", "• Fundament ausmessen\n• Ben anrufen\n• Kies");
		await edit(first.deps.noteStore, `- [ ] Fundament ausmessen ${LINK} #todoist ${TID}\n- [ ] Mit Ben reden ${LINK}\n`, "");

		const third = await inkedThird(first, second.index, "root-app-j3", "• Fundament ausmessen\n• Ben anrufen\n• Kies\n• Zaun");

		expect(third.editedNotesSkipped).toBe(0);
		expect(await block(first.deps.noteStore)).toEqual([`- [ ] Kies ${LINK}`, `- [ ] Zaun ${LINK}`]);
	});

	it("tells a reworded task from a deleted one beside it", async () => {
		const first = await syncedOnce("root-app-k", "• Fundament ausmessen\n• Ben anrufen\n• Kies");
		await edit(first.deps.noteStore, `- [ ] Fundament ausmessen ${LINK}\n- [ ] Ben anrufen ${LINK}\n`, `- [ ] Ben morgen anrufen ${LINK}\n`);

		const result = await inkedAgain(first, "root-app-k2", "• Fundament ausmessen\n• Ben anrufen\n• Kies\n• Zaun");

		expect(result.editedNotesSkipped).toBe(0);
		expect(await block(first.deps.noteStore)).toEqual([`- [ ] Ben morgen anrufen ${LINK}`, `- [ ] Kies ${LINK}`, `- [ ] Zaun ${LINK}`]);

		// Words close to neither of the two: which task they are is not known, so nothing is written over them.
		const unclear = await syncedOnce("root-app-l", "• Fundament ausmessen\n• Ben anrufen\n• Kies");
		await edit(unclear.deps.noteStore, `- [ ] Fundament ausmessen ${LINK}\n- [ ] Ben anrufen ${LINK}\n`, `- [ ] Zelt aufbauen und Grill holen ${LINK}\n`);
		expect((await inkedAgain(unclear, "root-app-l2", "• Kies")).editedNotesSkipped).toBe(1);
	});

	it("finds a task by its id when the user moved and reworded it", async () => {
		const first = await syncedOnce("root-app-m", "• Fundament ausmessen\n• Holz kaufen");
		await edit(first.deps.noteStore, `- [ ] Fundament ausmessen ${LINK}`, `- [ ] Fundament ausmessen ${LINK} #todoist ${TID}`);
		const second = await inkedAgain(first, "root-app-m2", "• Fundament ausmessen\n• Holz kaufen\n• Kies");
		await edit(
			first.deps.noteStore,
			`- [ ] Fundament ausmessen ${LINK} #todoist ${TID}\n- [ ] Holz kaufen ${LINK}\n- [ ] Kies ${LINK}`,
			`- [ ] Holz kaufen ${LINK}\n- [ ] Kies holen ${LINK}\n- [ ] Grube messen ${LINK} #todoist ${TID}`,
		);

		const third = await inkedThird(first, second.index, "root-app-m3", "• Fundament ausmessen\n• Holz kaufen\n• Kies\n• Zaun");

		expect(third.editedNotesSkipped).toBe(0);
		expect(await block(first.deps.noteStore)).toEqual([`- [ ] Grube messen ${LINK} #todoist ${TID}`, `- [ ] Holz kaufen ${LINK}`, `- [ ] Kies holen ${LINK}`, `- [ ] Zaun ${LINK}`]);
	});

	it("keeps what stands on a task whose page moved or was not read again", async () => {
		const page = (n: number) => `[[${EMBED}#page=${n}|Page ${n}]]`;
		const deps = { ...baseDeps(notebook("root-app-n", "hash-1", FIRST), { sync: "Target" }), ocrBackend: scriptedPageBackend(["• Fundament ausmessen", "• Angebot einholen"]), actions: actionsWith(actionsOn(true, PRO)) };
		const synced = await runSync(deps, EMPTY_SYNC_INDEX);
		await edit(deps.noteStore, `- [ ] Angebot einholen ${page(2)}\n`, `- [ ] Drei Angebote holen ${page(2)} #todoist ${TID}\n`);

		const inserted = await runSync({ ...deps, api: notebook("root-app-n2", "hash-2", { "page-a": "h-a", "page-new": "h-new", "page-b": "h-b" }), ocrBackend: scriptedPageBackend(["• Holz bestellen"]) }, synced.index);
		const third = `- [ ] Drei Angebote holen ${page(3)} #todoist ${TID}`;
		expect(await block(deps.noteStore)).toEqual([`- [ ] Fundament ausmessen ${page(1)}`, `- [ ] Holz bestellen ${page(2)}`, third]);

		// Actions off: the block is left as it is, and what the page said is still known when it is on again.
		const off = await runSync(
			{ ...deps, api: notebook("root-app-n3", "hash-3", { "page-new": "h-new", "page-b": "h-b", "page-c": "h-c" }), ocrBackend: scriptedPageBackend(["Nur Text"]), actions: actionsWith(false) },
			inserted.index,
		);
		expect(await block(deps.noteStore)).toContain(`- [ ] Drei Angebote holen ${page(2)} #todoist ${TID}`);
		const again = await runSync({ ...deps, api: notebook("root-app-n4", "hash-4", { "page-new": "h-new", "page-b": "h-b2", "page-c": "h-c" }), ocrBackend: scriptedPageBackend(["• Angebot einholen"]) }, off.index);
		expect(again.editedNotesSkipped).toBe(0);
		expect((await block(deps.noteStore)).filter((line) => line.includes("Angebot"))).toEqual([`- [ ] Drei Angebote holen ${page(2)} #todoist ${TID}`]);
	});

	// The tag a task app looks for (`ActionsSettings.tag`), on every task whatever its sign.
	it("puts the tag for every task on them, also on the lines of a note synced before it was set", async () => {
		const first = await syncedOnce("root-app-o", "• Fundament ausmessen bis 9.1.\n○ Richtfest 9.1.");
		await edit(first.deps.noteStore, "- [ ] Fundament", "- [ ] Das Fundament");
		const tagged = { ...first, deps: { ...first.deps, actions: actionsWith(true, { tag: "#todoist" }) } };
		const run = (from: SyncIndex, rootHash: string, hash: string, page1: string) =>
			runSync({ ...tagged.deps, api: notebook(rootHash, `hash-${hash}`, { "page-a": hash, "page-b": "h-b" }), ocrBackend: scriptedPageBackend([page1]) }, from);

		const second = await run(first.index, "root-app-o2", "a2", "• Fundament ausmessen bis 9.1.\n○ Richtfest 9.1.\nX Kies");
		expect(await block(first.deps.noteStore)).toEqual([
			`- [ ] Das Fundament ausmessen bis 9.1. ${LINK} #todoist 📅 2026-01-09`,
			`- [ ] Richtfest 9.1. ${LINK} #event #todoist 📅 2026-01-09`,
			`- [x] Kies ${LINK} #todoist`,
		]);

		// Taken off one task by hand, it stays off it.
		await edit(first.deps.noteStore, `${LINK} #event #todoist`, `${LINK} #event`);
		const third = await run(second.index, "root-app-o3", "a3", "• Fundament ausmessen bis 9.1.\n○ Richtfest 9.1.\nX Kies\n• Zaun");
		expect(third.editedNotesSkipped).toBe(0);
		expect((await block(first.deps.noteStore)).slice(1)).toEqual([`- [ ] Richtfest 9.1. ${LINK} #event 📅 2026-01-09`, `- [x] Kies ${LINK} #todoist`, `- [ ] Zaun ${LINK} #todoist`]);
	});

	it("still freezes the note when a task line is added by hand", async () => {
		const first = await syncedOnce("root-del-b", "• Fundament ausmessen");
		await edit(first.deps.noteStore, `- [ ] Fundament ausmessen ${LINK}\n`, `- [ ] Fundament ausmessen ${LINK}\n- [ ] Eigene Aufgabe ${LINK}\n`);

		const result = await inkedAgain(first, "root-del-b2", "• Fundament ausmessen\n• Schalung bestellen");

		expect(result.editedNotesSkipped).toBe(1);
	});

	it("says in the callout what is safe under Actions, only in a note with an Actions block", async () => {
		const callout =
			"> [!info]- Generated by Tagged Sync — do not edit\n" +
			"> Every sync rewrites this note. Keep your own thoughts in a separate note and link back to this one.";

		const top = async (store: NoteStore, length: number) => (await store.read(NOTE))!.slice(0, length);

		const withBlock = await syncedOnce("root-callout-a", "• Fundament ausmessen");
		const told = `${callout}\n> Under Actions you can tick, reword and reschedule tasks. Any other edit stops updates.\n\n![[${EMBED}]]\n`;
		expect(await top(withBlock.deps.noteStore, told.length)).toBe(told);

		// Actions on, but no item on any page: no block, and today's callout byte for byte.
		const without = await syncedOnce("root-callout-b", "Fundament ausmessen");
		const today = `${callout}\n\n![[${EMBED}]]\n`;
		expect(await top(without.deps.noteStore, today.length)).toBe(today);
	});

	it("still freezes the note when a line of its own is written into the block, or any text outside it changes", async () => {
		const inside = await syncedOnce("root-tick-b", "• Fundament ausmessen");
		await edit(inside.deps.noteStore, `- [ ] Fundament ausmessen ${LINK}\n`, `- [ ] Fundament ausmessen ${LINK}\n\nErst den Plan holen.\n`);
		const edited = (await inside.deps.noteStore.read(NOTE))!;
		expect((await inkedAgain(inside, "root-tick-b2", "• Schalung bestellen")).editedNotesSkipped).toBe(1);
		expect(await inside.deps.noteStore.read(NOTE)).toBe(edited);

		const outside = await syncedOnce("root-tick-c", "• Fundament ausmessen");
		await edit(outside.deps.noteStore, "\n\nNur Text\n", "\n\nNur Text, von Hand\n");
		expect((await inkedAgain(outside, "root-tick-c2", "• Schalung bestellen")).editedNotesSkipped).toBe(1);
	});

	// The rule follows the block's markers, not the switch or the licence: a block left in a note after Pro
	// ended stays safe to tick (ticket 10 relies on this).
	it("does not count a tick as an edit in a block left after Pro ended", async () => {
		const first = await syncedOnce("root-tick-d", "• Fundament ausmessen");
		await edit(first.deps.noteStore, `- [ ] Fundament ausmessen ${LINK}\n`, `- [x] Fundament ausmessen ${LINK} ✅ 2027-01-08\n`);

		const result = await inkedAgain(first, "root-tick-d2", "• Fundament ausmessen\n• Schalung bestellen", actionsOn(true, { tier: "free", reason: "trial-ended" }));

		expect(result.editedNotesSkipped).toBe(0);
		expect(result.notesWritten).toBe(1);
	});
});

// Shared by the two describe blocks below (Actions spec tickets 08 and 10): one notebook routed to
// "Target", a Pro vault, and the page hashes a later sync changes.
const NOTE = "Target/Notebook.md";
const EMBED = "tagged-sync/attachments/doc-1.pdf";
/** A task line's link to page `page` of the notebook. */
const pageLink = (page: number) => `[[${EMBED}#page=${page}|Page ${page}]]`;
const LINK = pageLink(1);
const PRO: Entitlement = { tier: "pro", since: "2026-12-01T00:00:00.000Z", stale: false };
const FIRST = { "page-a": "h-a", "page-b": "h-b" };
/** The tablet after a line was added on the first page: only that page is read again. */
const INKED = { "page-a": "h-a2", "page-b": "h-b" };

/** A two-page notebook (or `pages`): a later sync changes the document and only the pages it names. */
function notebook(rootHash: string, hash: string, pages: Record<string, string> = FIRST) {
	return fakeApi({
		rootHash,
		entries: [documentEntry({ hash, visibleName: "Notebook", tags: [{ name: "sync", timestamp: 0 }] })],
		contentById: { "doc-1": documentContent({ cPages: cPages(Object.keys(pages)) }) },
		pageHashesByDoc: { "doc-1": pages },
	});
}

describe("Own sign table and heading (Pro, Actions spec ticket 08)", () => {
	const BANG: SignRow = { sign: "!", kind: "open", tag: "#wichtig" };

	/** One sync of the notebook as first seen, Actions on for a Pro vault, with `table` as the sign table. */
	async function syncedOnce(rootHash: string, answers: (string | null)[], table: readonly SignRow[] = DEFAULT_SIGN_TABLE) {
		const deps = { ...baseDeps(notebook(rootHash, "hash-1"), { sync: "Target" }), ocrBackend: scriptedPageBackend(answers), actions: actionsWith(actionsOn(true, PRO), { signTable: table }) };
		const synced = await runSync(deps, EMPTY_SYNC_INDEX);
		return { deps, index: synced.index };
	}

	// The settings hand the engine the table once per run (main.ts), so the next run already reads with it.
	it("reads the next page with a sign added to the table, and gives its lines the row's tag", async () => {
		const first = await syncedOnce("root-table-a", ["• Fundament ausmessen", "Nur Text"]);

		const again = { ...first.deps, api: notebook("root-table-a2", "hash-2", INKED), ocrBackend: scriptedPageBackend(["• Fundament ausmessen\n! Steuer machen"]), actions: actionsWith(true, { signTable: [...DEFAULT_SIGN_TABLE, BANG] }) };
		await runSync(again, first.index);

		expect((again.ocrBackend.recognize as ReturnType<typeof vi.fn>).mock.calls[0].slice(2)).toEqual(["page", { actions: true, signs: ["!"] }]);
		expect(await first.deps.noteStore.read(NOTE)).toContain(`- [ ] Fundament ausmessen ${LINK}\n- [ ] Steuer machen ${LINK} #wichtig\n`);
	});

	// A sign without letters counts glued to the word after it, and stays in the text then: the name stays
	// searchable. A sign with letters never counts glued, and neither does what a model writes for it.
	it("counts a sign without letters glued to its word, keeping it in the text, and never one with letters", async () => {
		const followup: SignRow = { sign: "@", kind: "open", tag: "#followup" };
		const first = await syncedOnce("root-table-b", ["@Ben Angebot einholen\n@ Ben: Angebot\nXylophon kaufen\nxylophon stimmen", "Nur Text"], [...DEFAULT_SIGN_TABLE, followup]);

		expect(await first.deps.noteStore.read(NOTE)).toContain(
			`## Actions\n- [ ] @Ben Angebot einholen ${LINK} #followup\n- [ ] Ben: Angebot ${LINK} #followup\n<!-- tagged-sync:actions-end -->`,
		);
	});

	// Matching is by the whole sign with a space after it, the longest first: "!!" is not "!" glued to "!".
	it("matches the longest sign first, and a sign of two characters with a space after it", async () => {
		const table: SignRow[] = [BANG, { sign: "!!", kind: "open", tag: "#dringend" }, { sign: "->", kind: "done", tag: null }];
		const first = await syncedOnce("root-table-c", ["!! Steuer machen\n! Rechnung schreiben\n-> Bericht abgegeben", "Nur Text"], table);

		expect(await first.deps.noteStore.read(NOTE)).toContain(
			`## Actions\n- [ ] Steuer machen ${LINK} #dringend\n- [ ] Rechnung schreiben ${LINK} #wichtig\n- [x] Bericht abgegeben ${LINK}\n<!-- tagged-sync:actions-end -->`,
		);
	});

	// Glued means glued to a word: a longer sign the table does not hold, or Markdown bold, only starts
	// with the same character. A quote, a bracket or a name's @ may stand before the word.
	it("gives no task for a longer sign that only starts with a sign of the table", async () => {
		const table: SignRow[] = [BANG, { sign: "*", kind: "open", tag: null }, { sign: "•", kind: "open", tag: null }];
		const first = await syncedOnce("root-table-d", ["!! Notruf\n!? Frage\n**Agenda**\n!Steuer machen\n•@Ben anrufen\n•(privat) Zahnarzt", "Nur Text"], table);

		expect(await first.deps.noteStore.read(NOTE)).toContain(
			`## Actions\n- [ ] !Steuer machen ${LINK} #wichtig\n- [ ] •@Ben anrufen ${LINK}\n- [ ] •(privat) Zahnarzt ${LINK}\n<!-- tagged-sync:actions-end -->`,
		);
	});

	const EMPTY_BOX: SignRow = { sign: "☐", kind: "open", tag: null };
	const TICKED_BOX: SignRow = { sign: "☑", kind: "done", tag: null };
	const BOXED_PAGE = "- [ ] Angebot prüfen\n- [x] Bericht\n- [X] Rechnung";
	const NO_BOXES = DEFAULT_SIGN_TABLE.filter((row) => row.sign !== "☐" && row.sign !== "☑");

	// With a box in the table the transcript shows the box lines as ☐ and ☑, so Tasks lists each task once:
	// from the block, where ticking is safe. Each box converts only when its own row is in the table.
	it("shows drawn boxes as ☐ and ☑ and lists them as tasks while the table has box rows, and as today without", async () => {
		const boxed = await syncedOnce("root-box-a", [BOXED_PAGE, "Nur Text"]);
		const note = (await boxed.deps.noteStore.read(NOTE))!;
		expect(note).toContain(`## Actions\n- [ ] Angebot prüfen ${LINK}\n- [x] Bericht ${LINK}\n- [x] Rechnung ${LINK}\n<!-- tagged-sync:actions-end -->`);
		expect(note).toContain(`### ${LINK}\n\n☐ Angebot prüfen\n☑ Bericht\n☑ Rechnung\n`);

		const emptyOnly = await syncedOnce("root-box-b", [BOXED_PAGE, "Nur Text"], [...NO_BOXES, EMPTY_BOX]);
		const half = (await emptyOnly.deps.noteStore.read(NOTE))!;
		expect(half).toContain(`## Actions\n- [ ] Angebot prüfen ${LINK}\n<!-- tagged-sync:actions-end -->`);
		expect(half).toContain(`### ${LINK}\n\n☐ Angebot prüfen\n- [x] Bericht\n- [X] Rechnung\n`);

		const without = await syncedOnce("root-box-c", [BOXED_PAGE, "Nur Text"], NO_BOXES);
		const today = (await without.deps.noteStore.read(NOTE))!;
		expect(today).not.toContain("<!-- tagged-sync:actions -->");
		expect(today).toContain(`### ${LINK}\n\n${BOXED_PAGE}\n`);
	});

	// The note is the page store: a page kept from it comes back with its ☐ and ☑ lines, which must give the
	// same note again -- and Markdown checkboxes again once the box rows are gone.
	it("gives the same note when a notebook with boxes syncs again unchanged, and checkboxes again once the box rows are gone", async () => {
		const table = [...NO_BOXES, EMPTY_BOX, TICKED_BOX];
		const first = await syncedOnce("root-box-d", [BOXED_PAGE, "Nur Text"], table);
		const before = await first.deps.noteStore.read(NOTE);

		const again = { ...first.deps, api: notebook("root-box-d2", "hash-2"), ocrBackend: scriptedPageBackend(["read again"]) };
		const unchanged = await runSync(again, first.index);
		expect(again.ocrBackend.recognize).not.toHaveBeenCalled();
		expect(await first.deps.noteStore.read(NOTE)).toBe(before);

		const gone = { ...again, api: notebook("root-box-d3", "hash-3"), actions: actionsWith(true, { signTable: NO_BOXES }) };
		await runSync(gone, unchanged.index);
		const note = (await first.deps.noteStore.read(NOTE))!;
		expect(gone.ocrBackend.recognize).not.toHaveBeenCalled();
		// A crossed box comes back as [x] whichever case the model wrote: Tasks reads both the same.
		expect(note).toContain(`### ${LINK}\n\n- [ ] Angebot prüfen\n- [x] Bericht\n- [x] Rechnung\n`);
		// The open box gives no task now. The done ones stay, as every done line the new reading no longer
		// gives does (ticket 05): a tick is never lost while Actions runs for the note.
		expect(note).toContain(`## Actions\n- [x] Bericht ${LINK}\n- [x] Rechnung ${LINK}\n<!-- tagged-sync:actions-end -->`);
	});

	const HASH: SignRow = { sign: "#", kind: "open", tag: "#followup" };
	const DASH: SignRow = { sign: "-", kind: "open", tag: null };
	const STAR: SignRow = { sign: "*", kind: "open", tag: null };

	// "# text" is a heading to Markdown, "> text" a quote and "* text" a list: the note shows the drawn sign.
	it("shows a sign Markdown would read as a heading, a quote or a list as drawn, and takes the task without the backslash", async () => {
		const first = await syncedOnce("root-plain-a", ["# Angebot einholen\n> Bericht verschoben\n* Holz bestellen\n- Notiz\n  # Schalung", "Nur Text"], [...DEFAULT_SIGN_TABLE, HASH, STAR]);

		const note = (await first.deps.noteStore.read(NOTE))!;
		expect(note).toContain(`### ${LINK}\n\n\\# Angebot einholen\n\\> Bericht verschoben\n\\* Holz bestellen\n- Notiz\n  \\# Schalung\n`);
		expect(note).toContain(`## Actions\n- [ ] Angebot einholen ${LINK} #followup\n- [ ] Holz bestellen ${LINK}\n- [ ] Schalung ${LINK} #followup\n<!-- tagged-sync:actions-end -->`);
	});

	it("leaves a heading and a list alone while their signs are not in the table, and a checkbox while the dash is", async () => {
		const plain = await syncedOnce("root-plain-b", ["# Baustelle\n* Notiz\n• Holz", "Nur Text"]);
		expect(await plain.deps.noteStore.read(NOTE)).toContain(`### ${LINK}\n\n# Baustelle\n* Notiz\n• Holz\n`);

		const dashed = await syncedOnce("root-plain-c", ["- Holz\n- [ ] Beton", "Nur Text"], [...NO_BOXES, DASH]);
		expect(await dashed.deps.noteStore.read(NOTE)).toContain(`### ${LINK}\n\n\\- Holz\n- [ ] Beton\n`);
	});

	// The note is the page store: the backslash is the note's, not the page's.
	it("gives the same note when a notebook with such signs syncs again unchanged, and keeps them as drawn after another sign is added", async () => {
		const table = [...DEFAULT_SIGN_TABLE, HASH];
		const first = await syncedOnce("root-plain-d", ["# Angebot einholen\n> Bericht", "Nur Text"], table);
		const before = await first.deps.noteStore.read(NOTE);

		const again = { ...first.deps, api: notebook("root-plain-d2", "hash-2"), ocrBackend: scriptedPageBackend(["read again"]) };
		const unchanged = await runSync(again, first.index);
		expect(again.ocrBackend.recognize).not.toHaveBeenCalled();
		expect(await first.deps.noteStore.read(NOTE)).toBe(before);

		const added = { ...again, api: notebook("root-plain-d3", "hash-3"), actions: actionsWith(true, { signTable: [...table, BANG] }) };
		await runSync(added, unchanged.index);
		expect(added.ocrBackend.recognize).not.toHaveBeenCalled();
		expect(await first.deps.noteStore.read(NOTE)).toContain(`### ${LINK}\n\n\\# Angebot einholen\n\\> Bericht\n`);
	});

	const KEY = notebookSyncKey("doc-1", "sync");

	// Each stored page remembers the prompt it was read with. A page read with today's prompt may hold a
	// sign the model kept by chance and drop the next; only pages read for Actions give items.
	it("lists only the pages read with the Actions prompt, and names the ones read while Actions was off", async () => {
		const three = { "page-a": "h-a", "page-b": "h-b", "page-c": "h-c" };
		const off = { ...baseDeps(notebook("root-record-a", "hash-1", three), { sync: "Target" }), ocrBackend: scriptedPageBackend(["• Fundament ausmessen", "• Schalung bestellen", "Nur Text"]), actions: actionsWith(false) };
		const first = await runSync(off, EMPTY_SYNC_INDEX);

		const on = { ...off, api: notebook("root-record-a2", "hash-2", { ...three, "page-c": "h-c2" }), ocrBackend: scriptedPageBackend(["• Holz bestellen"]), actions: actionsWith(actionsOn(true, PRO)) };
		await runSync(on, first.index);

		expect(await off.noteStore.read(NOTE)).toContain(
			`## Actions\n- [ ] Holz bestellen ${pageLink(3)}\n\nPages 1–2 were read while Actions was off. Run Re-transcribe this note.\n<!-- tagged-sync:actions-end -->`,
		);
	});

	// A sign added to the table changes the prompt, but not the fingerprint the store keys on: no notebook
	// counts as changed, an unchanged page keeps its text and its lines as last listed, and the block says it
	// was read with the old table. A new tag reaches no prompt, so it keeps every page's record and comes out
	// of the stored transcript.
	it("names the pages read with an earlier sign table after a sign is added, and none after a tag changes", async () => {
		const first = await syncedOnce("root-record-b", ["• Fundament ausmessen", "○ Lieferung Holz"]);

		const added = { ...first.deps, api: notebook("root-record-b2", "hash-2", INKED), ocrBackend: scriptedPageBackend(["• Fundament ausmessen\n! Steuer machen"]), actions: actionsWith(true, { signTable: [...DEFAULT_SIGN_TABLE, BANG] }) };
		const result = await runSync(added, first.index);
		expect(result.index.rows[KEY].transcribedWith).toBe(first.index.rows[KEY].transcribedWith);
		expect(result.reusedPageTranscriptions).toBe(1);
		expect(await first.deps.noteStore.read(NOTE)).toContain(
			`## Actions\n- [ ] Fundament ausmessen ${pageLink(1)}\n- [ ] Steuer machen ${pageLink(1)} #wichtig\n- [ ] Lieferung Holz ${pageLink(2)} #event\n\nPage 2 was read with an earlier sign table. Run Re-transcribe this note.\n<!-- tagged-sync:actions-end -->`,
		);

		const retagged = await syncedOnce("root-record-c", ["• Fundament ausmessen", "○ Lieferung Holz"]);
		const termin = DEFAULT_SIGN_TABLE.map((row) => (row.sign === "○" ? { ...row, tag: "#termin" } : row));
		await runSync({ ...retagged.deps, api: notebook("root-record-c2", "hash-2", INKED), ocrBackend: scriptedPageBackend(["• Fundament genau ausmessen"]), actions: actionsWith(true, { signTable: termin }) }, retagged.index);
		expect(await retagged.deps.noteStore.read(NOTE)).toContain(
			`## Actions\n- [ ] Fundament genau ausmessen ${pageLink(1)}\n- [ ] Lieferung Holz ${pageLink(2)} #termin\n<!-- tagged-sync:actions-end -->`,
		);
	});

	// Both kinds of other page in one line, each by its pages: a run of pages as a range, a single page alone.
	it("names pages read while Actions was off and pages read with an earlier table together, in one line", async () => {
		const four = { "page-a": "h-a", "page-b": "h-b", "page-c": "h-c", "page-d": "h-d" };
		const off = { ...baseDeps(notebook("root-record-d", "hash-1", four), { sync: "Target" }), ocrBackend: scriptedPageBackend(["• Eins", "• Zwei", "• Drei", "• Vier"]), actions: actionsWith(false) };
		const first = await runSync(off, EMPTY_SYNC_INDEX);
		const on = { ...off, api: notebook("root-record-d2", "hash-2", { ...four, "page-c": "h-c2", "page-d": "h-d2" }), ocrBackend: scriptedPageBackend(["• Drei", "• Vier"]), actions: actionsWith(actionsOn(true, PRO)) };
		const second = await runSync(on, first.index);

		const bang = { ...on, api: notebook("root-record-d3", "hash-3", { ...four, "page-c": "h-c2", "page-d": "h-d3" }), ocrBackend: scriptedPageBackend(["• Vier\n! Fünf"]), actions: actionsWith(true, { signTable: [...DEFAULT_SIGN_TABLE, BANG] }) };
		await runSync(bang, second.index);

		expect(await off.noteStore.read(NOTE)).toContain(
			`## Actions\n- [ ] Drei ${pageLink(3)}\n- [ ] Vier ${pageLink(4)}\n- [ ] Fünf ${pageLink(4)} #wichtig\n\n` +
				"Pages 1–2 were read while Actions was off. Page 3 was read with an earlier sign table. Run Re-transcribe this note.\n<!-- tagged-sync:actions-end -->",
		);
	});

	// Everything finds the block by its markers, never by its heading: a new heading renames the section on
	// the next rewrite and is no edit, and every tick stays.
	it("renames the section after the heading changes, and keeps every tick", async () => {
		const first = await syncedOnce("root-heading-a", ["• Fundament ausmessen\n• Schalung bestellen", "Nur Text"]);
		const ticked = (await first.deps.noteStore.read(NOTE))!.replace(`- [ ] Fundament ausmessen ${LINK}\n`, `- [x] Fundament ausmessen ${LINK} ✅ 2027-01-08\n`);
		await first.deps.noteStore.write(NOTE, ticked);

		const result = await runSync(
			{ ...first.deps, api: notebook("root-heading-a2", "hash-2", INKED), ocrBackend: scriptedPageBackend(["• Fundament ausmessen\n• Schalung bestellen\n• Holz bestellen"]), actions: actionsWith(true, { heading: "Aufgaben" }) },
			first.index,
		);

		expect(result.editedNotesSkipped).toBe(0);
		const note = (await first.deps.noteStore.read(NOTE))!;
		expect(note).toContain(
			`<!-- tagged-sync:actions -->\n## Aufgaben\n- [x] Fundament ausmessen ${LINK} ✅ 2027-01-08\n- [ ] Schalung bestellen ${LINK}\n- [ ] Holz bestellen ${LINK}\n<!-- tagged-sync:actions-end -->`,
		);
		expect(note).not.toContain("## Actions");
	});

	// Ticket 10's line goes under the heading, whatever the user named it; the block keeps the rest as
	// last written, the line about other pages at its end included.
	it("says under the user's heading that Actions stopped, and keeps the line about other pages at the end", async () => {
		const three = { "page-a": "h-a", "page-b": "h-b", "page-c": "h-c" };
		const off = { ...baseDeps(notebook("root-stopped-a", "hash-1", three), { sync: "Target" }), ocrBackend: scriptedPageBackend(["• Fundament ausmessen", "• Schalung bestellen", "Nur Text"]), actions: actionsWith(false) };
		const first = await runSync(off, EMPTY_SYNC_INDEX);
		const on = { ...off, api: notebook("root-stopped-a2", "hash-2", { ...three, "page-c": "h-c2" }), ocrBackend: scriptedPageBackend(["• Holz bestellen"]), actions: actionsWith(actionsOn(true, PRO), { heading: "Aufgaben" }) };
		const second = await runSync(on, first.index);

		await runSync(
			{ ...on, api: notebook("root-stopped-a3", "hash-3", { ...three, "page-c": "h-c3" }), ocrBackend: scriptedPageBackend(["Holz bestellt"]), actions: actionsWith(false), now: () => "2027-01-08T12:00:00.000Z" },
			second.index,
		);

		expect(await off.noteStore.read(NOTE)).toContain(
			`<!-- tagged-sync:actions -->\n## Aufgaben\nActions stopped updating on 2027-01-08.\n- [ ] Holz bestellen ${pageLink(3)}\n\nPages 1–2 were read while Actions was off. Run Re-transcribe this note.\n<!-- tagged-sync:actions-end -->`,
		);
	});

	// A rebuild for the renderer alone reads no page and keeps the note's transcript (`keepTranscript`), so
	// every page was read as before: none may lose the prompt it was read with. Under another backend than
	// the one that stored the pages, the page store reuses none of them, and the kept transcript alone
	// tells that they were read.
	it("keeps every page's prompt record on a rebuild for the renderer alone", async () => {
		const api = notebook("root-record-f", "hash-1");
		api.raw.getHash = vi.fn(async () => UNANCHORED_PAGE_BYTES);
		const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: scriptedPageBackend(["• Fundament ausmessen", "Nur Text"]), actions: actionsWith(actionsOn(true, PRO)) };
		const first = await runSync(deps, EMPTY_SYNC_INDEX);
		const records = first.index.rows[KEY].pagePrompts;
		expect(Object.keys(records ?? {})).toEqual(["page-a", "page-b"]);
		const stale: SyncIndex = { ...first.index, rows: { [KEY]: { ...first.index.rows[KEY], renderVersion: RENDER_VERSION - 1 } } };

		const rebuild = { ...deps, ocrBackend: { ...scriptedPageBackend(["read again"]), fingerprint: "another-backend" } };
		const result = await runSync(rebuild, stale);

		expect(result.notesWritten).toBe(1);
		expect(result.reusedPageTranscriptions).toBe(0);
		expect(rebuild.ocrBackend.recognize).not.toHaveBeenCalled();
		expect(result.index.rows[KEY].pagePrompts).toEqual(records);
	});

	// Re-transcribe reads with today's prompt until it learns the Actions one (ticket 11): what it read
	// must not count as read for Actions.
	it("forgets the prompt the pages were read with when Re-transcribe reads them again", async () => {
		const first = await syncedOnce("root-record-e", ["• Fundament ausmessen", "Nur Text"]);
		expect(Object.keys(first.index.rows[KEY].pagePrompts ?? {})).toEqual(["page-a", "page-b"]);

		const { index } = await reTranscribeNote(
			{ api: notebook("root-record-e", "hash-1"), noteStore: first.deps.noteStore, attachmentStore: fakeAttachmentStore(), now: () => NOW, ocrBackend: scriptedPageBackend(["Fundament ausmessen", "Nur Text"]) },
			first.index.rows[KEY],
			first.index,
		);

		expect(index.rows[KEY].pagePrompts).toBeUndefined();
	});
});

describe("Readers and when Actions stops (Pro, Actions spec ticket 10)", () => {
	// Midday, so the local day is the same in every time zone a test machine runs in.
	const DEC_27 = "2026-12-27T12:00:00.000Z";

	const recognized = (backend: OcrBackend) => (backend.recognize as ReturnType<typeof vi.fn>).mock.calls.map((call) => call.slice(2));

	// The switch can stay on with such a reader: pages are read exactly as they are without Actions. The
	// reader not measured is the other leg: offered, so it reads for Actions like the measured one.
	it("reads with today's prompt and writes no block for a reader that keeps no signs, with Actions on", async () => {
		const none = { ...baseDeps(notebook("root-reader-a", "hash-1", FIRST), { sync: "Target" }), ocrBackend: scriptedPageBackend(["• Fundament ausmessen", "Nur Text"], "none"), actions: actionsWith(actionsOn(true, PRO)), now: () => DEC_27 };
		await runSync(none, EMPTY_SYNC_INDEX);
		expect(recognized(none.ocrBackend)).toEqual([["page", { actions: false }]]);
		const note = (await none.noteStore.read(NOTE))!;
		expect(note).toContain("• Fundament ausmessen");
		expect(note).not.toContain("tagged-sync:actions");

		const unmeasured = { ...none, noteStore: fakeNoteStore(), api: notebook("root-reader-b", "hash-1", FIRST), ocrBackend: scriptedPageBackend(["• Fundament ausmessen", "Nur Text"], "unmeasured") };
		await runSync(unmeasured, EMPTY_SYNC_INDEX);
		expect(recognized(unmeasured.ocrBackend)).toEqual([["page", { actions: true }]]);
		expect(await unmeasured.noteStore.read(NOTE)).toContain(`<!-- tagged-sync:actions -->\n## Actions\n- [ ] Fundament ausmessen ${LINK}\n<!-- tagged-sync:actions-end -->`);
	});

	const JAN_08 = "2027-01-08T12:00:00.000Z";
	const BLOCK = `<!-- tagged-sync:actions -->\n## Actions\n- [ ] Fundament ausmessen ${LINK}\n- [ ] Holz bestellen ${LINK}\n<!-- tagged-sync:actions-end -->`;
	/** The same block once Actions stopped for the note on 8 January: as last written, with the line under its heading. */
	const STOPPED = `<!-- tagged-sync:actions -->\n## Actions\nActions stopped updating on 2027-01-08.\n- [ ] Fundament ausmessen ${LINK}\n- [ ] Holz bestellen ${LINK}\n<!-- tagged-sync:actions-end -->`;

	/** Syncs the notebook once on 27 December, with Actions on for a Pro vault and a measured reader. */
	async function syncedOnce(rootHash: string) {
		const deps = {
			...baseDeps(notebook(rootHash, "hash-1", FIRST), { sync: "Target" }),
			ocrBackend: scriptedPageBackend(["• Fundament ausmessen\n• Holz bestellen", "Nur Text"]),
			actions: actionsWith(actionsOn(true, PRO)),
			now: () => DEC_27,
		};
		const synced = await runSync(deps, EMPTY_SYNC_INDEX);
		expect(await deps.noteStore.read(NOTE)).toContain(BLOCK);
		return { deps, index: synced.index };
	}

	/**
	 * Syncs again on 8 January (or `now`) after a line was added on the first page, which the reader
	 * returns as `page1`. A third sync passes the second's index and a page hash of its own.
	 */
	function inkedAgain(
		first: Awaited<ReturnType<typeof syncedOnce>>,
		rootHash: string,
		page1: string,
		over: { actions?: boolean; keepsSigns?: SignKeeping; now?: string; index?: SyncIndex; pageHash?: string } = {},
	) {
		return runSync(
			{
				...first.deps,
				api: notebook(rootHash, `hash-${rootHash}`, { ...INKED, "page-a": over.pageHash ?? INKED["page-a"] }),
				ocrBackend: scriptedPageBackend([page1], over.keepsSigns),
				actions: actionsWith(over.actions ?? actionsOn(true, PRO)),
				now: () => over.now ?? JAN_08,
			},
			over.index ?? first.index,
		);
	}

	// Switching to Apple Vision or a smaller managed model keeps what the note had: the transcript goes
	// on updating, the block stays as it was and says since when it no longer does.
	it("keeps the block as last written, saying since when, once the reader keeps no signs; the transcript updates", async () => {
		const first = await syncedOnce("root-stop-a");

		const result = await inkedAgain(first, "root-stop-a2", "• Fundament ausmessen\n• Holz bestellen\n• Schalung bauen", { keepsSigns: "none" });

		expect(result.notesWritten).toBe(1);
		const note = (await first.deps.noteStore.read(NOTE))!;
		expect(note).toContain(STOPPED);
		expect(note).toContain("• Schalung bauen");
		expect(note).not.toContain("- [ ] Schalung bauen");
	});

	/** Ticks a line of the note's block the way the Tasks plugin does, as Obsidian saves it. */
	async function tick(store: NoteStore, text: string): Promise<void> {
		const note = (await store.read(NOTE))!;
		const line = `- [ ] ${text} ${LINK}\n`;
		expect(note).toContain(line);
		await store.write(NOTE, note.replace(line, `- [x] ${text} ${LINK} ✅ 2027-01-10\n`));
	}

	// The same rule when Pro ends: the block is the user's, and the edit check still finds it by its
	// markers, so a tick in it is no edit and the next rewrite keeps it as ticked.
	it("keeps the block the same way when Pro ends, and a tick in it does not freeze the note", async () => {
		const first = await syncedOnce("root-stop-b");
		const ended = actionsOn(true, { tier: "free", reason: "trial-ended" });
		const second = await inkedAgain(first, "root-stop-b2", "• Fundament ausmessen\n• Holz bestellen\n• Schalung bauen", { actions: ended });
		expect(await first.deps.noteStore.read(NOTE)).toContain(STOPPED);

		await tick(first.deps.noteStore, "Holz bestellen");
		const third = await inkedAgain(first, "root-stop-b3", "• Fundament ausmessen\n• Holz bestellen\n• Schalung bauen\n• Dach decken", {
			actions: ended,
			index: second.index,
			pageHash: "h-a3",
			now: "2027-01-15T12:00:00.000Z",
		});

		expect(third.editedNotesSkipped).toBe(0);
		expect(third.notesWritten).toBe(1);
		const note = (await first.deps.noteStore.read(NOTE))!;
		expect(note).toContain("• Dach decken");
		expect(note).toContain(`## Actions\nActions stopped updating on 2027-01-08.\n- [ ] Fundament ausmessen ${LINK}\n- [x] Holz bestellen ${LINK} ✅ 2027-01-10\n<!-- tagged-sync:actions-end -->`);
	});

	it("keeps the block the same way when the switch is turned off", async () => {
		const first = await syncedOnce("root-stop-c");

		await inkedAgain(first, "root-stop-c2", "• Fundament ausmessen\n• Holz bestellen\n• Schalung bauen", { actions: actionsOn(false, PRO) });

		const note = (await first.deps.noteStore.read(NOTE))!;
		expect(note).toContain(STOPPED);
		expect(note).toContain("• Schalung bauen");
	});

	// The line says since when, not when the note was last synced. Once Actions runs for the note again,
	// the line goes and the block is rebuilt from the pages, the tick made meanwhile carried over.
	it("keeps the first date on a later rewrite, and rebuilds the block without the line once Actions runs again", async () => {
		const first = await syncedOnce("root-stop-d");
		const second = await inkedAgain(first, "root-stop-d2", "• Fundament ausmessen\n• Holz bestellen\n• Schalung bauen", { keepsSigns: "none" });
		const third = await inkedAgain(first, "root-stop-d3", "• Fundament ausmessen\n• Holz bestellen\n• Schalung bauen\n• Dach decken", {
			keepsSigns: "none",
			index: second.index,
			pageHash: "h-a3",
			now: "2027-01-15T12:00:00.000Z",
		});
		expect(await first.deps.noteStore.read(NOTE)).toContain(STOPPED);
		await tick(first.deps.noteStore, "Holz bestellen");

		await inkedAgain(first, "root-stop-d4", "• Fundament ausmessen\n• Holz bestellen\n• Schalung bauen\n• Dach decken", {
			index: third.index,
			pageHash: "h-a4",
			now: "2027-01-22T12:00:00.000Z",
		});

		const note = (await first.deps.noteStore.read(NOTE))!;
		expect(note).not.toContain("Actions stopped updating");
		expect(note).toContain(
			`<!-- tagged-sync:actions -->\n## Actions\n- [ ] Fundament ausmessen ${LINK}\n- [x] Holz bestellen ${LINK} ✅ 2027-01-10\n- [ ] Schalung bauen ${LINK}\n- [ ] Dach decken ${LINK}\n<!-- tagged-sync:actions-end -->`,
		);
	});

	const PAGE_2 = pageLink(2);

	/** Syncs the notebook on 27 December with Actions on, then on 8 January with it off after the second page changed: a pause. */
	async function pausedOnPage2(rootHash: string, page1: string) {
		const deps = { ...baseDeps(notebook(rootHash, "hash-1", FIRST), { sync: "Target" }), ocrBackend: scriptedPageBackend([page1, "• Schalung bestellen"]), actions: actionsWith(actionsOn(true, PRO)), now: () => DEC_27 };
		const first = await runSync(deps, EMPTY_SYNC_INDEX);
		const paused = await runSync(
			{ ...deps, api: notebook(`${rootHash}-off`, "hash-2", { "page-a": "h-a", "page-b": "h-b2" }), ocrBackend: scriptedPageBackend(["• Schalung bestellen\n• Holz holen"]), actions: actionsWith(actionsOn(false, PRO)), now: () => JAN_08 },
			first.index,
		);
		expect(await deps.noteStore.read(NOTE)).toContain("Actions stopped updating on 2027-01-08.");
		return { deps, index: paused.index };
	}

	// A page read during a pause was read with today's prompt, so its signs may not have been kept: the
	// block keeps what it listed for that page as last written, open tasks too, and names the page. Only a
	// page read with the current prompt is listed anew.
	it("keeps the lines of a page read while Actions was off, open ones too, once Actions runs again", async () => {
		const paused = await pausedOnPage2("root-pause-a", "• Fundament ausmessen");

		await runSync(
			{ ...paused.deps, api: notebook("root-pause-a3", "hash-3", { "page-a": "h-a2", "page-b": "h-b2" }), ocrBackend: scriptedPageBackend(["• Fundament genau ausmessen"]), now: () => "2027-01-15T12:00:00.000Z" },
			paused.index,
		);

		expect(await paused.deps.noteStore.read(NOTE)).toContain(
			`<!-- tagged-sync:actions -->\n## Actions\n- [ ] Fundament genau ausmessen ${LINK}\n- [ ] Schalung bestellen ${PAGE_2}\n\n` +
				"Page 2 was read while Actions was off. Run Re-transcribe this note.\n<!-- tagged-sync:actions-end -->",
		);
	});

	// The same when no page changed on the tablet: a first page with no task left nothing else to list,
	// and the block must not vanish with the second page's open task.
	it("keeps the block's open lines when Actions runs again and no page changed", async () => {
		const paused = await pausedOnPage2("root-pause-b", "Nur Text");

		await runSync({ ...paused.deps, api: notebook("root-pause-b3", "hash-3", { "page-a": "h-a", "page-b": "h-b2" }), ocrBackend: scriptedPageBackend(["read again"]), now: () => "2027-01-15T12:00:00.000Z" }, paused.index);

		expect(await paused.deps.noteStore.read(NOTE)).toContain(
			`<!-- tagged-sync:actions -->\n## Actions\n- [ ] Schalung bestellen ${PAGE_2}\n\nPage 2 was read while Actions was off. Run Re-transcribe this note.\n<!-- tagged-sync:actions-end -->`,
		);
	});

	// A reader that cannot run here, or not yet (the downloaded model before its download, a custom server
	// without an address), is an outage, not a reader the user chose: Actions has not stopped for the note.
	// Off is a choice, and keeps the stop rule.
	it("keeps the block exactly as it is, without the stopped line, while the reader cannot run", async () => {
		const first = await syncedOnce("root-down-a");
		const down = { ...first.deps, ocrBackend: new UnavailableOcrBackend("local", true), now: () => JAN_08 };

		// No page changed: every page is kept from the store, and the reader is not even asked.
		const unchanged = await runSync({ ...down, api: notebook("root-down-a2", "hash-2", FIRST) }, first.index);
		expect(unchanged.notesWritten).toBe(1);
		expect(await first.deps.noteStore.read(NOTE)).toContain(BLOCK);
		const changed = await runSync({ ...down, api: notebook("root-down-a3", "hash-3", INKED) }, unchanged.index);
		expect(changed.notesWritten).toBe(1);
		expect(await first.deps.noteStore.read(NOTE)).toContain(BLOCK);
		// The same for a reader that keeps signs but whose engine stopped: it answers for no page.
		const stopped = await syncedOnce("root-down-c");
		const engineStopped: OcrBackend = {
			...scriptedPageBackend([]),
			recognize: vi.fn(async (): Promise<OcrResult> => ({ status: "unavailable", pages: null, text: "", confidence: null, retryable: true })),
		};
		await runSync({ ...stopped.deps, ocrBackend: engineStopped, api: notebook("root-down-c2", "hash-2", INKED), now: () => JAN_08 }, stopped.index);
		expect(await stopped.deps.noteStore.read(NOTE)).toContain(BLOCK);

		// The switch off is a choice, whatever the reader; and so is Off.
		await runSync({ ...down, actions: actionsWith(actionsOn(false, PRO)), api: notebook("root-down-a4", "hash-4", INKED) }, changed.index);
		expect(await first.deps.noteStore.read(NOTE)).toContain(STOPPED);
		const off = await syncedOnce("root-down-b");
		await runSync({ ...off.deps, ocrBackend: new OffOcrBackend(), api: notebook("root-down-b2", "hash-2", INKED), now: () => JAN_08 }, off.index);
		expect(await off.deps.noteStore.read(NOTE)).toContain(STOPPED);
	});

	// While Actions does not run, the row still records where each page is now. A block whose links stayed
	// behind would be read against the wrong pages once Actions runs again: the tick would stay on the
	// page now in its page's old place, and its task come back open beside it.
	it.each<[string, (deps: Awaited<ReturnType<typeof syncedOnce>>["deps"]) => Partial<Awaited<ReturnType<typeof syncedOnce>>["deps"]>]>([
		["the switch is off", () => ({ ocrBackend: scriptedPageBackend(["Nur Text", "• Fundament ausmessen", "• Holz bestellen"]), actions: actionsWith(false) })],
		["the reader cannot run", () => ({ ocrBackend: new UnavailableOcrBackend("local", true) })],
	])("keeps a tick on its page when a page is inserted before it while %s", async (_, paused) => {
		const deps = { ...baseDeps(notebook("root-shift-a", "hash-1", FIRST), { sync: "Target" }), ocrBackend: scriptedPageBackend(["• Fundament ausmessen", "• Holz bestellen"]), actions: actionsWith(true), now: () => DEC_27 };
		const synced = await runSync(deps, EMPTY_SYNC_INDEX);
		const open = `- [ ] Holz bestellen ${pageLink(2)}\n`;
		const note = (await deps.noteStore.read(NOTE))!;
		expect(note).toContain(open);
		await deps.noteStore.write(NOTE, note.replace(open, `- [x] Holz bestellen ${pageLink(2)} ✅ 2027-01-10\n`));

		const inserted = { "page-new": "h-new", "page-a": "h-a", "page-b": "h-b" };
		const during = await runSync({ ...deps, ...paused(deps), api: notebook("root-shift-a2", "hash-2", inserted), now: () => JAN_08 }, synced.index);
		expect(await deps.noteStore.read(NOTE)).toContain(`- [ ] Fundament ausmessen ${pageLink(2)}\n- [x] Holz bestellen ${pageLink(3)} ✅ 2027-01-10\n<!-- tagged-sync:actions-end -->`);

		await runSync({ ...deps, api: notebook("root-shift-a3", "hash-3", { ...inserted, "page-new": "h-new2" }), ocrBackend: scriptedPageBackend(["• Neu"]) }, during.index);
		expect(await deps.noteStore.read(NOTE)).toContain(
			`## Actions\n- [ ] Neu ${pageLink(1)}\n- [ ] Fundament ausmessen ${pageLink(2)}\n- [x] Holz bestellen ${pageLink(3)} ✅ 2027-01-10\n<!-- tagged-sync:actions-end -->`,
		);
	});

	// Found in ticket 04: a rebuild for the renderer alone (`keepTranscript`) is a rewrite too. It reads no
	// page and keeps the transcript; with the switch off it keeps the block under the same rule.
	it("keeps the block with the line on a rebuild for the renderer alone, with the switch off", async () => {
		const api = notebook("root-stop-e", "hash-1", FIRST);
		api.raw.getHash = vi.fn(async () => UNANCHORED_PAGE_BYTES);
		const first = { ...baseDeps(api, { sync: "Target" }), ocrBackend: scriptedPageBackend(["• Fundament ausmessen\n• Holz bestellen", "Nur Text"]), actions: actionsWith(actionsOn(true, PRO)), now: () => DEC_27 };
		const synced = await runSync(first, EMPTY_SYNC_INDEX);
		const before = (await first.noteStore.read(NOTE))!;
		expect(before).toContain(BLOCK);
		const key = notebookSyncKey("doc-1", "sync");
		const stale: SyncIndex = { ...synced.index, rows: { [key]: { ...synced.index.rows[key], renderVersion: RENDER_VERSION - 1 } } };

		const rebuild = { ...first, ocrBackend: scriptedPageBackend(["read again"]), actions: actionsWith(actionsOn(false, PRO)), now: () => JAN_08 };
		const result = await runSync(rebuild, stale);

		expect(result.notesWritten).toBe(1);
		expect(rebuild.ocrBackend.recognize).not.toHaveBeenCalled();
		expect(await first.noteStore.read(NOTE)).toBe(before.replace(BLOCK, STOPPED));
	});
});

// Ticket 11: both re-transcribe commands write the Actions block with the sync's own code, so the block's
// advice ("Run Re-transcribe this note.") does what it says.
// #319. The scene file holds the ink alone, so a line written beside a printed checkbox was read without it.
describe("What a page's template prints is read for Actions (Pro)", () => {
	const TEMPLATE = "0f0e0d0c-0b0a-4909-8807-060504030201";
	const TEMPLATE_FILE = JSON.stringify({ items: [{ type: "path", strokeWidth: 2, data: ["M", 100, 100, "L", 140, 100, "L", 140, 140, "L", 100, 140, "Z"] }] });
	const KEY = notebookSyncKey("doc-1", "sync");
	const ON = actionsWith(actionsOn(true, PRO));

	/** The two-page notebook, its first page on an installed template, its second on one of the tablet's own; page 2 is tagged too. */
	function onTemplate(rootHash: string, own = "Isometric", file = TEMPLATE_FILE, hash = "hash-1", hashes = FIRST) {
		const api = notebook(rootHash, hash, hashes);
		const order = cPages(Object.keys(FIRST))!;
		const names = [`${TEMPLATE}:p`, own];
		const pages = order.pages.map((page, i) => ({ ...page, template: { timestamp: "1:1", value: names[i] } }));
		api.getContent.mockResolvedValue(documentContent({ cPages: { ...order, pages }, pageTags: [{ name: "todo", timestamp: 0, pageId: "page-a" }] }));
		// The account lists a template as a folder.
		api.listItems.mockResolvedValue([documentEntry({ hash, visibleName: "Notebook", tags: [{ name: "sync", timestamp: 0 }] }), collectionEntry({ id: TEMPLATE, hash: "h-template", visibleName: "Form" })]);
		const entriesOf = api.raw.getEntries.getMockImplementation() as (ref: ItemRef) => Promise<unknown>;
		api.raw.getEntries.mockImplementation(async (ref: ItemRef) => (ref.id === TEMPLATE ? { entries: [{ id: `${TEMPLATE}.template`, hash: "h-drawing" }] } : entriesOf(ref)));
		api.raw.getHash.mockImplementation(async ({ id }: ItemRef) => (id === `${TEMPLATE}.template` ? new TextEncoder().encode(file) : PAGE_BYTES));
		return api;
	}

	/** A template that prints these headings, one below the other. */
	const printing = (...headings: string[]) => JSON.stringify({ items: headings.map((text, i) => ({ type: "text", text, fontSize: 24, position: { x: 100, y: 100 + 200 * i } })) });
	/** The task lines of the note's block, without their page link. */
	const tasksOf = async (deps: { noteStore: NoteStore }) => (await deps.noteStore.read(NOTE))!.split("<!-- tagged-sync:actions -->")[1].split("\n").filter((line) => line.startsWith("- [")).map((line) => line.replace(` ${LINK}`, ""));

	it("gives a task the printed heading it stands under as a tag, after the tag of its sign and before its due date", async () => {
		const page = "- [ ] Ohne Feld\n\n## Date\n29.12.\n- [ ] Unter dem Datum\n\n## Urgent\n- [ ] Rechnung bis 30.12.\n○ Demo\n\n## Meine Notiz\n- [x] Holz\n\n## Tasks for others\n- [ ] Ben fragen";
		const deps = { ...baseDeps(onTemplate("root-form-i", "Blank", printing("Date", "Urgent", "Tasks for others", "Unnecessary")), { sync: "Target" }), ocrBackend: scriptedPageBackend([page, "## Urgent\n- [ ] Kein Formular"]), actions: ON };
		await runSync(deps, EMPTY_SYNC_INDEX);

		// "Meine Notiz" is the writer's own heading, inside the field. Page 2 prints nothing.
		expect(await tasksOf(deps)).toEqual([
			"- [ ] Ohne Feld",
			"- [ ] Unter dem Datum",
			"- [ ] Rechnung bis 30.12. #urgent 📅 2025-12-30",
			"- [ ] Demo #event #urgent",
			"- [x] Holz #urgent",
			"- [ ] Ben fragen #tasks-for-others",
			`- [ ] Kein Formular ${pageLink(2)}`,
		]);
	});

	it("writes a tag once when the sign and the printed heading give the same", async () => {
		const deps = { ...baseDeps(onTemplate("root-form-j", "Blank", printing("Event")), { sync: "Target" }), ocrBackend: scriptedPageBackend(["## Event\n○ Demo", "Text"]), actions: ON };
		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(await tasksOf(deps)).toEqual(["- [ ] Demo #event"]);
	});

	it("keeps the tags and a tick of a page that is not read again", async () => {
		const file = printing("Urgent");
		const deps = { ...baseDeps(onTemplate("root-form-k", "Blank", file), { sync: "Target" }), ocrBackend: scriptedPageBackend(["## Urgent\n- [ ] Rechnung\n- [ ] Holz", "Eins"]), actions: ON };
		const first = await runSync(deps, EMPTY_SYNC_INDEX);
		await deps.noteStore.write(NOTE, (await deps.noteStore.read(NOTE))!.replace("- [ ] Holz", "- [x] Holz"));

		const again = { ...deps, api: onTemplate("root-form-k2", "Blank", file, "hash-2", { ...FIRST, "page-b": "h-b2" }), ocrBackend: scriptedPageBackend(["- [ ] Neu"]) };
		await runSync(again, first.index);

		expect(shapesRead(again.ocrBackend)).toEqual([[null]]);
		expect(await tasksOf(deps)).toEqual(["- [ ] Rechnung #urgent", "- [x] Holz #urgent", `- [ ] Neu ${pageLink(2)}`]);
	});

	// A form has a line for the day. The reader is shown that line alone, so the date is all it writes, and a
	// printed slash or a pen stroke beside a digit is no reason to lose it.
	// First seen on 1.1.2026: "morgen" is the day after the page's own date, else 2.1.
	it("reads the page's date and its deadline in the field printed for it, wherever that field stands and whatever mark was read between the numbers", async () => {
		const days: [label: string, written: string, tomorrow: string, other: string][] = [
			["Date", "29. '12.", " 📅 2025-12-30", ""],
			["Datum", "29 / 12 / 2026", " 📅 2026-12-30", ""],
			["Date", "Mon 29 12", " 📅 2025-12-30", ""],
			["Deadline", "30/12", " 📅 2026-01-02", " 📅 2025-12-30"],
			["Due date", "30. 12", " 📅 2026-01-02", " 📅 2025-12-30"],
			["Deadline", "Friday", " 📅 2026-01-02", " 📅 2026-01-02"],
			["Date", "Kapitel 3 und 4", " 📅 2026-01-02", ""],
			["Date", "31.2.", " 📅 2026-01-02", ""],
			["Deadline", "bald", " 📅 2026-01-02", ""],
		];
		for (const [label, written, tomorrow, other] of days) {
			const page = `## Goal\nRelease\nMehr Text\nNoch mehr\n\n## Urgent\n- [ ] Holz morgen\n- [ ] Beton\n\n## ${label}\n${written}`;
			const deps = { ...baseDeps(onTemplate(`root-form-l-${label}-${written}`, "Blank", printing("Goal", label, "Urgent")), { sync: "Target" }), ocrBackend: scriptedPageBackend([page, "Text"]), actions: ON };
			await runSync(deps, EMPTY_SYNC_INDEX);

			expect(await tasksOf(deps), `${label} ${written}`).toEqual([`- [ ] Holz morgen #urgent${tomorrow}`, `- [ ] Beton #urgent${other}`]);
		}
	});

	/** For each page handed to the reader, in each call, how many shapes its template prints; null without one. */
	const shapesRead = (backend: OcrBackend) => (backend.recognize as ReturnType<typeof vi.fn>).mock.calls.map(([pages]) => (pages as RmPage[]).map((page) => page.background?.shapes.length ?? null));
	const read = () => scriptedPageBackend(["- [ ] Angebot einholen", "Nur Text"]);

	it("hands the reader a page with its installed template, for the notebook and for a tagged page, and lists the box as a task", async () => {
		const deps = { ...baseDeps(onTemplate("root-form-a"), { sync: "Target", todo: "Pages" }), ocrBackend: read(), actions: ON };

		await runSync(deps, EMPTY_SYNC_INDEX);

		expect(shapesRead(deps.ocrBackend)).toEqual([[1, null], [1]]);
		expect(await deps.noteStore.read(NOTE)).toContain(`## Actions\n- [ ] Angebot einholen ${LINK}\n<!-- tagged-sync:actions-end -->`);
	});

	it("fetches no template while Actions is off, or for a reader that cannot do Actions", async () => {
		for (const [ocrBackend, actions] of [[read(), actionsWith(false)], [scriptedPageBackend(["Text", "Text"], "none"), ON]] as const) {
			const api = onTemplate("root-form-b");
			await runSync({ ...baseDeps(api, { sync: "Target" }), ocrBackend, actions }, EMPTY_SYNC_INDEX);

			expect(shapesRead(ocrBackend)).toEqual([[null, null]]);
			expect(api.raw.getEntries.mock.calls.map(([ref]) => (ref as ItemRef).id)).not.toContain(TEMPLATE);
		}
	});

	// A user who synced a form before this gets its tasks with the command the notes already name.
	it.each<[string, (deps: Parameters<typeof reTranscribeNote>[0], index: SyncIndex) => Promise<unknown>]>([
		["Re-transcribe this note", (deps, index) => reTranscribeNote(deps, index.rows[KEY], index)],
		["Re-transcribe all synced notes", (deps, index) => reTranscribeAll(deps, index)],
	])("hands the reader the template on %s too, and none while Actions is off", async (_command, run) => {
		const synced = async () => {
			const deps = { ...baseDeps(onTemplate("root-form-c"), { sync: "Target" }), ocrBackend: scriptedPageBackend(["Text", "Text"]), actions: actionsWith(false) };
			return { noteStore: deps.noteStore, index: (await runSync(deps, EMPTY_SYNC_INDEX)).index };
		};
		for (const [actions, shapes] of [[ON, [1, null]], [actionsWith(false), [null, null]]] as const) {
			const first = await synced();
			const deps = { api: onTemplate("root-form-c"), noteStore: first.noteStore, attachmentStore: fakeAttachmentStore(), ocrBackend: read(), actions, now: () => NOW };
			await run(deps, first.index);
			expect(shapesRead(deps.ocrBackend)).toEqual([shapes]);
		}
	});

	/** The strokes of the template's one box, in what the vault got for a note: the PDF as it was last written. */
	async function boxDrawn(store: AttachmentStore, page = 0): Promise<boolean> {
		const written = (store.writeBinary as ReturnType<typeof vi.fn>).mock.calls.filter(([path]) => path === "tagged-sync/attachments/doc-1.pdf");
		const doc = await PDFDocument.load(written.at(-1)![1] as ArrayBuffer);
		const contents = doc.getPage(page).node.Contents();
		const refs = contents instanceof PDFArray ? contents.asArray() : contents ? [contents] : [];
		const ops = refs.map((ref) => inflateSync((doc.context.lookup(ref) as PDFRawStream).contents).toString("latin1")).join("\n");
		return ops.includes("0 G\n") && /h\nS/.test(ops);
	}

	// #319. The switch for the PDF and Actions are two things: either works without the other.
	it("draws the template into the PDF with Notebook background on, whether Actions is on or not, and never without it", async () => {
		for (const actions of [actionsWith(false), ON]) {
			for (const notebookBackground of [true, false, undefined]) {
				const deps = { ...baseDeps(onTemplate("root-form-f"), { sync: "Target" }), ocrBackend: read(), actions, notebookBackground };
				await runSync(deps, EMPTY_SYNC_INDEX);

				expect([await boxDrawn(deps.attachmentStore), await boxDrawn(deps.attachmentStore, 1)]).toEqual([notebookBackground === true, false]);
			}
		}
	});

	it("names a template of the tablet's own that it cannot draw, but only when the PDF should show it", async () => {
		for (const [notebookBackground, own, names] of [[true, "Isometric", ["Isometric"]], [true, "P Checklist", []], [false, "Isometric", []]] as const) {
			const heard: string[] = [];
			const deps = { ...baseDeps(onTemplate("root-form-n", own), { sync: "Target" }), ocrBackend: read(), actions: ON, notebookBackground, onUndrawnTemplate: (name: string) => void heard.push(name) };
			await runSync(deps, EMPTY_SYNC_INDEX);

			expect(heard).toEqual(names);
		}
	});

	// The pages' ink hangs off typed text: after a change of the renderer such a page is read again.
	it("draws the PDF again when the switch moved, with no page read again and the note as it was", async () => {
		const first = { ...baseDeps(onTemplate("root-form-g"), { sync: "Target" }), ocrBackend: scriptedPageBackend(["Eins", "Zwei"]) };
		const data: Parameters<typeof settleNotebookBackground>[0] = { syncIndex: (await runSync(first, EMPTY_SYNC_INDEX)).index, notebookBackground: true };
		const note = await first.noteStore.read(NOTE);
		expect(await boxDrawn(first.attachmentStore)).toBe(false);

		for (const on of [true, false]) {
			data.notebookBackground = on;
			settleNotebookBackground(data, on);
			const again = { ...first, attachmentStore: fakeAttachmentStore(), ocrBackend: read(), notebookBackground: on };
			data.syncIndex = (await runSync(again, data.syncIndex)).index;

			expect(await boxDrawn(again.attachmentStore)).toBe(on);
			expect(again.ocrBackend.recognize).not.toHaveBeenCalled();
			expect(await first.noteStore.read(NOTE)).toBe(note);
			expect(data.syncIndex.rows[KEY].redraw).toBeUndefined();
		}
	});

	it("draws the template on Re-transcribe this note too, and only with Notebook background on", async () => {
		for (const notebookBackground of [true, false]) {
			const first = { ...baseDeps(onTemplate("root-form-h"), { sync: "Target" }), ocrBackend: scriptedPageBackend(["Eins", "Zwei"]) };
			const { index } = await runSync(first, EMPTY_SYNC_INDEX);
			const deps = { api: onTemplate("root-form-h"), noteStore: first.noteStore, attachmentStore: fakeAttachmentStore(), ocrBackend: read(), notebookBackground, now: () => NOW };
			await reTranscribeNote(deps, index.rows[KEY], index);

			expect(await boxDrawn(deps.attachmentStore)).toBe(notebookBackground);
		}
	});

	// Both seen on invented forms with the managed 8B: a tick came back as [✓], and a planner's unused boxes
	// as a row of empty lines, although the prompt asks to leave them out.
	it("takes a box read as [✓] for a ticked one, and leaves boxes with nothing beside them out of the note, now and at the next sync", async () => {
		const page = "## Monday\n- [✓] Holz bestellen\n- [ ]\n- [ ] \n\n## Tuesday\n- [ ] Beton\n- [ ]";
		const deps = { ...baseDeps(onTemplate("root-form-e"), { sync: "Target" }), ocrBackend: scriptedPageBackend([page, "Nur Text"]), actions: ON };
		const first = await runSync(deps, EMPTY_SYNC_INDEX);

		const note = (await deps.noteStore.read(NOTE))!;
		expect(note).toContain(`### ${LINK}\n\n## Monday\n☑ Holz bestellen\n\n## Tuesday\n☐ Beton\n`);
		expect(note).toContain(`## Actions\n- [x] Holz bestellen ${LINK}\n- [ ] Beton ${LINK}\n<!-- tagged-sync:actions-end -->`);

		const later = onTemplate("root-form-e2");
		later.listItems.mockResolvedValue((await later.listItems()).map((entry: Entry) => (entry.id === "doc-1" ? { ...entry, hash: "hash-2" } : entry)));
		await runSync({ ...deps, api: later, ocrBackend: read() }, first.index);
		expect(await deps.noteStore.read(NOTE)).toBe(note);
	});

	// A real checklist: the line beside a ticked printed box came back as "✓ cancel subscription", without the box.
	it("takes a line that starts with a tick for a done task, as a ticked box, unless the tick has a row of its own", async () => {
		const read = async (root: string, signTable: SignRow[]) => {
			const deps = { ...baseDeps(onTemplate(root), { sync: "Target" }), ocrBackend: scriptedPageBackend(["- [ ] Milch\n✓ Abo\n✔ Brot", "Nur Text"]), actions: actionsWith(true, { signTable }) };
			await runSync(deps, EMPTY_SYNC_INDEX);
			return (await deps.noteStore.read(NOTE))!;
		};
		const note = await read("root-form-f", [...DEFAULT_SIGN_TABLE]);
		expect(note).toContain("☐ Milch\n✓ Abo\n✔ Brot");
		expect(note).toContain(`- [ ] Milch ${LINK}\n- [x] Abo ${LINK}\n- [x] Brot ${LINK}\n<!-- tagged-sync:actions-end -->`);

		const own = await read("root-form-g", [...DEFAULT_SIGN_TABLE, { sign: "✓", kind: "open", tag: "#check" }]);
		expect(own).toContain(`- [ ] Abo ${LINK} #check\n`);
		expect(own).toContain(`- [x] Brot ${LINK}\n`);
	});

	describe("a task beside a printed box, known by its ink", () => {
		const square = (x: number, y: number) => ({ type: "path", strokeWidth: 2, data: ["M", x, y, "L", x + 40, y, "L", x + 40, y + 40, "L", x, y + 40, "Z"] });
		/** Boxes beside the lines of two pages, each page with ink of its own. */
		const FORM = JSON.stringify({ items: [...[670, 1110, 1700, 1795].map((y) => square(150, y)), ...[450, 750, 885, 1010].map((y) => square(652, y))] });
		const SIX_LINES = new Uint8Array(readFileSync("./test-fixtures/rmv6/weather-station-page1.rm"));
		const FOUR_LINES = UNANCHORED_PAGE_BYTES;

		/** The form, written on with `ink`; its second page is blank paper. */
		function written(rootHash: string, ink: Uint8Array) {
			const api = onTemplate(rootHash, "Blank", FORM, `hash-${rootHash}`, { ...FIRST, "page-a": `h-${rootHash}` });
			api.raw.getHash.mockImplementation(async ({ id }: ItemRef) => (id === `${TEMPLATE}.template` ? new TextEncoder().encode(FORM) : ink));
			return api;
		}
		/** The six lines as read, the first one as `first`. */
		const six = (first: string, second = "- [ ] order paint") => [first, second, "- [ ] water plants", "- [ ] sweep floor", "Lager", "Hof"].join("\n");

		/** Syncs the form, read as `page`, and ticks its first task in the note. */
		async function ticked(rootHash: string, page: string, task: string) {
			const deps = { ...baseDeps(written(rootHash, SIX_LINES), { sync: "Target" }), ocrBackend: scriptedPageBackend([page, "Text"]), actions: ON };
			const { index } = await runSync(deps, EMPTY_SYNC_INDEX);
			const note = (await deps.noteStore.read(NOTE))!;
			expect(note).toContain(`- [ ] ${task} ${LINK}`);
			await deps.noteStore.write(NOTE, note.replace(`- [ ] ${task} ${LINK}`, `- [x] ${task} ${LINK} ✅ 2026-01-02`));
			const again = async (from: SyncIndex, root: string, page1: string, ink = SIX_LINES) => (await runSync({ ...deps, api: written(root, ink), ocrBackend: scriptedPageBackend([page1]) }, from)).index;
			return { deps, index, again };
		}

		// The case of 2027-01-02: ticked in Todoist, still an empty box on the tablet, and read anew when a
		// line was added below. It came back open, in the note and as a new task in Todoist.
		it("keeps its tick though the box is empty on the tablet and the words and digits are read differently", async () => {
			const { deps, index, again } = await ticked("root-ink-a", six("- [ ] pack boxes for ROOMIC"), "pack boxes for ROOMIC");

			await again(index, "root-ink-a2", six("- [ ] pack boxes on ROOM10"));

			expect(await tasksOf(deps)).toEqual(["- [x] pack boxes on ROOM10 ✅ 2026-01-02", "- [ ] order paint", "- [ ] water plants", "- [ ] sweep floor"]);
		});

		it("is open and a task of its own when its ink is another", async () => {
			const { deps, index, again } = await ticked("root-ink-b", six("- [ ] pack boxes for ROOMIC"), "pack boxes for ROOMIC");

			await again(index, "root-ink-b2", "- [ ] pack boxes on ROOM10\n- [ ] order paint\n- [ ] water plants\n- [ ] sweep floor", FOUR_LINES);

			expect(await tasksOf(deps)).toEqual(["- [ ] pack boxes on ROOM10", "- [ ] order paint", "- [ ] water plants", "- [ ] sweep floor", "- [x] pack boxes for ROOMIC ✅ 2026-01-02"]);
		});

		it("gets its tick back when a reading skipped its line and the next one reads it differently", async () => {
			const { deps, index, again } = await ticked("root-ink-c", six("- [ ] pack boxes for ROOMIC"), "pack boxes for ROOMIC");
			const skipped = await again(index, "root-ink-c2", "- [ ] order paint\n- [ ] water plants\n- [ ] sweep floor\nLager\nHof");
			expect(await tasksOf(deps)).toEqual(["- [ ] order paint", "- [ ] water plants", "- [ ] sweep floor", "- [x] pack boxes for ROOMIC ✅ 2026-01-02"]);

			await again(skipped, "root-ink-c3", six("- [ ] pack boxes on ROOM10"));

			expect(await tasksOf(deps)).toEqual(["- [x] pack boxes on ROOM10 ✅ 2026-01-02", "- [ ] order paint", "- [ ] water plants", "- [ ] sweep floor"]);
		});

		// The reader ran two lines into one and cut another in two: as many lines as written, each a place off.
		it("gives its tick to no line with quite other words", async () => {
			const { deps, index, again } = await ticked("root-ink-d", six("- [ ] pack boxes for ROOMIC"), "pack boxes for ROOMIC");

			await again(index, "root-ink-d2", six("- [ ] call Anna", "- [ ] order paint"));

			expect(await tasksOf(deps)).toEqual(["- [ ] call Anna", "- [ ] order paint", "- [ ] water plants", "- [ ] sweep floor", "- [x] pack boxes for ROOMIC ✅ 2026-01-02"]);
		});
	});

	// The sentences about forms are no part of what a sync records, or every vault would be told that its
	// pages were read with an earlier sign table.
	it("names no page as read with an earlier sign table, neither for the template nor for the two box rows", async () => {
		const table = DEFAULT_SIGN_TABLE.filter((row) => row.sign !== "☐" && row.sign !== "☑");
		const deps = { ...baseDeps(notebook("root-form-d", "hash-1"), { sync: "Target" }), ocrBackend: scriptedPageBackend(["• Holz", "• Beton"]), actions: actionsWith(true, { signTable: table }) };
		const first = await runSync(deps, EMPTY_SYNC_INDEX);

		const later = onTemplate("root-form-d2");
		later.listItems.mockResolvedValue((await later.listItems()).map((entry: Entry) => (entry.id === "doc-1" ? { ...entry, hash: "hash-2" } : entry)));
		await runSync({ ...deps, api: later, ocrBackend: read(), actions: ON }, first.index);

		expect(await deps.noteStore.read(NOTE)).toContain(`## Actions\n- [ ] Holz ${LINK}\n- [ ] Beton ${pageLink(2)}\n<!-- tagged-sync:actions-end -->`);
	});
});

describe("Re-transcribe writes the Actions block (Pro, Actions spec ticket 11)", () => {
	const KEY = notebookSyncKey("doc-1", "sync");
	const THREE = { "page-a": "h-a", "page-b": "h-b", "page-c": "h-c" };
	const ON = actionsWith(actionsOn(true, PRO));

	/** The notebook synced once with `actions`: by default with Actions off, as before it was first on. */
	async function syncedWith(rootHash: string, answers: (string | null)[], pages: Record<string, string> = FIRST, actions = actionsWith(false)) {
		const deps = { ...baseDeps(notebook(rootHash, "hash-1", pages), { sync: "Target" }), ocrBackend: scriptedPageBackend(answers), actions };
		return { deps, index: (await runSync(deps, EMPTY_SYNC_INDEX)).index };
	}

	/** What a re-transcribe of the notebook as it stands on the tablet takes, with Actions on for a Pro vault. */
	function reTranscribing(noteStore: NoteStore, rootHash: string, answers: (string | null)[], pages: Record<string, string> = FIRST) {
		return { api: notebook(rootHash, "hash-1", pages), noteStore, attachmentStore: fakeAttachmentStore(), ocrBackend: scriptedPageBackend(answers), actions: ON, now: () => NOW };
	}

	// The block's own advice, end to end: pages read while Actions was off are named, the user runs the
	// command, and the block then lists the pages as read again, without the line.
	it("lists the new reading and drops the line about pages read while Actions was off, after Re-transcribe this note", async () => {
		const first = await syncedWith("root-retx-a", ["• Fundament ausmessen", "• Schalung bestellen", "Nur Text"], THREE);
		const later = { ...THREE, "page-c": "h-c2" };
		const on = { ...first.deps, api: notebook("root-retx-a2", "hash-2", later), ocrBackend: scriptedPageBackend(["• Holz bestellen"]), actions: ON };
		const second = await runSync(on, first.index);
		expect(await first.deps.noteStore.read(NOTE)).toContain("Pages 1–2 were read while Actions was off. Run Re-transcribe this note.");

		const deps = reTranscribing(first.deps.noteStore, "root-retx-a2", ["• Fundament genau ausmessen", "• Schalung bestellen", "• Holz bestellen"], later);
		const { outcome, index } = await reTranscribeNote(deps, second.index.rows[KEY], second.index);

		expect(outcome).toBe("written");
		expect((deps.ocrBackend.recognize as ReturnType<typeof vi.fn>).mock.calls[0].slice(2)).toEqual(["page", { actions: true }]);
		expect(await first.deps.noteStore.read(NOTE)).toContain(
			`<!-- tagged-sync:actions -->\n## Actions\n- [ ] Fundament genau ausmessen ${pageLink(1)}\n- [ ] Schalung bestellen ${pageLink(2)}\n- [ ] Holz bestellen ${pageLink(3)}\n<!-- tagged-sync:actions-end -->`,
		);
		expect(Object.keys(index.rows[KEY].pagePrompts ?? {})).toEqual(["page-a", "page-b", "page-c"]);
	});

	// One writer: the re-transcribed note is what a sync of the same pages writes, row and all, and the next
	// sync reads it as the plugin's own work. Both ways: a note gaining its first block, and one losing it.
	it("writes the note a fresh sync of the same pages writes, and the next sync does not count it as edited", async () => {
		const signed = ["• Fundament ausmessen", "Nur Text"];
		const first = await syncedWith("root-retx-b", signed);
		expect(await first.deps.noteStore.read(NOTE)).not.toContain("tagged-sync:actions");

		const { index } = await reTranscribeNote(reTranscribing(first.deps.noteStore, "root-retx-b", signed), first.index.rows[KEY], first.index);
		const fresh = await syncedWith("root-retx-b", signed, FIRST, ON);

		expect(await first.deps.noteStore.read(NOTE)).toBe(await fresh.deps.noteStore.read(NOTE));
		const { blockHash, pagePrompts, firstSeen, yearAnchor } = fresh.index.rows[KEY];
		expect(index.rows[KEY]).toMatchObject({ blockHash, pagePrompts, firstSeen });
		expect(index.rows[KEY].yearAnchor).toBe(yearAnchor);
		const next = await runSync({ ...first.deps, api: notebook("root-retx-b2", "hash-2", INKED), ocrBackend: scriptedPageBackend(["• Fundament ausmessen\n• Holz bestellen"]), actions: ON }, index);
		expect(next.editedNotesSkipped).toBe(0);
		expect(await first.deps.noteStore.read(NOTE)).toContain(`- [ ] Holz bestellen ${LINK}\n`);

		// The new reading holds no task: the block and the callout's line about it go, as a sync drops them.
		const unsigned = ["Fundament ausmessen", "Nur Text"];
		const { index: after } = await reTranscribeNote(reTranscribing(first.deps.noteStore, "root-retx-b2", unsigned, INKED), next.index.rows[KEY], next.index);
		const plain = await syncedWith("root-retx-b3", unsigned, INKED, ON);
		expect(await first.deps.noteStore.read(NOTE)).toBe(await plain.deps.noteStore.read(NOTE));
		expect(after.rows[KEY].blockHash).toBe(plain.index.rows[KEY].blockHash);
	});

	// The same with everything a block can carry: a tick and its done date, a due date, a heading and a sign
	// of the user's own. A fresh sync writes no tick, so its note gets the same tick by hand.
	it("writes the note a fresh sync writes with a tick, a due date, a custom heading and a sign of the user's own", async () => {
		const custom = actionsWith(actionsOn(true, PRO), { heading: "Aufgaben", signTable: [...DEFAULT_SIGN_TABLE, { sign: "!", kind: "open", tag: "#wichtig" }] });
		const answers = ["• Fundament ausmessen bis Fr\n! Statiker anrufen\n• Schalung bestellen", "Nur Text"];
		const ticked = (note: string | null) => note!.replace(`- [ ] Schalung bestellen ${LINK}\n`, `- [x] Schalung bestellen ${LINK} ✅ 2026-01-02\n`);
		const first = await syncedWith("root-retx-g", answers, FIRST, custom);
		await first.deps.noteStore.write(NOTE, ticked(await first.deps.noteStore.read(NOTE)));

		// Four days later: "Fr" still counts from the day the page was first seen, Thursday 1 January.
		const later = { ...reTranscribing(first.deps.noteStore, "root-retx-g", answers), actions: custom, now: () => "2026-01-05T12:00:00.000Z" };
		const { index } = await reTranscribeNote(later, first.index.rows[KEY], first.index);
		const fresh = await syncedWith("root-retx-g", answers, FIRST, custom);

		const note = (await first.deps.noteStore.read(NOTE))!;
		expect(note).toBe(ticked(await fresh.deps.noteStore.read(NOTE)));
		expect(note).toContain(
			`## Aufgaben\n- [ ] Fundament ausmessen bis Fr ${LINK} 📅 2026-01-02\n- [ ] Statiker anrufen ${LINK} #wichtig\n- [x] Schalung bestellen ${LINK} ✅ 2026-01-02\n`,
		);
		expect(index.rows[KEY].blockHash).toBe(fresh.index.rows[KEY].blockHash);
	});

	// And a note whose Actions stopped: the block stays as last written, with the line saying since when.
	it("writes the note a sync of the same pages writes once Actions has stopped for it", async () => {
		const ended = actionsWith(actionsOn(true, { tier: "free", reason: "trial-ended" }));
		const before = ["• Fundament ausmessen\n• Holz bestellen", "Nur Text"];
		const later = "• Fundament ausmessen\n• Holz bestellen\n• Schalung bauen";
		const retranscribed = await syncedWith("root-retx-h", before, FIRST, ON);
		const synced = await syncedWith("root-retx-h", before, FIRST, ON);

		const { index } = await reTranscribeNote({ ...reTranscribing(retranscribed.deps.noteStore, "root-retx-h2", [later, "Nur Text"], INKED), actions: ended }, retranscribed.index.rows[KEY], retranscribed.index);
		const sync = await runSync({ ...synced.deps, api: notebook("root-retx-h2", "hash-2", INKED), ocrBackend: scriptedPageBackend([later]), actions: ended }, synced.index);

		const note = (await retranscribed.deps.noteStore.read(NOTE))!;
		expect(note).toBe(await synced.deps.noteStore.read(NOTE));
		expect(note).toContain(`## Actions\nActions stopped updating on 2026-01-01.\n- [ ] Fundament ausmessen ${LINK}\n- [ ] Holz bestellen ${LINK}\n`);
		expect(index.rows[KEY].blockHash).toBe(sync.index.rows[KEY].blockHash);
	});

	// Re-transcribe this note also runs on a note edited by hand, and finds the block by its markers wherever
	// the edit left it. Three shapes: a block above the embed, where notes written before the block moved
	// down have it; text where no block is yet; and text above the callout, where neither markers nor
	// callout can be found.
	describe("on a note edited by hand", () => {
		const OWN = "My own line.\n\n";
		const again = ["• Fundament genau ausmessen", "Nur Text"];
		const BLOCK_AT_END = `<!-- tagged-sync:actions -->\n## Actions\n- [ ] Fundament genau ausmessen ${LINK}\n<!-- tagged-sync:actions-end -->\n<!-- tagged-sync:end -->`;

		it("moves a block that stands above the embed to the end, and keeps the text written beside it", async () => {
			const first = await syncedWith("root-retx-i", ["• Fundament ausmessen", "Nur Text"], FIRST, ON);
			const synced = (await first.deps.noteStore.read(NOTE))!;
			const block = synced.slice(synced.indexOf("<!-- tagged-sync:actions -->"), synced.indexOf("<!-- tagged-sync:actions-end -->") + "<!-- tagged-sync:actions-end -->".length);
			// The layout before the move, with the callout of 1.13.0, and a line of the user's own under the block.
			const before = synced
				.replace(`${block}\n`, "")
				.replace("\n\n![[", `\n\n${block}\n\n${OWN}![[`)
				.replace("Under Actions you can tick, reword and reschedule tasks.", "Ticking a task under Actions is safe.");
			await first.deps.noteStore.write(NOTE, before);

			await reTranscribeNote(reTranscribing(first.deps.noteStore, "root-retx-i", again), first.index.rows[KEY], first.index);

			const note = (await first.deps.noteStore.read(NOTE))!;
			expect(note.split("<!-- tagged-sync:actions -->")).toHaveLength(2);
			expect(note).toContain(`> Under Actions you can tick, reword and reschedule tasks. Any other edit stops updates.\n\n${OWN}![[`);
			expect(note).not.toContain("Ticking a task");
			expect(note).toContain(BLOCK_AT_END);
		});

		it("puts a new block last in the managed block when the note has none", async () => {
			const first = await syncedWith("root-retx-j", ["• Fundament ausmessen", "Nur Text"]);
			await first.deps.noteStore.write(NOTE, (await first.deps.noteStore.read(NOTE))!.replace("\n\n![[", `\n\n${OWN}![[`));

			await reTranscribeNote(reTranscribing(first.deps.noteStore, "root-retx-j", again), first.index.rows[KEY], first.index);

			const note = (await first.deps.noteStore.read(NOTE))!;
			expect(note).toContain(`> Under Actions you can tick, reword and reschedule tasks. Any other edit stops updates.\n\n${OWN}![[`);
			expect(note).toContain(`Nur Text\n${BLOCK_AT_END}`);
		});

		// Nowhere to put a block: the transcript is rewritten as before Actions, and the pages stay read while
		// Actions was off, so a block written later still says to run Re-transcribe this note.
		it("rewrites only the transcript, read as without Actions, when neither the markers nor the callout are found", async () => {
			const first = await syncedWith("root-retx-k", ["• Fundament ausmessen", "Nur Text"]);
			await first.deps.noteStore.write(NOTE, `${OWN}${(await first.deps.noteStore.read(NOTE))!}`);

			const deps = reTranscribing(first.deps.noteStore, "root-retx-k", again);
			const { outcome, index } = await reTranscribeNote(deps, first.index.rows[KEY], first.index);

			expect(outcome).toBe("written");
			const note = (await first.deps.noteStore.read(NOTE))!;
			expect(note).toContain("• Fundament genau ausmessen");
			expect(note).not.toContain("tagged-sync:actions");
			expect(note).not.toContain("Ticking a task");
			expect((deps.ocrBackend.recognize as ReturnType<typeof vi.fn>).mock.calls[0].slice(2)).toEqual(["page", { actions: false }]);
			expect(index.rows[KEY].pagePrompts).toBeUndefined();
		});

		// The dialog in front of a hand-edited note says what the run rewrites: the Actions list too, where it
		// writes one, and not where the note has no place for it.
		it("tells the dialog whether the run rewrites the Actions list", async () => {
			const placed = await syncedWith("root-retx-l", ["• Fundament ausmessen", "Nur Text"], FIRST, ON);
			await placed.deps.noteStore.write(NOTE, (await placed.deps.noteStore.read(NOTE))!.replace("\n\n![[", `\n\n${OWN}![[`));
			const nowhere = await syncedWith("root-retx-m", ["• Fundament ausmessen", "Nur Text"]);
			await nowhere.deps.noteStore.write(NOTE, `${OWN}${(await nowhere.deps.noteStore.read(NOTE))!}`);
			const asked: unknown[] = [];
			const confirm = async (question: unknown) => asked.push(question) === 0;

			await reTranscribeNote({ ...reTranscribing(placed.deps.noteStore, "root-retx-l", again), confirm }, placed.index.rows[KEY], placed.index);
			await reTranscribeNote({ ...reTranscribing(nowhere.deps.noteStore, "root-retx-m", again), confirm }, nowhere.index.rows[KEY], nowhere.index);

			expect(asked).toEqual([
				{ pageCount: 2, handEdited: true, rewritesActions: true },
				{ pageCount: 2, handEdited: true, rewritesActions: false },
			]);
		});
	});

	it("keeps a task ticked in Obsidian through Re-transcribe this note", async () => {
		const page = "• Fundament ausmessen\n• Schalung bestellen";
		const first = await syncedWith("root-retx-c", [page, "Nur Text"], FIRST, ON);
		const ticked = (await first.deps.noteStore.read(NOTE))!.replace(`- [ ] Fundament ausmessen ${LINK}`, `- [x] Fundament ausmessen ${LINK} ✅ 2027-01-08`);
		await first.deps.noteStore.write(NOTE, ticked);

		const { outcome } = await reTranscribeNote(reTranscribing(first.deps.noteStore, "root-retx-c", [page, "Nur Text"]), first.index.rows[KEY], first.index);

		expect(outcome).toBe("written");
		expect(await first.deps.noteStore.read(NOTE)).toContain(`## Actions\n- [x] Fundament ausmessen ${LINK} ✅ 2027-01-08\n- [ ] Schalung bestellen ${LINK}\n<!-- tagged-sync:actions-end -->`);
	});

	// A page the reader could not read again keeps its earlier text, as today, and the prompt it was read
	// with: still read while Actions was off, so the block keeps naming it.
	it("keeps naming a page as read while Actions was off when it could not be read again", async () => {
		const first = await syncedWith("root-retx-d", ["• Fundament ausmessen", "• Schalung bestellen", "Nur Text"], THREE);

		const deps = reTranscribing(first.deps.noteStore, "root-retx-d", ["• Fundament ausmessen", null, "Nur Text"], THREE);
		const { outcome, unreadPages, index } = await reTranscribeNote(deps, first.index.rows[KEY], first.index);

		expect([outcome, unreadPages]).toEqual(["written", 1]);
		const note = (await first.deps.noteStore.read(NOTE))!;
		expect(note).toContain(`## Actions\n- [ ] Fundament ausmessen ${pageLink(1)}\n\nPage 2 was read while Actions was off. Run Re-transcribe this note.\n<!-- tagged-sync:actions-end -->`);
		expect(note).toContain("• Schalung bestellen");
		expect(Object.keys(index.rows[KEY].pagePrompts ?? {})).toEqual(["page-a", "page-c"]);
	});

	// Every handwritten note gets the block, a tagged page's too. A PDF's note is left to the sync that
	// follows; with Actions off, one without a digest is read here as before, with today's prompt.
	it("writes the block in every handwritten note of Re-transcribe all synced notes, and leaves PDFs to the sync", async () => {
		const tagged = () =>
			fakeApi({
				rootHash: "root-retx-e",
				entries: [documentEntry({ hash: "hash-1", visibleName: "Notebook", tags: [{ name: "sync", timestamp: 0 }] })],
				contentById: { "doc-1": documentContent({ cPages: cPages(["page-a", "page-b"]), pageTags: [{ name: "todo", timestamp: 0, pageId: "page-b" }] }) },
				pageHashesByDoc: { "doc-1": FIRST },
			});
		const answers = ["• Fundament ausmessen", "• Schalung bestellen"];
		const off = { ...baseDeps(tagged(), { sync: "Target", todo: "Todo" }), ocrBackend: scriptedPageBackend(answers), actions: actionsWith(false) };
		const first = await runSync(off, EMPTY_SYNC_INDEX);

		const result = await reTranscribeAll({ ...reTranscribing(off.noteStore, "root-retx-e", answers), api: tagged() }, first.index);

		expect(result.updated).toBe(2);
		expect(await off.noteStore.read(NOTE)).toContain(`## Actions\n- [ ] Fundament ausmessen ${pageLink(1)}\n- [ ] Schalung bestellen ${pageLink(2)}\n<!-- tagged-sync:actions-end -->`);
		const pageNote = first.index.rows[pageSyncKey("doc-1", "page-b", "todo")].notePath;
		// The scripted reader answers the one page it is sent with its first answer.
		expect(await off.noteStore.read(pageNote)).toContain(`## Actions\n- [ ] Fundament ausmessen [[tagged-sync/attachments/doc-1-page-b.pdf#page=1|Page 2]]\n<!-- tagged-sync:actions-end -->`);

		const book = async (marginNotes: boolean, actions: ActionsSettings) => {
			const api = fakeApi({
				rootHash: "root-retx-e-pdf",
				entries: [documentEntry({ fileType: "pdf", visibleName: "Book", tags: [{ name: "sync", timestamp: 0 }] })],
				contentById: { "doc-1": documentContent({ fileType: "pdf", pageCount: 2, cPages: cPagesWith([{ id: "p0", redir: 0 }, { id: "p1", redir: 1 }]) }) },
				sourcePdfByDoc: { "doc-1": await makeSourcePdf([[100, 100], [200, 200]]) },
				pageHashesByDoc: { "doc-1": { p1: "anno-hash" } },
			});
			const deps = { ...baseDeps(api, { sync: "Target" }), ocrBackend: scriptedPageBackend(["• am Rand"]), marginNotes, actions };
			const { index } = await runSync(deps, EMPTY_SYNC_INDEX);
			const path = index.rows[KEY].notePath;
			const before = (await deps.noteStore.read(path))!;
			const again = { ...reTranscribing(deps.noteStore, "root-retx-e-pdf", ["• am Rand"]), api, actions };
			const { updated, digestRowKeys } = await reTranscribeAll(again, index);
			return { updated, digestRowKeys, before, after: (await deps.noteStore.read(path))!, calls: (again.ocrBackend.recognize as ReturnType<typeof vi.fn>).mock.calls };
		};
		for (const [marginNotes, actions] of [[true, ON], [false, ON], [true, actionsWith(false)]] as const) {
			const left = await book(marginNotes, actions);
			expect(left.before.includes("## Digest")).toBe(marginNotes);
			expect([left.updated, left.digestRowKeys, left.after, left.calls.length]).toEqual([0, [KEY], left.before, 0]);
		}
		const flat = await book(false, actionsWith(false));
		expect([flat.updated, flat.digestRowKeys]).toEqual([1, []]);
		expect(flat.calls.map((call) => call.slice(2))).toEqual([["page", { actions: false }]]);
		expect(flat.after).not.toContain("tagged-sync:actions");
	});

	// The re-read the switch-on question offers (the user's option A): handwritten notes only, and none
	// edited by hand. The question quotes the pages it would read, counted from the vault alone.
	it("reads again only the handwritten notes not edited by hand when asked on switching on, and counts their pages", async () => {
		const api = async () =>
			fakeApi({
				rootHash: "root-retx-f",
				entries: [
					documentEntry({ hash: "hash-1", visibleName: "Notebook", tags: [{ name: "sync", timestamp: 0 }] }),
					documentEntry({ id: "doc-2", hash: "hash-2", fileType: "pdf", visibleName: "Book", tags: [{ name: "sync", timestamp: 0 }] }),
				],
				contentById: {
					"doc-1": documentContent({ cPages: cPages(["page-a", "page-b"]), pageTags: [{ name: "todo", timestamp: 0, pageId: "page-b" }] }),
					"doc-2": documentContent({ fileType: "pdf", pageCount: 1, cPages: cPagesWith([{ id: "p0", redir: 0 }]) }),
				},
				sourcePdfByDoc: { "doc-2": await makeSourcePdf([[100, 100]]) },
				pageHashesByDoc: { "doc-1": FIRST, "doc-2": { p0: "anno-hash" } },
			});
		const answers = ["• Fundament ausmessen", "• Schalung bestellen"];
		const off = { ...baseDeps(await api(), { sync: "Target", todo: "Todo" }), ocrBackend: scriptedPageBackend(answers), marginNotes: false, actions: actionsWith(false) };
		const first = await runSync(off, EMPTY_SYNC_INDEX);
		const pageNote = first.index.rows[pageSyncKey("doc-1", "page-b", "todo")].notePath;
		const edited = (await off.noteStore.read(pageNote))!.replace("## Transcript\n", "## Transcript\ncorrected by hand\n");
		await off.noteStore.write(pageNote, edited);
		const pdfNote = first.index.rows[notebookSyncKey("doc-2", "sync")].notePath;
		const pdfBefore = await off.noteStore.read(pdfNote);

		const plan = await planActionsReRead(first.index, off.noteStore, ON);
		expect([...plan.syncKeys]).toEqual([KEY]);
		expect(plan.pages).toBe(2);

		const totals: number[] = [];
		const reading = await api();
		const deps = { ...reTranscribing(off.noteStore, "root-retx-f", answers), api: reading, reRead: plan, onProgress: (progress: SyncProgress) => progress.phase === "working" && totals.push(progress.total) };
		const result = await reTranscribeAll(deps, first.index);

		expect(result.updated).toBe(1);
		// Counted out before anything is fetched: a library of PDFs costs no download.
		expect(reading.getContent.mock.calls.map(([ref]) => (ref as { id: string }).id)).not.toContain("doc-2");
		// Left out, not forgotten: the next sync still knows both notes.
		expect(result.index.rows[pageSyncKey("doc-1", "page-b", "todo")]).toEqual(first.index.rows[pageSyncKey("doc-1", "page-b", "todo")]);
		expect(result.index.rows[notebookSyncKey("doc-2", "sync")]).toEqual(first.index.rows[notebookSyncKey("doc-2", "sync")]);
		expect(await off.noteStore.read(NOTE)).toContain(`## Actions\n- [ ] Fundament ausmessen ${pageLink(1)}\n- [ ] Schalung bestellen ${pageLink(2)}\n`);
		expect(await off.noteStore.read(pageNote)).toBe(edited);
		expect(await off.noteStore.read(pdfNote)).toBe(pdfBefore);
		expect(new Set(totals)).toEqual(new Set([2]));
	});

	// The count is what the re-read reads: a notebook's pages, as its row records them, however the reader
	// wrote its transcript. One that returned the whole notebook as one piece wrote no page headings.
	it("counts a notebook's pages from its row, not from the headings of its transcript", async () => {
		const deps = { ...baseDeps(notebook("root-plan-a", "hash-1", THREE), { sync: "Target" }), ocrBackend: fakeOcrBackend({ status: "ok", text: "• Fundament ausmessen", confidence: null }), actions: actionsWith(false) };
		const { index } = await runSync(deps, EMPTY_SYNC_INDEX);
		expect(await deps.noteStore.read(NOTE)).not.toContain("|Page 2]]");

		expect((await planActionsReRead(index, deps.noteStore, ON)).pages).toBe(3);
	});

	// A row from before first-seen days that names no page read: its transcript's page headings are what is
	// left to count. A transcript in one piece has none, and counts as one page.
	it("counts a row that names no page from its transcript's headings, and as one page without any", async () => {
		const legacy = (index: SyncIndex): SyncIndex => ({ ...index, rows: { [KEY]: { ...index.rows[KEY], firstSeen: undefined, transcribedPages: undefined } } });
		const headed = await syncedWith("root-plan-d", ["• Fundament ausmessen", "• Schalung bestellen", "Nur Text"], THREE);
		const flat = { ...baseDeps(notebook("root-plan-e", "hash-1", THREE), { sync: "Target" }), ocrBackend: fakeOcrBackend({ status: "ok", text: "• Fundament ausmessen", confidence: null }), actions: actionsWith(false) };
		const { index: flatIndex } = await runSync(flat, EMPTY_SYNC_INDEX);

		expect((await planActionsReRead(legacy(headed.index), headed.deps.noteStore, ON)).pages).toBe(3);
		expect((await planActionsReRead(legacy(flatIndex), flat.noteStore, ON)).pages).toBe(1);
	});

	// The per-page prompt record says which pages need a re-read: a note whose pages were all read with the
	// current prompt is neither counted nor read again; a new sign in the table changes the prompt. A note
	// edited by hand while the question was open is skipped, as the question said.
	it("counts and reads again only the notes with a page not read with the current prompt", async () => {
		const answers = ["• Fundament ausmessen", "Nur Text"];
		const read = await syncedWith("root-plan-b", answers, FIRST, ON);
		const signed = actionsWith(actionsOn(true, PRO), { signTable: [...DEFAULT_SIGN_TABLE, { sign: "!", kind: "open", tag: "#wichtig" }] });

		const current = await planActionsReRead(read.index, read.deps.noteStore, ON);
		expect([current.syncKeys.size, current.pages]).toEqual([0, 0]);
		const plan = await planActionsReRead(read.index, read.deps.noteStore, signed);
		expect([[...plan.syncKeys], plan.pages]).toEqual([[KEY], 2]);

		const edited = (await read.deps.noteStore.read(NOTE))!.replace("## Transcript\n", "## Transcript\ncorrected by hand\n");
		await read.deps.noteStore.write(NOTE, edited);
		const deps = { ...reTranscribing(read.deps.noteStore, "root-plan-b", answers), actions: signed, reRead: plan };
		const result = await reTranscribeAll(deps, read.index);
		expect(result.updated).toBe(0);
		expect(deps.ocrBackend.recognize).not.toHaveBeenCalled();
		expect(await read.deps.noteStore.read(NOTE)).toBe(edited);
	});

	// A note with no place for an Actions block would be read again for nothing: the block is never
	// written there, and on a cloud reader each page costs the user money. Two such notes, neither edited by
	// hand as far as its row can tell: one from before 1.1.0 without the callout, and one with text above
	// its callout whose row predates block hashes.
	it("neither counts nor reads again on switching on a note with no place for an Actions block", async () => {
		const notebookEntry = (id: string, visibleName: string) => documentEntry({ id, hash: `hash-${id}`, visibleName, tags: [{ name: "sync", timestamp: 0 }] });
		const api = () =>
			fakeApi({
				rootHash: "root-plan-g",
				entries: [notebookEntry("doc-1", "Notebook"), notebookEntry("doc-2", "Diary"), notebookEntry("doc-3", "Journal")],
				contentById: { "doc-1": documentContent({ cPages: cPages(["page-a", "page-b"]) }), "doc-2": documentContent({ cPages: cPages(["page-c"]) }), "doc-3": documentContent({ cPages: cPages(["page-d"]) }) },
				pageHashesByDoc: { "doc-1": FIRST, "doc-2": { "page-c": "h-c" }, "doc-3": { "page-d": "h-d" } },
			});
		const answers = ["• Fundament ausmessen", "Nur Text"];
		const off = { ...baseDeps(api(), { sync: "Target" }), ocrBackend: scriptedPageBackend(answers), actions: actionsWith(false) };
		const first = await runSync(off, EMPTY_SYNC_INDEX);
		const [diary, journal] = [notebookSyncKey("doc-2", "sync"), notebookSyncKey("doc-3", "sync")];
		const rows = { ...first.index.rows };

		const diaryPath = rows[diary].notePath;
		const withoutCallout = (await off.noteStore.read(diaryPath))!.replace(/\n(?:>[^\n]*\n)+\n/, "\n");
		await off.noteStore.write(diaryPath, withoutCallout);
		rows[diary] = { ...rows[diary], blockHash: blockHashOf(extractManagedBlock(withoutCallout)!) };
		const journalPath = rows[journal].notePath;
		const textAbove = (await off.noteStore.read(journalPath))!.replace(/\n> /, "\nMy own line.\n\n> ");
		await off.noteStore.write(journalPath, textAbove);
		rows[journal] = { ...rows[journal], blockHash: undefined };
		const index = { ...first.index, rows };

		const plan = await planActionsReRead(index, off.noteStore, ON);
		expect([[...plan.syncKeys], plan.pages]).toEqual([[KEY], 2]);

		const reading = api();
		const deps = { ...reTranscribing(off.noteStore, "root-plan-g", answers), api: reading, reRead: plan };
		const result = await reTranscribeAll(deps, index);

		expect(result.updated).toBe(1);
		const fetched = reading.getContent.mock.calls.map(([ref]) => (ref as { id: string }).id);
		expect(fetched).not.toContain("doc-2");
		expect(fetched).not.toContain("doc-3");
		expect(deps.ocrBackend.recognize).toHaveBeenCalledTimes(1);
		expect(await off.noteStore.read(diaryPath)).toBe(withoutCallout);
		expect(await off.noteStore.read(journalPath)).toBe(textAbove);
	});

	// A PDF's row written before 1.5.0 carries no source page count, so the vault alone cannot tell it from a
	// one-page notebook's. The run asks the document itself, as the sync does, and reads no PDF again.
	it("reads no PDF again on switching on, though its row carries no source page count", async () => {
		const api = async () =>
			fakeApi({
				rootHash: "root-plan-c",
				entries: [
					documentEntry({ hash: "hash-1", visibleName: "Notebook", tags: [{ name: "sync", timestamp: 0 }] }),
					documentEntry({ id: "doc-2", hash: "hash-2", fileType: "pdf", visibleName: "Book", tags: [{ name: "sync", timestamp: 0 }] }),
				],
				contentById: {
					"doc-1": documentContent({ cPages: cPages(["page-a", "page-b"]) }),
					"doc-2": documentContent({ fileType: "pdf", pageCount: 1, cPages: cPagesWith([{ id: "p0", redir: 0 }]) }),
				},
				sourcePdfByDoc: { "doc-2": await makeSourcePdf([[100, 100]]) },
				pageHashesByDoc: { "doc-1": FIRST, "doc-2": { p0: "anno-hash" } },
			});
		const answers = ["• Fundament ausmessen", "Nur Text"];
		const off = { ...baseDeps(await api(), { sync: "Target" }), ocrBackend: scriptedPageBackend(answers), marginNotes: false, actions: actionsWith(false) };
		const first = await runSync(off, EMPTY_SYNC_INDEX);
		const pdfKey = notebookSyncKey("doc-2", "sync");
		const legacy = { ...first.index, rows: { ...first.index.rows, [pdfKey]: { ...first.index.rows[pdfKey], sourcePageCount: undefined } } };

		// The vault alone counts it, as one page.
		const plan = await planActionsReRead(legacy, off.noteStore, ON);
		expect([[...plan.syncKeys], plan.pages]).toEqual([[KEY, pdfKey], 3]);

		const reading = await api();
		const deps = { ...reTranscribing(off.noteStore, "root-plan-c", answers), api: reading, reRead: plan };
		const result = await reTranscribeAll(deps, legacy);

		expect(result.updated).toBe(1);
		expect(deps.ocrBackend.recognize).toHaveBeenCalledTimes(1);
		expect(reading.getPdf).not.toHaveBeenCalled();
		expect(result.index.rows[pdfKey]).toEqual(legacy.rows[pdfKey]);
	});
});

describe("Faults the review of the Actions pull request found (#305)", () => {
	const KEY = notebookSyncKey("doc-1", "sync");
	const ON = actionsWith(actionsOn(true, PRO));
	const TICK = " ✅ 2027-01-08";

	async function syncedOnce(rootHash: string, answers: (string | null)[], actions = ON, pages: Record<string, string> = FIRST) {
		const deps = { ...baseDeps(notebook(rootHash, "hash-1", pages), { sync: "Target" }), ocrBackend: scriptedPageBackend(answers), actions };
		return { deps, index: (await runSync(deps, EMPTY_SYNC_INDEX)).index };
	}

	async function edit(store: NoteStore, from: string, to: string): Promise<void> {
		const note = (await store.read(NOTE))!;
		expect(note).toContain(from);
		await store.write(NOTE, note.replace(from, to));
	}

	/** The block's lines between its heading and its end marker; [] for a note without a block. */
	async function block(store: NoteStore): Promise<string[]> {
		const found = /<!-- tagged-sync:actions -->\n## Actions\n([\s\S]*?)\n<!-- tagged-sync:actions-end -->/.exec((await store.read(NOTE)) ?? "");
		return found === null ? [] : found[1].split("\n");
	}

	function reTranscribing(noteStore: NoteStore, rootHash: string, ocrBackend: OcrBackend, actions = ON) {
		return { api: notebook(rootHash, "hash-1"), noteStore, attachmentStore: fakeAttachmentStore(), ocrBackend, actions, now: () => NOW };
	}

	/** A reader during whose work the user edits the note in Obsidian. */
	function readerWhile(during: () => Promise<void>, answers: string[]): OcrBackend {
		const reader = scriptedPageBackend(answers);
		const recognize = reader.recognize.bind(reader);
		return {
			...reader,
			recognize: async (...asked) => {
				await during();
				return recognize(...asked);
			},
		};
	}

	// A note gone from the vault holds no task line, which is not the user deleting each of them.
	it("lists the tasks again when a note deleted by hand is written again", async () => {
		const answers = ["• Fundament ausmessen\n• Holz bestellen", "Nur Text"];
		const { deps, index } = await syncedOnce("root-fault-a", answers);
		await deps.noteStore.move(NOTE, "Trash/Notebook.md");

		const again = await runSync({ ...deps, api: notebook("root-fault-a2", "hash-1"), ocrBackend: scriptedPageBackend(answers) }, index);

		expect(await block(deps.noteStore)).toEqual([`- [ ] Fundament ausmessen ${LINK}`, `- [ ] Holz bestellen ${LINK}`]);
		expect(again.index.rows[KEY].deletedTasks).toBeUndefined();
	});

	it("keeps a tick made while Re-transcribe reads the note's pages", async () => {
		const answers = ["• Fundament ausmessen", "Nur Text"];
		const { deps, index } = await syncedOnce("root-fault-b", answers);
		const ticking = readerWhile(() => edit(deps.noteStore, `- [ ] Fundament ausmessen ${LINK}\n`, `- [x] Fundament ausmessen ${LINK}${TICK}\n`), answers);

		await reTranscribeNote(reTranscribing(deps.noteStore, "root-fault-b", ticking), index.rows[KEY], index);

		expect(await block(deps.noteStore)).toEqual([`- [x] Fundament ausmessen ${LINK}${TICK}`]);
	});

	// The question on switching Actions on says that notes edited by hand are skipped; the run can take long.
	it("leaves a note alone that is edited while the re-read on switching on reads its pages", async () => {
		const { deps, index } = await syncedOnce("root-fault-c", ["• Fundament ausmessen", "Nur Text"], actionsWith(false));
		const reRead = await planActionsReRead(index, deps.noteStore, ON);
		const editing = readerWhile(() => edit(deps.noteStore, "Nur Text", "Mein eigener Text"), ["• Fundament ausmessen", "Nur Text"]);

		const result = await reTranscribeAll({ ...reTranscribing(deps.noteStore, "root-fault-c", editing), reRead }, index);

		expect(result.updated).toBe(0);
		expect(await deps.noteStore.read(NOTE)).toContain("Mein eigener Text");
		expect(result.index.rows[KEY]).toEqual(index.rows[KEY]);
	});

	// The number in the link of a deleted page is another page's sooner or later, so the kept line has none.
	it("gives the tick of a deleted page to no page added later, and keeps the ticked line without its link", async () => {
		const three = { "page-a": "h-a", "page-b": "h-b", "page-c": "h-c" };
		const { deps, index } = await syncedOnce("root-fault-d", ["Nur Text", "Auch Text", "• Wochenbericht schicken"], ON, three);
		await edit(deps.noteStore, `- [ ] Wochenbericht schicken ${pageLink(3)}\n`, `- [x] Wochenbericht schicken ${pageLink(3)}${TICK}\n`);
		const removed = await runSync({ ...deps, api: notebook("root-fault-d2", "hash-2"), ocrBackend: scriptedPageBackend([]) }, index);
		expect(await block(deps.noteStore)).toEqual([`- [x] Wochenbericht schicken${TICK}`]);

		const added = { "page-a": "h-a", "page-b": "h-b", "page-d": "h-d" };
		const later = await runSync({ ...deps, api: notebook("root-fault-d3", "hash-3", added), ocrBackend: scriptedPageBackend(["• Wochenbericht schicken"]) }, removed.index);
		expect(await block(deps.noteStore)).toEqual([`- [ ] Wochenbericht schicken ${pageLink(3)}`, `- [x] Wochenbericht schicken${TICK}`]);

		// Deleting the kept line hides nothing, and is no edit.
		await edit(deps.noteStore, `- [x] Wochenbericht schicken${TICK}\n`, "");
		const last = await runSync({ ...deps, api: notebook("root-fault-d4", "hash-4", { ...added, "page-d": "h-d2" }), ocrBackend: scriptedPageBackend(["• Wochenbericht schicken\n• Holz bestellen"]) }, later.index);
		expect(last.editedNotesSkipped).toBe(0);
		expect(await block(deps.noteStore)).toEqual([`- [ ] Wochenbericht schicken ${pageLink(3)}`, `- [ ] Holz bestellen ${pageLink(3)}`]);
	});

	it("gives no due date to a line with a number of days no calendar holds, and goes on", async () => {
		const lines = ["Zahlen in 100000000 Tagen", "pay in 20000000 weeks", "renew in 4000000 months"];
		const { deps } = await syncedOnce("root-fault-e", [lines.map((line) => `• ${line}`).join("\n"), "Nur Text"]);

		expect(await block(deps.noteStore)).toEqual(lines.map((line) => `- [ ] ${line} ${LINK}`));
	});

	it("drops the open tasks of a page that now reads as empty, and keeps a ticked one", async () => {
		const { deps, index } = await syncedOnce("root-fault-f", ["• Fundament ausmessen\n• Holz bestellen", "• Schalung bauen"]);
		await edit(deps.noteStore, `- [ ] Holz bestellen ${LINK}\n`, `- [x] Holz bestellen ${LINK}${TICK}\n`);
		const empty: OcrBackend = {
			...scriptedPageBackend([]),
			recognize: async (pages) => ({ status: "ok", pages: pages.map(() => ({ status: "skipped" as const, text: "" })), text: "", confidence: null }),
		};

		await runSync({ ...deps, api: notebook("root-fault-f2", "hash-2", INKED), ocrBackend: empty }, index);

		expect(await block(deps.noteStore)).toEqual([`- [x] Holz bestellen ${LINK}${TICK}`, `- [ ] Schalung bauen ${pageLink(2)}`]);
	});

	// The note shows such a sign behind a backslash, which is the note's and not the page's.
	it("keeps the tasks of a page that fails on Re-transcribe when Markdown would read their sign", async () => {
		const star = actionsWith(actionsOn(true, PRO), { signTable: [...DEFAULT_SIGN_TABLE, { sign: "*", kind: "open", tag: null }] });
		const { deps, index } = await syncedOnce("root-fault-g", ["* Statiker anrufen\n• Fundament ausmessen", "• Holz bestellen"], star);
		const before = await deps.noteStore.read(NOTE);

		await reTranscribeNote(reTranscribing(deps.noteStore, "root-fault-g", scriptedPageBackend([null, "• Holz bestellen"]), star), index.rows[KEY], index);

		expect(await deps.noteStore.read(NOTE)).toBe(before);
		expect(await block(deps.noteStore)).toContain(`- [ ] Statiker anrufen ${LINK}`);
	});

	it("keeps drawn boxes in the text of a page never read for Actions as they are", async () => {
		const { deps, index } = await syncedOnce("root-fault-h", ["☐ Milch kaufen\n☑ Brot", "Nur Text"], actionsWith(false));

		await runSync({ ...deps, api: notebook("root-fault-h2", "hash-2", { "page-a": "h-a", "page-b": "h-b2" }), ocrBackend: scriptedPageBackend(["Neuer Text"]) }, index);

		const note = await deps.noteStore.read(NOTE);
		expect(note).toContain("Neuer Text");
		expect(note).toContain("☐ Milch kaufen\n☑ Brot");
	});

	it("reads no date into a version, a small word or a title, and still reads the date beside it", async () => {
		const none = ["I am so tired, call back", "work on so called fix", "Update auf 1.8.10", "Obsidian 1.12.10 testen", "Fr. Müller anrufen", "Hr. und Fr. Maier einladen", "2 may be enough", "we may 2 of us"];
		const dated: [string, string][] = [
			["Update auf 1.8.10 bis 5.2.", "2027-02-05"],
			["Fr. Müller bis Mo anrufen", "2027-01-11"],
			["bis Fr. Angebot", "2027-01-08"],
			["Fr. 14:00 Zahnarzt", "2027-01-08"],
			["pay rent 5 May", "2027-05-05"],
			["pay rent by 5 may", "2027-05-05"],
			["Rechnung 16.1.27", "2027-01-16"],
		];
		const page = ["Mo 4.1.2027", ...[...none, ...dated.map(([words]) => words)].map((words) => `• ${words}`)].join("\n");
		const { deps } = await syncedOnce("root-fault-i", [page, "Nur Text"]);

		expect(await block(deps.noteStore)).toEqual([...none.map((words) => `- [ ] ${words} ${LINK}`), ...dated.map(([words, due]) => `- [ ] ${words} ${LINK} 📅 ${due}`)]);
	});

	it("does not take a version at the top of a page for its date", async () => {
		// `NOW` is 1 January 2026, or still 31 December 2025 west of UTC.
		const { deps } = await syncedOnce("root-fault-j", ["Version 1.2.10\n• heute testen", "Nur Text"]);

		expect((await block(deps.noteStore))[0]).toMatch(/ 📅 (?:2026-01-01|2025-12-31)$/u);
	});

	it("gives 29 February the next leap year's date when it lies ahead", async () => {
		const { deps } = await syncedOnce("root-fault-k", ["15.1.2028\n• Abgabe bis 29.2.", "Nur Text"]);

		expect(await block(deps.noteStore)).toEqual([`- [ ] Abgabe bis 29.2. ${LINK} 📅 2028-02-29`]);
	});

	// What Tasks writes on ticking when its own format is set to Dataview: two spaces, then the field.
	it("takes a tick with a done date in the Dataview format as a tick, not as an edit", async () => {
		const { deps, index } = await syncedOnce("root-fault-l", ["• Fundament ausmessen", "Nur Text"]);
		await edit(deps.noteStore, `- [ ] Fundament ausmessen ${LINK}\n`, `- [x] Fundament ausmessen ${LINK}  [completion:: 2027-01-08]\n`);

		const again = await runSync({ ...deps, api: notebook("root-fault-l2", "hash-2", INKED), ocrBackend: scriptedPageBackend(["• Fundament ausmessen\n• Holz bestellen"]) }, index);

		expect(again.editedNotesSkipped).toBe(0);
		expect(await block(deps.noteStore)).toEqual([`- [x] Fundament ausmessen ${LINK}  [completion:: 2027-01-08]`, `- [ ] Holz bestellen ${LINK}`]);
	});
});
