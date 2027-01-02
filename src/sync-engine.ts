import type { DocumentContent, Entry, LegacyDocumentContent, RawRemarkableApi, RemarkableApi } from "rmapi-js";
import { attachmentPath, DEFAULT_ATTACHMENTS_FOLDER, type AttachmentStore, writeAttachment } from "./attachment-writer";
import { isOfflineError } from "./explain-error";
import { md5Hex } from "./file-md5";
import { pushUnique } from "./push-unique";
import { buildDigest, type DigestPageInput, worstOcrStatus } from "./digest-pipeline";
import { type DigestPage, digestId, NOT_TRANSCRIBED, renderDigest } from "./digest-builder";
import { withoutTasks } from "./digest-tasks";
import type { AddedPagesScope } from "./zotero-notes";
import type { ZoteroNoteParts, ZoteroPass } from "./zotero-sync";
import type { ReadwiseRecorder, ReadwiseUnit } from "./readwise-push";
import type { RecordScope } from "./readwise-state";
import {
	blockHashOf,
	extractManagedBlock,
	FAILED_PAGE_CALLOUT,
	hasActionsPlace,
	hashString,
	hasUnreadPage,
	type HighlightGroup,
	isEmptyManagedBlock,
	managedBlockHash,
	moveNote,
	type NoteFields,
	originLine,
	parentFolder,
	type SentNote,
	type NoteStore,
	type OcrStatus,
	readDigestPages,
	readEmbedPath,
	readTranscript,
	renderTranscript,
	type TranscriptPage,
	updateTranscript,
	writeNote,
} from "./note-builder";
import type { OcrBackend, OcrPageResult, OcrResult, RecognizeOptions } from "./ocr-backend";
import {
	actionItems,
	type ActionsSettings,
	addedSigns,
	type DeletedTask,
	deletedTasks,
	movedActions,
	movedDeleted,
	otherPagesLine,
	type PageMoves,
	renderActions,
	stoppedActions,
	withBoxes,
	withoutBoxes,
	withoutPlainSigns,
	withPlainSigns,
} from "./actions";
import { normal as normalWords, noteTasks, readActions, taskLines, type WrittenTasks } from "./note-tasks";
import { transcriptionPrompt } from "./llm-transcript";
import { backgroundReader, type BackgroundReader } from "./page-background";
import { getDocumentFiles, type DocumentFiles } from "./page-hash";
import { type FormPrints, formPrints, joinRows, type PdfActionsAnswer, pdfActionsReader } from "./pdf-actions";
import { type AnnotatedPdfPage, isHighlighterOrShader,notebookCanvas, renderAnnotatedPdf, renderPagesToPdf, resolveDeviceCanvas } from "./pdf-renderer";
import { loadPdfText, type PdfTextDocument } from "./pdf-text";
import { readEpubBook, type EpubBook } from "./epub-text";
import { validateSourcePdf } from "./pdf-source";
import { applyFrontmatter, deviceModified, formatLocalMinute, namespacedTags, type NoteFrontmatter } from "./frontmatter";
import { folderPathOf, inheritedFolderTagNames, isInTrash, tagNames } from "./remarkable-tags";
import { parseRmV6, type RmHighlight, type RmPage } from "./rm-parser";
import { placeWords, transcriptWords } from "./layer-alignment";
import { addTextLayer, type LayerLine, type LayerReader, type TextLayerTally } from "./text-layer";
import { isDocumentText } from "./scene-text";
import { pageText, type ReuseCandidate, reusableTranscripts, type StoredPage, transcriptFingerprint, transcriptSections } from "./transcript-store";
import type { TagRouter } from "./tag-router";
import { mapWithConcurrency } from "./concurrency";
import { readsNothing, UnavailableOcrBackend } from "./vision-ocr-backend";
import { newerScreen, type ScreenSeen, screenDeclaredBy } from "./vault-send-settings";
import { isCovered, noTagNotice, sendFor, type StoredVaultSends, type SyncMarks, unreadNotice } from "./vault-sends";
import { formatLocalDate } from "./zotero-note";

export type SyncRowStatus = "active" | "orphaned";

/**
 * Bumped whenever a renderer change means an already-synced note's attachment is wrong rather than
 * merely older -- a note rendered under an earlier version is re-rendered on the next sync even
 * though nothing changed on the device, which is otherwise the one thing change detection can't
 * notice. Rows written before this field existed re-render once, which is the intent: version 2
 * fixed where a PDF-backed document's annotations land on the page; version 3 fixed Paper Pro
 * highlights rendering opaque black instead of their palette color; version 4 added the annotation
 * digest, which an already-synced PDF note has no way to grow on its own -- nothing changes on the
 * device when the plugin learns to read a page, so without the bump those notes would keep their
 * bare highlight list forever; version 5 fixed what the digest *says*: a highlight that skips over
 * text quoted everything between its ends (a whole page, in one case), section headings lost the
 * spaces between their words, and two margin notes on one handwritten line came out as two entries
 * in the wrong order; version 6 escaped the markup a quoted passage carries, without which a
 * document that quotes XML emitted an unclosed tag and Obsidian stopped rendering the digest from
 * there on; version 7 sized a margin-note crop from its own raster instead of pinning every one to a
 * fixed width, which had magnified the small marks -- a 116x417 bracket rendered 280x1007; version 8
 * widened the cap that sizing scales down to, because a note written across the page was being held
 * to an aside's width and its handwriting came out too small to read; version 9 turned the digest's
 * section lines into `####` headings, so a section shows up in Obsidian's outline pane instead of
 * only its page; version 10 rebuilt the layout the digest-presentation map decided -- the section is
 * the `###` heading and runs on across page breaks, a highlight is body text instead of a callout,
 * every entry carries its page link, and a crop's paper is transparent so it no longer glares in a
 * dark theme; version 11 measures a page's line spacing over its body text alone, without which a
 * page made mostly of figures took its tick labels for lines and reported a third of the real
 * spacing -- the handwriting beside one paper's last paragraph came through as five margin notes,
 * one per pen stroke, and the highlight above it quoted from the middle of its sentence; version 13
 * reads a pen underline or a circle drawn around a passage as a mark on the printed text (F23) and
 * quotes what it points at, instead of transcribing the line itself -- one underline came through as
 * the margin note `176`; version 14 stopped writing a PNG per margin note altogether -- the entry now
 * carries the page and rectangle its handwriting sits at, and the vault keeps no crop files at all;
 * version 15 grows an annotated page past its paper wherever the ink runs off it, so a note written
 * beside the page is in the PDF at all -- until now every such document was rendered with its margin
 * notes cut off at the paper's edge, and the rectangles are measured from the grown sheet; version 16
 * reads a block written down the margin as the one note it is instead of one note per line, which
 * moves both the entries and their F15 ids; version 17 fits such a page back onto the paper it
 * started with, shrinking page and ink together, because a document whose pages are not all the same
 * size is one a reader may scale by a single page's width -- Obsidian's does, and cut the margin note
 * off on screen at exactly the paper edge the file had just been fixed to reach past; version 18 gives
 * a margin note a callout type of its own (`[!handwritten]`) and stops titling it with the word, so the
 * entry can be styled without touching any other callout in the vault and its title line carries where
 * the note sat instead of what every note in the digest is; version 19 draws the text highlights of a
 * page whose text was typed rather than carried by a source PDF, which the parser had been dropping
 * whole -- every such page in a vault was rendered without a single one of them; version 20 gives such
 * a page a digest instead of a transcript, which -- like version 4 for PDFs -- an already-synced note
 * has no way to grow on its own, because nothing changes on the device when the plugin learns to read
 * a page; version 21 stops charging a width to the separator the "Read on reMarkable" extension opens
 * such a page with, which had been breaking a word off the paragraph's first line and sliding every
 * word after it out from under the highlight drawn over it; version 22 draws the pictures on a page
 * -- an imported article's illustrations, which the parser skipped whole, so every one of them was a
 * blank gap in the attachment; version 23 quotes a passage the reader swiped the marker across
 * freehand, which the device records as a stroke rather than as a highlight and the digest named
 * nowhere, and stops a mark that ends in the space after a word from taking the next word with it;
 * version 24 reads a tagged EPUB through the PDF path, so a book already synced as a notebook --
 * ink on blank pages, none of its text under it -- is re-rendered as the book itself; version 25
 * spells a book's quotes the way the book does, correcting the letters its conversion to a PDF lost;
 * version 26 reads a heading a renderer faked bold by drawing twice as the one heading it is, which
 * had been doubling every such title and halving the text a rectangle on that line addressed;
 * version 27 repairs the colourless paint operator a device leaves in a page it rendered from an
 * EPUB, which had been arriving in the vault as a book printed white on white; version 28 names a
 * book's sections the way its own navigation names them, so a digest says "CHAPTER I. Down the
 * Rabbit-Hole" where the render could only say "CHAPTER I."; version 29 stops heading a page added on
 * the device with the number of the source page it happens to sit at -- inserted after page 8, it
 * used to call itself page 9, which is a page of the book that exists somewhere else; version 30
 * draws such a page on a blank sheet instead of on that source page, which had been printing a page
 * of the book the reader never wrote on underneath their handwriting; version 31 prints one marker
 * gesture across wrapped lines as the one entry the reader drew -- the per-line runs the device
 * records are rejoined, and closing punctuation stays with the sentence it ends, which had been
 * printing a parenthetical twice, once behind a stranded closing quote -- and a margin note's clip
 * now spans the paragraph the ink sits beside, so the picture carries the context the note is about;
 * version 32 lays the transcript over the handwriting as invisible text on a Mac, which a note synced
 * before it has no way to grow on its own -- the transcript is kept, only the PDF is written again;
 * version 33 draws the text typed on a page added to a PDF and sizes that page by it, which had been
 * written out blank when it carried no ink (issue #247).
 *
 * Not bumped for a change in how the note *reads* (decided 2026-09-13, when the digest gained the
 * marker's colour): a bump re-renders every note, and on the way re-transcribes typed-text pages and
 * every margin note through a backend the user may be paying for. A cosmetic change waits for the
 * document's next real change; only a change to what is *drawn* earns a bump.
 *
 * A bump owes two follow-ups in the same commit: `npm run goldens:update` (each golden's header line
 * names this number), and a re-measure of every local model, `npm run measure:local -- <generation>`
 * on a Mac -- `docs/ocr-local/` figures are bound to the render version they were measured at, and
 * each feeds its model's settings card.
 */
export const RENDER_VERSION = 33;

/** One row per produced note (spec §7 / ticket 11). */
export interface SyncIndexRow {
	syncKey: string;
	docId: string;
	pageId: string | null;
	tag: string;
	entryHash: string;
	pageHash: string | null;
	notePath: string;
	/**
	 * The folder the row's tag mapped to when this note was last written -- *not* where the note is
	 * now. `notePath` follows the user's moves (`remapRows`); this does not. Comparing it with the
	 * tag's current folder is what tells a mapping re-targeted in settings from a note the user moved
	 * (#101): only the first changes it. Absent on rows written before it existed; `migrateSettings`
	 * stamps those once at load.
	 */
	folder?: string;
	status: SyncRowStatus;
	syncedAt: string;
	/** The `RENDER_VERSION` this note's attachment was rendered by; absent on rows written before it existed. */
	renderVersion?: number;
	/**
	 * Set when the PDF has to be drawn again although neither the tablet nor the renderer changed: the
	 * *Notebook background* switch moved (`settleNotebookBackground`). Beside `renderVersion` and not in its
	 * place: without a current version the pages with typed or anchored text are read again, and drawing
	 * lines under a page is no reason to pay for its transcript twice. The next write drops it.
	 */
	redraw?: true;
	/**
	 * Hash of the managed block exactly as this sync wrote it. A block on disk that hashes differently
	 * has been edited by hand, and is never overwritten. Absent on rows written before this field
	 * existed -- those stay unprotected until their next successful write, which is the same one-round
	 * catch-up `renderVersion` already relies on.
	 */
	blockHash?: string;
	/**
	 * How many highlighted quotes this note was written with, for `shrinkWarning`. Absent on
	 * rows written before this field existed -- those go uncompared once, and are protected from the
	 * sync after that.
	 */
	highlightCount?: number;
	/**
	 * How many pages the source PDF had when this note was written -- for `relaidWarning`. Absent on a
	 * notebook, which has no source PDF, and on rows written before this field existed.
	 */
	sourcePageCount?: number;
	/**
	 * The entries the plugin added to this note's shared `tags` frontmatter key (Pro frontmatter
	 * properties). Tracked so the next write -- and the toggle-off cleanup pass -- removes exactly
	 * these and never a tag the user wrote. Absent when the feature has not written this note.
	 */
	frontmatterTags?: string[];
	/**
	 * The pages this note's transcript was written from, so the next sync reads only the ones whose
	 * ink moved (issue #117). Hashes only -- the text stays in the note, because this row is rewritten
	 * into `data.json` after every document. See `transcript-store.ts`.
	 *
	 * Absent on rows written before it existed: those take one full transcription round on their
	 * notebook's next change -- the same one-round catch-up `renderVersion` and `blockHash` rely on,
	 * and it costs nothing extra, because that run transcribed the whole notebook anyway.
	 */
	transcribedPages?: StoredPage[];
	/** `transcriptFingerprint` when `transcribedPages` was written; a mismatch discards all of them. */
	transcribedWith?: string;
	/**
	 * The local day (`YYYY-MM-DD`) the plugin first saw each handwritten page of a note, by page id:
	 * what the Actions block counts a page's relative date words from when no date stands at its top.
	 * Kept across every rewrite, whatever is read again. Null for a page the row already held before
	 * this field existed -- the day it was first seen is lost, and a guess would invent a deadline. A page
	 * added since gets the day of that first write, where the old row's store tells it from the old ones
	 * (`unrecordedDays`).
	 *
	 * Absent on rows written before it existed. A PDF-backed note has it only for the pages with ink, and
	 * only once it was written with Actions on.
	 */
	firstSeen?: Record<string, string | null>;
	/**
	 * The Actions prompt each handwritten page of a note was read with, by page id: a fingerprint of the
	 * prompt's text (`promptRecord`). A page not here was read with today's prompt, Actions off. Actions
	 * come only from pages read with the current prompt; the block names the others.
	 *
	 * Beside the store, never in `transcriptFingerprint`: a new sign table must not make whole notebooks
	 * count as changed. A page kept from the store keeps its record; a page read again gets this run's.
	 * Absent while no page was read for Actions, and on rows written before it existed.
	 */
	pagePrompts?: Record<string, string>;
	/**
	 * The task lines of the note's Actions block as this write left them (`taskLines`), for the hand-edit
	 * check, which hashes the block without them: one line more than these is an edit, a changed line is the
	 * user's or a task app's, a line missing is a task the user deleted. Absent when the note has no block.
	 */
	actionsLines?: string[];
	/**
	 * What the page alone gives for each of `actionsLines`, in the same order (`WrittenTasks.page`): the
	 * difference is what the user or a task app changed, kept until the page says something else. Absent
	 * when no line differs, as in every row written before the plugin kept such changes.
	 */
	actionsPageLines?: string[];
	/**
	 * The ink each of `actionsLines` was read from, in the same order: a hash of its pen strokes
	 * (`lineInks`), so a task is known again whatever the next reading makes of it. "" for a line whose
	 * strokes cannot be told, which is every line not written beside a printed checkbox. Absent when that
	 * is all of them, and on rows written before it existed.
	 */
	actionsInks?: string[];
	/** The tasks the user deleted from the block, kept out of every later write (`deletedTasks`). Absent for none. */
	deletedTasks?: DeletedTask[];
	/**
	 * The local day (`YYYY-MM-DD`) of the first write that found a page with no first-seen day (null in
	 * `firstSeen`), kept by every later write while such a page is left. A date without a year on those
	 * pages takes its year from it, so a rewrite a year later resolves it the same. Never a day relative
	 * words count from: that would be a guessed first-seen day.
	 *
	 * Absent while every page has its first-seen day.
	 */
	yearAnchor?: string;
	/**
	 * Set when this note's digest lost transcriptions -- margin notes, or pages added to a PDF -- so a
	 * later sync reads the document again (`ocrRetryDue`). `with` is the `transcriptFingerprint` it
	 * failed under -- "unavailable" too, so a PDF synced before the downloaded model was ready is read
	 * once it is -- `retryable` whether the same settings may get past it later, because nothing
	 * answered, the server failed with a 5xx or a 429 (`OcrResult.retryable`), or it refused every
	 * note of a PDF that had none read (`DigestBuild.ocrRetryable`), `at` when the digest failed (ISO),
	 * which a failure that repeats moves forward.
	 *
	 * Without it nothing did on its own: the device is unchanged, so every gate skips the document. Not
	 * retried unconditionally, because the failures that repeat
	 * with the same model -- a truncation, a refusal -- would bill a metered backend for every note of
	 * the PDF on every sync. Cleared by the next write that read everything; kept by one that read
	 * nothing -- under Off, or a digest build that threw (`buildUnitDigest`).
	 *
	 * A retry reads the whole document again, every margin note of it and not only the lost ones:
	 * there is no store of read notes the way there is for a notebook's pages (`transcribedPages`), so
	 * nothing tells the ones that were read from the ones that were not.
	 */
	ocrRetry?: { with: string; retryable: boolean; at: string };
	/**
	 * This note's own identity, written out as `remarkable-note-id` -- see `NoteFrontmatter.noteId`
	 * for why it is minted rather than derived. Minted on the first write of the row and carried
	 * forward by every later write, including the one that moves the row to a new `syncKey` because
	 * its mapped tag was renamed: that write reads `writtenRow`, which is the rename's source.
	 *
	 * Absent on rows written before this field existed; the backfill pass mints one for those.
	 */
	noteId?: string;
	/**
	 * The `FRONTMATTER_KEYS_VERSION` this note's frontmatter was last written under -- the per-row
	 * stamp that drives the one-time pass when the managed key set grows.
	 *
	 * Per row rather than one flag on the index, because `backfillFrontmatter` reports a row it could
	 * not reach as `skipped` -- including a note the user deleted, whose row stays active forever. A
	 * single flag would then never be set and the pass would run on every sync; a per-row stamp lets
	 * that one row keep retrying while every other row is finished for good.
	 *
	 * Absent on rows written before frontmatter properties existed, and on rows written while the
	 * feature was off -- both of which the toggle-on backfill covers anyway.
	 */
	frontmatterVersion?: number;
}

export interface SyncIndex {
	/** Last root hash the sync ran against -- level-1 change-detection gate. */
	rootHash: string | null;
	/**
	 * Fingerprint of the tag->folder mappings the last sync ran with. The root hash only tracks the
	 * reMarkable side, so without this a mapping change while the device is unchanged -- classically:
	 * first sync before any tag was mapped -- would sit behind the level-1 gate as "up to date"
	 * forever. Optional like `renderVersion`: an older index simply fails the comparison once and
	 * takes one full scan.
	 */
	mappings?: string;
	rows: Record<string, SyncIndexRow>;
}

export const EMPTY_SYNC_INDEX: SyncIndex = { rootHash: null, rows: {} };

export function notebookSyncKey(docId: string, tag: string): string {
	return `${docId}:${tag}`;
}

export function pageSyncKey(docId: string, pageId: string, tag: string): string {
	return `${docId}:${pageId}:${tag}`;
}

export type SyncApi = Pick<RemarkableApi, "listItems" | "getContent" | "getPdf"> & {
	raw: Pick<RawRemarkableApi, "getRootHash" | "getEntries" | "getHash">;
};

/**
 * What the engine is doing to a unit right now. Named for what the code actually does: fetching a
 * page and drawing it are one indivisible act (`renderPage`), not two.
 */
export type WorkStep = "rendering" | "transcribing" | "writing";

/**
 * Progress of a running sync, for UI feedback only -- a sync can spend a long time fetching,
 * rendering and OCR-ing before it produces anything, and silence reads as "nothing happened".
 *
 * Two phases, because they measure different things. `scanning` counts documents being *looked at*,
 * which is fast and says only that something is happening. `working` counts pages of real work
 * against a total the scan established, which is the only count a user can read as "how much is
 * left": the enumeration position this replaced spent most of its range on documents nothing
 * happened to, then sat still for minutes on the one that mattered.
 *
 * The message deliberately carries more than a status bar can show -- the document, its tag, and the
 * sub-phase -- so the display can choose what fits and put the rest in a tooltip. `done` never
 * decreases and always reaches `total`: every unit contributes exactly the steps the scan counted
 * for it, whether its pages were reported one by one or all at once at the end.
 */
export type SyncProgress =
	| {
			phase: "scanning";
			checked: number;
			candidates: number;
			/**
			 * The document the scan reached most recently. Absent before the first one, and deliberately
			 * the one most recently *begun* rather than the one most recently finished: several are in
			 * flight at once, so `checked` can stand still for a long time, and a name that keeps
			 * changing is the only thing separating a slow scan from a stuck one.
			 */
			document?: string;
	  }
	| {
			phase: "working";
			done: number;
			total: number;
			document: string;
			tag: string;
			step: WorkStep;
			/** Pages of *this* unit -- what explains a bar sitting still on a forty-page notebook. */
			unitDone: number;
			unitTotal: number;
	  };

export interface SyncDeps {
	api: SyncApi;
	tagRouter: TagRouter;
	noteStore: NoteStore;
	attachmentStore: AttachmentStore;
	attachmentsFolder?: string;
	ocrBackend: OcrBackend;
	/**
	 * Apple Vision's word boxes, for the text layer of a page whose words came from another backend, or
	 * from the store or the note (spec §2.1). Absent where Vision cannot exist (Windows, Linux): the
	 * render is then written without a layer, as before 1.9.0.
	 */
	layerReader?: LayerReader;
	/**
	 * F20's setting, default **off** -- the same default the plugin ships, so a caller that says
	 * nothing gets the shipped behaviour rather than a second, quieter policy.
	 *
	 * What keeps the promise for an annotated PDF is that **the digest covers every one of its
	 * pages**, so the whole-scene OCR pass is handed nothing and a page's handwriting cannot come
	 * back as a flat transcript. It used to be phrased as "the digest ran, so `digest.ocr` is
	 * non-null", and that gate was wrong for a notebook, whose handwriting is the reason the plugin
	 * exists rather than a scribble in someone else's margin (issue #115, ticket 02). Restoring it
	 * would silence every notebook whose digest found nothing.
	 */
	marginNotes?: boolean;
	/**
	 * Frontmatter properties (Pro), default **off** like the shipped setting: each written note gets
	 * the plugin-managed keys of `src/frontmatter.ts`. The caller has already asked the licence gate
	 * (`frontmatterAllowed`) -- the engine only hears the outcome.
	 */
	frontmatter?: boolean;
	/**
	 * Notebook background (Pro), **off** when absent: a notebook's PDF is drawn with what its pages'
	 * templates print, under the ink. The caller has already asked the licence gate (`notebookBackgroundOn`).
	 */
	notebookBackground?: boolean;
	/** With `notebookBackground` on: hears the name of each template of the tablet's own that the plugin cannot draw. */
	onUndrawnTemplate?: (template: string) => void;
	/**
	 * Actions (Pro), **off** when absent: with `on`, a handwritten page is read with the sign-keeping
	 * prompt, and its note gets an Actions block listing the page's tasks. The caller has already asked
	 * the licence gate (`ActionsSettings.on`). The engine adds the one leg only it can see: a reader whose
	 * `keepsSigns` is none reads with today's prompt and writes no new block, with the switch left on.
	 */
	actions?: ActionsSettings;
	/** Injectable clock -- returns the current time as an ISO string. */
	now: () => string;
	/**
	 * Mints a note's `remarkable-note-id`. Injectable for the same reason `now` is: a test that pins
	 * the identity contract has to be able to say which id it expects. Defaults to `crypto.randomUUID`.
	 */
	newNoteId?: () => string;
	onProgress?: (progress: SyncProgress) => void;
	/**
	 * Persists the index mid-run: after every note written, and again at the end of each document to
	 * carry the entryHash bump for that document's untouched rows. Without it a sync that is
	 * interrupted -- quit, lost network, any throw -- leaves already-written notes with no index row,
	 * and the next sync, refusing to clobber a file it does not own, writes `Notebook (sync).md` beside
	 * each of them. Those duplicates never self-heal, and the first sync is both the longest and the
	 * likeliest to be interrupted. The checkpoint carries the *previous* `rootHash` on purpose: the new
	 * one is written only by the final result, so an interrupted run never looks complete to the next one.
	 */
	saveIndex?: (index: SyncIndex) => Promise<void>;
	/**
	 * The Zotero half of the run (spec §3), or absent -- which is what a free vault, a lapsed licence
	 * and a vault that has configured no Zotero connection all arrive as. The engine asks it once per
	 * PDF-backed note, **after** that note is written, and nothing it answers can fail the sync.
	 */
	zotero?: ZoteroPass;
	/**
	 * The Readwise record (Readwise spec §4.1), or absent while recording is off -- no Pro, or the switch
	 * off. Handed every written unit with a digest after the Zotero pass; it never touches the network.
	 */
	readwise?: ReadwiseRecorder;
	/**
	 * The vault's record of what it sent (send spec §5), read as it is now -- absent, or `{}`, for a
	 * vault that never sent anything, and then every document keeps the page-note rule. Read, never
	 * written: what the run finds about a sent document goes back as `SyncResult.sendMarks`, because a
	 * rename or a send made while the run goes on lands in the live map.
	 */
	vaultSends?: () => StoredVaultSends;
	/**
	 * Polled at unit boundaries: `true` ends the run early, in a state the next sync resumes from.
	 * Only ever read, never awaited -- nothing in this path can actually be aborted (the cloud API
	 * goes through Obsidian's `requestUrl`, which takes no AbortSignal, and OCR runs in subprocesses
	 * we deliberately do not kill), so a stop is a decision not to start the *next* unit rather than
	 * an interruption of the current one. A unit already under way always finishes.
	 */
	shouldStop?: () => boolean;
	/**
	 * The user started this run by hand ("Sync now"), default **off**, which is what auto-sync is. A
	 * manual run does not wait out `OCR_RETRY_INTERVAL_MS` before trying a digest whose server did not
	 * answer: the user has likely just done something about it -- started Ollama, say -- and a sync
	 * that skipped the retry for another forty minutes would look like it had not noticed.
	 */
	manual?: boolean;
	/** Opens a PDF for its text and print. Injectable, as pdf.js comes with Obsidian; defaults to `loadPdfText`. */
	loadPdfText?: (bytes: Uint8Array) => Promise<PdfTextDocument | null>;
}

export interface SyncResult {
	index: SyncIndex;
	/**
	 * Every document the run's listing found on the tablet, trash excluded, tagged or not -- or `null`
	 * when the run never listed, because the root hash was unchanged and nothing on the tablet moved.
	 * The Zotero links judge by it whether a sent document is still there (spec §2.5): a document
	 * sent without a sync tag never earns an index row, so the rows cannot say.
	 */
	documentIds: string[] | null;
	/**
	 * The run ended because `shouldStop` said so, not because it ran out of documents. Its `index`
	 * deliberately carries the *previous* `rootHash`/`mappings` (as a checkpoint does), so a caller
	 * that persists it regardless cannot mark the vault up to date -- the run looks interrupted,
	 * which it is.
	 */
	stopped: boolean;
	notesWritten: number;
	/** Units written whose OCR came back `unavailable` -- drives the plugin's one-time platform notice (spec §6.2). */
	unavailableOcrUnits: number;
	/**
	 * Units written whose OCR came back `failed` -- the backend was available and threw or returned
	 * nothing usable. Reported rather than logged: a failed transcription used to leave an empty
	 * `## Transcript`, a `console.warn` nobody reads, and a notice announcing plain success.
	 */
	failedOcrUnits: number;
	/** Notes left alone because the user had edited inside the managed block (see `isBlockEdited`). */
	editedNotesSkipped: number;
	/** Documents that produced no note because reading or rendering them failed -- reported, not just logged. */
	documentsSkipped: number;
	/**
	 * Notes rewritten with fewer highlights than they had (see `shrinkWarning`). Counted rather than
	 * only written into `skipErrors`, because this is the one loss a user can still undo -- from a
	 * backup, and only if they hear about it while it is fresh.
	 */
	shrunkNotes: number;
	/**
	 * Documents whose source PDF was laid out again under marks that were already there (see
	 * `relaidWarning`). Counted for the same reason `shrunkNotes` is: the reader can only act on it
	 * while they still remember changing the font.
	 */
	relaidDocuments: number;
	/**
	 * Pages this run kept the transcript of instead of reading again (issue #117). Not a notice --
	 * a skipped page is the feature working, and a line that fires on every successful sync is one
	 * people learn to ignore. It goes in "Copy diagnostics", where it answers the one question this
	 * feature will be asked: "I edited a page and the transcript did not update."
	 */
	reusedPageTranscriptions: number;
	/**
	 * Notebook pages this run had a transcript to produce for at all -- the denominator the line above
	 * is only readable against. "Reused 99" says nothing; "99 of 100" says the feature worked, and
	 * "0 of 100" says it did not.
	 */
	pageTranscriptionsConsidered: number;
	/**
	 * How the text layer went over every render this run wrote, for "Copy diagnostics" (spec §2.7). Not
	 * a notice, for the same reason as above. Null when nothing was measured -- no render written, or no
	 * layer reader (Windows, Linux) -- so an idle sync does not overwrite the last figure with "0 of 0".
	 */
	textLayer: TextLayerTally | null;
	/**
	 * The raw error text behind each skip, one entry per skipped unit, for "Copy diagnostics" -- the
	 * console.warn alone left diagnostics reporting "Last error: none" after a partially-failed sync.
	 * Also carries a digest build's non-fatal warnings: those cost a sentence or an anchor rather than
	 * a note, but a degraded digest that says so nowhere is exactly the silent loss spec §6 forbids.
	 */
	skipErrors: string[];
	/**
	 * What the transcription backend warned about, one entry per distinct sentence: a page truncated,
	 * a server that did not answer, a refusal. Separate from `skipErrors` because these are said to
	 * the user at the end of the run -- a notebook that lost three pages of five used to report a
	 * clean sync, with the sentence written into diagnostics and nowhere else.
	 */
	backendWarnings: string[];
	/**
	 * What the Zotero half could not do, one entry per distinct sentence (spec §3.4.2, §3.4.3).
	 *
	 * Its own channel rather than `skipErrors`, for the same reason `backendWarnings` has one: these
	 * are said *to the user* when the run ends. A sync whose notes all landed and whose highlights
	 * silently stopped reaching Zotero the day a key expired is the failure §3.4 is written against,
	 * and diagnostics nobody opens is not where that gets noticed.
	 */
	zoteroNotices: string[];
	/**
	 * The two sentences the sync says about a document the vault sent (send spec §6.5): marks on it but
	 * no sync tag, and handwriting left unread. Each once per sent copy -- `sendMarks` carries the flag
	 * that keeps it from coming back -- and shown with the end-of-sync notices, like `zoteroNotices`.
	 */
	vaultSendNotices: string[];
	/**
	 * The screen the newest document this run rendered declared, or `null` when none did (send spec §7).
	 * Newest by the document's `lastModified`, never the last rendered: the run walks the listing's order,
	 * and two tablets on one account would flip the guess for *Tablet* by order alone.
	 */
	screenSeen: ScreenSeen | null;
	/**
	 * What the run found about the documents the vault sent, by document id, for the caller to apply to
	 * the live record (`applySyncMarks`, send spec §5). Only a value that differs from the record's.
	 */
	sendMarks: Record<string, SyncMarks>;
}

/**
 * Plain-language notes about what a render knowingly got wrong, one line per page, for
 * `SyncResult.skipErrors`.
 *
 * Both conditions are read off what the parser recorded, never measured back off the geometry: an
 * overlap test flags pages that are fine (it did so on two of six while this was being diagnosed)
 * and misses pages that are not, and a flag users learn to ignore is worse than no flag. What the
 * parser knew it could not do, it says.
 *
 * Silent on the common case by construction -- across the 80-page corpus every node places and every
 * layer is visible, so neither line appears.
 */
export function renderNotes(scenes: RmPage[], label: (pageIndex: number) => string): string[] {
	const notes: string[] = [];
	scenes.forEach((scene, index) => {
		// Per page, not per layer: eleven unplaceable nodes are still one thing the reader can act on.
		if (scene.layers.some((layer) => layer.placement !== undefined && layer.placement !== "applied")) {
			notes.push(`${label(index)}: some handwriting could not be placed and may appear overlapped or shifted. Open the page on the device to read it.`);
		}
		if (scene.layers.some((layer) => layer.visible === false)) {
			notes.push(`${label(index)}: a layer hidden on the device is shown in the render.`);
		}
	});
	return notes;
}

/**
 * The transcript a unit can keep rather than re-earn, or undefined when it must be re-run.
 *
 * A `RENDER_VERSION` bump re-renders every note, and `writeUnit` transcribes whatever it renders --
 * so a bump silently bills a metered backend for a whole vault. It need not: a rebuild triggered by
 * the renderer alone is looking at exactly the bytes it looked at last time.
 *
 * The exceptions are the reason the bump exists. Placing anchored ink changes what the OCR rasterizer
 * sees, so a page whose parse *did* place something is genuinely worth re-reading -- that is the
 * ~4% of pages where the old transcript was garbage. A page carrying typed text is the other: its
 * transcript was written before typed text was ever transcribed, so it is missing words the page
 * plainly has. Everything else keeps what it has.
 *
 * Fail-soft: an unreadable note, a missing section or a digest note falls through to running OCR.
 * Never write an empty transcript over a real one.
 *
 * The note's Actions block comes along with its transcript: no page is read, so there is no answer
 * to list items from, and the block the note has is the one its pages gave.
 */
async function reusableTranscript(
	noteStore: NoteStore,
	row: SyncIndexRow | undefined,
	deviceUnchanged: boolean,
	pages: OcrPage[],
	pdfBacked: boolean,
): Promise<Pick<UnitParams, "keepTranscript" | "keepActions">> {
	// The text of a PDF's pages is kept page by page (`readPdfPages`).
	if (pdfBacked || !row || row.status !== "active" || !deviceUnchanged || !isStaleRender(row)) return {};
	// Only for an older renderer's note: one that is only drawn again (`redraw`) was read as this one reads.
	const olderRender = row.renderVersion !== RENDER_VERSION;
	if (olderRender && pages.some(({ scene }) => scene !== null && (scene.text || scene.layers.some((layer) => layer.placement === "applied")))) return {};
	const content = await noteStore.read(row.notePath);
	if (content === null) return {};
	const transcript = readTranscript(content);
	return transcript === null ? {} : { keepTranscript: transcript, keepActions: readActions(content) };
}

/**
 * The pages of one notebook unit that may keep the text they already have, by page id (issue #117).
 *
 * The store's own rules live in `transcript-store.ts`; what this adds is the two things only the sync
 * knows: the page's current hash, and whether the render it was read from is still the render the
 * note embeds.
 *
 * That second one is `reusableTranscript`'s carve-out, moved from the unit to the page. Placing
 * anchored ink changes what the OCR rasterizer sees, so a page whose parse *did* place something is
 * worth re-reading after a `RENDER_VERSION` bump -- and so is a page carrying typed text. Everything
 * else keeps what it has. Where the unit-level check vetoes a whole notebook over one such page, this
 * costs that page alone.
 */
async function reusablePageTranscripts(
	noteStore: NoteStore,
	row: SyncIndexRow | undefined,
	fingerprint: string,
	pageContentHash: (pageId: string) => string,
	pages: OcrPage[],
): Promise<ReadonlyMap<string, string>> {
	if (row === undefined || row.transcribedPages === undefined || row.transcribedWith === undefined) return new Map();
	const renderCurrent = row.renderVersion === RENDER_VERSION;
	const candidates: ReuseCandidate[] = pages
		.filter((page): page is OcrPage & { id: string } => page.id !== undefined)
		.map((page) => ({
			id: page.id,
			hash: pageContentHash(page.id),
			renderSafe: renderCurrent || !(page.scene?.text || page.scene?.layers.some((layer) => layer.placement === "applied")),
		}));

	const content = await noteStore.read(row.notePath);
	const reusable = reusableTranscripts({ with: row.transcribedWith, pages: row.transcribedPages }, fingerprint, content && readTranscript(content), candidates);
	return new Map([...reusable].map(([id, text]) => [id, asRead(row, id, text)]));
}

/**
 * A page's text off the note as the model wrote it: the boxes and backslashes the note shows under a sign
 * table are the next write's to choose again. Only a page read for Actions has them from the plugin; any
 * other's are the page's own.
 */
function asRead(row: SyncIndexRow, pageId: string | undefined, text: string): string {
	return pageId === undefined || row.pagePrompts?.[pageId] === undefined ? text : withoutBoxes(withoutPlainSigns(text));
}

/** Raw error text for `SyncResult.skipErrors` -- the same shape main.ts records for a whole-sync failure. */
function errorText(error: unknown): string {
	return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function findEntryHash(rows: Record<string, SyncIndexRow>, docId: string): string | undefined {
	for (const row of Object.values(rows)) {
		if (row.docId === docId) return row.entryHash;
	}
	return undefined;
}

/** `sourceIndex` for a page that has no page in the source PDF at all; the renderer draws it on a blank sheet. */
const NO_SOURCE_PAGE = -1;

interface DocPageRef {
	id: string;
	/** 0-based index of the source-PDF page this maps to (`cPages.redir`, else document position), or `NO_SOURCE_PAGE`. Meaningful only for PDF-backed docs. */
	sourceIndex: number;
	/**
	 * True for a page added on the device, anywhere among the PDF's own pages: its `cPages` entry has
	 * no `redir`, because there is no source page for it to point at. The digest transcribes such a
	 * page whole instead of hunting margin notes on it (F21), and gives it no page number.
	 */
	appended: boolean;
	/** The template the page names, as the tablet writes it; absent on about one page in twelve. */
	template?: string;
}

/**
 * True for a document whose pages are an uploaded or device-rendered PDF with `.rm` annotations
 * layered on top -- an uploaded PDF, or an EPUB, which the device converts to a PDF on-device and
 * keeps that render in the cloud next to the `.epub` (`epub-sync/spec.md` §2). Both reach us through
 * `getPdf`, and everything downstream of this gate is format-agnostic.
 */
function isPdfBacked(doc: DocumentContent | LegacyDocumentContent): boolean {
	return doc.fileType === "pdf" || doc.fileType === "epub";
}

/**
 * Live, in-document-order pages. `cPages` is authoritative when present: a page is live iff its
 * `deleted` marker is absent or zero -- the marker is a CRDT `{timestamp, value}` record, so a
 * restored page keeps it at `value: 0` and testing the object's truthiness drops live pages,
 * shifting later page indices. Liveness is crucially *not* "iff it has a `.rm` file", which conflated a blank
 * page (never drawn) with a deleted one and silently dropped blanks, shifting later page indices. A
 * PDF-backed doc's pages never have `.rm` files at all, so its blanks must be kept regardless.
 * Legacy `pages[]` docs carry no `deleted` info: keep the old `.rm`-presence filter for handwritten
 * ones (best available signal), but a PDF-backed legacy doc keeps every page (annotations are moot).
 */
function orderedPages(doc: DocumentContent | LegacyDocumentContent, liveIds: ReadonlySet<string>, pdfBacked: boolean): DocPageRef[] {
	const cPages = doc.cPages?.pages ?? [];
	if (cPages.length > 0) {
		return cPages
			.filter((page) => !page.deleted?.value)
			.sort((a, b) => (a.idx.value < b.idx.value ? -1 : a.idx.value > b.idx.value ? 1 : 0))
			.map((page, i) => {
				// A page inserted on the device has no source page, and must not borrow the one whose
				// position it took: inserted after page 8 of a book, its position is 9, and rendering it
				// against source page 9 printed that page of the book under the reader's handwriting --
				// a page they never wrote on, which sits in a note of its own. Measured on the device.
				const appended = pdfBacked && page.redir === undefined;
				return { id: page.id, sourceIndex: appended ? NO_SOURCE_PAGE : (page.redir?.value ?? i), appended, template: page.template?.value };
			});
	}
	const pages = Array.isArray(doc.pages) ? doc.pages : [];
	const filtered = pdfBacked ? pages : pages.filter((id) => liveIds.has(id));
	// A legacy `pages[]` doc records no source mapping at all, so nothing here can be called added on
	// the device -- the position *is* the mapping, for every page alike.
	return filtered.map((id, i) => ({ id, sourceIndex: i, appended: false }));
}

/**
 * Where each page added on the device sits among the document's own pages: after the source page
 * before it, numbered within a run of several there, or before the first one (Zotero spec §2.1).
 * A document with no page of its own left puts them all before page 1.
 */
function addedPagePlaces(docPages: readonly DocPageRef[]): Map<string, NonNullable<DigestPageInput["place"]>> {
	const places = new Map<string, NonNullable<DigestPageInput["place"]>>();
	const firstSource = docPages.find((page) => !page.appended)?.sourceIndex ?? 0;
	let run: string[] = [];
	let after: number | null = null;
	const close = () => {
		run.forEach((id, index) =>
			places.set(id, { relation: after === null ? "before" : "after", sourceIndex: after ?? firstSource, nth: run.length > 1 ? index + 1 : null }),
		);
		run = [];
	};
	for (const page of docPages) {
		if (page.appended) run.push(page.id);
		else {
			close();
			after = page.sourceIndex;
		}
	}
	close();
	return places;
}

/**
 * The page ids of `doc` as far as its *content* can tell, or null when the document's file listing
 * is needed to answer it.
 *
 * For everything with a `cPages` list -- every document the current device format produces -- the
 * order is in the content and nothing else is required. A legacy `pages[]` document that is not
 * PDF-backed is the exception: `orderedPages` filters it against the live file ids, so counting from
 * the content alone would include pages the note does not contain. Callers that have no listing (the
 * frontmatter backfill) write no page keys for those and let the document's next real sync fill them
 * in.
 */
export function contentPageOrder(doc: DocumentContent | LegacyDocumentContent): string[] | null {
	const pdfBacked = isPdfBacked(doc);
	const modern = (doc.cPages?.pages ?? []).length > 0;
	if (!modern && !pdfBacked) return null;
	return orderedPages(doc, new Set(), pdfBacked).map((page) => page.id);
}

/** One handwritten page, or a blank page when it has no `.rm` file yet (`pageHash` undefined) -- a real, still-live page the user simply never drew on. */
async function renderPage(api: SyncApi, docId: string, page: DocPageRef, pageHash: string | undefined): Promise<RmPage> {
	if (pageHash === undefined) return { formatVersion: 6, layers: [] };
	return parseRmV6(await api.raw.getHash({ id: `${docId}/${page.id}.rm`, hash: pageHash }));
}

/**
 * The handwritten pages of one note, in order. `readBackground` is set for a run that needs what their
 * templates print: one that reads for Actions, or draws the notebook background into the PDF.
 */
async function renderNotePages(api: SyncApi, docId: string, pages: readonly DocPageRef[], pageHashes: ReadonlyMap<string, string>, readBackground: BackgroundReader | undefined): Promise<RmPage[]> {
	const scenes = await Promise.all(pages.map((page) => renderPage(api, docId, page, pageHashes.get(page.id))));
	if (readBackground === undefined) return scenes;
	const canvas = notebookCanvas(scenes);
	return Promise.all(scenes.map((scene, index) => readBackground(scene, pages[index].template, canvas)));
}

/**
 * Fetches the bytes of every picture the given pages show, keyed by the name each page names it by.
 *
 * One fetch per picture and no cache: an image is only re-fetched when the page it is on is
 * re-rendered, which change detection has already decided is worth a request.
 *
 * A picture that cannot be fetched is left out of the map, and the renderer then draws the page
 * without it -- exactly what every such page looked like before this existed. It is not worth a
 * `skipErrors` line: the note is complete and correct except for one illustration, and the reader
 * can see the gap.
 *
 * Unless nobody answered: then the picture is there and only the line was not. Drawn without it, the row
 * would count as current and the picture never come, so the document fails and the next sync takes it.
 */
async function fetchPageImages(api: SyncApi, scenes: RmPage[], files: DocumentFiles["images"]): Promise<Map<string, Uint8Array>> {
	const wanted = new Set(scenes.flatMap((scene) => (scene.images ?? []).map((image) => image.fileName)));
	const fetched = new Map<string, Uint8Array>();
	await Promise.all(
		[...wanted].map(async (fileName) => {
			const file = files.get(fileName);
			if (!file) {
				console.warn(`Tagged Sync: a page shows ${fileName}, which the document does not list; it is not drawn`);
				return;
			}
			try {
				fetched.set(fileName, await api.raw.getHash(file));
			} catch (error) {
				if (isOfflineError(error)) throw error;
				console.warn(`Tagged Sync: couldn't fetch ${fileName}, so the page is drawn without it`, error);
			}
		}),
	);
	return fetched;
}

/** Builds the composite input for a PDF-backed doc's pages: each page's source-PDF index plus its parsed annotation scene (null when the page has no `.rm` file -- i.e. was never drawn on). */
async function annotatedPdfPages(api: SyncApi, docId: string, docPages: DocPageRef[], pageHashes: Map<string, string>): Promise<AnnotatedPdfPage[]> {
	return Promise.all(
		docPages.map(async ({ id, sourceIndex }) => {
			const hash = pageHashes.get(id);
			return { sourceIndex, annotations: hash ? parseRmV6(await api.raw.getHash({ id: `${docId}/${id}.rm`, hash })) : null };
		}),
	);
}

/**
 * One page of a unit, plus the labels its transcript heading needs -- the OCR twin of `HighlightPage`.
 *
 * `scene` is null for a page with no handwriting at all, which is never sent to a backend: cloud
 * providers bill per page, and padding a 40-page PDF annotated on 5 would cost eight times over for
 * nothing. The entry still exists so the note can say the page had nothing to read.
 */
export interface OcrPage {
	scene: RmPage | null;
	/** The notebook page ordinal the human reads. */
	pageLabel: number;
	/** The `#page=` anchor into the embed; `1` for a single-page embed. */
	embedPage: number;
	/**
	 * True for a page whose typed text is a document rather than the reader's own hand
	 * (`isDocumentText`). Never sent to a backend -- the note names it and points at the embed,
	 * because the words are already there and reading them back costs a request and a worse copy.
	 */
	typed?: boolean;
	/**
	 * The page's own id on the device, for the per-page transcript store (issue #117) and the day the
	 * page was first seen (`SyncIndexRow.firstSeen`). Set on the notebook paths, a page-tag note's
	 * included, and on the pages of a PDF that are read for Actions; absent for the annotation pages its
	 * digest or transcript is made from.
	 *
	 * Carried rather than recovered from the array position afterwards. `annotationOcrPages` above
	 * documents what positional page identity cost the last time it was relied on.
	 */
	id?: string;
}

/**
 * Every composite page, carrying the ordinal it sits at -- the handwriting worth OCR-ing (the source
 * PDF's own text is not re-transcribed), plus a null scene for each page with none.
 *
 * This used to return bare scenes and `.filter()` the un-annotated pages away, which destroyed the
 * page ordinal *before any backend saw it*: a 5-page PDF written on 1, 3 and 5 arrived as a
 * three-element array indexed 0, 1, 2, and `RmPage` carries no page number to recover it from. That
 * is why a transcript could not say which page a line came from -- the labels were gone upstream of
 * every backend, not lost inside one. The highlights path a few lines below never had the bug,
 * because it maps the unfiltered composite.
 */
function annotationOcrPages(pages: AnnotatedPdfPage[]): OcrPage[] {
	return pages.map((page, index) => ({ scene: page.annotations, pageLabel: index + 1, embedPage: index + 1 }));
}

/** Every page of a notebook unit, which always has a scene -- `renderPage` returns a blank one for a page never drawn on. */
function notebookOcrPages(scenes: RmPage[], pageIds: readonly string[]): OcrPage[] {
	return scenes.map((scene, index) => ({ scene, pageLabel: index + 1, embedPage: index + 1, id: pageIds[index] }));
}

/** One page's highlights plus the labels its callout needs -- the collection input, one entry per page in document order (a page with no highlights is still passed, and simply yields no group). */
export interface HighlightPage {
	/** Callout-title label: the notebook page ordinal, or the note's `pageIndex` for a page-level note. */
	pageLabel: number;
	/** The `#page=` anchor into the embed: the page ordinal for a notebook-level note, `1` for a single-page embed. */
	embedPage: number;
	highlights: RmHighlight[];
}

/** A highlight's topmost-then-leftmost rect corner, the sort key that reproduces reading order (spec rule 4). */
function rectAnchor(highlight: RmHighlight): { top: number; left: number } {
	if (highlight.rects.length === 0) return { top: 0, left: 0 };
	return { top: Math.min(...highlight.rects.map((rect) => rect.y)), left: Math.min(...highlight.rects.map((rect) => rect.x)) };
}

/** Collapses internal whitespace (wrapped-line newlines, runs of spaces) to a single space and trims, so a run reads as one flowing bullet and can't break the `> - ` structure (spec rule 5). */
function normalizeQuote(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * Turns a unit's ordered page list into render-ready highlight groups: within each page, sort runs
 * top-to-bottom then left-to-right, normalize their text, and drop empty/whitespace-only ones; emit
 * a group only for pages that keep at least one quote (spec rules 4-7). An all-empty input yields an
 * empty list, so the note-builder renders no `## Highlights` section.
 */
export function collectHighlights(pages: HighlightPage[]): HighlightGroup[] {
	const groups: HighlightGroup[] = [];
	for (const page of pages) {
		const quotes = [...page.highlights]
			.sort((a, b) => {
				const anchorA = rectAnchor(a);
				const anchorB = rectAnchor(b);
				return anchorA.top - anchorB.top || anchorA.left - anchorB.left;
			})
			.map((highlight) => normalizeQuote(highlight.text))
			.filter((quote) => quote.length > 0);
		if (quotes.length > 0) groups.push({ pageLabel: page.pageLabel, embedPage: page.embedPage, quotes });
	}
	return groups;
}

/** A unit's transcription, with the backend's per-page results already zipped back onto the page labels. */
interface UnitOcr {
	status: OcrResult["status"];
	warnings: string[];
	/** One entry per page of the unit, or null when there is no per-page information to render from. */
	pages: TranscriptPage[] | null;
	/** The unlabelled whole-unit transcript -- the fallback when `pages` is null. */
	text: string;
	/**
	 * The pages that came back `ok` and are therefore worth storing, with the id the store keys on and
	 * the ordinal their heading was written under (issue #117). Carried out of here rather than
	 * re-derived by the caller, because pairing `pages[i]` with `ocrPages[i]` after the fact is the
	 * positional coupling ticket 04 refused.
	 */
	readPages: { id: string; label: number }[];
	/** Where the words sit on each page the backend read with positions, by `embedPage`; absent when none was. */
	layer?: ReadonlyMap<number, LayerLine[]>;
	/** Nothing answered (`OcrResult.retryable`), so the same reader may read the pages later. */
	retryable?: boolean;
	/** The reader refused the request (`OcrResult.refused`) and read none of the pages. */
	refused?: boolean;
}

/**
 * OCR must never block or lose a sync (spec §6): a throwing backend degrades to "failed" rather than
 * aborting the unit's render+note write.
 *
 * Also the guard point for the per-page contract. A backend returns one result per page it was
 * *handed*; this zips those back onto the unit's labels, filling in the pages that were never sent.
 * If the arity doesn't match, the per-page results are dropped entirely and the unlabelled text is
 * kept: attaching a transcript to the wrong page is worse than an honest unlabelled blob, and no text
 * is lost either way.
 */
async function runOcr(backend: OcrBackend, pages: OcrPage[], onPage?: () => void, reused: ReadonlyMap<string, string> = new Map(), options: RecognizeOptions = {}): Promise<UnitOcr> {
	// A reused page is one the store already holds text for (issue #117). It never reaches the
	// backend, and it enters the results as `ok` -- ticket 05: the unit's status describes the *note*,
	// not this round's request, or a 100-page notebook whose one new page failed would report as a
	// failed note.
	const kept = new Map<OcrPage, OcrPageResult>();
	for (const page of pages) {
		const text = page.id === undefined ? undefined : reused.get(page.id);
		if (text !== undefined) kept.set(page, { status: "ok", text });
	}
	const sent = pages.filter((page): page is OcrPage & { scene: RmPage } => page.scene !== null && page.typed !== true && !kept.has(page));

	// Nothing to transcribe: the digest covers every page, or every page is typed text, or the unit
	// has no ink at all, or the store already holds every page. The backend is not called even to be
	// told so -- an unavailable one would answer "unavailable" to an empty question, and since
	// `unitOcr` became the worse of the digest's status and this one, that answer would raise a
	// platform notice about a page nobody asked for.
	if (sent.length === 0) {
		return { status: kept.size > 0 ? "ok" : "skipped", warnings: [], pages: transcriptPages(pages, kept), text: joinPageText(pages, kept), readPages: storablePages(pages, kept) };
	}

	let result: OcrResult;
	try {
		result = await backend.recognize(sent.map((page) => page.scene), onPage, "page", options);
	} catch (error) {
		console.warn(`Tagged Sync: OCR backend "${backend.id}" failed, note will ship with render only`, error);
		return degraded("failed", [], pages, kept, sent);
	}

	const warnings = result.warnings ?? [];
	// `?? null` and not `=== null`: an omitted field says the same thing a null one does -- this
	// backend has nothing per-page to report -- and the guard exists precisely not to trust the answer.
	const perPage = result.pages ?? null;
	const again = { retryable: result.retryable === true, refused: result.refused === true && result.status === "failed" };
	if (perPage === null) return { ...degraded(result.status, warnings, pages, kept, sent, result.text), ...again };
	if (perPage.length !== sent.length) {
		console.warn(`Tagged Sync: OCR backend "${backend.id}" returned ${perPage.length} page result(s) for ${sent.length} page(s); transcript will not be page-anchored`);
		const arity = `the "${backend.id}" backend returned ${perPage.length} page result(s) for ${sent.length} page(s), so the transcript could not be split by page`;
		return degraded(result.status, [...warnings, arity], pages, kept, sent, result.text);
	}

	const layer = new Map<number, LayerLine[]>();
	for (const [index, page] of sent.entries()) {
		kept.set(page, perPage[index]);
		const lines = perPage[index].status === "ok" ? perPage[index].layer : undefined;
		if (lines !== undefined) layer.set(page.embedPage, lines);
	}
	return { status: result.status, warnings, pages: transcriptPages(pages, kept), text: result.text, readPages: storablePages(pages, kept), layer, ...again };
}

/**
 * The outcome when the backend produced nothing this round can be split by page -- it threw, it is
 * unavailable, or it broke the arity contract.
 *
 * With no reused pages this is exactly what it always was: `pages: null`, and the note falls back to
 * the unlabelled text. With reused pages it must not be, because that would **delete** text the store
 * still holds: `renderTranscript(…, null, "")` returns "" and the note is rewritten without its
 * `## Transcript` section, which `emptyBlockReport` deliberately does not refuse for `unavailable`.
 * So the kept pages are rendered and the pages that were sent say they could not be read -- which is
 * what happened to them (ticket 05).
 */
function degraded(status: OcrResult["status"], warnings: string[], pages: OcrPage[], kept: Map<OcrPage, OcrPageResult>, sent: OcrPage[], text = ""): UnitOcr {
	if (kept.size === 0) return { status, warnings, pages: null, text, readPages: [] };
	for (const page of sent) kept.set(page, { status: "failed", text: "" });
	return { status, warnings, pages: transcriptPages(pages, kept), text: joinPageText(pages, kept), readPages: storablePages(pages, kept) };
}

/**
 * The pages worth remembering: read successfully, and carrying an id to remember them by. A page with
 * no id is a PDF-backed unit's annotation page, which the store does not cover.
 */
function storablePages(pages: OcrPage[], results: ReadonlyMap<OcrPage, OcrPageResult>): { id: string; label: number }[] {
	return pages.flatMap((page) => (page.id !== undefined && results.get(page)?.status === "ok" ? [{ id: page.id, label: page.pageLabel }] : []));
}

/** The unlabelled whole-unit transcript, assembled from per-page results in page order. */
function joinPageText(pages: OcrPage[], results: ReadonlyMap<OcrPage, OcrPageResult>): string {
	return pages
		.map((page) => results.get(page)?.text ?? "")
		.filter((text) => text !== "")
		.join("\n\n");
}

/**
 * The unit's pages as the note renders them, with each backend result zipped back onto its page.
 *
 * A page that never reached the backend reads as "nothing to read here", which is what it is -- bar
 * the typed ones, which are the opposite and say so (see `TranscriptPageStatus`).
 */
function transcriptPages(pages: OcrPage[], results: Map<OcrPage, OcrPageResult>): TranscriptPage[] {
	return pages.map((page) => {
		const outcome = results.get(page);
		return {
			pageLabel: page.pageLabel,
			embedPage: page.embedPage,
			status: page.typed === true ? "typed" : (outcome?.status ?? "skipped"),
			text: outcome?.text ?? "",
		};
	});
}

/**
 * Which of a unit's pages the transcript is responsible for, and which of its quotes.
 *
 * The two halves of a unit are disjoint by construction: the pages handed to the digest, and the
 * rest. This used to be decided by `digest.ocr === null` -- "did the digest run at all" -- which was
 * a guard shaped for annotated PDFs and wrong for notebooks, where a digest that ran and found
 * nothing silenced every page of the document (issue #115, ticket 02).
 *
 * Three outcomes per page:
 *
 * - the digest never saw it -> transcribe it, as always;
 * - the digest carries it -> leave it out of the transcript entirely, so the note does not point at
 *   a page whose quotes are printed right above;
 * - the digest saw it and produced nothing -> for a notebook that is a page of typed text with no
 *   marks on it, and the note names it rather than asking a model to read back words that are
 *   already there. For a PDF it is an unannotated page, dropped exactly as before: transcribing it
 *   would put its handwriting in the note with margin notes off, which is the F20 leak.
 *
 * A build that threw covers nothing, so its unit is transcribed whole rather than left empty. That
 * is the one case where `digest.ocr === null` still decides something, and it is a different
 * question from "the digest ran and found nothing".
 */
function splitForTranscript(
	ocrPages: OcrPage[],
	digestPages: DigestPageInput[] | null,
	digest: { markdown: string; ocr: OcrStatus | null; covered: number[] },
	pdfBacked: boolean,
): { transcribe: OcrPage[]; highlights: (all: HighlightGroup[]) => HighlightGroup[] } {
	const digested = new Set(digestPages === null ? [] : digestPages.map((page) => page.embedPage));
	const covered = new Set(digest.covered);

	// The build threw, or none was attempted: nothing is covered -- see the last paragraph above.
	if (digest.ocr === null) return { transcribe: ocrPages, highlights: () => [] };

	const transcribe = ocrPages.flatMap((page) => {
		if (!digested.has(page.embedPage)) return [page];
		if (covered.has(page.embedPage)) return [];
		return pdfBacked ? [] : [{ ...page, typed: true }];
	});

	// A quote belongs in exactly one place. A digest subsumes the quotes of the pages it covers, as it
	// always has; the rest used to be dropped with it and are now folded into the transcript under the
	// page they were made on (ticket 05). With no digest section they keep their own `## Highlights`.
	return { transcribe, highlights: (all) => (digest.markdown === "" ? [] : all.filter((group) => !digested.has(group.embedPage))) };
}

interface UnitParams {
	/** Finished attachment bytes: a `.rm` render for handwritten docs, the embedded source for PDF-backed ones. */
	pdfBytes: Uint8Array;
	/** Set for a document the vault sent: its note's name and origin line (send spec §6.2, §6.3). */
	sent?: SentNote;
	/**
	 * The scenes `renderPagesToPdf` drew `pdfBytes` from, in page order: set for a notebook render, the
	 * one kind of attachment that takes a text layer. Absent for a PDF-backed unit, whose margin notes
	 * get none (spec §2.3).
	 */
	renderScenes?: RmPage[];
	/** The pages the transcript is responsible for -- see `splitForTranscript`. Empty for a PDF-backed doc, whose source is embedded rather than transcribed. */
	ocrPages: OcrPage[];
	/**
	 * True for a PDF or EPUB unit. Its digest, and the transcript pass a failed digest falls back to, never
	 * get the sign-keeping prompt. Its pages to write on, and all it is read for Actions, come on their own
	 * (`pdfPages`).
	 */
	pdfBacked: boolean;
	/** The pages of a PDF or EPUB unit as {@link readPdfPages} read them; absent for every other unit. */
	pdfPages?: PdfPagesRead;
	/** `DigestBuild.transcribed`: where the handwriting of its pages to write on is. */
	digestForms?: readonly DigestPage[];
	/** `SyncDeps.marginNotes`. Off, a PDF's note may lose its handwriting: the user said so. */
	marginNotes: boolean | undefined;
	/** How many pages the whole *unit* has, which a digest can make more than `ocrPages.length`. Decides whether the transcript prints page headings. */
	unitPages: number;
	/**
	 * True when no page of the unit carries anything at all -- see {@link isBlankUnit}. What tells
	 * "the reader erased everything" from "the parse lost everything" in `emptyBlockReport`.
	 */
	blank: boolean;
	/**
	 * A transcript to keep instead of producing one, for a unit being rebuilt only because the
	 * renderer changed. Already rendered -- it was read back out of the note -- so it is written
	 * through as-is rather than laid out again. See `reusableTranscript` for when that is safe.
	 */
	keepTranscript?: string;
	/** The note's Actions block (`readActions`), set with `keepTranscript` and kept as-is for the same reason; "" for a note without one. */
	keepActions?: string;
	/** Render-ready highlighted quotes, grouped by page (empty when the unit has no text highlights). */
	highlights: HighlightGroup[];
	/**
	 * The subset of `highlights` that belongs inside the transcript, under the page it was made on:
	 * the pages a digest does not cover. Empty for a unit with no digest, whose quotes render as
	 * their own `## Highlights` section instead (ticket 05).
	 */
	transcriptHighlights: HighlightGroup[];
	/** The `## Digest` body of a unit with document text; "" for every other unit, and for a digest that failed to build. */
	digest: string;
	/** The entries `digest` was rendered from. The note shows them without the ones that are tasks (`withoutTasks`). */
	digestPages: readonly DigestPage[];
	/**
	 * The digest's own OCR outcome: `undefined` when no digest was attempted for this unit, `null`
	 * when the build threw. Read by the empty-note check, which must not fire for a unit whose
	 * emptiness is already explained somewhere else.
	 */
	digestOcr?: OcrStatus | null;
	/** How this unit is named in the run's report -- `"Book" for tag "x"`, or `page 3 of "Book" for tag "x"`. */
	unit: string;
	docId: string;
	pageId: string | null;
	pageIndex: number | null;
	tag: string;
	source: string;
	entryHash: string;
	pageHash: string | null;
	/** The Pro frontmatter keys this note gets, minus the two `writeUnit` stamps -- `synced` (the write's own clock) and `noteId` (carried from `previous`, or minted here) -- or null when the feature is off. */
	frontmatter: Omit<NoteFrontmatter, "synced" | "noteId"> | null;
	/** The row this note was last written with, or undefined for a note that did not exist yet. Read by the shrink warning and the frontmatter merge. */
	previous?: SyncIndexRow;
	/** Progress tick, one per transcribed page. Per unit, which is why it travels with the params. */
	onPage?: () => void;
	/**
	 * Page id -> the text that page may keep instead of being read again (issue #117), already judged
	 * by `reusableTranscripts`. Empty or absent means transcribe everything, which is what every path
	 * but the notebook one passes.
	 */
	reused?: ReadonlyMap<string, string>;
	/**
	 * `pageContentHash` for every live page, so the row can record what it stored each page under.
	 * Absent for the units the store does not cover.
	 */
	pageContentHash?: (pageId: string) => string;
	/** `transcriptFingerprint` of the backend this run, stamped on whatever the row stores. */
	transcriptFingerprint?: string;
	/**
	 * What the Zotero half of the run needs about this unit, and the switch that decides whether it
	 * runs for this unit at all.
	 *
	 * One field rather than two, because the two are one decision. It is supplied for a PDF-backed
	 * unit and for no other: a Zotero-linked document *is* a PDF, a notebook has no source file to
	 * hash, nothing in a library could ever match it, and asking would cost every sync of every
	 * handwritten notebook one listing of the whole library.
	 */
	zotero?: {
		/** The source page indexes the digest was given. Only on those may it say what the reader erased. */
		readonly covered: readonly number[];
		/** The pages added on the device the digest was given -- `covered`'s twin for them, which all share one source index. */
		readonly addedPages: AddedPagesScope;
		/** MD5 of the source PDF the tablet holds -- what §2.3 matches on. Read only when something asks. */
		md5(): Promise<string | null>;
	};
	/**
	 * What the Readwise record needs about this unit (Readwise spec §4.1). A unit without a digest -- a
	 * handwritten notebook or page -- is recorded as having nothing, so the typed pages it no longer has
	 * are cleaned up (§4.2). `epub` fetches the book's OPF, for a book only.
	 */
	readwise?: Pick<ReadwiseUnit, "pages" | "scope" | "pageOrder" | "marginNotes" | "category"> & { readonly epub?: () => Promise<EpubBook | null> };
}

/**
 * The line a document gets when its source PDF has been laid out again since its notes were written.
 *
 * A reMarkable rebuilds a book's PDF when its font, size or margins change -- and leaves the
 * annotations exactly where they were. Measured on the device: after one font change *Alice* went
 * from 116 pages to 149, every highlight rectangle identical to the decimal, and a mark that had read
 * "Why, I wouldn't say anything about it, even if I fell off the top of the house!" now covered "was
 * coming to, but it was too". Nothing was destroyed, so `shrinkWarning` has nothing to report; the
 * marks simply describe other sentences now.
 *
 * That is the worse half of it. A quote the reader never marked reads exactly like one they did, and
 * the vault often only inherits it much later -- an unchanged page is not re-synced at all, so the
 * damage surfaces on whatever re-render comes next, long after the font was changed. The page count
 * is the last moment it is visible: it belongs to the device, unlike anything we could measure about
 * the marks themselves, which our own renderer keeps improving.
 */
function relaidWarning(name: string, before: number, now: number): string {
	return `"${name}" now has ${now} pages where it had ${before} when its notes were written. A book is laid out again when its font, size or margins change, and marks made before that keep their place while the text under them moves -- so a quote in these notes may no longer be the sentence that was marked.`;
}

/**
 * The line a unit gets when this sync found fewer highlights than the last one wrote, or null.
 *
 * A reMarkable regenerates a book's PDF when the reader changes its font or margins, and the
 * annotations made on the old render do not always survive that (spec §4). The sync still mirrors --
 * a vault holding notes no device state explains would be the worse failure -- but it must not
 * mirror a loss in silence: this line is the reader's only chance to notice while a backup of the
 * note is still worth looking for.
 */
function shrinkWarning(params: UnitParams, count: number): string | null {
	const previous = params.previous?.highlightCount;
	if (previous === undefined || count >= previous) return null;
	const unit = params.pageIndex === null ? `"${params.source}"` : `page ${params.pageIndex} of "${params.source}"`;
	return `${unit} now has ${count} highlight${count === 1 ? "" : "s"} where the last sync found ${previous}; the note mirrors the device, so the missing ones are gone from the vault too. On a book, changing the font or the margins makes the device redo its whole conversion, and annotations can be lost with it.`;
}

/** One unit's write, as far as it got. */
interface WrittenUnit {
	row: SyncIndexRow;
	ocr: OcrResult["status"];
	ocrWarnings: string[];
	shrink: string | null;
	/** What the Zotero half had to say about this note (spec §3.4.2, §3.4.3). Empty on every other run. */
	zoteroNotices: readonly string[];
}

interface WriteUnitResult {
	/** Null when the write was refused: the unit rendered to nothing and the note it already has is worth more (see `emptyBlockReport`). */
	written: WrittenUnit | null;
	/** The line for `skipErrors` when the block came out empty, refused or not; null on the ordinary path. */
	emptyBlock: string | null;
	/** How the render's layer went, written even when the note was refused; null for a unit whose attachment takes no layer. */
	textLayer: TextLayerTally | null;
}

/**
 * Whether the note behind `row` currently has anything in it worth keeping -- any section at all
 * inside its managed block. The Actions block is none: it goes when its last task does.
 *
 * Costs a vault read, and it is paid only in the branch where the new block came out empty, so the
 * ordinary path never pays it.
 */
/**
 * Whether every page of a unit is empty on the tablet: no stroke, no highlight, no typed text, no
 * picture -- and a page with no scene at all, which is one never drawn on.
 *
 * The question `emptyBlockReport` could not answer before 2026-09-13 (desk test): the reader deleted
 * a page's whole annotation layer, the render came back blank, and the note kept the old digest,
 * because an empty block over a note with sections was taken for the parse having lost them. An
 * empty *scene* is the explanation the net was missing -- there is nothing to lose that the render,
 * written from the same scene, does not also lack. Judged on what the device sent, not on what the
 * digest or the backend made of it, so a parse that drops ink still trips the net.
 */
function isBlankUnit(pages: OcrPage[]): boolean {
	return pages.every(({ scene }) => scene === null || (scene.layers.every((layer) => layer.strokes.length === 0) && (scene.highlights ?? []).length === 0 && (scene.images ?? []).length === 0 && !scene.text));
}

async function hasSectionsToLose(noteStore: NoteStore, row: SyncIndexRow | undefined, handwritingOff: boolean): Promise<boolean> {
	if (row === undefined) return false;
	const block = extractManagedBlock((await noteStore.read(row.notePath)) ?? "");
	if (block === null) return false;
	const sections = block.replace(readActions(block), "");
	// With *Your notes on PDFs* off, handwriting leaves the note because the user said so. A quote does not.
	return handwritingOff ? /\n## Highlights\n|\^hl-/u.test(sections) : sections.includes("\n## ");
}

/**
 * The report line for a unit that rendered to an empty block, and whether the write should be
 * refused -- or null when there is nothing to report.
 *
 * The block being empty is not the loss. Transcription off writes an embed-only note every time, on
 * purpose. What must never pass silently is an **unexplained** empty block: the unit asked for
 * something and got a clean nothing back. Everything that has its own report is excluded here,
 * because a second flag for the same fact is the one users learn to ignore --
 *
 * - the backend was `unavailable` or `failed`: both have their own counter and their own notice, and
 *   an empty note is the honest result of a backend that is gone;
 * - the digest build threw: `buildUnitDigest` already pushed the error text;
 * - the backend reported nothing at all -- no per-page results and no text. That is transcription
 *   off, which returns exactly that (`OffOcrBackend`) and is the user asking for an embed-only note;
 *   it is also what an arity violation degrades to, and that has already warned on its own.
 *
 * The refusal is "never replace content with nothing", not "never write nothing". A unit with no
 * note yet -- or one whose note is already empty -- writes the empty note and only reports it.
 * Refusing there would leave a freshly tagged, genuinely blank notebook with no note at all, a skip
 * notice on every run forever, and an OCR call per run spent on a page that has nothing to read.
 *
 * Nor is it refused for a unit that is *blank on the tablet* ({@link isBlankUnit}): the reader took
 * every mark off, the render is already blank, and a note still quoting them would be the lie. The
 * write goes through and the line says why the sections went, so it is still not silent.
 */
async function emptyBlockReport(
	noteStore: NoteStore,
	params: UnitParams,
	fields: NoteFields,
	ocrStatus: OcrResult["status"],
	nothingReported: boolean,
): Promise<{ line: string; refuse: boolean } | null> {
	if (!isEmptyManagedBlock(fields)) return null;
	// The digest has entries, and all of them stand under Actions.
	if (params.digest !== "") return null;
	if (params.digestOcr === null || ocrStatus === "unavailable" || ocrStatus === "failed") return null;
	if (nothingReported) return null;

	const loses = await hasSectionsToLose(noteStore, params.previous, params.pdfBacked && !params.marginNotes);
	// A planner whose handwriting is all tasks has them, and nothing else to show.
	if (!loses && fields.actions) return null;
	if (!loses) return { line: `${params.unit} was written with neither a digest nor a transcript`, refuse: false };
	return params.blank
		? { line: `${params.unit} was written with neither a digest nor a transcript: its pages are empty on the tablet now, so the old sections went with them`, refuse: false }
		: { line: `${params.unit} would have been written with neither a digest nor a transcript; the note was left as it was`, refuse: true };
}

/**
 * What this write leaves in the row for the *next* sync to read pages back from (issue #117), as the
 * two fields to spread onto it.
 *
 * Three outcomes, and two of them store nothing:
 *
 * - **the unit is not one the store covers** -- no fingerprint was passed (a PDF-backed unit, a
 *   page-tag note), or the note has a single page and so carries no per-page headings to read back;
 * - **no OCR ran** (`keepTranscript`): the previous row's store is carried through untouched. Nothing
 *   was re-read, the device is unchanged, and the transcript was written back verbatim with its
 *   headings intact -- so what the old row said is still true, including *which backend* said it;
 * - **otherwise**: the pages read successfully, each under the hash and the heading ordinal it was
 *   written with, plus the count of quotes folded in above it so the next parse can drop them.
 *
 * A backend warning does **not** empty the store. Every warning the shipped backends raise --
 * unreachable, refused, timed out, truncated -- names pages they marked `failed`, and a failed page is
 * never in `readPages`. The rule used to skip the store on any warning, on the belief that #116's
 * truncation came back `ok` and quietly short; it comes back `failed`. What the rule actually did was
 * throw away every page already read whenever the server was down for one sync, so the next edit
 * re-read the whole notebook.
 */
function transcriptStoreFor(params: UnitParams, ocr: UnitOcr, transcriptHighlights: HighlightGroup[]): Pick<SyncIndexRow, "transcribedPages" | "transcribedWith"> {
	if (params.transcriptFingerprint === undefined || params.pageContentHash === undefined || params.unitPages <= 1) return {};
	if (params.keepTranscript !== undefined) {
		return { transcribedPages: params.previous?.transcribedPages, transcribedWith: params.previous?.transcribedWith };
	}
	return { transcribedPages: storedPages(ocr.readPages, params.pageContentHash, transcriptHighlights), transcribedWith: params.transcriptFingerprint };
}

/**
 * The pages a row remembers: what was read, under the hash it was read at and the ordinal its heading
 * was written under, plus how many quotes were folded in above it.
 *
 * Shared by the sync and by `reTranscribeAll` on purpose -- they write the same store, and the next
 * sync cannot tell which of them wrote it. Two copies of this arithmetic would be two chances for the
 * quote count to disagree with the note, and a wrong count silently shifts a page's text by a line.
 */
function storedPages(readPages: { id: string; label: number }[], hashOf: (pageId: string) => string, folded: HighlightGroup[]): StoredPage[] {
	const quotesByLabel = new Map(folded.map((group) => [group.pageLabel, group.quotes.length]));
	return readPages.map((page) => ({ id: page.id, hash: hashOf(page.id), label: page.label, quotes: quotesByLabel.get(page.label) ?? 0 }));
}

/** One transcribed page of a handwritten unit, with the day the plugin first saw it (`SyncIndexRow.firstSeen`). */
interface SeenPage {
	id: string;
	label: number;
	day: string | null;
}

/**
 * The day each transcribed page of a handwritten unit was first seen: the day its row recorded, today
 * for a page this note never had. A row written before the field existed held its pages already, on a
 * day nobody recorded, so those pages get null (`unrecordedDays`).
 *
 * Only a page with an id has a day: every page of a handwritten unit carries one (`notebookOcrPages`, the
 * page-tag path), and so does every page of a PDF read for Actions (`PdfUnitPage`).
 */
function firstSeenDays(pages: readonly OcrPage[], previous: SyncIndexRow | undefined, previousNote: string, today: string): SeenPage[] {
	const named = pages.flatMap((page) => (page.id === undefined ? [] : [{ id: page.id, label: page.pageLabel }]));
	const known = previous === undefined ? {} : (previous.firstSeen ?? unrecordedDays(previous, previousNote, named.map((page) => page.id)));
	return named.map((page) => ({ ...page, day: page.id in known ? known[page.id] : today }));
}

/**
 * What a row written before first-seen days existed says about them, as the record it would have held:
 * every page it held, on a day nobody recorded. Its store of read pages names those pages, but only the
 * ones read: a one-page notebook stores none, and a page that could not be read is missing from it, so a
 * page added since looks the same as that one. Where the row cannot tell, every page of the unit counts
 * as held -- a page added since gets no first-seen day rather than a wrong one, which would invent a
 * deadline.
 */
function unrecordedDays(previous: SyncIndexRow, previousNote: string, ids: readonly string[]): Record<string, null> {
	const stored = (previous.transcribedPages ?? []).map((page) => page.id);
	const held = stored.length === 0 || hasUnreadPage(previousNote) ? ids : stored;
	return Object.fromEntries(held.map((id) => [id, null]));
}

/**
 * Where each page the note's previous Actions block links to is in this render, found by page id. The
 * row's store of read pages names the page behind each `#page=` number of the last write -- in a
 * notebook that number is the page's ordinal, the store's label -- and every line of the block came from
 * a page read then -- or is a ticked line kept from an earlier one. This run's pages say where that page
 * is now; a page they do not hold is gone. A number the store does not name stays as it is: a row with no
 * store (a one-page notebook, a page-tag note) names no page, and a page that could not be read in the
 * last write is missing from it, though still there.
 */
function pageMoves(previous: SyncIndexRow | undefined, pages: readonly OcrPage[]): PageMoves {
	const now = new Map(pages.map((page) => [page.id, page.embedPage]));
	const moves = new Map((previous?.transcribedPages ?? []).map((page) => [page.label, now.get(page.id) ?? null]));
	return (page) => {
		const moved = moves.get(page);
		return moved === undefined ? page : moved;
	};
}

/** One transcribed page with an id, and the Actions prompt it was read with after this write (`SyncIndexRow.pagePrompts`); none for today's. */
interface PromptRecord {
	id: string;
	label: number;
	record: string | undefined;
}

/**
 * The prompt each page of the unit was read with after this write: a page that kept its text instead of
 * being read (`kept`) keeps the record it had; a page read now gets `actionsPrompt`, which is none with
 * Actions off. A page that could not be read has none: it is read again next time.
 */
function promptRecords(input: ActionsWriteInput, actionsPrompt: string | undefined): PromptRecord[] {
	const stored = input.previous?.pagePrompts ?? {};
	return input.ocrPages.flatMap((page) => {
		if (page.id === undefined) return [];
		const record = input.kept(page.id) ? stored[page.id] : input.readNow.has(page.id) ? actionsPrompt : undefined;
		return [{ id: page.id, label: page.pageLabel, record }];
	});
}

/** The records as the row stores them: the pages read for Actions alone, or none at all while there is no such page. */
function promptsOf(records: readonly PromptRecord[]): Record<string, string> | undefined {
	const read = records.flatMap(({ id, record }) => (record === undefined ? [] : [[id, record] as const]));
	return read.length === 0 ? undefined : Object.fromEntries(read);
}

/** The local day of an ISO time, `YYYY-MM-DD`: not the UTC one, as half past midnight in Vienna is still yesterday in UTC. */
function localDay(iso: string): string {
	return formatLocalDate(new Date(iso));
}

/** How one unit is read for Actions in this run: asked before its pages are read, by every path that writes a note. */
interface ActionsReading {
	/** What the block is built with, or null when the unit is not read for Actions. */
	readonly settings: ActionsSettings | null;
	/** Actions is wanted, but the reader cannot run here or not yet: an outage, not a reader the user chose. */
	readonly readerDown: boolean;
	/** What the reader is asked with. */
	readonly options: RecognizeOptions;
	/** What each page read now records as its prompt (`SyncIndexRow.pagePrompts`); none for today's prompt. */
	readonly prompt: string | undefined;
}

/**
 * Whether a run reads for Actions: with a reader that keeps the signs -- asked of the adapter that runs, so
 * a cloud provider that fell back to Apple Vision gets none.
 */
function actionsReading(actions: ActionsSettings | undefined, backend: OcrBackend): ActionsReading {
	const wanted = actions?.on === true ? actions : null;
	const settings = wanted !== null && backend.keepsSigns !== "none" ? wanted : null;
	const on = settings !== null;
	// A reader that cannot run here, or not yet, declares none as it reads no page; but that is an outage,
	// not a reader the user chose, so Actions has not stopped for the note (`stoppedActions`).
	const readerDown = wanted !== null && backend instanceof UnavailableOcrBackend;
	const options = actionsOptions(settings);
	// The Actions prompt's text, hashed; none for today's.
	return { settings, readerDown, options, prompt: on ? hashString(transcriptionPrompt("page", options)) : undefined };
}

/** What the reader is asked with: the table's own signs go into the prompt after the measured ones; the default table adds none. */
function actionsOptions(settings: ActionsSettings | null): RecognizeOptions {
	const on = settings !== null;
	const signs = settings === null ? [] : addedSigns(settings.signTable);
	return signs.length === 0 ? { actions: on } : { actions: on, signs };
}

/** A page of a PDF unit, which always has its id here. */
type PdfUnitPage = OcrPage & { readonly id: string };

/** What {@link readPdfPages} reads a PDF or EPUB unit from. */
interface PdfPagesInput {
	/** Every page of the unit, in order; the scene is null for a page never drawn on. */
	readonly pages: readonly PdfUnitPage[];
	/** The written pages to write on, by id (`formPrints`): the note's transcript is theirs. None with *Your notes on PDFs* off. */
	readonly forms: ReadonlySet<string>;
	/** What the note's transcript holds of them now, by id ({@link formTexts}). */
	readonly texts: ReadonlyMap<string, string>;
	/** The pages to read now, by id ({@link duePdfPages}). */
	readonly due: ReadonlySet<string>;
	/** The hash of a page's ink on the tablet, for a page that has some: the document's own changes with every page. */
	readonly inkHash: (pageId: string) => string;
	/** `transcriptFingerprint` of the reader this run. */
	readonly fingerprint: string;
	/** How a page is read (`pdfActionsReader`). */
	readonly look: (pageId: string) => Promise<PdfActionsAnswer>;
}

const hasInk = ({ scene }: OcrPage): boolean => scene !== null && !isDocumentText(scene) && scene.layers.some((layer) => layer.strokes.length > 0);
/** Whether a page has handwriting on it, not the highlighter alone. */
const hasPen = (page: OcrPage): boolean => hasInk(page) && page.scene!.layers.some((layer) => layer.strokes.some((stroke) => !isHighlighterOrShader(stroke.penType)));

/**
 * The text a PDF's note holds of its pages to write on, by page id, as the note shows it. Found by the
 * number the page had at the last write; a page whose section is gone or says it could not be read has none.
 */
function formTexts(forms: ReadonlySet<string>, previous: SyncIndexRow | undefined, note: string | null, unitPages: number): Map<string, string> {
	const transcript = note === null ? null : readTranscript(note);
	if (transcript === null) return new Map();
	// A note of one page prints no heading (`renderTranscript`), so its section is the whole transcript.
	const sections = unitPages <= 1 ? null : transcriptSections(transcript);
	return new Map(
		(previous?.transcribedPages ?? []).flatMap(({ id, label }): [string, string][] => {
			const section = sections === null ? transcript : sections.get(label);
			const text = section === undefined || !forms.has(id) ? null : pageText(section, 0);
			return text === null ? [] : [[id, text]];
		}),
	);
}

/**
 * The written pages of a PDF that are to be read: for Actions every one, for the transcript those to write
 * on. Due are the pages whose ink changed since they were read, by this reader, and those never read. A page
 * that is current keeps its text and its lines of the block as they are, so one new line in a planner of 300
 * pages costs one page. An earlier sign table does not make a page due, as in a notebook: the block names it.
 *
 * The note holds the text. So a page whose text is gone from it is read again, and every page is when the
 * note or its block is gone.
 */
function duePdfPages(reading: ActionsReading, backend: OcrBackend, { pages, forms, texts, inkHash, fingerprint }: Omit<PdfPagesInput, "due" | "look">, previous: SyncIndexRow | undefined, note: string | null): Set<string> {
	const forActions = reading.settings !== null || reading.readerDown;
	const gone = note === null || ((previous?.actionsLines ?? []).length > 0 && readActions(note) === "");
	const again = gone || previous?.transcribedWith !== fingerprint;
	const stored = new Map((previous?.transcribedPages ?? []).map((page) => [page.id, page]));
	const wanted = (page: PdfUnitPage): boolean => hasInk(page) && (forActions || (forms.has(page.id) && backend.id !== "off"));
	const current = ({ id }: PdfUnitPage): boolean => {
		const page = stored.get(id);
		if (again || page === undefined || page.hash !== inkHash(id)) return false;
		return page.blank === true || ((!forActions || previous?.pagePrompts?.[id] !== undefined) && (!forms.has(id) || texts.has(id)));
	};
	return new Set(pages.filter((page) => wanted(page) && !current(page)).map((page) => page.id));
}

/** What became of a PDF unit's pages, as {@link actionsWrite} takes them, and what its row records of them. */
interface PdfPagesRead extends Pick<ActionsWriteInput, "readNow" | "pages" | "kept">, Pick<PdfPagesInput, "forms" | "texts"> {
	readonly ocrPages: readonly PdfUnitPage[];
	readonly status: OcrStatus;
	readonly warnings: string[];
	/** The pages that were read, now or before, and have no words. */
	readonly blank: ReadonlySet<string>;
	/** Set when a page is still to be read, for `SyncIndexRow.ocrRetry`: whether nothing answered, or the reader refused every page. */
	readonly unread: { readonly retryable: boolean; readonly refused: boolean } | null;
	readonly store: Pick<SyncIndexRow, "transcribedPages" | "transcribedWith">;
}

/**
 * Reads the due pages of a PDF or EPUB unit, each with the headings and boxes it prints: once, for the
 * transcript and for Actions. Nothing here can cost the note: a page that cannot be read keeps the text and
 * the tasks the note has for it.
 */
async function readPdfPages(backend: OcrBackend, reading: ActionsReading, input: PdfPagesInput, previous: SyncIndexRow | undefined, onPage?: () => void): Promise<PdfPagesRead> {
	const { settings, prompt } = reading;
	const { forms, texts } = input;
	const looked = new Map<string, PdfActionsAnswer | "failed">();
	const warnings: string[] = [];
	let offline = false;
	for (const id of input.due) {
		if (settings === null && !forms.has(id)) continue;
		try {
			looked.set(id, await input.look(id));
		} catch (error) {
			console.warn("Tagged Sync: could not look at a page of a PDF for Actions", error);
			pushUnique(warnings, [`A page could not be looked at for Actions (${errorText(error)}).`]);
			looked.set(id, "failed");
			offline ||= isOfflineError(error);
		}
	}
	const ocrPages = input.pages.map((page) => {
		const answer = looked.get(page.id);
		return typeof answer === "object" ? { ...page, scene: answer.scene } : page;
	});
	const sent = ocrPages.filter(({ id }) => typeof looked.get(id) === "object");
	const ocr = await runOcr(backend, sent, onPage, undefined, reading.options);
	const answers = new Map((ocr.pages ?? []).map((page) => [page.embedPage, page]));

	const kept = (id: string): boolean => !input.due.has(id) && previous?.pagePrompts?.[id] !== undefined;
	const readNow = new Set(ocr.readPages.map((page) => page.id));
	const pages = input.pages.flatMap((page): TranscriptPage[] => {
		const labels = { pageLabel: page.pageLabel, embedPage: page.embedPage };
		const answer = looked.get(page.id);
		if (typeof answer === "object") {
			const read = answers.get(page.embedPage) ?? { ...labels, status: "failed", text: "" };
			return [answer.book && settings !== null ? { ...read, text: joinRows(read.text, settings.signTable) } : read];
		}
		if (answer === "empty" || !hasInk(page)) return [{ ...labels, status: "skipped", text: "" }];
		// A page kept with this run's prompt keeps its tasks; one kept with another is named in the block.
		return kept(page.id) && previous?.pagePrompts?.[page.id] !== prompt ? [{ ...labels, status: "ok", text: "" }] : [];
	});

	const stored = new Map((previous?.transcribedPages ?? []).map((page) => [page.id, page]));
	const blankNow = sent.filter((page) => answers.get(page.embedPage)?.status === "skipped").map((page) => page.id);
	const blank = new Set([...blankNow, ...input.pages.filter(({ id }) => !input.due.has(id) && stored.get(id)?.blank === true).map((page) => page.id)]);
	const transcribedPages = input.pages.flatMap(({ id, embedPage }): StoredPage[] => {
		// Where the page is now, read or not: the links of its tasks are moved by it (`pageMoves`).
		if (readNow.has(id)) return [{ id, hash: input.inkHash(id), label: embedPage, quotes: 0 }];
		if (blank.has(id)) return [{ id, hash: input.inkHash(id), label: embedPage, quotes: 0, blank: true }];
		const before = stored.get(id);
		// A page still to be read stays due, whoever reads next.
		return before === undefined ? [] : [{ ...before, label: embedPage, ...(input.due.has(id) ? { hash: "" } : {}) }];
	});
	const lookFailed = [...looked.values()].includes("failed");
	const down = reading.readerDown && input.due.size > 0;
	const lost = down || lookFailed || pages.some((page) => page.status === "failed");
	return {
		ocrPages,
		readNow,
		pages,
		kept,
		forms,
		texts,
		blank,
		status: down ? "unavailable" : worstOcrStatus([ocr.status, ...(lookFailed ? (["failed"] as const) : [])]),
		warnings: [...warnings, ...ocr.warnings],
		unread: lost ? { retryable: offline || ocr.retryable === true, refused: ocr.refused === true } : null,
		store: transcribedPages.length === 0 ? {} : { transcribedPages, transcribedWith: looked.size === 0 && settings === null ? previous?.transcribedWith : input.fingerprint },
	};
}

/** The digest's pages, the ones to write on marked as the transcript's. */
const withoutForms = (pages: DigestPageInput[], input: PdfPagesInput | undefined): DigestPageInput[] => pages.map((page) => (input?.forms.has(page.pageId) ? { ...page, transcribed: true } : page));

/** The pages a failed digest falls back to a transcript of: not the ones to write on, which have theirs. */
function notForms(pages: OcrPage[], read: PdfPagesRead | undefined): OcrPage[] {
	const forms = new Set((read?.ocrPages ?? []).filter(({ id }) => read!.forms.has(id)).map((page) => page.embedPage));
	return pages.filter((page) => !forms.has(page.embedPage));
}

/** The pages to write on whose text the note has neither from now nor from before. */
const unreadForms = ({ forms, readNow, blank, texts }: PdfPagesRead): string[] => [...forms].filter((id) => !readNow.has(id) && !blank.has(id) && !texts.has(id));

/**
 * A PDF's pages to write on as the note's transcript shows them: `written` for a page read now, what the
 * note has for any other. A page that could not be read keeps its earlier text until it is.
 */
function formPages({ ocrPages, readNow, blank, forms, texts }: PdfPagesRead, written: readonly TranscriptPage[]): TranscriptPage[] {
	const now = new Map(written.map((page) => [page.embedPage, page]));
	return ocrPages.flatMap(({ id, pageLabel, embedPage }): TranscriptPage[] => {
		if (!forms.has(id)) return [];
		if (readNow.has(id)) return [now.get(embedPage)!];
		if (blank.has(id)) return [{ pageLabel, embedPage, status: "skipped", text: "" }];
		const text = texts.get(id);
		return [{ pageLabel, embedPage, status: text === undefined ? "failed" : "ok", text: text ?? "" }];
	});
}

/** A page's text for a reader that shows no Markdown: its lines, without the marks of a heading and the plugin's own backslashes. */
function plainPage(text: string): string {
	return withoutPlainSigns(text)
		.split("\n")
		.map((line) => line.replace(/^#{1,6} /u, "").trim())
		.filter((line) => line !== "")
		.join("\n");
}

/**
 * What Zotero and Readwise get, which have no transcript: the digest's entries, and one note for each page
 * to write on (`DigestBuild.transcribed`) with the words of `transcript`. A page with no words has none; one
 * that could not be read has an empty one, so nothing they hold of it is taken away.
 */
function withFormNotes(pages: readonly DigestPage[], forms: readonly DigestPage[], transcript: readonly TranscriptPage[]): DigestPage[] {
	const read = new Map(transcript.map((page) => [page.embedPage, page]));
	const noted = new Map(pages.map((page) => [page.embedPage, page]));
	for (const form of forms) {
		const page = read.get(form.embedPage);
		if (page?.status === "skipped") continue;
		const notes = form.notes.map((note) => ({ ...note, text: plainPage(page?.text ?? "") }));
		const same = noted.get(form.embedPage);
		noted.set(form.embedPage, same === undefined ? { ...form, notes } : { ...same, notes: [...same.notes, ...notes] });
	}
	return [...noted.values()].sort((a, b) => a.embedPage - b.embedPage);
}

/** What {@link actionsWrite} builds the note's Actions part from: a unit just read, and the note it replaces. */
interface ActionsWriteInput {
	readonly ocrPages: readonly OcrPage[];
	/** The pages the reader read now, by id (`UnitOcr.readPages`): each records this run's prompt. */
	readonly readNow: ReadonlySet<string>;
	/** The pages as they go into the transcript: the reader's answer, a failed page's earlier text put back. */
	readonly pages: TranscriptPage[] | null;
	/** A page that kept its text instead of being read now, so it keeps its prompt record. */
	readonly kept: (pageId: string) => boolean;
	readonly previous: SyncIndexRow | undefined;
	/** The note this write replaces, "" for none. */
	readonly previousText: string;
	readonly embedPath: string;
	/** The local day of the write, `YYYY-MM-DD`. */
	readonly today: string;
	readonly pdfBacked: boolean;
	/** A render-only rebuild's block, kept as it is: it has no per-page answer to read. */
	readonly keepActions?: string;
}

/** The note's Actions part: the pages as the note shows them, the block, and what the row records for them. */
interface ActionsWrite {
	readonly pages: TranscriptPage[] | null;
	readonly actions: string;
	readonly row: Pick<SyncIndexRow, "firstSeen" | "pagePrompts" | "yearAnchor" | "actionsLines" | "actionsPageLines" | "actionsInks" | "deletedTasks">;
}

/** The task lines the last write left in a row's note; none for a note without a row. */
function writtenTasks(row: SyncIndexRow | undefined): WrittenTasks {
	const note = row?.actionsLines ?? [];
	return { note, page: row?.actionsPageLines ?? note, ink: row?.actionsInks };
}

/**
 * The Actions block of a note and the row fields behind it: one function for every path that writes a
 * note -- the sync and both re-transcribe commands -- so the same pages give the same note.
 */
function actionsWrite(reading: ActionsReading, input: ActionsWriteInput): ActionsWrite {
	const { settings, prompt } = reading;
	const records = promptRecords(input, prompt);
	// Actions come only from pages read with the current prompt.
	const recordOf = new Map(records.map((page) => [page.label, page.record]));
	const readForActions = (page: TranscriptPage): boolean => recordOf.get(page.pageLabel) === prompt;
	// Recorded whether or not Actions is on, so a page synced now keeps its day for when it is.
	// Not so in a PDF: until Actions is on, its notes are the digest's, and a book has hundreds of pages.
	const tracked = !input.pdfBacked || settings !== null || reading.readerDown;
	const seen = tracked ? firstSeenDays(input.pdfBacked ? input.ocrPages.filter(hasInk) : input.ocrPages, input.previous, input.previousText, input.today) : [];
	const yearAnchor = input.previous?.yearAnchor ?? input.today;
	// The pages as the note shows them: on a page read for Actions, a drawn box the sign table holds is
	// written as that box. Elsewhere it stays a checkbox, as no task in the block stands for it.
	const pages = settings === null ? input.pages : (input.pages?.map((page) => (readForActions(page) ? { ...page, text: withBoxes(page.text, settings.signTable) } : page)) ?? null);
	// The pages the block lists anew; every other page keeps what the block last listed for it.
	const reread = (pages ?? []).filter(readForActions);
	// A page with nothing on it to read ("skipped") has no prompt record, but its open tasks are gone from it.
	const rereadPages = new Set([...reread, ...(pages ?? []).filter((page) => page.status === "skipped")].map((page) => page.embedPage));
	// The pages read, but not for Actions: the block names them.
	const others = (pages ?? []).filter((page) => page.status === "ok" && !readForActions(page));
	const readWhileOff = others.filter((page) => recordOf.get(page.pageLabel) === undefined).map((page) => page.pageLabel);
	const readWithEarlierTable = others.filter((page) => recordOf.get(page.pageLabel) !== undefined).map((page) => page.pageLabel);
	// From the pages as read for Actions this run or kept from the store, so an unchanged page gives the
	// same block, with the ticks the note's block has; a page not read for Actions keeps the lines the
	// block last listed for it. A render-only rebuild (`keepActions`) has no per-page answer to read, and
	// keeps the block the note already has. A reader that cannot run keeps the block exactly as it is.
	// Without Actions otherwise -- a reader that keeps no signs, Pro ended, the switch off -- the block
	// stays as last written and says since when it no longer updates, the render-only rebuild included.
	// Either way its links follow pages that moved, as the row stored with this write does.
	const moves = pageMoves(input.previous, input.ocrPages);
	const previousBlock = readActions(input.previousText);
	const previous = noteTasks(previousBlock, writtenTasks(input.previous));
	// The tasks the user deleted: from earlier writes, and the lines written last time that are gone now. A
	// note without its block -- deleted by hand, and written again now -- says nothing about its single tasks.
	const missing = previousBlock === "" ? [] : previous.missing;
	const deleted = [...movedDeleted(input.previous?.deletedTasks ?? [], moves), ...deletedTasks(missing, moves)];
	// The pages as the note last showed them, by label: a ticked line whose words are no longer on its page
	// gives its tick to no new line. A page the note shows no text for -- no section, as in a one-page note,
	// or a page that could not be read -- counts as showing it: nothing says the words left.
	const shown = transcriptSections(readTranscript(input.previousText) ?? "");
	const fresh = (label: number, text: string): boolean => {
		const section = shown.get(label);
		return section === undefined || section.startsWith("> [!") || section.split("\n").some((line) => normalWords(line).endsWith(text));
	};
	const rendered =
		settings !== null && input.keepActions === undefined
			? renderActions({
					embedPath: input.embedPath,
					items: actionItems(reread, { yearAnchor, order: settings.dateOrder, firstSeen: new Map(seen.map((page) => [page.label, page.day])) }, settings.signTable, input.ocrPages, settings.tag),
					previous: previous.tasks,
					moves,
					reread: (page) => rereadPages.has(page),
					others: otherPagesLine(readWhileOff, readWithEarlierTable),
					heading: settings.heading,
					fresh,
					deleted,
				})
			: null;
	const kept = movedActions(previousBlock, previous.tasks, moves);
	const actions = rendered !== null ? rendered.block : settings !== null || reading.readerDown ? kept.block : stoppedActions(kept.block, input.today);
	const lines = taskLines(actions);
	const { pageLines, inks } = rendered ?? kept;
	const remembered = rendered?.deleted ?? deleted;
	return {
		// After the tasks are taken from them, on every page ever read for Actions: one kept with an earlier
		// sign table shows its signs as drawn too.
		pages: settings === null ? pages : (pages?.map((page) => (recordOf.get(page.pageLabel) === undefined ? page : { ...page, text: withPlainSigns(page.text, settings.signTable) })) ?? null),
		actions,
		row: {
			firstSeen: tracked ? Object.fromEntries(seen.map((page) => [page.id, page.day])) : input.previous?.firstSeen,
			pagePrompts: promptsOf(records),
			yearAnchor: tracked ? (seen.some((page) => page.day === null) ? yearAnchor : undefined) : input.previous?.yearAnchor,
			actionsLines: lines.length === 0 ? undefined : lines,
			actionsPageLines: pageLines.every((line, at) => line === lines[at]) ? undefined : pageLines,
			actionsInks: inks.every((ink) => ink === "") ? undefined : inks,
			deletedTasks: remembered.length === 0 ? undefined : remembered,
		},
	};
}

/**
 * The render with the unit's text layer laid over it. A layer that cannot be made leaves the render as
 * it was: the page still looks right, and only the search inside it is missing (spec §2.7).
 */
async function withTextLayer(pdf: Uint8Array, scenes: RmPage[], layer: ReadonlyMap<number, LayerLine[]>): Promise<Uint8Array> {
	try {
		return await addTextLayer(pdf, scenes, scenes.map((_, index) => layer.get(index + 1) ?? []));
	} catch (error) {
		console.warn("Tagged Sync: could not add the text layer, the render is written without it", error);
		return pdf;
	}
}

/**
 * The text each page's layer carries: what the page was read as, from the backend or the store, or --
 * for a unit that keeps its whole transcript -- the page's section of the note, read back as the store
 * reads it. A failed page has no text here (spec §2.7).
 */
function layerTexts(ocr: UnitOcr, keptTranscript: string | undefined, pageCount: number): { embedPage: number; text: string }[] {
	if (keptTranscript === undefined) return (ocr.pages ?? []).filter((page) => page.status === "ok");
	// One page prints no heading (`renderTranscript`), so its section is the whole transcript. No quote
	// bullets to drop: a quote is highlighted typed text, and `reusableTranscript` keeps no unit with any.
	const sections = pageCount === 1 ? new Map([[1, keptTranscript]]) : transcriptSections(keptTranscript);
	return [...sections].flatMap(([label, section]) => {
		const text = pageText(section, 0);
		return text === null ? [] : [{ embedPage: label, text }];
	});
}

/**
 * Each page's text layer, by `embedPage`: the words the backend read with positions where it did
 * (Apple Vision, one reading), else the page's transcript placed on the boxes `reader` reads for it
 * (spec §2.1). A page that failed has no transcript and so no layer (spec §2.7).
 */
async function unitLayer(
	reader: LayerReader | undefined,
	backend: OcrBackend,
	scenes: RmPage[],
	ocr: UnitOcr,
	keptTranscript: string | undefined,
): Promise<ReadonlyMap<number, LayerLine[]>> {
	const layer = new Map(ocr.layer);
	if (reader === undefined || readsNothing(backend)) return layer;
	const texts = layerTexts(ocr, keptTranscript, scenes.length).filter((page) => !layer.has(page.embedPage));
	if (texts.length === 0) return layer;
	const reads = await reader.readLayer(texts.map((page) => scenes[page.embedPage - 1]));
	texts.forEach((page, index) => {
		const lines = reads[index];
		if (lines) layer.set(page.embedPage, placeWords(page.text, lines));
	});
	return layer;
}

/**
 * How one render's layer went. A page counts as layered only when the written render carries words on
 * it: a page with no boxes, a page the backend failed on, and every page of a render the layer could
 * not be laid over all count against it (spec §2.7). Left out is what a page's transcript holds beyond
 * what was placed.
 */
function layerTally(scenes: RmPage[], texts: { embedPage: number; text: string }[], layer: ReadonlyMap<number, LayerLine[]>, laid: boolean): TextLayerTally {
	const placedOn = (embedPage: number) => (laid ? (layer.get(embedPage) ?? []).reduce((sum, line) => sum + line.words.length, 0) : 0);
	const placed = scenes.map((_, index) => placedOn(index + 1));
	return {
		pages: scenes.length,
		layered: placed.filter((count) => count > 0).length,
		placed: placed.reduce((sum, count) => sum + count, 0),
		leftOut: texts.reduce((sum, page) => sum + Math.max(0, transcriptWords(page.text).length - placedOn(page.embedPage)), 0),
	};
}

/** Hands a unit to the Readwise recorder, with what may name its book. */
async function recordForReadwise(
	recorder: ReadwiseRecorder,
	{ epub, ...unit }: NonNullable<UnitParams["readwise"]>,
	{ docId, embedPath, visibleName, paper }: { docId: string; embedPath: string; visibleName: string; paper?: ZoteroNoteParts["paper"] },
): Promise<void> {
	await recorder.record({
		...unit,
		docId,
		embedPath,
		sources: async () => {
			// A book that cannot be fetched is still recorded, under the name the tablet gives it.
			const book = await epub?.().catch(() => null);
			return { ...(paper ? { zotero: paper } : {}), ...(book ? { epub: book } : {}), visibleName };
		},
	});
}

/** Reads the unit, then writes the attachment + note (via `write`) and builds the index row for one produced note (notebook- or page-granularity). Rendering is the caller's job -- see the fileType branch in `runSync`. */
async function writeUnit(
	deps: Pick<SyncDeps, "attachmentStore" | "noteStore" | "now" | "ocrBackend" | "layerReader" | "zotero" | "readwise" | "actions"> & { attachmentsFolder: string; newNoteId: () => string },
	params: UnitParams,
	write: (fields: NoteFields) => Promise<string>,
): Promise<WriteUnitResult> {
	const reading = actionsReading(deps.actions, deps.ocrBackend);
	const ocr: UnitOcr =
		params.keepTranscript !== undefined
			? // No OCR ran, so there is no fingerprint to stamp and nothing to store. A render-bump-only
				// rebuild therefore leaves the store as it was, and the notebook's next real change does
				// its one catch-up round (ticket 03).
				{ status: "ok", warnings: [], pages: null, text: params.keepTranscript, readPages: [] }
			: await runOcr(deps.ocrBackend, params.ocrPages, params.onPage, params.reused, params.pdfBacked ? {} : reading.options);
	const pdf = params.pdfPages ?? null;
	// Once, after the transcript and before the empty-block check below: the transcript is what the
	// render carries as its text layer.
	let pdfBytes = params.pdfBytes;
	let textLayer: TextLayerTally | null = null;
	if (params.renderScenes !== undefined) {
		const layer = await unitLayer(deps.layerReader, deps.ocrBackend, params.renderScenes, ocr, params.keepTranscript);
		pdfBytes = await withTextLayer(params.pdfBytes, params.renderScenes, layer);
		// Off macOS there is no layer to count (spec §2.6). The same bytes back mean no layer went on:
		// none to lay, or one that could not be laid.
		if (deps.layerReader !== undefined) {
			textLayer = layerTally(params.renderScenes, layerTexts(ocr, params.keepTranscript, params.renderScenes.length), layer, pdfBytes !== params.pdfBytes);
		}
	}
	const embedPath = await writeAttachment(deps.attachmentStore, deps.attachmentsFolder, params.docId, params.pageId, pdfBytes);

	const synced = deps.now();
	const today = localDay(synced);
	// The note this write replaces, as it stands now: the ticks made in Obsidian under its Actions block
	// go into the new block, and a row whose note is gone tells write-back what the user deleted.
	const previousNote = params.previous === undefined ? null : await deps.noteStore.read(params.previous.notePath);
	const previousText = previousNote ?? "";
	// The quotes folded into the transcript: the note is rendered from them, and the store records how
	// many of them sat above each page so the next parse can drop exactly those.
	const transcriptHighlights = params.transcriptHighlights;
	const { pages, actions, row: actionsRow } = actionsWrite(reading, {
		...(pdf ?? {
			ocrPages: params.ocrPages,
			readNow: new Set(ocr.readPages.map((page) => page.id)),
			pages: ocr.pages,
			// A page kept from the store, or with the note's whole transcript, keeps the record it had.
			kept: (pageId) => params.keepTranscript !== undefined || params.reused?.has(pageId) === true,
			keepActions: params.keepActions,
		}),
		previous: params.previous,
		previousText,
		embedPath,
		today,
		pdfBacked: params.pdfBacked,
	});
	// Under Off the note shows no transcript, as a notebook's does not.
	const forms = pdf === null || deps.ocrBackend.id === "off" ? [] : formPages(pdf, pages!);
	// A digest that failed falls back to a transcript of the other pages: one section holds both, in page order.
	const pdfTranscript = forms.length === 0 ? ocr.pages : [...(ocr.pages ?? []), ...forms].sort((a, b) => a.embedPage - b.embedPage);
	// A margin note that is a task stands under Actions, not in the digest too. Zotero and Readwise below
	// get every note, as they have no Actions.
	const noted = withFormNotes(params.digestPages, params.digestForms ?? [], forms);
	const digestPages = withoutTasks(params.digestPages, actionsRow.actionsPageLines ?? actionsRow.actionsLines ?? []);
	const digest = digestPages === null ? params.digest : renderDigest(embedPath, digestPages);
	const fields: NoteFields = {
		docId: params.docId,
		pageId: params.pageId,
		pageIndex: params.pageIndex,
		tag: params.tag,
		source: params.source,
		embedPath,
		highlights: params.highlights,
		transcript: renderTranscript(embedPath, pdf === null ? pages : pdfTranscript, ocr.text, { highlights: transcriptHighlights, unitPages: params.unitPages }),
		digest,
		// The Obsidian half completes first, always (spec §3.4): write-back runs after this note is
		// written, so its line and its per-quote links can only be in the note the second write makes.
		zoteroLine: null,
		...(params.sent === undefined ? {} : { sent: params.sent }),
		actions,
	};

	// Between building the block and writing it, the only moment both the finished note and the one it
	// would replace are known. The attachment above is already written and stays: the embed is
	// correct, and it is what the retry would write again anyway.
	const off = pdf !== null && pdf.forms.size > 0 && deps.ocrBackend.id === "off";
	const empty = await emptyBlockReport(deps.noteStore, params, fields, ocr.status, off || (ocr.pages === null && ocr.text === ""));
	if (empty?.refuse === true) return { written: null, emptyBlock: empty.line, textLayer };

	// Asked before the write puts the note back: a row whose note is not on disk is one the user
	// deleted by hand (the self-heal is what brought the document here), and write-back reads that
	// as "start over" for what they deleted in Zotero too -- see `WriteBackInput.noteWasDeleted`.
	const noteWasDeleted = params.previous !== undefined && previousNote === null;
	const notePath = await write(fields);

	// ⚠️ Everything Zotero happens **after** that line and nowhere else (spec §3.4.1). The note above
	// is complete: every highlight the tablet had is in it, at a path the index is about to name. What
	// follows can fail in every way a network and somebody else's application can fail, and all it
	// costs is the second write below.
	let zotero: ZoteroNoteParts | undefined;
	let withZotero = fields;
	if (params.zotero !== undefined && deps.zotero !== undefined) {
		const unit = params.zotero;
		// A page to write on whose text is missing says nothing about the notes Zotero holds of it.
		const known = new Set(forms.filter((page) => page.status !== "failed").map((page) => page.embedPage));
		const unread = new Set((params.digestForms ?? []).filter((page) => !known.has(page.embedPage)).map((page) => page.source?.index));
		zotero = await deps.zotero.run({
			docId: params.docId,
			visibleName: params.source,
			notePath,
			pages: noted,
			covered: unit.covered.filter((index) => !unread.has(index)),
			addedPages: unit.addedPages,
			noteWasDeleted,
			md5: () => unit.md5(),
			// The bytes just written, so Zotero gets the vault's render exactly (Zotero spec §4.1); a page
			// tag's one-page render is never uploaded.
			...(params.pageId === null ? { render: { bytes: pdfBytes, md5: () => md5Hex(pdfBytes) } } : {}),
		});
		// Rewritten only where there is something to add. A vault with no Zotero, a document that is
		// not linked and a licence that lapsed all arrive here with nothing, and the note keeps the
		// one write it already had.
		if (zotero.line !== null || Object.keys(zotero.links).length > 0) {
			// The digest is re-rendered from the same entries and the same embed path the first render
			// used, so the only difference between the two writes is the `in Zotero` link per quote.
			withZotero = { ...fields, zoteroLine: zotero.line, digest: renderDigest(embedPath, digestPages ?? [...params.digestPages], zotero.links) };
			await writeNote(deps.noteStore, "", withZotero, notePath);
		}
	}

	// After the Zotero pass, which is what names the paper the book may be named after (spec §11 P21).
	// Nothing here can fail the write: the recorder is pure, and the book's fetch is caught below.
	if (params.readwise !== undefined && deps.readwise !== undefined) {
		await recordForReadwise(deps.readwise, { ...params.readwise, pages: noted }, { docId: params.docId, embedPath, visibleName: params.source, paper: zotero?.paper });
	}

	// Carried from the row this write replaces -- which is the rename's source row when a mapped tag
	// was renamed, so the note keeps its identity across that too -- and only minted for a note that
	// has never had one. Minted even with the feature off: it costs an index field, and a note that
	// gets its keys later is then already the note it was.
	const noteId = params.previous?.noteId ?? deps.newNoteId();

	// After the body write, not inside it: the managed block and its hash know nothing about
	// frontmatter, so a hand-edited `---` block never freezes the note the way a block edit does.
	let frontmatterTags: string[] | undefined;
	let frontmatterVersion: number | undefined;
	if (params.frontmatter !== null) {
		const written = await deps.noteStore.read(notePath);
		if (written !== null) {
			const applied = applyFrontmatter(
				written,
				// The Zotero keys are spread in rather than defaulted, and that is the whole of §5's
				// lapsed licence: with no pass there is no `zoteroKey` field at all, which `frontmatter.ts`
				// reads as "I do not know" and leaves whatever the note already carries exactly where it is.
				{ ...params.frontmatter, ...zotero?.keys, synced: formatLocalMinute(new Date(synced)), noteId },
				params.previous?.frontmatterTags ?? [],
			);
			if (applied.content !== written) await deps.noteStore.write(notePath, applied.content);
			frontmatterTags = applied.ownTags;
			// Stamped only where the keys were actually written: a row stamped with the feature off
			// would tell the backfill pass it is current when its note carries nothing.
			frontmatterVersion = FRONTMATTER_KEYS_VERSION;
		}
	}

	const syncKey =
		params.pageId === null
			? notebookSyncKey(params.docId, params.tag)
			: pageSyncKey(params.docId, params.pageId, params.tag);

	const highlightCount = params.highlights.reduce((count, group) => count + group.quotes.length, 0);
	const store = pdf?.store ?? transcriptStoreFor(params, ocr, transcriptHighlights);

	return {
		emptyBlock: empty?.line ?? null,
		textLayer,
		written: {
			row: {
				syncKey,
				docId: params.docId,
				pageId: params.pageId,
				tag: params.tag,
				entryHash: params.entryHash,
				pageHash: params.pageHash,
				notePath,
				status: "active",
				syncedAt: synced,
				renderVersion: RENDER_VERSION,
				blockHash: managedBlockHash(withZotero),
				highlightCount,
				frontmatterTags,
				...store,
				...actionsRow,
				noteId,
				frontmatterVersion,
			},
			ocr: pdf === null ? ocr.status : worstOcrStatus([ocr.status, pdf.status]),
			ocrWarnings: [...ocr.warnings, ...(pdf?.warnings ?? [])],
			shrink: shrinkWarning(params, highlightCount),
			zoteroNotices: zotero?.notices ?? [],
		},
	};
}

/**
 * Whether the note behind `row` has been edited inside the managed block. The fence warning is an
 * HTML comment, so it is invisible in Reading and Live Preview: correcting a misread word in
 * `## Transcript` looks like an ordinary edit and used to be erased on the next sync. Losing a user's
 * own words is the one failure that cannot be undone, so a changed block stops the write.
 *
 * Deliberately false when there is nothing to compare -- an unprotected old row, a note that is gone,
 * or a note whose fence the user removed outright. Each of those is already handled elsewhere, and
 * guessing "edited" here would strand a note no sync could ever repair.
 *
 * Asked of orphaned rows too, and that is not incidental. An orphaned row still names a file, and
 * reviving it writes to that name -- while the note behind it spent the whole orphaned period as an
 * ordinary file the user could edit, delete, or replace. Two ways it stops belonging to this row:
 * the user corrected it by hand, or a rename put a *different* synced note there (possible once this
 * row's own note was deleted, so the name looked free). Skipping the active check would overwrite
 * both, silently, and the second one loses a note nobody was warned about.
 */
async function isBlockEdited(noteStore: NoteStore, row: SyncIndexRow | undefined): Promise<boolean> {
	if (row === undefined || row.blockHash === undefined) return false;
	return blockEditedIn(await noteStore.read(row.notePath), row);
}

/** `isBlockEdited` for a note already read: the same answer, without reading it twice. */
function blockEditedIn(content: string | null, row: SyncIndexRow): boolean {
	if (content === null || row.blockHash === undefined) return false;
	const block = extractManagedBlock(content);
	if (block === null) return false;
	return blockHashOf(block) !== row.blockHash || noteTasks(block, writtenTasks(row)).added;
}

/**
 * True if an unchanged notebook must still be opened because its currently mapped notebook tags do
 * not match its active rows. This catches both direct tags and inherited folder tags. Folder tag
 * changes only update the collection hash, not each descendant document hash, so the ordinary
 * per-document change gate cannot see additions, removals, or renames on its own.
 */
function hasNotebookTagStateToReconcile(
	rows: Record<string, SyncIndexRow>,
	tagRouter: TagRouter,
	docId: string,
	notebookTags: string[],
): boolean {
	const current = new Set(notebookTags.filter((tag) => tagRouter.resolveFolder(tag) !== null));
	const active = new Set(
		Object.values(rows)
			.filter((row) => row.docId === docId && row.pageId === null && row.status === "active")
			.map((row) => row.tag),
	);
	return current.size !== active.size || [...current].some((tag) => !active.has(tag));
}

function hasRowWithStatus(rows: Record<string, SyncIndexRow>, docId: string, status: SyncRowStatus): boolean {
	return Object.values(rows).some((row) => row.docId === docId && row.status === status);
}

/**
 * True if this row's tag now maps to a different folder than the one its note was written under --
 * the user re-targeted the mapping in settings. Only the mapping fingerprint sees such a change at
 * all (nothing moves on the reMarkable side), so without this the per-document gates would skip the
 * note and it would stay in the old folder forever.
 *
 * Compared against the row's `folder`, never against where the note lies: a note the user moved
 * out of the mapped folder sits outside it too, and reading that as a re-target re-fetched,
 * re-transcribed and dragged home every moved note on the next full scan (#101). A row without the
 * field is not re-targeted -- the load-time stamp gives every row one.
 *
 * And only while the note still lies in that folder. A note the user moved out of it was sorted
 * deliberately, and the sync honoured that on every run since -- a re-target in settings says
 * where the tag's notes go by default, not that this one belongs there after all. So the moved note
 * stays put and is overwritten where it lies, the same as before the re-target; a note still in the
 * old folder follows the mapping. The #101 reporter keeps every synced note outside the mapped
 * folder, sorted by device hierarchy; one re-target would otherwise pull all of them back.
 *
 * A row whose tag is no longer mapped at all is not re-targeted, it is gone: that is the orphan path.
 *
 * Trailing slashes are cosmetic, so both sides are trimmed before comparing: the mapping is stored
 * as the user typed it ("Old/" is legal), while the load-time stamp's dirname branch never produces
 * one -- compared raw, the two spellings of one folder read as a re-target and re-import the whole
 * tag, the very thing this predicate exists to prevent.
 */
function isRetargeted(row: SyncIndexRow, tagRouter: TagRouter): boolean {
	if (row.status !== "active" || row.folder === undefined) return false;
	const folder = tagRouter.resolveFolder(row.tag);
	const written = row.folder.replace(/\/+$/, "");
	return folder !== null && written !== folder.replace(/\/+$/, "") && parentFolder(row.notePath) === written;
}

function hasRetargetedRow(rows: Record<string, SyncIndexRow>, tagRouter: TagRouter, docId: string): boolean {
	return Object.values(rows).some((row) => row.docId === docId && isRetargeted(row, tagRouter));
}

/**
 * The managed frontmatter key set's version. Bumped when a key is added or its value changes
 * meaning, so already-written notes are brought up to date by one pass instead of waiting for a
 * document to change -- which, for a vault that has settled, never happens (document-level change
 * detection leaves an unchanged document unopened).
 *
 * 2: `remarkable-pages`, `remarkable-page` (#107) and `remarkable-note-id` (#109).
 */
export const FRONTMATTER_KEYS_VERSION = 2;

/**
 * True if this note's frontmatter predates the current key set, and so needs one backfill write.
 *
 * Read by the caller that runs the one-time pass at the end of a sync (`main.ts`), not by the engine
 * itself: the pass module imports the engine, so the engine cannot call it back.
 */
export function isStaleFrontmatter(row: SyncIndexRow): boolean {
	return row.status === "active" && (row.frontmatterVersion ?? 0) < FRONTMATTER_KEYS_VERSION;
}

/** True if this note was rendered by an older renderer, or with another *Notebook background*, and so needs re-rendering even though the device side hasn't changed. */
function isStaleRender(row: SyncIndexRow): boolean {
	return row.status === "active" && ((row.renderVersion ?? 0) < RENDER_VERSION || row.redraw === true);
}

/** `row` carrying `ocrRetry`, or without one when there is nothing to retry. */
function withOcrRetry(row: SyncIndexRow, ocrRetry: SyncIndexRow["ocrRetry"]): SyncIndexRow {
	const { ocrRetry: _previous, ...rest } = row;
	return ocrRetry === undefined ? rest : { ...rest, ocrRetry };
}

/**
 * How long a digest whose server did not answer, or failed, waits before an auto-sync tries it again.
 * Without a wait, a server that stays off for days had every auto-sync download and render the PDF, ask
 * the dead server once per margin note, and rewrite the note -- only to fail the same way. A different
 * backend or model does not wait, and neither does "Sync now" (`SyncDeps.manual`): both are the user
 * doing something about it.
 */
const OCR_RETRY_INTERVAL_MS = 60 * 60 * 1000;

/**
 * True if this note's digest lost transcriptions that this run has a new chance at: a different
 * backend or model is set now -- the downloaded model, after a sync that ran before it was ready --
 * or the same settings may get past it now, because the user started this run by hand or the hour
 * since has passed (`OCR_RETRY_INTERVAL_MS`). Never under a backend that reads nothing (`retryKey`
 * null, see `runSync`). See `SyncIndexRow.ocrRetry`.
 */
function ocrRetryDue(row: SyncIndexRow, retryKey: string | null, now: string, manual: boolean): boolean {
	if (retryKey === null || row.status !== "active" || row.ocrRetry === undefined) return false;
	if (row.ocrRetry.with !== retryKey) return true;
	return row.ocrRetry.retryable && (manual || Date.parse(now) - Date.parse(row.ocrRetry.at) >= OCR_RETRY_INTERVAL_MS);
}

/**
 * Marks every active row stale, so the next sync rewrites every note even though nothing changed on
 * the device. Called when a *setting* changes what a note contains -- F20's margin notes -- which
 * `RENDER_VERSION` cannot express: that is a constant, bumped for code changes, and it has no way to
 * say "this vault's output rule changed". Without this the toggle would sit there doing nothing until
 * the device happened to change, which reads as a broken switch.
 *
 * `docIds` limits it to those documents: a Zotero switch turned on concerns the Zotero-linked ones
 * only (Zotero spec §10 P7), and the Zotero pass runs only for a document that is written.
 */
export function invalidateRenders(index: SyncIndex, docIds?: readonly string[]): SyncIndex {
	const rows: Record<string, SyncIndexRow> = {};
	for (const [key, row] of Object.entries(index.rows)) {
		const { renderVersion: _dropped, ...withoutVersion } = row;
		rows[key] = row.status === "active" && (docIds === undefined || docIds.includes(row.docId)) ? withoutVersion : row;
	}
	return { ...index, rows };
}

/**
 * Makes exactly these notes due, by their sync key. For a command that asked about one note: its whole
 * document would take a hand-edited sibling with it, and a sync skips that row without restoring its
 * version, so the document would reopen, and its other notes be read again, on every sync.
 *
 * They are PDFs, and every page of them is read again, not only those that changed; with `forActions` for
 * Actions too.
 */
export function invalidateRows(index: SyncIndex, keys: readonly string[], forActions = false): SyncIndex {
	const rows = { ...index.rows };
	for (const key of keys) {
		if (rows[key] === undefined) continue;
		const { renderVersion: _dropped, pagePrompts, transcribedPages, ...withoutVersion } = rows[key];
		rows[key] = {
			...withoutVersion,
			// The pages stay known by the number they had in the note, and none of them counts as read.
			...(transcribedPages === undefined ? {} : { transcribedPages: transcribedPages.map((page) => ({ ...page, hash: "" })) }),
			...(forActions || pagePrompts === undefined ? {} : { pagePrompts }),
		};
	}
	return { ...index, rows };
}

/**
 * The start of every sync: makes every note due when *Your notes on PDFs* differs from what the last
 * sync ran with, and only then. Moved here from the switch itself, which invalidated on every change:
 * knocked off and straight back on, it read every margin note in the vault again -- on a paid backend,
 * a bill for a slip of the finger. Absent means a vault from before this was recorded, whose notes
 * match the switch as far as anyone knows. True when `data` changed and must be saved now, for the
 * reason `startReadwiseRecording` gives.
 */
export function settleMarginNotesChoice(data: { syncIndex: SyncIndex; marginNotes: boolean; marginNotesSynced?: boolean }): boolean {
	if (data.marginNotesSynced === data.marginNotes) return false;
	if (data.marginNotesSynced !== undefined) data.syncIndex = invalidateRenders(data.syncIndex);
	data.marginNotesSynced = data.marginNotes;
	return true;
}

/**
 * The same for *Notebook background* (Pro), for the notebooks only: `on` is the switch and the licence
 * together (`notebookBackgroundOn`). A licence that ended draws no new backgrounds and takes none away,
 * so only the switch itself makes the notes due when it goes off. Nothing is read again for it (`redraw`).
 */
export function settleNotebookBackground(data: { syncIndex: SyncIndex; notebookBackground: boolean; notebookBackgroundDrawn?: boolean; undrawnTemplates?: string[] }, on: boolean): boolean {
	if ((data.notebookBackgroundDrawn ?? false) === on) return false;
	if (on || !data.notebookBackground) {
		const rows = Object.entries(data.syncIndex.rows).map(([key, row]): [string, SyncIndexRow] => [
			key,
			// Only a PDF or a book has a source page count, and a render that keeps its own background.
			row.status === "active" && row.sourcePageCount === undefined ? { ...row, redraw: true } : row,
		]);
		data.syncIndex = { ...data.syncIndex, rows: Object.fromEntries(rows) };
	}
	// Every notebook is drawn again, so the names are gathered anew.
	delete data.undrawnTemplates;
	data.notebookBackgroundDrawn = on;
	return true;
}

/**
 * The same for the two *Into Zotero* switches: nothing changed on the tablet, so without this a switch
 * would wait for a change before anything reached Zotero (Zotero spec §10 P7). Only a switch that went
 * on makes the linked documents due; off stops new writes and leaves every document as it is.
 */
export function settleZoteroSwitches(
	data: { syncIndex: SyncIndex; zotero: { writeText: boolean; addRender: boolean }; zoteroSwitchesSynced?: { writeText: boolean; addRender: boolean } },
	linkedDocIds: readonly string[],
): boolean {
	const { writeText, addRender } = data.zotero;
	const last = data.zoteroSwitchesSynced;
	if (last?.writeText === writeText && last.addRender === addRender) return false;
	if (last && ((writeText && !last.writeText) || (addRender && !last.addRender))) data.syncIndex = invalidateRenders(data.syncIndex, linkedDocIds);
	data.zoteroSwitchesSynced = { writeText, addRender };
	return true;
}

/**
 * The `ocrRetry.with` of a row marked by `markLegacyOcrLosses`. No backend's fingerprint is ever this,
 * so the first sync under a backend that reads anything finds the retry due at once (`ocrRetryDue`).
 */
export const LEGACY_OCR_RETRY = "legacy";

/**
 * Marks for one retry every note that a version before `ocrRetry` existed wrote with handwriting it
 * could not read. Such a row carries no `ocrRetry`, so no sync read its PDF again: the device is
 * unchanged. A user on 1.8.3 still saw the notes 1.8.2 had lost,
 * and only switching "Handwritten notes" off and on read them -- a step nobody finds on their own.
 *
 * Run once per vault (`TaggedSyncData.legacyOcrLossesMarked`), not on every sync: a note can keep the
 * sentence after a retry that read everything -- the model answered and found no words -- and marked
 * again it would be read again on every sync. The note itself is the only record of the loss, so this
 * reads every active note once; a note whose model honestly found nothing is read once more for it.
 */
export async function markLegacyOcrLosses(index: SyncIndex, noteStore: NoteStore, now: string, ocrBackend: OcrBackend): Promise<SyncIndex> {
	// Off writes the sentence for every margin note, because it never looked, and 1.8.3 gives such a
	// note no retry on purpose (`buildUnitDigest`). A vault on Off most likely wrote its notes under Off,
	// and marked, the first Sync now after switching to a paid backend would read -- and bill -- every
	// margin note in the library. So under a backend that reads nothing the pass marks nothing; the
	// caller still sets the flag.
	if (readsNothing(ocrBackend)) return index;
	const rows: Record<string, SyncIndexRow> = { ...index.rows };
	let marked = false;
	for (const [key, row] of Object.entries(index.rows)) {
		if (row.status !== "active" || row.ocrRetry !== undefined) continue;
		// A courtesy, not part of the sync: a note the vault cannot hand over is skipped. Thrown, it stopped
		// every sync before the tablet was opened, worded as a tablet failure, and the flag was never set.
		let content: string | null;
		try {
			content = await noteStore.read(row.notePath);
		} catch {
			continue;
		}
		// Not a note the user edited: a sync never overwrites their own words (`isBlockEdited`), so its
		// retry would never be spent, and the row would count as waiting for good.
		if (!content?.includes(NOT_TRANSCRIBED) || blockEditedIn(content, row)) continue;
		rows[key] = withOcrRetry(row, { with: LEGACY_OCR_RETRY, retryable: false, at: now });
		marked = true;
	}
	return marked ? { ...index, rows } : index;
}

/**
 * How many documents a later sync is to read again for lost transcriptions, for "Copy diagnostics".
 * Documents, not rows: a PDF tagged page by page has a row, and a digest, per tag.
 */
export function pendingOcrRetries(index: SyncIndex): number {
	return new Set(Object.values(index.rows).filter((row) => row.status === "active" && row.ocrRetry !== undefined).map((row) => row.docId)).size;
}

/**
 * True if any active row (optionally narrowed to one doc) points at a note that's gone missing
 * from the vault -- e.g. the user deleted it by hand. A hash-unchanged sync would otherwise never
 * notice, since nothing changed on the reMarkable side to trip the hash gates. Local-only reads,
 * so this stays cheap in the common case (nothing missing).
 */
async function hasMissingActiveNote(noteStore: NoteStore, rows: Record<string, SyncIndexRow>, docId?: string): Promise<boolean> {
	for (const row of Object.values(rows)) {
		if (row.status !== "active") continue;
		if (docId !== undefined && row.docId !== docId) continue;
		if ((await noteStore.read(row.notePath)) === null) return true;
	}
	return false;
}

interface TagRename {
	oldRow: SyncIndexRow;
	newTag: string;
}

/**
 * Diffs a unit's (notebook's, or one page's) previously-active tags against its currently-mapped
 * tags. A clean 1:1 swap is a rename (spec §7 "tag changed to a different folder-tag" -> move);
 * anything messier (0 or 2+ on either side) falls back to orphaning whatever dropped out, and lets
 * the caller create fresh notes for whatever's new (spec §7 "conflicting page->folder tags").
 */
function diffUnitTags(previousRows: SyncIndexRow[], currentTags: string[]): { rename: TagRename | null; orphan: SyncIndexRow[] } {
	const currentSet = new Set(currentTags);
	const previousTagSet = new Set(previousRows.map((row) => row.tag));
	const removed = previousRows.filter((row) => !currentSet.has(row.tag));
	const added = currentTags.filter((tag) => !previousTagSet.has(tag));

	if (removed.length === 1 && added.length === 1) {
		return { rename: { oldRow: removed[0], newTag: added[0] }, orphan: [] };
	}
	return { rename: null, orphan: removed };
}

/**
 * Orphaning is index-only (invisible-sync-state 02): flip the row's status in `data.json`. Nothing
 * is written into the note -- with frontmatter gone there's no `sync-status` to surface, and the
 * user chose to drop the in-note signal. The flip still stops re-creation/duplication and excludes
 * the row from re-transcribe.
 */
function orphanRow(rows: Record<string, SyncIndexRow>, row: SyncIndexRow): void {
	rows[row.syncKey] = { ...row, status: "orphaned" };
}

/**
 * Picks the writer for a unit. A rename moves the existing note into `folder`; otherwise write, with
 * `existingRow`'s `notePath` making it an in-place overwrite when a row already exists, and a fresh
 * first-free-path write when it doesn't.
 *
 * A re-targeted row moves as well, even without a rename: the tag kept its name and the *mapping*
 * was re-targeted in settings. Moving keeps the note's identity and its backlinks, and when the
 * note is gone (deleted by hand) `move` is a no-op, so it is simply written where the mapping now
 * says it belongs -- rather than back into the folder it was mapped to last time. A note the user
 * merely moved is not re-targeted and is overwritten where it lies (#101).
 */
function resolveWriter(
	noteStore: NoteStore,
	tagRouter: TagRouter,
	rename: TagRename | null,
	folder: string,
	existingRow: SyncIndexRow | undefined,
): (fields: NoteFields) => Promise<string> {
	if (rename) return (fields) => moveNote(noteStore, rename.oldRow.notePath, folder, fields);
	if (existingRow !== undefined && isRetargeted(existingRow, tagRouter)) return (fields) => moveNote(noteStore, existingRow.notePath, folder, fields);
	return (fields) => writeNote(noteStore, folder, fields, existingRow?.notePath ?? null);
}

/** Retires the rename's source row once its note has landed at the new syncKey. */
function consumeRename(rows: Record<string, SyncIndexRow>, rename: TagRename | null): void {
	if (rename) delete rows[rename.oldRow.syncKey];
}

/** A document's own tags plus the ones it inherits from the collections it sits in. */
function entryAndInheritedTagNames(entry: Entry, entriesById: ReadonlyMap<string, Entry>): string[] {
	return [...new Set([...tagNames(entry.tags), ...inheritedFolderTagNames(entry, entriesById)])];
}

/**
 * The level-2 gate: whether this document has to be opened at all.
 *
 * An orphaned row on its own is not a reason. It used to be -- so a doc that reappears after being
 * deleted (whose hash may come back identical) would not stay `orphaned` forever -- but that
 * reopened every doc that had ever lost a tag on every full scan, and for a PDF-backed doc a reopen
 * is a download, a render and a per-cluster transcription on a metered backend (#101). The vanish
 * pass now clears the hash of the rows it orphans, so a doc that comes back fails the hash check
 * instead; a row orphaned per-tag while its doc was open keeps the current hash and costs nothing.
 * A note deleted out from under an active row is still a reason: nothing on the device says so.
 */
async function needsDocumentOpen(
	noteStore: NoteStore,
	rows: Record<string, SyncIndexRow>,
	tagRouter: TagRouter,
	entry: Entry,
	entryAndInheritedTags: string[],
	rerenderDue: (row: SyncIndexRow) => boolean,
): Promise<boolean> {
	if (findEntryHash(rows, entry.id) !== entry.hash) return true;
	return (
		hasNotebookTagStateToReconcile(rows, tagRouter, entry.id, entryAndInheritedTags) ||
		hasRetargetedRow(rows, tagRouter, entry.id) ||
		Object.values(rows).some((row) => row.docId === entry.id && rerenderDue(row)) ||
		(await hasMissingActiveNote(noteStore, rows, entry.id))
	);
}

type PageTagRef = NonNullable<DocumentContent["pageTags"]>[number];

/** The tags of a document that resolve to a folder, at both granularities. */
interface MappedTags {
	notebook: string[];
	page: PageTagRef[];
}

function mappedTags(tagRouter: TagRouter, entryAndInheritedTags: string[], content: DocumentContent | LegacyDocumentContent): MappedTags {
	const notebookTags = [...new Set([...entryAndInheritedTags, ...tagNames(content.tags)])];
	return {
		notebook: notebookTags.filter((tag) => tagRouter.resolveFolder(tag) !== null),
		page: (content.pageTags ?? []).filter((pageTag) => tagRouter.resolveFolder(pageTag.name) !== null),
	};
}

/**
 * The tags of a document the vault sent, with every mapped page tag made a document tag (send spec
 * §6.1, ADR 0002): one note per mapped tag for the whole document, and no page notes. The user tags
 * pages, not documents, and the review of a spec is the whole document -- marks on the pages left
 * untagged included. `promoted` is what the document gate needs later and cannot see in the listing.
 *
 * A tag on a page the document no longer has is dropped, as `planUnits` drops it for a page note.
 * Called by the pre-scan and the run alike, so both plan the same units (§12 F1).
 */
function promotePageTags(mapped: MappedTags, livePageIds: ReadonlySet<string>): { mapped: MappedTags; promoted: string[] } {
	const promoted = [...new Set(mapped.page.filter((pageTag) => livePageIds.has(pageTag.pageId)).map((pageTag) => pageTag.name))];
	return { mapped: { notebook: [...new Set([...mapped.notebook, ...promoted])], page: [] }, promoted };
}

/**
 * The tags the document gate holds a document's active notebook rows against: the listing's, and for
 * a sent document the page tags its last opening promoted (send spec §6.1). The listing carries no
 * page tags, so without them a note from a promoted page tag never matches, and every reviewed sent
 * document is opened on every sync -- the cost #101 removed once. They are current whenever the hash
 * is: a page tag lives in `.content`, and changing it changes the document's hash.
 */
function gateTags(sends: StoredVaultSends, docId: string, entryAndInheritedTags: string[]): string[] {
	return [...entryAndInheritedTags, ...(sendFor(sends, docId)?.promotedTags ?? [])];
}

/** One note this document would produce, with every decision behind it already made. */
interface UnitPlan {
	/** null for a notebook-tag unit. */
	pageId: string | null;
	tag: string;
	existingRow: SyncIndexRow;
	/** The row this unit overwrites: the rename's source row when the tag moved, otherwise its own. */
	writtenRow: SyncIndexRow;
	rename: TagRename | null;
	/** Set when the unit is reached but not written, so the caller can count it the way it always has. */
	skip: "edited" | null;
	/** Pages of real work: every live page for a notebook tag, 1 for a page tag, 0 when skipped. */
	steps: number;
}

interface DocumentPlan {
	notebook: UnitPlan[];
	pages: (UnitPlan & { pageId: string })[];
	/** Rows whose tag is gone, for the caller to orphan. */
	orphan: SyncIndexRow[];
}

/**
 * Every unit a document produces this round, decided once. Two callers walk this: the pre-scan, which
 * sums `steps` into the progress bar's denominator, and `runSync`, which does the work. Deciding it
 * twice is what would let the bar promise a note the run then skips -- and the tag diff is where such
 * a disagreement would be least visible, because a rename changes *which row* a unit overwrites.
 *
 * Both diffs are computed up front, which is equivalent to `runSync`'s old order: notebook rows carry
 * `pageId === null` and page rows do not, so the two sets are disjoint and neither loop could ever
 * have moved a row the other one reads.
 */
async function planUnits(
	noteStore: NoteStore,
	rows: Record<string, SyncIndexRow>,
	tagRouter: TagRouter,
	entry: Entry,
	mapped: MappedTags,
	docPages: DocPageRef[],
	pageContentHash: (pageId: string) => string,
	rerenderDue: (row: SyncIndexRow) => boolean,
): Promise<DocumentPlan> {
	const livePageIds = new Set(docPages.map((page) => page.id));
	const plan: DocumentPlan = { notebook: [], pages: [], orphan: [] };

	// Diff against what was last synced for this notebook to catch a tag renamed to a different
	// folder-tag (move, preserving the note's identity/backlinks) vs. a tag that's simply gone
	// (orphan) -- see diffUnitTags. Only previously-*active* rows count: an already-orphaned row
	// has no bearing on what's "removed" this round.
	const previousNotebookRows = Object.values(rows).filter(
		(row) => row.docId === entry.id && row.pageId === null && row.status === "active",
	);
	const notebookDiff = diffUnitTags(previousNotebookRows, mapped.notebook);
	plan.orphan.push(...notebookDiff.orphan);

	// Notebook-tag notes reassemble every live page once the notebook has changed: rows for these
	// carry no per-page hash (spec §7's row schema), so there's no cheaper way to know which of its
	// pages are safe to skip -- only page-tag rows track that. A note that is current is left alone,
	// though: a document also opens for another note's sake, and one edited by hand keeps it open on
	// every sync, which re-read this note's margin notes each time.
	for (const tag of mapped.notebook) {
		const rename = notebookDiff.rename?.newTag === tag ? notebookDiff.rename : null;
		const existingRow = rows[notebookSyncKey(entry.id, tag)];
		if (
			!rename &&
			existingRow?.status === "active" &&
			existingRow.entryHash === entry.hash &&
			!isRetargeted(existingRow, tagRouter) &&
			!rerenderDue(existingRow) &&
			(await noteStore.read(existingRow.notePath)) !== null
		) {
			continue;
		}
		// Checked before rendering and before OCR: a note we will not write must not cost a download,
		// a render, or -- on a metered backend -- money. On a rename the note about to be rewritten is
		// the *old* row's, which has no row at this tag's key yet.
		const writtenRow = rename?.oldRow ?? existingRow;
		const edited = await isBlockEdited(noteStore, writtenRow);
		plan.notebook.push({ pageId: null, tag, existingRow, writtenRow, rename, skip: edited ? "edited" : null, steps: edited ? 0 : docPages.length });
	}

	// Same diff, per tagged (and still-live) page -- a page's tags are their own independent unit.
	const previousPageRows = Object.values(rows).filter(
		(row) => row.docId === entry.id && row.pageId !== null && row.status === "active",
	);
	const liveTagsByPage = new Map<string, string[]>();
	for (const pageTag of mapped.page) {
		if (!livePageIds.has(pageTag.pageId)) continue; // tagged page no longer exists on the device
		liveTagsByPage.set(pageTag.pageId, [...(liveTagsByPage.get(pageTag.pageId) ?? []), pageTag.name]);
	}
	const pageRenames = new Map<string, TagRename>();
	const pageIds = new Set([...previousPageRows.map((row) => row.pageId!), ...liveTagsByPage.keys()]);
	for (const pageId of pageIds) {
		const pageDiff = diffUnitTags(
			previousPageRows.filter((row) => row.pageId === pageId),
			liveTagsByPage.get(pageId) ?? [],
		);
		plan.orphan.push(...pageDiff.orphan);
		if (pageDiff.rename) pageRenames.set(pageId, pageDiff.rename);
	}

	for (const pageTag of mapped.page) {
		if (!livePageIds.has(pageTag.pageId)) continue; // tagged page no longer exists on the device
		const rename = pageRenames.get(pageTag.pageId)?.newTag === pageTag.name ? pageRenames.get(pageTag.pageId)! : null;
		const existingRow = rows[pageSyncKey(entry.id, pageTag.pageId, pageTag.name)];
		// level 3: page unchanged, don't re-render it -- unless it's currently orphaned (revive), a
		// rename target, its tag was re-targeted to another folder, its note went missing from the
		// vault (deleted by hand), it was rendered by an older renderer, or its digest lost
		// transcriptions this run has a new chance at. The last three have to be here as well as at the
		// document gate: nothing on the device changes when the renderer, a mapping or the backend
		// does, so a page-tag note whose page never changes again would keep an outdated render -- or
		// the old folder, or its unread margin notes -- forever.
		if (
			!rename &&
			existingRow?.status === "active" &&
			!isRetargeted(existingRow, tagRouter) &&
			existingRow.pageHash === pageContentHash(pageTag.pageId) &&
			!rerenderDue(existingRow) &&
			(await noteStore.read(existingRow.notePath)) !== null
		) {
			continue;
		}

		// As above: refuse before spending anything on a note we will not write.
		const writtenRow = rename?.oldRow ?? existingRow;
		const edited = await isBlockEdited(noteStore, writtenRow);
		plan.pages.push({ pageId: pageTag.pageId, tag: pageTag.name, existingRow, writtenRow, rename, skip: edited ? "edited" : null, steps: edited ? 0 : 1 });
	}

	return plan;
}

/**
 * How wide the pre-scan fans out. One round trip per candidate walked serially is seconds of dead air
 * before the bar can appear, and a bound of 6 is strictly more conservative than what already ships:
 * a notebook's pages are rendered with an unbounded `Promise.all` (paced one layer down, by
 * `obsidianFetch`, since issue #160). The scan only reads, so a partial failure costs nothing written.
 */
const SCAN_PARALLELISM = 6;

/** Drives the progress bar through one run. See `progressTicker`. */
interface ProgressTicker {
	/** A unit is starting: `steps` pages of work on `document`, for `tag`. */
	start: (steps: number, document: string, tag: string, step: WorkStep) => void;
	/** The sub-phase changed; the count did not. */
	step: (step: WorkStep) => void;
	/** One page finished transcribing. Handed straight to a backend, so it stands on its own. */
	page: () => void;
	/** The unit is over, one way or another. */
	finish: () => void;
}

/**
 * The progress arithmetic, shared by both engines so they cannot count differently.
 *
 * `done` only ever grows, and a unit contributes exactly the steps the scan counted for it: its pages
 * as each finishes, then everything that never reported individually when the unit ends. That last
 * part is what makes a backend which cannot report per page -- Vision, `off`, a reused transcript --
 * indistinguishable from one that can, as far as the total is concerned.
 *
 * The clamp in `page()` is per unit, and there is deliberately none on `done` itself: a scan that
 * disagreed with the run has to show up as a total that does not add up, rather than being quietly
 * papered over.
 */
function progressTicker(report: (progress: SyncProgress) => void, total: number): ProgressTicker {
	let done = 0;
	let unitDone = 0;
	let unitTotal = 0;
	let document = "";
	let tag = "";

	// A run with nothing to do never enters the working phase at all, so `total: 0` is never sent.
	const emit = (step: WorkStep): void => {
		if (total > 0) report({ phase: "working", done, total, document, tag, step, unitDone, unitTotal });
	};

	return {
		start: (steps, unitDocument, unitTag, step) => {
			unitDone = 0;
			unitTotal = steps;
			document = unitDocument;
			tag = unitTag;
			emit(step);
		},
		step: emit,
		page: () => {
			if (unitDone >= unitTotal) return;
			unitDone++;
			done++;
			emit("transcribing");
		},
		finish: () => {
			done += unitTotal - unitDone;
			unitDone = unitTotal;
			emit("writing");
		},
	};
}

/** What the pre-scan learned before the first note is written. */
interface Workload {
	/** Pages of real work the run will report. 0 means there is nothing to write at all. */
	total: number;
	/** Documents whose content could not be read, by id, with the error. Binding: the run skips them too. */
	unreadable: Map<string, unknown>;
	stopped: boolean;
}

/**
 * Counts the work before any of it is done, so the progress bar has an honest denominator.
 *
 * It costs nothing to hold: `rmapi-js` caches hash-addressed and the plugin opens one session per
 * run, so every fetch here is a cache hit when the run repeats it. The scan therefore keeps nothing
 * of its own -- it only fills the cache earlier.
 *
 * A document that cannot be read is **0 steps and skipped by the run as well**, so it is reported
 * once and the denominator stays exact. Its `entryHash` is left alone either way, so the next sync
 * picks it up again.
 */
async function scanWorkload(
	deps: SyncDeps,
	rows: Record<string, SyncIndexRow>,
	documents: Entry[],
	entriesById: ReadonlyMap<string, Entry>,
	report: (progress: SyncProgress) => void,
	shouldStop: () => boolean,
	rerenderDue: (row: SyncIndexRow) => boolean,
	sends: StoredVaultSends,
): Promise<Workload> {
	const { api, tagRouter } = deps;
	const unreadable = new Map<string, unknown>();

	// Local only -- a hash comparison and a few vault reads -- so the candidate count is known almost
	// at once, and the user is not left watching a spinner while the counting itself is counted.
	const candidates: { entry: Entry; tags: string[] }[] = [];
	for (const entry of documents) {
		if (shouldStop()) return { total: 0, unreadable, stopped: true };
		const tags = entryAndInheritedTagNames(entry, entriesById);
		if (await needsDocumentOpen(deps.noteStore, rows, tagRouter, entry, gateTags(sends, entry.id, tags), rerenderDue)) candidates.push({ entry, tags });
	}

	let checked = 0;
	let stopped = false;
	// Shared across the workers on purpose: it is "the document this scan reached last", which is what
	// a display can honestly say while six of them are open at once.
	let current = "";
	report({ phase: "scanning", checked, candidates: candidates.length });

	const steps = await mapWithConcurrency(candidates, SCAN_PARALLELISM, async ({ entry, tags }) => {
		if (shouldStop()) {
			stopped = true;
			return 0;
		}
		current = entry.visibleName;
		report({ phase: "scanning", checked, candidates: candidates.length, document: current });
		try {
			let content: DocumentContent | LegacyDocumentContent;
			try {
				content = (await api.getContent(entry)) as DocumentContent | LegacyDocumentContent;
			} catch (error) {
				console.warn(`Tagged Sync: failed to read "${entry.visibleName}" during sync, skipping`, error);
				unreadable.set(entry.id, error);
				return 0;
			}

			const mapped = mappedTags(tagRouter, tags, content);
			// A document opened only to orphan rows writes no note, so it is no steps -- and it does not
			// need its files fetched to say so.
			if (mapped.notebook.length === 0 && mapped.page.length === 0) return 0;

			const pdfBacked = isPdfBacked(content);
			const { pages: pageHashes } = await getDocumentFiles(api, entry.id, entry.hash);
			const docPages = orderedPages(content, new Set(pageHashes.keys()), pdfBacked);
			const plan = await planUnits(
				deps.noteStore,
				rows,
				tagRouter,
				entry,
				isCovered(sends, entry.id) ? promotePageTags(mapped, new Set(docPages.map((page) => page.id))).mapped : mapped,
				docPages,
				(pageId) => (pdfBacked ? entry.hash : (pageHashes.get(pageId) ?? entry.hash)),
				rerenderDue,
			);
			return [...plan.notebook, ...plan.pages].reduce((sum, unit) => sum + unit.steps, 0);
		} catch (error) {
			// Anything else that goes wrong while merely counting is left to the run, which meets it
			// exactly as it always has. The denominator is then short by this document -- a bar that
			// jumps, against a sync that behaves as before.
			console.warn(`Tagged Sync: could not measure "${entry.visibleName}" up front`, error);
			return 0;
		} finally {
			report({ phase: "scanning", checked: ++checked, candidates: candidates.length, document: current });
		}
	});

	return { total: steps.reduce((sum, count) => sum + count, 0), unreadable, stopped };
}

/**
 * Runs the full one-way sync pipeline: enumerate -> hash-diff -> download -> render -> OCR -> write note,
 * for every mapped tag at both granularities (spec §7).
 */
export async function runSync(deps: SyncDeps, previousIndex: SyncIndex): Promise<SyncResult> {
	const { api, tagRouter, now, ocrBackend } = deps;
	const attachmentsFolder = deps.attachmentsFolder ?? DEFAULT_ATTACHMENTS_FOLDER;
	const newNoteId = deps.newNoteId ?? (() => crypto.randomUUID());
	const writeDeps = { attachmentStore: deps.attachmentStore, noteStore: deps.noteStore, now, attachmentsFolder, ocrBackend, layerReader: deps.layerReader, newNoteId, zotero: deps.zotero, readwise: deps.readwise, actions: deps.actions };
	const report = deps.onProgress ?? (() => {});
	const shouldStop = deps.shouldStop ?? (() => false);

	report({ phase: "scanning", checked: 0, candidates: 0 });
	const [rootHash] = await api.raw.getRootHash();
	const mappings = tagRouter.fingerprint();
	// The stale-render check has to happen here too, not just per doc: nothing on the device changes
	// when the renderer does, so an unchanged root hash would otherwise return before any doc is
	// even looked at, and notes rendered by an older version would never be corrected. The mappings
	// fingerprint is here for the same reason from the other side: a settings change moves nothing
	// on the device.
	// A digest's lost transcriptions likewise, since a backend or a server coming back moves nothing.
	const transcriptKey = transcriptFingerprint(ocrBackend.fingerprint);
	// Null under a backend that reads nothing: Off differs from the backend a note failed under, so
	// without it switching to Off reopened and rewrote every PDF with a pending retry, for a build that
	// reads nothing -- and spent the retry the real backend still needs. A retry is still written with
	// `transcriptKey`, "unavailable" included, so the downloaded model differs from it once it is ready.
	const retryKey = readsNothing(ocrBackend) ? null : transcriptKey;
	// One clock reading for the whole run, handed to the pre-scan too: the gate, the scan and the plan
	// must agree on whether a retry is due, or a sync that crosses the hour would count a unit its own
	// plan then skips.
	const startedAt = now();
	const rerenderDue = (row: SyncIndexRow) => isStaleRender(row) || ocrRetryDue(row, retryKey, startedAt, deps.manual ?? false);
	const staleRenders = Object.values(previousIndex.rows).some(rerenderDue);
	if (rootHash === previousIndex.rootHash && mappings === previousIndex.mappings && !staleRenders && !(await hasMissingActiveNote(deps.noteStore, previousIndex.rows))) {
		return { index: previousIndex, documentIds: null, stopped: false, notesWritten: 0, unavailableOcrUnits: 0, failedOcrUnits: 0, editedNotesSkipped: 0, documentsSkipped: 0, shrunkNotes: 0, relaidDocuments: 0, reusedPageTranscriptions: 0, pageTranscriptionsConsidered: 0, textLayer: null, skipErrors: [], backendWarnings: [], zoteroNotices: [], vaultSendNotices: [], screenSeen: null, sendMarks: {} };
	}

	const rows: Record<string, SyncIndexRow> = { ...previousIndex.rows };
	let notesWritten = 0;
	let unavailableOcrUnits = 0;
	let failedOcrUnits = 0;
	let editedNotesSkipped = 0;
	// Rows whose note was deliberately left alone this round -- the user edited inside its managed
	// block, or the unit rendered to nothing and the note it has is worth more. Their entryHash must
	// NOT be bumped, or the next sync's level-2 check would skip the whole document and the user would
	// never hear about it again.
	const untouchedKeys = new Set<string>();
	const skippedDocIds = new Set<string>();
	const skipErrors: string[] = [];
	// Nobody answered for some document. Like a stopped run, this one then keeps the previous rootHash:
	// with the new one, the next sync would call the vault up to date without that document. Not for a
	// document that fails for a reason of its own, which would have every sync list the whole account.
	let unanswered = false;
	const skipDocument = (docId: string, message: string, error: unknown): void => {
		skipErrors.push(`${message}: ${errorText(error)}`);
		skippedDocIds.add(docId);
		if (isOfflineError(error)) unanswered = true;
	};
	const backendWarnings: string[] = [];
	const zoteroNotices: string[] = [];
	/**
	 * What the Zotero half of one note had to say, into both channels it belongs in.
	 *
	 * Deduplicated for the report and not for diagnostics, because they answer different questions: a
	 * document synced under two mapped tags is two notes of one paper, and the reader is owed the
	 * sentence once -- while "which notes did not get their highlights" is a count, and dropping the
	 * second one there would lose a note.
	 */
	const reportZotero = (notices: readonly string[]): void => {
		pushUnique(zoteroNotices, notices);
		skipErrors.push(...notices);
	};
	let shrunkNotes = 0;
	let relaidDocuments = 0;
	// Pages this run did not have to read again, for the diagnostics line. The characteristic bug
	// report for issue #117 is "I edited a page and the transcript did not update", and this is what
	// answers it without a round of questions.
	let reusedPageTranscriptions = 0;
	let pageTranscriptionsConsidered = 0;
	let textLayer: TextLayerTally | null = null;
	const countLayer = (unit: TextLayerTally | null): void => {
		if (unit === null) return;
		textLayer = textLayer === null ? unit : { pages: textLayer.pages + unit.pages, layered: textLayer.layered + unit.layered, placed: textLayer.placed + unit.placed, leftOut: textLayer.leftOut + unit.leftOut };
	};
	// Read off what a render already parsed, so the guess for *Tablet* costs no request of its own.
	let screenSeen: ScreenSeen | null = null;
	const sawScreen = (entry: Entry, scenes: readonly (RmPage | null)[]): void => {
		screenSeen = newerScreen(screenSeen, screenDeclaredBy(scenes, entry.lastModified));
	};
	// Read once, before the pre-scan: the scan and the run must agree on which documents the vault sent,
	// or the bar would count page units the run then writes as one note. The origin line alone reads
	// the live record, so a rename made during the run is in the note it writes.
	const sends = deps.vaultSends?.() ?? {};
	const sendMarks: Record<string, SyncMarks> = {};
	const markPromoted = (docId: string, promoted: string[]): void => {
		const before = sendFor(sends, docId)?.promotedTags ?? [];
		if (before.length !== promoted.length || promoted.some((tag) => !before.includes(tag))) sendMarks[docId] = { ...sendMarks[docId], promotedTags: promoted };
	};
	const vaultSendNotices: string[] = [];
	/**
	 * "Marks on it but no sync tag" (send spec §6.5), for a sent copy no mapped tag reaches. The listing
	 * does not say whether a document has ink, so this costs one look at its files -- once per change of
	 * its hash, and never again once said. A look that fails says nothing and is not remembered, so the
	 * next sync looks again. An entry this build cannot read has no flags to keep, and is left alone.
	 * Neither is a copy with any row, orphaned included: a note did come back, only its tag went since.
	 */
	const sayNoTag = async (entry: Entry): Promise<void> => {
		const send = sendFor(sends, entry.id);
		if (send === null || send.saidNoTag || send.inkCheckedHash === entry.hash) return;
		if (Object.values(rows).some((row) => row.docId === entry.id)) return;
		let marked: boolean;
		try {
			marked = (await getDocumentFiles(api, entry.id, entry.hash)).pages.size > 0;
		} catch (error) {
			skipErrors.push(`failed to look for marks on "${entry.visibleName}": ${errorText(error)}`);
			return;
		}
		sendMarks[entry.id] = { ...sendMarks[entry.id], inkCheckedHash: entry.hash, ...(marked ? { saidNoTag: true as const } : {}) };
		if (marked) vaultSendNotices.push(noTagNotice(entry.visibleName, tagRouter.tags()));
	};
	/**
	 * "Handwriting not read" (§6.5), once per sent copy however many of its notes were built without it.
	 * Not for an entry this build cannot read: the flag would go into it and never be read back.
	 */
	const sayUnread = (entry: Entry): void => {
		const send = sendFor(sends, entry.id);
		if (send === null || send.saidUnread || sendMarks[entry.id]?.saidUnread) return;
		sendMarks[entry.id] = { ...sendMarks[entry.id], saidUnread: true };
		vaultSendNotices.push(unreadNotice(entry.visibleName));
	};

	// Keeps the previous rootHash (and mappings fingerprint) so an interrupted run is re-scanned
	// rather than mistaken for done.
	const checkpoint = deps.saveIndex
		? () => deps.saveIndex!({ rootHash: previousIndex.rootHash, mappings: previousIndex.mappings, rows: { ...rows } })
		: async () => {};

	/**
	 * How a stopped run leaves: checkpoint whatever this document has produced so far, then hand back
	 * the *checkpoint's* index rather than the final one. The new `rootHash`/`mappings` stay unwritten,
	 * so a caller that persists this regardless still cannot mark the vault up to date -- the next sync
	 * re-scans instead of short-circuiting at the level-1 gate above. The orphan sweep after the loop is
	 * skipped by construction: a run that walked only part of the enumeration has no business deciding
	 * which units have disappeared.
	 */
	let documentIds: string[] | null = null;
	const stopHere = async (): Promise<SyncResult> => {
		await checkpoint();
		return {
			index: { rootHash: previousIndex.rootHash, mappings: previousIndex.mappings, rows },
			documentIds,
			stopped: true,
			notesWritten,
			unavailableOcrUnits,
			failedOcrUnits,
			editedNotesSkipped,
			documentsSkipped: skippedDocIds.size,
			shrunkNotes,
			relaidDocuments,
			reusedPageTranscriptions,
			pageTranscriptionsConsidered,
			textLayer,
			skipErrors,
			backendWarnings,
			zoteroNotices,
			vaultSendNotices,
			screenSeen,
			sendMarks,
		};
	};

	const entries = await api.listItems();
	const entriesById = new Map(entries.map((entry) => [entry.id, entry]));
	const drawing = { background: deps.notebookBackground ?? false };
	const reading = actionsReading(deps.actions, ocrBackend);
	const readBackground = drawing.background || reading.settings !== null ? backgroundReader(api, entries, drawing.background ? deps.onUndrawnTemplate : undefined) : undefined;
	// A trashed document is not a document any more: it still enumerates (the tombstone only comes
	// with the next cloud sync) and its own tags and page tags are still in its `.content`, so
	// without this it would keep writing notes -- and the orphan sweep below would keep it alive.
	const documents = entries.filter((entry) => entry.type === "DocumentType" && !isInTrash(entry, entriesById));
	documentIds = documents.map((entry) => entry.id);

	const workload = await scanWorkload(deps, rows, documents, entriesById, report, shouldStop, rerenderDue, sends);
	// Nothing has been written yet, so there is nothing to checkpoint -- but the caller still has to
	// hear that this run was stopped rather than finished.
	if (workload.stopped) return stopHere();
	for (const [docId, error] of workload.unreadable) skipDocument(docId, `failed to read "${entriesById.get(docId)?.visibleName}" during sync`, error);

	const bar = progressTicker(report, workload.total);

	for (const entry of documents) {
		// Also here, not just at the unit loops below: most documents are skipped by the level-2 gate
		// without producing a unit at all, and a stop must not have to walk hundreds of them first.
		if (shouldStop()) return stopHere();
		const entryAndInheritedTags = entryAndInheritedTagNames(entry, entriesById);

		// The scan already failed to read this one, and said so. Trying again would report it twice.
		if (workload.unreadable.has(entry.id)) continue;
		if (!(await needsDocumentOpen(deps.noteStore, rows, tagRouter, entry, gateTags(sends, entry.id, entryAndInheritedTags), rerenderDue))) continue; // level 2

		let content: DocumentContent | LegacyDocumentContent;
		try {
			content = (await api.getContent(entry)) as DocumentContent | LegacyDocumentContent;
		} catch (error) {
			console.warn(`Tagged Sync: failed to read "${entry.visibleName}" during sync, skipping`, error);
			skipDocument(entry.id, `failed to read "${entry.visibleName}" during sync`, error);
			continue;
		}

		const mapped = mappedTags(tagRouter, entryAndInheritedTags, content);
		const covered = isCovered(sends, entry.id);

		// Nothing mapped now, and nothing previously active to potentially orphan -- truly nothing to do.
		const hasPreviouslyActiveRow = hasRowWithStatus(rows, entry.id, "active");
		if (mapped.notebook.length === 0 && mapped.page.length === 0 && !hasPreviouslyActiveRow) {
			if (covered) {
				markPromoted(entry.id, []);
				await sayNoTag(entry);
			}
			continue;
		}

		// A PDF-backed doc's pages are a source PDF with handwritten annotations layered on top. The
		// render composites the two: each page shows the source page with its `.rm` annotation scene
		// drawn over it (see renderAnnotatedPdf). Notebook tag -> every page; page tag -> just that
		// page.
		const pdfBacked = isPdfBacked(content);

		// One base per document; each unit adds its own selector tag and write timestamp. The tags are
		// the document's -- page tags stay out (spec) -- so a page-tag note still carries at least its
		// own selector, which is what keeps `FROM #remarkable` universal.
		const frontmatterBase = deps.frontmatter
			? {
					modified: deviceModified(entry.lastModified),
					folder: folderPathOf(entry, entriesById),
					type: content.fileType === "epub" ? ("epub" as const) : content.fileType === "pdf" ? ("pdf" as const) : ("notebook" as const),
					pinned: entry.pinned,
					uuid: entry.id,
				}
			: null;
		const docTags = [...new Set([...entryAndInheritedTags, ...tagNames(content.tags)])];

		const { pages: pageHashes, images: imageFiles, epub: epubFile } = await getDocumentFiles(api, entry.id, entry.hash);
		const liveIds = new Set(pageHashes.keys());
		const docPages = orderedPages(content, liveIds, pdfBacked);
		// A document the vault sent comes back as one note per tag (send spec §6.1), and the page tags
		// that made it so are handed back for the document gate of the next sync.
		let planned = mapped;
		if (covered) {
			const promotion = promotePageTags(mapped, new Set(docPages.map((page) => page.id)));
			planned = promotion.mapped;
			markPromoted(entry.id, promotion.promoted);
		}
		const sent = covered ? sendFor(sends, entry.id) : null;

		// Counted from the pages that have a source page, so a page *added* on the device -- which
		// changes the document's own page count and nothing about the book -- is not mistaken for a
		// re-layout.
		const sourcePageCount = pdfBacked ? docPages.filter((page) => !page.appended).length : null;
		if (sourcePageCount !== null) {
			const before = Object.values(rows).find(
				(row) => row.docId === entry.id && row.status === "active" && row.sourcePageCount !== undefined && row.sourcePageCount !== sourcePageCount,
			)?.sourcePageCount;
			if (before !== undefined) {
				skipErrors.push(relaidWarning(entry.visibleName ?? entry.id, before, sourcePageCount));
				relaidDocuments++;
			}
		}
		const pageOrder = docPages.map((page) => page.id);
		const pageRefById = new Map(docPages.map((page) => [page.id, page]));
		const places = addedPagePlaces(docPages);

		// Defined here rather than beside `frontmatterBase`, because the page keys are per *unit* and
		// need `docPages`: a notebook-tag note covers every live page, a page-tag note exactly one, and
		// that difference is the whole point of `remarkable-pages` as a cost signal (#107). A page-tag
		// unit whose page has since gone from the device still costs one page and simply has no
		// position, so `page` falls back to absent rather than to 0.
		const unitFrontmatter = (tag: string, pageId: string | null): Omit<NoteFrontmatter, "synced" | "noteId"> | null =>
			frontmatterBase === null
				? null
				: {
						...frontmatterBase,
						tags: namespacedTags([...docTags, tag]),
						pages: pageId === null ? docPages.length : 1,
						page: pageId === null ? null : pageOrder.indexOf(pageId) + 1 || null,
					};

		// Fetched once per doc, only if some unit actually needs it (a doc may open just to orphan rows).
		let sourcePdf: Promise<Uint8Array> | null = null;
		const getSourcePdf = () => (sourcePdf ??= api.getPdf(entry).then(validateSourcePdf));
		// Opened once per doc too: the digest and Actions ask the same pages for their text.
		let sourceText: Promise<PdfTextDocument | null> | null = null;
		const getSourceText = () => (sourceText ??= getSourcePdf().then(deps.loadPdfText ?? ((bytes) => loadPdfText(bytes))));

		let prints: Promise<FormPrints> | null = null;
		const getFormPrints = () => (prints ??= getSourceText().then((text) => formPrints(text, content.fileType === "epub")));
		/** The written pages of a PDF unit to write on. A page added on the tablet stays an entry of the digest. */
		const formsOf = async (pages: readonly PdfUnitPage[]): Promise<Set<string>> => {
			const forms = new Set<string>();
			for (const page of (deps.marginNotes ?? false) ? pages.filter(hasPen) : []) {
				const { sourceIndex, appended } = pageRefById.get(page.id)!;
				try {
					if (!appended && (await (await getFormPrints())(sourceIndex)) !== null) forms.add(page.id);
				} catch (error) {
					// Then the digest takes its handwriting, as it does for a page of a book.
					console.warn("Tagged Sync: could not tell what a page of a PDF prints", error);
				}
			}
			return forms;
		};
		/** What the pages of one PDF unit are read from; `row` and its note say which of them are current. */
		const pdfPagesFor = async (pages: PdfUnitPage[], row: SyncIndexRow | undefined): Promise<PdfPagesInput> => {
			const forms = await formsOf(pages);
			const note = row === undefined ? null : await deps.noteStore.read(row.notePath);
			const unit = { pages, forms, texts: formTexts(forms, row, note, pages.length), inkHash: (id: string) => pageHashes.get(id)!, fingerprint: transcriptKey };
			const due = duePdfPages(reading, ocrBackend, unit, row, note);
			const device = resolveDeviceCanvas(pages.flatMap(({ scene }) => (scene === null ? [] : [scene])));
			let reader: Promise<ReturnType<typeof pdfActionsReader>> | null = null;
			const look = async (id: string): Promise<PdfActionsAnswer> => {
				const { sourceIndex, appended, template } = pageRefById.get(id)!;
				const { scene, pageLabel } = pages.find((page) => page.id === id)!;
				const onUnread = (error: unknown): void => {
					if (reading.settings === null) return;
					skipErrors.push(`The lines and boxes printed on page ${pageLabel} of "${entry.visibleName}" could not be read, so its printed checkboxes give no tasks: ${errorText(error)}`);
				};
				reader ??= Promise.all([getSourceText(), getFormPrints()]).then(([text, formsOfPdf]) => pdfActionsReader({ text, forms: formsOfPdf, books: reading.settings?.books === true, device }));
				// A page added on the tablet may have a template, as a notebook page has.
				const read = appended && readBackground !== undefined ? await readBackground(scene!, template, device) : scene!;
				return (await reader)({ scene: read, sourceIndex, appended }, onUnread);
			};
			return { ...unit, due, look };
		};
		/** The digest's ticks of the bar, less one for each page read after it. */
		const digestTicks = (pages: PdfPagesInput | undefined): (() => void) => {
			let left = (pages?.pages.length ?? 0) - (pages?.due.size ?? 0);
			return pages === undefined ? bar.page : () => (left-- > 0 ? bar.page() : undefined);
		};
		/**
		 * What a sync still owes a unit: its digest's lost readings, or pages of a PDF that could not be read. A
		 * retry reads the digest again too, so pages that were refused are tried again only where the digest
		 * read nothing: else a page a paid reader never takes would send every margin note once an hour.
		 */
		const retryOf = (digest: { ocr: OcrStatus | null; ocrRetry?: SyncIndexRow["ocrRetry"] }, pdf: PdfPagesRead | undefined): SyncIndexRow["ocrRetry"] => {
			const unread = pdf?.unread ?? null;
			if (unread === null) return digest.ocrRetry;
			const nothingRead = digest.ocr === null || digest.ocr === "skipped";
			const digestToo = digest.ocrRetry?.with === transcriptKey && digest.ocrRetry.retryable;
			return { with: transcriptKey, retryable: unread.retryable || (unread.refused && nothingRead) || digestToo, at: now() };
		};

		/**
		 * What §2.3 matches a document on: the MD5 of the file the tablet holds, not of our render.
		 *
		 * Once per document however many units it has, and only where something asks -- which is only
		 * a document the Zotero half has no link for. A linked one is never matched again, so the
		 * bytes of every already-linked PDF in the account are never read for this at all.
		 */
		let sourceMd5: Promise<string> | null = null;
		// A note the vault printed is no paper in anyone's library, so it is never matched and never asked
		// about (send spec §6.4). A PDF the vault sent may well be one, and passes like any PDF.
		const zoteroMd5 = pdfBacked && sent?.kind !== "note" ? () => (sourceMd5 ??= getSourcePdf().then(md5Hex)) : undefined;

		/**
		 * What a sent document's note carries beyond any other's (send spec §6.2, §6.3), or undefined for
		 * every other document. Recomputed for each write and never a reason for one (07 #11): the origin
		 * is read from the live record, so a rename during the run is already in it, and whether the file
		 * is still in the vault is asked here and nowhere else.
		 */
		const sentNote = async (tag: string): Promise<SentNote | undefined> => {
			if (!covered) return undefined;
			const ownNotes = Object.values(rows)
				.filter((row) => row.docId === entry.id && row.tag !== tag && row.status === "active")
				.map((row) => row.notePath);
			const send = sendFor(deps.vaultSends?.() ?? sends, entry.id) ?? sent;
			if (send === null) return { originLine: null, sentOn: formatLocalDate(new Date(deps.now())), ownNotes };
			const sentOn = formatLocalDate(new Date(send.sentAt));
			return { originLine: originLine(send.origin, await deps.noteStore.exists(send.origin), sentOn), sentOn, ownNotes };
		};

		// The book behind a rendered EPUB, on the same terms: at most once per doc, and only when a
		// digest has something whose wording is worth correcting (see `DigestSource.book`).
		let book: Promise<EpubBook | null> | null = null;
		const getBook = epubFile === null ? undefined : () => (book ??= api.raw.getHash(epubFile).then(readEpubBook));

		/**
		 * The `## Digest` body for one unit with document text, or "" when it could not be built. A
		 * failure here costs the digest and never the note: the unit is still written with today's
		 * highlights, because losing an annotation is worse than losing the section that explains it.
		 * Warnings from a build that did succeed travel the same road -- a digest that degraded silently
		 * is what spec §6 forbids.
		 *
		 * `ocr` is the outcome the digest's own per-cluster transcription came to, and `null` means there
		 * is no digest and the unit still needs the whole-scene pass. It exists so such a unit is not
		 * transcribed twice: the clusters have already been through the backend, and running `writeUnit`'s
		 * pass as well would spend a second round of Vision processes on a result that is then discarded.
		 *
		 * `ocrRetry` is what the row is written with, decided here and only here: `previous` is the retry
		 * of the row this unit overwrites.
		 */
		const buildUnitDigest = async (
			pageId: string | null,
			pages: DigestPageInput[],
			unit: string,
			previous: SyncIndexRow["ocrRetry"],
			onPage: () => void = bar.page,
		): Promise<{ markdown: string; ocr: OcrStatus | null; covered: number[]; pages: DigestPage[]; transcribed?: DigestPage[]; failed?: true; ocrRetry?: SyncIndexRow["ocrRetry"] }> => {
			try {
				const build = await buildDigest(
					// The tick comes from the pipeline's page loop rather than from the backend: it
					// transcribes per cluster, which is finer than the page the bar counts.
					{ ocrBackend, marginNotes: deps.marginNotes ?? false, onPage, loadText: getSourceText },
					{
						source: pdfBacked ? { kind: "pdf", bytes: await getSourcePdf(), book: getBook } : { kind: "typed-text" },
						// The embed the note is about to carry. It is derived from the same two ids
						// `writeAttachment` derives it from, so the digest can link into it before
						// `writeUnit` writes the attachment.
						embedPath: attachmentPath(attachmentsFolder, entry.id, pageId),
						pages,
					},
				);
				skipErrors.push(...build.warnings);
				// The backend's own sentences go where a notebook's go: the diagnostics and the notices. The
				// diagnostics name the document, since a note's warning cannot; the notices stay one per
				// cause, so a dead server is one notice for the sync rather than one per PDF. "Digest", not
				// "margin notes": a page added on the device is read here too, and the sentence itself
				// already says which of the two it lost.
				skipErrors.push(...build.ocrWarnings.map((warning) => `Digest of ${unit}: ${warning}`));
				pushUnique(backendWarnings, build.ocrWarnings);
				// Only ever above zero with *Your notes on PDFs* off: the sender is told what the switch would bring.
				if (covered && build.unreadHandwriting > 0) sayUnread(entry);
				// "unavailable" lost notes as surely as "failed" does. It used to keep the old retry, and so
				// wrote none where there was none: a PDF synced before the downloaded model was ready, or one
				// whose notes partly failed before the local engine stopped -- `worstOcrStatus` reports that
				// as "unavailable" -- was never read again. Written with the real fingerprint, not `retryKey`,
				// which is null for the model that is not ready: the ready one differs from it. `retryable`
				// comes from the build, which says so for an engine that stopped or a PDF refused whole;
				// Apple Vision on a machine it cannot run on is neither, or every PDF it saw would be rendered
				// again each hour. `at` is when the build failed, not when the sync started: the first sync
				// of a large library can take seventy minutes, and stamped with its start, a PDF it failed
				// near the end would be due again on the very next auto-sync. Whether one is due is still
				// read against `startedAt` (`rerenderDue`).
				// With nothing lost, Off keeps the old retry: it says nothing about the notes a real backend
				// lost, and a note rewritten under it for some other reason -- a renamed tag -- must not lose
				// them for good.
				const ocrRetry =
					build.ocr === "failed" || build.ocr === "unavailable"
						? { with: transcriptKey, retryable: build.ocrRetryable, at: now() }
						: retryKey === null
							? previous
							: undefined;
				return { markdown: build.markdown, ocr: build.ocr, covered: build.covered, pages: build.pages, transcribed: build.transcribed, ocrRetry };
			} catch (error) {
				console.warn(`Tagged Sync: failed to build the digest for ${unit}, the note keeps its highlights`, error);
				skipErrors.push(`failed to build the digest for ${unit}: ${errorText(error)}`);
				// `failed` keeps the Zotero half from reading an empty page list as "everything erased".
				// The retry stays: a build that threw read nothing, and the PDF download failing an hour
				// after the server was off must not drop the margin notes the server still owes.
				return { markdown: "", ocr: null, covered: [], pages: [], failed: true, ocrRetry: previous };
			}
		};

		// The source pages a digest spoke for: every page it was given, whether or not one produced an
		// entry -- a page the reader cleared produces none and is still a page it looked at. None at
		// all when the build failed, so an empty page list is never read as "everything erased".
		const coveredPages = (input: DigestPageInput[] | null, digest: { failed?: true }): number[] =>
			input === null || digest.failed ? [] : input.map((page) => page.sourceIndex);

		// The added pages a digest spoke for, on the same terms (Zotero spec §2.1): a whole-document unit
		// all of them, a page tag its one page, and none where the digest read none -- a failed build, or
		// *Your notes on PDFs* off, which keeps every added page out of the digest.
		const coveredAdded = (pageId: string | null, digest: { failed?: true }): AddedPagesScope => {
			if (digest.failed || !(deps.marginNotes ?? false)) return "none";
			if (pageId === null) return "document";
			return pageRefById.get(pageId)?.appended ? { blockId: digestId("nt", pageId, "page") } : "none";
		};

		// The Readwise record of a unit, with or without a digest (Readwise spec §4.2): a whole-document unit speaks for
		// every record of the book, a page tag for its one page, a failed build for none. Pages are
		// numbered from the document, never from the unit (§11 P8), so a typed page by its page order.
		const readwiseUnit = (pageId: string | null, digest: { pages: DigestPage[]; failed?: true }): UnitParams["readwise"] => {
			const scope: RecordScope = digest.failed ? "none" : pageId === null ? "document" : { pageId };
			// An EPUB is a book; a PDF, a typed document or a notebook's typed pages an article (user, 2026-11-02).
			const category = content.fileType === "epub" ? "books" : "articles";
			return { pages: digest.pages, scope, pageOrder: pdfBacked ? null : pageOrder, marginNotes: deps.marginNotes ?? false, category, epub: getBook };
		};

		// A tagged page's change-detection hash: its own `.rm` hash for handwritten pages, else the
		// whole-doc hash -- for a PDF page (no `.rm`) or a blank page (never drawn), the page changes
		// exactly when the document does.
		const pageContentHash = (pageId: string): string => (pdfBacked ? entry.hash : (pageHashes.get(pageId) ?? entry.hash));

		/**
		 * Whether writing this digest would trade readings the note has for "could not be transcribed",
		 * with nothing changed on the tablet: a server that is off, or a refusal. A re-read is asked to
		 * make a note better, as `reTranscribeRow` is, so the note stays. Only for a failure: under Off a
		 * note is meant to say what it says, and a changed tablet leaves the old note describing a page
		 * that is gone.
		 */
		type UnitDigest = Awaited<ReturnType<typeof buildUnitDigest>>;
		const digestWouldLose = async (row: SyncIndexRow, rename: TagRename | null, digest: UnitDigest, pdf: PdfPagesRead | undefined): Promise<boolean> => {
			if (rename !== null || row.entryHash !== entry.hash || isRetargeted(row, tagRouter)) return false;
			const unreadPages = pdf === undefined || pdf.unread === null ? 0 : unreadForms(pdf).length;
			if (digest.failed !== true && digest.ocr !== "failed" && digest.ocr !== "unavailable" && unreadPages === 0) return false;
			const block = extractManagedBlock((await deps.noteStore.read(row.notePath)) ?? "");
			// A note whose margin notes are all tasks has them under Actions, and no digest; a planner's note has a transcript.
			if (block === null || !(block.includes("\n## Digest\n") || (pdfBacked && (block.includes("\n## Transcript\n") || readActions(block) !== "")))) return false;
			const times = (text: string, said: string): number => text.split(said).length - 1;
			return digest.failed === true || times(digest.markdown, NOT_TRANSCRIBED) + unreadPages > times(block, NOT_TRANSCRIBED) + times(block, FAILED_PAGE_CALLOUT);
		};
		/**
		 * A note kept that way. A build that threw said nothing, so the row stays as it is, and due. A failed
		 * reading makes it current, so a refusal is not billed again until its retry says so; what the
		 * digest did read still goes to Readwise, or a document that is due for its first record would stay
		 * out of it. Its book is named without the Zotero pass, which only runs for a note that is written.
		 */
		const keepNote = async (row: SyncIndexRow, digest: UnitDigest, pdf: PdfPagesRead | undefined, unitName: string, pageId: string | null): Promise<void> => {
			untouchedKeys.add(row.syncKey);
			bar.finish();
			if (digest.failed) return;
			const { redraw: _drawn, ...kept } = row;
			rows[row.syncKey] = withOcrRetry({ ...kept, renderVersion: RENDER_VERSION }, retryOf(digest, pdf));
			const warnings = pdf?.warnings ?? [];
			skipErrors.push(...warnings.map((warning) => `${unitName}: ${warning}`));
			pushUnique(backendWarnings, warnings);
			if(digest.ocr === "unavailable" || pdf?.status === "unavailable") unavailableOcrUnits++;
			else failedOcrUnits++;
			if (deps.readwise !== undefined) {
				const pages = withFormNotes(digest.pages, digest.transcribed ?? [], []);
				await recordForReadwise(deps.readwise, readwiseUnit(pageId, { ...digest, pages })!, { docId: entry.id, embedPath: attachmentPath(attachmentsFolder, entry.id, pageId), visibleName: entry.visibleName });
			}
		};

		const plan = await planUnits(deps.noteStore, rows, tagRouter, entry, planned, docPages, pageContentHash, rerenderDue);
		for (const row of plan.orphan) orphanRow(rows, row);

		for (const unit of plan.notebook) {
			if (shouldStop()) return stopHere();
			const { tag, rename, existingRow } = unit;
			const folder = tagRouter.resolveFolder(tag)!;

			if (unit.skip === "edited") {
				untouchedKeys.add(unit.writtenRow.syncKey);
				editedNotesSkipped++;
				continue;
			}
			bar.start(unit.steps, entry.visibleName, tag, "rendering");

			let pdfBytes: Uint8Array;
			let renderScenes: RmPage[] | undefined;
			let ocrPages: OcrPage[];
			let highlights: HighlightGroup[];
			// Non-null exactly for a PDF-backed unit, i.e. the units that get a digest instead of a transcript.
			let digestPages: DigestPageInput[] | null = null;
			try {
				if (pdfBacked) {
					const composite = await annotatedPdfPages(api, entry.id, docPages, pageHashes);
					pdfBytes = await renderAnnotatedPdf(await getSourcePdf(), composite);
					sawScreen(entry, composite.map((page) => page.annotations));
					ocrPages = annotationOcrPages(composite);
					highlights = collectHighlights(composite.map((page, i) => ({ pageLabel: i + 1, embedPage: i + 1, highlights: page.annotations?.highlights ?? [] })));
					digestPages = composite.map((page, i) => ({
						pageId: docPages[i].id,
						sourceIndex: page.sourceIndex,
						embedPage: i + 1,
						scene: page.annotations,
						appended: docPages[i].appended,
						place: places.get(docPages[i].id),
					}));
				} else {
					const scenes = await renderNotePages(api, entry.id, docPages, pageHashes, readBackground);
					ocrPages = notebookOcrPages(scenes, pageOrder);
					pdfBytes = await renderPagesToPdf(scenes, await fetchPageImages(api, scenes, imageFiles), drawing); // throws on an empty notebook -- surfaced, not written as a blank note
					sawScreen(entry, scenes);
					renderScenes = scenes;
					highlights = collectHighlights(scenes.map((scene, i) => ({ pageLabel: i + 1, embedPage: i + 1, highlights: scene.highlights ?? [] })));
					skipErrors.push(...renderNotes(scenes, (i) => `Page ${i + 1} of "${entry.visibleName}"`));
					// Per page, not per document. `scenes.some(isDocumentText)` here is issue #115: one typed
					// page made every page of the notebook a digest page, and the handwriting on the rest was
					// neither digested (there are no marks on someone else's text to digest) nor transcribed
					// (the digest had "run"). The predicate itself is per page and always was.
					const documentPages = scenes.map((scene, i) => ({ scene, index: i })).filter(({ scene }) => isDocumentText(scene));
					digestPages =
						documentPages.length > 0
							? documentPages.map(({ scene, index }) => ({ pageId: pageOrder[index], sourceIndex: index, embedPage: index + 1, scene }))
							: null;
				}
			} catch (error) {
				console.warn(`Tagged Sync: failed to render "${entry.visibleName}" for tag "${tag}", skipping`, error);
				skipDocument(entry.id, `failed to render "${entry.visibleName}" for tag "${tag}"`, error);
				// Keeps its old entry hash, which is what reopens the document on the next run.
				untouchedKeys.add(notebookSyncKey(entry.id, tag));
				// The bar counted these pages before anything went wrong, and the failure is already in
				// the run's own report -- so they count as done rather than stranding the bar short.
				bar.finish();
				continue;
			}
			bar.step("transcribing");

			const unitName = `"${entry.visibleName}" for tag "${tag}"`;
			const pdfInput = pdfBacked ? await pdfPagesFor(ocrPages.map((page, i) => ({ ...page, id: pageOrder[i] })), unit.writtenRow) : undefined;
			const digest: UnitDigest = digestPages ? await buildUnitDigest(null, withoutForms(digestPages, pdfInput), unitName, unit.writtenRow?.ocrRetry, digestTicks(pdfInput)) : { markdown: "", ocr: null, covered: [], pages: [] };
			const pdfPages = pdfInput && (await readPdfPages(ocrBackend, reading, pdfInput, unit.writtenRow, bar.page));
			if (unit.writtenRow && (await digestWouldLose(unit.writtenRow, rename, digest, pdfPages))) {
				await keepNote(unit.writtenRow, digest, pdfPages, unitName, null);
				continue;
			}
			const split = splitForTranscript(notForms(ocrPages, pdfPages), digestPages, digest, pdfBacked);
			// Only for a notebook: a PDF-backed unit's transcript is the digest's business (issue #117 is
			// scoped to the notebook transcription path), and its pages to write on keep a store of their own
			// (`readPdfPages`). `considered`
			// rides along rather than being counted separately, so the denominator can never come to
			// describe a different set of units than the numerator.
			const store = pdfBacked
				? { reused: new Map<string, string>(), considered: 0, hashOf: undefined, key: undefined }
				: {
						reused: await reusablePageTranscripts(deps.noteStore, unit.writtenRow, transcriptKey, pageContentHash, split.transcribe),
						considered: split.transcribe.length,
						hashOf: pageContentHash,
						key: transcriptKey,
					};
			reusedPageTranscriptions += store.reused.size;
			pageTranscriptionsConsidered += store.considered;

			const { written, emptyBlock, textLayer: unitLayerTally } = await writeUnit(
				writeDeps,
				{
					// A sent document has no page units (`promotePageTags`), so only this branch carries it.
					sent: await sentNote(tag),
					ocrPages: split.transcribe,
					pdfBacked,
					pdfPages,
					digestForms: digest.transcribed,
					marginNotes: deps.marginNotes,
					unitPages: ocrPages.length,
					blank: isBlankUnit(ocrPages),
					reused: store.reused,
					pageContentHash: store.hashOf,
					transcriptFingerprint: store.key,
					...(await reusableTranscript(deps.noteStore, unit.writtenRow, existingRow?.entryHash === entry.hash, ocrPages, pdfBacked)),
					pdfBytes,
					renderScenes,
					highlights,
					transcriptHighlights: split.highlights(highlights),
					digest: digest.markdown,
					digestPages: digest.pages,
					digestOcr: digestPages === null ? undefined : digest.ocr,
					unit: unitName,
					docId: entry.id,
					pageId: null,
					pageIndex: null,
					tag,
					source: entry.visibleName,
					entryHash: entry.hash,
					pageHash: null,
					frontmatter: unitFrontmatter(tag, null),
					previous: unit.writtenRow,
					onPage: bar.page,
					zotero:
						zoteroMd5 === undefined
							? undefined
							: { covered: coveredPages(digestPages, digest), addedPages: coveredAdded(null, digest), md5: zoteroMd5 },
					readwise: readwiseUnit(null, digest),
				},
				resolveWriter(deps.noteStore, tagRouter, rename, folder, existingRow),
			);
			countLayer(unitLayerTally);
			if (emptyBlock !== null) skipErrors.push(emptyBlock);
			if (written === null) {
				// Refused, so no note was written (the render was). The row keeps its old entry hash and render version,
				// which is what reopens the document on the next run: whatever fixes the bug behind the
				// empty block then repairs the note by itself. See the render failure above.
				untouchedKeys.add(notebookSyncKey(entry.id, tag));
				skippedDocIds.add(entry.id);
				bar.finish();
				continue;
			}
			const { row, ocr, ocrWarnings, shrink } = written;
			reportZotero(written.zoteroNotices);
			consumeRename(rows, rename);
			rows[row.syncKey] = withOcrRetry({ ...row, folder }, retryOf(digest, pdfPages));
			notesWritten++;
			bar.finish();
			// Per unit, not just per document: a document is one tagged notebook *plus* one unit for every
			// tagged page in it, so a single document can be dozens of notes and many minutes of work. A
			// note that reaches the vault without its row reaching `data.json` is the duplicate bug the
			// document-level checkpoint was introduced to close -- it was simply never closed *inside* a
			// document. The write costs milliseconds against a unit that just spent a render and an OCR
			// pass, and only units that actually produced a note get here, so the cost tracks the work.
			await checkpoint();
			// The worse of the two halves, not whichever ran: since #115 a mixed notebook has both a
			// digest and a transcript, and preferring the digest's status would report a failed
			// transcription as the digest's "skipped" and under-count a real failure (ticket 02).
			const unitOcr = digest.ocr === null ? ocr : worstOcrStatus([digest.ocr, ocr]);
			// A page the backend lost while the rest of the unit read fine: the note is written and the
			// unit counts as ok, so this line is the only trace the loss leaves anywhere. Named, as a
			// digest's are: the backend's sentence cannot say which notebook lost the page.
			skipErrors.push(...ocrWarnings.map((warning) => `${unitName}: ${warning}`));
			pushUnique(backendWarnings, ocrWarnings);
			if (shrink !== null) {
				skipErrors.push(shrink);
				shrunkNotes++;
			}
			if (unitOcr === "unavailable") unavailableOcrUnits++;
			if (unitOcr === "failed") failedOcrUnits++;
		}

		for (const unit of plan.pages) {
			if (shouldStop()) return stopHere();
			const { tag, rename, existingRow } = unit;
			const pageHash = pageContentHash(unit.pageId);

			if (unit.skip === "edited") {
				untouchedKeys.add(unit.writtenRow.syncKey);
				editedNotesSkipped++;
				continue;
			}
			bar.start(unit.steps, entry.visibleName, tag, "rendering");

			const pageIndex = pageOrder.indexOf(unit.pageId) + 1;
			const folder = tagRouter.resolveFolder(tag)!;

			let pdfBytes: Uint8Array;
			let renderScenes: RmPage[] | undefined;
			let ocrPages: OcrPage[];
			let highlights: HighlightGroup[];
			let digestPages: DigestPageInput[] | null = null;
			try {
				if (pdfBacked) {
					const pageRef = pageRefById.get(unit.pageId)!;
					const composite = await annotatedPdfPages(api, entry.id, [pageRef], pageHashes);
					pdfBytes = await renderAnnotatedPdf(await getSourcePdf(), composite);
					sawScreen(entry, composite.map((page) => page.annotations));
					// A single-page embed, so the `#page=` anchor is 1 -- the same ordinals `collectHighlights` gets.
					ocrPages = [{ scene: composite[0]?.annotations ?? null, pageLabel: pageIndex, embedPage: 1 }];
					highlights = collectHighlights([{ pageLabel: pageIndex, embedPage: 1, highlights: composite[0]?.annotations?.highlights ?? [] }]);
					digestPages = composite.map((page) => ({
						pageId: unit.pageId,
						sourceIndex: page.sourceIndex,
						embedPage: 1,
						scene: page.annotations,
						appended: pageRef.appended,
						place: places.get(unit.pageId),
					}));
				} else {
					const scenes = await renderNotePages(api, entry.id, [pageRefById.get(unit.pageId)!], pageHashes, readBackground);
					ocrPages = [{ scene: scenes[0], pageLabel: pageIndex, embedPage: 1, id: unit.pageId }];
					pdfBytes = await renderPagesToPdf(scenes, await fetchPageImages(api, scenes, imageFiles), drawing);
					sawScreen(entry, scenes);
					renderScenes = scenes;
					highlights = collectHighlights([{ pageLabel: pageIndex, embedPage: 1, highlights: scenes[0].highlights ?? [] }]);
					skipErrors.push(...renderNotes(scenes, () => `Page ${pageIndex} of "${entry.visibleName}"`));
					// A single-page embed, so the `#page=` anchor is 1 -- as in the PDF branch above.
					digestPages = isDocumentText(scenes[0]) ? [{ pageId: unit.pageId, sourceIndex: 0, embedPage: 1, scene: scenes[0] }] : null;
				}
			} catch (error) {
				console.warn(`Tagged Sync: failed to render page ${pageIndex} of "${entry.visibleName}" for tag "${tag}", skipping`, error);
				skipDocument(entry.id, `failed to render page ${pageIndex} of "${entry.visibleName}" for tag "${tag}"`, error);
				untouchedKeys.add(pageSyncKey(entry.id, unit.pageId, tag)); // see the notebook-tag branch
				bar.finish(); // see the notebook-tag branch
				continue;
			}
			bar.step("transcribing");

			const unitName = `page ${pageIndex} of "${entry.visibleName}" for tag "${tag}"`;
			const pdfInput = pdfBacked ? await pdfPagesFor(ocrPages.map((page) => ({ ...page, id: unit.pageId })), unit.writtenRow) : undefined;
			const digest: UnitDigest = digestPages ? await buildUnitDigest(unit.pageId, withoutForms(digestPages, pdfInput), unitName, unit.writtenRow?.ocrRetry, digestTicks(pdfInput)) : { markdown: "", ocr: null, covered: [], pages: [] };
			const pdfPages = pdfInput && (await readPdfPages(ocrBackend, reading, pdfInput, unit.writtenRow, bar.page));
			if (unit.writtenRow && (await digestWouldLose(unit.writtenRow, rename, digest, pdfPages))) {
				await keepNote(unit.writtenRow, digest, pdfPages, unitName, unit.pageId);
				continue;
			}
			const split = splitForTranscript(notForms(ocrPages, pdfPages), digestPages, digest, pdfBacked);

			const { written, emptyBlock, textLayer: unitLayerTally } = await writeUnit(
				writeDeps,
				{
					ocrPages: split.transcribe,
					pdfBacked,
					pdfPages,
					digestForms: digest.transcribed,
					marginNotes: deps.marginNotes,
					unitPages: ocrPages.length,
					blank: isBlankUnit(ocrPages),
					...(await reusableTranscript(deps.noteStore, unit.writtenRow, existingRow?.pageHash === pageHash, ocrPages, pdfBacked)),
					pdfBytes,
					renderScenes,
					highlights,
					transcriptHighlights: split.highlights(highlights),
					digest: digest.markdown,
					digestPages: digest.pages,
					digestOcr: digestPages === null ? undefined : digest.ocr,
					unit: unitName,
					docId: entry.id,
					pageId: unit.pageId,
					pageIndex: pageIndex > 0 ? pageIndex : null,
					tag,
					source: entry.visibleName,
					entryHash: entry.hash,
					pageHash,
					frontmatter: unitFrontmatter(tag, unit.pageId),
					previous: unit.writtenRow,
					onPage: bar.page,
					// One page of the document: what this digest lacks may be on the pages it was not given.
					zotero:
						zoteroMd5 === undefined
							? undefined
							: { covered: coveredPages(digestPages, digest), addedPages: coveredAdded(unit.pageId, digest), md5: zoteroMd5 },
					readwise: readwiseUnit(unit.pageId, digest),
				},
				resolveWriter(deps.noteStore, tagRouter, rename, folder, existingRow),
			);
			countLayer(unitLayerTally);
			if (emptyBlock !== null) skipErrors.push(emptyBlock);
			if (written === null) {
				// See the notebook-tag branch.
				untouchedKeys.add(pageSyncKey(entry.id, unit.pageId, tag));
				skippedDocIds.add(entry.id);
				bar.finish();
				continue;
			}
			const { row, ocr, ocrWarnings, shrink } = written;
			reportZotero(written.zoteroNotices);
			consumeRename(rows, rename);
			rows[row.syncKey] = withOcrRetry({ ...row, folder }, retryOf(digest, pdfPages));
			notesWritten++;
			bar.finish();
			await checkpoint(); // see the notebook-tag branch
			const unitOcr = digest.ocr === null ? ocr : worstOcrStatus([digest.ocr, ocr]); // see the notebook-tag branch
			// See the notebook-tag branch: without this the lost page leaves no trace at all.
			skipErrors.push(...ocrWarnings.map((warning) => `${unitName}: ${warning}`));
			pushUnique(backendWarnings, ocrWarnings);
			if (shrink !== null) {
				skipErrors.push(shrink);
				shrunkNotes++;
			}
			if (unitOcr === "unavailable") unavailableOcrUnits++;
			if (unitOcr === "failed") failedOcrUnits++;
		}

		// Bump entryHash on any of this doc's rows we didn't touch this round (e.g. a page-tag row
		// whose page was unchanged), so a future sync's level-2 check compares against the current hash.
		for (const row of Object.values(rows)) {
			if (row.docId === entry.id && row.entryHash !== entry.hash && !untouchedKeys.has(row.syncKey)) {
				rows[row.syncKey] = { ...row, entryHash: entry.hash };
			}
		}

		// Every row of this document, written this round or not: the warning above is about a layout
		// that has already happened, and saying it on every sync from here on would make it noise.
		if (sourcePageCount !== null) {
			for (const row of Object.values(rows)) {
				if (row.docId === entry.id && row.sourcePageCount !== sourcePageCount) rows[row.syncKey] = { ...rows[row.syncKey], sourcePageCount };
			}
		}

		await checkpoint();
	}

	// Deletion: any unit whose doc no longer appears in the enumeration at all is flagged
	// orphaned, never auto-deleted (spec §7). A doc in the trash counts as gone, same as one whose
	// files have vanished. A doc still present but missing a specific tag was already orphaned
	// above, per-tag, while its content was open.
	//
	// The hash goes with it: a doc restored from the trash comes back with the hash it left with,
	// and the level-2 gate compares against this row -- an empty hash is what makes it reopen the
	// doc and revive the row, now that an orphaned row alone no longer does (see needsDocumentOpen).
	const liveDocIds = new Set(documents.map((entry) => entry.id));
	for (const row of Object.values(rows)) {
		if (row.status === "active" && !liveDocIds.has(row.docId)) rows[row.syncKey] = { ...row, status: "orphaned", entryHash: "" };
	}

	const reached = unanswered ? { rootHash: previousIndex.rootHash, mappings: previousIndex.mappings } : { rootHash, mappings };
	return { index: { ...reached, rows }, documentIds, stopped: false, notesWritten, unavailableOcrUnits, failedOcrUnits, editedNotesSkipped, documentsSkipped: skippedDocIds.size, shrunkNotes, relaidDocuments, reusedPageTranscriptions, pageTranscriptionsConsidered, textLayer, skipErrors, backendWarnings, zoteroNotices, vaultSendNotices, screenSeen, sendMarks };
}

export interface ReTranscribeDeps {
	api: SyncApi;
	noteStore: NoteStore;
	/** Where the run writes the render again, so its text layer follows the new transcript (spec §2.5). See `SyncDeps`. */
	attachmentStore: AttachmentStore;
	attachmentsFolder?: string;
	ocrBackend: OcrBackend;
	/** See `SyncDeps.layerReader`. */
	layerReader?: LayerReader;
	/** The Actions settings, as the sync gets them (`SyncDeps.actions`): the note's block is written as a sync writes it. */
	actions?: ActionsSettings;
	/** See `SyncDeps.notebookBackground`: the render written again is drawn as a sync draws it. */
	notebookBackground?: boolean;
	/** The clock, as the sync's (`SyncDeps.now`): the day a page is first seen and Actions stops. */
	now: () => string;
	/**
	 * The re-read the question on switching Actions on starts ({@link planActionsReRead}): only the rows it
	 * names, and of those only a notebook's or a tagged page's note not edited by hand since. Left out,
	 * every active row, as "Re-transcribe all synced notes" always has.
	 */
	reRead?: ActionsReRead;
	onProgress?: (progress: SyncProgress) => void;
	/** Polled at note boundaries; see `SyncDeps.shouldStop`. A note already being re-transcribed finishes. */
	shouldStop?: () => boolean;
	/**
	 * Persists the index after every note re-transcribed. Rewriting a note's managed block invalidates
	 * its stored `blockHash`, so a run that dies before the refreshed hashes are saved leaves notes the
	 * next sync reads as hand-edited -- and `isBlockEdited` then refuses to touch them ever again. That
	 * is a worse outcome than the sync checkpoint's duplicates: nothing signals it, and it does not
	 * self-heal. No `rootHash` moves here, so unlike the sync checkpoint this is simply the index.
	 */
	saveIndex?: (index: SyncIndex) => Promise<void>;
}

/**
 * The OCR input for one already-synced unit, labelled: annotation scenes for a PDF-backed doc, every
 * live page's scene otherwise.
 *
 * A notebook's pages are classified the way the sync classifies them, so a page of typed text is
 * named rather than sent -- which makes the command cheaper, not dearer (ticket 06). Whether such a
 * page is *named* is the caller's call, because it depends on what the note already carries.
 *
 * `scenes` are the pages a notebook or page note's render is drawn from, `null` for a PDF-backed row,
 * whose PDF gets no layer and is therefore not written again (spec §2.3).
 */
async function ocrPagesForRow(
	api: SyncApi,
	docId: string,
	row: SyncIndexRow,
	docPages: DocPageRef[],
	pageHashes: Map<string, string>,
	pdfBacked: boolean,
	readBackground: BackgroundReader | undefined,
): Promise<{ pages: OcrPage[]; scenes: RmPage[] | null } | null> {
	if (row.pageId === null) {
		if (pdfBacked) return { pages: annotationOcrPages(await annotatedPdfPages(api, docId, docPages, pageHashes)), scenes: null };
		const scenes = await renderNotePages(api, docId, docPages, pageHashes, readBackground);
		return { pages: notebookOcrPages(scenes, docPages.map((page) => page.id)).map((page, index) => ({ ...page, typed: isDocumentText(scenes[index]) })), scenes };
	}
	const pageIndex = docPages.findIndex((candidate) => candidate.id === row.pageId);
	if (pageIndex === -1) return null; // the tagged page no longer exists on the device
	// A single-page embed, so the `#page=` anchor is 1 -- matching the page-tag branch of `runSync`.
	const labels = { pageLabel: pageIndex + 1, embedPage: 1 };
	if (pdfBacked) return { pages: [{ scene: (await annotatedPdfPages(api, docId, [docPages[pageIndex]], pageHashes))[0]?.annotations ?? null, ...labels }], scenes: null };
	const [scene] = await renderNotePages(api, docId, [docPages[pageIndex]], pageHashes, readBackground);
	// With its id, as the sync's page-tag branch: the page's first-seen day and prompt record go by it.
	return { pages: [{ scene, ...labels, typed: isDocumentText(scene), id: row.pageId }], scenes: [scene] };
}

/**
 * How many pages of work one already-synced row is, without doing any of it.
 *
 * Deliberately not `ocrPagesForRow`, which is the obvious-looking way to ask: that function *renders*
 * every page it describes, so counting with it would double the whole run's rendering. A row's page
 * count is structural -- the document's live pages for a notebook row, one for a page row, none for a
 * page that has since disappeared.
 */
function reTranscribeSteps(row: SyncIndexRow, docPages: DocPageRef[]): number {
	if (row.pageId === null) return docPages.length;
	return docPages.some((page) => page.id === row.pageId) ? 1 : 0;
}

/** The pre-scan for `reTranscribeAll`: the same shape as `scanWorkload`, over index rows instead of device documents. */
async function scanReTranscribe(
	deps: ReTranscribeDeps,
	rowsByDoc: Map<string, SyncIndexRow[]>,
	entryById: Map<string, Entry>,
	report: (progress: SyncProgress) => void,
	shouldStop: () => boolean,
): Promise<Workload> {
	const unreadable = new Map<string, string>();
	const candidates = [...rowsByDoc.keys()].filter((docId) => entryById.has(docId));
	let checked = 0;
	let stopped = false;
	let current = ""; // see `scanWorkload`
	report({ phase: "scanning", checked, candidates: candidates.length });

	const steps = await mapWithConcurrency(candidates, SCAN_PARALLELISM, async (docId) => {
		if (shouldStop()) {
			stopped = true;
			return 0;
		}
		const entry = entryById.get(docId)!;
		current = entry.visibleName;
		report({ phase: "scanning", checked, candidates: candidates.length, document: current });
		try {
			let content: DocumentContent | LegacyDocumentContent;
			try {
				content = (await deps.api.getContent(entry)) as DocumentContent | LegacyDocumentContent;
			} catch (error) {
				console.warn(`Tagged Sync: failed to read "${entry.visibleName}" during re-transcribe, skipping`, error);
				unreadable.set(docId, "");
				return 0;
			}
			const pdfBacked = isPdfBacked(content);
			// The run skips these, so the bar must not count them.
			if (deps.reRead !== undefined && pdfBacked) return 0;
			const { pages: pageHashes } = await getDocumentFiles(deps.api, entry.id, entry.hash);
			const docPages = orderedPages(content, new Set(pageHashes.keys()), pdfBacked);
			let steps = 0;
			for (const row of rowsByDoc.get(docId)!) {
				const note = (await deps.noteStore.read(row.notePath)) ?? "";
				if (!onlySyncReads(deps, pdfBacked, note) && !editedSincePlan(deps, note, row)) steps += reTranscribeSteps(row, docPages);
			}
			return steps;
		} catch (error) {
			// See `scanWorkload`: measuring must never be the thing that breaks a run.
			console.warn(`Tagged Sync: could not measure "${entry.visibleName}" up front`, error);
			return 0;
		} finally {
			report({ phase: "scanning", checked: ++checked, candidates: candidates.length, document: current });
		}
	});

	return { total: steps.reduce((sum, count) => sum + count, 0), unreadable, stopped };
}

/** One document's facts, gathered once by the caller and shared by every row that lives in it. */
interface ReTranscribeDoc {
	readonly entry: Entry;
	readonly pdfBacked: boolean;
	readonly docPages: DocPageRef[];
	readonly pageHashes: Map<string, string>;
	readonly images: DocumentFiles["images"];
	/** The run's reader of templates; used for a row read for Actions, or with the notebook background on. */
	readonly readBackground: BackgroundReader;
}

/**
 * How one row's re-transcribe ended.
 *
 * `written` carries the row the caller has to store, and `null` there is not an error: it is a note
 * that came back from the write without a managed block at all. `empty` is written too -- the backend
 * returned nothing and `updateTranscript` removed the whole section -- and it is a separate fact
 * because at N=1 the user is told about it (spec §6.3).
 */
type ReTranscribeRowOutcome =
	| { kind: "written"; row: SyncIndexRow | null; empty: boolean; unreadPages: number }
	/** Every page sent failed, so the note was left exactly as it was. */
	| { kind: "unread"; unreadPages: number }
	/** The tagged page is gone from the device, so there is nothing left to transcribe. */
	| { kind: "no-pages" }
	/** Fetching or rendering the pages failed. The error is carried, for a caller that cannot skip it. */
	| { kind: "fetch-failed"; error: unknown }
	/**
	 * `updateTranscript` refused: a PDF-backed note carrying a digest, or no fence to write into. Or, in the
	 * re-read on switching Actions on, the note was edited by hand while its pages were read.
	 */
	| { kind: "not-written" };

/**
 * Re-transcribing exactly one already-synced row: render its pages, run OCR, rewrite just its
 * transcript and -- for a notebook or page note -- its render, whose text layer follows the transcript,
 * and hand back the row with the refreshed `blockHash` and per-page store.
 *
 * Extracted so both commands run the same body -- `reTranscribeAll` per row of every document,
 * `reTranscribeNote` once. Everything about a *run* stays with the caller (the listing, the pre-scan,
 * the checkpoint, the stop poll), because that is precisely where the two commands differ and hiding
 * the difference inside here would make this function lie about what it serves (selective-re-transcribe
 * spec §5.1).
 */
async function reTranscribeRow(deps: ReTranscribeDeps, row: SyncIndexRow, doc: ReTranscribeDoc, noteContent: string, bar: ProgressTicker): Promise<ReTranscribeRowOutcome> {
	const { api, noteStore, ocrBackend } = deps;
	const attachmentsFolder = deps.attachmentsFolder ?? DEFAULT_ATTACHMENTS_FOLDER;
	const { entry, pdfBacked, docPages, pageHashes } = doc;
	// `ocrPagesForRow` renders every page it returns, so this really is the rendering step and
	// not, as it looks, a pure OCR path.
	bar.start(reTranscribeSteps(row, docPages), entry.visibleName, row.tag, "rendering");
	const noteHasDigest = extractManagedBlock(noteContent)?.includes("\n## Digest\n") === true;
	const reading = reTranscribeReading(deps, pdfBacked, noteContent);
	let rendered: Awaited<ReturnType<typeof ocrPagesForRow>>;
	// Drawn here, before a page is sent, so a render that fails costs nothing and leaves the note as it
	// was. None for an empty notebook, which `renderPagesToPdf` refuses and which has nothing to search.
	let render: { scenes: RmPage[]; pdf: Uint8Array } | null = null;
	const drawing = { background: deps.notebookBackground ?? false };
	try {
		rendered = await ocrPagesForRow(api, entry.id, row, docPages, pageHashes, pdfBacked, drawing.background || reading.settings !== null ? doc.readBackground : undefined);
		const scenes = rendered?.scenes;
		if (scenes?.length) render = { scenes, pdf: await renderPagesToPdf(scenes, await fetchPageImages(api, scenes, doc.images), drawing) };
	} catch (error) {
		console.warn(`Tagged Sync: failed to re-fetch or render "${entry.visibleName}" for re-transcribe, skipping`, error);
		bar.finish(); // counted before it failed; the bar must still reach its total
		return { kind: "fetch-failed", error };
	}
	if (rendered === null) {
		bar.finish();
		return { kind: "no-pages" };
	}
	const ocrPages = rendered.pages;
	bar.step("transcribing");

	// `splitForTranscript`'s three-way split, read back off the note. A typed page the digest
	// covers is left out of the transcript entirely -- its entries are printed right above, and
	// "see the embedded page" beside them reads as a contradiction -- while one the digest saw
	// and found nothing on is named, exactly as a sync names it. This path builds no digest, so
	// the note it just read is the only record of which page is which; `readDigestPages` is that
	// record. A note with no digest covers nothing, so all of its typed pages are named.
	const covered = new Set(readDigestPages(noteContent));
	const transcribePages = ocrPages.filter((page) => page.typed !== true || !covered.has(page.embedPage));
	const ocr = await runOcr(ocrBackend, transcribePages, bar.page, undefined, reading.options);
	// The command is asked to make a note better, and a page it could not read is no reason to make it
	// worse: a cut-off answer replaced a page's good transcript with "Could not read this page", and no
	// sync brings that back, because nothing on the device changed. So a run that read nothing at all
	// leaves the note as it was, and below, a failed page keeps what the note had for it.
	const unreadPages = unreadPageCount(ocr, transcribePages);
	if (unreadPages > 0 && !readAnything(ocr)) {
		bar.finish();
		return { kind: "unread", unreadPages };
	}
	// The per-page headings link into the note's own embed, which this path knows only from the
	// note: it holds a row, not the sync's attachment folder. A note without one (hand-broken, or
	// written by a much older version) falls back to the unlabelled transcript rather than
	// emitting links that go nowhere.
	const embedPath = readEmbedPath(noteContent);
	// `updateTranscript` replaces the whole transcript region, so a quote the sync folded into it
	// is deleted unless this path writes it back -- permanently, which is the exact loss this
	// command exists to repair. It costs nothing: the scenes were rendered a moment ago and carry
	// their own highlights (ticket 05).
	const folded =
		noteHasDigest && !pdfBacked
			? collectHighlights(ocrPages.map((page) => ({ pageLabel: page.pageLabel, embedPage: page.embedPage, highlights: page.typed === true ? [] : (page.scene?.highlights ?? []) })))
			: [];
	const idOf = new Map(transcribePages.map((page) => [page.pageLabel, page.id]));
	const earlier = ocr.pages === null ? null : keepEarlierText(ocr.pages, noteContent, folded, (label, text) => asRead(row, idOf.get(label), text));
	// The pages that kept their earlier text, by id: they keep the prompt they were read with.
	const restored = new Set(transcribePages.filter((page) => earlier?.restored.has(page.pageLabel) === true).map((page) => page.id));
	// The note as it stands now, as reading the pages can take minutes: a tick made meanwhile goes into the
	// new block, and the re-read on switching Actions on skips a note edited meanwhile, as its question said.
	const previousText = (await noteStore.read(row.notePath)) ?? noteContent;
	if (editedSincePlan(deps, previousText, row)) {
		bar.finish();
		return { kind: "not-written" };
	}
	// The Actions block and its row fields, by the sync's own code (`actionsWrite`), so the note is what a
	// sync of the same pages writes.
	const { pages, actions, row: actionsRow } = actionsWrite(reading, {
		ocrPages: transcribePages,
		readNow: new Set(ocr.readPages.map((page) => page.id)),
		pages: earlier?.pages ?? null,
		kept: (pageId) => restored.has(pageId),
		previous: row,
		previousText,
		embedPath: embedPath ?? attachmentPath(attachmentsFolder, entry.id, row.pageId),
		today: localDay(deps.now()),
		pdfBacked,
	});
	const transcript = embedPath === null ? ocr.text : renderTranscript(embedPath, pages, ocr.text, { highlights: folded, unitPages: ocrPages.length });
	// A notebook note may carry both sections since #115, and refusing it here would leave the
	// command unable to repair the notes the bug damaged. A PDF keeps the refusal: growing a flat
	// transcript into its digest note is the F20 leak (see `SyncDeps.marginNotes`). The one-note
	// command never arrives here with that pair -- it bails before any page is rendered (§5.4).
	if (!(await updateTranscript(noteStore, row.notePath, transcript, { allowDigest: !pdfBacked, actions }))) {
		bar.finish();
		return { kind: "not-written" };
	}
	// After the note, so a note that refused the transcript keeps the render that matches it. The path is
	// the sync's own, not the note's embed, which a hand-broken note may no longer carry: same file, same
	// pages. A page that kept its earlier text keeps it in the layer too (`pages`, not `ocr.pages`).
	//
	// A render that cannot be written leaves the old one in place and must not throw: the note is already
	// rewritten, and losing its refreshed `blockHash` would make the next sync read it as a hand edit.
	if (render !== null) {
		try {
			const layer = await unitLayer(deps.layerReader, ocrBackend, render.scenes, { ...ocr, pages: earlier?.pages ?? null }, undefined);
			await writeAttachment(deps.attachmentStore, attachmentsFolder, entry.id, row.pageId, await withTextLayer(render.pdf, render.scenes, layer));
		} catch (error) {
			console.warn(`Tagged Sync: could not write the render of "${entry.visibleName}" again, the old one stays`, error);
		}
	}
	bar.finish();

	// The store the *sync* will read next (issue #117, ticket 04). Without it the user pays
	// twice: once for this command, and again on the next sync of every notebook it touched --
	// which would make "Re-transcribe all synced notes" dearer than it was before the store existed.
	// `renderVersion` is deliberately not touched, though the render was written again above: a row
	// whose render is stale keeps saying so, and its typed and anchored pages are re-read on the next
	// sync (ticket 02's per-page carve-out; searchable-pdf spec §2.5).
	//
	// Every term here is about the row and none about the run, so both commands store on the same
	// terms by construction (selective-re-transcribe spec §5.6).
	const store =
		row.pageId === null && !pdfBacked && ocrPages.length > 1 && ocr.warnings.length === 0
			? {
					// A page's own `.rm` hash, the same key the sync stores under. Asserted rather
					// than defaulted: only pages the backend read reach `readPages`, and a page
					// with no `.rm` file was never drawn on, so it is never one of them.
					transcribedPages: storedPages(ocr.readPages, (pageId) => pageHashes.get(pageId)!, folded),
					transcribedWith: transcriptFingerprint(ocrBackend.fingerprint),
				}
			: {};

	const block = extractManagedBlock((await noteStore.read(row.notePath)) ?? "");
	// The pages read now record the prompt they were read with, so the block's next rewrite lists them.
	return { kind: "written", empty: transcript === "", unreadPages, row: block === null ? null : { ...row, blockHash: blockHashOf(block), ...store, ...actionsRow } };
}

/**
 * How a re-transcribe reads a row for Actions: as a sync reads the unit -- with the Actions prompt for a
 * notebook while Actions is on and the reader keeps the signs -- unless the note has no place for a block
 * (`hasActionsPlace`: text above its callout, or a note from before 1.1.0). Then it is read as without
 * Actions: the transcript is written as before, and its pages stay read while Actions was off, so a block
 * written later still says to read them again.
 */
function reTranscribeReading(deps: ReTranscribeDeps, pdfBacked: boolean, noteContent: string): ActionsReading {
	return actionsReading(hasActionsPlace(noteContent) && !pdfBacked ? deps.actions : undefined, deps.ocrBackend);
}

/** The pages this run sent and got nothing back for. Without per-page results, every page sent. */
function unreadPageCount(ocr: UnitOcr, pages: OcrPage[]): number {
	if (ocr.pages !== null) return ocr.pages.filter((page) => page.status === "failed").length;
	return ocr.status === "failed" || ocr.status === "unavailable" ? pages.filter((page) => page.scene !== null && page.typed !== true).length : 0;
}

function readAnything(ocr: UnitOcr): boolean {
	return ocr.pages === null ? ocr.text !== "" : ocr.pages.some((page) => page.status === "ok");
}

/**
 * A failed page with its earlier text put back, read off the note through the same parser the
 * per-page store uses (issue #117). Fail-soft the other way round from the store: a section it cannot
 * read back leaves the page failed, which is what it would have been without this.
 *
 * Only a unit of two or more pages gets here: a one-page unit whose page failed read nothing, and
 * `reTranscribeRow` has already left it as it was. Quotes folded into a section are counted from this
 * run's scenes, which are the same pages the sync folded them from. `asRead` takes the note's own marks
 * off a page's text (see the function of that name). `restored` names the pages, by label, that got their
 * earlier text back.
 */
function keepEarlierText(
	pages: TranscriptPage[],
	noteContent: string,
	folded: HighlightGroup[],
	asRead: (pageLabel: number, text: string) => string,
): { pages: TranscriptPage[]; restored: ReadonlySet<number> } {
	const restored = new Set<number>();
	if (!pages.some((page) => page.status === "failed")) return { pages, restored };
	const sections = transcriptSections(readTranscript(noteContent) ?? "");
	const quotes = new Map(folded.map((group) => [group.pageLabel, group.quotes.length]));
	const kept = pages.map((page): TranscriptPage => {
		if (page.status !== "failed") return page;
		const section = sections.get(page.pageLabel);
		const text = section === undefined ? null : pageText(section, quotes.get(page.pageLabel) ?? 0);
		if (text === null) return page;
		restored.add(page.pageLabel);
		return { ...page, status: "ok", text: asRead(page.pageLabel, text) };
	});
	return { pages: kept, restored };
}

/**
 * `unreadPages`: pages that failed and kept what their note had for them (see `reTranscribeRow`).
 * `digestRowKeys`: PDF notes whose margin notes and tasks only a sync can read again (`onlySyncReads`).
 * Left out: a note edited by hand, which a sync would not write.
 */
export interface ReTranscribeAllResult {
	updated: number;
	unreadPages: number;
	index: SyncIndex;
	stopped: boolean;
	digestRowKeys: string[];
}

/**
 * A PDF note only a sync can read again: one carrying a digest, whose transcript region refuses to grow
 * (see `updateTranscript`), one with a transcript, whose pages are read with what they print, and with
 * Actions on every one, as its tasks come from the printed page too.
 */
function onlySyncReads(deps: Pick<ReTranscribeDeps, "actions" | "ocrBackend">, pdfBacked: boolean, noteContent: string): boolean {
	return pdfBacked && (actionsReading(deps.actions, deps.ocrBackend).settings !== null || /\n## (?:Digest|Transcript)\n/u.test(extractManagedBlock(noteContent) ?? ""));
}

/**
 * The re-read switching Actions on offers (Actions spec ticket 11): the notes it reads again, and about
 * how many pages that is. Worked out from the vault and the index alone, before anything is fetched, so
 * the question can name the count.
 */
export interface ActionsReRead {
	/** The rows read again, by sync key. Of those, the run reads only a notebook's and a tagged page's notes. */
	readonly syncKeys: ReadonlySet<string>;
	/**
	 * About how many pages the run reads: every read page of each note, as its row names them. Not exact:
	 * pages added on the tablet since the last sync are unknown here, and so is a page the last write could
	 * not read.
	 */
	readonly pages: number;
}

/**
 * The pages of a handwritten row that were read: its tagged page, or a notebook's pages its store or its
 * prompt record names. Only a read page can carry a prompt record, so a blank or typed page is left out.
 */
function readPageIds(row: SyncIndexRow): string[] {
	if (row.pageId !== null) return [row.pageId];
	return [...new Set([...(row.transcribedPages ?? []).map((page) => page.id), ...Object.keys(row.pagePrompts ?? {})])];
}

/**
 * What the re-read on switching Actions on reads again: each active note still in the vault and not
 * edited by hand (the user's answer to ticket 11's question: such a note is skipped, and the question says
 * so) and with a place for an Actions block (`hasActionsPlace`: a re-read of a note with none would write
 * no block, and on a cloud reader cost money for nothing), with a page not read with the current prompt
 * (`SyncIndexRow.pagePrompts`). A row that carries a source page count is a PDF's or an EPUB's and is
 * left out here; the run asks the document itself about the rest, as the sync does (`isPdfBacked`).
 *
 * A row that names none of its read pages -- a one-page notebook, or a transcript in one piece -- cannot
 * say what was read, so it is read again; its pages are counted from its first-seen days, or where it was
 * written before those existed, from its transcript's page headings, and as one where it has none.
 */
export async function planActionsReRead(index: SyncIndex, noteStore: NoteStore, actions: ActionsSettings): Promise<ActionsReRead> {
	const prompt = hashString(transcriptionPrompt("page", actionsOptions(actions)));
	const syncKeys = new Set<string>();
	let pages = 0;
	for (const row of Object.values(index.rows)) {
		if (row.status !== "active" || row.sourcePageCount !== undefined) continue;
		const content = await noteStore.read(row.notePath);
		if (content === null || blockEditedIn(content, row) || !hasActionsPlace(content)) continue;
		const read = readPageIds(row);
		if (read.length > 0 && read.every((id) => row.pagePrompts?.[id] === prompt)) continue;
		syncKeys.add(row.syncKey);
		pages += read.length || Object.keys(row.firstSeen ?? {}).length || transcriptSections(readTranscript(content) ?? "").size || 1;
	}
	return { syncKeys, pages };
}

/** A note the re-read on switching Actions on counted, edited by hand since: it is skipped, as the question said. */
function editedSincePlan(deps: ReTranscribeDeps, noteContent: string, row: SyncIndexRow): boolean {
	return deps.reRead !== undefined && blockEditedIn(noteContent, row);
}

/**
 * Re-runs OCR over every active note and rewrites just its transcript and render (spec §8.4). Re-fetches each
 * doc's current content once and re-derives the same OCR input the sync would produce, so a note's
 * transcript is refreshed to match the backend now selected -- typically to replace a garbage
 * transcript from an earlier backend. The embed line and the user's free area are never touched.
 */
export async function reTranscribeAll(deps: ReTranscribeDeps, index: SyncIndex): Promise<ReTranscribeAllResult> {
	const { api, noteStore } = deps;
	const report = deps.onProgress ?? (() => {});
	const shouldStop = deps.shouldStop ?? (() => false);
	// Re-transcribing rewrites the managed block, so every refreshed row needs its `blockHash` updated
	// too -- otherwise the next sync would read its own work as a hand edit and refuse to touch the note.
	const rows: Record<string, SyncIndexRow> = { ...index.rows };

	const rowsByDoc = new Map<string, SyncIndexRow[]>();
	for (const row of Object.values(index.rows)) {
		if (row.status !== "active") continue;
		// Counted out by the question on switching Actions on, before anything is fetched: a document none of
		// whose notes is read again costs no download. Its rows stay as they are.
		if (deps.reRead !== undefined && !deps.reRead.syncKeys.has(row.syncKey)) continue;
		rowsByDoc.set(row.docId, [...(rowsByDoc.get(row.docId) ?? []), row]);
	}

	const entries = await api.listItems();
	const entryById = new Map(entries.filter((entry) => entry.type === "DocumentType").map((entry) => [entry.id, entry]));
	const readBackground = backgroundReader(api, entries);

	let updated = 0;
	let unreadPages = 0;
	const digestRowKeys: string[] = [];
	const docIds = [...rowsByDoc.keys()];
	const checkpoint = deps.saveIndex ? () => deps.saveIndex!({ ...index, rows: { ...rows } }) : async () => {};
	// A stopped run still hands back every `blockHash` it refreshed: those notes were rewritten, and a
	// caller that drops them would leave the next sync reading the plugin's own work as a hand edit.
	const stopHere = (): ReTranscribeAllResult => ({ updated, unreadPages, index: { ...index, rows }, stopped: true, digestRowKeys });

	const workload = await scanReTranscribe(deps, rowsByDoc, entryById, report, shouldStop);
	if (workload.stopped) return stopHere();
	const bar = progressTicker(report, workload.total);

	for (const docId of docIds) {
		if (shouldStop()) return stopHere();
		const entry = entryById.get(docId);
		if (!entry) continue; // doc no longer on the device -- leave its notes untouched
		if (workload.unreadable.has(docId)) continue; // the scan already failed to read it

		let content: DocumentContent | LegacyDocumentContent;
		try {
			content = (await api.getContent(entry)) as DocumentContent | LegacyDocumentContent;
		} catch (error) {
			console.warn(`Tagged Sync: failed to read "${entry.visibleName}" during re-transcribe, skipping`, error);
			continue;
		}

		const pdfBacked = isPdfBacked(content);
		// The re-read on switching Actions on reads handwritten pages alone, and a PDF's row written before
		// 1.5.0 is known as one only here.
		if (deps.reRead !== undefined && pdfBacked) continue;
		const { pages: pageHashes, images } = await getDocumentFiles(api, entry.id, entry.hash);
		const docPages = orderedPages(content, new Set(pageHashes.keys()), pdfBacked);

		for (const row of rowsByDoc.get(docId)!) {
			if (shouldStop()) return stopHere();
			// Read before rendering rather than after. What the note already carries is what decides
			// whether a transcript may grow beside a digest, and which quotes have to be written back
			// with it -- both needed before the transcript is built, not after (ticket 06).
			const noteContent = (await noteStore.read(row.notePath)) ?? "";
			if (editedSincePlan(deps, noteContent, row)) continue;
			// Before any page is sent: `updateTranscript` refuses this pair, so sending them paid for a no.
			if (onlySyncReads(deps, pdfBacked, noteContent)) {
				if (!blockEditedIn(noteContent, row)) digestRowKeys.push(row.syncKey);
				continue;
			}
			const outcome = await reTranscribeRow(deps, row, { entry, pdfBacked, docPages, pageHashes, images, readBackground }, noteContent, bar);
			if (outcome.kind === "written" || outcome.kind === "unread") unreadPages += outcome.unreadPages;
			if (outcome.kind !== "written") continue;
			updated++;
			if (outcome.row !== null) rows[row.syncKey] = outcome.row;
			// Per note, for the same reason the sync checkpoints per unit: the note on disk and the hash
			// that describes it must not be allowed to drift apart across an interruption.
			await checkpoint();
		}
	}
	return { updated, unreadPages, index: { ...index, rows }, stopped: false, digestRowKeys };
}

/**
 * What one note's re-transcribe ended as, in the caller's terms rather than the engine's. The
 * sentence for each lives in the UI layer, where every other user-facing string of this feature
 * already does (selective-re-transcribe spec §5.5, §6.3).
 */
export type ReTranscribeNoteOutcome =
	/** Rewritten, with text in it. */
	| "written"
	/** Rewritten with nothing: the backend found no text, so the whole Transcript section is gone. */
	| "emptied"
	/** The document is not in the account's listing any more, or the tagged page is gone from it. */
	| "not-on-device"
	/** A PDF-backed note only a sync can read again (`onlySyncReads`) -- the caller starts one. No page was rendered. */
	| "pdf-digest"
	/** The same, edited by hand: a sync leaves it alone, so nothing can read its handwriting again. */
	| "pdf-digest-edited"
	/** The note has no transcript region and no fence to grow one in. */
	| "no-transcript-section"
	/** Every page failed, so the note was left exactly as it was. */
	| "unread"
	/** The dialog was answered no. Nothing is said about this one; the user just said it. */
	| "cancelled"
	/** The stop was requested before the pages were rendered. */
	| "stopped";

/** `unreadPages`: pages that failed and kept what the note had for them (see `reTranscribeRow`). */
export interface ReTranscribeNoteResult {
	outcome: ReTranscribeNoteOutcome;
	index: SyncIndex;
	unreadPages: number;
}

/**
 * `saveIndex` is omitted rather than ignored: one document is one save, so this path keeps no
 * checkpoint of its own and the caller saves the index it gets back. Declaring a dependency it
 * silently drops would let a future caller pass one and believe in checkpoints that never happen.
 */
export interface ReTranscribeNoteDeps extends Omit<ReTranscribeDeps, "saveIndex"> {
	/**
	 * The one dialog, asked after the document is on the table and before anything is rendered -- so
	 * it can quote the exact page count, and so a "no" costs nothing (spec §4, step 9).
	 *
	 * The engine asks; the caller decides whether there is anything worth asking about and words it.
	 * Left out, the run simply happens, which is what a free backend on an untouched note does.
	 */
	confirm?: (question: { pageCount: number; handEdited: boolean; rewritesActions: boolean }) => Promise<boolean>;
}

/**
 * Re-runs OCR over exactly one already-synced note and rewrites just its transcript and render.
 *
 * The same body as `reTranscribeAll` per row (see `reTranscribeRow`), with the run around it dropped
 * to what one note needs: no row grouping, no pre-scan -- it would fetch the content and page hashes
 * purely to size a bar holding one document, and the run then fetches them again -- and no per-document
 * checkpoint, since one document is one save and the caller does it once. `listItems` stays: a seventh
 * `SyncApi` method would have to be built on both transports and every double, and there is no
 * measurement behind it yet (spec §5.2, §5.3).
 */
export async function reTranscribeNote(deps: ReTranscribeNoteDeps, row: SyncIndexRow, index: SyncIndex): Promise<ReTranscribeNoteResult> {
	const { api, noteStore } = deps;
	const report = deps.onProgress ?? (() => {});
	const shouldStop = deps.shouldStop ?? (() => false);
	const unchanged = (outcome: ReTranscribeNoteOutcome, unreadPages = 0): ReTranscribeNoteResult => ({ outcome, index, unreadPages });

	const entries = await api.listItems();
	// The index said the row is active a moment ago; this is the device saying the same thing. Two
	// places in the code, one sentence for the user.
	const entry = entries.find((candidate) => candidate.type === "DocumentType" && candidate.id === row.docId);
	if (entry === undefined) return unchanged("not-on-device");
	if (shouldStop()) return unchanged("stopped");

	const content = (await api.getContent(entry)) as DocumentContent | LegacyDocumentContent;
	const pdfBacked = isPdfBacked(content);
	const { pages: pageHashes, images } = await getDocumentFiles(api, entry.id, entry.hash);
	const docPages = orderedPages(content, new Set(pageHashes.keys()), pdfBacked);
	// Read before rendering rather than after, for the reason `reTranscribeAll` reads it there: what
	// the note already carries decides whether a transcript may grow beside a digest at all.
	const noteContent = (await noteStore.read(row.notePath)) ?? "";

	// The free bail (spec §5.4). `updateTranscript` refuses this pair, but only after every page has
	// been rendered and sent -- so on a metered backend the user would pay for a guaranteed no. Both
	// facts are already known here, so the caller hears before the money: only a sync can write a digest.
	if (onlySyncReads(deps, pdfBacked, noteContent)) return unchanged(blockEditedIn(noteContent, row) ? "pdf-digest-edited" : "pdf-digest");

	// The pages this run will actually send, which is both what the bar counts and what the dialog
	// quotes -- one number, so the warning cannot promise a different cost than the run has.
	const pageCount = reTranscribeSteps(row, docPages);
	// Nothing left to send: a page-tagged row whose page has gone from the device, while the document
	// it lived in is still listed. Refused here rather than after the dialog, because nothing may be
	// asked that is about to be refused anyway -- and "0 page(s)" is not a question (spec §4).
	if (pageCount === 0) return unchanged("not-on-device");
	if (deps.confirm !== undefined) {
		const handEdited = await isBlockEdited(noteStore, row);
		// Asked as the run will read the note: a block is written only where it is read for Actions.
		const rewritesActions = reTranscribeReading(deps, pdfBacked, noteContent).settings !== null;
		if (!(await deps.confirm({ pageCount, handEdited, rewritesActions }))) return unchanged("cancelled");
	}
	// The dialog may have sat open for a while, and stopping is still allowed while it did.
	if (shouldStop()) return unchanged("stopped");

	const outcome = await reTranscribeRow(deps, row, { entry, pdfBacked, docPages, pageHashes, images, readBackground: backgroundReader(api, entries) }, noteContent, progressTicker(report, pageCount));
	// A whole-vault run logs this and moves to the next note. There is no next note here, and a silent
	// success over a note nothing was written to would be a lie, so the error reaches the caller and
	// is explained as any other transport failure is.
	if (outcome.kind === "fetch-failed") throw outcome.error;
	if (outcome.kind === "unread") return unchanged("unread", outcome.unreadPages);
	// `no-pages` cannot arrive here: it means a page-tagged row whose page is gone, which is the same
	// fact as `pageCount === 0` and was refused above. So the only refusal left is `updateTranscript`
	// finding nowhere to write.
	if (outcome.kind !== "written") return unchanged("no-transcript-section");
	return {
		outcome: outcome.empty ? "emptied" : "written",
		unreadPages: outcome.unreadPages,
		index: outcome.row === null ? index : { ...index, rows: { ...index.rows, [row.syncKey]: outcome.row } },
	};
}
